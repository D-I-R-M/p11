import type { Config } from "../config";
import { errInfo, log } from "../log";
import type { RailProvider } from "../providers/types";
import { connectionRisk, type ConnectionRisk, type RiskClass } from "../model/risk";
import { predictTrain, type StopPrediction, type TrainPrediction } from "../model/predictor";
import { Z80, Z90, sample } from "../model/distribution";
import { addDays, dowOf, istMidnight, MIN_MS, parseHHmm } from "../time";
import type { Db } from "../store/db";
import { cacheGet, cachePut, getCalibration, logPrediction } from "../store/repos";
import type { Calibration, LegInput, TrainBetweenEntry, TrainSchedule } from "../types";
import { DataUnavailableError, SignalLoader, UnknownTrainError } from "./signals";

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

export interface AdvisorCtx {
  db: Db;
  cfg: Config;
  rail: RailProvider | null;
  loader: SignalLoader;
  now: number;
  cals: Record<1 | 2, Calibration>;
  /** Persist forecasts so the nightly job can score them against what actually happened. */
  logPredictions: boolean;
  /** Search for alternatives (costs provider calls). */
  alternatives: boolean;
}

export async function makeCtx(
  db: Db,
  cfg: Config,
  rail: RailProvider | null,
  loader: SignalLoader,
  now: number,
  opts: { logPredictions: boolean; alternatives: boolean },
): Promise<AdvisorCtx> {
  const [c1, c2] = await Promise.all([getCalibration(db, 1, now), getCalibration(db, 2, now)]);
  return { db, cfg, rail, loader, now, cals: { 1: c1, 2: c2 }, ...opts };
}

// ---------------- views (JSON returned to clients) ----------------

export interface StopView {
  code: string;
  name: string;
  schedMs: number;
  p50Ms: number;
  p80Ms: number;
  p90Ms: number;
  delayMin: number;
  delayP80Min: number;
  actual: boolean;
}

export interface LegView {
  train: string;
  trainName: string;
  startDate: string;
  from: StopView;
  to: StopView;
  basis: TrainPrediction["basis"];
  confidence: TrainPrediction["confidence"];
  cancelled: boolean;
  fog: { level: string; visibilityM: number | null; near: string | null; atMs: number | null } | null;
}

export interface AlternativeView {
  kind: "later-train" | "earlier-first-leg";
  train: string;
  trainName: string;
  date: string; // boarding date at boardStation
  boardStation: { code: string; name: string };
  alightStation: { code: string; name: string };
  depSchedMs: number;
  depP50Ms: number;
  pCatch: number;
  arrivalSchedMs: number;
  arrivalP50Ms: number;
  arrivalP80Ms: number;
  confidence: TrainPrediction["confidence"];
  summary: string;
}

export interface ConnectionView {
  index: number;
  station: { code: string; name: string };
  minTransferMin: number;
  arriving: LegView;
  departing: LegView;
  risk: {
    pMiss: number;
    pCatch: number;
    class: RiskClass;
    scheduledBufferMin: number;
    arrivalP50Ms: number;
    arrivalP80Ms: number;
    arrivalP90Ms: number;
    departureP50Ms: number;
  };
  headline: string;
  reasons: string[];
  alternatives: AlternativeView[];
  recommendation: AlternativeView | null;
}

export interface Advice {
  generatedAt: number;
  legs: LegView[];
  connections: ConnectionView[];
  overall: RiskClass;
  confidence: TrainPrediction["confidence"];
  notes: string[];
}

// ---------------- leg resolution ----------------

export interface LegPlan {
  leg: LegInput;
  schedule: TrainSchedule;
  startDate: string;
  boardIdx: number;
  alightIdx: number;
  schedBoard: number;
  schedAlight: number;
  prediction: TrainPrediction;
}

