import { lambdaDeps } from "../context";
import { errInfo, log } from "../log";
import { runEvaluation } from "../services/evaluate";

/** Nightly: score yesterday's forecasts against reality and refit the model. */
export const handler = async () => {
  const deps = lambdaDeps();
  try {
    return await runEvaluation(deps.db, deps.now());
  } catch (e) {
    log.error("evaluation crashed", errInfo(e));
    throw e;
  }
};
