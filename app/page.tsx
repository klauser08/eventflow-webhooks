"use client";
import { useState } from "react";
type Row = {
  id: string;
  name: string;
  quota: number;
  expires_at?: string | null;
  state: string;
  total: number;
  created: string;
  started: string;
  types: string[];
  url: string;
  circuit: string;
  latest: string;
  retry?: { mode: string; base_ms: number } | null;
  max_attempts: number;
  reason: string;
  kind: string;
  tries: number;
  cycle: number;
  attempts?: { cycle: number; n: number; started: string; result: string }[];
};
function RetryFields({ value }: { value?: Row["retry"] }) {
  return (
    <>
      <select
        name="policy"
        aria-label="Retry policy"
        defaultValue={value?.mode ?? ""}
      >
        <option value="">Server default</option>
        <option value="fixed">Fixed delay</option>
        <option value="exponential">Exponential jitter</option>
      </select>
      <label>
        Base ms{" "}
        <input
          type="number"
          name="base"
          min={100}
          max={60000}
          required
          defaultValue={value?.base_ms ?? 1000}
        />
      </label>
    </>
  );
}
function readRetry(f: FormData) {
  return f.get("policy")
    ? { mode: f.get("policy"), base_ms: Number(f.get("base")) }
    : null;
}
const tabs = ["Deliveries", "Events", "Endpoints", "Dead letters"];
const paths = [
  "M3 12h5l2 3h4l2-3h5M3 12l4-7h10l4 7v8H3z",
  "M14 2L4 14h7l-1 8 10-13h-7z",
  "M5 6h5v5H5zM14 14h5v5h-5zM10 8h6v6",
  "M12 3L2 20h20zM12 9v4m0 3v.1",
  "M12 3v9l5 3M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9",
  "M4 12a8 8 0 0 1 16 0M20 7v5h-5M20 12a8 8 0 0 1-16 0M4 17v-5h5",
  "M5 12l5 5L20 6",
  "M6 6l12 12M6 18L18 6",
];
function Icon({ i }: { i: number }) {
  return (
    <svg
      aria-hidden="true"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[i]} />
    </svg>
  );
}
const brand = (
  <b className="brand">
    <svg aria-hidden="true" width="32" height="32" viewBox="0 0 32 32">
      <rect width="32" height="32" rx="9" fill="#55e5c5" />
      <path fill="#102737" d="M6 8h21l-4 5H6zm0 7h15l-4 5H6zm0 7h9l-4 5H6z" />
    </svg>
    EventFlow
  </b>
);
const states = [
  "PENDING",
  "PROCESSING",
  "RETRY_WAIT",
  "SUCCEEDED",
  "DEAD",
  "CANCELLED",
];
const labels = [
  "Pending",
  "Processing",
  "Retry wait",
  "Succeeded",
  "Dead",
  "Cancelled",
];
const stamp = (d: string) =>
  new Date(d).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
