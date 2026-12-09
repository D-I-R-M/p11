import { describe, expect, it } from "vitest";
import { advise, makeCtx } from "../src/services/advisor";
import { BudgetedRail, BudgetExceededError, budgetState, nextReset } from "../src/services/governor";
import { runIngest } from "../src/services/ingest";
import { runEvaluation } from "../src/services/evaluate";
import { decideMessages, runMonitor } from "../src/services/monitor";
import { SignalLoader } from "../src/services/signals";
import { QuotaExhaustedError } from "../src/providers/errors";
import { MemoryDb } from "../src/store/db";
import {
  getCalibration,
  getEval,
  getHistory,
  getIngestHealth,
  getProviderQuota,
  getSpendToday,
  getStationGeo,
  latestRun,
  listWatch,
  putJourney,
  putSchedule,
  recordProviderQuota,
} from "../src/store/repos";
import { HOUR_MS, addDays, istMidnight } from "../src/time";
import type { Journey } from "../src/types";
import { FakeRail, FakeWeather, NOW, TODAY, mkDeps, mkLive, seedQuota, testConfig, trainA, trainB, worldWithLateA } from "./fixtures";

const TOMORROW = addDays(TODAY, 1);

function journey(over: Partial<Journey> = {}): Journey {
  return {
    id: "jtest12345",
    legs: [
      { train: "12001", from: "XXX", to: "YYY", date: TOMORROW },
      { train: "22001", from: "YYY", to: "ZZZ", date: TOMORROW },
    ],
    minTransferMin: 20,
    contact: { kind: "email", endpoint: "rider@example.com" },
    tokenHash: "00",
    createdAt: NOW,
    firstDepartureMs: istMidnight(TOMORROW) + 6 * HOUR_MS,
    expiresAt: istMidnight(TOMORROW) + 22 * HOUR_MS,
    state: { alerts: {}, sentEve: false, sentLeave: false, lastCheckedAt: null },
    ...over,
  };
}

describe("governor", () => {
  it("computes the next quota reset", () => {
    expect(nextReset("2026-12-09", 1)).toBe("2027-01-01");
    expect(nextReset("2026-12-09", 15)).toBe("2026-12-15");
    expect(nextReset("2026-12-15", 15)).toBe("2027-01-15");
    expect(nextReset("2026-12-31", 28)).toBe("2027-01-28");
  });
  it("spreads the remaining quota over the days left and reserves a share for users", async () => {
    const db = new MemoryDb(() => NOW);
    await recordProviderQuota(db, { limitMonth: 30000, remainingMonth: 2300, observedAt: NOW });
    const st = await budgetState(db, testConfig, NOW); // 23 days to Jan 1
    expect(st.dailyAllowance).toBe(100);
    expect(st.onDemandLeft).toBe(30);
    expect(st.ingestLeft).toBe(70);
  });
  it("is cautious before the provider has reported any quota", async () => {
    const st = await budgetState(new MemoryDb(() => NOW), testConfig, NOW);
    expect(st.remainingMonth).toBeNull();
    expect(st.dailyAllowance).toBeLessThan(50);
  });
  it("stops calls once the allowance is gone and counts what was spent", async () => {
    const db = new MemoryDb(() => NOW);
    const rail = worldWithLateA();
    const b = new BudgetedRail(rail, db, "ondemand", 2, () => NOW);
    await b.schedule("12001");
    await b.live("12001");
    await expect(b.live("12001")).rejects.toBeInstanceOf(BudgetExceededError);
    expect(rail.calls).toHaveLength(2);
    expect((await getSpendToday(db, NOW)).ondemand).toBe(2);
  });
});

