# EventFlow

[![CI](https://github.com/klauser08/eventflow-webhooks/actions/workflows/ci.yml/badge.svg)](https://github.com/klauser08/eventflow-webhooks/actions/workflows/ci.yml)

EventFlow delivers signed webhooks to multiple tenants' endpoints. A client can retry a submission with the same idempotency key, inspect each delivery attempt in the console and replay a failed delivery.

**TypeScript · Fastify · PostgreSQL · Redis · BullMQ · Next.js · Docker Compose**

[Watch the 38-second demo](https://github.com/klauser08/eventflow-webhooks/releases/download/v1.1.0/EventFlow-demo.mp4) · [Walkthrough](docs/WALKTHROUGH.md) · [Release checks](docs/VERIFICATION.md) · [Run locally](#start-locally-with-compose)

## What happens when a worker crashes?

The API returns HTTP 202 only after PostgreSQL commits both the event and a record of the work still owed. Workers can rebuild the queue from SQL after Redis loses its data. If a worker crashes after the receiver processes a request, the receiver may see the same delivery ID twice. Receivers should deduplicate by that ID.

| Test | Observed result |
| --- | --- |
| [100,000 submissions on c6c37f6](https://github.com/klauser08/eventflow-webhooks/actions/runs/49838828806) | 100,000 distinct acknowledgements, 100,000 successful deliveries, zero HTTP errors and an empty outbox |
| [Concurrent retries](tests/integration.test.ts) | 100 requests with one idempotency key created one event and one initial routing task |
| [Worker termination and Redis replacement](bench/results/crash.json) | Recovery in 7.48 seconds with two HTTP requests sharing one delivery ID |

The load test used 20 clients, two in-process workers and a local mock receiver. [Run the benchmark](https://github.com/klauser08/eventflow-webhooks/actions/workflows/benchmark.yml) or inspect the [test harness](tests/bench.ts).

![Delivery console with four successful test deliveries](docs/screenshots/console.png)

### Investigate a failed delivery

Open **Dead letters**, inspect the HTTP results and fix the receiver before replaying. Replay keeps the delivery ID and starts a new cycle. Search **Deliveries** by type or ID to check the outcome. Summary counts cover the whole tenant even when a filter is active.

[Attempt history](docs/screenshots/attempts.png) · [Mobile console](docs/screenshots/mobile.png)

## Architecture

```mermaid
flowchart LR
  Client --> API[Fastify]
  UI[Next.js console] --> API
  API -->|transaction| PG[(PostgreSQL)]
  API -->|quota| Redis[(Redis)]
  PG -->|outbox| Publisher
  Publisher --> Queue[BullMQ]
  Queue --- Redis
  Queue --> Workers
  Workers -->|claims and results| PG
  Workers -->|signed POST| Receiver
  Recovery --> PG
  Prometheus --> API
  Prometheus --> Workers
  Grafana --> Prometheus
```

## Start locally with Compose

Use Node 24 for key generation and Docker Compose v2. From the repository root run the following commands once.

```sh
node setup.mjs
docker compose build api
docker compose up --no-build -d --wait --scale worker=2
docker compose run --rm --no-deps api node src/main.ts tenant Demo
```

Wait for the migration to finish before provisioning the tenant. The last command prints the only plain copy of the API key. Store it privately. Open [the console](http://localhost:3000), sign in, add **http://mock:9000/hook** under Endpoints and leave the types field empty. Submit an event in Events. Refresh Deliveries and inspect the attempt. This mock exception is restricted to the development stack. Use [Swagger](http://localhost:8080/docs/), [Prometheus](http://localhost:9090) and [Grafana](http://localhost:3001) with the generated Grafana admin password.

Keep .env private and back up MASTER_KEY with access controls separate from the database.

## Native development

Install Node 24, PostgreSQL 17+ and Redis 7. Use an empty database and a dedicated Redis instance. Run `npm ci`, then `node setup.mjs` if .env does not exist. Edit DATABASE_URL and REDIS_URL to point to those services. The setup script creates credentials for Compose. It does not provision native databases. Use the same .env for every process.

```sh
node --env-file=.env src/main.ts migrate
node --env-file=.env src/main.ts tenant Demo
npm run build
```

Run each of the following in a separate terminal.

```sh
node --env-file=.env src/main.ts api
node --env-file=.env src/main.ts worker
node src/mock.ts
npm run web
```

Register **http://127.0.0.1:9000/hook** for native development. The server uses port 8080, the worker exposes health on 9091 and the console uses 3000. Give additional native workers distinct PORT values. See [configuration](docs/SYSTEM_DESIGN.md) for limits and production differences.

## Submit an event

Set KEY to the tenant API key in your shell. Use a new idempotency key for each logical event. Use the same key when retrying an ambiguous response.

```sh
curl -i http://127.0.0.1:8080/v1/events \
 -H "x-api-key: $KEY" -H 'idempotency-key: order-42' \
 -H 'content-type: application/json' \
 -d '{"type":"order.created","payload":{"order":42}}'
```

A 202 confirms SQL commit. Fan-out reads active subscriptions at routing time. Each matching endpoint gets a unique delivery. The worker claims it, signs the request and records success, a future retry or a dead letter. Replays preserve history. A receiver can process the request before the worker crashes, causing another request with the same delivery ID.

## Testing and trade-offs

The instrumented baseline rejected 10,568 requests when the queue filled. The [admission controller](src/admission.ts) now waits for capacity before starting a SQL transaction. This eliminated rejections in the measured rerun while increasing p95 acknowledgement latency for the lighter tenant. Sustained overload can still return HTTP 503 with Retry-After.

See the [testing guide](docs/TESTING.md), [release checks](docs/VERIFICATION.md) and [benchmark measurements](docs/BENCHMARKS.md). The initial public commit contains a release snapshot. The report separates earlier measurements from later public runs. The CI workflow tests this checkout against PostgreSQL 17, Redis 7 and the full Compose stack.

## Engineering notes

- [Architecture and lifecycle](docs/ARCHITECTURE.md) · [schema and ER diagram](docs/DATABASE_DESIGN.md) · [trade-offs](docs/TECHNICAL_DECISIONS.md)
- [API](docs/API_REFERENCE.md) · [security and signature verification](docs/SECURITY.md) · [failure recovery](docs/FAILURE_RECOVERY.md)
- [Implementation notes](docs/CHANGELOG.md) · [System design](docs/SYSTEM_DESIGN.md)

## Licensing

No redistribution license has been selected for EventFlow. Dependencies retain their own licenses.

## Grafana dashboards

Sign in to Grafana with the generated admin credentials after sending test traffic. [Latency](http://localhost:3001/d/eventflow-latency) estimates p50, p95 and p99 from cumulative histograms across live instances. Acknowledgement covers HTTP 202 event submissions, including duplicates. Cycle time runs from routing or replay to a terminal outcome. Restarting a process resets its contributions.

[Throughput](http://localhost:3001/d/eventflow-throughput) shows two-minute rates for new events, duplicate submissions, successful deliveries and retries. Wait for two Prometheus scrapes. Fan-out means delivery throughput can exceed ingestion. The [operations dashboard](http://localhost:3001/d/eventflow) covers backlog and health.

## Upgrading an existing database

Back up PostgreSQL and stop the old services. Apply `node --env-file=.env src/main.ts migrate` with the updated code before restarting. In the console, search Deliveries by type or ID and configure [retry policies](docs/API_REFERENCE.md) under Endpoints. Rotate legacy keys to enable [expiration](docs/SECURITY.md). New keys default to 90 days.

## Recovery drill

The [CI recovery job](.github/workflows/ci.yml) stops real child processes during routing, publication and delivery. A second phase tests two workers rebuilding a 20-event batch after queue replacement and partial outbox loss. Use the [isolated setup](docs/TESTING.md) to reproduce it. Never run the drill against a shared database.
