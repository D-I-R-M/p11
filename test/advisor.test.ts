import { describe, expect, it } from "vitest";
import { advise, makeCtx, ValidationError } from "../src/services/advisor";
import { DataUnavailableError, SignalLoader } from "../src/services/signals";
import { MemoryDb } from "../src/store/db";
import { predictionsForDate } from "../src/store/repos";
import { addDays } from "../src/time";
import { FakeRail, FakeWeather, NOW, TODAY, mkDeps, seedQuota, testConfig, worldWithLateA, trainA, trainB, mkLive } from "./fixtures";

const TOMORROW = addDays(TODAY, 1);
const legs = (over: Partial<{ a: string; b: string }> = {}) => [
  { train: "12001", from: "XXX", to: "YYY", date: TOMORROW },
  { train: "22001", from: "YYY", to: "ZZZ", date: TOMORROW },
];

async function run(rail: FakeRail | null, weather = new FakeWeather(), opts = { logPredictions: false, alternatives: true }, input = legs(), db = new MemoryDb(() => NOW)) {
  await seedQuota(db);
  const loader = new SignalLoader(db, rail, weather, NOW);
  const ctx = await makeCtx(db, testConfig, rail, loader, NOW, opts);
  return { advice: await advise(ctx, { legs: input, minTransferMin: 20 }), db, loader };
}

describe("advise", () => {
  it("warns about the connection you will miss and recommends the next safe train", async () => {
    const rail = worldWithLateA();
    const { advice } = await run(rail);
    const c = advice.connections[0]!;
    expect(c.station.code).toBe("YYY");
    expect(["risky", "likely-miss"]).toContain(c.risk.class);
    expect(c.risk.pMiss).toBeGreaterThan(0.5);
    expect(c.recommendation?.train).toBe("22002");
    expect(c.recommendation!.pCatch).toBeGreaterThan(0.85);
    expect(c.reasons.join(" ")).toMatch(/Today's run of 12001/);
    expect(advice.overall).not.toBe("safe");
    expect(advice.legs[0]!.to.delayMin).toBeGreaterThan(30);
  });

  it("says the plan is safe when today's trains are on time", async () => {
    const rail = new FakeRail();
    const A = trainA();
    const B = trainB();
    [A, B].forEach((s) => rail.addSchedule(s));
    rail.addRun(mkLive(A, TODAY, [0, 0, 0], 3));
    rail.addRun(mkLive(B, TODAY, [0, 0, 0], 3));
    const hist = new MemoryDb(() => NOW);
    const { advice } = await run(rail, new FakeWeather(10000), { logPredictions: false, alternatives: true }, legs(), hist);
    expect(advice.connections[0]!.risk.class).toBe("safe");
    expect(advice.connections[0]!.recommendation).toBeNull();
  });

  it("increases risk when the fog forecast is worse than today", async () => {
    const mk = () => {
      const rail = new FakeRail();
      const A = trainA();
      const B = trainB();
      [A, B].forEach((s) => rail.addSchedule(s));
      rail.addRun(mkLive(A, TODAY, [25, 25, 25], 3));
      rail.addRun(mkLive(B, TODAY, [0, 0, 0], 3));
      return rail;
    };
    const tomorrowFoggy = (t: number) => (t >= new Date(TOMORROW + "T00:00:00+05:30").getTime() ? 80 : 9000);
    const clear = await run(mk(), new FakeWeather(9000));
    const fog = await run(mk(), new FakeWeather(tomorrowFoggy));
    expect(fog.advice.connections[0]!.risk.pMiss).toBeGreaterThan(clear.advice.connections[0]!.risk.pMiss);
    expect(fog.advice.connections[0]!.reasons.join(" ")).toMatch(/Fog forecast/);
  });

  it("is low confidence and says why when nothing is known", async () => {
    const rail = new FakeRail();
    [trainA(), trainB()].forEach((s) => rail.addSchedule(s));
    const { advice } = await run(rail);
    expect(advice.confidence).toBe("low");
    expect(advice.connections[0]!.reasons.join(" ")).toMatch(/no recent running data/i);
  });

  it("degrades to cached data and notes it when live refresh fails", async () => {
    const rail = worldWithLateA();
    const db = new MemoryDb(() => NOW);
    await run(rail, new FakeWeather(), { logPredictions: false, alternatives: false }, legs(), db); // warms the cache
    rail.failLive = true;
    const later = NOW + 3 * 3600_000;
    const loader = new SignalLoader(db, rail, new FakeWeather(), later);
    const ctx = await makeCtx(db, testConfig, rail, loader, later, { logPredictions: false, alternatives: false });
    const advice = await advise(ctx, { legs: legs(), minTransferMin: 20 });
    expect(advice.connections[0]!.risk.pMiss).toBeGreaterThan(0.4); // still informed by the cached run
    expect(advice.notes.join(" ")).toMatch(/could not be refreshed/);
  });

  it("rejects invalid journeys with helpful messages", async () => {
    const rail = worldWithLateA();
    await expect(run(rail, undefined, undefined, [{ train: "12001", from: "YYY", to: "XXX", date: TOMORROW }, legs()[1]!])).rejects.toThrow(/comes after/);
    await expect(run(rail, undefined, undefined, [legs()[0]!, { train: "22001", from: "NNN", to: "ZZZ", date: TOMORROW }])).rejects.toThrow(/one station/);
    await expect(run(rail, undefined, undefined, [legs()[0]!, { train: "22001", from: "YYY", to: "ZZZ", date: TODAY }])).rejects.toBeInstanceOf(ValidationError);
    await expect(run(rail, undefined, undefined, [legs()[0]!, { train: "22001", from: "YYY", to: "ZZZ", date: addDays(TODAY, 4) }])).rejects.toThrow(/more than 48 hours/);
    await expect(run(rail, undefined, undefined, [legs()[0]!, { train: "99999", from: "YYY", to: "ZZZ", date: TOMORROW }])).rejects.toThrow(/not found/);
  });

  it("rejects a date the train does not run", async () => {
    const rail = worldWithLateA();
    rail.schedules.set("12001", { ...trainA(), runDays: ["sat"] });
    await expect(run(rail)).rejects.toThrow(/does not start/);
  });

  it("fails clearly without a data provider instead of inventing numbers", async () => {
    await expect(run(null)).rejects.toBeInstanceOf(DataUnavailableError);
  });

  it("stores forecasts for later scoring", async () => {
    const rail = worldWithLateA();
    const { db } = await run(rail, new FakeWeather(), { logPredictions: true, alternatives: false });
    const preds = await predictionsForDate(db, TOMORROW);
    expect(preds.length).toBeGreaterThanOrEqual(4);
    expect(preds.find((p) => p.train === "12001" && p.station === "YYY")).toBeTruthy();
  });

  it("does not spend provider calls beyond the cached state on a second identical request", async () => {
    const rail = worldWithLateA();
    const db = new MemoryDb(() => NOW);
    await run(rail, new FakeWeather(), { logPredictions: false, alternatives: true }, legs(), db);
    const first = rail.calls.length;
    await run(rail, new FakeWeather(), { logPredictions: false, alternatives: true }, legs(), db);
    expect(rail.calls.length).toBe(first);
  });
});

describe("deps helper", () => {
  it("builds", () => {
    expect(mkDeps(null).deps.cfg.topicArn).toBe("arn:test");
  });
});
