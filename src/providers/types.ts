import type { LiveRun, QuotaInfo, TrainBetweenEntry, TrainSchedule } from "../types";

export interface RailProvider {
  schedule(trainNumber: string): Promise<TrainSchedule>;
  /** `date` = day the run departs its source. Omit to get the run currently in progress. */
  live(trainNumber: string, date?: string): Promise<LiveRun>;
  between(from: string, to: string, date: string): Promise<TrainBetweenEntry[]>;
}

export type QuotaListener = (q: QuotaInfo) => void | Promise<void>;
