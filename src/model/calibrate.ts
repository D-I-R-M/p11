import type { Calibration } from "../types";
import { PRIOR_BETA } from "../store/repos";

/**
 * Online ridge regression toward the prior coefficients, with exponential forgetting.
 * Each daily evaluation folds the day's (features, actual delay) pairs into the normal equations
 * A = λA + Σ x xᵀ, b = λb + Σ x y and re-solves (A + τI)β = b + τβ₀.
 */
export const FORGET = 0.97;
export const RIDGE = 600; // pseudo-observations pulling toward the prior while data is scarce
export const BETA_MIN = 0;
export const BETA_MAX = 1.5;

export type Features = [number, number, number, number];
export interface Sample {
  x: Features;
  y: number;
}

export function solve(A: number[], b: number[], n = 4): number[] | null {
  const M = Array.from({ length: n }, (_, i) => [...A.slice(i * n, i * n + n), b[i]!]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[p]![c]!)) p = r;
    if (Math.abs(M[p]![c]!) < 1e-9) return null;
    [M[c], M[p]] = [M[p]!, M[c]!];
    for (let r = c + 1; r < n; r++) {
      const f = M[r]![c]! / M[c]![c]!;
      for (let k = c; k <= n; k++) M[r]![k] = M[r]![k]! - f * M[c]![k]!;
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r]![n]!;
    for (let k = r + 1; k < n; k++) s -= M[r]![k]! * x[k]!;
    x[r] = s / M[r]![r]!;
  }
  return x;
}

export function updateCalibration(cal: Calibration, samples: Sample[], now: number): Calibration {
  if (samples.length === 0) return cal;
  const A = cal.A.map((v) => v * FORGET);
  const b = cal.b.map((v) => v * FORGET);
  for (const { x, y } of samples) {
    for (let i = 0; i < 4; i++) {
      b[i] = b[i]! + x[i]! * y;
      for (let j = 0; j < 4; j++) A[i * 4 + j] = A[i * 4 + j]! + x[i]! * x[j]!;
    }
  }
  const Ar = [...A];
  const br = [...b];
  for (let i = 0; i < 4; i++) {
    Ar[i * 4 + i] = Ar[i * 4 + i]! + RIDGE;
    br[i] = br[i]! + RIDGE * PRIOR_BETA[i]!;
  }
  const sol = solve(Ar, br);
  const beta = (sol ?? cal.beta).map((v) => Math.min(BETA_MAX, Math.max(BETA_MIN, v))) as Calibration["beta"];
  return { ...cal, beta, A, b, n: cal.n * FORGET + samples.length, updatedAt: now };
}

/** Move kappa toward the value that makes the predicted scale match observed absolute errors. */
export function updateKappa(kappa: number, ratios: number[]): number {
  if (ratios.length < 5) return kappa;
  const mean = ratios.reduce((a, b) => a + b, 0) / ratios.length;
  const target = mean / 0.8; // E|z| = 0.8 for a unit normal
  const next = kappa * 0.8 + target * 0.2;
  return Math.min(3, Math.max(0.5, next));
}
