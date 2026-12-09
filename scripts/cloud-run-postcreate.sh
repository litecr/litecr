#!/usr/bin/env bash
set -euo pipefail

# Allow long-running reviews (up to 60 min; Cloud Run defaults to 300s).
gcloud run services update "$K_SERVICE" \
  --platform=managed \
  --project="$GOOGLE_CLOUD_PROJECT" \
  --region="$GOOGLE_CLOUD_REGION" \
  --timeout=3600 \
  --quiet

SERVICE_URL="${SERVICE_URL:-}"
if [[ -z "$SERVICE_URL" ]]; then
  SERVICE_URL="$(gcloud run services describe "$K_SERVICE" \
    --platform=managed \
    --project="$GOOGLE_CLOUD_PROJECT" \
    --region="$GOOGLE_CLOUD_REGION" \
    --format="value(status.url)")"
fi
SERVICE_URL="${SERVICE_URL%/}"

ORIGIN_URL="$(git config --get remote.origin.url 2>/dev/null || true)"
PAIR_REGEX='^(https://[^/]+)/deploy/cloudrun/(p-[0-9a-f]{32})\.git/?$'

print_manual_fallback() {
  echo ""
  echo "========================================================================"
  echo "  LiteCR Cloud Run Runner is deployed!"
  echo "  Copy & paste this line into LiteCR /admin -> Cloud Run:"
  echo ""
  echo "  ${SERVICE_URL}#${RUNNER_TOKEN}"
  echo "========================================================================"
  echo ""
}

if [[ "$ORIGIN_URL" =~ $PAIR_REGEX ]]; then
  WORKER_ORIGIN="${BASH_REMATCH[1]}"
  PAIR_ID="${BASH_REMATCH[2]}"
  CALLBACK_URL="${WORKER_ORIGIN}/deploy/cloudrun/${PAIR_ID}/complete"

  echo "Connecting Cloud Run runner to ${WORKER_ORIGIN}..."
  if command -v python3 >/dev/null 2>&1; then
    PAYLOAD="$(SERVICE_URL="$SERVICE_URL" RUNNER_TOKEN="$RUNNER_TOKEN" python3 -c 'import json, os; print(json.dumps({"serviceUrl": os.environ["SERVICE_URL"], "runnerToken": os.environ["RUNNER_TOKEN"]}))')"
  else
    ESC_URL="${SERVICE_URL//\\/\\\\}"
    ESC_URL="${ESC_URL//\"/\\\"}"
    ESC_TOK="${RUNNER_TOKEN//\\/\\\\}"
    ESC_TOK="${ESC_TOK//\"/\\\"}"
    PAYLOAD="{\"serviceUrl\":\"${ESC_URL}\",\"runnerToken\":\"${ESC_TOK}\"}"
  fi

  HTTP_CODE="$(printf '%s' "$PAYLOAD" | curl -sS -o /tmp/litecr-pair-resp.txt -w '%{http_code}' \
    --max-time 30 \
    -X POST \
    -H 'Content-Type: application/json' \
    --data-binary @- \
    "$CALLBACK_URL" || true)"

  if [[ "$HTTP_CODE" == "200" ]]; then
    rm -f /tmp/litecr-pair-resp.txt
    echo ""
    echo "========================================================================"
    echo "  LiteCR Cloud Run Runner is deployed & connected!"
    echo "  Service URL: ${SERVICE_URL}"
    echo "  Return to your LiteCR /admin tab — it is ready to save."
    echo "========================================================================"
    echo ""
    exit 0
  fi

  echo "Auto-pairing returned HTTP ${HTTP_CODE:-error}: $(cat /tmp/litecr-pair-resp.txt 2>/dev/null || true)"
  rm -f /tmp/litecr-pair-resp.txt
  print_manual_fallback
  exit 0
fi

print_manual_fallback
