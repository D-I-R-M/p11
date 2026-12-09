// Local development server: in-memory database, console notifier, REAL providers.
// Needs RAILRADAR_API_KEY in .env.local (git-ignored). No AWS account required.
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { handleRequest } from "./api";
import { loadConfig } from "./config";
import { buildDeps } from "./context";
import { OpenMeteoClient } from "./providers/weather";
import { RailRadarClient } from "./providers/railradar";
import { MemoryDb } from "./store/db";
import { recordProviderQuota } from "./store/repos";
import { runEvaluation } from "./services/evaluate";
import { runIngest } from "./services/ingest";
import { runMonitor } from "./services/monitor";
import { ConsoleNotifier } from "./services/notifier";

if (existsSync(".env.local")) {
  for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !process.env[m[1]!]) process.env[m[1]!] = m[2]!.replace(/^["']|["']$/g, "");
  }
}

const key = process.env.RAILRADAR_API_KEY;
const cfg = { ...loadConfig(), tableName: "local", topicArn: "local" };
const db = new MemoryDb();
const notifier = new ConsoleNotifier();
const client = key
  ? new RailRadarClient({ apiKey: async () => key, onQuota: (q) => recordProviderQuota(db, q) })
  : null;
if (!client) console.warn("RAILRADAR_API_KEY is not set: the app will report the provider as not configured.");

const deps = buildDeps({
  cfg,
  db,
  weather: new OpenMeteoClient({ apiKey: async () => process.env.OPEN_METEO_API_KEY }),
  notifier,
  rail: async () => client,
});

async function tick() {
  const now = deps.now();
  const rail = await deps.budgetedRail("ingest", now);
  if (!rail) return;
  await runIngest({ db, cfg, rail, now, deadlineMs: Date.now() + 120_000 });
  await runMonitor({ db, cfg, rail: await deps.budgetedRail("ingest", now), weather: deps.weather, notifier, now });
}
setInterval(() => tick().catch((e) => console.error("tick failed", e)), 15 * 60_000);
setInterval(() => runEvaluation(db, deps.now()).catch((e) => console.error("eval failed", e)), 6 * 3600_000);

const port = Number(process.env.PORT ?? 8787);
createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const url = new URL(req.url ?? "/", "http://localhost");
  const headers: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(",") : v;
  const out = await handleRequest(deps, {
    method: req.method ?? "GET",
    path: url.pathname,
    headers,
    body: chunks.length ? Buffer.concat(chunks).toString("utf8") : undefined,
    ip: req.socket.remoteAddress,
  });
  res.writeHead(out.status, out.headers);
  res.end(out.body);
}).listen(port, () => console.log(`Fog Mode dev server: http://localhost:${port}`));