export default function Console() {
  const [key, setKey] = useState(""),
    [tenant, setTenant] = useState<Row>(),
    [rows, setRows] = useState<Row[]>([]),
    [stats, setStats] = useState<Row[]>([]),
    [tab, setTab] = useState(0),
    [filters, setFilters] = useState(""),
    [offset, setOffset] = useState(0),
    [detail, setDetail] = useState<Row>(),
    [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false);
  async function api(
    path: string,
    body?: object,
    method = body ? "POST" : "GET",
    token = key,
  ) {
    const r = await fetch("/v1/" + path, {
      method,
      headers: {
        "x-api-key": token,
        "idempotency-key": crypto.randomUUID(),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: JSON.stringify(body),
    });
    const data = await r.json();
    if (!r.ok) throw Error(data.error);
    return data;
  }
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setMessage("");
    try {
      await fn();
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function load(i = tab, n = offset, query = filters) {
    const path = ["deliveries", "events", "endpoints", "deliveries"][i];
    const [list, counts] = await Promise.all([
      api(
        path +
          "?offset=" +
          n +
          (i === 3 ? "&state=DEAD" : i === 0 ? query : ""),
      ),
      api("stats"),
    ]);
    setFilters(i === 0 ? query : "");
    setTab(i);
    setOffset(n);
    setDetail(undefined);
    setRows(list);
    setStats(counts);
  }
  const notice = message && (
    <aside role="status">
      {message} <button onClick={() => setMessage("")}>Dismiss</button>
    </aside>
  );
  if (!tenant)
    return (
      <main className="login">
        {brand}
        <h1>Delivery console</h1>
        <p>
          Enter your tenant API key. It stays in this tab until you sign out or
          reload.
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            run(async () => {
              const t = await api("tenant");
              await load();
              setTenant(t);
            });
          }}
        >
          <input
            aria-label="API key"
            type="password"
            required
            placeholder="Tenant API key"
            value={key}
            onChange={(e) => setKey(e.target.value)}
          />
          <button disabled={busy}>Sign in →</button>
        </form>
        {notice}
      </main>
    );
  return (
    <main>
      <div className="rail">
        {brand}
        <nav aria-label="Workspace">
          {tabs.map((x, i) => (
            <button
              key={x}
              disabled={busy}
              aria-current={tab === i ? "page" : undefined}
              onClick={() => run(() => load(i, 0))}
            >
              <Icon i={i} />
              {x}
            </button>
          ))}
        </nav>
        <div className="account">
          <span>
            {tenant.name}
            <small>{tenant.quota} requests / second</small>
            <small>
              {tenant.expires_at
                ? "Key expires " +
                  new Date(tenant.expires_at).toLocaleDateString("en-GB", {
                    day: "numeric",
                    month: "short",
                    year: "numeric",
                  })
                : "Legacy key · rotate to set expiry"}
            </small>
          </span>
          <button
            onClick={() => {
              const name = prompt("Tenant name", tenant.name);
              if (name)
                run(async () =>
                  setTenant({
                    ...tenant,
                    ...(await api("tenant", { name }, "PUT")),
                  }),
                );
            }}
          >
            Rename
          </button>
          <a
            href="http://localhost:8080/docs/"
            target="_blank"
            rel="noreferrer"
          >
            API docs ↗
          </a>
          <button
            onClick={() => {
              if (confirm("Revoke the current key immediately?"))
                run(async () => {
                  const v = await api("rotate", {});
                  setKey(v.apiKey);
                  setTenant({ ...tenant, expires_at: v.expires_at });
                  setMessage("Save the new API key now · " + v.apiKey);
                });
            }}
          >
            Rotate key
          </button>
          <button onClick={() => location.reload()}>Sign out</button>
        </div>
      </div>
      <div className="workspace">
        <header>
          <div>
            <small>WORKSPACE / {tenant.name}</small>
            <h1>
              {
                [
                  "Delivery overview",
                  "Event stream",
                  "Endpoints",
                  "Dead letters",
                ][tab]
              }
            </h1>
          </div>
          <button
            disabled={busy}
            aria-label="Refresh ↻"
            onClick={() => run(() => load())}
          >
            <Icon i={5} />
            Refresh
          </button>
        </header>
        {(tab === 0 || tab === 3) && (
          <section aria-label="All deliveries">
            {states.map((s, i) => (
              <article key={s} className={s}>
                <span>
                  <Icon i={[4, 1, 5, 6, 3, 7][i]} />
                  {labels[i]}
                </span>
                <strong>{stats.find((x) => x.state === s)?.total ?? 0}</strong>
              </article>
            ))}
          </section>
        )}
        {notice}
        {tab === 0 && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const params = new URLSearchParams();
              new FormData(e.currentTarget).forEach((v, k) => {
                if (String(v).trim()) params.set(k, String(v).trim());
              });
              run(() => load(0, 0, "&" + params.toString()));
            }}
            onReset={() => run(() => load(0, 0, ""))}
          >
            <input
              name="q"
              aria-label="Search deliveries"
              maxLength={128}
              placeholder="Search event type or ID"
            />
            <input
              name="endpoint"
              aria-label="Endpoint ID"
              placeholder="Endpoint UUID"
            />
            <select name="state" aria-label="Delivery state">
              <option value="">All states</option>
              {[
                "PENDING",
                "PROCESSING",
                "RETRY_WAIT",
                "SUCCEEDED",
                "DEAD",
                "CANCELLED",
              ].map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
            <button disabled={busy}>Search</button>
            <button type="reset" disabled={busy}>
              Clear
            </button>
          </form>
        )}
        {tab === 1 && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              run(async () => {
                const result = await api("events", {
                  type: f.get("kind"),
                  payload: JSON.parse(String(f.get("payload"))),
                });
                setMessage("Accepted · " + result.id);
                await load(1, 0);
              });
            }}
          >
            <input name="kind" placeholder="order.created" required />
            <textarea name="payload" defaultValue='{"order":42}' required />
            <button disabled={busy}>Submit event</button>
          </form>
        )}
        {tab === 2 && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              run(async () => {
                const x = await api("endpoints", {
                  url: f.get("url"),
                  types: String(f.get("types"))
                    .split(",")
                    .map((s) => s.trim())
                    .filter(Boolean),
                  max_attempts: Number(f.get("tries")),
                  retry: readRetry(f),
                });
                setMessage("Save the signing secret now · " + x.secret);
                await load();
              });
            }}
          >
            <input
              name="url"
              type="url"
              required
              placeholder="https://example.com/hook"
            />
            <input name="types" placeholder="Types, blank for all" />
            <label>
              Attempts{" "}
              <input
                name="tries"
                type="number"
                defaultValue={5}
                min={1}
                max={20}
              />
            </label>
            <RetryFields />
            <button disabled={busy}>Add endpoint</button>
          </form>
        )}
        <div className="panel">
          {(tab === 0 || tab === 3) && (
            <div className="headings">
              <span>Event / Delivery ID</span>
              <span>Status</span>
              <span>Attempts</span>
              <span>Started</span>
              <span>Actions</span>
            </div>
          )}
          {!rows.length && <p>No {tabs[tab].toLowerCase()} on this page.</p>}
          {rows.map((x) => (
            <div
              key={x.id}
              className={"line " + (tab === 0 || tab === 3 ? "delivery" : "")}
            >
              {tab === 0 || tab === 3 ? (
                <>
                  <div>
                    <b>{x.kind}</b>
                    <code title={x.id}>{x.id.slice(0, 12)}</code>
                  </div>
                  <span className={x.state}>
                    {labels[states.indexOf(x.state)]}
                  </span>
                  <span className="tries">
                    {x.tries}
                    <span className="mobile-label">
                      {x.tries === 1 ? " attempt" : " attempts"}
                    </span>
                    {x.cycle > 0 && <small>Replay {x.cycle}</small>}
                  </span>
                  <time>
                    {stamp(x.started)}
                    {x.reason && <small>{x.reason}</small>}
                  </time>
                </>
              ) : (
                <>
                  <code title={x.id}>{x.id.slice(0, 12)}</code>
                  <b>{x.url || x.kind}</b>
                  <span>
                    {x.circuit
                      ? x.circuit +
                        " · " +
                        (x.latest || "No history") +
                        " · " +
                        (x.types.join(", ") || "All events") +
                        " · " +
                        x.max_attempts +
                        " attempts"
                      : x.reason ||
                        new Date(x.created || x.started).toLocaleString()}
                  </span>
                </>
              )}
              <div className="actions">
                {tab === 2 ? (
                  <>
                    <button
                      onClick={() => {
                        const types = prompt(
                          "Event types, separated by commas. Leave blank for all.",
                          x.types.join(", "),
                        );
                        if (types === null) return;
                        const n = prompt(
                          "Maximum attempts (1–20)",
                          String(x.max_attempts),
                        );
                        if (n)
                          run(async () => {
                            await api(
                              "endpoints/" + x.id,
                              {
                                types: types
                                  .split(",")
                                  .map((t) => t.trim())
                                  .filter(Boolean),
                                max_attempts: Number(n),
                              },
                              "PUT",
                            );
                            await load();
                          });
                      }}
                    >
                      Edit subscription
                    </button>
                    <details>
                      <summary>Retry policy</summary>
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          const retry = readRetry(
                            new FormData(e.currentTarget),
                          );
                          run(async () => {
                            await api(
                              "endpoints/" + x.id,
                              {
                                types: x.types,
                                max_attempts: x.max_attempts,
                                retry,
                              },
                              "PUT",
                            );
                            await load();
                            setMessage("Retry policy updated");
                          });
                        }}
                      >
                        <RetryFields value={x.retry} />
                        <button disabled={busy}>Save policy</button>
                      </form>
                    </details>
                    <button
                      onClick={() => {
                        if (confirm("Deactivate endpoint?"))
                          run(async () => {
                            await api("endpoints/" + x.id, undefined, "DELETE");
                            await load();
                          });
                      }}
                    >
                      Disable
                    </button>
                  </>
                ) : (
                  <button
                    onClick={() =>
                      run(async () => {
                        const data = await api(
                          (tab === 1 ? "events/" : "deliveries/") + x.id,
                        );
                        setDetail(
                          tab === 1
                            ? {
                                ...data,
                                deliveries: await api(
                                  "deliveries?event=" + x.id,
                                ),
                              }
                            : data,
                        );
                      })
                    }
                  >
                    Inspect
                  </button>
                )}
                {(tab === 1 || ["SUCCEEDED", "DEAD"].includes(x.state)) && (
                  <button
                    onClick={() => {
                      if (
                        confirm(
                          "Replay eligible deliveries? The receiver may see duplicates.",
                        )
                      )
                        run(async () => {
                          const data = await api(
                            "replays",
                            tab === 1 ? { event: x.id } : { ids: [x.id] },
                          );
                          setMessage("Requeued " + data.ids.length);
                          await load();
                        });
                    }}
                  >
                    Replay
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
        {tab !== 2 && (
          <nav>
            <button
              disabled={!offset || busy}
              onClick={() => run(() => load(tab, offset - 50))}
            >
              ← Previous
            </button>
            <span>Page {offset / 50 + 1}</span>
            <button
              disabled={rows.length < 50 || busy}
              onClick={() => run(() => load(tab, offset + 50))}
            >
              Next →
            </button>
          </nav>
        )}
        {detail && (
          <dialog
            ref={(node) => {
              if (node && !node.open) node.showModal();
            }}
            onCancel={() => setDetail(undefined)}
            aria-label="Inspector"
          >
            <button onClick={() => setDetail(undefined)}>Close ×</button>
            <h2>{tab === 1 ? "Event timeline" : "Delivery attempts"}</h2>
            <code>{detail.id}</code>
            {detail.attempts && (
              <>
                <p>
                  {detail.state} · Cycle {detail.cycle}
                </p>
                <ol>
                  {detail.attempts.map((a) => (
                    <li key={a.cycle + "-" + a.n}>
                      <strong>{a.result || "In progress"}</strong>
                      <small>
                        Cycle {a.cycle} · Attempt {a.n} · {stamp(a.started)}
                      </small>
                    </li>
                  ))}
                </ol>
              </>
            )}
            <details open={tab === 1}>
              <summary>JSON response</summary>
              <pre>{JSON.stringify(detail, null, 2)}</pre>
            </details>
          </dialog>
        )}
      </div>
    </main>
  );
}
