// pr-review-bot product page interactive controller (zero dependencies)

const I18N = {
  en: {
    'nav.highlights': 'Highlights',
    'nav.inspector': 'Live Output',
    'nav.security': 'Security',
    'nav.deploy': 'Deploy',
    'hero.eyebrow': 'GITHUB APP · CLOUDFLARE WORKER + SQLITE DURABLE OBJECT',
    'hero.title': 'Code review you own.<br /><span class="accent">Edge-routed, read-only, adversarially verified.</span>',
    'hero.sub': 'Run an LLM pull request reviewer as your own GitHub App with zero SaaS lock-in. Cloudflare Workers orchestrate a durable task ledger across self-hosted runners, GitHub Actions, and in-Worker AI SDK fallback — shipping committable suggestions, AI agent prompts, and private-repo-safe SVG diagrams.',
    'hero.ctaDeploy': 'Generate Config →',
    'hero.ctaDemo': 'Inspect Real Output',
    'hero.ctaDesign': 'DESIGN.md ↗',
    'topo.modeSelf': '01 · Self-Hosted WS',
    'topo.modeCascade': '02 · Cascade Failover',
    'topo.modeWorker': '03 · In-Worker AI SDK',
    'metric.m1Title': 'Private Keys on Runners',
    'metric.m1Desc': 'App PEM stays exclusively in Cloudflare Worker secrets; runners get 1h repo-scoped tokens.',
    'metric.m2Title': 'Composable Providers',
    'metric.m2Desc': 'Nest self-hosted WS, GitHub Actions, and multi-model in-Worker AI SDK into arbitrary cascades.',
    'metric.m3Title': 'Cron Reconciliation',
    'metric.m3Desc': 'SQLite DO delivery dedupe, leases, retries, and periodic catch-up ensure zero lost PR heads.',
    'metric.m4Title': 'Full-Stack Verified',
    'metric.m4Desc': '99 unit tests + 13 live wrangler dev E2E suites covering fake GitHub, git remotes & tokens.',
    'highlights.kicker': '// ENGINEERING ARCHITECTURE',
    'highlights.title': 'Built like production infrastructure, not a webhook script.',
    'highlights.desc': 'Every design choice targets high signal-to-noise reviews, strict least-privilege isolation, and operational resilience across private and public repos.',
    'f1.title': 'Edge State Machine & Provider Cascade',
    'f1.desc': 'Durable Object SQLite tracks every PR head and command with strict idempotency. Route reviews to your local workstation over outbound WebSocket (zero public ports), fail over to ephemeral GitHub Actions, or fall back to in-Worker Vercel AI SDK models.',
    'f2.title': 'Adversarial Two-Pass Verifier',
    'f2.desc': 'Before anything hits your PR, an optional independent read-only verifier inspects the checkout to actively disprove first-pass findings — dropping false positives, downgrading noise, stripping faulty suggestions, and failing safe under timeout budgets.',
    'f3.title': 'Committable Suggestions & AI Agent Prompts',
    'f3.desc': 'Local, unambiguous fixes ship as single-line or same-hunk multi-line GitHub suggestion blocks with automatic 422 downgrade. Multi-file findings include collapsible “Prompt for AI agents” blocks ready to hand straight to Claude Code or Copilot.',
    'f4.title': 'Private-Repo-Safe Visual PR Diagrams',
    'f4.desc': 'Runners render dual-theme (light/dark) SVGs locally via @webfuse/archify while staying read-only. The Worker sanitizes and atomically commits them to a guarded true-orphan branch (pr-review-bot-assets) and maintains one sticky <picture> comment — zero external image hosts.',
    'f5.title': 'Multi-Round Memory & Auto-Resolving Threads',
    'f5.desc': 'Injects linked closingIssuesReferences via GraphQL for intent context, tracks prior findings across pushes (fixed / still present / withdrawn), checks human replies against current HEAD, and automatically resolves settled threads.',
    'f6.title': 'Base-Pinned Policy & Merge Gates',
    'f6.desc': 'Reads .github/review-bot.yml strictly from the PR base commit so untrusted PRs can never tamper with rules. Supports ordered negation path_filters, glob-scoped path_instructions, CHECK=off|info|strict|full verdicts, and @bot pause|resume.',
    'inspector.kicker': '// LIVE PR ARTIFACTS',
    'inspector.title': 'What lands on your Pull Request.',
    'inspector.desc': 'Switch tabs to inspect real output patterns produced by pr-review-bot — from verified committable suggestions to private-repo dual-theme SVG diagrams and thread resolution.',
    'tab.suggestion': 'Inline Suggestion + Verifier',
    'tab.prompt': 'Prompt for AI Agents',
    'tab.diagram': 'Visual PR Diagram (Light/Dark)',
    'tab.thread': 'Thread Verification & Resolve',
    'demo.suggText': '<strong>[P1] Scoped installation token downgrades <code>pull_requests</code> to <code>read</code> before posting a PR issue comment.</strong><br />GitHub requires <code>pull_requests: write</code> on fine-grained installation tokens to call <code>POST /issues/{pr}/comments</code> on a Pull Request; requesting <code>pull_requests: read</code> triggers <code>403 Resource not accessible by integration</code>.',
    'demo.promptText': '<strong>[P2] Symlink traversal when staging schemas inside an untrusted PR checkout.</strong><br />If a PR replaces <code>.pr-review/archify-schemas</code> with a symlink pointing outside the checkout, <code>copyFileSync</code> writes outside the workspace. Remove existing symlink entries before creating directories and staging files.',
    'sec.kicker': '// ZERO-TRUST SECURITY BOUNDARY',
    'sec.title': 'Strict privilege separation by construction.',
    'sec.desc': 'Untrusted PR code never touches your App private key, never runs in a shell, and never gets write access to repository contents.',
    'sec.colComponent': 'Component',
    'sec.colKey': 'App Private Key',
    'sec.colContents': 'contents Scope',
    'sec.colPR': 'pull_requests / issues',
    'sec.colExec': 'Execution Sandbox',
    'sec.inv1': '<code>.github/review-bot.yml</code> is always loaded from the PR\'s base SHA — a fork PR cannot disable verification, exclude sensitive paths, or inject custom prompt instructions.',
    'sec.inv2': 'The reviewer has no Bash tool and never executes project code. Diffs and commit logs are staged as local files inside the checkout with a stripped environment.',
    'sec.inv3': 'Diagram publishing mints separate <code>gitToken</code> (<code>contents: write</code>) and <code>commentToken</code> (<code>pull_requests: write</code>) tokens, refusing default branches or unmarked branches.',
    'deploy.kicker': '// DEPLOY IN 5 MINUTES',
    'deploy.title': 'Pick your topology. Copy your exact config.',
    'deploy.desc': 'Start with zero extra infrastructure inside Cloudflare Workers, or pair with a self-hosted runner for full-repo checkouts, adversarial verification, and SVG diagrams.',
    'deploy.providerLabel': '1. Provider Topology',
    'deploy.provCascadeDesc': 'Self-hosted first → GitHub Actions after 180s → in-Worker fallback.',
    'deploy.provSelfDesc': 'Outbound WebSocket, no public IP, full checkout + Claude Code.',
    'deploy.provWorkerDesc': 'Diff-only review via Vercel AI SDK (Anthropic / Gemini / OpenAI).',
    'deploy.featuresLabel': '2. Feature Switches',
    'deploy.optCheck': 'REQUEST_CHANGES / APPROVE gate',
    'deploy.optVerify': 'Adversarial second-pass verifier',
    'deploy.optDiagram': 'Orphan-branch SVG walkthrough',
  },
  zh: {
    'nav.highlights': '核心亮点',
    'nav.inspector': '效果预览',
    'nav.security': '安全边界',
    'nav.deploy': '快速部署',
    'hero.eyebrow': '自建 GITHUB APP · CLOUDFLARE WORKER + SQLITE DURABLE OBJECT',
    'hero.title': '自主可控的 PR 引擎。<br /><span class="accent">边缘调度、只读沙箱、对抗复核。</span>',
    'hero.sub': '以你自己的 GitHub App 身份运行开源 LLM 代码审查，零 SaaS 绑定。Cloudflare Worker + SQLite Durable Object 负责持久化任务状态机，灵活级联自建 Runner、GitHub Actions 与 Worker 内置多模型审查——原生输出可一键提交的 Suggestion、AI Agent 修复 Prompt 与私库安全的架构 SVG 图解。',
    'hero.ctaDeploy': '生成部署配置 →',
    'hero.ctaDemo': '查看真实审查输出',
    'hero.ctaDesign': '设计文档 ↗',
    'topo.modeSelf': '01 · 自建 WS Runner',
    'topo.modeCascade': '02 · 级联容灾切换',
    'topo.modeWorker': '03 · Worker 内置 AI SDK',
    'metric.m1Title': 'Runner 零私钥暴露',
    'metric.m1Desc': 'GitHub App 私钥永不离开 Cloudflare Worker，Runner 仅领取单仓 1 小时短时 token。',
    'metric.m2Title': '可组合调度 Provider',
    'metric.m2Desc': '自建出站 WebSocket、GitHub Actions、Worker 多模型可任意嵌套级联。',
    'metric.m3Title': '分钟级对账兜底',
    'metric.m3Desc': 'SQLite DO 投递去重、租约重试与每 15 分钟 Cron 对账，绝不漏审也不重复审。',
    'metric.m4Title': '全链路测试覆盖',
    'metric.m4Desc': '99 项单元测试 + 13 个真实 wrangler dev 端到端场景，覆盖假 GitHub、git 与权限边界。',
    'highlights.kicker': '// 核心工程架构',
    'highlights.title': '按生产级基础设施打磨，而不只是 Webhook 脚本。',
    'highlights.desc': '每一处设计都围绕高信噪比审查、纵深最小权限隔离，以及公有/私有仓库的长期稳定运行。',
    'f1.title': '边缘状态机与可组合级联调度',
    'f1.desc': 'Durable Object 内置 SQLite 持久化记录每个 PR Head 与命令任务。自建 Runner 通过出站 WebSocket 接入（无需公网 IP），离线或忙满超时自动降级到私有 GitHub Actions 或 Worker 内置 Vercel AI SDK 模型。',
    'f2.title': '独立只读对抗式复核（Verifier）',
    'f2.desc': '在评论发出前，可选启动独立的第二轮只读复核器，对着完整仓库代码尝试“证伪”初审结论——自动剔除误报、降级夸大严重度、剥离有瑕疵的 suggestion，超时自动安全回退。',
    'f3.title': '一键提交 Suggestion 与 AI Agent Prompt',
    'f3.desc': '局部明确修复直接生成单行或同 hunk 多行 GitHub committable suggestion（遇到 422 自动降级保底）；复杂跨文件问题自动附带折叠的 Prompt for AI agents，复制即可交给 Claude Code / Copilot 执行。',
    'f4.title': '私库安全的可视化 PR 架构图解',
    'f4.desc': '只读 Runner 本地通过 @webfuse/archify 渲染亮/暗双主题 SVG，由 Worker 严格净化后通过 Git Data API 原子提交到受保护的真孤儿分支（pr-review-bot-assets），在 PR 下维护单条粘性 <picture> 评论，零外部图床泄漏。',
    'f5.title': '多轮上下文记忆与 Thread 自动闭环',
    'f5.desc': '通过 GraphQL 自动拉取 PR 关联 Issue（closingIssuesReferences）理解需求背景；跨 push 追踪历史问题状态（fixed / still present / withdrawn）；作者回复 thread 后自动对照最新 HEAD 核实并 resolve。',
    'f6.title': 'Base 分支锁定配置与合并门禁',
    'f6.desc': '.github/review-bot.yml 严格从 PR 的 base commit 读取，防止不可信 PR 篡改规则或注入指令；支持无 ReDoS 顺序 path_filters、按目录生效的 path_instructions、CHECK=full 门禁以及 @bot pause|resume。',
    'inspector.kicker': '// 真实 PR 产物预览',
    'inspector.title': '看看它真正发到 PR 里的是什么。',
    'inspector.desc': '切换标签页查看 pr-review-bot 的真实输出形态：对抗复核后的可提交建议、AI Agent 修复提示词、私库亮/暗双主题 SVG 图解，以及自动核实并关闭的审查 Thread。',
    'tab.suggestion': '行内建议 + 对抗复核',
    'tab.prompt': 'AI Agent 修复 Prompt',
    'tab.diagram': '可视化 PR 图解（亮/暗）',
    'tab.thread': 'Thread 复核与自动关闭',
    'demo.suggText': '<strong>[P1] 细粒度 installation token 将 <code>pull_requests</code> 降权为 <code>read</code>，导致发表 PR 评论报 403。</strong><br />GitHub 要求调用 PR 的 <code>POST /issues/{pr}/comments</code> 时必须具备 <code>pull_requests: write</code>；仅传 <code>issues: write</code> + <code>pull_requests: read</code> 会触发 <code>403 Resource not accessible by integration</code>。',
    'demo.promptText': '<strong>[P2] 在不可信 PR checkout 中暂存 schema 文件时存在符号链接越界写入风险。</strong><br />若 PR 将 <code>.pr-review/archify-schemas</code> 替换为指向 checkout 外部的 symlink，<code>copyFileSync</code> 会写出工作区边界。需在建目录和拷贝前校验 <code>lstatSync</code> 并清除 symlink。',
    'sec.kicker': '// 纵深最小权限模型',
    'sec.title': '从架构层面锁死权限边界。',
    'sec.desc': '不可信的 PR 代码永远接触不到 App 私钥，永远没有 Shell 执行能力，也永远拿不到仓库写入权限。',
    'sec.colComponent': '组件',
    'sec.colKey': 'GitHub App 私钥',
    'sec.colContents': 'contents 权限',
    'sec.colPR': 'pull_requests / issues',
    'sec.colExec': '执行隔离与沙箱',
    'sec.inv1': '<code>.github/review-bot.yml</code> 始终从 PR 的 base commit SHA 读取——Fork PR 无法关闭复核、绕过路径过滤或注入恶意审查指令。',
    'sec.inv2': '审查模型无 Bash 工具、无法执行仓库代码；diff 与 commit 列表以只读文件放入 checkout，环境变量彻底裁剪，不暴露 <code>RUNNER_TOKEN</code>。',
    'sec.inv3': '图解发布拆分为最小权限双 token：<code>gitToken</code>（仅 <code>contents: write</code>）与 <code>commentToken</code>（仅 <code>pull_requests: write</code>），且拒绝写入默认分支或无哨兵标记分支。',
    'deploy.kicker': '// 5 分钟上线',
    'deploy.title': '选择你的部署拓扑，一键复制精确配置。',
    'deploy.desc': '可以从零额外机器的纯 Worker 模式起步，也可以接入自建 Runner 获得完整仓库上下文、对抗式复核与架构图解。',
    'deploy.providerLabel': '1. 选择执行拓扑',
    'deploy.provCascadeDesc': '优先自建 Runner → 超时 180 秒切 GitHub Actions → Worker 兜底。',
    'deploy.provSelfDesc': '出站 WebSocket 接入、无需公网端口，完整 checkout + Claude Code。',
    'deploy.provWorkerDesc': '纯 Cloudflare Worker 内置 Vercel AI SDK（Anthropic / Gemini / OpenAI）。',
    'deploy.featuresLabel': '2. 功能开关',
    'deploy.optCheck': '启用 REQUEST_CHANGES / APPROVE 门禁',
    'deploy.optVerify': '开启第二轮独立只读对抗复核',
    'deploy.optDiagram': '开启孤儿分支可视化 PR 图解',
  },
};

