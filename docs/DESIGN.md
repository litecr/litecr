# LiteCR 设计

> 原名 `pr-review-bot`；官网：[https://litecr.github.io/](https://litecr.github.io/)

一个用 GitHub App 身份、由 LLM 做代码审查的 PR review bot。入口在 Cloudflare Worker，审查交给可插拔的 provider（自建 runner、GitHub Actions……）执行。开源（MIT），不依赖 still.fail。

## 1. 目标与行为

- PR 新建 / reopen / ready_for_review / 新 push：审查当前 head，每个 head 只审一次。
- PR 评论里出现 `@<bot> review`（有 write 以上权限的人）：强制重审当前 head，bot 先给该评论点 👀。
- 只发 `COMMENT` review 与 inline comment，不 approve / request changes；没有问题时正文以 `No issues found for <sha7>.` 开头。
- 自动审查只针对允许名单里的作者（默认 = App 安装者本人），draft 跳过。
- 不丢事件：入口离线、runner 离线、投递失败都能补上；不重复：同一 head 不会审两次。

与现在 devbox1 上 `stkevintan-review-bot` 的行为完全一致，review 格式不变。

## 2. 架构

```
GitHub App webhook
      │ POST /webhook
      ▼
┌──────────── Cloudflare Worker + Durable Object "Hub" ────────────┐
│ 验签 → 过滤 → 生成任务（SQLite）→ 调度器按策略派给 provider        │
│ Cron（每 15 分钟）：对账，补出漏掉的任务                           │
│ 唯一持有 App 私钥：给每个任务签发 1 小时的 installation token       │
└───────┬───────────────────────────────────────────┬──────────────┘
        │ WebSocket /connect（推任务）               │ workflow_dispatch
        ▼                                           ▼
 self-hosted provider                         github-actions provider
 （Docker 或 Node 常驻进程，                    （私有 runner 仓库里的一个 workflow，
   能出站即可，无需公网地址）                      每个任务一次运行）
        │                                           │
        └──────────────► 审查核心（同一份代码 / 同一个镜像）◄─┘
                         clone → LLM 审查（只读）→ 以 App 身份发 review → 回报结果
```

### 2.1 仓库布局

```
litecr/                   （公开，MIT）
  worker/                 Worker + DO：入口、调度（providers.ts）、对账、token 签发
  core/                   审查核心：runTask(task, {token, config}) → 发 review
  runner/                 self-hosted provider：WebSocket 客户端 + 并发控制 + 通知
  cli.ts                  `runner`（self-hosted 常驻）/ `run-task <id>`（Actions 里跑一个任务）
  .github/workflows/review.yml   GitHub Actions provider：可复用 workflow（workflow_call）
  examples/runner-repo/   runner 仓库的 workflow 示例
  Dockerfile              core + runner + git（无需外部 CLI）
  test/                   单元测试 + 端到端（wrangler dev + 假 GitHub）
pr-review-runner/         （你自己的私有仓库）
  .github/workflows/review.yml   on: workflow_dispatch → uses: litecr/litecr/.github/workflows/review.yml@main
```

## 3. 任务模型（DO 的 SQLite）

| 字段 | 说明 |
|---|---|
| `key` | 唯一键。自动审查：`repo#pr@headSha`；命令：`cmd:<repo>:<commentId>` |
| `repo, pr, head_sha, trigger, comment_id` | 任务内容（命令任务的 head 在执行时取） |
| `state` | `pending` → `assigned` → `done` / `skipped` / `failed` |
| `provider, runner, assigned_at, attempts, sched` | 派给哪个 provider（树中路径）/ 哪个 runner、何时、第几次；`sched` 存各 cascade 的当前级 |

GitHub delivery id 另存一张表，同一投递重发直接忽略。

- 同一 PR 有新 push：旧 head 的 `pending` 任务直接标 `skipped`（被取代），只审最新 head。
- `assigned` 超过租约（45 分钟）未回报、或 Actions 运行 10 分钟内没来领取任务：算一次失败。失败回到 `pending` 重派，最多 3 次，之后 `failed` 并通知。
- self-hosted runner 断线：它手上的任务等 2 分钟，runner 重连时报告“还在跑”就继续归它，否则重新派发（不算失败）。

## 4. 调度：可组合的 provider

配置项 `PROVIDER` 是一段 JSON，描述一棵 provider 树。每个 provider 对一个待派任务回答三种结果之一：

- `assigned`：接下了；
- `wait`：以后可能接（忙满、刚断线）；
- `unavailable`：现在接不了。

内置三种：

| type | 说明 | 参数 |
|---|---|---|
| `self-hosted` | 推给在线且有空位的 runner（WebSocket）。没有 runner 连着超过 `offlineAfter` 秒就是 unavailable，否则 wait | `offlineAfter`（默认 60） |
| `http` | 通用无状态 HTTPS runner（适配 GCP Cloud Run / Fly.io / 容器平台，scale-to-zero）。Worker `POST <url>/run`（`Authorization: Bearer <RUNNER_TOKEN>`），runner 立即返回 `200 application/x-ndjson` 流并定期输出心跳保持容器 CPU 分配，同时经 `POST /tasks/:id/claim` 向 Worker 领取短时 GitHub token 与 `/admin` 下发的运行时配置。支持 `/healthz` 与 `/verify`（`/admin` 一键验活）；并发满时返回 `503`（`wait`），错误进入退避并可降级到 cascade 下一级 | `url`（HTTPS，必填）、`maxConcurrency`（默认 2）、`timeoutSec`（默认 900）、`visibility`（可选） |
| `github-actions` | 在 runner 仓库 dispatch workflow。默认 one-shot（每任务起一次）；开启 `pool` 后改为按需扩缩容的 **warm pool**（scale-to-zero）：空闲池化 runner 直接 WebSocket 复用，无空闲时按需求补起新 VM（不超过 `maxConcurrency`），空闲超过 `idleTimeoutSec` 或运行时长达到 `maxRuntimeSec` 时通过两阶段 `draining` / `drain_ack` 优雅退出，超出 `minIdle` 的多余空闲 VM 会立即回收 | `repo`（必填）、`workflow`（默认 review.yml）、`ref`（默认 main）、`maxConcurrency`（默认 2）、`visibility`（可选 `"public"` / `"private"`）、`pool`（可选 `true` 或 `{ idleTimeoutSec, maxRuntimeSec, minIdle, startupTimeoutSec }`） |
| `worker` | **默认**。在 Worker 里用 GitHub API 取 diff、直接调模型 API（强制 tool 输出结构化结果）后发 review；只看得到 diff。没配 `ANTHROPIC_API_KEY` 时 unavailable | `model`（默认 claude-sonnet-5-5）、`maxConcurrency`（默认 2）、`maxDiffKB`（默认 300，超出截断并在 summary 里说明）、`visibility`（可选） |
| `cascade` | 按顺序尝试与任务 `visibility` 匹配的子 provider：当前级 unavailable，或 wait 超过 `after` 秒，就降到下一匹配级；某级接下后执行失败，重试从下一匹配级开始。本身也是 provider，可嵌套 | `providers`（列表）、`after`（默认 180）、`visibility`（可选） |

> `visibility` 采用 fail-closed 策略：`"public"` 只接受明确为公开仓库的任务（`repo_private === 0`），未知可见性一律按私有处理，避免私有仓库任务落到公开 Actions 仓库并暴露运行日志。可将公开仓库与私有仓库分别路由到公开/私有 Actions 池化 runner。

例：self-hosted 优先、3 分钟没接就交给 Actions：

```json
{ "type": "cascade", "after": 180,
  "providers": [ { "type": "self-hosted" },
                 { "type": "github-actions", "repo": "stkevintan/pr-review-runner" } ] }
```

只用一种就直接写它，比如 `{ "type": "self-hosted" }`；不配置 `PROVIDER` 就是 `{ "type": "worker" }`。改了 `PROVIDER` 之后，挂在已不存在的 provider 上的任务会回到 pending，按新配置重新派发。

每次派发带一个尝试序号（attempt），结果必须带回同一个序号，过期尝试的迟到结果会被忽略；Actions 的一次 dispatch 只能被领取一次。租约：self-hosted 60 分钟（从派发算）、Actions 60 分钟（从领取算）、worker 15 分钟。有待派或在途任务时，DO 每 15 秒醒一次重新派发、检查租约。

## 5. 对账（Worker Cron，每 15 分钟）

1. 列出所有 installation，搜出允许名单作者的非 draft open PR。
2. 当前 head 上没有 bot 的 review、也没有在途任务 → 建任务。
3. 最近 24 小时含 `@<bot> review` 的评论，之后 bot 没再发过 review、也没有在途任务 → 建命令任务。
4. 长时间 `failed` / 积压的任务发通知。

GitHub 本身就是“是否审过”的真相来源（review 的 `commit_id`、命令之后有没有 bot 的 review），所以 runner 无状态，换机器不需要迁数据。

## 6. 审查核心

1. 用任务附带的 installation token 取 PR；已关闭、draft、作者不在名单、该 head 已有 bot review（自动任务）→ `skipped`。命令任务：命令之后 bot 已发过 review → `skipped`；否则校验评论者权限、点 👀。
2. 浅 clone PR head 和 base，算 merge-base，取 diff。
3. 调 LLM：Worker 与 checkout runner 共用基于 Vercel AI SDK 的 `core/llm.ts`（统一 `<provider>:<model>` 语法：`anthropic:` / `openai:` / `google:` / `compatible:`，无前缀默认 `anthropic:`）。checkout 路径使用内置纯 Node 只读 agent（`core/agent.ts`），仅暴露 4 个 worktree 沙箱工具（`read_file`、`list_dir`、`glob_files`、`grep_files`，`realpath` 校验路径不越界且屏蔽 `.git`），通过 `Output.object` 输出结构化 JSON；不暴露任何 Bash 或写工具，diff 和提交列表以文件形式放进 `.pr-review/`。提示词与之前相同（读仓库的 AGENTS.md / CLAUDE.md 等规则，只报经过验证的 P1/P2/P3 真问题）。仓库里可放 `.github/review-bot.md` 追加审查规则。
4. inline comment 只落在 diff 内的行；落不上的写进正文的 “Findings outside the diff”；422 时退化为全部写正文。
5. 回报 `done`（带 review id）或 `failed`（带原因）。

模型配置：部署级环境变量 `REVIEW_MODEL`（默认 `anthropic:claude-sonnet-5-5`）、`REVIEW_VERIFY_MODEL`、`REVIEW_DIAGRAM_MODEL`、`REVIEW_MAX_STEPS`、`REVIEW_MAX_TOKENS`，按所用 provider 配置对应 API Key / Base URL（`ANTHROPIC_API_KEY` + `ANTHROPIC_BASE_URL`、`OPENAI_API_KEY` + `OPENAI_BASE_URL`、`GOOGLE_GENERATIVE_AI_API_KEY` + `GOOGLE_BASE_URL`、`MODEL_API_KEY` + `MODEL_BASE_URL`）。devbox1 上走 station 的本地模型代理 `http://localhost:5120`。

build / test：默认关闭（需要执行 PR 代码，安全与耗时都另说），作为以后的可选项。

## 7. 密钥放置（最小权限）

| 密钥 | 放在哪 | 用途 |
|---|---|---|
| App 私钥 | 仅 Worker secret | 签 App JWT、给任务签发 installation token、dispatch workflow、对账 |
| Webhook secret | Worker secret + App 设置 | 验签 |
| `RUNNER_TOKEN` | Worker secret + 每个 runner | runner 连接 / Actions 回报结果、领取 token |
| 模型 key | `/admin`（AES-256-GCM 加密存于 DO SQLite）或 runner 本机 env | 调 LLM；由 Worker 经 `RUNNER_TOKEN` 鉴权通道按最小权限仅下发当前激活 provider 家族的 key（`scopeModelEnv`），不进 `workflow_dispatch` inputs，Actions 日志自动 `::add-mask::`；优先级固定为 `runner 显式本地 env > Worker /admin 下发 > 默认值` |

runner 不持有 App 私钥：self-hosted 在 WebSocket 任务消息里收到 token；Actions 运行开始时凭 `RUNNER_TOKEN` + 任务 id 向 Worker 领 token（不放进 workflow 输入，避免出现在运行页面）。

## 8. 通知

Worker 与 runner 都支持 `NOTIFY_WEBHOOK`（发 JSON，可接 Slack / 飞书 / ntfy）；runner 另支持 `NOTIFY_COMMAND`（本机命令，devbox1 上接 `stillfail-job notify`）。

## 9. 你这套的落地与迁移

- Worker：`review-bot.divcat.net`（现有的 `review-bot-hook` 升级为新版本），App 私钥写入 Worker secret。
- devbox1：用新的 runner 替换 `C:\Users\kevtan\.review-bot\bot.js`，模型走 station 代理；仍由 still.fail job 托管。
- Actions 兜底：私有仓库 `stkevintan/pr-review-runner`，模型用 Anthropic API key（你在 vault 卡片里填，我再写进仓库 secret）。App 需要额外安装到该仓库并加 `actions: write` 权限（用于 dispatch）。
- 切换：先部署新 Worker 到一个临时路由 + devbox1 跑新 runner 并行验证（只读模式，不发 review）→ 切 App webhook → 停旧 bot。回滚：Worker 回滚到旧版本（`wrangler rollback`），devbox1 重新起旧 `bot.js`。

## 10. 实施顺序

1. 建两个仓库，提交本设计。
2. core + self-hosted runner（从现有 `bot.js` 拆出来），单元测试 + 本地 `wrangler dev` 端到端测试。
3. Worker 调度 / 对账 / token 签发。
4. Actions provider + runner 仓库 workflow。
5. 切换 devbox1，验证自动审查、命令重审、devbox1 离线时 Actions 兜底。
6. README / 部署文档，发 v1 tag。
