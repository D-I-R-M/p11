import type { Context } from "aws-lambda";
import { lambdaDeps } from "../context";
import { emitMetric, errInfo, log } from "../log";
import { runIngest } from "../services/ingest";

/** EventBridge schedule: poll live running status for every watched train within the day's call budget. */
export const handler = async (_event: unknown, context: Context) => {
  const deps = lambdaDeps();
  const now = deps.now();
  try {
    const rail = await deps.budgetedRail("ingest", now);
    if (!rail) {
      log.error("railradar API key is not configured in SSM; ingest skipped");
      emitMetric("ProviderNotConfigured", 1);
      return { skipped: "provider-not-configured" };
    }
    return await runIngest({
      db: deps.db,
      cfg: deps.cfg,
      rail,
      now,
      deadlineMs: Date.now() + Math.max(10_000, context.getRemainingTimeInMillis() - 25_000),
    });
  } catch (e) {
    log.error("ingest crashed", errInfo(e));
    throw e; // let Lambda record the failure (alarm + DLQ)
  }
};