const TOPO_PRESETS = {
  'self-hosted': {
    status: 'ONLINE · WS CONNECTED',
    statusClass: 'ok',
    activeNodes: ['node-gh', 'node-hub', 'node-sh', 'node-out', 'node-sec'],
    dimNodes: ['node-ga', 'node-wk'],
    activeEdges: {
      'edge-wh-hub': 'active',
      'edge-hub-sh': 'active',
      'edge-sh-out': 'active-emerald',
      'edge-hub-out': 'active-emerald',
    },
    logs: {
      en: [
        ['14:00:27', 't-info', 'webhook pull_request.synchronize verified (HMAC-SHA256) → task #334 queued'],
        ['14:00:27', 't-info', 'minted runner token (contents: read, 1h) → pushed over WSS /connect'],
        ['14:01:12', 't-ok', 'claude-opus-5-5 read-only checkout + verifier pass complete (0 blocking)'],
        ['14:01:25', 't-ok', 'rendered 2 dual-theme SVGs → Worker committed pr-review-bot-assets & posted sticky comment'],
      ],
      zh: [
        ['14:00:27', 't-info', 'webhook pull_request.synchronize 验签通过 (HMAC-SHA256) → 任务 #334 入队'],
        ['14:00:27', 't-info', '签发单仓只读 token (contents: read, 1h) → 经 WSS /connect 推给自建 Runner'],
        ['14:01:12', 't-ok', '只读 checkout 审查 + 对抗复核完成（0 条阻塞问题）'],
        ['14:01:25', 't-ok', '本地渲染 2 张亮/暗 SVG → Worker 原子提交至 pr-review-bot-assets 并更新粘性评论'],
      ],
    },
  },
  cascade: {
    status: 'FAILOVER → GITHUB ACTIONS',
    statusClass: 'amber',
    activeNodes: ['node-gh', 'node-hub', 'node-ga', 'node-out', 'node-sec'],
    dimNodes: ['node-sh', 'node-wk'],
    amberNodes: ['node-ga'],
    activeEdges: {
      'edge-wh-hub': 'active',
      'edge-hub-ga': 'fallback',
      'edge-ga-out': 'active-emerald',
      'edge-hub-out': 'active-emerald',
    },
    logs: {
      en: [
        ['09:12:04', 't-warn', 'provider[0] self-hosted offline > 60s → cascade advancing to provider[1]'],
        ['09:12:05', 't-info', 'dispatched workflow_dispatch in private runner repo (attempt=1, lease=60m)'],
        ['09:12:21', 't-info', 'Actions claimed task #341 via RUNNER_TOKEN → received scoped read token'],
        ['09:13:49', 't-ok', 'review posted + Check run updated (SUCCESS); zero manual intervention'],
      ],
      zh: [
        ['09:12:04', 't-warn', 'provider[0] self-hosted 离线超过 60s → 级联调度自动切换到 provider[1]'],
        ['09:12:05', 't-info', '向私有 runner 仓库触发 workflow_dispatch（attempt=1，租约 60 分钟）'],
        ['09:12:21', 't-info', 'Actions 凭 RUNNER_TOKEN 认领任务 #341 → 领取单仓只读 token'],
        ['09:13:49', 't-ok', '审查与 Check 状态已回写（SUCCESS），全程无人工介入'],
      ],
    },
  },
  worker: {
    status: 'ZERO-INFRA · IN-WORKER',
    statusClass: 'cyan',
    activeNodes: ['node-gh', 'node-hub', 'node-wk', 'node-out', 'node-sec'],
    dimNodes: ['node-sh', 'node-ga'],
    activeEdges: {
      'edge-wh-hub': 'active',
      'edge-hub-wk': 'active',
      'edge-wk-out': 'active-emerald',
      'edge-hub-out': 'active-emerald',
    },
    logs: {
      en: [
        ['18:40:02', 't-info', 'provider=worker (google:gemini-2.5-flash) · fetched PR diff (42 KB)'],
        ['18:40:03', 't-info', 'loaded .github/review-bot.yml from base commit SHA & filtered lockfiles'],
        ['18:40:09', 't-ok', 'structured output parsed via Vercel AI SDK → 1 inline suggestion anchored'],
        ['18:40:10', 't-ok', 'review posted directly from Cloudflare edge in 8.1s (0 servers needed)'],
      ],
      zh: [
        ['18:40:02', 't-info', 'provider=worker (google:gemini-2.5-flash) · 直接拉取 PR diff (42 KB)'],
        ['18:40:03', 't-info', '从 base commit 读取 .github/review-bot.yml 并过滤 lockfile'],
        ['18:40:09', 't-ok', '通过 Vercel AI SDK 解析结构化结果 → 精准锚定 1 条行内建议'],
        ['18:40:10', 't-ok', 'Cloudflare 边缘节点 8.1s 直接完成审查发布（零额外服务器）'],
      ],
    },
  },
};