export function resolveLeg(schedule: TrainSchedule, leg: LegInput) {
  const bi = schedule.route.findIndex((s) => s.code === leg.from);
  const ai = schedule.route.findIndex((s) => s.code === leg.to);
  if (bi < 0) throw new ValidationError(`${leg.from} is not on the route of ${schedule.number} ${schedule.name}`);
  if (ai < 0) throw new ValidationError(`${leg.to} is not on the route of ${schedule.number} ${schedule.name}`);
  if (bi >= ai) throw new ValidationError(`${leg.from} comes after ${leg.to} on train ${schedule.number}`);
  const b = schedule.route[bi]!;
  const a = schedule.route[ai]!;
  if (!b.dep) throw new ValidationError(`Train ${schedule.number} does not depart from ${b.name}`);
  if (!a.arr) throw new ValidationError(`Train ${schedule.number} has no arrival at ${a.name}`);
  const startDate = addDays(leg.date, -(b.depDay - 1));
  if (schedule.runDays.length > 0 && !schedule.runDays.includes(dowOf(startDate))) {
    throw new ValidationError(
      `Train ${schedule.number} does not start on ${startDate} (${dowOf(startDate)}); it runs ${schedule.runDays.join(", ")}`,
    );
  }
  return { boardIdx: bi, alightIdx: ai, startDate };
}

export async function buildLegPlan(ctx: AdvisorCtx, leg: LegInput): Promise<LegPlan> {
  const schedule = await ctx.loader.schedule(leg.train);
  const { boardIdx, alightIdx, startDate } = resolveLeg(schedule, leg);
  const signals = await ctx.loader.signalsFor(schedule, startDate);
  const prediction = predictTrain({ schedule, startDate, now: ctx.now, signals, cals: ctx.cals });
  const st = prediction.stops;
  const plan: LegPlan = {
    leg,
    schedule,
    startDate,
    boardIdx,
    alightIdx,
    schedBoard: st[boardIdx]?.schedDep ?? istMidnight(leg.date),
    schedAlight: st[alightIdx]?.schedArr ?? istMidnight(leg.date),
    prediction,
  };
  if (ctx.logPredictions && prediction.basis === "forecast" && !prediction.cancelled) {
    const cal = ctx.cals[prediction.bucket === 2 ? 2 : 1];
    for (const idx of [boardIdx, alightIdx]) {
      const s = st[idx]!;
      await logPrediction(ctx.db, {
        train: leg.train,
        startDate,
        station: s.code,
        horizon: prediction.bucket,
        features: s.features,
        mu: s.mu,
        sd: s.sd,
        baseSd: s.sd / Math.max(0.1, cal.kappa),
        madeAt: ctx.now,
      }).catch((e) => log.warn("prediction log failed", errInfo(e)));
    }
  }
  return plan;
}

// ---------------- views ----------------

function stopView(s: StopPrediction): StopView {
  const d = { mu: s.mu, sd: s.sd };
  const p80 = s.actual ? s.mu : sample(d, Z80);
  const p90 = s.actual ? s.mu : sample(d, Z90);
  return {
    code: s.code,
    name: s.name,
    schedMs: s.schedArr,
    p50Ms: s.schedArr + s.mu * MIN_MS,
    p80Ms: s.schedArr + p80 * MIN_MS,
    p90Ms: s.schedArr + p90 * MIN_MS,
    delayMin: Math.round(s.mu),
    delayP80Min: Math.round(p80),
    actual: s.actual,
  };
}

function depView(s: StopPrediction): StopView {
  const v = stopView(s);
  const delay = Math.max(0, s.mu);
  return { ...v, schedMs: s.schedDep, p50Ms: s.schedDep + delay * MIN_MS, delayMin: Math.round(delay) };
}

