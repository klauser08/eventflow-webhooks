import { test, vi, expect } from "vitest";
const { resolveHost, request } = vi.hoisted(() => ({
  resolveHost: vi.fn(),
  request: vi.fn(),
}));
vi.mock("node:dns/promises", () => ({ lookup: resolveHost }));
vi.mock("node:https", () => ({ request }));
import { target, post } from "../src/security.ts";
test("revalidate changing DNS and reject mixed address sets before connecting", async () => {
  const url = "https://orders.example.test/webhooks";
  const publicAddress = { address: "93.184.216.34", family: 4 };
  const privateAddress = { address: "10.0.0.1", family: 4 };
  resolveHost
    .mockResolvedValueOnce([publicAddress])
    .mockResolvedValueOnce([privateAddress])
    .mockResolvedValueOnce([publicAddress, privateAddress]);
  expect((await target(url)).address).toBe(publicAddress.address);
  for (let i = 0; i < 2; i++)
    expect((await post(url, "test", "id", "{}")).reason).toBe("blocked");
  expect(request).not.toHaveBeenCalled();
});
test("connect to the checked address while preserving TLS hostname, without following redirects", async () => {
  const destroy = vi.fn();
  resolveHost.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]);
  request.mockImplementationOnce((_, receive) => ({
    on: vi.fn(),
    end: () =>
      receive({
        headers: { location: "https://example.test/" },
        statusCode: 302,
        destroy,
      }),
  }));
  expect(
    (await post("https://orders.example.test/hook", "dummy", "id", "{}"))
      .status,
  ).toBe(302);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0][0]).toMatchObject({
    hostname: "93.184.216.34",
    servername: "orders.example.test",
    agent: false,
    headers: { host: "orders.example.test" },
  });
  expect(destroy).toHaveBeenCalledOnce();
});