let currentLang = (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
let currentTopo = 'self-hosted';
let currentDiagramTheme = 'dark';
let currentProvider = 'cascade';

function applyLanguage(lang) {
  currentLang = lang;
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  const dict = I18N[lang];
  document.querySelectorAll('[data-i18n]').forEach(el => {
    const key = el.getAttribute('data-i18n');
    if (dict[key]) el.textContent = dict[key];
  });
  document.querySelectorAll('[data-i18n-html]').forEach(el => {
    const key = el.getAttribute('data-i18n-html');
    if (dict[key]) el.innerHTML = dict[key];
  });
  document.querySelectorAll('.lang-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.lang === lang);
  });
  renderTopology(currentTopo);
  renderDeploySnippets();
}

function renderTopology(mode) {
  currentTopo = mode;
  const preset = TOPO_PRESETS[mode];
  const statusEl = document.getElementById('topo-status');
  statusEl.textContent = preset.status;
  statusEl.className = `gh-pill ${preset.statusClass}`;

  document.querySelectorAll('.mode-pill').forEach(btn => {
    const active = btn.dataset.topo === mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  ['node-gh', 'node-hub', 'node-sh', 'node-ga', 'node-wk', 'node-out', 'node-sec'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.remove('active', 'active-emerald', 'active-amber', 'dimmed');
    if (preset.dimNodes.includes(id)) {
      el.classList.add('dimmed');
    } else if (id === 'node-out') {
      el.classList.add('active-emerald');
    } else if ((preset.amberNodes || []).includes(id)) {
      el.classList.add('active-amber');
    } else if (preset.activeNodes.includes(id)) {
      el.classList.add('active');
    }
  });

  ['edge-wh-hub', 'edge-hub-sh', 'edge-hub-ga', 'edge-hub-wk', 'edge-sh-out', 'edge-ga-out', 'edge-wk-out', 'edge-hub-out'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.remove('active', 'active-emerald', 'fallback');
    if (preset.activeEdges[id]) el.classList.add(preset.activeEdges[id]);
  });

  const logEl = document.getElementById('telemetry-log');
  const lines = preset.logs[currentLang] || preset.logs.en;
  logEl.innerHTML = lines
    .map(([ts, cls, msg]) => `<div class="telemetry-row"><span class="t-ts">${ts}</span><span class="${cls}">${msg}</span></div>`)
    .join('');
}

