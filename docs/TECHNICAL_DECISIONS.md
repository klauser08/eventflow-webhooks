# Trade-offs

- PostgreSQL commit precedes acceptance. A tenant row lock serializes new writes for a single tenant. This simplifies capacity checks and duplicate handling but limits a hot tenant. Composite uniqueness remains the final guard.
- Keep the outbox row until routing or delivery finishes. This adds periodic reads and occasional duplicate publications. It makes Redis rebuildable. Claims are bounded, although the anti-join repair scan can still examine many rows.
- Run one fixed BullMQ queue with competing consumers. This avoids ephemeral tenant discovery and idle per-tenant workers. A large backlog can delay small tenants. Consider partitioning only after measuring queue contention.
- Store retry due times in SQL. A poller enqueues only due work. Poll delay and busy workers add latency. A durable retry does not depend on a separate Redis timer.
- Redis Lua uses server time. Closed calls share a generation. Opening the breaker rotates that generation, and each half-open probe owns a unique expiring generation. A stale result cannot close a newer circuit. Redis loss resets breaker and quota state.
- Default endpoint concurrency is conservative. Higher concurrency helped the local receiver, which does almost no work. A real service might rate-limit the same burst.
- The dashboard uses an in-memory tenant key. This avoids persistent browser credentials. It offers no user invitation, role separation or managed identity provider.
