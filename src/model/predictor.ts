import { daysBetween, MIN_MS } from "../time";
import type { Calibration, LiveRun, TrainSchedule } from "../types";
import type { HistoryDay } from "../store/repos";
import { Z80, Z90, UP, DOWN } from "./distribution";
import type { FogLevel, FogProfile } from "./fog";
import { stopTimes } from "./timetable";

/** Minutes of delay a train typically claws back per 100 km (timetable padding). Prior, not learned. */
export const RECOVERY_PER_100KM = 1.0;
/** Minimum turnaround of a rake at its terminus before it can start the return working. Prior. */
export const RAKE_TURNAROUND_MIN = 60;
const LIVE_FOG_WEIGHT = 0.6;

export interface Signals {
  liveRun: LiveRun | null; // latest known run of this train
  history: HistoryDay[]; // completed/partial daily delay maps before the target date
  rakeRun: LiveRun | null; // latest run of the return train (the rake that becomes this train)
  fog: { target: FogProfile; reference: FogProfile | null } | null;
}

export interface StopExplain {
  persist: number | null;
  hist: number | null;
  histN: number;
  rakeTrain: string | null;
  rakeDepDelayMin: number;
  rakeCertain: boolean;
  fogDiffMin: number;
  fogLevel: FogLevel;
  fogVisibilityM: number | null;
  fogNear: string | null;
  fogAtMs: number | null;
  todayRunDate: string | null;
}

export interface StopPrediction {
  seq: number;
  code: string;
  name: string;
  schedArr: number;
  schedDep: number;
  mu: number; // median arrival delay, minutes
  sd: number;
  actual: boolean; // already reached: mu is the observed delay
  features: [number, number, number, number];
  explain: StopExplain;
}

export type Confidence = "low" | "medium" | "high";
export type Basis = "live" | "forecast" | "prior-only";

export interface TrainPrediction {
  train: string;
  name: string;
  startDate: string;
  basis: Basis;
  confidence: Confidence;
  bucket: 0 | 1 | 2;
  lagDays: number | null;
  cancelled: boolean;
  stops: StopPrediction[];
}

export interface ProjectedStop {
  delay: number;
  actual: boolean;
}

/** Per-stop delay of a live run: observed where reached, provider estimate or decayed carry-forward elsewhere. */
export function projectRun(run: LiveRun): { stops: Map<string, ProjectedStop>; lastActualIdx: number } {
  const out = new Map<string, ProjectedStop>();
  let lastDelay: number | null = run.delayMinutes;
  let lastDist: number | null = null;
  let lastActualIdx = -1;
  run.stops.forEach((s, i) => {
    const actual = s.actArr !== null || s.actDep !== null;
    const reported = s.delayArr ?? s.delayDep;
    if (actual && reported !== null) {
      lastDelay = reported;
      lastDist = s.distanceKm;
      lastActualIdx = i;
      out.set(s.code, { delay: reported, actual: true });
    } else if (reported !== null) {
      out.set(s.code, { delay: reported, actual: false });
      lastDelay = reported;
      lastDist = s.distanceKm ?? lastDist;
    } else if (lastDelay !== null) {
      const dd = s.distanceKm !== null && lastDist !== null ? Math.max(0, s.distanceKm - lastDist) : 0;
      out.set(s.code, { delay: Math.max(0, lastDelay - (RECOVERY_PER_100KM * dd) / 100), actual: false });
    }
  });
  return { stops: out, lastActualIdx };
}

function emptyExplain(): StopExplain {
  return {
    persist: null,
    hist: null,
    histN: 0,
    rakeTrain: null,
    rakeDepDelayMin: 0,
    rakeCertain: false,
    fogDiffMin: 0,
    fogLevel: "none",
    fogVisibilityM: null,
    fogNear: null,
    fogAtMs: null,
    todayRunDate: null,
  };
}

function histFor(history: HistoryDay[], code: string, target: string): { v: number | null; n: number } {
  let num = 0;
  let den = 0;
  let n = 0;
  for (const h of history) {
    const d = h.d[code];
    if (d === undefined) continue;
    const age = Math.max(1, daysBetween(h.date, target));
    const w = Math.pow(0.85, age - 1);
    num += w * d;
    den += w;
    n++;
  }
  return den > 0 ? { v: num / den, n } : { v: null, n: 0 };
}

