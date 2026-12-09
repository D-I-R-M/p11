import type { Db, Item } from "./db";
import { addDays, DAY_MS, istDate } from "../time";
import type {
  Calibration,
  Journey,
  LiveRun,
  QuotaInfo,
  TrainSchedule,
  WatchItem,
} from "../types";

const sec = (ms: number) => Math.floor(ms / 1000);

// ---------- schedules ----------
export const SCHEDULE_TTL_MS = 14 * DAY_MS;

export async function getSchedule(db: Db, no: string, now: number): Promise<TrainSchedule | undefined> {
  const it = await db.get<Item & { schedule: TrainSchedule }>(`SCHED#${no}`, "V");
  if (!it) return undefined;
  if (now - it.schedule.fetchedAt > SCHEDULE_TTL_MS) return undefined;
  return it.schedule;
}

export async function putSchedule(db: Db, s: TrainSchedule) {
  await db.put({ pk: `SCHED#${s.number}`, sk: "V", schedule: s, ttl: sec(s.fetchedAt + 30 * DAY_MS) });
}

// ---------- station coordinates (static reference data learned from the provider) ----------
export interface StationGeo {
  lat: number;
  lng: number;
}

export async function getStationGeo(db: Db, codes: string[]): Promise<Map<string, StationGeo>> {
  const uniq = [...new Set(codes)];
  const items = await db.batchGet<Item & StationGeo>(uniq.map((c) => ({ pk: `STN#${c}`, sk: "V" })));
  const m = new Map<string, StationGeo>();
  for (const i of items) m.set(i.pk.slice(4), { lat: i.lat, lng: i.lng });
  return m;
}

export async function putStationGeo(db: Db, run: LiveRun) {
  await Promise.all(
    run.stops
      .filter((s) => s.lat !== undefined && s.lng !== undefined)
      .map((s) => db.put({ pk: `STN#${s.code}`, sk: "V", lat: s.lat, lng: s.lng, name: s.name })),
  );
}

// ---------- live runs + per-train delay history ----------
export async function putRun(db: Db, run: LiveRun) {
  await db.put({
    pk: `RUN#${run.trainNumber}`,
    sk: run.startDate,
    run,
    ttl: sec(run.fetchedAt + 45 * DAY_MS),
  });
  // Compact per-day history: delay (min) at each stop that has actually been reached.
  const d: Record<string, number> = {};
  let reached = 0;
  for (const s of run.stops) {
    const known = s.actArr !== null || s.actDep !== null;
    const delay = s.delayArr ?? s.delayDep;
    if (known && delay !== null) {
      d[s.code] = delay;
      reached++;
    }
  }
  if (reached > 0) {
    await db.put({
      pk: `HIST#${run.trainNumber}`,
      sk: run.startDate,
      d,
      complete: reached >= run.stops.filter((s) => s.isHalt).length,
      ttl: sec(run.fetchedAt + 120 * DAY_MS),
    });
  }
}

export async function getRun(db: Db, no: string, startDate: string): Promise<LiveRun | undefined> {
  return (await db.get<Item & { run: LiveRun }>(`RUN#${no}`, startDate))?.run;
}

/** Most recent run we hold (by start date). */
export async function latestRun(db: Db, no: string): Promise<LiveRun | undefined> {
  const r = await db.query<Item & { run: LiveRun }>({ pk: `RUN#${no}`, reverse: true, limit: 1 });
  return r[0]?.run;
}

export interface HistoryDay {
  date: string;
  d: Record<string, number>;
}

/** Up to `days` most recent daily delay maps strictly before `before` (YYYY-MM-DD). */
export async function getHistory(db: Db, no: string, before: string, days = 14): Promise<HistoryDay[]> {
  const rows = await db.query<Item & { d: Record<string, number> }>({ pk: `HIST#${no}`, reverse: true, limit: days + 4 });
  return rows
    .filter((r) => r.sk < before && r.sk >= addDays(before, -days - 3))
    .map((r) => ({ date: r.sk, d: r.d }));
}

// ---------- prediction log (for self-evaluation) ----------
export interface PredictionLog {
  train: string;
  startDate: string;
  station: string;
  horizon: number;
  features: [number, number, number, number];
  mu: number;
  sd: number;
  baseSd: number; // sd / kappa at prediction time
  madeAt: number;
}

export async function logPrediction(db: Db, p: PredictionLog) {
  await db.put({
    pk: `PRED#${p.startDate}`,
    sk: `${p.train}#${p.station}#h${p.horizon}`,
    ...p,
    ttl: sec(p.madeAt + 60 * DAY_MS),
  });
}

export async function predictionsForDate(db: Db, startDate: string): Promise<PredictionLog[]> {
  return (await db.query<Item & PredictionLog>({ pk: `PRED#${startDate}` })) as unknown as PredictionLog[];
}

// ---------- calibration ----------
export const PRIOR_BETA: Calibration["beta"] = [0.5, 0.35, 0.8, 0.6];

export function defaultCalibration(now: number): Calibration {
  return { beta: [...PRIOR_BETA], kappa: 1, n: 0, A: new Array(16).fill(0), b: new Array(4).fill(0), updatedAt: now };
}

