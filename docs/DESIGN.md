# pr-review-bot 设计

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
pr-review-bot/            （公开，MIT）
  worker/                 Worker + DO：入口、调度、对账、token 签发
  core/                   审查核心：review(task, token, config) → 发 review
  runner/                 self-hosted provider：WebSocket 客户端 + 并发控制
  action/                 GitHub Actions provider：可复用 workflow（workflow_call）
  Dockerfile              core + runner + git + claude CLI
  docs/
pr-review-runner/         （你自己的私有仓库）
  .github/workflows/review.yml   on: workflow_dispatch → uses: stkevintan/pr-review-bot/action@v1
```

## 3. 任务模型（DO 的 SQLite）

| 字段 | 说明 |
|---|---|
| `key` | 唯一键。自动审查：`repo#pr@headSha`；命令：`cmd:<commentId>` |
| `repo, pr, head_sha, trigger, comment_id` | 任务内容（命令任务的 head 在执行时取） |
| `state` | `pending` → `assigned` → `done` / `skipped` / `failed` |
| `provider, assigned_at, attempts` | 派给谁、何时、第几次 |
| `delivery` | GitHub delivery id（重投去重） |

- 同一 PR 有新 push：旧 head 的 `pending` 任务直接标 `skipped`（被取代），只审最新 head。
- `assigned` 超过租约（默认 45 分钟）未回报：回到 `pending` 重派，最多 3 次，之后 `failed` 并通知。

## 4. 调度策略

配置项 `PROVIDERS`（有序）和 `FALLBACK_AFTER`：

- 默认 `self-hosted,github-actions`，`FALLBACK_AFTER=180s`：有 self-hosted runner 在线就推给它；任务在 `pending` 停留超过 180 秒（runner 离线或忙满）就 dispatch 给 Actions。
- 只配一个 provider 就只用它。
- self-hosted 连接时声明容量（默认 1），DO 不会给它超过容量的在途任务；同一时刻只允许一个连接认领同一任务。
- Actions 并发上限 `ACTIONS_MAX_CONCURRENCY`（默认 2）。

## 5. 对账（Worker Cron，每 15 分钟）

1. 列出所有 installation，搜出允许名单作者的非 draft open PR。
2. 当前 head 上没有 bot 的 review、也没有在途任务 → 建任务。
3. 最近 24 小时含 `@<bot> review` 的评论，bot 没点 👀、也没有在途任务 → 建命令任务。
4. 长时间 `failed` / 积压的任务发通知。

GitHub 本身就是“是否审过”的真相来源（review 的 `commit_id`、评论上的 👀），所以 runner 无状态，换机器不需要迁数据。

## 6. 审查核心

1. 用任务附带的 installation token 取 PR；已关闭、draft、作者不在名单、该 head 已有 bot review（自动任务）→ `skipped`。命令任务：校验评论者权限，点 👀。
2. 浅 clone PR head 和 base，算 merge-base，取 diff。
3. 调 LLM：默认 `claude -p`，结构化输出（`--json-schema`），只允许读文件、grep、只读 git 命令；不能改文件、不能联网。提示词与现在相同（读仓库的 AGENTS.md / CLAUDE.md 等规则，只报经过验证的 P1/P2/P3 真问题）。仓库里可放 `.github/review-bot.md` 追加审查规则。
4. inline comment 只落在 diff 内的行；落不上的写进正文的 “Findings outside the diff”；422 时退化为全部写正文。
5. 回报 `done`（带 review id）或 `failed`（带原因）。

模型配置：`ANTHROPIC_API_KEY` 或 `ANTHROPIC_BASE_URL`（兼容网关；devbox1 上接 station 的本地模型代理，免费）、`REVIEW_MODEL`。以后可加 Gemini 等其他后端。

build / test：默认关闭（需要执行 PR 代码，安全与耗时都另说），作为以后的可选项。

## 7. 密钥放置（最小权限）

| 密钥 | 放在哪 | 用途 |
|---|---|---|
| App 私钥 | 仅 Worker secret | 签 App JWT、给任务签发 installation token、dispatch workflow、对账 |
| Webhook secret | Worker secret + App 设置 | 验签 |
| `RUNNER_TOKEN` | Worker secret + 每个 runner | runner 连接 / Actions 回报结果、领取 token |
| 模型 key | runner 所在处（Actions secrets / 本机环境） | 调 LLM |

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
