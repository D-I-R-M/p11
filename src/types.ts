import type { Dow } from "./time";

export interface StationRef {
  code: string;
  name: string;
}

/** One scheduled stop. Times are minutes-of-day plus a 1-based day offset from the run's start date. */
export interface RouteStop {
  seq: number;
  code: string;
  name: string;
  arr: string | null; // "HH:mm"
  dep: string | null;
  arrDay: number;
  depDay: number;
  distanceKm: number;
  isHalt: boolean;
  lat?: number;
  lng?: number;
}

export interface TrainSchedule {
  number: string;
  name: string;
  type: string;
  source: StationRef;
  destination: StationRef;
  runDays: Dow[];
  returnTrain: string | null;
  route: RouteStop[];
  fetchedAt: number;
}

export interface LiveStop {
  seq: number;
  code: string;
  name: string;
  isHalt: boolean;
  lat?: number;
  lng?: number;
  distanceKm: number | null;
  schedArr: number | null; // epoch ms
  schedDep: number | null;
  actArr: number | null;
  actDep: number | null;
  delayArr: number | null; // minutes
  delayDep: number | null;
}

export interface LiveRun {
  trainNumber: string;
  trainName: string;
  startDate: string; // YYYY-MM-DD, day the run departs its source
  status: string; // provider vocabulary, e.g. running / completed / cancelled
  delayMinutes: number | null;
  lastUpdatedAt: number | null;
  fetchedAt: number;
  cancelled: boolean;
  exceptions: { type: string; message: string }[];
  returnTrain: string | null;
  stops: LiveStop[];
}

export interface TrainBetweenEntry {
  trainNumber: string;
  trainName: string;
  trainType: string;
  runDays: Dow[];
  depTime: string; // at "from"
  depDay: number;
  arrTime: string; // at "to"
  arrDay: number;
  durationMin: number;
  startDateHint: string | null; // live.startDate when provider returned it
}

export interface QuotaInfo {
  limitMonth: number | null;
  remainingMonth: number | null;
  observedAt: number;
}

// ---- user journeys ----

export interface LegInput {
  train: string;
  from: string; // boarding station code
  to: string; // alighting station code
  date: string; // YYYY-MM-DD, the day you board at `from`
}

export type Contact = { kind: "email"; endpoint: string } | { kind: "sms"; endpoint: string };

export interface AlertRecord {
  at: number;
  key: string;
  pMiss: number;
}

export interface JourneyState {
  alerts: Record<string, AlertRecord>; // by connection index
  sentEve: boolean;
  sentLeave: boolean;
  lastCheckedAt: number | null;
}

export interface Journey {
  id: string;
  legs: LegInput[];
  minTransferMin: number;
  contact: Contact;
  tokenHash: string;
  subscriptionArn?: string;
  createdAt: number;
  firstDepartureMs: number;
  expiresAt: number;
  state: JourneyState;
}

export interface WatchItem {
  train: string;
  priority: 0 | 1 | 2 | 3;
  intervalMin: number;
  reasons: string[];
  dates: string[]; // run start dates whose live status matters (<= today)
  lastPolledAt: number;
  expiresAt: number;
}

export interface Calibration {
  /** Coefficients for [persist, hist, rake, fog]. */
  beta: [number, number, number, number];
  kappa: number; // uncertainty multiplier
  n: number; // effective samples
  A: number[]; // 4x4 normal-equation matrix (row-major)
  b: number[]; // 4-vector
  updatedAt: number;
}
