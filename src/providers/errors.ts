export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: string,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

/** Monthly provider quota is used up: stop calling until it renews. */
export class QuotaExhaustedError extends ProviderError {
  constructor() {
    super("Provider monthly quota exhausted", 429, "QUOTA_EXHAUSTED");
    this.name = "QuotaExhaustedError";
  }
}

/** Per-minute limit hit: caller should stop this batch and try later. */
export class RateLimitedError extends ProviderError {
  constructor() {
    super("Provider per-minute rate limit hit", 429, "TOO_MANY_REQUESTS", true);
    this.name = "RateLimitedError";
  }
}

export const isNotRunning = (e: unknown) =>
  e instanceof ProviderError && (e.code === "TRAIN_NOT_RUNNING" || e.status === 422);
export const isNotFound = (e: unknown) => e instanceof ProviderError && e.status === 404;
