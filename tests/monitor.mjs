import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

const prom = process.env.PROM_URL ?? "http://127.0.0.1:9090";
async function query(expr) {
  const r = await fetch(
    prom + "/api/v1/query?query=" + encodeURIComponent(expr),
    { signal: AbortSignal.timeout(5000) },
  );
  const data = await r.json();
  assert.equal(data.status, "success", data.error);
  return data.data.result;
}
async function eventually(fn) {
  const until = Date.now() + 90000;
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      if (Date.now() >= until) throw e;
      await sleep(2000);
    }
  }
}
const up = await eventually(async () => {
  const targets = await query("up");
  for (const job of ["api", "worker"])
    assert(
      targets.some((x) => x.metric.job === job && x.value[1] === "1"),
      "Missing scrape for " + job,
    );
  if (process.env.EXPECTED_WORKERS) {
    assert.equal(
      targets.filter((t) => t.metric.job === "worker" && t.value[1] === "1")
        .length,
      Number(process.env.EXPECTED_WORKERS),
      "Expected a healthy Prometheus target for each worker",
    );
  }
  for (const kind of ["accepted", "SUCCEEDED"])
    assert(
      (await query('flow_actions_total{kind="' + kind + '"}')).some(
        (x) => Number(x.value[1]) > 0,
      ),
      "Missing counter " + kind,
    );
  return targets.map((t) => ({ job: t.metric.job, up: t.value[1] }));
});
for (const file of ["flow", "latency", "throughput"]) {
  const dashboard = JSON.parse(
    await readFile("ops/dashboard/" + file + ".json", "utf8"),
  );
  // Rate and increase require multiple scrapes after a new series first appears.
  const panels = await eventually(async () =>
    Promise.all(
      dashboard.panels.flatMap((p) =>
        p.targets.map(async (target) => {
          const rows = await query(target.expr);
          assert(
            rows.some((row) => Number.isFinite(Number(row.value[1]))),
            "No numeric samples for " + p.title,
          );
          return { title: p.title, series: rows.length };
        }),
      ),
    ),
  );
  console.log(JSON.stringify({ up, panels }, null, 2));
  if (process.env.GRAFANA_URL) {
    const base = new URL(process.env.GRAFANA_URL);
    assert(["localhost", "127.0.0.1"].includes(base.hostname));
    const headers = {
      authorization:
        "Basic " +
        Buffer.from("admin:" + process.env.GRAFANA_PASSWORD).toString("base64"),
    };
    await eventually(async () => {
      const r = await fetch(
        new URL("/api/dashboards/uid/" + dashboard.uid, base),
        { headers, redirect: "error" },
      );
      assert.equal(r.status, 200);
      assert.equal(
        (await r.json()).dashboard.panels.length,
        dashboard.panels.length,
      );
      const data = await fetch(
        new URL("/api/datasources/proxy/uid/flow/api/v1/query?query=up", base),
        { headers, redirect: "error" },
      );
      assert.equal(data.status, 200);
      assert(
        (await data.json()).data.result.some(
          (t) => t.metric.job === "worker" && t.value[1] === "1",
        ),
      );
    });
    console.log("Grafana provisioned dashboard and Prometheus proxy passed.");
    const { chromium, expect } = await import("@playwright/test");
    const browser = await chromium.launch({
      executablePath: process.env.BROWSER_BIN,
    });
    try {
      const page = await browser.newPage({
        viewport: { width: 1600, height: 2000 },
      });
      const login = await page.request.post(new URL("/login", base).href, {
        data: { user: "admin", password: process.env.GRAFANA_PASSWORD },
      });
      assert(login.ok(), "Grafana login failed");
      await page.goto(new URL("/d/" + dashboard.uid + "/eventflow", base).href);
      for (const panel of dashboard.panels) {
        await expect(
          page.getByText(panel.title, { exact: true }).first(),
        ).toBeVisible({ timeout: 30000 });
      }
      await expect(page.locator("canvas").first()).toBeVisible({
        timeout: 30000,
      });
      console.log(
        "All Grafana panel titles and chart canvas rendered in Chromium.",
      );
    } finally {
      await browser.close();
    }
  }
}
