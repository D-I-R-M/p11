import { MIN_MS, timetableMs } from "../time";
import type { RouteStop } from "../types";

export interface StopTimes {
  arr: number[]; // epoch ms per route index (origin: equals dep)
  dep: number[]; // destination: equals arr
}

/** Absolute scheduled times for a run, interpolating any stop without a published time by distance. */
export function stopTimes(route: RouteStop[], startDate: string): StopTimes {
  const n = route.length;
  const arr: (number | null)[] = route.map((s) => (s.arr ? timetableMs(startDate, s.arrDay, s.arr) : null));
  const dep: (number | null)[] = route.map((s) => (s.dep ? timetableMs(startDate, s.depDay, s.dep) : null));
  const known = route.map((_, i) => arr[i] ?? dep[i]);
  // interpolate by distance
  for (let i = 0; i < n; i++) {
    if (known[i] !== null) continue;
    let p = i - 1;
    while (p >= 0 && known[p] === null) p--;
    let q = i + 1;
    while (q < n && known[q] === null) q++;
    const dI = route[i]!.distanceKm;
    if (p >= 0 && q < n) {
      const tp = dep[p] ?? known[p]!;
      const tq = arr[q] ?? known[q]!;
      const dp = route[p]!.distanceKm;
      const dq = route[q]!.distanceKm;
      const f = dq > dp ? (dI - dp) / (dq - dp) : 0.5;
      known[i] = Math.round(tp + f * (tq - tp));
    } else if (p >= 0) known[i] = dep[p] ?? known[p]!;
    else if (q < n) known[i] = arr[q] ?? known[q]!;
    else known[i] = timetableMs(startDate, 1, "00:00");
  }
  const A = route.map((_, i) => arr[i] ?? known[i] ?? dep[i]!);
  const D = route.map((_, i) => dep[i] ?? known[i] ?? arr[i]!);
  // Never let a stop's departure precede its arrival (data quirks around midnight).
  for (let i = 0; i < n; i++) if (D[i]! < A[i]!) D[i] = A[i]! + 0 * MIN_MS;
  return { arr: A as number[], dep: D as number[] };
}
