// Structured JSON logging. Never log secrets, tokens, e-mail addresses or phone numbers.
type Level = "debug" | "info" | "warn" | "error";
const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const min = order[(process.env.LOG_LEVEL as Level) ?? "info"] ?? 20;

function emit(level: Level, msg: string, fields?: Record<string, unknown>) {
  if (order[level] < min) return;
  const line = JSON.stringify({ level, msg, ...fields });
  if (level === "error") console.error(line);
  else console.log(line);
}

export const log = {
  debug: (m: string, f?: Record<string, unknown>) => emit("debug", m, f),
  info: (m: string, f?: Record<string, unknown>) => emit("info", m, f),
  warn: (m: string, f?: Record<string, unknown>) => emit("warn", m, f),
  error: (m: string, f?: Record<string, unknown>) => emit("error", m, f),
};

/** CloudWatch Embedded Metric Format: emits custom metrics with no PutMetricData calls. */
export function emitMetric(name: string, value: number, unit = "Count", dims: Record<string, string> = {}) {
  console.log(
    JSON.stringify({
      _aws: {
        Timestamp: Date.now(),
        CloudWatchMetrics: [
          { Namespace: "FogMode", Dimensions: [Object.keys(dims)], Metrics: [{ Name: name, Unit: unit }] },
        ],
      },
      ...dims,
      [name]: value,
    }),
  );
}

export function errInfo(e: unknown): Record<string, unknown> {
  if (e instanceof Error) return { error: e.name, message: e.message };
  return { error: String(e) };
}
