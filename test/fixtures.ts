// Test doubles ONLY. Production code never fabricates data; these exist to exercise the logic offline.
import type { Config } from "../src/config";
import { buildDeps, type Deps } from "../src/context";
import type { RailProvider } from "../src/providers/types";
import { ProviderError } from "../src/providers/errors";
import type { WeatherHour, WeatherProvider } from "../src/providers/weather";
import { ConsoleNotifier } from "../src/services/notifier";
import { MemoryDb } from "../src/store/db";
import { DAY_MS, HOUR_MS, MIN_MS, addDays, dowOf, istMidnight, timetableMs, type Dow } from "../src/time";
import type { LiveRun, LiveStop, RouteStop, TrainBetweenEntry, TrainSchedule } from "../src/types";

export const TODAY = "2026-12-09";
export const NOW = istMidnight(TODAY) + 20 * HOUR_MS; // 20:00 IST

export const ALL_DAYS: Dow[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

export interface StopSpec {
  code: string;
  name?: string;
  arr?: string | null;
  dep?: string | null;
  km: number;
  day?: number;
  lat?: number;
  lng?: number;
}

export function mkSchedule(o: {
  number: string;
  name?: string;
  stops: StopSpec[];
  returnTrain?: string | null;
  runDays?: Dow[];
}): TrainSchedule {
  const route: RouteStop[] = o.stops.map((s, i) => ({
    seq: i + 1,
    code: s.code,
    name: s.name ?? s.code,
    arr: s.arr === undefined ? (i === 0 ? null : s.dep ?? null) : s.arr,
    dep: s.dep === undefined ? (i === o.stops.length - 1 ? null : s.arr ?? null) : s.dep,
    arrDay: s.day ?? 1,
    depDay: s.day ?? 1,
    distanceKm: s.km,
    isHalt: true,
    ...(s.lat !== undefined ? { lat: s.lat, lng: s.lng! } : {}),
  }));
  return {
    number: o.number,
    name: o.name ?? `Train ${o.number}`,
    type: "Superfast Express",
    source: { code: route[0]!.code, name: route[0]!.name },
    destination: { code: route[route.length - 1]!.code, name: route[route.length - 1]!.name },
    runDays: o.runDays ?? ALL_DAYS,
    returnTrain: o.returnTrain ?? null,
    route,
    fetchedAt: NOW,
  };
}

/** Live run for a schedule: delays[i] = minutes late at stop i; reached = number of stops already passed. */
export function mkLive(s: TrainSchedule, startDate: string, delays: number[], reached: number, fetchedAt = NOW): LiveRun {
  const stops: LiveStop[] = s.route.map((r, i) => {
    const sa = r.arr ? timetableMs(startDate, r.arrDay, r.arr) : null;
    const sd = r.dep ? timetableMs(startDate, r.depDay, r.dep) : null;
    const d = delays[i] ?? null;
    const done = i < reached;
    return {
      seq: r.seq,
      code: r.code,
      name: r.name,
      isHalt: true,
      ...(r.lat !== undefined ? { lat: r.lat, lng: r.lng! } : {}),
      distanceKm: r.distanceKm,
      schedArr: sa,
      schedDep: sd,
      actArr: done && sa !== null && d !== null ? sa + d * MIN_MS : null,
      actDep: done && sd !== null && d !== null ? sd + d * MIN_MS : null,
      delayArr: d,
      delayDep: d,
    };
  });
  return {
    trainNumber: s.number,
    trainName: s.name,
    startDate,
    status: "running",
    delayMinutes: delays[Math.max(0, reached - 1)] ?? null,
    lastUpdatedAt: fetchedAt,
    fetchedAt,
    cancelled: false,
    exceptions: [],
    returnTrain: s.returnTrain,
    stops,
  };
}

export class FakeRail implements RailProvider {
  schedules = new Map<string, TrainSchedule>();
  liveByDate = new Map<string, LiveRun>(); // key: no|date
  liveCurrent = new Map<string, LiveRun>();
  betweenMap = new Map<string, TrainBetweenEntry[]>(); // key: from|to|date
  calls: string[] = [];
  failLive = false;

  addSchedule(s: TrainSchedule) {
    this.schedules.set(s.number, s);
  }
  addRun(r: LiveRun, current = true) {
    this.liveByDate.set(`${r.trainNumber}|${r.startDate}`, r);
    if (current) this.liveCurrent.set(r.trainNumber, r);
  }
  async schedule(n: string) {
    this.calls.push(`schedule:${n}`);
    const s = this.schedules.get(n);
    if (!s) throw new ProviderError("not found", 404, "TRAIN_NOT_FOUND");
    return s;
  }
  async live(n: string, date?: string) {
    this.calls.push(`live:${n}:${date ?? "current"}`);
    if (this.failLive) throw new ProviderError("boom", 503, "UPSTREAM", true);
    const r = date ? this.liveByDate.get(`${n}|${date}`) : this.liveCurrent.get(n);
    if (!r) throw new ProviderError("not running", 422, "TRAIN_NOT_RUNNING");
    return r;
  }
  async between(from: string, to: string, date: string) {
    this.calls.push(`between:${from}:${to}:${date}`);
    return this.betweenMap.get(`${from}|${to}|${date}`) ?? [];
  }
}

export class FakeWeather implements WeatherProvider {
  calls = 0;
  constructor(private readonly vis: number | ((t: number, i: number) => number) = 10000) {}
  async hourly(points: { lat: number; lng: number }[]): Promise<WeatherHour[][]> {
    this.calls++;
    const start = istMidnight(addDays(TODAY, -2));
    return points.map((_, i) =>
      Array.from({ length: 24 * 8 }, (_, h) => {
        const t = start + h * HOUR_MS;
        const v = typeof this.vis === "function" ? this.vis(t, i) : this.vis;
        return { t, visibilityM: v, rh: 80, tempC: 12, dewC: 8, windKmh: 10 };
      }),
    );
  }
}

export const testConfig: Config = {
  tableName: "t",
  topicArn: "arn:test",
  secretPrefix: "/fogmode/test",
  watchTrains: [],
  maxActiveJourneys: 5,
  quotaResetDay: 1,
  onDemandReservePct: 30,
  onDemandDailyCap: 150,
  minTransferDefaultMin: 20,
  allowSms: false,
  appBaseUrl: "",
};

export function mkDeps(rail: FakeRail | null, weather: WeatherProvider = new FakeWeather(), now = NOW) {
  const db = new MemoryDb(() => now);
  const notifier = new ConsoleNotifier();
  const deps: Deps = buildDeps({ cfg: testConfig, db, weather, notifier, rail: async () => rail, now: () => now });
  return { deps, db, notifier };
}

/** Route used across tests: Delhi-ish origin -> change station Y -> far end Z. */
export const geo = (i: number) => ({ lat: 28.6 - i * 0.7, lng: 77.2 + i * 0.5 });

export function trainA(): TrainSchedule {
  // X (origin 06:00) -> M (08:00) -> Y arrive 10:00
  return mkSchedule({
    number: "12001",
    name: "Alpha Express",
    returnTrain: "12002",
    stops: [
      { code: "XXX", name: "Xville", dep: "06:00", km: 0, ...geo(0) },
      { code: "MMM", name: "Midtown", arr: "08:00", dep: "08:05", km: 200, ...geo(1) },
      { code: "YYY", name: "Yburg Jn", arr: "10:00", dep: "10:10", km: 400, ...geo(2) },
    ],
  });
}
export function trainB(): TrainSchedule {
  // Y dep 10:40 -> Z arr 15:00
  return mkSchedule({
    number: "22001",
    name: "Beta Mail",
    stops: [
      { code: "YYY", name: "Yburg Jn", dep: "10:40", km: 0, ...geo(2) },
      { code: "NNN", name: "Northam", arr: "12:45", dep: "12:50", km: 150, ...geo(3) },
      { code: "ZZZ", name: "Zeta City", arr: "15:00", km: 320, ...geo(4) },
    ],
  });
}
export function trainReturnOfA(): TrainSchedule {
  // the rake of 12001: runs Y -> X arriving X 22:00 the evening before, then becomes 12001 at 06:00
  return mkSchedule({
    number: "12002",
    name: "Alpha Express (Return)",
    returnTrain: "12001",
    stops: [
      { code: "YYY", name: "Yburg Jn", dep: "14:00", km: 0, ...geo(2) },
      { code: "XXX", name: "Xville", arr: "22:00", km: 400, ...geo(0) },
    ],
  });
}

export { DAY_MS, dowOf };

import { recordProviderQuota } from "../src/store/repos";
import type { Db } from "../src/store/db";
export async function seedQuota(db: Db, remaining = 30000) {
  await recordProviderQuota(db, { limitMonth: 30000, remainingMonth: remaining, observedAt: NOW });
}

export function trainAlt(): TrainSchedule {
  // Y dep 12:30 -> Z arr 17:30
  return mkSchedule({
    number: "22002",
    name: "Gamma Express",
    stops: [
      { code: "YYY", name: "Yburg Jn", dep: "12:30", km: 0, ...geo(2) },
      { code: "ZZZ", name: "Zeta City", arr: "17:30", km: 320, ...geo(4) },
    ],
  });
}

/** Rail world: A is badly late today, B and the alternative are fine. */
export function worldWithLateA(): FakeRail {
  const rail = new FakeRail();
  const A = trainA();
  const B = trainB();
  const C = trainAlt();
  [A, B, C, trainReturnOfA()].forEach((s) => rail.addSchedule(s));
  rail.addRun(mkLive(A, TODAY, [90, 90, 90], 3));
  rail.addRun(mkLive(B, TODAY, [5, 5, 5], 3));
  rail.addRun(mkLive(C, TODAY, [0, 0], 2));
  rail.betweenMap.set(`YYY|ZZZ|${addDays(TODAY, 1)}`, [
    { trainNumber: "22001", trainName: "Beta Mail", trainType: "Mail", runDays: ALL_DAYS, depTime: "10:40", depDay: 1, arrTime: "15:00", arrDay: 1, durationMin: 260, startDateHint: null },
    { trainNumber: "22002", trainName: "Gamma Express", trainType: "Express", runDays: ALL_DAYS, depTime: "12:30", depDay: 1, arrTime: "17:30", arrDay: 1, durationMin: 300, startDateHint: null },
  ]);
  return rail;
}
