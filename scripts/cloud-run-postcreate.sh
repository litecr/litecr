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

echo ""
echo "========================================================================"
echo "  LiteCR Cloud Run Runner is deployed!"
echo "  Copy & paste this line into LiteCR /admin -> Cloud Run:"
echo ""
echo "  ${SERVICE_URL}#${RUNNER_TOKEN}"
echo "========================================================================"
echo ""
