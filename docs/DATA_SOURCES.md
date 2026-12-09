# Data sources, terms and caveats

| Data | Source | Key | Cost / limits |
|---|---|---|---|
| Live running status, timetable, trains between stations | [RailRadar API](https://railradar.in/docs) `GET /v1/trains/{no}/live`, `/v1/trains/{no}`, `/v1/trains/between/{from}/{to}` | Required (`Authorization: Bearer`) | Free sandbox 100 req/month (enough only to try it); Developer 30,000/month, 30/min; see [rate limits](https://railradar.in/docs/rate-limits) |
| Hourly visibility, humidity, dew point, wind, temperature | [Open-Meteo forecast API](https://open-meteo.com/en/docs) | None | **Free for non-commercial use only**; commercial use needs an Open-Meteo plan, then store its key as `/fogmode/<stage>/open-meteo-api-key` |

## Why a third party?

Indian Railways publishes no official developer API for live status. NTES (the official site) has no documented
API, and scraping it is fragile and may breach its terms, so Fog Mode talks to a documented commercial provider
behind the `RailProvider` interface (`src/providers/types.ts`). To use another provider, implement `schedule`,
`live`, `between` returning the normalised types in `src/types.ts` and wire it in `src/context.ts`.

## Request budget

Each live lookup is one request. The governor (`src/services/governor.ts`) allows
`remaining quota / days until renewal` per day, reserves `ON_DEMAND_RESERVE_PCT` (default 20%) for users, and
caches aggressively (timetables 14 days, live status 45 min, "not running" answers 60 min, between-lookups 6 h).
Polling cadence follows departure time: every 30 min within 8 h of departure (or while travelling), every 90 min within 36 h, every 3 h out to 96 h; return-working (rake) trains every 3 h. A two-train journey costs roughly 170 calls over its 4-day watch window (about 45/day), so a 30,000/month plan supports roughly 15 to 20 journeys at full cadence; set `MaxActiveJourneys` accordingly. Past the daily budget, low-priority polling is skipped first. The provider reports the
remaining quota in `X-RateLimit-Remaining-Month`; it is stored and exported as the `QuotaRemaining` metric.

## Station geometry

Coordinates for fog sampling come from the provider's live responses (`includeCoordinates=true`) and are cached
permanently in DynamoDB (`STN#<code>`). No coordinates are invented: a route with fewer than two known
coordinates has no fog feature and the response says so.

## Privacy

Stored per journey: train legs, dates, the e-mail address (only to create the SNS subscription and mask it in
the API), and a SHA-256 hash of the access token. E-mail addresses are never returned in full, logged, or
placed in URLs. Journeys and their subscription are deleted 6 hours after the last arrival (DynamoDB TTL
backs this up). No analytics, no cookies.
