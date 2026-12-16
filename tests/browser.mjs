import { chromium, expect } from "@playwright/test";
import { db, env, tenant } from "../src/db.ts";
import { mkdir } from "node:fs/promises";
if (
  env.MODE !== "test" ||
  !env.DATABASE_URL ||
  !env.MOCK_URL ||
  !env.WEB_URL ||
  !["localhost", "127.0.0.1"].includes(new URL(env.WEB_URL).hostname)
)
  throw Error("Use local test services only");
const browser = await chromium.launch({ executablePath: env.BROWSER_BIN });
try {
  const { apiKey } = await tenant("Order processing");
  const page = await browser.newPage({
    viewport: { width: 1360, height: 800 },
    locale: "en-US",
    timezoneId: "UTC",
  });
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const panel = page.locator(".panel");
  await page.goto(env.WEB_URL, { waitUntil: "networkidle" });
  await page.getByLabel("API key").fill(apiKey);
  await button("Sign in →").click();
  await button("Endpoints").click();
  await page.locator("input[name=url]").fill(env.MOCK_URL);
  await page.locator("input[name=types]").fill("order.created");
  await button("Add endpoint").click();
  await button("Dismiss").click();
  const answers = ["order.created,order.paid", "4"];
  page.on("dialog", async (d) => d.accept(answers.shift()));
  await button("Edit subscription").click();
  await expect(panel).toContainText("order.paid");
  await expect(panel).toContainText("4 attempts");
  await button("Events").click();
  for (const [type, n] of [
    ["order.created", 1201],
    ["order.paid", 1201],
    ["order.created", 1202],
    ["order.paid", 1202],
  ]) {
    await page.locator("input[name=kind]").fill(type);
    await page.locator("textarea").fill(JSON.stringify({ order: n }));
    await button("Submit event").click();
    await button("Dismiss").click();
    await expect(page.locator(".line").first()).toContainText(type);
  }
  await button("Deliveries").click();
  async function drain() {
    await expect(async () => {
      await button("Refresh ↻").click();
      await expect(page.locator(".line .SUCCEEDED")).toHaveCount(4, {
        timeout: 700,
      });
    }).toPass({ timeout: 20000 });
  }
  await drain();
  await page.getByLabel("Search deliveries").fill("ORDER.PAID");
  await page.getByLabel("Delivery state").selectOption("SUCCEEDED");
  await button("Search").click();
  await expect(page.locator(".line").first()).toContainText("order.paid");
  await expect(page.locator(".line")).toHaveCount(2);
  await button("Clear").click();
  await expect(page.locator(".line")).toHaveCount(4);
  await expect(page.locator("aside")).toHaveCount(0);
  await mkdir("docs/screenshots", { recursive: true });
  await page.screenshot({
    path: "docs/screenshots/console.png",
    fullPage: true,
  });
  await button("Inspect").first().click();
  await expect(page.locator("dialog")).toContainText("HTTP 204");
  await expect(page.locator("dialog li")).toHaveCount(1);
  await button("Close ×").click();
  await button("Replay").first().click();
  await button("Dismiss").click();
  await drain();
  await button("Inspect").first().click();
  await expect(page.locator("dialog")).toContainText("Cycle 1");
  await expect(page.locator("dialog li")).toHaveCount(2);
  await expect(page.locator("dialog li").last()).toContainText("Cycle 0");
  await page.mouse.move(0, 0);
  await page.screenshot({ path: "docs/screenshots/attempts.png" });
  await button("Close ×").click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect
    .poll(() =>
      page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    )
    .toBe(true);
  await page.screenshot({
    path: "docs/screenshots/mobile.png",
    fullPage: true,
  });
  await button("Sign out").click();
  await expect(page.getByLabel("API key")).toHaveValue("");
  expect(errors).toEqual([]);
  console.log(
    "Browser passed login, endpoint create/edit, four sends, attempts, replay, mobile width and logout.",
  );
} finally {
  await browser.close();
  await db.end();
}