export function legView(p: LegPlan): LegView {
  const st = p.prediction.stops;
  const to = st[p.alightIdx];
  const from = st[p.boardIdx];
  const e = to?.explain;
  const cancelledStop = (s: StopPrediction | undefined, which: "arr" | "dep"): StopView => {
    const t = which === "arr" ? p.schedAlight : p.schedBoard;
    return {
      code: p.schedule.route[which === "arr" ? p.alightIdx : p.boardIdx]!.code,
      name: p.schedule.route[which === "arr" ? p.alightIdx : p.boardIdx]!.name,
      schedMs: t,
      p50Ms: t,
      p80Ms: t,
      p90Ms: t,
      delayMin: 0,
      delayP80Min: 0,
      actual: false,
    };
  };
  return {
    train: p.schedule.number,
    trainName: p.schedule.name,
    startDate: p.startDate,
    from: from ? depView(from) : cancelledStop(from, "dep"),
    to: to ? stopView(to) : cancelledStop(to, "arr"),
    basis: p.prediction.basis,
    confidence: p.prediction.confidence,
    cancelled: p.prediction.cancelled,
    fog:
      e && e.fogLevel !== "none"
        ? { level: e.fogLevel, visibilityM: e.fogVisibilityM, near: e.fogNear, atMs: e.fogAtMs }
        : null,
  };
}

// ---------------- explanations ----------------

const r0 = (n: number) => Math.round(n);

export function explainConnection(A: LegPlan, B: LegPlan): string[] {
  const out: string[] = [];
  if (A.prediction.cancelled) out.push(`${A.schedule.number} ${A.schedule.name} is reported cancelled for this date.`);
  if (B.prediction.cancelled) out.push(`${B.schedule.number} ${B.schedule.name} is reported cancelled for this date.`);
  const a = A.prediction.stops[A.alightIdx];
  const b = B.prediction.stops[B.boardIdx];
  if (a && !A.prediction.cancelled) {
    const e = a.explain;
    const name = a.name;
    if (A.prediction.basis === "live") {
      out.push(
        a.actual
          ? `${A.schedule.number} reached ${name} ${r0(a.mu)} min ${a.mu >= 0 ? "late" : "early"}.`
          : `${A.schedule.number} is running now and is expected ${r0(a.mu)} min late at ${name}.`,
      );
    } else {
      if (e.persist !== null && Math.abs(e.persist) >= 10 && e.todayRunDate) {
        out.push(
          `Today's run of ${A.schedule.number} (started ${e.todayRunDate}) is about ${r0(e.persist)} min late at ${name}. Delays like this tend to repeat the next day.`,
        );
      }
      if (e.hist !== null && e.histN >= 3 && e.hist >= 10) {
        out.push(`Over the last ${e.histN} runs it averaged ${r0(e.hist)} min late at ${name}.`);
      }
      if (e.rakeDepDelayMin >= 10 && e.rakeTrain) {
        out.push(
          `Its rake works as train ${e.rakeTrain} first and is projected to reach ${A.schedule.source.name} late, so ${A.schedule.number} may start about ${r0(e.rakeDepDelayMin)} min late.`,
        );
      }
      if (e.fogLevel !== "none" && e.fogDiffMin >= 10) {
        const v = e.fogVisibilityM !== null ? `, visibility ~${r0(e.fogVisibilityM)} m` : "";
        out.push(
          `Fog forecast (${e.fogLevel}${v}${e.fogNear ? ` near ${e.fogNear}` : ""}) should add roughly ${r0(e.fogDiffMin)} min compared with today.`,
        );
      } else if (e.fogLevel !== "none" && e.fogDiffMin <= -10) {
        out.push(`The fog forecast is lighter than today, which should recover about ${r0(-e.fogDiffMin)} min.`);
      }
      if (A.prediction.basis === "prior-only") {
        out.push(
          `There is no recent running data for ${A.schedule.number} yet, so this estimate rests on the weather forecast alone and is low confidence.`,
        );
      }
    }
  }
  if (b && !B.prediction.cancelled && b.mu >= 15) {
    out.push(`${B.schedule.number} is itself expected about ${r0(b.mu)} min late at ${b.name}, which gives you some slack.`);
  }
  return out;
}

