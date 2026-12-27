# Blinkut Flash Sale — Zero Oversell Backend

A learning-oriented backend implementation for a festival flash sale. It separates catalog reads, inventory writes, checkout orchestration, and asynchronous event/notification work.

## Architecture

```mermaid
flowchart LR
  Client --> Catalog[Catalog service :3001]
  Client --> Inventory[Inventory service :3002]
  Client --> Checkout[Checkout service :3003]
  Checkout --> Inventory
  Catalog --> PostgreSQL[(PostgreSQL)]
  Inventory --> PostgreSQL
  Checkout --> PostgreSQL
  PostgreSQL --> Outbox[Transactional outbox]
  Outbox --> RabbitMQ[(RabbitMQ topic exchange)]
  RabbitMQ --> Worker[Read-model invalidation + notification worker]
  Catalog --> Redis[(Redis cache)]
```

### Services
- **Catalog (3001):** cached product listing. It remains a read-only path and does not call inventory synchronously.
- **Inventory (3002):** stock authority. Reservation uses a single conditional SQL update (`stock_available >= qty`) inside a transaction. Concurrent requests cannot decrement below zero.
- **Checkout (3003):** idempotent order creation and payment webhook orchestration. It confirms or releases a reservation based on the signed payment event.
- **Worker:** publishes the PostgreSQL outbox to RabbitMQ and consumes events idempotently. It invalidates catalog cache and emits structured notification-worker logs.

## Run locally

Prerequisites: Docker Desktop and Node.js 22+.

1. Copy `.env.example` to `.env`.
2. Start everything: `docker compose up --build`.
3. Health checks: `http://localhost:3001/health`, `:3002/health`, `:3003/health`.
4. RabbitMQ management: `http://localhost:15672` (guest / guest).

To run without Docker for the app, start Postgres, Redis and RabbitMQ separately, then `npm install`, `npm run build`, and run each `npm run start:*` process with `.env` loaded.

## API quick start

The evaluation setup endpoint is enabled only when `EVAL_ENABLED=true`. It is deliberately disabled in production unless explicitly opted in.

```bash
curl -X POST http://localhost:3002/api/eval/setup \
  -H 'Content-Type: application/json' \
  -d '{"store_id":"store-1","product_id":"sku-1","stock":10,"users":2}'
```

Use one returned token as `Authorization: Bearer eval_...`. The optional `Idempotency-Key` header on reserve makes client retries safe:

```bash
curl -X POST http://localhost:3002/api/cart/reserve \
  -H 'Authorization: Bearer eval_REPLACE_ME' -H 'Content-Type: application/json' \
  -d '{"store_id":"store-1","product_id":"sku-1","qty":1}'
```

Checkout:

```bash
curl -X POST http://localhost:3003/api/checkout \
  -H 'Idempotency-Key: checkout-demo-001' -H 'Content-Type: application/json' \
  -d '{"reservation_id":"RESERVATION_UUID"}'
```

### Mock payment webhook

Webhook body must be the exact bytes used to calculate the HMAC. Signature is `t=<unix>,v1=<hex>`, where HMAC-SHA256 secret is `PAYMENT_WEBHOOK_SECRET` and signed content is `<t>.<raw body>`. Example body: `{"order_id":"ORDER_UUID","status":"SUCCEEDED"}`.

Set `PAYMENT_WEBHOOK_SECRET` in your local environment before generating the webhook signature. Never commit actual secrets to GitHub.

A valid webhook can be generated with:

```bash
BODY='{"order_id":"ORDER_UUID","status":"SUCCEEDED"}'
T=$(date +%s)
SIG=$(printf '%s' "$T.$BODY" | openssl dgst -sha256 -hmac "$PAYMENT_WEBHOOK_SECRET" | awk '{print $2}')
curl -X POST http://localhost:3003/api/payments/webhook \
  -H "X-Signature: t=$T,v1=$SIG" -H 'Content-Type: application/json' --data "$BODY"
```

## Tests and load test

- `npm test` runs the database-backed inventory concurrency test. Ensure Docker Compose services are running before executing it.
- `k6 run tests/flash-sale.js` or `npm run load` runs a ramping inventory reservation test. Set `INVENTORY_URL`, `STORE_ID`, and `PRODUCT_ID` as needed.
- The k6 script checks accepted response classes and reports request rate, p95 latency, and errors. It also exposes an `oversell_suspects` metric; the authoritative oversell assertion is that available stock never becomes negative and successful reservations never exceed seeded stock.

