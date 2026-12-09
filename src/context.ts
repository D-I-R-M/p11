import type { Config } from "./config";
import { loadConfig } from "./config";
import { getOptionalSecret, getSecret } from "./secrets";
import { OpenMeteoClient, type WeatherProvider } from "./providers/weather";
import { RailRadarClient } from "./providers/railradar";
import type { RailProvider } from "./providers/types";
import { DynamoDb, type Db } from "./store/db";
import { recordProviderQuota, type SpendKind } from "./store/repos";
import { BudgetedRail, budgetState } from "./services/governor";
import { SnsNotifier, type Notifier } from "./services/notifier";

export interface Deps {
  cfg: Config;
  db: Db;
  weather: WeatherProvider;
  notifier: Notifier;
  /** Raw provider (null when no key is configured). */
  rail: () => Promise<RailProvider | null>;
  /** Provider wrapped with a per-day allowance for the given traffic class. */
  budgetedRail: (kind: SpendKind, now: number) => Promise<BudgetedRail | null>;
  now: () => number;
}

export function buildDeps(parts: {
  cfg: Config;
  db: Db;
  weather: WeatherProvider;
  notifier: Notifier;
  rail: () => Promise<RailProvider | null>;
  now?: () => number;
}): Deps {
  const now = parts.now ?? Date.now;
  return {
    ...parts,
    now,
    budgetedRail: async (kind, t) => {
      const inner = await parts.rail();
      if (!inner) return null;
      const st = await budgetState(parts.db, parts.cfg, t);
      return new BudgetedRail(inner, parts.db, kind, kind === "ingest" ? st.ingestLeft : st.onDemandLeft, now);
    },
  };
}

let cached: Deps | undefined;

/** Lambda wiring. Secrets come from SSM at call time, never from environment variables. */
export function lambdaDeps(): Deps {
  if (cached) return cached;
  const cfg = loadConfig();
  if (!cfg.tableName || !cfg.topicArn) throw new Error("TABLE_NAME and TOPIC_ARN must be set");
  const db = new DynamoDb(cfg.tableName);
  const client = new RailRadarClient({
    apiKey: () => getSecret(`${cfg.secretPrefix}/railradar-api-key`),
    onQuota: (q) => recordProviderQuota(db, q),
  });
  let configured: boolean | undefined;
  cached = buildDeps({
    cfg,
    db,
    weather: new OpenMeteoClient({ apiKey: () => getOptionalSecret(`${cfg.secretPrefix}/open-meteo-api-key`) }),
    notifier: new SnsNotifier(cfg.topicArn, undefined, cfg.allowSms),
    rail: async () => {
      if (configured === false) return null;
      try {
        await getSecret(`${cfg.secretPrefix}/railradar-api-key`);
        configured = true;
        return client;
      } catch (e) {
        if (e instanceof Error && e.name === "ParameterNotFound") {
          configured = undefined; // re-check next time, the operator may add it later
          return null;
        }
        throw e;
      }
    },
  });
  return cached;
}