interface Rake {
  train: string;
  depDelayMin: number;
  certain: boolean;
}

/** How late the rake that will form this train is likely to reach our origin. */
export function rakeCarry(schedule: TrainSchedule, startDate: string, rakeRun: LiveRun | null): Rake | null {
  if (!rakeRun || !schedule.returnTrain || rakeRun.cancelled) return null;
  const last = rakeRun.stops[rakeRun.stops.length - 1];
  if (!last || last.code !== schedule.source.code || last.schedArr === null) return null;
  const T = stopTimes(schedule.route, startDate);
  const schedDep = T.dep[0]!;
  if (last.schedArr > schedDep || last.schedArr < schedDep - 60 * 3600_000) return null;
  const proj = projectRun(rakeRun).stops.get(last.code);
  const delay = proj?.delay ?? rakeRun.delayMinutes ?? 0;
  const arrival = last.schedArr + delay * MIN_MS;
  const dep = Math.max(0, (arrival + RAKE_TURNAROUND_MIN * MIN_MS - schedDep) / MIN_MS);
  return { train: schedule.returnTrain, depDelayMin: dep, certain: proj?.actual === true };
}

export interface PredictArgs {
  schedule: TrainSchedule;
  startDate: string;
  now: number;
  signals: Signals;
  cals: Record<1 | 2, Calibration>; // calibration per lag bucket (1: lag <= 1 day, 2: older)
}