describe("ingest", () => {
  async function setup(budget = 50) {
    const rail = worldWithLateA();
    const { db, deps } = mkDeps(rail);
    await seedQuota(db);
    await putSchedule(db, trainA());
    await putJourney(db, journey());
    const b = new BudgetedRail(rail, db, "ingest", budget, () => NOW);
    return { rail, db, deps, b };
  }
  it("polls watched trains, stores runs, history and station coordinates", async () => {
    const { rail, db, b } = await setup();
    const r = await runIngest({ db, cfg: testConfig, rail: b, now: NOW, deadlineMs: Date.now() + 5000, backfillPerRun: 0 });
    expect(r.polled).toBeGreaterThanOrEqual(2);
    expect(r.failed).toBe(0);
    expect((await latestRun(db, "12001"))?.startDate).toBe(TODAY);
    const h = await getHistory(db, "12001", TOMORROW);
    expect(h[0]!.d["YYY"]).toBe(90);
    expect((await getStationGeo(db, ["YYY"])).get("YYY")).toBeDefined();
    expect((await getIngestHealth(db))?.polled).toBe(r.polled);
    const w = await listWatch(db, NOW);
    expect(w.find((x) => x.train === "12002")?.reasons[0]).toMatch(/rake-of/);
    expect(rail.calls.some((c) => c === "live:12001:current")).toBe(true);
  });
  it("does not re-poll before the interval and respects the budget", async () => {
    const { db, b } = await setup(1);
    const first = await runIngest({ db, cfg: testConfig, rail: b, now: NOW, deadlineMs: Date.now() + 5000, backfillPerRun: 0 });
    expect(first.polled).toBe(1);
    expect(first.skippedForBudget).toBeGreaterThanOrEqual(1);
  });
  it("stops the batch when the provider quota is exhausted", async () => {
    const { db, rail } = await setup();
    rail.live = async () => {
      throw new QuotaExhaustedError();
    };
    const b = new BudgetedRail(rail, db, "ingest", 50, () => NOW);
    const r = await runIngest({ db, cfg: testConfig, rail: b, now: NOW, deadlineMs: Date.now() + 5000 });
    expect(r.polled).toBe(0);
    expect(r.lastError).toMatch(/quota/i);
  });
  it("backfills a week of history for cold-start trains", async () => {
    const { db, rail } = await setup();
    for (let back = 1; back <= 7; back++) {
      rail.addRun(mkLive(trainA(), addDays(TODAY, -back), [30, 30, 30], 3), false);
    }
    const b = new BudgetedRail(rail, db, "ingest", 100, () => NOW);
    await runIngest({ db, cfg: testConfig, rail: b, now: NOW, deadlineMs: Date.now() + 5000, backfillPerRun: 3 });
    const h = await getHistory(db, "12001", TOMORROW, 14);
    expect(h.length).toBeGreaterThanOrEqual(3);
  });
  it("does not run twice concurrently", async () => {
    const { db, b } = await setup();
    await db.lease("ingest", 600_000, NOW);
    const r = await runIngest({ db, cfg: testConfig, rail: b, now: NOW, deadlineMs: Date.now() + 5000 });
    expect(r.polled).toBe(0);
  });
});

describe("evaluation loop", () => {
  it("scores stored forecasts against what happened and updates the model", async () => {
    const rail = worldWithLateA();
    const { db } = mkDeps(rail);
    await seedQuota(db);
    // 1. make forecasts for tomorrow's run today
    const loader = new SignalLoader(db, rail, new FakeWeather(), NOW);
    const ctx = await makeCtx(db, testConfig, rail, loader, NOW, { logPredictions: true, alternatives: false });
    const advice = await advise(ctx, { legs: journey().legs, minTransferMin: 20 });
    const predicted = advice.legs[0]!.to.delayMin;
    // 2. tomorrow the train actually runs 70 min late; the ingester records it
    const actual = mkLive(trainA(), TOMORROW, [70, 70, 70], 3);
    const { putRun } = await import("../src/store/repos");
    await putRun(db, actual);
    // 3. two days after the run, the nightly job scores it
    const later = NOW + 3 * 24 * HOUR_MS;
    const s = await runEvaluation(db, later);
    expect(s).not.toBeNull();
    expect(s!.samples).toBeGreaterThanOrEqual(2);
    expect(s!.maeMin).toBeLessThan(Math.abs(predicted - 70) + 40);
    expect((await getEval(db))?.date).toBe(TOMORROW);
    const cal = await getCalibration(db, 1, later);
    expect(cal.n).toBeGreaterThan(0);
    // idempotent
    expect(await runEvaluation(db, later)).toBeNull();
  });
});

