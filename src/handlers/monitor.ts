import { lambdaDeps } from "../context";
import { errInfo, log } from "../log";
import { runMonitor } from "../services/monitor";

/** EventBridge schedule: re-assess watched journeys and send alerts through SNS. */
export const handler = async () => {
  const deps = lambdaDeps();
  const now = deps.now();
  try {
    return await runMonitor({
      db: deps.db,
      cfg: deps.cfg,
      rail: await deps.budgetedRail("ingest", now),
      weather: deps.weather,
      notifier: deps.notifier,
      now,
    });
  } catch (e) {
    log.error("monitor crashed", errInfo(e));
    throw e;
  }
};