export function predictTrain(a: PredictArgs): TrainPrediction {
  const { schedule, startDate, signals } = a;
  const T = stopTimes(schedule.route, startDate);
  const run = signals.liveRun;
  const route = schedule.route;
  const base = { train: schedule.number, name: schedule.name, startDate };

  const cal1 = a.cals[1];
  // ---- live mode: the target run is the one we are watching ----
  if (run && run.startDate === startDate) {
    if (run.cancelled) {
      return { ...base, basis: "live", confidence: "high", bucket: 0, lagDays: 0, cancelled: true, stops: [] };
    }
    const proj = projectRun(run);
    const lastIdxCode = proj.lastActualIdx >= 0 ? run.stops[proj.lastActualIdx]!.code : null;
    const lastRouteIdx = lastIdxCode ? route.findIndex((s) => s.code === lastIdxCode) : -1;
    const stops: StopPrediction[] = route.map((s, i) => {
      const p = proj.stops.get(s.code);
      const actual = p?.actual === true;
      let mu = p?.delay ?? run.delayMinutes ?? 0;
      let fogAhead = 0;
      const fg = signals.fog?.target;
      if (!actual && fg && lastRouteIdx >= 0 && i > lastRouteIdx) {
        fogAhead = Math.max(0, fg.accum[i]! - fg.accum[lastRouteIdx]!) * LIVE_FOG_WEIGHT;
        mu += fogAhead;
      }
      const distAhead = lastRouteIdx >= 0 ? Math.max(0, s.distanceKm - route[lastRouteIdx]!.distanceKm) : s.distanceKm;
      const sd = actual ? 0.5 : cal1.kappa * (2 + 0.5 * Math.sqrt(distAhead));
      return {
        seq: s.seq,
        code: s.code,
        name: s.name,
        schedArr: T.arr[i]!,
        schedDep: T.dep[i]!,
        mu: Math.max(-5, mu),
        sd,
        actual,
        features: [mu, 0, 0, fogAhead],
        explain: {
          ...emptyExplain(),
          persist: p?.delay ?? null,
          todayRunDate: run.startDate,
          fogDiffMin: fogAhead,
          fogLevel: fg?.peakLevel ?? "none",
          fogVisibilityM: fg?.peakVisibilityM ?? null,
          fogNear: fg?.peakNearStation ?? null,
          fogAtMs: fg?.peakAtMs ?? null,
        },
      };
    });
    return { ...base, basis: "live", confidence: "high", bucket: 0, lagDays: 0, cancelled: false, stops };
  }

  // ---- forecast mode ----
  const usable = run && run.startDate < startDate && daysBetween(run.startDate, startDate) <= 4 && !run.cancelled;
  const lag = usable ? daysBetween(run!.startDate, startDate) : null;
  const bucket: 1 | 2 = lag !== null && lag <= 1 ? 1 : 2;
  const cal = a.cals[bucket];
  const today = usable ? projectRun(run!).stops : null;
  // Today's run is already the "persist" feature; keep it out of the history average so they stay distinct.
  const history = usable ? signals.history.filter((h) => h.date !== run!.startDate) : signals.history;
  const rake = rakeCarry(schedule, startDate, signals.rakeRun);
  const fogT = signals.fog?.target ?? null;
  const fogR = signals.fog?.reference ?? null;
  const [b0, b1, b2, b3] = cal.beta;

  let anyPersist = false;
  let maxHistN = 0;

  const stops: StopPrediction[] = route.map((s, i) => {
    const persist = today?.get(s.code)?.delay ?? null;
    const h = histFor(history, s.code, startDate);
    maxHistN = Math.max(maxHistN, h.n);
    if (persist !== null) anyPersist = true;
    const rakeF = rake ? Math.max(0, rake.depDelayMin - (RECOVERY_PER_100KM * s.distanceKm) / 100) : 0;
    const fogAbs = fogT?.accum[i] ?? 0;
    const fogDiff = fogT && fogR && persist !== null ? fogT.accum[i]! - fogR.accum[i]! : 0;

    let mu: number;
    let sd: number;
    let feats: [number, number, number, number];
    const horizonF = 1 + 0.25 * (lag ?? 3);
    if (persist === null && h.v === null) {
      // Cold start: only the weather and the rake are known. Be honest about it with a wide spread.
      mu = Math.max(0, b3 * fogAbs + b2 * rakeF);
      sd = cal.kappa * (10 + 0.5 * mu) * 1.5;
      feats = [0, 0, rakeF, fogAbs];
    } else {
      const p = persist ?? h.v!;
      const hh = h.v ?? persist!;
      mu = b0 * p + b1 * hh + b2 * rakeF + b3 * fogDiff;
      feats = [p, hh, rakeF, fogDiff];
      let k = cal.kappa * (6 + 0.3 * Math.max(mu, 0)) * horizonF;
      if (persist === null) k *= 1.4;
      if (h.n < 3) k *= 1.15;
      if (!fogT) k *= 1.05;
      sd = k;
    }
    if (rake && !rake.certain) sd = Math.sqrt(sd * sd + (0.25 * rakeF) ** 2);
    return {
      seq: s.seq,
      code: s.code,
      name: s.name,
      schedArr: T.arr[i]!,
      schedDep: T.dep[i]!,
      mu: Math.max(-5, Math.min(900, mu)),
      sd: Math.max(1.5, sd),
      actual: false,
      features: feats,
      explain: {
        persist,
        hist: h.v,
        histN: h.n,
        rakeTrain: rake?.train ?? null,
        rakeDepDelayMin: rakeF,
        rakeCertain: rake?.certain ?? false,
        fogDiffMin: fogDiff || (persist === null ? fogAbs : 0),
        fogLevel: fogT?.peakLevel ?? "none",
        fogVisibilityM: fogT?.peakVisibilityM ?? null,
        fogNear: fogT?.peakNearStation ?? null,
        fogAtMs: fogT?.peakAtMs ?? null,
        todayRunDate: usable ? run!.startDate : null,
      },
    };
  });

  const confidence: Confidence =
    anyPersist && maxHistN >= 3 && cal.n >= 50 ? "high" : anyPersist || maxHistN >= 3 ? "medium" : "low";
  const basis: Basis = anyPersist || maxHistN > 0 ? "forecast" : "prior-only";
  return { ...base, basis, confidence, bucket, lagDays: lag, cancelled: false, stops };
}

export function stopQuantiles(sp: { mu: number; sd: number }) {
  return {
    p20: sp.mu - DOWN * sp.sd * Z80,
    p50: sp.mu,
    p80: sp.mu + UP * sp.sd * Z80,
    p90: sp.mu + UP * sp.sd * Z90,
  };
}
