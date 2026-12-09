import type { Config } from "../config";
import { emitMetric, errInfo, log } from "../log";
import { ProviderError, QuotaExhaustedError, RateLimitedError, isNotFound, isNotRunning } from "../providers/errors";
import type { RailProvider } from "../providers/types";
import type { Db } from "../store/db";
import {
  getHistory,
  getProviderQuota,
  getRun,
  listWatch,
  markPolled,
  putIngestHealth,
  putRun,
  putStationGeo,
  type IngestHealth,
} from "../store/repos";
import { addDays, istDate, MIN_MS } from "../time";
import type { WatchItem } from "../types";
import { BudgetExceededError, type BudgetedRail } from "./governor";
import { syncWatchFromJourneys } from "./watch";

export interface IngestResult extends IngestHealth {
  considered: number;
}

/**
 * Polls live running status for the watched trains and stores every observation. These snapshots are
 * what the predictor reads ("today's running status") and what the nightly job scores forecasts against.
 */
export async function runIngest(args: {
  db: Db;
  cfg: Config;
  rail: BudgetedRail;
  now: number;
  deadlineMs: number; // wall-clock time after which we stop starting new calls
  backfillPerRun?: number;
}): Promise<IngestResult> {
  const { db, cfg, rail, now } = args;
  const out: IngestResult = { at: now, polled: 0, failed: 0, skippedForBudget: 0, considered: 0 };
  if (!(await db.lease("ingest", 10 * MIN_MS, now))) {
    log.info("ingest already running; skipping");
    return out;
  }
  await syncWatchFromJourneys(db, cfg, now);
  const watch = await listWatch(db, now);
  const due = watch
    .filter((w) => now - w.lastPolledAt >= w.intervalMin * MIN_MS)
    .sort((a, b) => a.priority - b.priority || a.lastPolledAt - b.lastPolledAt);
  out.considered = due.length;

  const today = istDate(now);
  let stop = false;
  for (const w of due) {
    if (stop || Date.now() > args.deadlineMs) break;
    if (rail.remaining <= 0) {
      out.skippedForBudget++;
      continue;
    }
    try {
      await pollTrain(db, rail, w, today);
      await markPolled(db, w.train, now);
      out.polled++;
    } catch (e) {
      if (e instanceof BudgetExceededError) {
        out.skippedForBudget++;
        continue;
      }
      if (e instanceof QuotaExhaustedError || e instanceof RateLimitedError) {
        out.lastError = (e as Error).message;
        stop = true;
        break;
      }
      if (isNotRunning(e) || isNotFound(e)) {
        await markPolled(db, w.train, now); // not running today: do not hammer it
        continue;
      }
      out.failed++;
      out.lastError = e instanceof ProviderError ? `${e.code}` : "unexpected";
      log.warn("poll failed", { train: w.train, ...errInfo(e) });
    }
  }

  // Cold start: give each high-priority train a week of history so its first forecast is not blind.
  let backfilled = 0;
  const cap = args.backfillPerRun ?? 3;
  if (!stop) {
    for (const w of due.filter((d) => d.priority <= 1)) {
      if (backfilled >= cap || rail.remaining < 20 || Date.now() > args.deadlineMs) break;
      backfilled += await backfillTrain(db, rail, w.train, today, cap - backfilled);
    }
  }

  await putIngestHealth(db, out);
  const q = await getProviderQuota(db);
  if (q?.remainingMonth != null) emitMetric("QuotaRemaining", q.remainingMonth);
  emitMetric("IngestPolled", out.polled);
  emitMetric("IngestFailed", out.failed);
  emitMetric("IngestSkippedForBudget", out.skippedForBudget);
  emitMetric("IngestBackfilled", backfilled);
  log.info("ingest done", { polled: out.polled, failed: out.failed, skipped: out.skippedForBudget, backfilled });
  return out;
}

async function pollTrain(db: Db, rail: RailProvider, w: WatchItem, today: string) {
  const current = await rail.live(w.train);
  await putRun(db, current);
  await putStationGeo(db, current);
  // A journey may depend on a specific run that differs from the auto-detected one.
  for (const d of w.dates) {
    if (d === current.startDate || d > today) continue;
    const have = await getRun(db, w.train, d);
    const done = have?.stops[have.stops.length - 1];
    if (done && (done.actArr !== null || done.actDep !== null)) continue; // finished run already recorded
    try {
      const run = await rail.live(w.train, d);
      await putRun(db, run);
    } catch (e) {
      if (e instanceof BudgetExceededError) break; // keep what we already learned from the primary poll
      if (!(isNotRunning(e) || isNotFound(e))) throw e;
    }
  }
}

async function backfillTrain(db: Db, rail: RailProvider, train: string, today: string, max: number): Promise<number> {
  const have = new Set((await getHistory(db, train, today, 8)).map((h) => h.date));
  let n = 0;
  for (let back = 1; back <= 7 && n < max; back++) {
    const d = addDays(today, -back);
    if (have.has(d)) continue;
    try {
      const run = await rail.live(train, d);
      await putRun(db, run);
      n++;
    } catch (e) {
      if (isNotRunning(e)) {
        n++; // consumed a call; remember nothing, the next day will retry other dates
        continue;
      }
      if (e instanceof BudgetExceededError || e instanceof QuotaExhaustedError || e instanceof RateLimitedError) break;
      if (e instanceof ProviderError && e.code === "HISTORICAL_NOT_INCLUDED") break;
      log.warn("backfill failed", { train, date: d, ...errInfo(e) });
      break;
    }
  }
  return n;
}
