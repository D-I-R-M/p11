import { describe, expect, it } from "vitest";
import { solve, updateCalibration, updateKappa } from "../src/model/calibrate";
import { fogProfile, pickSamplePoints, slowdownRate } from "../src/model/fog";
import { predictTrain, projectRun, rakeCarry, type Signals } from "../src/model/predictor";
import { classify, connectionRisk } from "../src/model/risk";
import { defaultCalibration } from "../src/store/repos";
import { MIN_MS, addDays } from "../src/time";
import type { WeatherHour } from "../src/providers/weather";
import { NOW, TODAY, mkLive, trainA, trainReturnOfA } from "./fixtures";
import { istMidnight, HOUR_MS } from "../src/time";

const cals = { 1: defaultCalibration(NOW), 2: defaultCalibration(NOW) };
const TOMORROW = addDays(TODAY, 1);
const noSignals: Signals = { liveRun: null, history: [], rakeRun: null, fog: null };

describe("fog slowdown", () => {
  const h = (v: number | null, o: Partial<WeatherHour> = {}): WeatherHour => ({ t: 0, visibilityM: v, rh: 80, tempC: 12, dewC: 6, windKmh: 10, ...o });
  it("grows as visibility drops", () => {
    expect(slowdownRate(h(8000))).toBe(0);
    expect(slowdownRate(h(900))).toBeGreaterThan(slowdownRate(h(1500)));
    expect(slowdownRate(h(150))).toBeGreaterThan(slowdownRate(h(400)));
    expect(slowdownRate(h(30))).toBeGreaterThan(slowdownRate(h(150)));
  });
  it("catches fog the model visibility misses (saturated, calm)", () => {
    expect(slowdownRate(h(9000, { rh: 98, tempC: 7, dewC: 6.5, windKmh: 3 }))).toBeGreaterThan(0);
    expect(slowdownRate(h(9000, { rh: 98, tempC: 7, dewC: 6.5, windKmh: 25 }))).toBe(0);
  });
  it("accumulates delay along the route only through foggy hours", () => {
    const s = trainA();
    const clear = [{ distanceKm: 200, hours: hours(10000) }];
    const fog = [{ distanceKm: 200, hours: hours(100) }];
    const a = fogProfile(s.route, TOMORROW, 0, clear);
    const b = fogProfile(s.route, TOMORROW, 0, fog);
    expect(a.accum[2]).toBe(0);
    expect(b.accum[2]!).toBeGreaterThan(30);
    expect(b.peakLevel).toBe("dense");
    expect(b.accum[2]!).toBeGreaterThanOrEqual(b.accum[1]!);
  });
  it("picks well spread sample points", () => {
    const pts = pickSamplePoints(trainA().route, 2);
    expect(pts.length).toBeLessThanOrEqual(2);
  });
});
function hours(vis: number): WeatherHour[] {
  const start = istMidnight(addDays(TODAY, -2));
  return Array.from({ length: 24 * 8 }, (_, i) => ({ t: start + i * HOUR_MS, visibilityM: vis, rh: 80, tempC: 12, dewC: 6, windKmh: 10 }));
}

describe("projectRun", () => {
  it("keeps observed delays and decays the carry-forward", () => {
    const s = trainA();
    const run = mkLive(s, TODAY, [60, 60, 0], 2);
    run.stops[2]!.delayArr = null;
    run.stops[2]!.delayDep = null;
    const p = projectRun(run);
    expect(p.stops.get("MMM")).toEqual({ delay: 60, actual: true });
    expect(p.stops.get("YYY")!.actual).toBe(false);
    expect(p.stops.get("YYY")!.delay).toBeLessThan(60);
    expect(p.stops.get("YYY")!.delay).toBeGreaterThan(50);
  });
});

