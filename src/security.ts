import {
  createHmac,
  createCipheriv,
  createDecipheriv,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as https } from "node:https";
import { request as http } from "node:http";
import ip from "ipaddr.js";
import { env, setting } from "./db.ts";
export const timeout = setting("TIMEOUT_MS", 5000);
export function master() {
  if (!/^[a-f0-9]{64}$/i.test(env.MASTER_KEY ?? ""))
    throw Error("MASTER_KEY must contain 64 hex digits");
  return Buffer.from(env.MASTER_KEY!, "hex");
}
export function seal(s: string, id: string) {
  const iv = randomBytes(12),
    c = createCipheriv("aes-256-gcm", master(), iv);
  c.setAAD(Buffer.from(id));
  return Buffer.concat([iv, c.update(s), c.final(), c.getAuthTag()]).toString(
    "base64",
  );
}
export function open(s: string, id: string) {
  const b = Buffer.from(s, "base64"),
    c = createDecipheriv("aes-256-gcm", master(), b.subarray(0, 12));
  c.setAAD(Buffer.from(id));
  c.setAuthTag(b.subarray(-16));
  return Buffer.concat([c.update(b.subarray(12, -16)), c.final()]).toString();
}
export const sign = (secret: string, id: string, ts: string, body: string) =>
  createHmac("sha256", secret).update([id, ts, body].join(".")).digest("hex");
export function verify(
  secret: string,
  id: string,
  ts: string,
  body: string,
  sig: string,
) {
  return (
    /^\d+$/.test(ts) &&
    Math.abs(Date.now() / 1000 - Number(ts)) <= 300 &&
    /^[a-f0-9]{64}$/.test(sig) &&
    timingSafeEqual(Buffer.from(sig), Buffer.from(sign(secret, id, ts, body)))
  );
}
export function allowed(address: string) {
  const a = ip.parse(address);
  return (
    a.range() === "unicast" &&
    (a.kind() === "ipv4" || a.toByteArray()[0] >> 5 === 1) &&
    address !== "168.63.129.16"
  );
}
export async function target(raw: string) {
  const u = new URL(raw);
  if (
    env.MODE === "test" &&
    raw === env.MOCK_URL &&
    /^http:\/\/(127\.0\.0\.1|mock):\d+\/hook$/.test(raw)
  )
    return { u, mock: true };
  if (
    u.protocol !== "https:" ||
    u.port ||
    u.username ||
    u.password ||
    u.hash ||
    !u.hostname.includes(".") ||
    u.hostname.endsWith(".")
  )
    throw Error("destination");
  const answers = await Promise.race([
    lookup(u.hostname, { all: true }),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(Error("dns")), timeout).unref(),
    ),
  ]);
  if (!answers.length || answers.some((x) => !allowed(x.address)))
    throw Error("destination");
  return { u, mock: false, address: answers[0].address };
}
export type Result = { status?: number; reason: string; after?: string };
export async function post(
  raw: string,
  secret: string,
  id: string,
  body: string,
): Promise<Result> {
  try {
    const { u, mock, address } = await target(raw);
    const ts = String(Math.floor(Date.now() / 1000));
    return await new Promise<Result>((resolve, reject) => {
      const req = (mock ? http : https)(
        {
          hostname: address ?? u.hostname,
          port: u.port || 443,
          servername: u.hostname,
          path: u.pathname + u.search,
          method: "POST",
          agent: false,
          signal: AbortSignal.timeout(timeout),
          headers: {
            host: u.host,
            "content-type": "application/json",
            "webhook-id": id,
            "webhook-timestamp": ts,
            "webhook-signature": sign(secret, id, ts, body),
          },
        },
        (res) => {
          resolve({
            status: res.statusCode,
            reason: "HTTP " + res.statusCode,
            after: res.headers["retry-after"],
          });
          res.destroy();
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  } catch (e) {
    const err = e as Error;
    return {
      reason:
        err.message === "destination"
          ? "blocked"
          : err.name === "AbortError"
            ? "timeout"
            : "network",
    };
  }
}
export function policy(
  r: Result,
  n: number,
  limit: number,
  elapsed: number,
  retry?: { mode: "fixed" | "exponential"; base_ms: number } | null,
) {
  const s = r.status ?? 0;
  if (s >= 200 && s < 300)
    return { state: "SUCCEEDED", delay: 0, transient: false };
  const transient =
    r.reason !== "blocked" &&
    (!s || s === 408 || s === 425 || s === 429 || s >= 500);
  const cap = setting("MAX_DELAY_MS", 60000);
  const a = r.after ?? "";
  const wait = /^\d+$/.test(a) ? Number(a) * 1000 : Date.parse(a) - Date.now();
  const delay = Math.floor(
    Math.min(
      cap,
      Math.max(
        wait || 0,
        retry?.mode === "fixed"
          ? retry.base_ms
          : Math.random() *
              Math.min(
                cap,
                (retry?.base_ms ?? setting("BASE_MS", 1000)) * 2 ** (n - 1),
              ),
      ),
    ),
  );
  return {
    state:
      transient &&
      n < limit &&
      elapsed + delay < setting("MAX_AGE_MS", 86400000)
        ? "RETRY_WAIT"
        : "DEAD",
    delay,
    transient,
  };
}
