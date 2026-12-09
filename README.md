# Fog Mode

It is December and North India's trains run hours late. Tell Fog Mode your journey and it warns you,
**before you leave home**, which connection you are about to miss and what to take instead.

```
Change at Yburg Jn: you will most likely miss the connection (95% chance).
  12001 Alpha Express arrives 11:16 (scheduled 10:00, ~1 h 17 min late)
  22001 Beta Mail departs 10:44
  Why: today's run of 12001 is about 90 min late at Yburg Jn; delays like this tend to repeat.
  What to take instead: 22002 Gamma Express, leaves 12:30, 86% chance you make it, reaches Zeta City ~17:30
```

*(Output above is from the test suite's synthetic timetable, shown only to illustrate the format.
The running service shows nothing but real data, or says it has none.)*

## The hard part: guessing tomorrow's delay from today's running status

Fog Mode combines four signals per train and station (details and maths in [docs/MODEL.md](docs/MODEL.md)):

| Signal | Why it predicts tomorrow |
|---|---|
| **Today's running status** of the same train | Congestion, fog corridors and maintenance blocks persist for days |
| **Delay history** it records per train and station | Smooths one-off bad days |
| **Rake linkage**: the late arrival of the train's return working | Most trains are formed from the rake of the opposite working, so a late rake means a late start |
| **Fog forecast** (visibility, humidity, wind) vs today's | Tomorrow's delay = today's, adjusted for how much foggier or clearer it will be |

Every forecast is stored. Two days later it is scored against what actually happened, the coefficients
are refit (online ridge regression), and the uncertainty is recalibrated. Accuracy versus the naive
"tomorrow equals today" guess is published on the page and at `/api/health`. Until it has enough
history, Fog Mode says **low confidence** rather than pretending.

## Real data only

Nothing is simulated at runtime.

* **Live running status, timetables, trains between stations:** [RailRadar](https://railradar.in/docs),
  a third-party Indian Railways data API (needs an API key; there is no official public API).
* **Fog forecast:** [Open-Meteo](https://open-meteo.com) hourly visibility, humidity, dew point, wind (no key).
* If the provider key is missing or its quota is used up, the API answers `503` / uses clearly labelled
  cached data. It never fabricates numbers. See [docs/DATA_SOURCES.md](docs/DATA_SOURCES.md).

## Architecture

```mermaid
flowchart LR
  EB1[EventBridge<br/>every 15 min] --> ING[Lambda: ingest]
  EB2[EventBridge<br/>every 30 min] --> MON[Lambda: monitor]
  EB3[EventBridge<br/>02:00 IST] --> EVAL[Lambda: evaluate]
  RR[(RailRadar API)] --> ING
  ING --> DDB[(DynamoDB<br/>runs, history, forecasts,<br/>calibration, journeys)]
  OM[(Open-Meteo)] --> API
  OM --> MON
  USER((Rider)) --> APIGW[HTTP API] --> API[Lambda: api + web page]
  API <--> DDB
  MON <--> DDB
  EVAL <--> DDB
  MON --> SNS[SNS topic<br/>filter policy per journey] --> MAIL((E-mail))
  SSM[SSM SecureString<br/>provider key] -.-> ING & MON & API
```

| Piece | Job |
|---|---|
| **EventBridge** | three schedules: ingest (15 min), monitor (30 min), nightly evaluation |
| **Lambda `ingest`** | polls live status for watched trains inside a **daily quota budget**, stores runs and per-station delay history, back-fills a week of history for new trains |
| **Lambda `monitor`** | re-assesses each watched journey, decides what to send (evening-before briefing, risk alerts, all-clear, leave-home check) with de-duplication |
| **Lambda `evaluate`** | scores forecasts vs reality, refits the model, publishes accuracy |
| **Lambda `api`** | the web page and JSON API (`/api/advice`, `/api/journeys`, `/api/trains/{no}`, `/api/health`) |
| **DynamoDB** | single on-demand table, TTLs on everything transient, PITR on, deletion protection on |
| **SNS** | one topic; each rider's e-mail subscription carries a `journeyId` filter policy, so a publish reaches only its owner. Subscribers must confirm via AWS's e-mail |

## Quick start (local, real data, no AWS)

```powershell
npm install
copy .env.example .env.local     # put your RailRadar key in .env.local (git-ignored)
npm run dev                      # http://localhost:8787
```

Open Meteo needs no key: `npm run smoke:weather` prints a live fog profile for the Delhi to Prayagraj corridor.

## Deploy to AWS (sequential, secrets never in code or env vars)

Full runbook with checks at each step: [docs/OPERATIONS.md](docs/OPERATIONS.md). In short:

1. `aws sts get-caller-identity` and confirm the account and region.
2. `.\scripts\deploy.ps1 -Region ap-south-1 -OpsEmail you@example.com` (builds, tests, `sam deploy`).
3. `.\scripts\set-secret.ps1 -Region ap-south-1` stores the RailRadar key in **SSM Parameter Store
   (SecureString)** from a hidden prompt. It is read at runtime and cached for 5 minutes, so you can rotate it
   without redeploying.
4. Open the `AppUrl` output, check the status pill, create a journey.
5. (Optional) `deploy/github-oidc.yaml` + the `Deploy` workflow for keyless CI/CD.

## Built for long-term running

* **Quota governor**: the provider's monthly quota is spread over the days left, with a reserve for user
  requests; polling is prioritised by how soon a journey departs. See `src/services/governor.ts`.
* **Graceful degradation**: provider down, quota out, weather down: cached data is used and the response says so.
* **Self-limiting**: journey cap, per-IP and per-email rate limits, request size caps, API Gateway throttling.
* **Idempotent jobs** with DynamoDB leases (no double-runs), reserved concurrency 1, no automatic retry storms.
* **Operations**: CloudWatch alarms (errors, ingest stopped, provider key missing, quota low), 30-day log retention,
  structured JSON logs, custom metrics (forecast MAE, P80 coverage, quota remaining).
* **No secrets**: SSM SecureString, OIDC deploys, secret scanner in CI and a pre-commit hook, `.env*` ignored.

## Tests

```powershell
npm run validate    # typecheck + 80+ tests + secret scan
npm run build       # bundles dist/<lambda>/index.mjs
```

The suite uses a clearly labelled test double for the railway provider (`test/fixtures.ts`) so logic can be
verified offline; production code has no such data.

## Limits you should know

* Third-party data: accuracy and uptime depend on RailRadar. Not affiliated with Indian Railways, CRIS or IRCTC.
* The Developer plan (30,000 requests/month) supports roughly 15 to 20 journeys watched at full cadence
  (default cap `MaxActiveJourneys=15`); when the day's budget runs out, low-priority polling is skipped first. Open-Meteo is free for non-commercial use only.
* Alternatives come from the timetable and the same model. Seat availability and ticket validity are **not** checked.
* SMS in India needs DLT registration, so e-mail is the supported channel.
