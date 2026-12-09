import { localIstToMs } from "../time";

/**
 * Open-Meteo hourly forecast (visibility, humidity, dew point, wind). Free for non-commercial use;
 * commercial use needs an Open-Meteo plan, in which case pass an apiKey (see docs/DATA_SOURCES.md).
 */
export interface WeatherHour {
  t: number; // epoch ms
  visibilityM: number | null;
  rh: number | null;
  tempC: number | null;
  dewC: number | null;
  windKmh: number | null;
}

export interface WeatherProvider {
  hourly(points: { lat: number; lng: number }[]): Promise<WeatherHour[][]>;
}

export interface OpenMeteoOptions {
  apiKey?: () => Promise<string | undefined>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface OmSeries {
  hourly?: {
    time: string[];
    visibility?: (number | null)[];
    relative_humidity_2m?: (number | null)[];
    temperature_2m?: (number | null)[];
    dew_point_2m?: (number | null)[];
    wind_speed_10m?: (number | null)[];
  };
}

export class OpenMeteoClient implements WeatherProvider {
  private readonly f: typeof fetch;
  constructor(private readonly o: OpenMeteoOptions = {}) {
    this.f = o.fetchImpl ?? fetch;
  }

  async hourly(points: { lat: number; lng: number }[]): Promise<WeatherHour[][]> {
    if (points.length === 0) return [];
    const key = await this.o.apiKey?.();
    const base = key ? "https://customer-api.open-meteo.com/v1/forecast" : "https://api.open-meteo.com/v1/forecast";
    const url = new URL(base);
    url.searchParams.set("latitude", points.map((p) => p.lat.toFixed(3)).join(","));
    url.searchParams.set("longitude", points.map((p) => p.lng.toFixed(3)).join(","));
    url.searchParams.set("hourly", "visibility,relative_humidity_2m,temperature_2m,dew_point_2m,wind_speed_10m");
    url.searchParams.set("timezone", "Asia/Kolkata");
    url.searchParams.set("past_days", "2");
    url.searchParams.set("forecast_days", "5");
    if (key) url.searchParams.set("apikey", key);

    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await this.f(url, { signal: AbortSignal.timeout(this.o.timeoutMs ?? 10_000) });
        if (res.ok) {
          const body = (await res.json()) as OmSeries | OmSeries[];
          const arr = Array.isArray(body) ? body : [body];
          return arr.map(toHours);
        }
        if (res.status < 500 && res.status !== 429) throw new Error(`Open-Meteo HTTP ${res.status}`);
        lastErr = new Error(`Open-Meteo HTTP ${res.status}`);
      } catch (e) {
        lastErr = e;
      }
      await new Promise((r) => setTimeout(r, 400 * 3 ** attempt));
    }
    throw lastErr instanceof Error ? lastErr : new Error("Open-Meteo unreachable");
  }
}

function toHours(s: OmSeries): WeatherHour[] {
  const h = s.hourly;
  if (!h) return [];
  return h.time.map((t, i) => ({
    t: localIstToMs(t),
    visibilityM: h.visibility?.[i] ?? null,
    rh: h.relative_humidity_2m?.[i] ?? null,
    tempC: h.temperature_2m?.[i] ?? null,
    dewC: h.dew_point_2m?.[i] ?? null,
    windKmh: h.wind_speed_10m?.[i] ?? null,
  }));
}