describe("predictTrain", () => {
  const s = trainA();
  it("is honest when there is no data at all", () => {
    const p = predictTrain({ schedule: s, startDate: TOMORROW, now: NOW, signals: noSignals, cals });
    expect(p.basis).toBe("prior-only");
    expect(p.confidence).toBe("low");
    expect(p.stops[2]!.mu).toBe(0);
    expect(p.stops[2]!.sd).toBeGreaterThan(8); // wide, not falsely precise
  });
  it("carries today's delay into tomorrow, shrunk toward zero", () => {
    const run = mkLive(s, TODAY, [90, 90, 90], 3);
    const p = predictTrain({ schedule: s, startDate: TOMORROW, now: NOW, signals: { ...noSignals, liveRun: run }, cals });
    const y = p.stops[2]!;
    expect(p.basis).toBe("forecast");
    expect(y.mu).toBeGreaterThan(30);
    expect(y.mu).toBeLessThan(90);
    expect(y.explain.persist).toBe(90);
    expect(p.confidence).toBe("medium");
  });
  it("uses history when today's run is unknown", () => {
    const history = [1, 2, 3].map((n) => ({ date: addDays(TODAY, -n), d: { YYY: 120 } }));
    const p = predictTrain({ schedule: s, startDate: TOMORROW, now: NOW, signals: { ...noSignals, history }, cals });
    expect(p.stops[2]!.mu).toBeGreaterThan(50);
    expect(p.stops[2]!.explain.histN).toBe(3);
  });
  it("adds delay when tomorrow is foggier than today and removes it when clearer", () => {
    const run = mkLive(s, TODAY, [20, 20, 20], 3);
    const clear = fogProfile(s.route, TODAY, 0, [{ distanceKm: 200, hours: hours(10000) }]);
    const dense = fogProfile(s.route, TOMORROW, 0, [{ distanceKm: 200, hours: hours(100) }]);
    const foggier = predictTrain({ schedule: s, startDate: TOMORROW, now: NOW, signals: { ...noSignals, liveRun: run, fog: { target: dense, reference: clear } }, cals });
    const baseline = predictTrain({ schedule: s, startDate: TOMORROW, now: NOW, signals: { ...noSignals, liveRun: run }, cals });
    expect(foggier.stops[2]!.mu).toBeGreaterThan(baseline.stops[2]!.mu + 10);
    const clearer = predictTrain({ schedule: s, startDate: TOMORROW, now: NOW, signals: { ...noSignals, liveRun: run, fog: { target: clear, reference: dense } }, cals });
    expect(clearer.stops[2]!.mu).toBeLessThan(baseline.stops[2]!.mu);
  });
  it("lets a late-arriving rake delay tomorrow's departure", () => {
    const ret = trainReturnOfA();
    // Return working arrives at X (our origin) tonight, scheduled 22:00, running 3 hours late.
    const rakeRun = mkLive(ret, TODAY, [180, 180], 1);
    const rc = rakeCarry(s, TOMORROW, rakeRun);
    expect(rc).not.toBeNull();
    // arrives 01:00, +60 min turnaround => ready 02:00, departure is 06:00: no delay
    expect(rc!.depDelayMin).toBe(0);
    const later = mkLive(ret, TODAY, [480, 480], 1);
    const rc2 = rakeCarry(s, TOMORROW, later);
    // arrives 06:00 next day, +60 => 07:00 vs 06:00 sched => 60 late
    expect(rc2!.depDelayMin).toBeCloseTo(60, 0);
    const p = predictTrain({ schedule: s, startDate: TOMORROW, now: NOW, signals: { ...noSignals, liveRun: mkLive(s, TODAY, [0, 0, 0], 3), rakeRun: later }, cals });
    expect(p.stops[0]!.mu).toBeGreaterThan(30);
    expect(p.stops[0]!.explain.rakeTrain).toBe("12002");
  });
  it("ignores a rake that terminates somewhere else or arrives after departure", () => {
    const ret = trainReturnOfA();
    const run = mkLive(ret, TODAY, [10, 10], 1);
    const wrong = { ...run, stops: run.stops.slice(0, 1) }; // last stop is no longer our origin
    expect(rakeCarry(s, TOMORROW, wrong)).toBeNull();
    const tooLate = mkLive(ret, addDays(TODAY, 1), [0, 0], 0); // scheduled to arrive after our departure
    expect(rakeCarry(s, TOMORROW, tooLate)).toBeNull();
  });
  it("switches to live mode for a run in progress and trusts reached stops", () => {
    const run = mkLive(s, TODAY, [45, 45, 45], 2);
    const p = predictTrain({ schedule: s, startDate: TODAY, now: NOW, signals: { ...noSignals, liveRun: run }, cals });
    expect(p.basis).toBe("live");
    expect(p.stops[1]!.actual).toBe(true);
    expect(p.stops[1]!.mu).toBe(45);
    expect(p.stops[1]!.sd).toBeLessThan(1);
    expect(p.stops[2]!.actual).toBe(false);
  });
  it("reports cancellations", () => {
    const run = mkLive(s, TODAY, [0, 0, 0], 0);
    run.cancelled = true;
    const p = predictTrain({ schedule: s, startDate: TODAY, now: NOW, signals: { ...noSignals, liveRun: run }, cals });
    expect(p.cancelled).toBe(true);
  });
  it("widens uncertainty with a longer lag", () => {
    const base = mkLive(s, TODAY, [40, 40, 40], 3);
    const near = predictTrain({ schedule: s, startDate: TOMORROW, now: NOW, signals: { ...noSignals, liveRun: base }, cals });
    const far = predictTrain({ schedule: s, startDate: addDays(TODAY, 3), now: NOW, signals: { ...noSignals, liveRun: base }, cals });
    expect(far.stops[2]!.sd).toBeGreaterThan(near.stops[2]!.sd);
    expect(far.bucket).toBe(2);
  });
});

