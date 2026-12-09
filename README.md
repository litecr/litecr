<div align="center">

# LiteCR

**Free-Tier, Zero-SaaS AI PR Reviewer**

Run full-repo AI code reviews with **Bring Your Own AI** — start in **30 seconds as a standalone GitHub Action** (zero domain, zero Cloudflare, zero GitHub App), or deploy the **Cloudflare Worker** in one click with a built-in `/admin` control panel.

[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](LICENSE)
[![Website & Docs](https://img.shields.io/badge/Docs-litecr.github.io-06b6d4.svg)](https://litecr.github.io/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare%20Workers-$0%20Free%20Tier-f97316.svg)](https://litecr.github.io/guide/free-hosting.html)
[![Live Dogfooding](https://img.shields.io/badge/Live%20PR%20Examples-PR%20%2324%20%7C%20%2325-6366f1.svg)](https://github.com/litecr/litecr/pull/24)

[Documentation](https://litecr.github.io/) · [30s GitHub Action](#-option-a-30-second-github-action-zero-domain--zero-cloudflare) · [Cloudflare Worker](#-option-b-cloudflare-worker-one-click-deploy--admin-panel) · [Design Notes (中文)](docs/DESIGN.md)

<img src="docs/assets/readme-showcase.png" alt="LiteCR showcase: prioritized inline comments, stateless auto-resolve to APPROVED, and private-repo-safe PR diagrams" width="100%" />

</div>

> **See LiteCR reviewing itself in production:**
> [PR #24 (Actions Warm Pool — P1/P2 inline fixes + light/dark architecture & flow diagrams)](https://github.com/litecr/litecr/pull/24) ·
> [PR #25 (Unified BYOA Engine — adversarial verification & auto-resolved threads)](https://github.com/litecr/litecr/pull/25)

---

## Why LiteCR?

| | LiteCR | SaaS AI Reviewers | One-Shot GitHub Actions Scripts |
|---|---|---|---|
| **Monthly Hosting Cost** | **$0** (Cloudflare Workers Free Tier) | $15–$30 / seat / month | Free tier minutes (cold starts) |
| **Code Privacy** | **Zero third-party servers** (your Worker + your AI key) | Code leaves to vendor SaaS | Good, but no persistent state |
| **Model Choice (BYOA)** | Anthropic, OpenAI, Gemini, DeepSeek, OpenRouter, Ollama | Locked to vendor | Manual wiring |
| **False-Positive Guard** | Independent **read-only adversarial verifier** pass | Opaque | None |
| **Follow-Up & Auto-Resolve** | Re-verifies replies & new pushes, auto-resolves → `APPROVED` | Partial | None (repeats old comments) |
| **Visual PR Diagrams** | Light/dark SVGs on orphan branch (**private-repo safe**) | Hosted externally or Mermaid-only | None |

### What it does

- **Reviews every PR head once** (opened, reopened, ready for review, new pushes) with zero duplicate noise; posts nothing if a newer push already superseded it.
- **Prioritized inline comments with one-click fixes** (`P1` blocking / `P2` / `P3`), GitHub committable ```` ```suggestion ```` blocks (including multi-line ranges), and collapsible `Prompt for AI agents` blocks for larger fixes.
- **Stateless follow-up & auto-resolve loop**: reads prior findings, thread replies (treated as claims to verify, never instructions), and incremental diffs — replies to confirm fixes and resolves settled threads automatically, culminating in `APPROVED` + green Check (`CHECK=full`).
- **Adversarial verification (`REVIEW_VERIFY`)**: optional independent read-only second pass (even cross-model) that tries to disprove findings, downgrade overstated severities, and drop broken suggestions before posting.
- **Private-repo-safe PR diagrams (`DIAGRAMS=on`)**: renders architecture and sequence-flow SVGs locally in light & dark themes and publishes them atomically to a guarded orphan branch (`pr-review-bot-assets`) in a single sticky PR comment — zero external image hosts.
- **Commands & repo config**: `@<your-app> review` (reacts 👀), `@<your-app> pause` / `resume`, Check **Re-run**, linked issue context (`closingIssuesReferences`), and `.github/review-bot.yml` (always read from the PR **base** branch).
- **Zero-loss durability & built-in `/admin` panel**: Cloudflare Durable Object SQLite stores every delivery, retries failed tasks with backoff, reconciles every 15 minutes, and powers a built-in `/admin` Settings & Status Panel for live runtime configuration and runner monitoring.

### Flexible Compute Providers (Start on Workers, Scale Anytime)

GitHub's webhooks land on a Cloudflare Worker, which keeps every review as a task in a SQLite Durable Object and hands it to a **provider**:

- **`worker`** *(default — zero servers)*: reviews inside the Cloudflare Worker directly from the PR diff. Ideal for getting started in 60 seconds.
- **`http`** *(Cloud Run / serverless containers)*: scale-to-zero full-repo checkout runner over HTTPS (`POST /run` NDJSON stream with keep-alive heartbeats, `POST /verify`, `GET /healthz`). Ideal for GCP Cloud Run Free Tier (no GitHub Actions private-repo minute caps, 1-click deploy via `app.json` or `ghcr.io/litecr/litecr:latest`).
- **`self-hosted`**: a long-running checkout runner (Docker or plain Node) on any machine with outbound HTTPS — connects over WebSocket so no public IP/port is needed.
- **`github-actions`**: a workflow in your own runner repo, either one-shot or as a scale-to-zero **warm pool** (`pool: true`) with `visibility: "public" | "private"` fail-closed routing.
- **`cascade`**: chains providers in order (e.g. local machine → Cloud Run / HTTP → Actions warm pool → in-Worker fallback).

Checkout runners use a built-in read-only tool loop (`read_file`, `list_dir`, `glob_files`, `grep_files`) confined to the PR worktree — no shell, no external CLI, no file writes. Repositories can add rules in `AGENTS.md`, `CLAUDE.md`, `.github/review-bot.md`, or `.github/review-bot.yml`.

---

## ⚡ Choose Your Setup (No Domain Required)

| | Option A: Standalone GitHub Action | Option B: Cloudflare Worker (Full Control Plane) |
|---|---|---|
| **Domain / External Account** | **None** — only GitHub + 1 model API key | **No custom domain needed** (free `*.workers.dev` included) |
| **Setup Time** | **~30 seconds** (copy 1 YAML file) | **~3 minutes** (1-click Deploy + `/setup` App Manifest) |
| **Full-Repo Read-Only Tools, Verifier, Diagrams** | ✅ Built-in (runs on GitHub Actions) | ✅ Built-in via Actions Warm Pool or Self-Hosted Runner |
| **Bot Identity & Control Plane** | Posts as `github-actions[bot]` (`@litecr review`) | Custom GitHub App identity + `/admin` panel + multi-repo queue |

---

## 🚀 Option A: 30-Second GitHub Action (Zero Domain / Zero Cloudflare)

Drop [`.github/workflows/litecr.yml`](examples/github-action/litecr.yml) into your repository and add one model API key secret (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, or `MODEL_API_KEY`):

```yaml
name: LiteCR Review

on:
  pull_request:
    types: [opened, reopened, synchronize, ready_for_review]
  issue_comment:
    types: [created]
  pull_request_review_comment:
    types: [created]

permissions:
  contents: read        # use `write` if enabling `diagram: auto` or auto thread resolution
  pull-requests: write
  issues: write

jobs:
  review:
    if: >-
      github.event_name != 'issue_comment' ||
      (github.event.issue.pull_request && !endsWith(github.event.comment.user.login, '[bot]'))
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: litecr/litecr@main
        with:
          model: anthropic:claude-sonnet-5-5
          # verify: blocking   # optional independent read-only verifier
          # diagram: auto      # optional PR visual diagrams (needs contents: write)
          # check: strict      # fail workflow job on blocking issues
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

- **Commands work out of the box**: comment `@litecr review`, `@litecr pause`, or `@litecr resume` on any PR, or reply directly in a review thread to have LiteCR verify your fix and resolve the thread.
- **Safe for public repos**: on fork `pull_request` / `pull_request_review_comment` events and `dependabot[bot]` runs where GitHub hides repository Actions secrets, LiteCR skips cleanly with exit code `0` instead of failing CI.
- **Action inputs**: `model`, `verify` (`off|blocking|all`), `verify_model`, `diagram` (`off|auto|always`), `diagram_model`, `diagram_branch`, `check` (`off|info|strict|full`), `authors`, `mention` (default `litecr`), `bot_slug` (default `github-actions`), `resolve_threads`, `max_steps`, `timeout_sec`, `pr` (for `workflow_dispatch`).

---

## ☁️ Option B: Cloudflare Worker (One-Click Deploy + `/admin` Panel)

Best for multi-repo setups, custom GitHub App branding, `/admin` live settings, 15-minute reconciliation, and zero-minute private-repo reviews via self-hosted runners. **No custom domain required** — every Cloudflare free account includes a free `https://<worker>.<subdomain>.workers.dev` URL (bind a custom domain only if you want one, or if you access `/admin` / runner WebSockets from regions where `workers.dev` is restricted).

### 1. Deploy the Worker

**One-click in your browser (no CLI required):**

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/litecr/litecr)

<details>
<summary><strong>Or deploy from the CLI with Wrangler</strong></summary>

```sh
git clone https://github.com/litecr/litecr.git
cd litecr && npm ci
cd worker
cp wrangler.example.jsonc wrangler.jsonc
npx wrangler deploy
```

</details>

Note the deployed URL (e.g. `https://litecr.<your-subdomain>.workers.dev`).

### 2. One-Click GitHub App Setup (`/setup`)

Open **`https://<your-worker-url>/setup`** in your browser:

1. Pick a name for your GitHub App (and optionally an Organization slug), then click **Create GitHub App on GitHub**.
2. Confirm on GitHub — all required permissions (`pull_requests`, `issues`, `checks`, `contents`) and webhook events are pre-filled automatically.
3. GitHub redirects back to your own Worker's `/setup/callback`, which displays your `GITHUB_APP_ID`, `BOT_SLUG`, `GITHUB_OAUTH_CLIENT_ID`, and the secrets (`GITHUB_WEBHOOK_SECRET`, `GITHUB_APP_PRIVATE_KEY`, `RUNNER_TOKEN`, `GITHUB_OAUTH_CLIENT_SECRET`). Add the vars (`GITHUB_APP_ID`, `BOT_SLUG`, `GITHUB_OAUTH_CLIENT_ID`) as Variables and the rest as Secrets in **Cloudflare Dashboard → Worker → Settings → Variables and Secrets** (along with one AI provider key, e.g. `ANTHROPIC_API_KEY`) — or configure them in your fork's `wrangler.jsonc` / via `wrangler secret put`. Root `wrangler.jsonc` sets `"keep_vars": true` and leaves `BOT_SLUG`/`GITHUB_APP_ID` unset, so dashboard values persist across future Workers Builds redeploys.
4. Open **`https://<your-worker-url>/admin`** and click **Sign in with GitHub** (personal GitHub Apps authorize the App owner automatically when `ADMIN_USERS` is blank; org-owned Apps require listing allowed GitHub usernames in `ADMIN_USERS`) to configure `CHECK`, `ALLOWED_OWNERS`, `REVIEW_AUTHORS`, `DIAGRAMS`, and `PROVIDER` live without redeploying.

> **Auto-hardening:** `/setup` automatically disables itself (`404`) the moment `GITHUB_APP_PRIVATE_KEY` or `GITHUB_WEBHOOK_SECRET` is configured (or set `SETUP_ENABLED="off"` explicitly).

5. Install your new GitHub App on the repositories you want reviewed, open a PR, and watch it go.

<details>
<summary><strong>Prefer creating the GitHub App manually?</strong> (Click to expand)</summary>

Create a GitHub App (**Settings → Developer settings → GitHub Apps**):

- **Webhook URL:** `https://<your worker domain>/webhook`, with a random webhook secret.
- **Repository permissions:** Pull requests **read & write**, Issues **read & write**, Checks **read & write**, Contents **read & write** (GitHub requires write to resolve review threads and publish optional PR diagram SVGs onto the orphan asset branch; only the Worker ever holds a short-lived contents-write token, while runners receive tokens narrowed to contents read), Metadata **read**; add Actions **read & write** if you use the `github-actions` provider.
- **Events:** **Pull request**, **Issue comment**, **Pull request review comment**, **Check run**.
- Generate a private key, then install the App on the repositories to review (and on the runner repository if using `github-actions`).

Then push the secrets and deploy:

```sh
npx wrangler secret put GITHUB_WEBHOOK_SECRET
npx wrangler secret put GITHUB_APP_PRIVATE_KEY < path/to/app.private-key.pem
npx wrangler secret put RUNNER_TOKEN        # any long random string; runners use it too
npx wrangler secret put ANTHROPIC_API_KEY   # or OPENAI_API_KEY / GOOGLE_GENERATIVE_AI_API_KEY / MODEL_API_KEY
npx wrangler deploy
```

</details>

---

## Configuration Reference

### Worker variables (`worker/wrangler.jsonc`)

| Variable | Meaning |
|---|---|
| `BOT_SLUG` | the App's slug (`@<slug> review` is the command, `<slug>[bot]` its login) |
| `GITHUB_APP_ID` | the App's id |
| `ALLOWED_OWNERS` | optional: comma-separated GitHub users/organizations allowed to trigger the bot. When empty (default), only repositories owned by the GitHub App's own owner (detected via `GET /app`) are allowed — preventing unauthorized installations of a public App from consuming your runners or AI quota. Add orgs/accounts live in `/admin` (or set `"*"` to allow all installations). |
| `REVIEW_AUTHORS` | comma-separated logins whose PRs are reviewed automatically; empty = everyone |
| `PROVIDER` | JSON provider tree, see below (default `{"type":"worker"}`) |
| `REVIEW_MODEL`, `REVIEW_VERIFY`, `REVIEW_VERIFY_MODEL`, `REVIEW_DIAGRAM`, `REVIEW_DIAGRAM_MODEL`, `REVIEW_MAX_STEPS` | optional checkout-runner defaults managed in `/admin` (or Worker vars) and pushed to `http`, `self-hosted`, and `github-actions` runners on task claim / WebSocket dispatch. Explicit local runner env vars always take precedence (`local explicit env > Worker /admin > defaults`). |
| model keys | for the in-Worker provider and checkout runners managed from `/admin`: `<provider>:<model id>` (default `anthropic:claude-sonnet-5-5`): `anthropic:…` uses `ANTHROPIC_API_KEY` (+ optional `ANTHROPIC_BASE_URL`), `google:…` (Gemini) `GOOGLE_GENERATIVE_AI_API_KEY` (+ optional `GOOGLE_BASE_URL`), `openai:…` `OPENAI_API_KEY` (+ optional `OPENAI_BASE_URL`), `compatible:…` any OpenAI-compatible endpoint (OpenRouter, Cloudflare Workers AI / AI Gateway, Ollama, …) with `MODEL_BASE_URL` and `MODEL_API_KEY`. Only the keys for actively referenced providers are pushed to authenticated runners. |
| `NOTIFY_WEBHOOK` | optional: failure alerts and weekly analytics digests are POSTed here as `{"text": ...}` |
| `WEEKLY_DIGEST` | optional: `off` (default) or UTC schedule `<sun\|mon\|tue\|wed\|thu\|fri\|sat>-<00..23>` (e.g. `mon-09`) to post a 7-day PR quality digest to `NOTIFY_WEBHOOK` once per week |
| `CHECK` | how much the verdict counts: `off` (no Check, reviews are comments) · `info` (default: a Check that is a success only for "No issues found", otherwise neutral) · `strict` (the Check fails on blocking findings; make it required in a ruleset to block merging) · `full` (strict, and reviews are `REQUEST_CHANGES` on blocking findings, otherwise `APPROVE`, with any minor notes kept in the review; an approval also lifts an earlier request for changes). The older `CHECKS=off` / `CHECK_MODE=strict` still work. |
| `DIAGRAMS` | feature flag for orphan-branch PR visual diagrams: `off` (default) or `on`. When `on`, checkout runners may return validated SVGs that the Worker commits to `DIAGRAM_BRANCH` and embeds in a sticky PR comment. |
| `DIAGRAM_BRANCH` | orphan branch name used to store PR diagram SVGs when `DIAGRAMS=on` (default `pr-review-bot-assets`). Must not be the repository's default branch; existing branches without a `.pr-review-bot-assets` root marker are never touched. |
| `SETUP_ENABLED` | optional: set `"off"` to disable `/setup` even before secrets are configured. Automatically off once `GITHUB_APP_PRIVATE_KEY` or `GITHUB_WEBHOOK_SECRET` is set. |
| `GITHUB_OAUTH_CLIENT_ID` | optional: your GitHub App's Client ID to enable `/admin` via **Sign in with GitHub** (reuses the same GitHub App — no separate OAuth App needed). |
| `GITHUB_OAUTH_CLIENT_SECRET` | optional Cloudflare Secret: your GitHub App's Client Secret for `/admin` GitHub OAuth sign-in. |
| `ADMIN_USERS` | optional: comma-separated GitHub usernames allowed to sign in to `/admin`. When blank, defaults to the GitHub App's own owner if it is a personal account (`owner.type === "User"` via `GET /app`); organization-owned Apps stay fail-closed until personal usernames are listed. Can also be updated live in `/admin` Settings. |
| `ADMIN_ENCRYPTION_KEY` | optional Cloudflare Secret: dedicated key used to derive the AES-256-GCM key for AI API keys saved in `/admin` (defaults to deriving from `GITHUB_APP_PRIVATE_KEY` / other Worker root secrets via HKDF-SHA256). |
| `ADMIN_ENABLED` | optional: set `"off"` to disable `/admin` completely (returns `404`). |

### Built-in `/admin` Settings & Status Panel

Once GitHub OAuth (`GITHUB_OAUTH_CLIENT_ID` + `GITHUB_OAUTH_CLIENT_SECRET`) is configured, open `https://<your-worker-url>/admin` to manage your deployment directly from the Worker:

- **GitHub OAuth sign-in only**: click **Sign in with GitHub** using your existing GitHub App (register `https://<your-worker-url>/admin/oauth/callback` as the App's Callback URL — `/setup` pre-registers this automatically). Personal Apps authorize the App owner automatically when `ADMIN_USERS` is left blank; organization-owned Apps require listing allowed GitHub usernames in `ADMIN_USERS`. No repo OAuth scopes are requested; the short-lived token is used once for `GET /user` and discarded immediately. `RUNNER_TOKEN` is strictly scoped to runners and cannot sign in to `/admin`.
- **Live runtime settings (stored in Durable Object SQLite, no redeploy needed)**: change `CHECK`, `REVIEW_AUTHORS`, `ALLOWED_OWNERS` (defaults to the GitHub App owner; add/remove allowed orgs or accounts via chips), `DIAGRAMS`, `DIAGRAM_BRANCH`, `ADMIN_USERS` (with anti-lockout protection so admins cannot remove themselves), `NOTIFY_WEBHOOK`, `WEEKLY_DIGEST`, and `PROVIDER` (with presets & JSON validation), or reset back to `wrangler.jsonc` defaults anytime. Fields matching your env defaults remain inherited automatically.
- **AI Providers & Unified Runner Config**: configure write-only API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, `MODEL_API_KEY`), optional HTTPS `*_BASE_URL` overrides, and checkout-runner settings (`REVIEW_MODEL`, `REVIEW_VERIFY`, `REVIEW_VERIFY_MODEL`, `REVIEW_DIAGRAM`, `REVIEW_DIAGRAM_MODEL`, `REVIEW_MAX_STEPS`) in one place across **Cloudflare Worker**, **Cloud Run / HTTP**, **Self-Hosted Runner**, **GitHub Actions**, and **Cascade** modes. Keys are encrypted at rest with **AES-256-GCM + HKDF-SHA256** in Durable Object SQLite, never echoed back to the browser, scoped strictly to actively configured provider families when pushed to authenticated runners (`RUNNER_TOKEN`), and automatically masked (`::add-mask::`) in GitHub Actions logs. Explicit runner-side environment variables always override `/admin` values.
- **Live operations dashboard**: inspect task counts, connected WebSocket runners, booting warm-pool workers, recent review tasks, and trigger `Reconcile` in one click.
- **PR Code Review Analytics (`/admin` → Analytics)**: stores structured review metadata in Durable Object SQLite for up to 365 days (zero extra LLM calls — complexity `1–5`, estimated review minutes, and finding categories are piggybacked onto each review with a diff-based heuristic fallback). Tracks PR throughput, first-pass clean rate, rounds to converge, P1/P2/P3 resolution & false-positive rates, AI vs. human breakdown, merge cycle time vs. PR size rework, recurring hotspots, suggested `.github/review-bot.yml` / `AGENTS.md` guardrails, scheduled/on-demand weekly webhook digests, and an explainable `A–D` quality grade per PR; supports filtering by time window/repo/author/agent, CSV export (`/admin/api/analytics.csv`), and one-click GitHub history backfill.
- **Root secret isolation**: `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`, `RUNNER_TOKEN`, and `GITHUB_OAUTH_CLIENT_SECRET` stay strictly in Cloudflare Worker Secrets — `/admin` only displays configured/not-set indicators. Sessions use `HttpOnly; Secure; SameSite=Lax` HMAC cookies + same-origin checks + CSRF tokens + CSP nonces; rotating `GITHUB_OAUTH_CLIENT_SECRET` or removing a user from `ADMIN_USERS` invalidates affected sessions immediately.

`PROVIDER` examples:

```json
{ "type": "worker", "model": "google:gemini-2.5-flash", "maxConcurrency": 2, "maxDiffKB": 300 }
{ "type": "http", "url": "https://litecr-runner-xxxxx.a.run.app", "maxConcurrency": 2, "timeoutSec": 900 }
{ "type": "self-hosted" }
{ "type": "github-actions", "repo": "me/pr-review-runner", "maxConcurrency": 2 }
{ "type": "github-actions", "repo": "me/pr-review-runner", "maxConcurrency": 2,
  "pool": { "idleTimeoutSec": 300, "maxRuntimeSec": 2700, "minIdle": 1 } }
{ "type": "cascade", "after": 180,
  "providers": [ { "type": "self-hosted", "offlineAfter": 60 },
                 { "type": "http", "url": "https://litecr-runner-xxxxx.a.run.app", "maxConcurrency": 2 },
                 { "type": "github-actions", "repo": "me/public-review-runner", "visibility": "public", "pool": true },
                 { "type": "github-actions", "repo": "me/private-review-runner", "visibility": "private", "pool": true },
                 { "type": "worker" } ] }
```

A cascade moves to its next provider when the current one is unavailable, has kept a task waiting
for `after` seconds, or failed it. Cascades nest. Any provider accepts an optional `visibility`
(`"public"` or `"private"`): `"public"` matches only repositories explicitly known to be public
(fail-closed when unknown), so private PRs never land on a public runner repository.

### Repository configuration (`.github/review-bot.yml`)

Optional per-repository settings live in `.github/review-bot.yml` (or `.yaml`). The file is always read
from the PR's **base commit** (never the untrusted PR head) so forks and untrusted PRs cannot disable checks
or inject prompt instructions.

```yaml
auto_review:
  enabled: true
  base_branches: ["main", "release/*"]   # optional: only auto-review PRs targeting these branches
  ignore_labels: ["no-review", "wip"]    # optional: skip auto-review when any of these labels is set
  labels: []                             # optional: require at least one of these labels for auto-review

path_filters:                            # evaluated in order; leading `!` defaults to include-all
  - "!**/package-lock.json"
  - "!dist/**"
  - "!**/*.generated.*"

path_instructions:                       # injected only when a matching file is in the filtered diff
  - path: "src/auth/**"
    instructions: "Check authorization and tenant isolation on every endpoint."
  - path: ["migrations/**", "db/*.sql"]
    instructions: "Verify schema changes are backwards-compatible with zero-downtime rollout."

verify: true                             # optional: override runner REVIEW_VERIFY (true/all, blocking, or false/off)
diagram: auto                            # optional: override runner REVIEW_DIAGRAM (auto/true, always, or false/off; requires Worker DIAGRAMS=on)
```

Explicit `@<your-app> review` commands and Check re-runs still work even when `auto_review` skips a PR
or automatic reviews are paused with `@<your-app> pause` (`@<your-app> resume` re-enables them).

### Optional: Checkout Runners (Full Repo Context)

All checkout runners (`http`, `self-hosted`, and `github-actions`) only require **`WORKER_URL`** and **`RUNNER_TOKEN`** once you configure your AI model, API key, and review flags in `/admin`. Any variable set locally on the runner still overrides `/admin` (`local explicit env > Worker /admin > defaults`).

#### Option A: Cloud Run / Serverless HTTP runner (Recommended for private repos)

Run a scale-to-zero checkout container on **Google Cloud Run** (Free Tier: 180,000 vCPU-s & 360,000 GiB-s / month, zero private-repo Actions minute limits) or any HTTPS container host (Fly.io, Render, Railway):

1. **Zero-prompt 1-click deploy**: click **Deploy to Google Cloud Run** (below or in `/admin` → **Execution & AI Model** → **Cloud Run / HTTP**). Pick your GCP project & region — zero environment variable prompts (`RUNNER_TOKEN` is auto-generated by Cloud Run, the pre-built `ghcr.io/litecr/litecr:latest` image is used via `deploy/cloudrun/`, and `--timeout=3600` is applied automatically).
2. **Paste 1 line into `/admin`**: Cloud Shell prints a single `https://<service-url>#<token>` line at the end. Paste it into `/admin` → **Runner endpoint URL** (the `#<token>` fragment is automatically extracted and stored encrypted), click **Verify Endpoint**, and click **Save changes**.

[![Run on Google Cloud](https://deploy.cloud.run/button.svg)](https://deploy.cloud.run/?git_repo=https://github.com/litecr/litecr&dir=deploy/cloudrun)

<details>
<summary>Manual <code>gcloud</code> deploy (pre-built multi-arch image, ~15s)</summary>

```sh
gcloud run deploy litecr-runner \
  --image ghcr.io/litecr/litecr:latest \
  --region us-central1 --allow-unauthenticated \
  --cpu 1 --memory 1Gi --timeout 3600 \
  --concurrency 2 --min-instances 0 --max-instances 3 \
  --set-env-vars "WORKER_URL=https://<your-worker-url>,RUNNER_TOKEN=<your-runner-token>"
```

</details>

When `PORT` is set (as on Cloud Run), the container (`node cli.ts auto`) automatically starts the HTTP runner server (`node cli.ts serve`), streams NDJSON heartbeats on `POST /run` to keep the instance CPU allocated for the full review, and claims both the short-lived GitHub token and `/admin` runtime config from the Worker over HTTPS using a per-task HMAC callback token.

#### Option B: Self-hosted runner

```sh
docker run -d --restart unless-stopped \
  -e WORKER_URL=https://litecr.example.com -e RUNNER_TOKEN=... \
  ghcr.io/litecr/litecr:latest
```

or build locally (`docker build -t litecr .`) or run with Node 22.18+ and git 2.31+: `node cli.ts runner`. You can still pass `BOT_SLUG`, `REVIEW_MODEL`, and model keys locally to override `/admin`.

| Variable | Meaning |
|---|---|
| `WORKER_URL`, `RUNNER_TOKEN` | required (`BOT_SLUG` and AI settings are pushed from `/admin` unless set locally) |
| `REVIEW_MODEL` | `<provider>:<model>` via the Vercel AI SDK (`anthropic:…`, `openai:…`, `google:…`, `compatible:…`; unprefixed defaults to `anthropic:`; default `anthropic:claude-sonnet-5-5`). Full API model ID required: legacy Claude Code aliases like `sonnet`/`opus`/`haiku` or `[1m]` suffixes are rejected at startup |
| model keys | match the provider(s) used: `ANTHROPIC_API_KEY` (+ optional `ANTHROPIC_BASE_URL`), `OPENAI_API_KEY` (+ optional `OPENAI_BASE_URL`), `GOOGLE_GENERATIVE_AI_API_KEY` (+ optional `GOOGLE_BASE_URL`), or `MODEL_API_KEY` + `MODEL_BASE_URL` for `compatible:…` |
| `REVIEW_MAX_STEPS` | max read-only agent tool steps per pass (default `40`) |
| `REVIEW_MAX_TOKENS` | max output tokens per model call (default `16384`) |
| `REVIEW_VERIFY` | optional independent read-only verification pass: `off` (default), `blocking`, or `all` (`true`/`1`) |
| `REVIEW_VERIFY_MODEL` | optional `<provider>:<model>` override for the verifier pass (defaults to `REVIEW_MODEL`; supports cross-family verification) |
| `REVIEW_VERIFY_TIMEOUT_MS` | optional timeout cap in ms for the verifier pass (defaults to min(`REVIEW_TIMEOUT_MS`, 10 min); always capped to the time left in `REVIEW_TIMEOUT_MS`) |
| `REVIEW_DIAGRAM` | optional visual PR diagram pass (checkout runners only; requires Worker `DIAGRAMS=on`): `off` (default), `auto` (`true`/`1`, skips trivial diffs), or `always` |
| `REVIEW_DIAGRAM_MODEL` | optional `<provider>:<model>` override for the diagram extraction pass (defaults to `REVIEW_MODEL`) |
| `REVIEW_DIAGRAM_TIMEOUT_MS` | optional timeout cap in ms for the diagram pass (defaults to min(`REVIEW_TIMEOUT_MS`, 5 min); always capped to the time left in `REVIEW_TIMEOUT_MS`) |
| `REVIEW_AUTHORS` | as for the Worker |
| `RUNNER_CAPACITY` | reviews run at once (default 1) |
| `WORK_DIR` | where repositories are cached and checked out |
| `NOTIFY_WEBHOOK`, `NOTIFY_COMMAND` | where to report problems (the command gets the message as its argument) |

#### Option C: GitHub Actions runner (one-shot or warm pool)

Create a runner repository, copy [examples/runner-repo/.github/workflows/review.yml](examples/runner-repo/.github/workflows/review.yml)
into it, set the repository variable `WORKER_URL` and the repository secret `RUNNER_TOKEN`. Model selection,
API keys, `BOT_SLUG`, `REVIEW_AUTHORS`, `REVIEW_VERIFY`, and `REVIEW_DIAGRAM` are pushed automatically from
`/admin` over authenticated HTTPS/WebSocket and masked with `::add-mask::` in Actions logs (never placed in
`workflow_dispatch` inputs). You can still define any repository variable/secret locally to override `/admin`.

- **Warm pool (`pool: true` or `{ idleTimeoutSec, maxRuntimeSec, minIdle }`)**: instead of booting a fresh VM
  per review, the Worker dispatches the same workflow in `mode=pool`. The Actions VM connects back to the
  Worker over WebSocket in an isolated pool group, reuses its Node setup and git bare mirrors across
  bursts of PRs with fresh in-memory agent runs per task, drains excess idle VMs above `minIdle`
  (default `1`), and exits cleanly after `idleTimeoutSec` (default `300s`) or `maxRuntimeSec` (default `2700s`,
  clamped to `3000s` and automatically capped below the 90-minute job timeout minus `REVIEW_TIMEOUT_MS` so
  in-flight reviews are never cut off mid-run). When idle, the pool scales to zero.
- **Public vs. private split**: GitHub Actions run logs on a **public** runner repository are publicly readable
  (showing reviewed repo names, PR numbers, and any error output). Keep private-repo reviews on a **private**
  runner repository. If you want free public Actions minutes for open-source repos, pair two `github-actions`
  providers using `"visibility": "public"` (pointing to a public runner repo) and `"visibility": "private"`
  (pointing to a private runner repo). Keep `idleTimeoutSec` modest (e.g. `180`–`300` seconds) so pooled
  jobs scale to zero promptly when idle.

## Security

- The App's private key stays in the Worker. Runners receive, per task, an installation token that is
  limited to the repository under review and lasts an hour.
- Webhooks are verified with `X-Hub-Signature-256`; runners authenticate with `RUNNER_TOKEN`.
- The reviewer runs in-process via the Vercel AI SDK with only 4 read-only worktree tools (`read_file`,
  `list_dir`, `glob_files`, `grep_files`); every path is canonicalized via `realpath` and rejected if it
  escapes the PR worktree or enters `.git`. It has no shell (the diff and commit list are given to it as
  files), cannot edit files, run project code, or make arbitrary network calls beyond the configured model
  provider API.

## Development

```sh
npm run typecheck     # strict TypeScript checks (Node + Cloudflare Worker, zero-build)
npm test              # unit tests: the review core against a fake GitHub and a local git remote
npm run test:e2e      # the Worker under wrangler dev, a runner, and the Actions path, end to end
```

## License

MIT
