// PO Сигнал — коннектор для Claude (MCP, Streamable HTTP) на Cloudflare Workers + Durable Object (бесплатный план).
// Телефон раз в 3 с отправляет состояние на /api/device/sync, claude.ai подключается к /mcp/<TOKEN>.
// Открыть сделку или включить АВТО через коннектор нельзя: таких команд нет ни здесь, ни в приложении.
import { DurableObject } from 'cloudflare:workers';

const ONLINE_MS = 30000;
const EXPIRY = [3, 15, 30, 60, 180, 300, 1800, 3600, 14400];
const TFS = [60, 300, 900];
const OFFLINE = 'Device offline: open the app on the phone (it must be running, can be minimized).';
let state = null, stateAt = 0, queue = [];
const results = new Map();
const online = () => state && Date.now() - stateAt < ONLINE_MS;

const TOOLS = [
  { name: 'get_state', description: 'Current market and app state: symbol, price, signal score (-100..100), trend, indicator values, strategy signal, stake, expiry, payout, balance, chart timeframe, open trades, risk limits, notes. Call this first.', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_candles', description: 'Recent OHLC candles of the open symbol: [time, open, high, low, close], oldest first.', inputSchema: { type: 'object', properties: { tf: { type: 'integer', enum: TFS, description: 'Timeframe in seconds: 60, 300 or 900' }, count: { type: 'integer', minimum: 10, maximum: 150, default: 60 } }, required: ['tf'] } },
  { name: 'get_stats', description: 'Trading statistics from the app journal: totals, win rate, profit, streaks, drawdown, by day, by asset, by hour, per strategy accuracy.', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_plan', description: 'The 100-step balance plan: start, target, step values, reached and best step, rules (deadline, steps per day, daily stop) and today: start-of-day balance, day profit, day goal, day stop, whether stop or goal is hit.', inputSchema: { type: 'object', properties: {} } },
  { name: 'set_stake', description: 'Set the trade amount in the app and on the site form. The app caps it by its own risk limit and reports the value actually set.', inputSchema: { type: 'object', properties: { amount: { type: 'number', minimum: 1 } }, required: ['amount'] } },
  { name: 'set_expiry', description: 'Set the trade duration (expiry) in seconds. Only the site preset values are allowed.', inputSchema: { type: 'object', properties: { seconds: { type: 'integer', enum: EXPIRY } }, required: ['seconds'] } },
  { name: 'set_timeframe', description: 'Switch the app chart timeframe: 60 (M1), 300 (M5) or 900 (M15).', inputSchema: { type: 'object', properties: { tf: { type: 'integer', enum: TFS } }, required: ['tf'] } },
  { name: 'post_note', description: 'Show a short message to the user in the app (and as a notification when the app is minimized). Use level "stop" to tell the user to stop trading.', inputSchema: { type: 'object', properties: { text: { type: 'string', maxLength: 500 }, level: { type: 'string', enum: ['info', 'warn', 'stop'], default: 'info' } }, required: ['text'] } },
  { name: 'set_plan', description: 'Set or adjust the 100-step plan: goal balance, start (defaults to current balance; changing start or target recomputes steps), optional deadline in days (0 = none), steps per day when there is no deadline, and daily stop-loss percent. Only the fields you pass change.', inputSchema: { type: 'object', properties: { target: { type: 'number', exclusiveMinimum: 0 }, start: { type: 'number', exclusiveMinimum: 0 }, deadlineDays: { type: 'integer', minimum: 0, maximum: 3650 }, stepsPerDay: { type: 'integer', minimum: 1, maximum: 20 }, dayStopPercent: { type: 'integer', minimum: 1, maximum: 30 } }, required: ['target'] } },
  { name: 'get_forecast', description: 'The last AI forecast made by the app (Gemini or another model): symbol, direction, expiry, confidence, entry level, reason, age. Use it to give a second opinion.', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_diary', description: 'Signal diary report: how often each signal source (AI, strategies, bloggers) actually won, with confidence intervals vs the break-even win rate, plus the honest win counter.', inputSchema: { type: 'object', properties: {} } },
  { name: 'submit_forecast', description: 'Send your own forecast for the pair open in the app (second opinion for the user). The app shows it to the user and records it in the signal diary as "Claude (чат)" so its real win rate is tracked. It does NOT open a trade and AUTO does not use it. Base it on get_state/get_candles; give an honest confidence.', inputSchema: { type: 'object', properties: { dir: { type: 'string', enum: ['up', 'down'] }, expirySec: { type: 'integer', minimum: 30, maximum: 14400, description: 'Expiry in seconds, e.g. 60, 180, 300' }, confidence: { type: 'integer', minimum: 0, maximum: 99 }, reason: { type: 'string', maxLength: 400 }, symbol: { type: 'string', description: 'Defaults to the pair open in the app' } }, required: ['dir', 'expirySec', 'confidence', 'reason'] } },
  { name: 'stop_auto', description: 'Stop the app AUTO mode (automatic trading). Claude cannot start AUTO, only stop it.', inputSchema: { type: 'object', properties: {} } },
];

const text = (obj, isError = false) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }], isError });

