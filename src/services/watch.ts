import type { Config } from "../config";
import type { Db } from "../store/db";
import { getSchedule, listJourneys, syncWatch } from "../store/repos";
import { addDays, HOUR_MS, istDate } from "../time";
import type { WatchItem } from "../types";

type Desired = Pick<WatchItem, "priority" | "intervalMin" | "reasons" | "dates">;
const INTERVAL: Record<WatchItem["priority"], number> = { 0: 30, 1: 90, 2: 180, 3: 240 };

function merge(m: Map<string, Desired>, train: string, priority: WatchItem["priority"], reason: string, dates: string[] = []) {
  const cur = m.get(train);
  if (!cur) {
    m.set(train, { priority, intervalMin: INTERVAL[priority], reasons: [reason], dates: [...dates] });
    return;
  }
  const p = Math.min(cur.priority, priority) as WatchItem["priority"];
  m.set(train, {
    priority: p,
    intervalMin: INTERVAL[p],
    reasons: [...new Set([...cur.reasons, reason])].slice(0, 6),
    dates: [...new Set([...cur.dates, ...dates])],
  });
}

/**
 * Decide which trains the ingester should poll: those in upcoming journeys (closer departure = more frequent),
 * the rake partner of each (its lateness feeds tomorrow's departure), and an optional operator watchlist.
 */
export async function syncWatchFromJourneys(db: Db, cfg: Config, now: number): Promise<number> {
  const desired = new Map<string, Desired>();
  const today = istDate(now);
  for (const j of await listJourneys(db)) {
    if (j.expiresAt <= now) continue;
    const hoursToGo = (j.firstDepartureMs - now) / HOUR_MS;
    if (hoursToGo > 96) continue;
    // closer departure = fresher data: <=8 h (or in progress) every 30 min, <=36 h every 90 min, else every 3 h
    const prio: WatchItem["priority"] = hoursToGo <= 8 ? 0 : hoursToGo <= 36 ? 1 : 2;
    for (const leg of j.legs) {
      // The run this leg rides starts on (boarding date - days already travelled at the boarding station).
      const s = await getSchedule(db, leg.train, now);
      const board = s?.route.find((r) => r.code === leg.from);
      const startDate = board ? addDays(leg.date, -(board.depDay - 1)) : null;
      const dates = startDate && startDate <= today ? [startDate] : [];
      merge(desired, leg.train, prio, `journey:${j.id.slice(0, 4)}`, dates);
      if (s?.returnTrain) merge(desired, s.returnTrain, 2, `rake-of:${leg.train}`);
    }
  }
  for (const t of cfg.watchTrains) merge(desired, t, 3, "watchlist");
  await syncWatch(db, desired, now);
  return desired.size;
}

