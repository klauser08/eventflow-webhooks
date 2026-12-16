# Trust model

Use TLS at ingress. Keep PostgreSQL, Redis, scrape routes, Grafana and the development receiver private. Provision tenants offline. Each has one random 256-bit API key stored as SHA-256. Rotation invalidates subsequent requests using the old key. In-flight requests may finish. All tenant keys are administrative within their own tenant. The console keeps its key in React state. Never paste secrets into logs, screenshots or issue reports.

Endpoint creation returns the signing secret once. AES-256-GCM protects it with a random nonce and endpoint UUID as authenticated data. Losing MASTER_KEY prevents delivery. Back up and restrict that key independently. Rotation of the master key requires a coordinated re-encryption process that is outside this release. Payloads, endpoint URLs and audit details remain readable by database operators. Keep credentials out of URLs.

## Receiver example

Use the raw UTF-8 body before parsing. The signature is lowercase hexadecimal HMAC-SHA256 over delivery ID, Unix seconds and raw body joined by dots. Header names are webhook-id, webhook-timestamp and webhook-signature. The verifier checks a five-minute window and compares equal-length bytes in constant time.

```ts
import { verify } from './src/security.ts'

export function authenticated(headers: Headers, rawBody: string, secret: string) {
  const value = (name: string) => headers.get(name) ?? ''
  return verify(secret, value('webhook-id'), value('webhook-timestamp'),
                rawBody, value('webhook-signature'))
}
```

On success, persist the delivery ID with a unique constraint in the same transaction as the side effect. Return 2xx for a duplicate already processed. Timestamp validation alone permits replay inside the window. Manual replay reuses the delivery ID.

## Network policy

Public endpoints require HTTPS on port 443. Userinfo and fragments are rejected. Validate all resolved addresses at registration and before every attempt. The client connects to one checked address with the original TLS server name and Host. It does not follow redirects or buffer response bodies. No user headers are allowed. The only exception is the exact configured mock path in MODE=test. Disable this mode for deployment. Add independent network egress controls for local routes, provider-specific infrastructure and metadata. Tests simulate alternating DNS answers, mixed private and public responses, pinned TLS connection settings and redirect rejection. Real external HTTPS delivery, a live DNS rebinding lab and an independent penetration test remain unverified.

Protect the private console and ingestion gateway with an upstream unauthenticated request limit. Tenant throttling begins after key lookup. Back up database records and restrict administrative SQL. Dependency audit results are point-in-time evidence.

## API key lifetime and recovery

Run migrations before upgrading the API. Version 3 leaves existing keys valid without expiry until rotated. New tenants and rotations use KEY_TTL_DAYS (default 90, range 1–365) on the issuing process. POST /v1/rotate accepts a shorter lifetime. GET /v1/tenant returns expires_at. The database clock determines expiration on each request. Expired keys return HTTP 401 and cannot rotate themselves.

An operator with database access can run `node --env-file=.env src/main.ts rotate-key TENANT_UUID` to replace a lost or expired key. This immediately invalidates the previous credential. Deliver the new key privately. Audit records include expiration but no plaintext credential.