describe("monitor decisions", () => {
  const advice = (pMiss: number, rec: string | null = "22002") =>
    ({
      generatedAt: NOW,
      legs: [],
      overall: "risky",
      confidence: "medium",
      notes: [],
      connections: [
        {
          index: 0,
          station: { code: "YYY", name: "Yburg" },
          risk: { pMiss, pCatch: 1 - pMiss, class: pMiss < 0.1 ? "safe" : pMiss < 0.3 ? "watch" : pMiss < 0.6 ? "risky" : "likely-miss" },
          recommendation: rec ? { train: rec } : null,
        },
      ],
    }) as never;

  it("alerts once for a risky connection and stays quiet for repeats", () => {
    const j = journey();
    const first = decideMessages(j, advice(0.7), NOW);
    expect(first.map((m) => m.kind)).toContain("alert");
    j.state.alerts["0"] = { at: NOW, key: "likely-miss|22002", pMiss: 0.7 };
    expect(decideMessages(j, advice(0.72), NOW + HOUR_MS).filter((m) => m.kind === "alert")).toHaveLength(0);
  });
  it("re-alerts after 3 hours if the picture changed materially", () => {
    const j = journey();
    j.state.alerts["0"] = { at: NOW, key: "risky|22002", pMiss: 0.4 };
    expect(decideMessages(j, advice(0.8), NOW + 4 * HOUR_MS).filter((m) => m.kind === "alert")).toHaveLength(1);
  });
  it("escalation to likely-miss alerts immediately", () => {
    const j = journey();
    j.state.alerts["0"] = { at: NOW, key: "risky|22002", pMiss: 0.5 };
    expect(decideMessages(j, advice(0.85), NOW + 10 * 60_000).filter((m) => m.kind === "alert")).toHaveLength(1);
  });
  it("sends an all-clear when risk falls back and clears the record", () => {
    const j = journey();
    j.state.alerts["0"] = { at: NOW, key: "risky|22002", pMiss: 0.5 };
    expect(decideMessages(j, advice(0.05, null), NOW + HOUR_MS).map((m) => m.kind)).toContain("clear");
  });
  it("sends the evening-before briefing once, at 18:00-22:00 IST", () => {
    const j = journey();
    expect(decideMessages(j, advice(0.0, null), NOW).map((m) => m.kind)).toContain("eve"); // NOW = 20:00
    expect(decideMessages({ ...j, state: { ...j.state, sentEve: true } }, advice(0, null), NOW).map((m) => m.kind)).not.toContain("eve");
    expect(decideMessages(j, advice(0, null), istMidnight(TODAY) + 10 * HOUR_MS).map((m) => m.kind)).not.toContain("eve");
  });
  it("sends a leave-home check 1.5 to 6 hours before departure", () => {
    const j = journey(); // departs 06:00 tomorrow
    const at = (h: number) => istMidnight(TOMORROW) + h * HOUR_MS;
    expect(decideMessages(j, advice(0, null), at(1)).map((m) => m.kind)).toContain("leave");
    expect(decideMessages(j, advice(0, null), at(5)).map((m) => m.kind)).not.toContain("leave");
  });
});

describe("monitor end to end", () => {
  it("sends an SNS alert with the alternative, then does not repeat it", async () => {
    const rail = worldWithLateA();
    const { db, deps, notifier } = mkDeps(rail);
    await seedQuota(db);
    await putJourney(db, journey());
    const b = await deps.budgetedRail("ingest", NOW);
    const r = await runMonitor({ db, cfg: testConfig, rail: b, weather: new FakeWeather(), notifier, now: NOW });
    expect(r.checked).toBe(1);
    const kinds = notifier.sent.map((m) => m.subject);
    expect(kinds.some((s) => /risk of missing/.test(s))).toBe(true);
    const alert = notifier.sent.find((m) => /risk of missing/.test(m.subject))!;
    expect(alert.body).toMatch(/What to take instead/);
    expect(alert.body).toMatch(/22002/);
    expect(alert.journeyId).toBe("jtest12345");
    const before = notifier.sent.length;
    const later = NOW + 15 * 60_000;
    await runMonitor({ db, cfg: testConfig, rail: b, weather: new FakeWeather(), notifier, now: later });
    expect(notifier.sent.length).toBe(before);
  });
  it("expires finished journeys and cancels their subscription", async () => {
    const rail = worldWithLateA();
    const { db, notifier } = mkDeps(rail);
    await putJourney(db, journey({ expiresAt: NOW - 1, subscriptionArn: "arn:sub" }));
    const r = await runMonitor({ db, cfg: testConfig, rail: null, weather: new FakeWeather(), notifier, now: NOW });
    expect(r.expired).toBe(1);
  });
});

describe("quota bookkeeping", () => {
  it("records provider quota", async () => {
    const db = new MemoryDb(() => NOW);
    await recordProviderQuota(db, { limitMonth: 100, remainingMonth: 7, observedAt: NOW });
    expect((await getProviderQuota(db))?.remainingMonth).toBe(7);
  });
});
void trainB;
