# Blinkut Flash Sale Backend

## Overview
Flash-sale backend designed to prevent inventory overselling under concurrent requests.

## Architecture
Node.js, TypeScript and Express services use PostgreSQL for persistent inventory and order state, Redis for caching, and RabbitMQ for asynchronous events. Docker Compose runs the services and supporting infrastructure.

## Services
- Catalog: product listing and read operations.
- Inventory: atomic stock reservation, confirmation and release.
- Checkout: order creation, idempotency and payment webhook handling.
- Worker: asynchronous event and payment workflow processing.

## Checkout Flow
1. User requests an inventory reservation.
2. Inventory performs an atomic PostgreSQL stock update.
3. Checkout creates an order using an idempotency key.
4. Worker processes the payment workflow.
5. A signed webhook reports payment success or failure.
6. Successful payment confirms the order; failure releases reserved stock.

## Zero Overselling
The concurrency test attempted 80 reservations against stock of 25. It recorded 25 successful reservations, 55 sold-out responses and zero overselling.

## Infrastructure
PostgreSQL is the source of truth. Redis supports caching. RabbitMQ handles asynchronous events. Prometheus and Grafana provide monitoring.

## Known Limitations
Reservation expiry currently relies on subsequent reservation activity rather than a dedicated scheduled sweeper. The in-process rate limiter should be replaced with a distributed limiter for multi-instance production deployment. Payment processing is simulated for evaluation.

## Future Improvements
Add a scheduled reservation expiry worker, distributed rate limiting, production payment integration, deployed load testing and stronger recovery monitoring.