export async function getCalibration(db: Db, bucket: number, now: number): Promise<Calibration> {
  const it = await db.get<Item & { cal: Calibration }>("CAL", `H${bucket}`);
  return it?.cal ?? defaultCalibration(now);
}

export async function putCalibration(db: Db, bucket: number, cal: Calibration) {
  await db.put({ pk: "CAL", sk: `H${bucket}`, cal });
}

export interface EvalSummary {
  at: number;
  date: string;
  samples: number;
  maeMin: number;
  biasMin: number;
  coverage80: number; // share of actuals at or below the predicted P80 (target ~0.8)
  baselineMaeMin: number; // MAE of "tomorrow = today's delay" persistence
}

export async function putEval(db: Db, e: EvalSummary) {
  await db.put({ pk: "META", sk: "EVAL", eval: e });
}
export async function getEval(db: Db): Promise<EvalSummary | undefined> {
  return (await db.get<Item & { eval: EvalSummary }>("META", "EVAL"))?.eval;
}

// ---------- provider quota accounting ----------
export async function recordProviderQuota(db: Db, q: QuotaInfo) {
  await db.update("QUOTA", "PROVIDER", { ...q });
}
export async function getProviderQuota(db: Db): Promise<QuotaInfo | undefined> {
  const it = await db.get<Item & QuotaInfo>("QUOTA", "PROVIDER");
  return it ? { limitMonth: it.limitMonth, remainingMonth: it.remainingMonth, observedAt: it.observedAt } : undefined;
}

export type SpendKind = "ingest" | "ondemand";
export async function recordSpend(db: Db, kind: SpendKind, now: number, n = 1) {
  return db.incr(`QUOTA#${istDate(now)}`, "V", kind, n, sec(now + 40 * DAY_MS));
}
export async function getSpendToday(db: Db, now: number): Promise<{ ingest: number; ondemand: number }> {
  const it = await db.get<Item & { ingest?: number; ondemand?: number }>(`QUOTA#${istDate(now)}`, "V");
  return { ingest: it?.ingest ?? 0, ondemand: it?.ondemand ?? 0 };
}

// ---------- journeys ----------
export async function putJourney(db: Db, j: Journey) {
  await db.put({
    pk: `J#${j.id}`,
    sk: "V",
    gsi1pk: "ACTIVEJ",
    gsi1sk: `${new Date(j.expiresAt).toISOString()}#${j.id}`,
    journey: j,
    ttl: sec(j.expiresAt + 7 * DAY_MS),
  });
}
export async function getJourney(db: Db, id: string): Promise<Journey | undefined> {
  return (await db.get<Item & { journey: Journey }>(`J#${id}`, "V"))?.journey;
}
export async function deleteJourney(db: Db, id: string) {
  await db.delete(`J#${id}`, "V");
}
export async function listJourneys(db: Db): Promise<Journey[]> {
  const rows = await db.query<Item & { journey: Journey }>({ pk: "ACTIVEJ", index: "gsi1" });
  return rows.map((r) => r.journey);
}

// ---------- watch list (which trains the ingester polls) ----------
export async function syncWatch(
  db: Db,
  desired: Map<string, Pick<WatchItem, "priority" | "intervalMin" | "reasons" | "dates">>,
  now: number,
) {
  for (const [train, w] of desired) {
    await db.update("WATCH", train, {
      train,
      priority: w.priority,
      intervalMin: w.intervalMin,
      reasons: w.reasons,
      dates: w.dates,
      expiresAt: now + 36 * 3600_000,
      ttl: sec(now + 4 * DAY_MS),
    });
  }
}
export async function listWatch(db: Db, now: number): Promise<WatchItem[]> {
  const rows = await db.query<Item & WatchItem>({ pk: "WATCH" });
  return rows
    .filter((r) => (r.expiresAt ?? 0) > now)
    .map((r) => ({
      train: r.train,
      priority: r.priority,
      intervalMin: r.intervalMin,
      reasons: r.reasons ?? [],
      dates: r.dates ?? [],
      lastPolledAt: r.lastPolledAt ?? 0,
      expiresAt: r.expiresAt,
    }));
}
export async function markPolled(db: Db, train: string, now: number) {
  await db.update("WATCH", train, { lastPolledAt: now });
}

// ---------- generic short-lived cache ----------
export async function cacheGet<T>(db: Db, key: string): Promise<T | undefined> {
  return (await db.get<Item & { v: T }>(`CACHE#${key}`, "V"))?.v;
}
export async function cachePut<T>(db: Db, key: string, v: T, ttlMs: number, now: number) {
  await db.put({ pk: `CACHE#${key}`, sk: "V", v, ttl: sec(now + ttlMs) });
}

// ---------- ingest health ----------
export interface IngestHealth {
  at: number;
  polled: number;
  failed: number;
  skippedForBudget: number;
  lastError?: string;
}
export async function putIngestHealth(db: Db, h: IngestHealth) {
  await db.put({ pk: "META", sk: "INGEST", health: h });
}
export async function getIngestHealth(db: Db): Promise<IngestHealth | undefined> {
  return (await db.get<Item & { health: IngestHealth }>("META", "INGEST"))?.health;
}