export function headline(risk: ConnectionRisk, station: string): string {
  const pct = Math.round(risk.pMiss * 100);
  switch (risk.riskClass) {
    case "safe":
      return `You should make the connection at ${station} (${100 - pct}% chance).`;
    case "watch":
      return `Tight but probably fine at ${station}: ${pct}% chance you miss it.`;
    case "risky":
      return `You are at real risk of missing the connection at ${station}: ${pct}% chance.`;
    default:
      return `You will most likely miss the connection at ${station}: ${pct}% chance.`;
  }
}

// ---------------- alternatives ----------------

async function betweenCached(ctx: AdvisorCtx, from: string, to: string, date: string): Promise<TrainBetweenEntry[]> {
  const key = `btw#${from}#${to}#${date}`;
  const hit = await cacheGet<TrainBetweenEntry[]>(ctx.db, key);
  if (hit) return hit;
  if (!ctx.rail) return [];
  try {
    const r = await ctx.rail.between(from, to, date);
    await cachePut(ctx.db, key, r, 6 * 3600_000, ctx.now);
    return r;
  } catch (e) {
    log.warn("between lookup failed", { from, to, date, ...errInfo(e) });
    return [];
  }
}

interface RawCand {
  e: TrainBetweenEntry;
  date: string;
  depMs: number;
  arrMs: number;
}

function toRaw(e: TrainBetweenEntry, date: string): RawCand {
  const depMs = istMidnight(date) + parseHHmm(e.depTime) * MIN_MS;
  const arrMs = istMidnight(date) + (e.arrDay - e.depDay) * 86_400_000 + parseHHmm(e.arrTime) * MIN_MS;
  return { e, date, depMs, arrMs };
}

async function laterTrains(ctx: AdvisorCtx, A: LegPlan, B: LegPlan, risk: ConnectionRisk, minTransfer: number) {
  const Y = B.leg.from;
  const Z = B.leg.to;
  const dates = [B.leg.date, addDays(B.leg.date, 1)];
  const raw: RawCand[] = [];
  for (const d of dates) for (const e of await betweenCached(ctx, Y, Z, d)) raw.push(toRaw(e, d));
  const earliest = risk.arrivalP50 + minTransfer * MIN_MS;
  const picks = raw
    .filter((c) => c.e.trainNumber !== B.leg.train)
    .filter((c) => c.depMs >= earliest && c.depMs <= B.schedBoard + 20 * 3600_000)
    .sort((a, b) => a.depMs - b.depMs)
    .slice(0, 5);
  const aStop = A.prediction.stops[A.alightIdx]!;
  const out: AlternativeView[] = [];
  for (const c of picks) {
    try {
      const plan = await buildLegPlan(ctx, { train: c.e.trainNumber, from: Y, to: Z, date: c.date });
      if (plan.prediction.cancelled) continue;
      const bStop = plan.prediction.stops[plan.boardIdx]!;
      const zStop = plan.prediction.stops[plan.alightIdx]!;
      const r = connectionRisk({
        arr: { schedMs: aStop.schedArr, mu: aStop.mu, sd: aStop.sd },
        dep: { schedMs: bStop.schedDep, mu: bStop.mu, sd: bStop.sd },
        minTransferMin: minTransfer,
        seedKey: `alt|${A.leg.train}|${plan.leg.train}|${plan.startDate}`,
      });
      const zv = stopView(zStop);
      const bv = depView(bStop);
      out.push({
        kind: "later-train",
        train: plan.schedule.number,
        trainName: plan.schedule.name,
        date: c.date,
        boardStation: { code: bStop.code, name: bStop.name },
        alightStation: { code: zStop.code, name: zStop.name },
        depSchedMs: bv.schedMs,
        depP50Ms: bv.p50Ms,
        pCatch: r.pCatch,
        arrivalSchedMs: zv.schedMs,
        arrivalP50Ms: zv.p50Ms,
        arrivalP80Ms: zv.p80Ms,
        confidence: plan.prediction.confidence,
        summary: `Take ${plan.schedule.number} ${plan.schedule.name} from ${bStop.name}`,
      });
    } catch (e) {
      if (!(e instanceof ValidationError || e instanceof UnknownTrainError || e instanceof DataUnavailableError)) {
        log.warn("candidate evaluation failed", { train: c.e.trainNumber, ...errInfo(e) });
      }
    }
  }
  return out;
}

