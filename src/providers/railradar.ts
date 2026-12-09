import { z } from "zod";
import type { Dow } from "../time";
import { isoToMs } from "../time";
import type { LiveRun, LiveStop, RouteStop, TrainBetweenEntry, TrainSchedule } from "../types";
import { ProviderError, QuotaExhaustedError, RateLimitedError } from "./errors";
import type { QuotaListener, RailProvider } from "./types";

/**
 * RailRadar (https://railradar.in/docs) is a third-party Indian Railways data API.
 * It is NOT an official Indian Railways API; see docs/DATA_SOURCES.md for caveats.
 */
const DEFAULT_BASE = "https://api.railradar.in/v1";

const nn = z.number().nullish();
const ns = z.string().nullish();

const liveStopSchema = z
  .object({
    sequence: z.number(),
    stationCode: z.string(),
    stationName: ns,
    isHalt: z.boolean().nullish(),
    lat: nn,
    lng: nn,
    distance: nn,
    scheduledArrival: ns,
    scheduledDeparture: ns,
    actualArrival: ns,
    actualDeparture: ns,
    delayArrival: nn,
    delayDeparture: nn,
  })
  .passthrough();

const liveSchema = z
  .object({
    trainNumber: z.string(),
    trainName: ns,
    startDate: z.string(),
    lastUpdatedAt: ns,
    status: ns,
    delayMinutes: nn,
    train: z.object({ returnTrain: ns }).passthrough().nullish(),
    exceptions: z.array(z.object({ type: z.string(), message: ns }).passthrough()).nullish(),
    route: z.array(liveStopSchema),
  })
  .passthrough();

