#!/usr/bin/env bash
# Build and deploy with AWS SAM.  Usage: scripts/deploy.sh <region> [stage] [ops-email]
set -euo pipefail
REGION="${1:?region required, e.g. ap-south-1}"; STAGE="${2:-prod}"; OPS="${3:-}"
npm ci && npm run validate && npm run build
sam deploy --template-file template.yaml --stack-name "fog-mode-${STAGE}" --region "$REGION" \
  --capabilities CAPABILITY_IAM --resolve-s3 --no-confirm-changeset --no-fail-on-empty-changeset \
  --parameter-overrides "Stage=${STAGE}" "OpsEmail=${OPS}"
aws cloudformation describe-stacks --region "$REGION" --stack-name "fog-mode-${STAGE}" --query "Stacks[0].Outputs" --output table
