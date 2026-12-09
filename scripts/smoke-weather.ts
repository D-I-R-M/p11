// Live check of the fog-forecast feed (no key needed): npm run smoke:weather
import { OpenMeteoClient } from "../src/providers/weather";
import { fogProfile } from "../src/model/fog";
import { addDays, fmtDayTime, istDate } from "../src/time";
import type { RouteStop } from "../src/types";

const hhmm = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(Math.floor(m % 60)).padStart(2, "0")}`;
// Real stations on the Delhi-Kanpur-Prayagraj corridor (coordinates from public geodata).
const stops: [string, string, number, number, number][] = [
  ["NDLS", "New Delhi", 28.643, 77.219, 0],
  ["ALJN", "Aligarh Jn", 27.883, 78.07, 130],
  ["ETW", "Etawah", 26.785, 79.02, 300],
  ["CNB", "Kanpur Central", 26.453, 80.352, 440],
  ["PRYJ", "Prayagraj Jn", 25.447, 81.82, 640],
];
const route: RouteStop[] = stops.map(([code, name, lat, lng, km], i) => ({
  seq: i + 1, code, name, lat, lng, distanceKm: km, isHalt: true,
  // night train leaving Delhi at 01:30, ~80 km/h: reaches Kanpur around 07:00, when fog is typical
  arr: i === 0 ? null : hhmm(90 + km * 0.75),
  dep: i === stops.length - 1 ? null : hhmm(90 + km * 0.75 + 5),
  arrDay: 1, depDay: 1,
}));
route[0]!.dep = "01:30";

const wx = new OpenMeteoClient();
const series = await wx.hourly(route.map((r) => ({ lat: r.lat!, lng: r.lng! })));
const samples = route.map((r, i) => ({ distanceKm: r.distanceKm, hours: series[i]! }));
const today = istDate(Date.now());
for (const d of [0, 1, 2, 3, 4].map((n) => addDays(today, n))) {
  const p = fogProfile(route, d, 0, samples);
  console.log(
    `${d}: expected fog delay by Prayagraj ${p.accum[p.accum.length - 1]!.toFixed(0)} min; peak ${p.peakLevel}` +
      (p.peakAtMs ? ` near ${p.peakNearStation} around ${fmtDayTime(p.peakAtMs)}, visibility ${p.peakVisibilityM ?? "n/a"} m` : ""),
  );
}
const first = series[0]!;
console.log(`hours returned per location: ${first.length}; first ${fmtDayTime(first[0]!.t)}, last ${fmtDayTime(first[first.length - 1]!.t)}`);
