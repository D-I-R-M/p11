#!/usr/bin/env bash
# Stores the data-provider API key in SSM Parameter Store (SecureString) without it touching
# the command line, shell history, or the repo.  Usage: scripts/set-secret.sh [stage] [region] [name]
set -euo pipefail
STAGE="${1:-prod}"
REGION="${2:-${AWS_REGION:-$(aws configure get region)}}"
NAME="${3:-railradar-api-key}"
case "$NAME" in railradar-api-key|open-meteo-api-key) ;; *) echo "name must be railradar-api-key or open-meteo-api-key" >&2; exit 2;; esac
read -rsp "Paste the ${NAME} value (input hidden): " VALUE; echo
[ -n "$VALUE" ] || { echo "Empty value; nothing stored." >&2; exit 1; }
printf '%s' "$VALUE" | aws ssm put-parameter --region "$REGION" --name "/fogmode/${STAGE}/${NAME}" \
  --type SecureString --overwrite --value file:///dev/stdin --description "Fog Mode ${NAME}" >/dev/null
unset VALUE
echo "Stored /fogmode/${STAGE}/${NAME} in ${REGION} (SecureString)."
