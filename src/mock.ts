import { createServer } from "node:http";
let n = 0;
createServer((req, res) => {
  req.resume();
  if (req.url === "/health") return res.writeHead(200).end();
  if (req.method !== "POST" || req.url !== "/hook")
    return res.writeHead(404).end();
  console.log(
    JSON.stringify({ delivery: req.headers["webhook-id"], count: ++n }),
  );
  res.writeHead(n % Number(process.env.FAIL_EVERY) === 0 ? 503 : 204).end();
}).listen(9000, process.env.HOST ?? "127.0.0.1");
