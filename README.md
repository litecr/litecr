# LiteCR

**Self-hosted, zero-SaaS LLM pull request review engine** that runs as your own GitHub App (formerly `pr-review-bot`).

- **Website & Interactive Config Generator:** [https://litecr.github.io/](https://litecr.github.io/)
- **Organization:** [github.com/litecr](https://github.com/litecr)
- **Design Notes (Chinese):** [docs/DESIGN.md](docs/DESIGN.md)

GitHub's webhooks land on a Cloudflare Worker, which keeps every review as a task in a SQLite Durable Object and hands it to a **provider**:

- **self-hosted**: a long-running runner (Docker or plain Node) on any machine with outbound HTTPS. It
  holds a WebSocket to the Worker, so it needs no public address.
- **github-actions**: a workflow in a runner repository, either started per task (one-shot) or kept warm as
  a scale-to-zero **warm pool** (`pool: true`) that holds a WebSocket to the Worker across back-to-back PRs
  and drains cleanly when idle. Combine with `visibility: "public" | "private"` to route public repos to a
  public runner repo and private repos to a private runner repo.
- **worker** (the default): reviews inside the Worker from the diff alone, calling the model API directly.
  Nothing else to run, but the model sees only the diff.
- **cascade**: tries a list of providers in order, e.g. your own machine first, GitHub Actions when it is
  offline or busy, and the in-Worker review last.

What it does:

- reviews each new head of a pull request once (opened, reopened, ready for review, new pushes);
- reviews again when someone with write access comments `@<your-app> review` (it reacts 👀 first) or
  presses **Re-run** on its `pr-review-bot` Check;
- pauses and resumes automatic reviews per PR when someone with write access comments
  `@<your-app> pause` or `@<your-app> resume` (explicit `@<your-app> review` still works while paused);
- reads optional repository configuration from `.github/review-bot.yml` on the PR's base branch
  (auto-review filters, diff `path_filters`, glob-scoped `path_instructions`, and optional verifier toggle);
- optionally runs an independent read-only adversarial verifier pass (`REVIEW_VERIFY=all|blocking` or
  `verify: true|blocking` in `.github/review-bot.yml`) on checkout reviews to disprove false positives,
  downgrade overstated severities, and drop faulty suggestions before posting;
- optionally generates visual PR architecture / walkthrough SVG diagrams (`DIAGRAMS=on` on the Worker
  + `REVIEW_DIAGRAM=auto|always` on checkout runners, or per-repo `diagram` in `.github/review-bot.yml`):
  runners stay read-only and render light/dark SVGs locally, while the Worker publishes them atomically
  to a guarded orphan branch (`pr-review-bot-assets`) and maintains a single sticky PR comment (works on
  both public and private repositories without external image hosting);
- reads issues linked to the PR (`closingIssuesReferences`, from closing keywords or GitHub's Development
  sidebar) and includes their titles, descriptions and recent comments as review context;
- attaches GitHub committable ```` ```suggestion ```` blocks (including multi-line ranges within the same
  diff hunk) to inline comments when a local, unambiguous fix is available, and collapsible
  `Prompt for AI agents` blocks for larger or multi-file fixes;
- shows each auto review as a Check on the head: queued, in progress, then its verdict;
- posts a review (a `COMMENT`, or with `CHECK=full` a `REQUEST_CHANGES` / `APPROVE` verdict) with inline comments on the diff, split into blocking findings and notes,
  with a validation note; a clean review starts with `No issues found for <sha>.`;
- continues from the previous round: it is shown its earlier findings, their review threads and the
  replies (as claims to check, not instructions) plus the diff since its last review, and reports each
  earlier finding as fixed, still present or withdrawn;
- posts nothing when the PR moved on while it was reviewing (the new head has its own review);
- follows up its review threads: when the author (or someone with write access) replies, it checks the
  reply against the code at the current head, answers in the thread (confirmed fixed / still present /
  withdrawn / needs info) and resolves the thread when it is settled. Needs the App to subscribe to
  **Pull request review comment** events;
- loses nothing: deliveries are stored before they are handled, unfinished tasks are retried, and a
  reconciliation every 15 minutes reviews any head or command that slipped through.

The reviewer is powered by the [Vercel AI SDK](https://ai-sdk.dev) across all providers (Worker,
self-hosted runner, and GitHub Actions), with no external CLI dependency. Checkout runners run a
built-in read-only tool loop (`read_file`, `list_dir`, `glob_files`, `grep_files`) confined to the PR
worktree: it inspects code and git diffs without modifying files or executing shell commands.
Repositories can add rules in `AGENTS.md`, `CLAUDE.md`, `.github/review-bot.md`, or `.github/review-bot.yml`.

## Repository configuration (`.github/review-bot.yml`)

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

## Set up

### 1. GitHub App

Create a GitHub App (Settings → Developer settings → GitHub Apps):

- Webhook URL: `https://<your worker domain>/webhook`, with a random webhook secret.
- Repository permissions: Pull requests **read & write**, Issues **read & write**, Contents **read & write**
  (GitHub requires write to resolve review threads and to publish optional PR diagram SVGs onto the orphan
  asset branch; only the Worker ever holds a short-lived contents-write token, while runners get tokens
  narrowed to contents read),
  Metadata **read**; add Actions **read & write** if you use the github-actions provider.
- Events: **Pull request**, **Issue comment**, **Pull request review comment**, **Check run**; add Checks
  **read & write** to the permissions for the `pr-review-bot` Check.
- Generate a private key, then install the App on the repositories to review (and on the runner repository).

### 2. Worker

```sh
npm ci
cd worker
cp wrangler.example.jsonc wrangler.jsonc   # set the route, BOT_SLUG, GITHUB_APP_ID, PROVIDER
npx wrangler deploy
npx wrangler secret put GITHUB_WEBHOOK_SECRET
npx wrangler secret put GITHUB_APP_PRIVATE_KEY < path/to/app.private-key.pem
npx wrangler secret put RUNNER_TOKEN        # any long random string; runners use it too
npx wrangler secret put ANTHROPIC_API_KEY   # for the in-Worker provider (or the key of the model you use)
```

| Variable | Meaning |
|---|---|
| `BOT_SLUG` | the App's slug (`@<slug> review` is the command, `<slug>[bot]` its login) |
| `GITHUB_APP_ID` | the App's id |
| `REVIEW_AUTHORS` | comma-separated logins whose PRs are reviewed automatically; empty = everyone |
| `PROVIDER` | JSON provider tree, see below (default `{"type":"worker"}`) |
| model keys | for the in-Worker provider, whose `model` uses `<provider>:<model id>` (through the [Vercel AI SDK](https://ai-sdk.dev), default `anthropic:claude-sonnet-5-5`): `anthropic:…` uses `ANTHROPIC_API_KEY` (+ optional `ANTHROPIC_BASE_URL`), `google:…` (Gemini) `GOOGLE_GENERATIVE_AI_API_KEY` (+ optional `GOOGLE_BASE_URL`), `openai:…` `OPENAI_API_KEY` (+ optional `OPENAI_BASE_URL`), `compatible:…` any OpenAI-compatible endpoint (OpenRouter, Cloudflare AI Gateway, Ollama, …) with `MODEL_BASE_URL` and `MODEL_API_KEY` |
| `NOTIFY_WEBHOOK` | optional: problems are POSTed here as `{"text": ...}` |
| `CHECK` | how much the verdict counts: `off` (no Check, reviews are comments) · `info` (default: a Check that is a success only for "No issues found", otherwise neutral) · `strict` (the Check fails on blocking findings; make it required in a ruleset to block merging) · `full` (strict, and reviews are `REQUEST_CHANGES` on blocking findings, otherwise `APPROVE`, with any minor notes kept in the review; an approval also lifts an earlier request for changes). The older `CHECKS=off` / `CHECK_MODE=strict` still work. |
| `DIAGRAMS` | feature flag for orphan-branch PR visual diagrams: `off` (default) or `on`. When `on`, checkout runners may return validated SVGs that the Worker commits to `DIAGRAM_BRANCH` and embeds in a sticky PR comment. |
| `DIAGRAM_BRANCH` | orphan branch name used to store PR diagram SVGs when `DIAGRAMS=on` (default `pr-review-bot-assets`). Must not be the repository's default branch; existing branches without a `.pr-review-bot-assets` root marker are never touched. |

`PROVIDER` examples:

```json
{ "type": "worker", "model": "google:gemini-2.5-flash", "maxConcurrency": 2, "maxDiffKB": 300 }
{ "type": "self-hosted" }
{ "type": "github-actions", "repo": "me/pr-review-runner", "maxConcurrency": 2 }
{ "type": "github-actions", "repo": "me/pr-review-runner", "maxConcurrency": 2,
  "pool": { "idleTimeoutSec": 300, "maxRuntimeSec": 2700, "minIdle": 1 } }
{ "type": "cascade", "after": 180,
  "providers": [ { "type": "self-hosted", "offlineAfter": 60 },
                 { "type": "github-actions", "repo": "me/public-review-runner", "visibility": "public", "pool": true },
                 { "type": "github-actions", "repo": "me/private-review-runner", "visibility": "private", "pool": true },
                 { "type": "worker" } ] }
```

A cascade moves to its next provider when the current one is unavailable, has kept a task waiting
for `after` seconds, or failed it. Cascades nest. Any provider accepts an optional `visibility`
(`"public"` or `"private"`): `"public"` matches only repositories explicitly known to be public
(fail-closed when unknown), so private PRs never land on a public runner repository.

### 3a. Self-hosted runner

```sh
docker build -t litecr .
docker run -d --restart unless-stopped \
  -e WORKER_URL=https://litecr.example.com -e RUNNER_TOKEN=... \
  -e BOT_SLUG=my-litecr-bot -e ANTHROPIC_API_KEY=... litecr
```

or, with Node 22.18+ and git 2.31+ installed: `node cli.ts runner` with the same environment.

| Variable | Meaning |
|---|---|
| `WORKER_URL`, `RUNNER_TOKEN`, `BOT_SLUG` | required |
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

### 3b. GitHub Actions runner (one-shot or warm pool)

Create a runner repository, copy [examples/runner-repo/.github/workflows/review.yml](examples/runner-repo/.github/workflows/review.yml)
into it, set the repository variables `WORKER_URL`, `BOT_SLUG` (and optionally `REVIEW_AUTHORS`, `REVIEW_MODEL`,
`REVIEW_VERIFY`, `REVIEW_VERIFY_MODEL`, `REVIEW_DIAGRAM`, `REVIEW_DIAGRAM_MODEL`, `REVIEW_MAX_STEPS`)
and the repository secrets `RUNNER_TOKEN` plus the API key(s) and any custom `*_BASE_URL` matching your chosen
model provider (`ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL`, `OPENAI_API_KEY` / `OPENAI_BASE_URL`,
`GOOGLE_GENERATIVE_AI_API_KEY` / `GOOGLE_BASE_URL`, or `MODEL_API_KEY` / `MODEL_BASE_URL`).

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
