import { describe, expect, it } from "vitest";
import { addDays, daysBetween, dowOf, fmtTime, isDateString, istDate, istMidnight, localIstToMs, timetableMs } from "../src/time";

describe("time", () => {
  it("round-trips IST dates", () => {
    const ms = istMidnight("2026-12-10");
    expect(istDate(ms)).toBe("2026-12-10");
    expect(istDate(ms - 1)).toBe("2026-12-09");
    expect(fmtTime(ms + 90 * 60_000)).toBe("01:30");
  });
  it("adds days across month and year ends", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(daysBetween("2026-12-09", "2026-12-12")).toBe(3);
  });
  it("finds weekday", () => {
    expect(dowOf("2026-12-09")).toBe("wed");
  });
  it("validates dates strictly", () => {
    expect(isDateString("2026-02-30")).toBe(false);
    expect(isDateString("2026-12-09")).toBe(true);
    expect(isDateString("09-12-2026")).toBe(false);
  });
  it("computes timetable time with day offsets", () => {
    expect(timetableMs("2026-12-09", 2, "01:15")).toBe(istMidnight("2026-12-09") + 25 * 3600_000 + 15 * 60_000);
  });
  it("parses Open-Meteo local time as IST", () => {
    expect(localIstToMs("2026-12-09T06:00")).toBe(istMidnight("2026-12-09") + 6 * 3600_000);
  });
});
