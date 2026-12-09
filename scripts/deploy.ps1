<# Build and deploy with AWS SAM. Requires: AWS CLI v2, SAM CLI, Node 20+. No secrets are read or written here.
   .\scripts\deploy.ps1 -Stage prod -Region ap-south-1 [-OpsEmail you@example.com] #>
param(
  [string]$Stage = "prod",
  [Parameter(Mandatory = $true)][string]$Region,
  [string]$OpsEmail = "",
  [string]$WatchTrains = "",
  [int]$QuotaResetDay = 1
)
$ErrorActionPreference = "Stop"
npm ci
npm run validate
npm run build
sam deploy --template-file template.yaml --stack-name "fog-mode-$Stage" --region $Region `
  --capabilities CAPABILITY_IAM --resolve-s3 --no-confirm-changeset --no-fail-on-empty-changeset `
  --parameter-overrides "Stage=$Stage" "OpsEmail=$OpsEmail" "WatchTrains=$WatchTrains" "QuotaResetDay=$QuotaResetDay"
aws cloudformation describe-stacks --region $Region --stack-name "fog-mode-$Stage" --query "Stacks[0].Outputs" --output table