describe("connection risk", () => {
  const sched = istMidnight(TODAY) + 10 * HOUR_MS;
  const risk = (arrMu: number, buf = 40, depMu = 0, sd = 12) =>
    connectionRisk({
      arr: { schedMs: sched, mu: arrMu, sd },
      dep: { schedMs: sched + buf * MIN_MS, mu: depMu, sd },
      minTransferMin: 20,
      seedKey: "t",
    });
  it("is safe when on time with a good buffer", () => {
    expect(risk(0, 60, 0, 5).pMiss).toBeLessThan(0.02);
  });
  it("is near-certain to miss when 2h late against a 40 min gap", () => {
    expect(risk(120).pMiss).toBeGreaterThan(0.95);
  });
  it("is monotonic in arrival delay and buffer", () => {
    expect(risk(30).pMiss).toBeGreaterThan(risk(10).pMiss);
    expect(risk(30, 90).pMiss).toBeLessThan(risk(30, 40).pMiss);
  });
  it("benefits when the outgoing train is also late", () => {
    expect(risk(60, 40, 60).pMiss).toBeLessThan(risk(60, 40, 0).pMiss);
  });
  it("is deterministic for a given seed and classifies thresholds", () => {
    expect(risk(25).pMiss).toBe(risk(25).pMiss);
    expect(classify(0.05)).toBe("safe");
    expect(classify(0.2)).toBe("watch");
    expect(classify(0.45)).toBe("risky");
    expect(classify(0.8)).toBe("likely-miss");
  });
});

describe("calibration", () => {
  it("solves linear systems", () => {
    const x = solve([2, 1, 0, 0, 1, 3, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], [5, 10, 3, 4]);
    expect(x![0]).toBeCloseTo(1, 6);
    expect(x![1]).toBeCloseTo(3, 6);
  });
  it("learns the true persistence weight from data and stays near the prior with little data", () => {
    let cal = defaultCalibration(NOW);
    const rng = (() => { let s = 7; return () => ((s = (s * 16807) % 2147483647) / 2147483647); })();
    const make = (n: number) =>
      Array.from({ length: n }, () => {
        const p = rng() * 120;
        const hh = p * (0.8 + 0.4 * rng());
        const y = 0.9 * p + 0.0 * hh + (rng() - 0.5) * 10;
        return { x: [p, hh, 0, 0] as [number, number, number, number], y };
      });
    const few = updateCalibration(cal, make(3), NOW);
    expect(Math.abs(few.beta[0] - 0.5)).toBeLessThan(0.15);
    for (let d = 0; d < 20; d++) cal = updateCalibration(cal, make(40), NOW);
    expect(cal.beta[0] + cal.beta[1]).toBeGreaterThan(0.75);
    expect(cal.beta[0] + cal.beta[1]).toBeLessThan(1.05);
    expect(cal.n).toBeGreaterThan(100);
  });
  it("bounds coefficients and kappa", () => {
    const cal = updateCalibration(defaultCalibration(NOW), [{ x: [100, 100, 0, 0], y: 5000 }], NOW);
    expect(Math.max(...cal.beta)).toBeLessThanOrEqual(1.5);
    expect(updateKappa(1, [10, 10, 10, 10, 10, 10])).toBeLessThanOrEqual(3);
    expect(updateKappa(1, [0.1, 0.1, 0.1, 0.1, 0.1])).toBeGreaterThanOrEqual(0.5);
    expect(updateKappa(1.3, [1])).toBe(1.3);
  });
});
