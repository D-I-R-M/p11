import { describe, expect, it } from "vitest";
import { parseBetween, parseLive, parseSchedule, RailRadarClient } from "../src/providers/railradar";
import { ProviderError, QuotaExhaustedError, RateLimitedError } from "../src/providers/errors";
import { OpenMeteoClient } from "../src/providers/weather";

// Shapes taken from the provider's published documentation (https://railradar.in/docs).
const liveRaw = {
  trainNumber: "12919",
  trainName: "Malwa SF Express",
  startDate: "2026-06-22",
  lastUpdatedAt: "2026-06-22T07:14:00+05:30",
  status: "running",
  delayMinutes: 12,
  train: { returnTrain: "12920" },
  exceptions: [],
  route: [
    {
      sequence: 1, stationCode: "INDB", stationName: "Indore Junction", isHalt: true, lat: 22.72, lng: 75.86,
      scheduledArrival: null, scheduledDeparture: "2026-06-22T23:55:00+05:30",
      actualArrival: null, actualDeparture: "2026-06-23T00:07:00+05:30",
      delayArrival: null, delayDeparture: 12, status: "departed", distance: 0,
    },
    {
      sequence: 2, stationCode: "UJN", stationName: "Ujjain Junction", isHalt: true, lat: 23.17, lng: 75.78,
      scheduledArrival: "2026-06-23T00:55:00+05:30", scheduledDeparture: "2026-06-23T01:00:00+05:30",
      actualArrival: "2026-06-23T01:07:00+05:30", actualDeparture: null,
      delayArrival: 12, delayDeparture: null, status: "arrived", distance: 55,
    },
  ],
};

describe("RailRadar parsing", () => {
  it("parses a live run", () => {
    const r = parseLive(liveRaw, 1000);
    expect(r.trainNumber).toBe("12919");
    expect(r.returnTrain).toBe("12920");
    expect(r.stops[0]!.delayDep).toBe(12);
    expect(r.stops[1]!.actArr).toBe(Date.parse("2026-06-23T01:07:00+05:30"));
    expect(r.stops[1]!.lat).toBe(23.17);
    expect(r.cancelled).toBe(false);
  });
  it("flags cancellation", () => {
    const r = parseLive({ ...liveRaw, status: "cancelled" }, 1);
    expect(r.cancelled).toBe(true);
    const r2 = parseLive({ ...liveRaw, exceptions: [{ type: "CANCELLED", message: "x" }] }, 1);
    expect(r2.cancelled).toBe(true);
  });
  it("parses a schedule", () => {
    const s = parseSchedule(
      {
        train: {
          number: "12919", name: "Malwa", type: "Superfast Express",
          source: { code: "INDB", name: "Indore" }, destination: { code: "SVDK", name: "Katra" },
          runDays: ["mon", "TUE"], returnTrain: "12920",
        },
        route: [
          { sequence: 2, station: { code: "UJN", name: "Ujjain" }, arrival: "00:55", departure: "01:00", arrivalDay: 2, departureDay: 2, distance: 55, isHalt: true },
          { sequence: 1, station: { code: "INDB", name: "Indore" }, arrival: null, departure: "23:55", arrivalDay: 1, departureDay: 1, distance: 0, isHalt: true },
        ],
      },
      5,
    );
    expect(s.route.map((r) => r.code)).toEqual(["INDB", "UJN"]);
    expect(s.runDays).toEqual(["mon", "tue"]);
    expect(s.route[1]!.arrDay).toBe(2);
  });
  it("parses trains-between and drops entries without times", () => {
    const t = parseBetween({
      trains: [
        { train: { number: "1", name: "A", runDays: ["mon"] }, from: { departure: "06:00", day: 1 }, to: { arrival: "07:55", day: 1 }, duration: 115, live: { startDate: "2026-06-22" } },
        { train: { number: "2", name: "B", runDays: ["mon"] }, from: { departure: null }, to: { arrival: "07:55" } },
      ],
    });
    expect(t).toHaveLength(1);
    expect(t[0]!.startDateHint).toBe("2026-06-22");
  });
});

