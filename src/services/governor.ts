import type { Config } from "../config";
import type { RailProvider } from "../providers/types";
import type { LiveRun, TrainBetweenEntry, TrainSchedule } from "../types";
import { daysBetween, istDate } from "../time";
import type { Db } from "../store/db";
import { getProviderQuota, getSpendToday, recordSpend, type SpendKind } from "../store/repos";

/** Thrown when the day's call allowance for this traffic class is used up. Callers fall back to cached data. */
export class BudgetExceededError extends Error {
  constructor(public readonly kind: SpendKind) {
    super(`Provider call budget exhausted for ${kind}`);
    this.name = "BudgetExceededError";
  }
}

export interface BudgetState {
  remainingMonth: number | null;
  limitMonth: number | null;
  dailyAllowance: number;
  ingestLeft: number;
  onDemandLeft: number;
  daysUntilReset: number;
}

/** Next quota renewal date (YYYY-MM-DD, IST) on or after tomorrow. */
export function nextReset(today: string, resetDay: number): string {
  const [y, m] = today.split("-").map(Number) as [number, number];
  const cand = `${y}-${String(m).padStart(2, "0")}-${String(resetDay).padStart(2, "0")}`;
  if (daysBetween(today, cand) > 0) return cand;
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  return `${ny}-${String(nm).padStart(2, "0")}-${String(resetDay).padStart(2, "0")}`;
}

/**
 * Spread the remaining monthly provider quota evenly over the days left, keeping a reserve for
 * user-triggered requests. Until the first response teaches us the quota, assume a cautious figure.
 */
export async function budgetState(db: Db, cfg: Config, now: number): Promise<BudgetState> {
  const q = await getProviderQuota(db);
  const remaining = q?.remainingMonth ?? 600;
  const today = istDate(now);
  const days = Math.max(1, daysBetween(today, nextReset(today, cfg.quotaResetDay)));
  const perDay = Math.floor(remaining / days);
  const onDemandDaily = Math.min(cfg.onDemandDailyCap, Math.floor((perDay * cfg.onDemandReservePct) / 100));
  const ingestDaily = Math.max(0, perDay - onDemandDaily);
  const spent = await getSpendToday(db, now);
  return {
    remainingMonth: q?.remainingMonth ?? null,
    limitMonth: q?.limitMonth ?? null,
    dailyAllowance: perDay,
    ingestLeft: Math.max(0, ingestDaily - spent.ingest),
    onDemandLeft: Math.max(0, onDemandDaily - spent.ondemand),
    daysUntilReset: days,
  };
}

/** Wraps a provider so every call is counted against, and limited by, the day's allowance. */
export class BudgetedRail implements RailProvider {
  constructor(
    private readonly inner: RailProvider,
    private readonly db: Db,
    private readonly kind: SpendKind,
    private left: number,
    private readonly nowFn: () => number = Date.now,
  ) {}

  get remaining() {
    return this.left;
  }

  private async spend<T>(fn: () => Promise<T>): Promise<T> {
    if (this.left <= 0) throw new BudgetExceededError(this.kind);
    this.left--;
    await recordSpend(this.db, this.kind, this.nowFn());
    return fn();
  }
  schedule(n: string): Promise<TrainSchedule> {
    return this.spend(() => this.inner.schedule(n));
  }
  live(n: string, date?: string): Promise<LiveRun> {
    return this.spend(() => this.inner.live(n, date));
  }
  between(from: string, to: string, date: string): Promise<TrainBetweenEntry[]> {
    return this.spend(() => this.inner.between(from, to, date));
  }
}

