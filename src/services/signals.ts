import { errInfo, log } from "../log";
import { ProviderError, isNotFound, isNotRunning } from "../providers/errors";
import type { RailProvider } from "../providers/types";
import type { WeatherHour, WeatherProvider } from "../providers/weather";
import { fogProfile, pickSamplePoints, type FogSample } from "../model/fog";
import type { Signals } from "../model/predictor";
import { istDate, MIN_MS } from "../time";
import type { Db } from "../store/db";
import {
  cacheGet,
  cachePut,
  getHistory,
  getRun,
  getSchedule,
  getStationGeo,
  latestRun,
  putRun,
  putSchedule,
  putStationGeo,
} from "../store/repos";
import type { LiveRun, TrainSchedule } from "../types";

export class DataUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DataUnavailableError";
  }
}
export class UnknownTrainError extends Error {
  constructor(public readonly train: string) {
    super(`Train ${train} was not found`);
    this.name = "UnknownTrainError";
  }
}

export interface LoaderOptions {
  /** Cached live status older than this triggers a refresh (if the budget allows). */
  liveMaxAgeMin: number;
}

/**
 * Gathers every signal the predictor needs, cache-first. When the provider budget is exhausted or the
 * provider is down it degrades to cached data and records a note instead of inventing numbers.
 */
export class SignalLoader {
  readonly notes: string[] = [];
  private readonly sched = new Map<string, TrainSchedule>();
  private readonly liveNow = new Map<string, LiveRun | null>();

  constructor(
    private readonly db: Db,
    private readonly rail: RailProvider | null,
    private readonly weather: WeatherProvider,
    private readonly now: number,
    private readonly opts: LoaderOptions = { liveMaxAgeMin: 45 },
  ) {}

  private note(s: string) {
    if (!this.notes.includes(s)) this.notes.push(s);
  }

  async schedule(no: string): Promise<TrainSchedule> {
    const hit = this.sched.get(no);
    if (hit) return hit;
    let s = await getSchedule(this.db, no, this.now);
    if (!s) {
      if (!this.rail) throw new DataUnavailableError("No railway data provider is configured");
      try {
        s = await this.rail.schedule(no);
        await putSchedule(this.db, s);
      } catch (e) {
        if (isNotFound(e)) throw new UnknownTrainError(no);
        throw new DataUnavailableError(`Timetable for ${no} is unavailable right now (${(e as Error).message})`);
      }
    }
    this.sched.set(no, s);
    return s;
  }

  private async refresh(no: string, date?: string): Promise<LiveRun | null> {
    if (!this.rail) return null;
    // Remember "not running / unknown" answers briefly so repeat requests do not burn provider quota.
    const negKey = `norun#${no}#${date ?? "cur"}`;
    if (await cacheGet<boolean>(this.db, negKey)) return null;
    try {
      const run = await this.rail.live(no, date);
      await putRun(this.db, run);
      await putStationGeo(this.db, run);
      return run;
    } catch (e) {
      if (isNotRunning(e) || isNotFound(e)) {
        await cachePut(this.db, negKey, true, 60 * MIN_MS, this.now);
        return null;
      }
      log.warn("live refresh failed", { train: no, ...errInfo(e) });
      if (e instanceof ProviderError || e instanceof Error) this.note(`Live status for ${no} could not be refreshed`);
      return null;
    }
  }

  /** Run currently in progress (or most recent we hold). */
  async currentRun(no: string): Promise<LiveRun | null> {
    if (this.liveNow.has(no)) return this.liveNow.get(no) ?? null;
    const cached = (await latestRun(this.db, no)) ?? null;
    const fresh = cached && this.now - cached.fetchedAt < this.opts.liveMaxAgeMin * MIN_MS;
    let run = cached;
    if (!fresh) run = (await this.refresh(no)) ?? cached;
    if (run && this.now - run.fetchedAt > 6 * 3600_000) {
      this.note(`Live status for ${no} is ${Math.round((this.now - run.fetchedAt) / 3600_000)} h old`);
    }
    this.liveNow.set(no, run);
    return run;
  }

  async runFor(no: string, date: string): Promise<LiveRun | null> {
    const cached = (await getRun(this.db, no, date)) ?? null;
    if (cached && this.now - cached.fetchedAt < this.opts.liveMaxAgeMin * MIN_MS) return cached;
    return (await this.refresh(no, date)) ?? cached;
  }

  private async weatherSamples(schedule: TrainSchedule): Promise<FogSample[] | null> {
    const geo = await getStationGeo(
      this.db,
      schedule.route.map((s) => s.code),
    );
    const route = schedule.route.map((s) => {
      const g = geo.get(s.code);
      return g ? { ...s, lat: g.lat, lng: g.lng } : s;
    });
    const points = pickSamplePoints(route, 6);
    if (points.length < 2) return null;
    const key = `wx#${schedule.number}#${Math.floor(this.now / 3600_000)}`;
    let series = await cacheGet<WeatherHour[][]>(this.db, key);
    if (!series) {
      try {
        series = await this.weather.hourly(points.map((p) => ({ lat: p.lat!, lng: p.lng! })));
        await cachePut(this.db, key, series, 90 * MIN_MS, this.now);
      } catch (e) {
        log.warn("weather fetch failed", errInfo(e));
        this.note("Fog forecast is unavailable right now");
        return null;
      }
    }
    return points.map((p, i) => ({ distanceKm: p.distanceKm, hours: series![i] ?? [] }));
  }

  /** Signals for predicting the run of `schedule` that starts on `startDate`. */
  async signalsFor(schedule: TrainSchedule, startDate: string): Promise<Signals> {
    const no = schedule.number;
    const today = istDate(this.now);

    // Which run do we know the most about?
    let liveRun: LiveRun | null = null;
    if (startDate <= today) {
      const target = await this.runFor(no, startDate);
      const started = target?.stops.some((s) => s.actArr !== null || s.actDep !== null) || target?.cancelled;
      liveRun = started ? target : await this.currentRun(no);
      if (liveRun && liveRun.startDate > startDate) liveRun = null;
    } else {
      liveRun = await this.currentRun(no);
    }

    const history = await getHistory(this.db, no, startDate);

    let rakeRun: LiveRun | null = null;
    if (schedule.returnTrain && (!liveRun || liveRun.startDate !== startDate)) {
      rakeRun = await this.currentRun(schedule.returnTrain);
    }

    let fog: Signals["fog"] = null;
    const samples = await this.weatherSamples(schedule);
    if (samples) {
      const shift = Math.min(240, Math.max(0, liveRun?.delayMinutes ?? 0));
      const target = fogProfile(schedule.route, startDate, shift, samples);
      const reference =
        liveRun && liveRun.startDate !== startDate ? fogProfile(schedule.route, liveRun.startDate, shift, samples) : null;
      fog = { target, reference };
    } else if (!this.notes.includes("Fog forecast is unavailable right now")) {
      this.note(`Fog forecast for ${no} needs station coordinates that are not known yet`);
    }
    return { liveRun, history, rakeRun, fog };
  }
}