function renderDiagramPreview(theme) {
  currentDiagramTheme = theme;
  const canvas = document.getElementById('diagram-canvas');
  canvas.classList.toggle('theme-dark', theme === 'dark');
  canvas.classList.toggle('theme-light', theme === 'light');
  document.querySelectorAll('[data-dtheme]').forEach(b => {
    b.classList.toggle('active', b.dataset.dtheme === theme);
  });

  const dark = theme === 'dark';
  const c = dark
    ? {
        bg: '#090d14',
        box: '#111827',
        boxStroke: '#334155',
        accent: '#22d3ee',
        green: '#34d399',
        amber: '#f59e0b',
        text: '#f1f5f9',
        muted: '#94a3b8',
        line: '#475569',
        badgeBg: '#0f172a',
      }
    : {
        bg: '#f8fafc',
        box: '#ffffff',
        boxStroke: '#cbd5e1',
        accent: '#0284c7',
        green: '#059669',
        amber: '#d97706',
        text: '#0f172a',
        muted: '#475569',
        line: '#94a3b8',
        badgeBg: '#f1f5f9',
      };

  const svg = document.getElementById('archify-preview-svg');
  svg.innerHTML = `
    <rect width="860" height="250" rx="8" fill="${c.bg}" />
    <text x="24" y="28" fill="${c.muted}" font-family="JetBrains Mono, monospace" font-size="11">PR #20 · LEAST-PRIVILEGE TOKEN SPLIT (worker/src/assets.js)</text>

    <!-- Arrow marker -->
    <defs>
      <marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 0 1 L 10 5 L 0 9 z" fill="${c.accent}" />
      </marker>
      <marker id="arr-g" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 0 1 L 10 5 L 0 9 z" fill="${c.green}" />
      </marker>
    </defs>

    <!-- Node 1: publishDiagram -->
    <rect x="24" y="76" width="194" height="94" rx="10" fill="${c.box}" stroke="${c.accent}" stroke-width="1.6" />
    <text x="38" y="100" fill="${c.accent}" font-family="JetBrains Mono, monospace" font-size="10.5">WORKER ENTRY</text>
    <text x="38" y="122" fill="${c.text}" font-family="Inter, sans-serif" font-size="14.5" font-weight="600">publishDiagram()</text>
    <text x="38" y="143" fill="${c.muted}" font-family="JetBrains Mono, monospace" font-size="10.5">validates SVGs &amp; head</text>
    <text x="38" y="158" fill="${c.muted}" font-family="JetBrains Mono, monospace" font-size="10.5">rejects default branch</text>

    <!-- Upper branch: gitToken -->
    <path d="M 218 106 C 254 106, 256 72, 294 72" fill="none" stroke="${c.accent}" stroke-width="1.8" marker-end="url(#arr)" />
    <rect x="294" y="38" width="256" height="72" rx="10" fill="${c.box}" stroke="${c.amber}" stroke-width="1.5" />
    <text x="310" y="59" fill="${c.amber}" font-family="JetBrains Mono, monospace" font-size="10.5">TOKEN A · gitToken</text>
    <text x="310" y="79" fill="${c.text}" font-family="Inter, sans-serif" font-size="13.5" font-weight="600">commitOrphanAssets()</text>
    <text x="310" y="97" fill="${c.muted}" font-family="JetBrains Mono, monospace" font-size="10.5">contents: write · pr: read</text>

    <!-- Lower branch: commentToken -->
    <path d="M 218 142 C 254 142, 256 178, 294 178" fill="none" stroke="${c.green}" stroke-width="1.8" marker-end="url(#arr-g)" />
    <rect x="294" y="140" width="256" height="72" rx="10" fill="${c.box}" stroke="${c.green}" stroke-width="1.5" />
    <text x="310" y="161" fill="${c.green}" font-family="JetBrains Mono, monospace" font-size="10.5">TOKEN B · commentToken</text>
    <text x="310" y="181" fill="${c.text}" font-family="Inter, sans-serif" font-size="13.5" font-weight="600">upsertStickyComment()</text>
    <text x="310" y="199" fill="${c.muted}" font-family="JetBrains Mono, monospace" font-size="10.5">pull_requests: write · issues: write</text>

    <!-- Targets -->
    <path d="M 550 74 L 600 74" fill="none" stroke="${c.accent}" stroke-width="1.8" marker-end="url(#arr)" />
    <rect x="600" y="42" width="236" height="64" rx="10" fill="${c.badgeBg}" stroke="${c.boxStroke}" stroke-width="1.4" />
    <text x="616" y="65" fill="${c.text}" font-family="JetBrains Mono, monospace" font-size="12" font-weight="600">pr-review-bot-assets</text>
    <text x="616" y="86" fill="${c.muted}" font-family="JetBrains Mono, monospace" font-size="10.5">orphan · .pr-review-bot-assets</text>

    <path d="M 550 176 L 600 176" fill="none" stroke="${c.green}" stroke-width="1.8" marker-end="url(#arr-g)" />
    <rect x="600" y="144" width="236" height="64" rx="10" fill="${c.badgeBg}" stroke="${c.boxStroke}" stroke-width="1.4" />
    <text x="616" y="167" fill="${c.text}" font-family="JetBrains Mono, monospace" font-size="12" font-weight="600">Sticky PR Comment</text>
    <text x="616" y="188" fill="${c.green}" font-family="JetBrains Mono, monospace" font-size="10.5">201 Created · light/dark SVG</text>
  `;
}

