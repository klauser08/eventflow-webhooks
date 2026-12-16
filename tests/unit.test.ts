import { test, expect } from "vitest";
import { canonical } from "../src/db.ts";
import {
  allowed,
  policy,
  sign,
  verify,
  seal,
  open,
  target,
} from "../src/security.ts";
test("canonical ordering preserves arrays", () => {
  expect(canonical({ b: [1, 2], a: { y: 2, x: 1 } })).toBe(
    '{"a":{"x":1,"y":2},"b":[1,2]}',
  );
});
test("authentication binds bytes, id and time", () => {
  const ts = String(Math.floor(Date.now() / 1000)),
    s = sign("k", "id", ts, "{}");
  expect(verify("k", "id", ts, "{}", s)).toBe(true);
  expect(verify("k", "other", ts, "{}", s)).toBe(false);
  expect(verify("k", "id", "0", "{}", sign("k", "id", "0", "{}"))).toBe(false);
  expect(verify("k", "id", ts, "[]", s)).toBe(false);
  process.env.MASTER_KEY = "b".repeat(64);
  const cipher = seal("secret", "one");
  expect(open(cipher, "one")).toBe("secret");
  expect(() => open(cipher, "two")).toThrow();
});
test("deny nonpublic targets", async () => {
  for (const ip of [
    "127.0.0.1",
    "::ffff:127.0.0.1",
    "::1",
    "10.0.0.1",
    "169.254.169.254",
    "100.64.0.1",
    "192.168.0.1",
    "fc00::1",
    "168.63.129.16",
  ])
    expect(allowed(ip)).toBe(false);
  for (const u of [
    "http://example.org",
    "https://127.1",
    "https://user@host.example",
    "https://[::1]",
  ])
    await expect(target(u)).rejects.toThrow();
});
test("classify and cap retry budgets", () => {
  for (const status of [408, 425, 429, 503, 0])
    expect(policy({ status, reason: "test" }, 1, 2, 0).state).toBe(
      "RETRY_WAIT",
    );
  for (const status of [400, 401, 302, 404])
    expect(policy({ status, reason: "HTTP" }, 1, 2, 0).state).toBe("DEAD");
  expect(policy({ reason: "timeout" }, 2, 2, 0).state).toBe("DEAD");
  expect(policy({ reason: "network" }, 1, 2, 1e12).state).toBe("DEAD");
  expect(policy({ reason: "network", after: "99999" }, 1, 2, 0).delay).toBe(
    60000,
  );
});

test("fixed backoff respects retry headers, server cap and cycle age", () => {
  const retry = { mode: "fixed" as const, base_ms: 500 };
  expect(policy({ reason: "network" }, 2, 4, 0, retry).delay).toBe(500);
  expect(
    policy({ reason: "limited", status: 429, after: "2" }, 1, 4, 0, retry)
      .delay,
  ).toBe(2000);
  expect(policy({ reason: "network" }, 1, 4, 86400000, retry).state).toBe(
    "DEAD",
  );
  expect(
    policy({ reason: "network" }, 1, 4, 0, {
      mode: "exponential",
      base_ms: 200,
    }).delay,
  ).toBeLessThan(200);
});
