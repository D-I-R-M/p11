import { HOUR_MS } from "../time";
import type { WeatherHour } from "../providers/weather";
import type { RouteStop } from "../types";
import { stopTimes } from "./timetable";

/**
 * Minutes of extra delay accrued per hour spent in the given weather (heuristic prior).
 * Indian Railways imposes fog speed restrictions (~60 km/h in dense fog) and trains lose time on
 * every fog-affected hour. Numerical weather models over-forecast visibility in radiation fog, so a
 * humidity/dew-point/wind rule also triggers. The model learns a multiplier on this prior (see calibrate.ts).
 */
export function slowdownRate(h: WeatherHour | null): number {
  if (!h) return 0;
  let r = 0;
  const v = h.visibilityM;
  if (v !== null) r = v < 50 ? 40 : v < 200 ? 28 : v < 500 ? 16 : v < 1000 ? 7 : v < 2000 ? 2 : 0;
  if (h.rh !== null && h.tempC !== null && h.dewC !== null && h.windKmh !== null) {
    const spread = h.tempC - h.dewC;
    let hr = 0;
    if (spread <= 1 && h.rh >= 97 && h.windKmh <= 8) hr = 12;
    else if (spread <= 2 && h.rh >= 94 && h.windKmh <= 12) hr = 6;
    r = Math.max(r, hr);
  }
  return r;
}

export type FogLevel = "none" | "patchy" | "dense";
export const fogLevelOf = (rate: number): FogLevel => (rate >= 16 ? "dense" : rate >= 6 ? "patchy" : "none");

export interface FogSample {
  distanceKm: number; // position along the route
  hours: WeatherHour[]; // contiguous hourly series
}

export interface FogProfile {
  /** Cumulative expected fog delay (minutes) from the origin up to each route index. */
  accum: number[];
  peakRate: number;
  peakLevel: FogLevel;
  peakVisibilityM: number | null;
  peakNearStation: string | null;
  peakAtMs: number | null;
}

function hourAt(s: FogSample, t: number): WeatherHour | null {
  const first = s.hours[0];
  if (!first) return null;
  const idx = Math.floor((t - first.t) / HOUR_MS);
  return s.hours[idx] ?? null;
}

function nearest(samples: FogSample[], d: number): FogSample | null {
  let best: FogSample | null = null;
  let bd = Infinity;
  for (const s of samples) {
    const x = Math.abs(s.distanceKm - d);
    if (x < bd) {
      bd = x;
      best = s;
    }
  }
  return best;
}

/**
 * Expected fog delay accrued along the route for a run starting on `startDate`.
 * `shiftMin` shifts the schedule by the delay the train is already running (passage times move later).
 */
export function fogProfile(route: RouteStop[], startDate: string, shiftMin: number, samples: FogSample[]): FogProfile {
  const T = stopTimes(route, startDate);
  const accum = new Array<number>(route.length).fill(0);
  let peakRate = 0;
  let peakVis: number | null = null;
  let peakStation: string | null = null;
  let peakAt: number | null = null;
  for (let i = 1; i < route.length; i++) {
    const t0 = T.dep[i - 1]! + shiftMin * 60_000;
    const t1 = T.arr[i]! + shiftMin * 60_000;
    const durH = Math.max(0, (t1 - t0) / HOUR_MS);
    const midT = (t0 + t1) / 2;
    const midD = (route[i - 1]!.distanceKm + route[i]!.distanceKm) / 2;
    const s = nearest(samples, midD);
    const h = s ? hourAt(s, midT) : null;
    const rate = slowdownRate(h);
    accum[i] = accum[i - 1]! + rate * durH;
    if (rate > peakRate) {
      peakRate = rate;
      peakVis = h?.visibilityM ?? null;
      peakStation = route[i]!.name;
      peakAt = midT;
    }
  }
  return {
    accum,
    peakRate,
    peakLevel: fogLevelOf(peakRate),
    peakVisibilityM: peakVis,
    peakNearStation: peakStation,
    peakAtMs: peakAt,
  };
}

/** Pick up to k stops with coordinates spread along the route for weather sampling. */
export function pickSamplePoints(route: RouteStop[], k = 6): RouteStop[] {
  const withGeo = route.filter((s) => s.lat !== undefined && s.lng !== undefined);
  if (withGeo.length <= k) return withGeo;
  const total = route[route.length - 1]!.distanceKm || 1;
  const out: RouteStop[] = [];
  for (let j = 0; j < k; j++) {
    const target = (total * (j + 0.5)) / k;
    let best = withGeo[0]!;
    for (const s of withGeo) if (Math.abs(s.distanceKm - target) < Math.abs(best.distanceKm - target)) best = s;
    if (!out.includes(best)) out.push(best);
  }
  return out;
}
