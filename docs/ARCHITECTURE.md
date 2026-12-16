# Transaction boundaries

1. The API hashes the bearer key, resolves the tenant, spends one Redis token and waits for admission using Redis depth and due SQL outbox work. This bounded wait precedes the write transaction. It locks the tenant row before checking idempotency and reserving work. A fresh event and outbox row commit together. HTTP 202 follows commit. Identical retries return the first ID. Conflicting payloads get 409. An outage can temporarily prevent even duplicate responses.
2. A publisher inside every worker selects due rows with FOR UPDATE SKIP LOCKED. Each row gets a random owner and a 15-second claim. BullMQ receives only the stable task ID and kind outside the transaction. A successful publish moves the next check forward if the owner still matches. The row survives queue loss.
3. Routing updates the still-unrouted event, selects current subscriptions and creates deliveries plus outbox rows in one transaction. Empty type arrays match all types. A late registration before the selection can receive an older event. An empty match set still commits routed time. No retroactive routing occurs.
4. A worker locks the delivery and endpoint, checks remaining budget and concurrent leases, and asks Redis for circuit admission. A fresh token identifies both attempt and lease. HTTP starts after commit. A disabled endpoint cancels at the next claim. An in-flight call can still complete.
5. Finalization requires the current token and an unexpired lease. SQL writes the attempt, delivery result and outbox change or dead letter together. Circuit feedback follows commit. A Redis outage can lose feedback while preserving the result.

```mermaid
stateDiagram-v2
 [*] --> PENDING
 PENDING --> PROCESSING
 PENDING --> RETRY_WAIT
 PROCESSING --> SUCCEEDED
 PROCESSING --> DEAD
 PROCESSING --> RETRY_WAIT
 RETRY_WAIT --> PROCESSING
 PROCESSING --> PROCESSING: expired lease reclaimed
 RETRY_WAIT --> DEAD: budget exhausted
 PENDING --> CANCELLED: disabled
 RETRY_WAIT --> CANCELLED: disabled
 DEAD --> PENDING: replay
 SUCCEEDED --> PENDING: replay
```

SQL predicates and constraints enforce normal transitions inside the service. Direct SQL writers are trusted. Replays increment the cycle, reset the budget and preserve the same delivery ID. Downstream deduplication may intentionally suppress replayed side effects.
