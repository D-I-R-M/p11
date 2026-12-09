import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Deps } from "./context";
import { errInfo, log } from "./log";
import { ProviderError } from "./providers/errors";
import {
  advise,
  makeCtx,
  ValidationError,
  type Advice,
} from "./services/advisor";
import { budgetState } from "./services/governor";
import { DataUnavailableError, SignalLoader, UnknownTrainError } from "./services/signals";
import {
  deleteJourney,
  getCalibration,
  getEval,
  getIngestHealth,
  getJourney,
  listJourneys,
  putJourney,
} from "./store/repos";
import { addDays, HOUR_MS, isDateString, istDate, MIN_MS } from "./time";
import type { Journey, LegInput } from "./types";
import { PAGE } from "./web/page.generated";

export interface HttpRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>; // lower-case keys
  body?: string;
  ip?: string;
}
export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

const MAX_BODY = 8 * 1024;

const trainNo = z.string().trim().regex(/^[0-9A-Za-z_/-]{1,20}$/, "invalid train number");
const station = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9]{1,8}$/, "invalid station code");
const legSchema = z.object({
  train: trainNo,
  from: station,
  to: station,
  date: z.string().refine(isDateString, "date must be YYYY-MM-DD"),
});
const adviceSchema = z.object({
  legs: z.array(legSchema).min(2).max(4),
  minTransferMin: z.number().int().min(5).max(180).optional(),
});
const journeySchema = adviceSchema.extend({
  email: z.string().trim().toLowerCase().email().max(254),
});

function secHeaders(nonce?: string): Record<string, string> {
  const csp = [
    "default-src 'none'",
    `script-src 'self'${nonce ? ` 'nonce-${nonce}'` : ""}`,
    `style-src 'self'${nonce ? ` 'nonce-${nonce}'` : ""}`,
    "img-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
  return {
    "content-security-policy": csp,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "permissions-policy": "geolocation=(), camera=(), microphone=()",
    "strict-transport-security": "max-age=63072000; includeSubDomains",
  };
}

function json(status: number, data: unknown, extra: Record<string, string> = {}): HttpResponse {
  return {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...secHeaders(), ...extra },
    body: JSON.stringify(data),
  };
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function safeEqualHex(a: string, b: string) {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && timingSafeEqual(x, y);
}

function bearer(req: HttpRequest): string | null {
  const h = req.headers["authorization"] ?? "";
  const m = /^Bearer\s+([A-Za-z0-9_-]{20,128})$/.exec(h);
  return m ? m[1]! : null;
}

async function rateLimit(deps: Deps, key: string, limit: number, windowSec: number): Promise<boolean> {
  const now = deps.now();
  const bucket = Math.floor(now / 1000 / windowSec);
  const n = await deps.db.incr(`RL#${key}`, String(bucket), "n", 1, Math.floor(now / 1000) + windowSec * 2);
  return n <= limit;
}

function maskEmail(e: string) {
  const [u, d] = e.split("@");
  return `${(u ?? "").slice(0, 1)}***@${d ?? ""}`;
}

function checkDates(legs: LegInput[], now: number) {
  const today = istDate(now);
  for (const l of legs) {
    if (l.date < addDays(today, -1) || l.date > addDays(today, 14)) {
      throw new ValidationError(`Date ${l.date} is outside the supported window (yesterday to 14 days ahead)`);
    }
  }
}

async function runAdvice(deps: Deps, legs: LegInput[], minTransfer: number, opts: { alternatives: boolean }): Promise<Advice> {
  const now = deps.now();
  checkDates(legs, now);
  const rail = await deps.budgetedRail("ondemand", now);
  const loader = new SignalLoader(deps.db, rail, deps.weather, now);
  const ctx = await makeCtx(deps.db, deps.cfg, rail, loader, now, { logPredictions: false, alternatives: opts.alternatives });
  return advise(ctx, { legs, minTransferMin: minTransfer });
}

export async function handleRequest(deps: Deps, req: HttpRequest): Promise<HttpResponse> {
  const method = req.method.toUpperCase();
  const path = req.path.replace(/\/+$/, "") || "/";
  try {
    if (method === "GET" && (path === "/" || path === "/index.html")) {
      const nonce = randomBytes(16).toString("base64");
      return {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...secHeaders(nonce) },
        body: PAGE.replaceAll("{{NONCE}}", nonce),
      };
    }
    if (req.body && req.body.length > MAX_BODY) return json(413, { error: "Request too large" });

    if (method === "GET" && path === "/api/health") return json(200, await health(deps));

    const trainMatch = /^\/api\/trains\/([0-9A-Za-z_/-]{1,20})$/.exec(path);
    if (method === "GET" && trainMatch) {
      const now = deps.now();
      if (!(await rateLimit(deps, `tr#${req.ip ?? "x"}`, 60, 60))) return json(429, { error: "Too many requests" });
      const rail = await deps.budgetedRail("ondemand", now);
      const loader = new SignalLoader(deps.db, rail, deps.weather, now);
      const s = await loader.schedule(trainMatch[1]!);
      return json(
        200,
        {
          number: s.number,
          name: s.name,
          type: s.type,
          source: s.source,
          destination: s.destination,
          runDays: s.runDays,
          route: s.route
            .filter((r) => r.isHalt)
            .map((r) => ({ code: r.code, name: r.name, arr: r.arr, dep: r.dep, arrDay: r.arrDay, depDay: r.depDay, km: r.distanceKm })),
        },
        { "cache-control": "private, max-age=3600" },
      );
    }

    if (method === "POST" && path === "/api/advice") {
      if (!(await rateLimit(deps, `adv#${req.ip ?? "x"}`, 30, 60))) return json(429, { error: "Too many requests" });
      const body = adviceSchema.parse(parseJson(req.body));
      const advice = await runAdvice(deps, body.legs, body.minTransferMin ?? deps.cfg.minTransferDefaultMin, {
        alternatives: true,
      });
      return json(200, advice);
    }

    if (method === "POST" && path === "/api/journeys") {
      const body = journeySchema.parse(parseJson(req.body));
      const ipKey = sha256(req.ip ?? "x").slice(0, 16);
      if (!(await rateLimit(deps, `jn#${ipKey}`, 5, 3600))) return json(429, { error: "Too many journeys created from this address" });
      if (!(await rateLimit(deps, `jm#${sha256(body.email).slice(0, 16)}`, 3, 86400))) {
        return json(429, { error: "Too many journeys for this e-mail address today" });
      }
      const active = (await listJourneys(deps.db)).filter((j) => j.expiresAt > deps.now());
      if (active.length >= deps.cfg.maxActiveJourneys) {
        return json(503, { error: "Fog Mode is at capacity: its data-provider quota cannot support more watched journeys right now." });
      }
      const minTransfer = body.minTransferMin ?? deps.cfg.minTransferDefaultMin;
      const advice = await runAdvice(deps, body.legs, minTransfer, { alternatives: false });
      const id = randomBytes(9).toString("base64url");
      const token = randomBytes(24).toString("base64url");
      const now = deps.now();
      const first = advice.legs[0]!;
      const last = advice.legs[advice.legs.length - 1]!;
      const journey: Journey = {
        id,
        legs: body.legs,
        minTransferMin: minTransfer,
        contact: { kind: "email", endpoint: body.email },
        tokenHash: sha256(token),
        createdAt: now,
        firstDepartureMs: first.from.schedMs,
        expiresAt: last.to.schedMs + 6 * HOUR_MS,
        state: { alerts: {}, sentEve: false, sentLeave: false, lastCheckedAt: null },
      };
      const arn = await deps.notifier.subscribe(journey.contact, id);
      if (arn) journey.subscriptionArn = arn;
      await putJourney(deps.db, journey);
      log.info("journey created", { id, legs: body.legs.length });
      return json(201, {
        id,
        token, // shown once; only its hash is stored
        expiresAt: journey.expiresAt,
        confirmEmail: true,
        advice,
      });
    }

    const jm = /^\/api\/journeys\/([A-Za-z0-9_-]{6,32})$/.exec(path);
    if (jm && (method === "GET" || method === "DELETE")) {
      const tok = bearer(req);
      const j = await getJourney(deps.db, jm[1]!);
      // Same answer for "missing" and "wrong token" so ids cannot be probed.
      if (!j || !tok || !safeEqualHex(j.tokenHash, sha256(tok))) return json(404, { error: "Journey not found" });
      if (method === "DELETE") {
        if (j.subscriptionArn) await deps.notifier.unsubscribe(j.subscriptionArn);
        await deleteJourney(deps.db, j.id);
        return json(200, { deleted: true });
      }
      const advice = await runAdvice(deps, j.legs, j.minTransferMin, { alternatives: true });
      return json(200, {
        id: j.id,
        legs: j.legs,
        minTransferMin: j.minTransferMin,
        email: maskEmail(j.contact.endpoint),
        createdAt: j.createdAt,
        expiresAt: j.expiresAt,
        lastCheckedAt: j.state.lastCheckedAt,
        advice,
      });
    }

    return json(404, { error: "Not found" });
  } catch (e) {
    return errorResponse(e);
  }
}

