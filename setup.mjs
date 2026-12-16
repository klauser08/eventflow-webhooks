import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
const value = () => randomBytes(32).toString("hex");
const password = value();
writeFileSync(
  ".env",
  [
    "MASTER_KEY=" + value(),
    "POSTGRES_PASSWORD=" + password,
    "GRAFANA_PASSWORD=" + value(),
    "DATABASE_URL=postgres://flow:" + password + "@127.0.0.1:5432/flow",
    "REDIS_URL=redis://127.0.0.1:6379",
    "MODE=test",
    "MOCK_URL=http://127.0.0.1:9000/hook",
    "LOG=1",
  ].join("\n") + "\n",
  { flag: "wx", mode: 0o600 },
);