const stationRef = z.object({ code: z.string(), name: z.string() }).passthrough();
const scheduleSchema = z
  .object({
    train: z
      .object({
        number: z.string(),
        name: z.string(),
        type: ns,
        source: stationRef,
        destination: stationRef,
        runDays: z.array(z.string()),
        returnTrain: ns,
      })
      .passthrough(),
    route: z.array(
      z
        .object({
          sequence: z.number(),
          station: stationRef,
          arrival: ns,
          departure: ns,
          arrivalDay: nn,
          departureDay: nn,
          distance: nn,
          isHalt: z.boolean().nullish(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

const betweenSchema = z
  .object({
    trains: z.array(
      z
        .object({
          train: z
            .object({ number: z.string(), name: z.string(), type: ns, runDays: z.array(z.string()) })
            .passthrough(),
          from: z.object({ departure: ns, day: nn }).passthrough(),
          to: z.object({ arrival: ns, day: nn }).passthrough(),
          duration: nn,
          live: z.object({ startDate: ns }).passthrough().nullish(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

const DOW_SET = new Set(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
const toDows = (a: string[]): Dow[] => a.map((d) => d.toLowerCase()).filter((d) => DOW_SET.has(d)) as Dow[];

export interface RailRadarOptions {
  apiKey: () => Promise<string>;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  onQuota?: QuotaListener;
  timeoutMs?: number;
  retryBaseMs?: number;
  now?: () => number;
}

export class RailRadarClient implements RailProvider {
  private readonly base: string;
  private readonly f: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly o: RailRadarOptions) {
    this.base = o.baseUrl ?? DEFAULT_BASE;
    this.f = o.fetchImpl ?? fetch;
    this.now = o.now ?? Date.now;
  }

  async schedule(trainNumber: string): Promise<TrainSchedule> {
    const data = await this.get(`/trains/${encodeURIComponent(trainNumber)}`, {});
    return parseSchedule(data, this.now());
  }

  async live(trainNumber: string, date?: string): Promise<LiveRun> {
    const data = await this.get(`/trains/${encodeURIComponent(trainNumber)}/live`, {
      date,
      includeCoordinates: "true",
    });
    return parseLive(data, this.now());
  }

  async between(from: string, to: string, date: string): Promise<TrainBetweenEntry[]> {
    const data = await this.get(`/trains/between/${encodeURIComponent(from)}/${encodeURIComponent(to)}`, { date });
    return parseBetween(data);
  }

  private async get(path: string, query: Record<string, string | undefined>): Promise<unknown> {
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, v);
    const key = await this.o.apiKey();
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await this.f(url, {
          headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
          signal: AbortSignal.timeout(this.o.timeoutMs ?? 8000),
        });
        await this.reportQuota(res);
        const body = (await res.json().catch(() => null)) as {
          success?: boolean;
          data?: unknown;
          error?: { code?: string; message?: string };
        } | null;
        if (res.ok && body?.success !== false && body?.data !== undefined) return body.data;
        const code = body?.error?.code ?? `HTTP_${res.status}`;
        const msg = body?.error?.message ?? res.statusText;
        if (res.status === 429) {
          const remaining = Number(res.headers.get("x-ratelimit-remaining-month"));
          if (Number.isFinite(remaining) && remaining <= 0) throw new QuotaExhaustedError();
          throw new RateLimitedError();
        }
        const retryable = res.status >= 500;
        const err = new ProviderError(`${code}: ${msg}`, res.status, code, retryable);
        if (!retryable) throw err;
        lastErr = err;
      } catch (e) {
        if (e instanceof ProviderError && !e.retryable) throw e;
        if (e instanceof QuotaExhaustedError || e instanceof RateLimitedError) throw e;
        lastErr = e; // network error / timeout / 5xx
      }
      await new Promise((r) => setTimeout(r, (this.o.retryBaseMs ?? 300) * 3 ** attempt));
    }
    if (lastErr instanceof ProviderError) throw lastErr;
    throw new ProviderError(`Provider unreachable: ${(lastErr as Error)?.message ?? "unknown"}`, 503, "UNREACHABLE", true);
  }

  private async reportQuota(res: Response) {
    if (!this.o.onQuota) return;
    const lim = Number(res.headers.get("x-ratelimit-limit-month"));
    const rem = Number(res.headers.get("x-ratelimit-remaining-month"));
    if (!Number.isFinite(lim) && !Number.isFinite(rem)) return;
    await this.o.onQuota({
      limitMonth: Number.isFinite(lim) ? lim : null,
      remainingMonth: Number.isFinite(rem) ? rem : null,
      observedAt: this.now(),
    });
  }
}

export function parseSchedule(raw: unknown, now: number): TrainSchedule {
  const d = scheduleSchema.parse(raw);
  const route: RouteStop[] = d.route
    .map((s) => ({
      seq: s.sequence,
      code: s.station.code,
      name: s.station.name,
      arr: s.arrival ?? null,
      dep: s.departure ?? null,
      arrDay: s.arrivalDay ?? 1,
      depDay: s.departureDay ?? s.arrivalDay ?? 1,
      distanceKm: s.distance ?? 0,
      isHalt: s.isHalt ?? true,
    }))
    .sort((a, b) => a.seq - b.seq);
  return {
    number: d.train.number,
    name: d.train.name,
    type: d.train.type ?? "",
    source: d.train.source,
    destination: d.train.destination,
    runDays: toDows(d.train.runDays),
    returnTrain: d.train.returnTrain ?? null,
    route,
    fetchedAt: now,
  };
}

export function parseLive(raw: unknown, now: number): LiveRun {
  const d = liveSchema.parse(raw);
  const stops: LiveStop[] = d.route
    .map((s) => ({
      seq: s.sequence,
      code: s.stationCode,
      name: s.stationName ?? s.stationCode,
      isHalt: s.isHalt ?? true,
      ...(s.lat != null && s.lng != null ? { lat: s.lat, lng: s.lng } : {}),
      distanceKm: s.distance ?? null,
      schedArr: isoToMs(s.scheduledArrival),
      schedDep: isoToMs(s.scheduledDeparture),
      actArr: isoToMs(s.actualArrival),
      actDep: isoToMs(s.actualDeparture),
      delayArr: s.delayArrival ?? null,
      delayDep: s.delayDeparture ?? null,
    }))
    .sort((a, b) => a.seq - b.seq);
  const exceptions = (d.exceptions ?? []).map((e) => ({ type: e.type, message: e.message ?? "" }));
  const status = d.status ?? "unknown";
  return {
    trainNumber: d.trainNumber,
    trainName: d.trainName ?? d.trainNumber,
    startDate: d.startDate,
    status,
    delayMinutes: d.delayMinutes ?? null,
    lastUpdatedAt: isoToMs(d.lastUpdatedAt),
    fetchedAt: now,
    cancelled: /cancel/i.test(status) || exceptions.some((e) => e.type === "CANCELLED"),
    exceptions,
    returnTrain: d.train?.returnTrain ?? null,
    stops,
  };
}

export function parseBetween(raw: unknown): TrainBetweenEntry[] {
  const d = betweenSchema.parse(raw);
  return d.trains
    .filter((t) => t.from.departure && t.to.arrival)
    .map((t) => ({
      trainNumber: t.train.number,
      trainName: t.train.name,
      trainType: t.train.type ?? "",
      runDays: toDows(t.train.runDays),
      depTime: t.from.departure as string,
      depDay: t.from.day ?? 1,
      arrTime: t.to.arrival as string,
      arrDay: t.to.day ?? 1,
      durationMin: t.duration ?? 0,
      startDateHint: t.live?.startDate ?? null,
    }));
}