function parseJson(body: string | undefined): unknown {
  if (!body) throw new ValidationError("Request body is required");
  try {
    return JSON.parse(body);
  } catch {
    throw new ValidationError("Request body is not valid JSON");
  }
}

function errorResponse(e: unknown): HttpResponse {
  if (e instanceof z.ZodError) {
    return json(400, { error: e.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") });
  }
  if (e instanceof ValidationError) return json(400, { error: e.message });
  if (e instanceof UnknownTrainError) return json(404, { error: e.message });
  if (e instanceof DataUnavailableError) return json(503, { error: e.message });
  if (e instanceof ProviderError) return json(502, { error: "The railway data provider returned an error. Try again shortly." });
  log.error("unhandled", errInfo(e));
  return json(500, { error: "Something went wrong on our side." });
}

async function health(deps: Deps) {
  const now = deps.now();
  const [ing, ev, c1, c2, budget, journeys, rail] = await Promise.all([
    getIngestHealth(deps.db),
    getEval(deps.db),
    getCalibration(deps.db, 1, now),
    getCalibration(deps.db, 2, now),
    budgetState(deps.db, deps.cfg, now),
    listJourneys(deps.db),
    deps.rail().catch(() => null),
  ]);
  const active = journeys.filter((j) => j.expiresAt > now).length;
  const ageMin = ing ? Math.round((now - ing.at) / MIN_MS) : null;
  const stale = active > 0 && (ageMin === null || ageMin > 180);
  return {
    ok: !!rail && !stale,
    now,
    providerConfigured: !!rail,
    ingest: ing ? { ageMin, polled: ing.polled, failed: ing.failed, skippedForBudget: ing.skippedForBudget } : null,
    quota: {
      remainingMonth: budget.remainingMonth,
      limitMonth: budget.limitMonth,
      dailyAllowance: budget.dailyAllowance,
      daysUntilReset: budget.daysUntilReset,
    },
    model: {
      calibratedSamples: { lag1: Math.round(c1.n), lag2plus: Math.round(c2.n) },
      coefficients: { lag1: c1.beta.map((b) => +b.toFixed(2)) },
      evaluation: ev ?? null,
    },
    journeysWatched: active,
  };
}