function validate(name, a) {
  a = a || {};
  switch (name) {
    case 'get_candles': if (!TFS.includes(a.tf)) return 'tf must be 60, 300 or 900'; break;
    case 'set_stake': if (typeof a.amount !== 'number' || !(a.amount >= 1)) return 'amount must be a number >= 1'; break;
    case 'set_expiry': if (!EXPIRY.includes(a.seconds)) return 'seconds must be one of ' + EXPIRY.join(', '); break;
    case 'set_timeframe': if (!TFS.includes(a.tf)) return 'tf must be 60, 300 or 900'; break;
    case 'submit_forecast':
      if (!['up', 'down'].includes(a.dir)) return 'dir must be up or down';
      if (!Number.isInteger(a.expirySec) || a.expirySec < 30 || a.expirySec > 14400) return 'expirySec must be an integer 30..14400';
      if (!Number.isInteger(a.confidence) || a.confidence < 0 || a.confidence > 99) return 'confidence must be an integer 0..99';
      if (typeof a.reason !== 'string' || a.reason.length > 400) return 'reason must be a string up to 400 characters';
      break;
    case 'post_note':
      if (typeof a.text !== 'string' || !a.text.trim() || a.text.length > 500) return 'text must be 1..500 characters';
      if (a.level !== undefined && !['info', 'warn', 'stop'].includes(a.level)) return 'level must be info, warn or stop';
      break;
    case 'set_plan':
      if (typeof a.target !== 'number' || !(a.target > 0)) return 'target must be a positive number';
      if (a.start !== undefined && !(typeof a.start === 'number' && a.start > 0)) return 'start must be a positive number';
      if (a.deadlineDays !== undefined && !(Number.isInteger(a.deadlineDays) && a.deadlineDays >= 0 && a.deadlineDays <= 3650)) return 'deadlineDays must be an integer 0..3650';
      if (a.stepsPerDay !== undefined && !(Number.isInteger(a.stepsPerDay) && a.stepsPerDay >= 1 && a.stepsPerDay <= 20)) return 'stepsPerDay must be an integer 1..20';
      if (a.dayStopPercent !== undefined && !(Number.isInteger(a.dayStopPercent) && a.dayStopPercent >= 1 && a.dayStopPercent <= 30)) return 'dayStopPercent must be an integer 1..30';
      break;
  }
  return null;
}

async function runCommand(type, args) {
  if (!online()) return text(OFFLINE, true);
  const id = crypto.randomUUID();
  queue.push({ id, type, args, at: Date.now() });
  const until = Date.now() + 20000;
  while (Date.now() < until) {
    await new Promise(r => setTimeout(r, 250));
    const r = results.get(id);
    if (r) { results.delete(id); return text({ ok: !!r.ok, message: r.message || '' }, !r.ok); }
  }
  queue = queue.filter(c => c.id !== id);
  return text('Device did not confirm within 20 s (offline or busy).', true);
}

async function callTool(name, a) {
  if (!TOOLS.some(t => t.name === name)) return text('Unknown tool: ' + name, true);
  const err = validate(name, a);
  if (err) return text(err, true);
  a = a || {};
  if (name.startsWith('get_')) {
    if (!online()) return text(OFFLINE, true);
    const age = Math.round((Date.now() - stateAt) / 1000);
    if (name === 'get_state') {
      const { candles, stats, plan, diary, ...rest } = state;
      return text({ ...rest, ageSec: age });
    }
    if (name === 'get_candles') {
      const all = (state.candles && state.candles[String(a.tf)]) || [];
      const count = Math.max(10, Math.min(150, a.count || 60));
      return text({ symbol: state.market && state.market.symbol, tf: a.tf, candles: all.slice(-count), ageSec: age });
    }
    if (name === 'get_stats') return text(state.stats || 'No stats yet');
    if (name === 'get_plan') return text(state.plan || 'No plan yet: call set_plan');
    if (name === 'get_forecast') return text(state.lastForecast ? { ...state.lastForecast, auto: state.auto } : 'No AI forecast yet');
    if (name === 'get_diary') return text((state.diary || 'Diary is empty') + '\n\nHonest counter: ' + (state.honestCounter || ''));
  }
  const type = name === 'post_note' ? 'note' : name === 'submit_forecast' ? 'forecast' : name;
  return runCommand(type, a);
}