function renderDeploySnippets() {
  const isWorkerOnly = currentProvider === 'worker';
  const checkFull = document.getElementById('opt-check').checked;
  const verifyInput = document.getElementById('opt-verify');
  const diagramInput = document.getElementById('opt-diagram');
  verifyInput.disabled = isWorkerOnly;
  diagramInput.disabled = isWorkerOnly;
  document.getElementById('row-verify')?.classList.toggle('disabled', isWorkerOnly);
  document.getElementById('row-diagram')?.classList.toggle('disabled', isWorkerOnly);
  document.querySelectorAll('[data-runner-only-note]').forEach(el => {
    el.hidden = !isWorkerOnly;
    el.textContent = currentLang === 'zh' ? '（仅 Runner 支持）' : '(runner only)';
  });

  const verifyOn = verifyInput.checked && !isWorkerOnly;
  const diagramOn = diagramInput.checked && !isWorkerOnly;

  let providerJson;
  if (currentProvider === 'cascade') {
    providerJson = JSON.stringify({
      type: 'cascade',
      after: 180,
      providers: [
        { type: 'self-hosted', offlineAfter: 60 },
        { type: 'github-actions', repo: 'you/pr-review-runner' },
        { type: 'worker', model: 'anthropic:claude-sonnet-5-5' },
      ],
    });
  } else if (currentProvider === 'self-hosted') {
    providerJson = JSON.stringify({ type: 'self-hosted' });
  } else {
    providerJson = JSON.stringify({
      type: 'worker',
      model: 'google:gemini-2.5-flash',
      maxConcurrency: 2,
      maxDiffKB: 300,
    });
  }

  const wranglerVars = {
    BOT_SLUG: 'my-review-bot',
    GITHUB_APP_ID: '123456',
    REVIEW_AUTHORS: 'your-github-login',
    CHECK: checkFull ? 'full' : 'info',
    PROVIDER: providerJson,
  };
  if (diagramOn && currentProvider !== 'worker') {
    wranglerVars.DIAGRAMS = 'on';
    wranglerVars.DIAGRAM_BRANCH = 'pr-review-bot-assets';
  }

  const secretLines = [
    'npx wrangler secret put GITHUB_WEBHOOK_SECRET',
    'npx wrangler secret put GITHUB_APP_PRIVATE_KEY < app.private-key.pem',
  ];
  if (currentProvider !== 'worker') secretLines.push('npx wrangler secret put RUNNER_TOKEN');
  if (currentProvider === 'worker') secretLines.push('npx wrangler secret put GOOGLE_GENERATIVE_AI_API_KEY');
  if (currentProvider === 'cascade') secretLines.push('npx wrangler secret put ANTHROPIC_API_KEY   # for Worker fallback');

  document.getElementById('code-wrangler').textContent =
    `"vars": ${JSON.stringify(wranglerVars, null, 2)}\n\n# Deploy Worker + set secrets once:\ncd worker && npx wrangler deploy\n${secretLines.join('\n')}`;

  const runnerBox = document.getElementById('box-runner');
  const runnerTitle = document.getElementById('runner-box-title');
  const runnerCode = document.getElementById('code-runner');

  if (currentProvider === 'worker') {
    runnerBox.style.display = 'none';
  } else {
    runnerBox.style.display = '';
    runnerTitle.textContent = currentLang === 'zh'
      ? '自建 Runner（Docker 一键启动）'
      : 'Self-Hosted Runner (Docker)';
    const envLines = [
      '  -e WORKER_URL=https://review-bot.example.com \\',
      '  -e RUNNER_TOKEN="$RUNNER_TOKEN" \\',
      '  -e BOT_SLUG=my-review-bot \\',
      '  -e ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" \\',
    ];
    if (verifyOn) envLines.push('  -e REVIEW_VERIFY=all \\');
    if (diagramOn) envLines.push('  -e REVIEW_DIAGRAM=auto \\');
    runnerCode.textContent =
      `docker build -t pr-review-bot .\ndocker run -d --restart unless-stopped \\\n${envLines.join('\n')}\n  pr-review-bot`;
  }

  const repoCfg = [
    'auto_review:',
    '  enabled: true',
    '  base_branches: ["main", "release/*"]',
    '  ignore_labels: ["wip", "no-review"]',
    '',
    'path_filters:',
    '  - "!**/package-lock.json"',
    '  - "!dist/**"',
    '',
    'path_instructions:',
    '  - path: "src/auth/**"',
    '    instructions: "Verify authorization and tenant isolation on every route."',
    '',
    `verify: ${verifyOn ? 'true' : 'false'}`,
    `diagram: ${diagramOn ? 'auto' : 'off'}`,
  ].join('\n');
  document.getElementById('code-repocfg').textContent = repoCfg;
}

