# Event contracts (JSON Schema)

All events are published to RabbitMQ topic exchange `blinkut.events` with routing key equal to `event_type`. Envelope:

```json
{
  "event_id": 42,
  "event_type": "inventory.reserved",
  "aggregate_key": "store-1:sku-1",
  "occurred_at": "2026-12-26T12:00:00.000Z",
  "data": {}
}
```

- `event_id`: monotonic PostgreSQL outbox row ID; consumer dedupe key.
- `aggregate_key`: store/product for inventory ordering; order ID for checkout events.
- `event_type`: exact routing key.
- `occurred_at`: outbox creation timestamp.
- `data`: event-specific payload below.

## inventory.reserved

```json
{"reservation_id":"uuid","store_id":"store-1","product_id":"sku-1","qty":1,"expires_in_seconds":120,"version":8}
```

## inventory.confirmed

```json
{"reservation_id":"uuid","store_id":"store-1","product_id":"sku-1","qty":1}
```

## inventory.released

```json
{"reservation_id":"uuid","store_id":"store-1","product_id":"sku-1","qty":1}
```

## checkout.payment_requested

```json
{"order_id":"uuid","payment_id":"uuid","amount_cents":999}
```

## order.confirmed

```json
{"order_id":"uuid"}
```

## order.failed

```json
{"order_id":"uuid"}
```

Consumers must treat delivery as at-least-once and deduplicate by `event_id`. Never assume exactly-once delivery from the broker.
