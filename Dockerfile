# Dual-mode runner image (auto-selects HTTP server when PORT is set, e.g. Google Cloud Run; otherwise WebSocket self-hosted runner).
#   Cloud Run / HTTP:   PORT=8080 RUNNER_TOKEN=... (WORKER_URL optional — Worker passes workerUrl + scoped callbackToken per task)
#   Self-hosted WS:     docker run -e WORKER_URL=... -e RUNNER_TOKEN=... ghcr.io/litecr/litecr:latest
# Model, review settings, and API keys are pushed automatically from the Worker's /admin panel (local env vars override them).
FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates ripgrep && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY cli.ts ./
COPY core ./core
COPY runner ./runner
ENV WORK_DIR=/work
ENV RUNNER_CAPACITY=2
RUN mkdir -p /work && chown node /work
USER node
EXPOSE 8080
CMD ["node", "cli.ts", "auto"]
