# Self-hosted provider: docker run -e WORKER_URL=... -e RUNNER_TOKEN=... -e BOT_SLUG=... -e ANTHROPIC_API_KEY=... pr-review-bot
FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/* \
 && npm install -g @anthropic-ai/claude-code
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY cli.ts ./
COPY core ./core
COPY runner ./runner
ENV WORK_DIR=/work
RUN mkdir -p /work && chown node /work
USER node
CMD ["node", "cli.ts", "runner"]