function res(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

describe("RailRadar client", () => {
  const mk = (fetchImpl: typeof fetch, onQuota?: (q: unknown) => void) =>
    new RailRadarClient({ apiKey: async () => "rr_test", fetchImpl, onQuota: onQuota as never, timeoutMs: 1000, retryBaseMs: 1 });

  it("sends the bearer key and reports quota headers", async () => {
    let seen: Headers | undefined;
    let quota: unknown;
    const c = mk(async (_u, init) => {
      seen = new Headers((init as RequestInit).headers);
      return res(200, { success: true, data: liveRaw }, { "x-ratelimit-limit-month": "30000", "x-ratelimit-remaining-month": "29990" });
    }, (q) => (quota = q));
    const run = await c.live("12919", "2026-06-22");
    expect(seen!.get("authorization")).toBe("Bearer rr_test");
    expect(run.startDate).toBe("2026-06-22");
    expect(quota).toMatchObject({ limitMonth: 30000, remainingMonth: 29990 });
  });
  it("requests coordinates and the date", async () => {
    let url = "";
    const c = mk(async (u) => {
      url = String(u);
      return res(200, { success: true, data: liveRaw });
    });
    await c.live("12919", "2026-06-22");
    expect(url).toContain("/trains/12919/live");
    expect(url).toContain("includeCoordinates=true");
    expect(url).toContain("date=2026-06-22");
  });
  it("maps quota exhaustion and rate limiting", async () => {
    const out = mk(async () => res(429, { success: false, error: { code: "TOO_MANY_REQUESTS", message: "x" } }, { "x-ratelimit-remaining-month": "0" }));
    await expect(out.live("1")).rejects.toBeInstanceOf(QuotaExhaustedError);
    const rl = mk(async () => res(429, { success: false, error: { code: "TOO_MANY_REQUESTS", message: "x" } }, { "x-ratelimit-remaining-month": "50" }));
    await expect(rl.live("1")).rejects.toBeInstanceOf(RateLimitedError);
  });
  it("does not retry client errors", async () => {
    let n = 0;
    const c = mk(async () => {
      n++;
      return res(422, { success: false, error: { code: "TRAIN_NOT_RUNNING", message: "no" } });
    });
    await expect(c.live("1", "2026-01-01")).rejects.toMatchObject({ code: "TRAIN_NOT_RUNNING", status: 422 });
    expect(n).toBe(1);
  });
  it("retries server errors then succeeds", async () => {
    let n = 0;
    const c = mk(async () => {
      n++;
      return n < 2 ? res(503, { success: false, error: { code: "UPSTREAM", message: "down" } }) : res(200, { success: true, data: liveRaw });
    });
    const r = await c.live("12919");
    expect(r.trainNumber).toBe("12919");
    expect(n).toBe(2);
  });
  it("surfaces a ProviderError when the upstream stays down", async () => {
    const c = mk(async () => res(503, { success: false, error: { code: "UPSTREAM", message: "down" } }));
    await expect(c.live("1")).rejects.toBeInstanceOf(ProviderError);
  });
});

describe("Open-Meteo client", () => {
  it("parses multi-location responses as IST hours", async () => {
    const one = { hourly: { time: ["2026-12-09T00:00", "2026-12-09T01:00"], visibility: [150, 900], relative_humidity_2m: [98, 95], temperature_2m: [8, 8], dew_point_2m: [7.5, 7], wind_speed_10m: [3, 4] } };
    let url = "";
    const c = new OpenMeteoClient({ fetchImpl: async (u) => ((url = String(u)), res(200, [one, one])) });
    const out = await c.hourly([{ lat: 28.6, lng: 77.2 }, { lat: 27.1, lng: 78 }]);
    expect(out).toHaveLength(2);
    expect(out[0]![0]!.visibilityM).toBe(150);
    expect(url).toContain("latitude=28.600%2C27.100");
    expect(url).toContain("timezone=Asia%2FKolkata");
  });
  it("handles a single-location object", async () => {
    const one = { hourly: { time: ["2026-12-09T00:00"], visibility: [150] } };
    const c = new OpenMeteoClient({ fetchImpl: async () => res(200, one) });
    const out = await c.hourly([{ lat: 1, lng: 2 }]);
    expect(out[0]![0]!.rh).toBeNull();
  });
});
