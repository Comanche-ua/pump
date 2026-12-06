# PO Сигнал — коннектор Claude (MCP)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Comanche-ua/pump/tree/pump/po-signal-relay)

Посредник между приложением PO Сигнал на телефоне и Claude (claude.ai). Cloudflare Workers + Durable Object, бесплатный план.

- Телефон: `POST /api/device/sync` (заголовок `x-token`).
- Claude: `https://<worker>.workers.dev/mcp/<TOKEN>` — добавить как свой коннектор.
- Проверка: `/health`.

Через коннектор нельзя открыть сделку или включить АВТО. Остановить АВТО — можно.
