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
        <b>◈ EVENTFLOW</b>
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
      <header>
        <b>◈ EVENTFLOW</b>
        <span>
          {tenant.name} · {tenant.quota} req/s
          <small>
            {tenant.expires_at
              ? "Key expires " + new Date(tenant.expires_at).toLocaleString()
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
        <a href="http://localhost:8080/docs/" target="_blank" rel="noreferrer">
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
      </header>
      <h1>Delivery overview</h1>
      <section>
        {["PENDING", "PROCESSING", "RETRY_WAIT", "SUCCEEDED", "DEAD"].map(
          (s) => (
            <article key={s}>
              <small>{s.replace("_", " ")}</small>
              <strong>{stats.find((x) => x.state === s)?.total ?? 0}</strong>
            </article>
          ),
        )}
      </section>
      <nav>
        {tabs.map((x, i) => (
          <button
            disabled={busy}
            className={tab === i ? "active" : ""}
            key={x}
            onClick={() => run(() => load(i, 0))}
          >
            {x}
          </button>
        ))}
        <button disabled={busy} onClick={() => run(() => load())}>
          Refresh ↻
        </button>
      </nav>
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
            placeholder="Event type or part of an ID"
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
        {!rows.length && <p>No {tabs[tab].toLowerCase()} on this page.</p>}
        {rows.map((x) => (
          <div className="line" key={x.id}>
            <code title={x.id}>{x.id.slice(0, 12)}</code>
            <span className={x.state}>{x.url || x.kind || x.state}</span>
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
                : x.reason || new Date(x.created || x.started).toLocaleString()}
            </span>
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
                      const retry = readRetry(new FormData(e.currentTarget));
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
                            deliveries: await api("deliveries?event=" + x.id),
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
        <dialog open>
          <button onClick={() => setDetail(undefined)}>Close ×</button>
          <h2>{tab === 1 ? "Event timeline" : "Delivery attempts"}</h2>
          <pre>{JSON.stringify(detail, null, 2)}</pre>
        </dialog>
      )}
    </main>
  );
}
