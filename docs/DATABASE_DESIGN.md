# PostgreSQL design

```mermaid
erDiagram
 USERS ||--o{ TENANTS : owns
 TENANTS ||--|| API_KEYS : authenticates
 TENANTS ||--o{ EVENTS : submits
 TENANTS ||--o{ ENDPOINTS : configures
 EVENTS ||--o{ DELIVERIES : routes
 ENDPOINTS ||--o{ DELIVERIES : receives
 DELIVERIES ||--o{ ATTEMPTS : tries
 DELIVERIES ||--o{ DEAD_LETTERS : exhausts
 TENANTS ||--o{ REPLAYS : requests
 TENANTS ||--o{ AUDIT : records
 EVENTS ||--o| OUTBOX : pending
 DELIVERIES ||--o| OUTBOX : scheduled
```

Run the migrate command against an empty dedicated public schema. The runner takes a transaction advisory lock and applies migrations/001.sql once. Drizzle runs the migration check. Parameterized pg queries express locking and batch writes. Numbered upgrades run under the same lock. Version 2 adds nullable endpoint retry settings and keeps the default policy for existing rows.

Composite foreign keys enforce event, destination and delivery tenant agreement. Event keys are unique per tenant. The SHA-256 fingerprint covers the event type and recursively sorted object keys. Array order matters. JSON numbers use JavaScript precision, so use strings for high-precision values. Reject ambiguous large numeric identifiers at the producer. Keys remain reserved for the lifetime of retained events. Replay keys have a separate tenant namespace and retain the sorted selection fingerprint and returned IDs.

Only one delivery per event and endpoint exists. Attempts are unique within a cycle and retain their claim token. The outbox references exactly one source and uses its UUID. Owner tokens fence publisher updates. Partial indexes cover unrouted events, unfinished deliveries and active endpoint leases. Audit and replay selection details are historical snapshots.

## Retention

Successful routing and terminal delivery remove outbox rows transactionally. Completed and failed BullMQ jobs are removed because PostgreSQL retains the authoritative record. API keys are replaced during rotation. Endpoint deletion is soft. Event payloads, attempts, dead letters, replay keys and audit entries are retained indefinitely. There is no automatic personal data purge. Provision disk monitoring and agree on an archival and key-reuse policy before storing sensitive workloads.

## Query evidence

[Raw EXPLAIN ANALYZE results](../bench/results/plans.txt) were captured during sustained load using [plans.sql](../bench/plans.sql). The dispatch read used the dispatch index in 1.563 ms. The outstanding read used the partial index in 0.384 ms. The event history read took 39.824 ms including finding a sample tenant across the entire table. The application supplies tenant identity directly. These are individual read plans, excluding claim updates and network time. No before-and-after indexing improvement is claimed.
