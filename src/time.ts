// All railway times are IST (UTC+05:30, no DST). Internally we use epoch milliseconds.
export const MIN_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
const IST_OFFSET_MS = 330 * MIN_MS;

export type Dow = "sun" | "mon" | "tue" | "wed" | "thu" | "fri" | "sat";
const DOWS: Dow[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

export function istDate(ms: number): string {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
}

export function isDateString(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Epoch ms of 00:00 IST on the given YYYY-MM-DD. */
export function istMidnight(date: string): number {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, d) - IST_OFFSET_MS;
}

export function addDays(date: string, n: number): string {
  return istDate(istMidnight(date) + n * DAY_MS + 12 * HOUR_MS);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((istMidnight(to) - istMidnight(from)) / DAY_MS);
}

export function dowOf(date: string): Dow {
  return DOWS[new Date(`${date}T00:00:00Z`).getUTCDay()] as Dow;
}

export function parseHHmm(s: string): number {
  const m = /^(\d{1,2}):(\d{2})/.exec(s);
  if (!m) throw new Error(`bad time ${s}`);
  return Number(m[1]) * 60 + Number(m[2]);
}

/** Absolute time of a timetable entry: run start date + (day-1) days + HH:mm. */
export function timetableMs(startDate: string, day: number, hhmm: string): number {
  return istMidnight(startDate) + (day - 1) * DAY_MS + parseHHmm(hhmm) * MIN_MS;
}

export function fmtTime(ms: number): string {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(11, 16);
}

export function fmtDayTime(ms: number): string {
  const d = new Date(ms + IST_OFFSET_MS);
  const mon = d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" });
  return `${d.getUTCDate()} ${mon} ${d.toISOString().slice(11, 16)}`;
}

export function fmtDuration(min: number): string {
  const m = Math.round(Math.abs(min));
  const h = Math.floor(m / 60);
  const r = m % 60;
  if (h === 0) return `${r} min`;
  return r === 0 ? `${h} h` : `${h} h ${r} min`;
}

/** Parse an ISO timestamp with offset to epoch ms; null if absent/invalid. */
export function isoToMs(s: string | null | undefined): number | null {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

/** Open-Meteo returns local wall-clock times (we request Asia/Kolkata). */
export function localIstToMs(s: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(s);
  if (!m) throw new Error(`bad local time ${s}`);
  return Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!) - IST_OFFSET_MS;
}
