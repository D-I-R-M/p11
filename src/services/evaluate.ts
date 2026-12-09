import { emitMetric, log } from "../log";
import { UP } from "../model/distribution";
import { Z80 } from "../model/distribution";
import { updateCalibration, updateKappa, type Sample } from "../model/calibrate";
import type { Db, Item } from "../store/db";
import {
  getCalibration,
  predictionsForDate,
  putCalibration,
  putEval,
  type EvalSummary,
  type PredictionLog,
} from "../store/repos";
import { addDays, istDate } from "../time";

/**
 * Closes the learning loop. For runs that started two days ago, compare each stored forecast with the
 * delay actually observed, refit the model coefficients, recalibrate the uncertainty, and publish the
 * accuracy (MAE vs the naive "tomorrow equals today" baseline, and P80 coverage).
 */
export async function runEvaluation(db: Db, now: number): Promise<EvalSummary | null> {
  const date = addDays(istDate(now), -2);
  if (!(await db.put({ pk: "EVALDONE", sk: date, at: now, ttl: Math.floor(now / 1000) + 90 * 86400 }, { ifNotExists: true }))) {
    log.info("evaluation already done", { date });
    return null;
  }
  const preds = await predictionsForDate(db, date);
  const byBucket: Record<1 | 2, { samples: Sample[]; ratios: number[] }> = {
    1: { samples: [], ratios: [] },
    2: { samples: [], ratios: [] },
  };
  let n = 0;
  let abs = 0;
  let bias = 0;
  let cover = 0;
  let baseAbs = 0;
  const histCache = new Map<string, Record<string, number> | undefined>();
  for (const p of preds as PredictionLog[]) {
    let h = histCache.get(p.train);
    if (!histCache.has(p.train)) {
      h = (await db.get<Item & { d: Record<string, number> }>(`HIST#${p.train}`, p.startDate))?.d;
      histCache.set(p.train, h);
    }
    const actual = h?.[p.station];
    if (actual === undefined) continue;
    const bucket = (p.horizon === 2 ? 2 : 1) as 1 | 2;
    byBucket[bucket].samples.push({ x: p.features, y: actual });
    byBucket[bucket].ratios.push(Math.abs(actual - p.mu) / Math.max(1, p.baseSd));
    n++;
    abs += Math.abs(actual - p.mu);
    bias += p.mu - actual;
    baseAbs += Math.abs(actual - p.features[0]);
    if (actual <= p.mu + UP * p.sd * Z80) cover++;
  }
  for (const b of [1, 2] as const) {
    if (byBucket[b].samples.length === 0) continue;
    const cal = await getCalibration(db, b, now);
    const upd = updateCalibration(cal, byBucket[b].samples, now);
    upd.kappa = updateKappa(cal.kappa, byBucket[b].ratios);
    await putCalibration(db, b, upd);
    log.info("calibration updated", { bucket: b, samples: byBucket[b].samples.length, beta: upd.beta, kappa: upd.kappa });
  }
  if (n === 0) {
    log.info("no scored forecasts", { date, stored: preds.length });
    return null;
  }
  const summary: EvalSummary = {
    at: now,
    date,
    samples: n,
    maeMin: abs / n,
    biasMin: bias / n,
    coverage80: cover / n,
    baselineMaeMin: baseAbs / n,
  };
  await putEval(db, summary);
  emitMetric("ForecastMAE", summary.maeMin, "None");
  emitMetric("ForecastCoverage80", summary.coverage80, "None");
  emitMetric("ForecastSamples", n);
  return summary;
}
