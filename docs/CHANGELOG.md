# EventFlow changelog

## 1.1.0 · Delivery investigations

- View event types, attempt counts and replay cycles on desktop and mobile. Inspect individual HTTP outcomes in a dialog with expandable JSON.
- Include the event type in delivery list responses while preserving tenant filters.
- Split the long integration scenario into ten focused tests with fresh tenant data. Verify both attempt cycles in Chromium.
- Publish a captioned walkthrough, refreshed screenshots and public verification links.

This first tagged release also includes the retry policies, dashboards, key expiration and crash recovery introduced after the initial public snapshot. Back up PostgreSQL and stop older services before applying migrations 002 and 003 through the [upgrade procedure](../README.md). Existing endpoint defaults and legacy keys remain valid.

## 1.0 implementation report

## Bounded admission and 100k verification

Added a reproducible Actions benchmark, error-reason accounting, receiver-ID reconciliation and explicit PostgreSQL durability checks. The API now holds bursts in a bounded FIFO before starting an ingestion transaction. Publishers respect remaining queue space and fence their completion by ID and owner. Added protection for disconnects on checked-out PostgreSQL clients and regression tests for capacity, timeouts and rollback.

## Initial implementation

EventFlow uses new code and a fresh schema. The database, API, receiver signing contract and deployment layout require a new installation.

| Area | Change | Evidence |
|---|---|---|
| Acceptance | SQL commit, tenant uniqueness, canonical comparison, durable routing obligation | HTTP concurrency and conflict assertions |
| Routing | Single transaction, explicit routed time, pair uniqueness and zero-subscriber completion | Integration and disconnected transaction checks |
| Processing | One bounded queue, leased attempts, owner-checked results and reconciliation | Lost jobs, abandoned leases and process crash drill |
| Retry | Classified full jitter, capped Retry-After, SQL schedule, half-open token and durable failure history | Policy, circuit, 429, 503, timeout and replay checks |
| Security | Hashed rotating keys, scoped access, encrypted endpoint secrets, IP validation and signed envelopes | Unit tests and local receiver verification |
| Operations | Native Fastify processes, Next console, Swagger, Prometheus metrics and provisioned Grafana panels | Production build, Chrome interaction, live Prometheus scraping and dashboard queries. Docker Compose deployment and Grafana rendering passed on GitHub Actions |
| Measurement | Native HTTP benchmark, k6 driver, raw JSON results and SQL plans | See BENCHMARKS.md |