// Event bindings
document.querySelectorAll('.lang-btn').forEach(btn => {
  btn.addEventListener('click', () => applyLanguage(btn.dataset.lang));
});

document.querySelectorAll('.mode-pill').forEach(btn => {
  btn.addEventListener('click', () => renderTopology(btn.dataset.topo));
});

document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab;
    document.querySelectorAll('.tab-btn').forEach(b => {
      const active = b.dataset.tab === target;
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('.tab-panel').forEach(p => {
      p.classList.toggle('active', p.id === `panel-${target}`);
    });
  });
});

document.querySelectorAll('[data-dtheme]').forEach(btn => {
  btn.addEventListener('click', () => renderDiagramPreview(btn.dataset.dtheme));
});

document.querySelectorAll('.provider-option').forEach(btn => {
  btn.addEventListener('click', () => {
    currentProvider = btn.dataset.prov;
    document.querySelectorAll('.provider-option').forEach(b => {
      b.classList.toggle('active', b.dataset.prov === currentProvider);
    });
    renderDeploySnippets();
  });
});

['opt-check', 'opt-verify', 'opt-diagram'].forEach(id => {
  document.getElementById(id).addEventListener('change', renderDeploySnippets);
});

document.querySelectorAll('.copy-btn').forEach(btn => {
  btn.addEventListener('click', async () => {
    const codeEl = document.getElementById(btn.dataset.copy);
    if (!codeEl) return;
    try {
      await navigator.clipboard.writeText(codeEl.textContent);
      const orig = btn.textContent;
      btn.textContent = currentLang === 'zh' ? '已复制 ✓' : 'Copied ✓';
      btn.classList.add('copied');
      setTimeout(() => {
        btn.textContent = orig;
        btn.classList.remove('copied');
      }, 1600);
    } catch {
      // Fallback for non-secure contexts
      const range = document.createRange();
      range.selectNodeContents(codeEl);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }
  });
});

// Initial render
applyLanguage(currentLang);
renderDiagramPreview(currentDiagramTheme);
