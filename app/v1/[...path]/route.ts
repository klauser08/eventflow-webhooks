import type { NextRequest } from "next/server";
async function proxy(req: NextRequest) {
  const { pathname, search } = req.nextUrl;
  if (!/^\/v1\/[a-z0-9/-]+$/.test(pathname))
    return new Response(null, { status: 400 });
  const headers = new Headers();
  for (const name of ["x-api-key", "idempotency-key", "content-type"]) {
    const v = req.headers.get(name);
    if (v) headers.set(name, v);
  }
  const response = await fetch(
    (process.env.API_ORIGIN || "http://127.0.0.1:8080") + pathname + search,
    {
      method: req.method,
      headers,
      body: req.body ?? undefined,
      duplex: "half",
      cache: "no-store",
      redirect: "error",
    } as RequestInit,
  );
  return new Response(response.body, {
    status: response.status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
}
export { proxy as GET, proxy as POST, proxy as PUT, proxy as DELETE };
