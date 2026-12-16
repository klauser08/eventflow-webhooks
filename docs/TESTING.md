# Reproducing the checks

Use Node 24 and npm. Install with npm ci. Keep a dedicated PostgreSQL database and Redis instance separate from application traffic. The tests start real workers which consume all jobs on the configured queue. They create durable test tenants and rows. Do not run against development data you need or any production services.

```sh
npm run check
npm run lint
npm test
npm run build
npm audit --audit-level=high
```

## Integration

Export DATABASE_URL, REDIS_URL, MASTER_KEY, MODE=test, MOCK_URL=http://127.0.0.1:17489/hook and TIMEOUT_MS=1000. Use a fresh random hex key from `node -p "require('crypto').randomBytes(32).toString('hex')"`. The native test entry points can also read those values from a private file.

```sh
node --env-file=.env.test node_modules/vitest/vitest.mjs run tests/integration.test.ts
node --env-file=.env.test tests/web.mjs
```

Append `-t "delivery search"` to the Vitest command to run a single scenario. Use `--sequence.shuffle.tests --sequence.seed=241` to reproduce the shuffled check. Start with fresh test databases for each run.

The Vitest integration suite starts Fastify, two worker instances and a real HTTP receiver. Tests cover concurrent migration and deduplication, transaction rollback, tenant isolation, endpoint controls, payload size, capacity, expiry fencing, a removed job, publication failure, rerouting after a disconnected transaction, retry and dead-letter history, signed delivery, timeout, replay, rotation, rate limiting, circuit ownership and stale probes. Forty parallel admissions contend for one probe. The web check requires the production build, binds port 17841 and checks server-rendered login HTML, tenant proxy, event creation and history, OpenAPI and metric text. For real browser interaction see the separate Playwright test below.

## Crash drill

Set REDIS_BIN to the absolute path of a local redis-server executable. Use an isolated database with no other workers. Ports 17630–17634 must be free. Run `node --env-file=.env.test tests/crash.ts`. The harness first checks database unavailability. It then kills the API after a committed response, the actual fan-out process during a blocked insert, the publisher after a claim and before queue publication, a worker during a hanging HTTP response and its own nonpersistent Redis process. A replacement worker must deliver the same ID and preserve both attempt records. Only child processes started by the test are terminated. The test uses a short 7.5-second lease. This is distinct from database disaster recovery.

## Verification boundary

Windows local checks used Node 24.22.3, a PostgreSQL server reporting 19.0 from the embedded Windows package and Redis 5.0.14.1. BullMQ warned that Redis 6.2 or later is recommended. Compose and CI use PostgreSQL 17 and Redis 7. Follow-up checks used PostgreSQL 17.12 successfully. Ubuntu Actions integration tests also passed against PostgreSQL 17.12 and Redis 7.4.12. Run CI before merging. For benchmark parameters and raw evidence see [BENCHMARKS.md](BENCHMARKS.md).

## Release drills

All commands below assume a private, disposable test environment. Point DATABASE_URL at an isolated PostgreSQL database. Keep the same MASTER_KEY for API, workers and restore verification.

- Browser. Start the production web app, worker, API and receiver. Set WEB_URL to http://127.0.0.1:3000, MODE=test and MOCK_URL to the exact configured receiver URL. Install Chromium with `npx playwright install chromium` or set BROWSER_BIN to a local Chrome executable. Run `npm run browser`. It creates a tenant, tests delivery and saves docs/screenshots/console.png.
- Monitoring. Run the browser drill first to generate traffic. Set PROM_URL to the local Prometheus URL and run `npm run monitor`. With GRAFANA_URL pointing to a local Grafana and GRAFANA_PASSWORD exported, the same script checks dashboard provisioning and queries the datasource proxy. Without those variables it checks only direct Prometheus responses.
- Restore. Use separate loopback databases, with the target empty and no other applications writing. Set PG_BIN to the directory containing pg_dump and pg_restore, RESTORE_URL to the empty target, and DATABASE_URL to the source. Use local PostgreSQL credential handling without passwords in these URLs. Run `npm run restore`. The temporary dump is removed on completion. The test leaves both databases in place for inspection.
- Crash. Use a separate disposable database. This drill intentionally holds table locks, kills its own test processes and pauses its own isolated Redis. It must never share the database with normal work. The test uses the real router and publisher, with PostgreSQL table locks to make the interruption repeatable.

The Docker job in .github/workflows/ci.yml starts a clean stack, runs the browser flow, and checks both monitoring services. See [release evidence](VERIFICATION.md) for the Windows and GitHub results.

The second phase submits 20 unique events with workers stopped. It removes 10 routing rows for these test events and replaces Redis again. Two workers must reconstruct the missing work, preserve all 20 event IDs, match 20 successful delivery IDs at the receiver and drain their outbox. The isolated recovery job runs both phases in CI.
