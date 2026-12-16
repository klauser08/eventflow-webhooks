import http from "k6/http";
import { check } from "k6";
import exec from "k6/execution";
export const options = {
  ...(__ENV.DURATION
    ? {
        scenarios: {
          steady: {
            executor: "constant-arrival-rate",
            rate: Number(__ENV.RATE || 30),
            timeUnit: "1s",
            duration: __ENV.DURATION,
            preAllocatedVUs: Number(__ENV.CLIENTS || 20),
          },
        },
      }
    : {
        vus: Number(__ENV.CLIENTS || 20),
        iterations: Number(__ENV.N || 1000),
      }),
  thresholds: { checks: ["rate==1"] },
};
export default function () {
  const r = http.post(
    __ENV.URL + "/v1/events",
    JSON.stringify({
      type: "bench",
      payload: { text: "x".repeat(Number(__ENV.BYTES || 256)) },
    }),
    {
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": __ENV.KEY,
        "Idempotency-Key":
          __ENV.RUN +
          "-" +
          (__ENV.DUPLICATE ? "same" : exec.scenario.iterationInTest),
      },
    },
  );
  check(r, { accepted: (v) => v.status === 202 });
}
