# How Fog Mode predicts tomorrow's delay

Goal: for train *T*, run starting on date *D*, station *s*, estimate the arrival-delay distribution, then
turn two such distributions (arriving train A, departing train B) into **P(miss the connection)**.

## 1. Per-stop forecast

For each stop the model builds four features (minutes) from data gathered today:

| Feature | Definition |
|---|---|
| `persist` | Delay of the **most recent run** of *T* at station *s* (observed if reached, otherwise the provider's estimate or the current delay carried forward, recovering 1 min per 100 km) |
| `hist` | Exponentially weighted mean (weight 0.85 per day of age) of *T*'s delay at *s* over up to 14 recorded days, excluding today's run |
| `rake` | If the return working of *T* ends at *T*'s origin and is due before *T*'s departure: `max(0, rakeArrival + 60 min turnaround - scheduledDeparture)`, decaying downstream with the same recovery rate |
| `fog` | `fogAccum(D) - fogAccum(today)`: expected extra delay from fog on *D* minus the fog today's delay already contains |

`fogAccum` integrates, along the route and through the timetable, a slowdown rate in min/hour that depends on
forecast visibility (<50 m: 40, <200 m: 28, <500 m: 16, <1000 m: 7, <2 km: 2) or, because weather models
over-forecast visibility in radiation fog, on a saturation rule (dew-point spread, RH, wind). Weather is sampled
at up to 6 points along the route and matched to each segment by distance.

```
median delay  mu = b1*persist + b2*hist + b3*rake + b4*fog        (floor -5, cap 900)
scale         sd = kappa * (6 + 0.3*max(mu,0)) * (1 + 0.25*lag)    (inflated when inputs are missing)
```

Prior coefficients are `b = [0.5, 0.35, 0.8, 0.6]`; `kappa = 1`. Missing inputs are handled explicitly:
no history -> `hist := persist`; no run today -> `persist := hist` with wider spread; neither -> **prior-only**
(weather and rake only, deliberately wide, shown as *low confidence*).

If *T*'s target run is already in progress, **live mode** applies: stops reached are facts (sd 0.5 min); stops
ahead use the current delay with recovery plus fog still to come on the forecast.

## 2. Distribution

Delays are right-skewed. We use a **split normal** around the median: lower scale `0.7*sd`, upper `1.3*sd`, so
the median is exactly `mu` and P80/P90 are `mu + 1.3*sd*0.84 / 1.28`.

## 3. Connection risk

Monte Carlo (4,000 draws, seeded per connection so results are stable): sample `dA` and `dB` with a shared
latent factor (correlation 0.35: same weather, same congestion). The rider arrives at
`schedArr_A + dA`; train B leaves at `schedDep_B + max(0, dB)`. **Miss** when the gap is below the change time.
Classes: safe < 10%, watch < 30%, risky < 60%, likely-miss.

## 4. Alternatives

For a connection above 15% risk, the planner asks the provider for trains between the change station and the
destination (same day and next morning, <= 20 h after the original), runs the **same model** on each candidate
and keeps those you would reach with >= 85% probability, ranked by 80%-sure arrival. For the first change it also
considers an earlier first train that still makes the onward one. A weak alternative is recommended only if it is
clearly better than the original plan. Seat availability and ticket validity are **not** checked.

## 5. Learning loop

* Each forecast (features, mu, sd) for the boarding and alighting stops is stored (`PRED#<date>`).
* Nightly (02:00 IST), for runs that started two days ago, the evaluator joins forecasts to recorded actuals
  (`HIST#<train>`), then
  * updates the **normal equations** `A = 0.97 A + sum x x^T`, `b = 0.97 b + sum x y` per lag bucket
    and re-solves `(A + 600 I) b = b_vec + 600 b0` (ridge toward the prior; coefficients clamped to [0, 1.5]);
  * nudges `kappa` so predicted spread matches observed absolute errors;
  * publishes MAE, bias, **P80 coverage** (target 0.80) and the MAE of the naive baseline
    (`tomorrow = today`) at `/api/health` and as CloudWatch metrics `ForecastMAE`, `ForecastCoverage80`.
* With `n < 50` calibrated samples the confidence label never reaches "high".

## Known weaknesses

* Rake pairing assumes the usual return-working link and a 60 min turnaround; trains with different linkage
  will carry a spurious or missing rake term (the regression shrinks it if it does not help).
* Fog heuristics are priors tuned to Indo-Gangetic winter fog; the learned multiplier corrects scale, not shape.
* Cancellations, diversions and block-induced delays are only seen when they already appear in today's run.
* Forecast accuracy beyond about 3 days falls back toward history; the UI marks it low confidence.