## Important engineering notes / current scope

- **Consistency:** PostgreSQL is the source of truth. Inventory reservation is a conditional atomic decrement. A transaction also writes the reservation and outbox event, preventing the stock update/event dual-write problem.
- **Expiry:** expired active reservations are reclaimed before the next reservation for that store/SKU. The worker also runs a saga timeout sweeper that cancels pending orders after three minutes and releases their reservation. For a production deployment, add a dedicated scheduled expiry sweeper so abandoned cart holds are reclaimed even when no new request arrives.
- **Outbox:** the worker publishes rows and marks them published in a transaction. A crash after publish but before marking can cause duplicate delivery; consumers dedupe by event ID. For stronger guarantees, use RabbitMQ publisher confirms and retain a dead-letter queue.
- **Ordering:** outbox rows are selected by monotonically increasing ID and carry `aggregate_key=storeId:productId`. For strict per-SKU ordering across multiple publisher replicas, partition/lock by aggregate key or use a partitioned broker such as Kafka.
- **Rate limiting:** the starter includes an in-process per-client limiter. It is suitable for one instance only; replace it with a Redis atomic Lua limiter before horizontal scaling. A true distributed waiting-room admission service is a next implementation step.
- **Read model:** catalog reads a dedicated `catalog_products` CQRS projection and caches it briefly; inventory events update the projection and invalidate cache. A bounded stale snapshot is served during database errors. Run `npm run replay` (with the worker running) to rebuild the projection from inventory events; stop normal traffic during a rebuild.
- **Payments:** mock provider events are delivered by a signed webhook. The checkout endpoint records a pending payment; the worker simulates a 2-second delayed provider callback, signs it with the required HMAC secret, and randomly fails 10% of payments. You can also manually send a signed webhook using the recipe above.
- **Deployment:** use a managed Postgres, Redis and RabbitMQ, deploy each service as a separate process/container, set `EVAL_ENABLED=true` only for the evaluation environment, and change `INTERNAL_TOKEN` and webhook secret as appropriate for the evaluator's required secret.

## Walkthrough preparation

1. Explain why Redis is not the stock authority.
2. Show the `UPDATE products ... WHERE stock_available >= qty` race prevention.
3. Explain reservation TTL and why an expiry sweeper is needed.
4. Trace checkout: pending order → signed payment webhook → inventory confirm/release → terminal order state.
5. Explain outbox at-least-once delivery and consumer deduplication.
6. Discuss first bottlenecks at 10x: DB row contention for a hot SKU, DB connection pool, outbox publisher throughput, and broker consumer lag.

## Security

The demo client auth accepts evaluation tokens beginning `eval_`. Internal service endpoints require `INTERNAL_TOKEN`. Do not use defaults in a public deployment. Add proper user identity, token storage, secrets management, HTTPS, and stricter webhook replay/idempotency policy before production use.

### AI Ops MCP server

Build the project, then configure your AI coding client to launch the stdio MCP server. Example Cursor MCP configuration (adjust the absolute path and environment values):

```json
{
  "mcpServers": {
    "blinkut-ops": {
      "command": "node",
      "args": ["/absolute/path/blinkut-flash-sale/dist/mcp-ops.js"],
      "env": {
        "DATABASE_URL": "postgres://blinkut:blinkut@localhost:5432/blinkut",
        "PROMETHEUS_URL": "http://localhost:9090"
      }
    }
  }
}
```

The `diagnose_checkout_spike` MCP tool combines persisted structured application exceptions, order outcomes, and Prometheus 5xx rates. Ask your connected AI client: “Why did checkout errors spike in the last five minutes?” This is an evidence-gathering MCP tool; the connected AI model writes the natural-language explanation from its result.

### Observability

- Prometheus: `http://localhost:9090`
- Grafana: `http://localhost:3005` (default admin/admin on a fresh local instance; change it immediately)
- Dashboard JSON: `monitoring/grafana-dashboard.json` (import through Grafana's dashboard UI).
- Each service exposes `/metrics` and `/health`.
