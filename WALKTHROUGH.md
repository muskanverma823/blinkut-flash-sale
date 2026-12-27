# 5-minute technical walkthrough

## Problem
A festival flash sale can send many buyers to the same SKU at once. A normal read-then-write stock check can let concurrent requests all see the same last unit and oversell it.

## Architecture
- **Catalog service:** serves the read model and uses Redis caching so product browsing does not put every read on the inventory write path.
- **Inventory service:** PostgreSQL is the stock source of truth. A single conditional update decrements stock only when enough stock remains.
- **Checkout service:** creates an idempotent pending order for an active reservation and handles signed payment webhooks.
- **RabbitMQ + transactional outbox:** application transactions store events in PostgreSQL; a worker publishes them and consumers deduplicate by event ID.
- **Worker / saga compensation:** simulates payment callbacks and releases stock when payment fails or times out.
- **Observability:** health endpoints, Prometheus metrics, Grafana dashboard JSON and structured logs.

## The key no-oversell guarantee

```sql
UPDATE products
SET stock_available = stock_available - $3
WHERE store_id = $1
  AND product_id = $2
  AND stock_available >= $3;
```

The update is atomic in PostgreSQL. If no row is updated, the reservation is rejected with `409 sold_out`. The database check constraint also prevents negative stock. Redis is deliberately not the authority for inventory correctness.

## Reservation and checkout lifecycle
1. Client calls the inventory reserve endpoint with a persisted evaluation bearer token.
2. Inventory conditionally decrements stock, inserts a TTL reservation and an outbox event in one transaction.
3. Checkout accepts the reservation and an `Idempotency-Key`, then creates a `PENDING_PAYMENT` order.
4. The worker publishes the payment-request event. The demo worker simulates a provider callback and signs it with HMAC-SHA256.
5. The checkout webhook validates signature and timestamp, then confirms the reservation on success or releases it on failure.
6. If a payment callback never arrives, the worker's timeout sweeper cancels the pending order and releases the reservation.

## How to demonstrate the spike
Run `node tests/inventory-concurrency.test.js`. It seeds 25 units and fires 80 concurrent reservation attempts. The test checks that successful reservations do not exceed stock, inventory never goes negative, and stock accounting balances.

## Honest limitations / next steps
- The included rate limiter is in-process, not distributed across multiple replicas.
- The demo payment provider is simulated; it is not connected to a real payment gateway.
- The timeout sweeper is part of the worker process; a production system should use a dedicated durable scheduler and stronger retry/dead-letter policies.
- A production rollout needs real authentication, managed secrets, TLS, alerting, backup/restore, and load tests against the target deployment environment.
- Run and capture the local test before reporting a successful test result. A code bundle alone is not proof of a verified deployment.
