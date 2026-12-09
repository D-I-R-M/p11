// Non-secret runtime configuration only. Secrets are fetched from SSM at runtime (see secrets.ts).
function num(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined || v === "") return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Invalid numeric env ${name}`);
  return n;
}

export interface Config {
  tableName: string;
  topicArn: string;
  secretPrefix: string; // SSM path prefix, e.g. /fogmode/prod
  watchTrains: string[]; // optional corridor watchlist, keeps the model learning without users
  maxActiveJourneys: number;
  quotaResetDay: number; // day of month the provider quota renews (1-28)
  onDemandReservePct: number; // share of the quota kept for user requests
  onDemandDailyCap: number;
  minTransferDefaultMin: number;
  allowSms: boolean;
  appBaseUrl: string;
}

export function loadConfig(): Config {
  return {
    tableName: process.env.TABLE_NAME ?? "",
    topicArn: process.env.TOPIC_ARN ?? "",
    secretPrefix: process.env.SECRET_PREFIX ?? "/fogmode/prod",
    watchTrains: (process.env.WATCH_TRAINS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    maxActiveJourneys: num("MAX_ACTIVE_JOURNEYS", 15),
    quotaResetDay: Math.min(28, Math.max(1, num("QUOTA_RESET_DAY", 1))),
    onDemandReservePct: num("ON_DEMAND_RESERVE_PCT", 20),
    onDemandDailyCap: num("ON_DEMAND_DAILY_CAP", 150),
    minTransferDefaultMin: num("MIN_TRANSFER_MIN", 20),
    allowSms: process.env.ALLOW_SMS === "true",
    appBaseUrl: process.env.APP_BASE_URL ?? "",
  };
}
