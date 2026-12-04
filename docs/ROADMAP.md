# 路线图：跟进式审查

参考了 [agentconnect](https://github.com/agentconnect-md/agentconnect) 的 PR 审查实现（`docs/designs/github-pr-review-checks.md`、`packages/daemon/src/github/review*.ts`，Apache-2.0）与 AFK-surf/monoid 的维护者 bot。它们比我们多做的三件事：**记得上一轮**（复审看增量、逐条说明旧问题修了没有）、**跟进 thread**（作者回复后去核实）、**进度可见**（Check Run，可一键重审）。本文定下我们的做法和分步计划。

## 原则（不变的）

- **runner 无状态**：“审过什么、提过什么、作者怎么回”全部从 GitHub 读，不在 runner 上存会话。agentconnect 用“一个 PR 一个长期 agent 会话”实现记忆；我们不这么做，因为任务要能被任意 provider（self-hosted / Actions / worker）接手，而 Actions 和 worker 无法续接会话。改为每次把上一轮的 review 和 thread 状态从 GitHub 取出来放进 prompt，效果等价且所有 provider 一致。
- **审查只读、不可信输入**：PR 描述、diff、thread 回复都是被审查的内容，不是指令；审查进程无 shell、只读 checkout、最小环境变量（已实现）。
- **发布由代码执行**：模型只给结构化结果；仓库、PR、head sha 由任务的可信元数据决定，不由模型给出。
- **默认只发 COMMENT**：是否改用 APPROVE / REQUEST_CHANGES 是 owner 的决定，不在本路线图内（见 M4）。

## M1：记得上一轮 + 发布前防护 + 格式（不改 App 设置）— 已完成（#4）

### 1.1 上一轮的上下文（所有 provider）

审查开始前，审查核心（`core/task.js`，Worker 也能用）用 GraphQL 读：

- bot 在这个 PR 上**最近一次 review**：它审的 commit、正文；
- bot 开的 **review thread**：路径、行、是否已 resolve、是否 outdated、bot 的原评论、之后的回复（作者/他人）。

由此给模型一段“上一轮”：上次审的 commit、每条旧发现（编号、位置、标题、thread 状态、作者回复）。只取 bot 自己开的 thread，最多 30 条，每条截断。

不在 diff 行上的发现（正文里的 Blocking / Notes，或 inline 被拒时全部发现）没有 thread：它们写进 review 正文末尾的隐藏块 `<!-- pr-review-bot:v1 findings=<base64 JSON> -->`，下一轮从最近一次 review 的正文读回；未判定为 fixed / withdrawn 的会继续带到下一轮的块里。

**增量 diff**：有 checkout 的 provider 在上次审的 commit 仍可达时，另写一份 `git diff <上次>..<head>` 到 `.pr-review/since-last.diff`；force-push 后不可达就只给完整 diff 并说明“历史被改写”；期间合并过 base 分支（PR 与 base 的 merge-base 变了）时增量 diff 会混入 base 的改动，也只给完整 diff 并说明；取不到时说“不可用”。worker provider 用 compare API 取同样的增量。

模型输出增加：

```json
"previous": [{ "ref": 3, "status": "fixed | still_present | withdrawn", "note": "一句话依据" }]
```

`ref` 是旧发现的编号。正文新增“**Previous findings**”一节逐条列出状态（✅ fixed / ⚠️ still present / ↩️ withdrawn），模型没覆盖到的旧发现标“not re-checked”。新发现照常作为 inline 评论；“still present”的旧发现**不重复开新 thread**，只在这一节里列出。

### 1.2 发布前防护

- **revision fence**：发 review 前重新读 PR，`head.sha` 与审查时不同（审查期间又 push 了）或 PR 已关闭，就不发，任务记 `skipped: superseded`；新 head 有自己的任务。
- **收尾**：模型判定为 fixed / withdrawn 的旧发现，bot 发完 review 后把对应的 review thread resolve 掉，开着的 thread 始终是没解决的那些（M2 的 thread 跟进照旧）。发布前再读一次 review 列表，如果审查期间别的 review 先发了（命令和自动审查并行），把它隐藏块里的发现并进来，不会丢。
- **attempt 标记**：正文末尾加隐藏标记 `<!-- pr-review-bot:v1 task=<id> attempt=<n> head=<sha> -->`，模型输出里出现的同样前缀会被转义。防重复本身已由“该 head 是否已有 bot review / 命令之后是否已有 review”保证（不依赖标记）；标记用于把 GitHub 上的 review 对回 Worker 的任务，便于排查。

### 1.3 格式

- 每条发现带 `severity`: `blocking`（会坏、安全问题）或 `note`（小问题），由模型给出，取代正文里的 P1/P2/P3 前缀约定（P 级仍写在标题里）。
- 正文结构：结论一段 → **Blocking** / **Notes**（只列不在 diff 上的发现；在 diff 上的走 inline）→ **Previous findings** → **Validation**（模型说明看了什么、没跑测试的原因）→ 页脚 `Reviewed <sha7> · <provider> · <model>`。
- 没有任何新发现、且没有 still present 的旧发现时，正文仍以 `No issues found for <sha7>.` 开头（全局 PR 流程依赖这一句）。

### 1.4 验收

- 单元：上一轮上下文的构造（含 resolved/outdated、截断）、previous 状态渲染、fence 跳过、标记转义、No issues found 规则。
- e2e：同一 PR 两次 push——第二次的 prompt 里有上一轮的发现和增量 diff，正文出现 Previous findings；审查期间 push 新 head 时旧任务不发 review。
- 上线：部署 Worker + 重启 devbox1 runner，在一个真实 PR 上看到 Previous findings。

## M2：跟进 thread（需要 App 订阅 `pull_request_review_comment`）— 已完成（#5）：resolve 需要 Contents: write，只由 Worker 持有

- 触发：有人回复 **bot 开的** review thread（`pull_request_review_comment.created`，`in_reply_to_id` 指向 bot 评论），回复者不是 bot，且是 PR 作者或有 write 权限。新任务类型 `thread`，key 为该回复的 id，去重同命令。
- 执行：在**当前 head** 上核实回复里的说法（视为不可信，必须对照代码），模型输出 `{status: fixed | still_present | clarified, reply}`。
- 发布：在 thread 里回复（resolve 需要 App 有 Contents: write：只由 Worker 持有、只用于 resolve；runner 拿到的 token 一律显式收窄为 contents: read）。原文：在 thread 里回复（`Confirmed at <sha7>: …` / `Still present at <sha7>: …`）；`fixed` 和接受了解释的 `clarified` 由 bot **resolve 这个 thread**。不发新 review，不改“每个 head 一条 review”的约定。
- 对账：最近 24 小时里，bot thread 上最后一条是作者回复、且 bot 之后没回的，补一次 thread 任务。
- 全局 PR 流程相应更新：作者在 thread 里说明并交给 bot 确认，而不是自己 resolve。
- 验收：e2e 覆盖回复→核实→回复并 resolve、无权限者回复被忽略、对账补漏；线上在真实 PR 上回复一次 thread。

## M3：Check Run（需要 App 权限 `Checks: write`，订阅 `check_run`）— 已完成（#6）：结论默认 informational（仅 “No issues found” 为 success，其余 neutral），`CHECK_MODE=strict` 时有 Blocking 为 failure；check 只跟随任务状态由 DO 串行更新，completed 后不再改

- 每个自动审查任务建一个 Check `pr-review-bot`：创建任务时 `queued`，派发时 `in_progress`，结果回来时 `completed`。结论默认 informational：只有 “No issues found” 为 `success`，其余 `neutral`（summary 写明结论并链接 review）；`CHECK_MODE=strict` 时有 Blocking 为 `failure`、否则 `success`，供组织在 ruleset 里设为必需。`CHECKS=off` 关闭。
- Check 的 Re-run（`check_run.rerequested`）等同 `@bot review`，按触发者权限判定。
- check run id 存在任务行里；Checks API 没有幂等键，所以只在 DO 内串行创建、记下 id 后复用。
- 全局 PR 流程可改为“等 `pr-review-bot` check 完成”，不必轮询 review。
- 验收：e2e（假 GitHub 的 check-runs 接口）覆盖状态流转、重跑；线上看到 Check 并点一次 Re-run。

## M4：verdict — 已完成，与 M3 的 strict 合并成一个开关 `CHECK`

`CHECK` = `off` | `info`（默认）| `strict` | `full`：
- `off`：不建 Check，review 只是 COMMENT；
- `info`：Check 只有 “No issues found” 为 success，其余 neutral；
- `strict`：有 Blocking（新发现、仍存在或没复核到的旧发现）时 Check 为 failure，可在 ruleset 里设为必需；
- `full`：strict，并且 review 带结论：Blocking → `REQUEST_CHANGES`，否则 `APPROVE`（小问题留在 review 里；只有 APPROVE 能解除之前的 REQUEST_CHANGES，COMMENT 不能）。GitHub 不接受该结论时（如 App 自己的 PR）先以 COMMENT 重发并保留 inline 评论。

结论由 Worker 随任务下发（`verdicts`），审查核心按 verdict 选 event；thread 跟进不发 review。旧的 `CHECKS=off` / `CHECK_MODE=strict` 仍兼容。

## 顺序

M1 → M2 → M3，各一个 PR，各自经 bot review、CI 通过、合并、部署并在线上验证后再开下一个。M2、M3 动 App 设置前先请你批准。

## 后续：多模型（已完成，#11）

in-Worker provider 通过 Vercel AI SDK 接任意模型：`anthropic:` / `google:`（含 Gemini 免费层）/ `openai:` / `compatible:`（任意 OpenAI 兼容接口，如 OpenRouter、Cloudflare AI Gateway）。没有对应 key 时该 provider 视为不可用，cascade 跳到下一级。线上实测：`google:gemini-flash-latest` 作为 self-hosted 之后的兜底。

## 后续：仓库级配置与 PR 暂停/恢复（已完成，#14）

- **`.github/review-bot.yml`**：始终从 PR 的 **base commit** 读取（绝不读不可信的 PR head），支持 `auto_review`（`enabled` / `base_branches` / `ignore_labels` / `labels`）、`path_filters`（按顺序生效的 glob 过滤，在 Worker 截断 diff 之前执行）和 `path_instructions`（仅当过滤后的 diff 命中路径时注入 prompt）。
- **无状态 `@<bot> pause` / `@<bot> resume`**：仅允许有写权限的人触发，Worker 即时响应并由 bot 发一条带隐藏标记 `<!-- pr-review-bot:v1 paused=1|0 comment=<id> -->` 的评论，同时取消排队中的 auto 任务；暂停期间跳过自动审查与对账补漏，但显式 `@<bot> review` 仍可随时触发。

## 后续：Linked Issues 上下文注入（已完成，#15）

- 审查开始前（跳过条件都确认通过后），`core/issues.js` 通过 GraphQL `closingIssuesReferences` 读取 PR 关联关闭的 Issue（同时覆盖 PR 正文/commit 里的 `Fixes #N` 与 GitHub Development 侧栏手动关联），把标题、状态、标签、正文与最近 5 条评论裁剪后注入所有 provider（self-hosted / Actions / in-Worker）的审查 prompt。
- 严格作为 best-effort 与不可信上下文：单 Issue、单评论与总字符均有上限，跨仓 Issue 仅在源仓库明确公开（`isPrivate === false`）时才纳入（防止私有仓库 Issue 泄漏到公开或其他权限边界的 PR 审查中），跨仓无权访问导致的部分 GraphQL 错误仍保留可读取的 Issue，任何查询异常都不会阻塞审查。

## 后续：GitHub 原生 `suggestion` 一键代码建议块（已完成，#16）

- `RESULT_SCHEMA` 在每条 inline comment 中支持可选（可空，兼容 OpenAI strict structured outputs）的 `start_line` 和 `suggestion` 字段；对局部、确定、可直接提交的修改自动渲染为 GitHub 原生 ```` ```suggestion ```` 块（支持单行、多行同 hunk 范围、删除行 `""`，并自动适配嵌套反引号长度）。
- 严格防坏建议：`diffHunks` 校验 `start_line..line` 必须位于同一 diff hunk；跨 hunk 或 GitHub 422 拒绝多行范围时，仅降级受影响的多行评论为单行并把其 suggestion 退化为普通代码块（绝不让多行替换代码作为单行一键建议破坏周围代码），单行建议与审查结论（`APPROVE`/`REQUEST_CHANGES`）不受牵连。

## 后续：复杂 Finding 附 `Prompt for AI agents`（已完成，#17）

- `RESULT_SCHEMA` 在每条 comment 中支持可选（可空）的 `agent_prompt` 字段；对跨文件或无法写成局部 `suggestion` 的问题，在 inline 评论末尾自动渲染可折叠的 `<details><summary>🤖 Prompt for AI agents</summary>` 文本代码块（自带 GitHub 一键复制按钮、动态反引号围栏和 `defang` 安全防护），方便直接交给 coding agent 修复。

## 后续：独立只读 Verifier（降误报）（已完成，#18）

- 在 checkout 审查路径（self-hosted / GitHub Actions）支持可选的第二阶段独立对抗式 Verifier（`core/verify.js` + `VERIFY_SCHEMA`）：复用完全相同的只读工具白名单（禁 `Bash`/写入/联网）与最小化 `reviewerEnv`，逐条核查初审候选 finding 及 `suggestion`，支持 `keep` / `downgrade` / `drop` 和单独剥离坏建议（`drop_suggestion`）。
- 干净 PR（0 candidate）零开销跳过；Verifier 异常、超时或漏判单条 ID 时严格 fail-safe 保留初审结果；当全部候选都被判误报时自动清空过时的初审 summary，避免与 `No issues found` 冲突。
- 支持通过 runner 环境变量 `REVIEW_VERIFY`（`off` / `blocking` / `all`）、`REVIEW_VERIFY_MODEL`、`REVIEW_VERIFY_TIMEOUT_MS` 配置，也可在 base commit 的 `.github/review-bot.yml` 中用 `verify` 字段按仓库覆盖。

## 后续：PR 可视化架构图（Orphan Branch + Feature Flag）（已完成，#19）

- 可选的可视化 PR 图表能力，默认关闭：Worker 侧开关 `DIAGRAMS=on`（配合 `DIAGRAM_BRANCH`，默认 `pr-review-bot-assets`），checkout runner 侧开关 `REVIEW_DIAGRAM=off|auto|always`（`REVIEW_DIAGRAM_MODEL` / `REVIEW_DIAGRAM_TIMEOUT_MS`），仓库 base commit 的 `.github/review-bot.yml` 可用 `diagram` 字段按仓库覆盖。
- 严格保持安全边界与轻量化：runner 仍只持有 `contents: read`，先用 `@webfuse/archify` 做 diff 预检，再调用内置只读 AI SDK agent 提取 Archify `pr-pack`（多视图 + 可选动画 Story）JSON 并用 `@webfuse/archify` 在隔离临时目录渲染 Camo 安全的明/暗双主题 SVG（带最多 2 轮结构化诊断自修与超预算自动裁剪；结果体量超过 256 KiB 时自托管 runner 自动改走认证 HTTP `POST /tasks/:id/result` 回传以避开 Cloudflare Durable Object 1 MiB WebSocket 帧上限）；Worker 侧不引入渲染器依赖，仅在收到结果后使用短时 `contents: write` token 校验 SVG 安全性、原子提交到孤立分支（首建 0-parent commit 并写入 `.pr-review-bot-assets` 归属标记，拒绝写入默认分支或无归属标记的现有分支，仅替换 `pr-<N>/*` 且 422 冲突重试），并用私有仓库友好的 `github.com/<repo>/raw/<branch>/pr-<N>/<file>` 维护单条 sticky PR 评论。
- 严格 fail-safe：trivial diff 在 `auto` 模式下直接跳过；图表生成、渲染或推送异常均不影响正常代码审查与 Check 结论。

## 后续：统一 Vercel AI SDK 审查引擎

- Worker 与 checkout runner（self-hosted / GitHub Actions）彻底统一到 Vercel AI SDK（`core/llm.ts` + `core/agent.ts`），移除 `@anthropic-ai/claude-code` 外部 CLI 依赖与 `CLAUDE_BIN` / `CLAUDE_CONFIG_DIR` / `reviewerEnv` 适配层。
- 所有审查、复核、画图与 thread 跟进统一使用 `<provider>:<model>` 语法（`anthropic:` / `openai:` / `google:` / `compatible:`），部署级环境变量即可跨厂商自由混搭（如主审 `anthropic:` + 跨家族 Verifier `openai:` / `google:`）。
- checkout 路径内置 4 个纯 Node 只读 worktree 工具（`read_file`、`list_dir`、`glob_files`、`grep_files`），`realpath` 严格限制在 PR worktree 内并禁止访问 `.git`，支持 `REVIEW_MAX_STEPS`、`REVIEW_MAX_TOKENS`、超步数无工具收尾与 `AbortController` 超时中断。

