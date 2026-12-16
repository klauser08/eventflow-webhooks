# Release verification

## EventFlow 1.1

[Tagged release and evidence](https://github.com/klauser08/eventflow-webhooks/releases/tag/v1.1.0) · [Public CI](https://github.com/klauser08/eventflow-webhooks/actions/workflows/ci.yml) · [Benchmark workflow](https://github.com/klauser08/eventflow-webhooks/actions/workflows/benchmark.yml)

| Check | Coverage |
|---|---|
| 7 unit tests | Canonicalization, signing, destination checks, retry classification and delays |
| 13 integration tests | Live SQL, Redis and HTTP. Separate fixtures for ingestion, recovery, routing, filtering, capacity, replay, timeout and credential handling |
| Browser | Login, endpoint creation and editing, four events, search, replay history, mobile layout and logout |
| Monitoring | Three Grafana dashboards with 14 panels and 18 PromQL queries. Checks include numeric samples, provisioning, datasource access and Chromium rendering |
| Recovery | Interrupt processes and replace Redis, then test two workers repairing a 20-event batch after ten test outbox rows are removed |

Local checks used PostgreSQL 17.12 and Redis 5.0.14.1 on Windows. Compose uses Redis 7. Backup and restore preserved both pending obligations and signing key decryption. The shuffled test run used seed 241. The k6 runs recorded zero HTTP failures across 1,000 unique submissions, 100 duplicates of one request and 3,601 steady submissions over 120 seconds. The duplicate run produced one successful delivery.

For the prior build see [CI on c6c37f6](https://github.com/klauser08/eventflow-webhooks/actions/runs/49838775477) and [100,000-event reconciliation](https://github.com/klauser08/eventflow-webhooks/actions/runs/49838828806). Controlled tests do not establish production capacity or exactly-once delivery.

## Historical results before publication

The following checks describe older builds with fewer tests and a single dashboard.

### 100k release checks

The release benchmark and full CI both ran with the PostgreSQL disconnect guard. The benchmark verified 100,000 accepted events, 100,000 successful deliveries and 100,000 distinct receiver IDs. Both tenants reconciled with zero HTTP errors and an empty outbox. See [the measurements](BENCHMARKS.md) and [raw results](../bench/results/actions-release.json).

CI passed six unit tests and four integration tests, including loss of a checked-out PostgreSQL client. Compose verified PostgreSQL 17.12, Redis 7.4.12, two workers, the browser flow, Prometheus and Grafana.

### Ubuntu and Docker Compose

The Compose checks passed on GitHub Actions. The validation job ran the TypeScript and lint checks, unit and integration tests, production build, HTTP smoke test and dependency audit. The Compose job built the Docker image, ran the migration and started the service stack with PostgreSQL 17.12, Redis 7.4.12 and two healthy workers.

Chrome exercised the application through the containerized web proxy. Prometheus reported three healthy targets. Grafana 12.1.0 returned the provisioned dashboard and forwarded a query to Prometheus. Chromium found all eight panel titles and a chart canvas. The first immediate query had no samples for the two rate panels. The updated check waits up to 90 seconds for finite values across all panels and validates the expected number of workers.

### Windows native run

The repeat run used Node 24.22.3, PostgreSQL 17.12, Redis 5.0.14.1, Fastify, BullMQ, Chrome, Prometheus 3.5.0 and k6 2.4.0. Services used isolated loopback ports. The original performance reports used the earlier database version documented in BENCHMARKS.md.

| Check | Evidence |
|---|---|
| Clean install and static checks | npm ci, TypeScript and ESLint passed. npm audit found zero known vulnerabilities. npm warned about the older ESLint 9, prom-client and transitive node-abort-controller packages |
| Automated tests | Six unit tests and two integration tests passed. The integration suite uses real SQL, Redis, a live receiver and concurrent HTTP clients |
| Idempotency | 100 concurrent identical requests produced one original acceptance, one stored event and one initial routing row. Reordered payloads matched. Conflicts, missing hints and a deliberately incorrect cache ID were checked |
| DNS and TLS settings | Alternating DNS answers and mixed public/private answers were rejected before connection. A mocked HTTPS transport confirmed the pinned address, original TLS name and redirect handling |
| Failure injection | A process running the actual fan-out transaction was killed during a blocked insert. Its SQL writes rolled back. The publisher was killed during a deliberate pause of test Redis. The API and an in-flight worker were killed and Redis was replaced empty. Recovery from the final interruption took 7.481 seconds with one stable ID across two requests. [Measurements](../bench/results/crash.json) |
| Backup restore | PostgreSQL 17.5 client utilities dumped a dedicated database and restored it into an empty database. All outbox rows matched. One routing obligation, one delivery and signing secret decryption were verified |
| Browser | Chrome signed in, created and edited a subscription, submitted four events, inspected HTTP 204 attempts, replayed a delivery, verified cycle 1, checked 390 px width and signed out. [Screenshot](screenshots/console.png) |
| Monitoring | Live Prometheus scraped API and worker every two seconds. Both reported up. All eight Grafana PromQL targets returned series. [Query results](../bench/results/prometheus.json) |
| Deployment files | Docker Compose 5.8.1 parsed all nine services. A separate GitHub Actions job is configured to start two workers, run Chrome and check dashboard provisioning and the Grafana datasource proxy |

### Local verification boundary

Docker Engine was unavailable. Windows Subsystem for Linux is not installed. The Compose CLI could parse configuration but could not connect to the engine named pipe. The container stack was therefore tested separately on GitHub Actions. Windows Application Control blocked the downloaded Redis 7.4.11 and Grafana 12.1.0 executables. Redis 5 triggered BullMQ's recommendation to upgrade to 6.2 or later. Prometheus used loopback targets in place of container DNS. The panel query checks do not establish that Grafana renders the dashboard.

The Windows browser test ran against the compiled native Next app. The test did not contact public webhook receivers or external customer services. External security review, long-duration stability, independent-host failover, recovery from a lost host and public TLS interoperability remain unverified.