async function earlierFirstLeg(ctx: AdvisorCtx, A: LegPlan, B: LegPlan, minTransfer: number) {
  const X = A.leg.from;
  const Y = A.leg.to;
  const raw: RawCand[] = [];
  for (const d of [addDays(A.leg.date, -1), A.leg.date]) {
    for (const e of await betweenCached(ctx, X, Y, d)) raw.push(toRaw(e, d));
  }
  const bBoard = B.prediction.stops[B.boardIdx]!;
  const picks = raw
    .filter((c) => c.e.trainNumber !== A.leg.train)
    .filter((c) => c.depMs >= ctx.now + 60 * MIN_MS && c.depMs < A.schedBoard)
    .filter((c) => c.arrMs <= bBoard.schedDep - (minTransfer + 45) * MIN_MS)
    .sort((a, b) => b.depMs - a.depMs) // latest earlier departure first (least disruption)
    .slice(0, 3);
  const out: AlternativeView[] = [];
  for (const c of picks) {
    try {
      const plan = await buildLegPlan(ctx, { train: c.e.trainNumber, from: X, to: Y, date: c.date });
      if (plan.prediction.cancelled) continue;
      const aStop = plan.prediction.stops[plan.alightIdx]!;
      const r = connectionRisk({
        arr: { schedMs: aStop.schedArr, mu: aStop.mu, sd: aStop.sd },
        dep: { schedMs: bBoard.schedDep, mu: bBoard.mu, sd: bBoard.sd },
        minTransferMin: minTransfer,
        seedKey: `early|${plan.leg.train}|${B.leg.train}|${plan.startDate}`,
      });
      const zStop = B.prediction.stops[B.alightIdx]!;
      const zv = stopView(zStop);
      const fromStop = plan.prediction.stops[plan.boardIdx]!;
      const dv = depView(fromStop);
      out.push({
        kind: "earlier-first-leg",
        train: plan.schedule.number,
        trainName: plan.schedule.name,
        date: c.date,
        boardStation: { code: fromStop.code, name: fromStop.name },
        alightStation: { code: aStop.code, name: aStop.name },
        depSchedMs: dv.schedMs,
        depP50Ms: dv.p50Ms,
        pCatch: r.pCatch,
        arrivalSchedMs: zv.schedMs,
        arrivalP50Ms: zv.p50Ms,
        arrivalP80Ms: zv.p80Ms,
        confidence: plan.prediction.confidence,
        summary: `Leave earlier on ${plan.schedule.number} ${plan.schedule.name} from ${fromStop.name}, then keep ${B.schedule.number}`,
      });
    } catch (e) {
      if (!(e instanceof ValidationError || e instanceof UnknownTrainError || e instanceof DataUnavailableError)) {
        log.warn("early candidate failed", { train: c.e.trainNumber, ...errInfo(e) });
      }
    }
  }
  return out;
}

/** Pick the alternative most worth acting on, or null when the original plan is fine. */
export function recommend(alts: AlternativeView[], risk: ConnectionRisk): AlternativeView | null {
  if (risk.riskClass === "safe" || alts.length === 0) return null;
  const solid = alts.filter((a) => a.pCatch >= 0.85).sort((a, b) => a.arrivalP80Ms - b.arrivalP80Ms);
  if (solid.length) return solid[0]!;
  const best = [...alts].sort((a, b) => b.pCatch - a.pCatch)[0]!;
  // Only recommend a weak alternative if it is clearly better than the original.
  return best.pCatch > risk.pCatch + 0.15 ? best : null;
}

// ---------------- main entry ----------------

export interface AdviceInput {
  legs: LegInput[];
  minTransferMin: number;
}

