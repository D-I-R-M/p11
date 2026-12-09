# Operations runbook

Do the steps in order. Each ends with a check; stop if the check fails.

## 0. Prerequisites

* An AWS account and credentials configured locally (`aws sts get-caller-identity` prints the right account).
* AWS SAM CLI, Node 20+ (22 recommended), PowerShell or bash.
* A RailRadar API key (Developer plan or higher for real use). **Never paste it into chat, code, issues or CI settings.**
* An e-mail address for operational alarms (optional but recommended).

## 1. Verify locally (no AWS spend)

```powershell
npm ci
npm run validate        # typecheck, tests, secret scan
npm run smoke:weather   # live Open-Meteo check; prints a fog profile
```

## 2. Deploy the stack (creates everything but holds no secret)

```powershell
.\scripts\deploy.ps1 -Region ap-south-1 -OpsEmail you@example.com
```

Check: the stack `fog-mode-prod` is `CREATE_COMPLETE`; confirm the SNS e-mail sent to `OpsEmail`;
the `AppUrl` output loads and the status pill says *data provider not configured* (expected until step 3).

## 3. Store the provider key

```powershell
.\scripts\set-secret.ps1 -Stage prod -Region ap-south-1
```

The prompt is hidden; the value goes to SSM as a `SecureString` through a temp file that is deleted at once.
Check: `aws ssm get-parameter --name /fogmode/prod/railradar-api-key --query Parameter.Type` prints `"SecureString"`
(do **not** add `--with-decryption`). Within 15 minutes the first ingest runs; the page's pill turns green.

## 4. Smoke test the live system

1. Open `AppUrl`, enter two real consecutive trains and a station, click **Check my connections**.
2. Watch the journey with your own e-mail; click the AWS confirmation link.
3. Within 30 minutes `monitor` assesses it; CloudWatch Logs for `MonitorFunction` shows `monitor done`.
4. After two full days, `GET /api/health` shows `model.evaluation` populated.

## 5. Keyless CI/CD (optional)

1. `aws cloudformation deploy --template-file deploy/github-oidc.yaml --stack-name fog-mode-github-oidc --capabilities CAPABILITY_NAMED_IAM`
   (add `--parameter-overrides CreateOidcProvider=false` if the account already has the GitHub provider).
2. In the GitHub repo, create environment `production` with required reviewers, and **variables** (not secrets)
   `AWS_DEPLOY_ROLE_ARN`, `AWS_REGION`, `OPS_EMAIL`.
3. Run the **Deploy** workflow. It uses 1-hour OIDC credentials limited to this repo's `production` environment.
   Tighten the role's resource scopes further for your organisation.

## Routine operations

| Task | How |
|---|---|
| Rotate the provider key | Run `set-secret` again. Lambdas pick it up within 5 minutes. Revoke the old key at the provider. |
| Raise or lower capacity | `sam deploy ... --parameter-overrides MaxActiveJourneys=N QuotaResetDay=D` |
| Keep the model learning with no users | Set the `WatchTrains` parameter to a few corridor trains (costs quota) |
| See model accuracy | `GET /api/health` -> `model.evaluation` (MAE vs the naive baseline, P80 coverage) |
| Read logs | CloudWatch Logs groups of the four functions; JSON lines, 30-day retention |
| Back up | DynamoDB point-in-time recovery is on (35 days). The table has deletion protection and `Retain` |
| Remove everything | Disable deletion protection on the table, delete the stack, delete the table and the SSM parameters |

## Alarms and what to do

| Alarm | Meaning | Action |
|---|---|---|
| `IngestErrors` | Ingest Lambda is failing | Check logs; usually provider outage (self-heals) or a bad key (rotate) |
| `IngestNotRunning` | Schedule stopped | Check EventBridge rule is enabled |
| `ProviderNotConfigured` | SSM key missing | Step 3 |
| `ProviderQuotaLow` | Fewer than threshold requests left | Upgrade the plan or lower `MaxActiveJourneys` |
| `MonitorErrors` | Alerts may not be sent | Check logs and SNS topic status |
| `ApiServerErrors` | 5xx from the API | Check logs |

## Failure behaviour

| Failure | Behaviour |
|---|---|
| Provider down or key invalid | Cached data used and labelled stale; no new journey assessments without data (503) |
| Provider quota exhausted | Ingest stops for the period; budget governor prevents hitting zero early; on-demand falls back to cache |
| Open-Meteo down | Fog feature omitted, confidence reduced, note shown |
| SNS publish fails | Monitor job error; retried at the next 30-minute run because alert state is saved only after a successful send |
| Duplicate job overlap | DynamoDB lease and reserved concurrency 1 |

## Security notes

* No secrets in the repo, template parameters, or Lambda environment variables; SSM SecureString only.
* IAM is per function: the API can subscribe/unsubscribe but not publish; the monitor can publish but not subscribe.
* The web page ships a per-request CSP nonce and no inline handlers.
* Journey access is by a 192-bit random bearer token (hash stored); lookup failures are indistinguishable from
  unknown ids.
* Creating a journey causes AWS to e-mail the address once. That is abuse-limited by per-IP (5/hour) and
  per-address (3/day) limits plus API Gateway throttling. Put AWS WAF in front for an internet-scale launch.
