# From acceptance to replay

[Watch the captioned console recording](https://github.com/klauser08/eventflow-webhooks/releases/download/v1.1.0/EventFlow-demo.mp4)

| Time | Action | Implementation |
|---|---|---|
| 00:00 | Review the first three successful deliveries. | [Console](../app/page.tsx) |
| 00:04 | Submit order.refunded while the receiver returns HTTP 503. The API acknowledges the committed event. | [Ingestion and outbox](../src/db.ts) |
| 00:12 | Inspect the dead letter. Two attempts exhausted the configured budget. | [Worker](../src/worker.ts) |
| 00:20 | Restore the receiver and replay. The delivery ID remains stable. | [Replay handler](../src/api.ts) |
| 00:27 | Search for refunded. Inspect cycle 1 and the two failures in cycle 0. | [Browser assertions](../tests/browser.mjs) |

![Replay inspector showing two successful cycles in the browser test](screenshots/attempts.png)

## Trace the design decisions

1. Submit a request twice with the same idempotency key. The IDs should match. Change the payload under that key and expect HTTP 409.
2. Inspect the [admission controller](../src/admission.ts). Waiting before the SQL transaction avoids tying up database connections during bursts. The trade-off is additional acknowledgement latency.
3. Follow the [crash drill](../tests/crash.ts). A receiver may process a request before a worker records success. Deduplicate side effects atomically with the delivery ID.
4. Compare a retry with a replay. A retry consumes the current attempt budget. Replay starts a new cycle while preserving prior attempts.

The video uses a local receiver with a two-attempt policy. A separate browser test generated the screenshots using four successful sends and one replay.