export async function advise(ctx: AdvisorCtx, input: AdviceInput): Promise<Advice> {
  const plans: LegPlan[] = [];
  for (let i = 0; i < input.legs.length; i++) {
    const leg = input.legs[i]!;
    const p = await buildLegPlan(ctx, leg);
    if (p.schedAlight < ctx.now - 3 * 3600_000) {
      throw new ValidationError(`Leg ${i + 1} (${leg.train} on ${leg.date}) has already finished`);
    }
    plans.push(p);
  }
  const connections: ConnectionView[] = [];
  for (let i = 0; i + 1 < plans.length; i++) {
    const A = plans[i]!;
    const B = plans[i + 1]!;
    if (A.leg.to !== B.leg.from) {
      throw new ValidationError(
        `The change between leg ${i + 1} and leg ${i + 2} must happen at one station (${A.leg.to} vs ${B.leg.from})`,
      );
    }
    if (B.schedBoard < A.schedAlight) {
      throw new ValidationError(
        `Train ${B.leg.train} departs ${A.schedule.route[A.alightIdx]!.name} before ${A.leg.train} arrives; check the dates`,
      );
    }
    if (B.schedBoard - A.schedAlight > 48 * 3600_000) {
      throw new ValidationError(`Legs ${i + 1} and ${i + 2} are more than 48 hours apart; that is a layover, not a connection`);
    }
    const aStop = A.prediction.stops[A.alightIdx];
    const bStop = B.prediction.stops[B.boardIdx];
    if (!aStop || !bStop) {
      throw new DataUnavailableError("A train in this journey is cancelled, so the connection cannot be assessed");
    }
    const risk = connectionRisk({
      arr: { schedMs: aStop.schedArr, mu: aStop.mu, sd: aStop.sd, actual: aStop.actual },
      dep: { schedMs: bStop.schedDep, mu: bStop.mu, sd: bStop.sd },
      minTransferMin: input.minTransferMin,
      seedKey: `conn|${A.leg.train}|${A.startDate}|${B.leg.train}|${B.startDate}`,
    });
    const station = { code: aStop.code, name: aStop.name };
    let alternatives: AlternativeView[] = [];
    if (ctx.alternatives && risk.pMiss >= 0.15) {
      const later = await laterTrains(ctx, A, B, risk, input.minTransferMin);
      const earlier = i === 0 ? await earlierFirstLeg(ctx, A, B, input.minTransferMin) : [];
      alternatives = [...later, ...earlier].sort((a, b) => b.pCatch - a.pCatch || a.arrivalP80Ms - b.arrivalP80Ms);
    }
    connections.push({
      index: i,
      station,
      minTransferMin: input.minTransferMin,
      arriving: legView(A),
      departing: legView(B),
      risk: {
        pMiss: risk.pMiss,
        pCatch: risk.pCatch,
        class: risk.riskClass,
        scheduledBufferMin: Math.round(risk.scheduledBufferMin),
        arrivalP50Ms: risk.arrivalP50,
        arrivalP80Ms: risk.arrivalP80,
        arrivalP90Ms: risk.arrivalP90,
        departureP50Ms: risk.departureP50,
      },
      headline: headline(risk, station.name),
      reasons: explainConnection(A, B),
      alternatives,
      recommendation: recommend(alternatives, risk),
    });
  }
  const order: RiskClass[] = ["safe", "watch", "risky", "likely-miss"];
  const overall = connections.reduce<RiskClass>(
    (w, c) => (order.indexOf(c.risk.class) > order.indexOf(w) ? c.risk.class : w),
    "safe",
  );
  const conf = plans.map((p) => p.prediction.confidence);
  const confidence = conf.includes("low") ? "low" : conf.includes("medium") ? "medium" : "high";
  return {
    generatedAt: ctx.now,
    legs: plans.map(legView),
    connections,
    overall,
    confidence,
    notes: ctx.loader.notes,
  };
}

