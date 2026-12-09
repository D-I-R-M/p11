import { MIN_MS } from "../time";
import { gaussian, hashSeed, mulberry32, sample, Z80, Z90 } from "./distribution";

export type RiskClass = "safe" | "watch" | "risky" | "likely-miss";

export function classify(pMiss: number): RiskClass {
  if (pMiss < 0.1) return "safe";
  if (pMiss < 0.3) return "watch";
  if (pMiss < 0.6) return "risky";
  return "likely-miss";
}

export interface EndModel {
  schedMs: number; // scheduled arrival (incoming train) or departure (outgoing train)
  mu: number;
  sd: number;
  actual?: boolean;
}

export interface ConnectionRisk {
  pMiss: number;
  pCatch: number;
  riskClass: RiskClass;
  scheduledBufferMin: number; // dep - arr - minTransfer, in the timetable
  arrivalP50: number;
  arrivalP80: number;
  arrivalP90: number;
  departureP50: number; // outgoing train departure, never earlier than schedule
  expectedWaitMin: number; // median minutes between arriving+transfer and the outgoing departure (negative = short)
}

/** Delays of two trains on the same day share weather/congestion; model that with a correlation. */
export const CORRELATION = 0.35;
const N = 4000;

export function connectionRisk(args: {
  arr: EndModel;
  dep: EndModel;
  minTransferMin: number;
  rho?: number;
  seedKey: string;
}): ConnectionRisk {
  const { arr, dep, minTransferMin, seedKey } = args;
  const rho = args.rho ?? CORRELATION;
  const rng = mulberry32(hashSeed(seedKey));
  let miss = 0;
  const gaps: number[] = [];
  for (let i = 0; i < N; i++) {
    const zc = gaussian(rng);
    const za = rho * zc + Math.sqrt(1 - rho * rho) * gaussian(rng);
    const zb = rho * zc + Math.sqrt(1 - rho * rho) * gaussian(rng);
    const dA = sample(arr, za);
    const dB = Math.max(0, sample(dep, zb)); // a train does not leave early
    const arrive = arr.schedMs + dA * MIN_MS;
    const depart = dep.schedMs + dB * MIN_MS;
    const gap = (depart - arrive) / MIN_MS - minTransferMin;
    gaps.push(gap);
    if (gap < 0) miss++;
  }
  gaps.sort((a, b) => a - b);
  const pMiss = miss / N;
  return {
    pMiss,
    pCatch: 1 - pMiss,
    riskClass: classify(pMiss),
    scheduledBufferMin: (dep.schedMs - arr.schedMs) / MIN_MS - minTransferMin,
    arrivalP50: arr.schedMs + arr.mu * MIN_MS,
    arrivalP80: arr.schedMs + sample(arr, Z80) * MIN_MS,
    arrivalP90: arr.schedMs + sample(arr, Z90) * MIN_MS,
    departureP50: dep.schedMs + Math.max(0, dep.mu) * MIN_MS,
    expectedWaitMin: gaps[Math.floor(N / 2)] ?? 0,
  };
}
