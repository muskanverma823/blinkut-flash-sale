# Deployment Load Test Report

Date: 27 December 2026
Target: Render deployment
Test: k6 safe flash-sale test

## Configuration
- Virtual users: 5
- Duration: 20 seconds
- Initial stock: 10
- Requests: 42

## Results
- Requests per second: 1.565
- p95 latency: 3.06 seconds
- Average latency: 1.60 seconds
- Successful checks: 42/42 (100%)
- Successful reservations: 10
- Consumed stock: 10
- Remaining stock: 0
- Oversell count: 0

## Interpretation
The inventory verification endpoint reported zero overselling.
All scripted response checks passed.

The built-in k6 HTTP failure rate was 71.42%. This includes expected
non-2xx responses such as sold-out (409) and throttled (429) responses,
so it must not be interpreted as the unexpected application error rate.

The p95 latency threshold of 2 seconds was not met. Further performance
optimization and a separately classified HTTP error-rate measurement
are needed.

## Scope
This was a low-load deployment smoke/load test with five virtual users.
It does not establish performance at the full flash-sale target scale.