async function rpc(msg) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return { jsonrpc: '2.0', id: msg && msg.id !== undefined ? msg.id : null, error: { code: -32600, message: 'Invalid request' } };
  }
  const { id, method, params } = msg;
  if (id === undefined || method.startsWith('notifications/')) return null; // уведомление: ответа нет
  const ok = result => ({ jsonrpc: '2.0', id, result });
  switch (method) {
    case 'initialize':
      return ok({
        protocolVersion: (params && params.protocolVersion) || '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'po-signal-relay', version: '1.0.0' },
        instructions: 'Tools for the PO Signal analysis app on the user\'s phone. They read market data, stats and the plan, and change stake, expiry and chart timeframe. They cannot open trades or start AUTO; they can stop AUTO. Call get_state first.',
      });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: TOOLS });
    case 'tools/call': return ok(await callTool(params && params.name, params && params.arguments));
    default: return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } };
  }
}


const J = (code, obj, headers = {}) => new Response(obj === undefined ? null : JSON.stringify(obj), { status: code, headers: { 'Content-Type': 'application/json', ...headers } });

export class Relay extends DurableObject {
  async fetch(req) {
    // Токен: секрет TOKEN в Cloudflare, а если его нет — первый токен, с которым пришло приложение (запоминается навсегда).
    if (this.tok === undefined) this.tok = (await this.ctx.storage.get('token')) || '';
    let path = new URL(req.url).pathname.replace(/\/+$/, '') || '/';
    const LOG = this.log || (this.log = []);
    const mask = x => x.replace(/[0-9a-f]{12,}/gi, m => m.slice(0, 4) + '…');
    LOG.push({ t: new Date().toISOString().slice(11, 19), m: req.method, p: mask(path), ua: (req.headers.get('user-agent') || '').slice(0, 40), acc: (req.headers.get('accept') || '').slice(0, 40) });
    if (LOG.length > 30) LOG.shift();
    if (!this.env.TOKEN && !this.tok && path === '/api/device/sync' && req.method === 'POST') {
      const t = req.headers.get('x-token') || '';
      if (t.length >= 16) { this.tok = t; await this.ctx.storage.put('token', t); }
    }
    const TOKEN = this.env.TOKEN || this.tok || '';
    if (path === '/health' || path === '/') return J(200, { ok: true, tokenSet: TOKEN.length >= 16, deviceOnline: !!online(), stateAgeSec: state ? Math.round((Date.now() - stateAt) / 1000) : null, recent: LOG.filter(x => !x.p.startsWith('/api/')).slice(-15) });
    if (TOKEN.length < 16) return J(500, { error: 'no token yet: open the PO Signal app and save the server address there' });
    if (path === '/api/device/sync' && req.method === 'POST') {
      if (req.headers.get('x-token') !== TOKEN) return J(401, { error: 'unauthorized' });
      let body; try { body = JSON.parse((await req.text()) || '{}'); } catch (e) { return J(400, { error: 'bad json' }); }
      if (body.state && typeof body.state === 'object') { state = body.state; stateAt = Date.now(); } else if (state) stateAt = Date.now();
      for (const r of body.results || []) if (r && r.id) results.set(r.id, { ok: r.ok, message: r.message, at: Date.now() });
      for (const [k, v] of results) if (Date.now() - v.at > 120000) results.delete(k);
      const commands = queue; queue = [];
      return J(200, { commands });
    }
    if (path === '/mcp/' + TOKEN) {
      if (req.method === 'GET') return J(405, { error: 'SSE stream not supported' }, { Allow: 'POST, DELETE' });
      if (req.method === 'DELETE') return J(200, {});
      if (req.method !== 'POST') return J(405, { error: 'method not allowed' });
      let msg; try { msg = JSON.parse(await req.text()); } catch (e) { return J(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
      const sid = req.headers.get('mcp-session-id'), isInit = !Array.isArray(msg) && msg && msg.method === 'initialize';
      const headers = {}; const s = sid || (isInit ? crypto.randomUUID() : null); if (s) headers['Mcp-Session-Id'] = s;
      if (Array.isArray(msg)) { const out = (await Promise.all(msg.map(rpc))).filter(Boolean); return out.length ? J(200, out, headers) : J(202, undefined, headers); }
      const out = await rpc(msg);
      return out ? J(200, out, headers) : J(202, undefined, headers);
    }
    return J(404, { error: 'not found' });
  }
}

export default {
  async fetch(req, env) {
    if (new URL(req.url).pathname === '/robots.txt') return new Response('User-agent: *\nAllow: /health\nDisallow: /mcp/\n', { headers: { 'Content-Type': 'text/plain' } });
    const stub = env.RELAY.get(env.RELAY.idFromName('main2'));
    return stub.fetch(req);
  },
};
