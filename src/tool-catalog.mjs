import { selectWithinBudget } from "./context-budget.mjs";
import { ORCHESTRATION_MODES } from "./agent-orchestration-router.mjs";
import { parseConnectorToolTarget, resolveConnectorToolPolicy } from "./policy.mjs";

const DEFAULT_TOOLS = [
  { name:"context_pin", namespace:"context", connector:"context", summary:"Pin key facts or discard an exploration before compaction.", keywords:["pin","discard","compaction","钉选","上下文","压缩"] },
  { name:"cross_project_memory", namespace:"memory", connector:"memory", summary:"[Cross-Project Memory] Search or share durable experience across authorized projects.", keywords:["cross-project","experience","跨项目","经验"] },
  { name:"refine_propose", namespace:"refine", connector:"refine", summary:"Propose an editable rule, skill, file, or safe config change for human review.", keywords:["propose","proposal","refine","rsi","self-improve","提案","建议","自进化","样板","改进"] },
  { name:"rsi_scan", namespace:"refine", connector:"refine", summary:"Scan telemetry friction clusters, approval hotspots, routing advice, memory drift, and post-apply proposal outcomes.", keywords:["rsi","friction","scan","audit","improve","evolution","自进化","摩擦","巡检","复盘","归因","退化"] },
  { name:"document_inspect", namespace:"document", connector:"document", summary:"Inspect structured office and data files (CSV, TSV, XLSX, DOCX, PPTX, PDF, JSONL, HTML, Markdown).", keywords:["document","doc","docx","pdf","excel","xlsx","csv","tsv","pptx","slide","table","spreadsheet","report","文档","表格","数据","幻灯片","论文","报表","解析"] },
  { name:"document_query", namespace:"document", connector:"document", summary:"Filter, group, aggregate (count/sum/avg/min/max), and sort rows in CSV/TSV/XLSX/JSONL files.", keywords:["query","csv","xlsx","table","data","aggregate","stats","group","filter","sql","数据分析","表格查询","统计","聚合","筛选"] },
  { name:"wiki_search", namespace:"wiki", connector:"doc-wiki", summary:"[Workspace DocWiki] Search workspace Markdown documentation with CJK and [[wikilink]] support.", keywords:["wiki","docs","knowledge","notes","markdown","文档库","知识库","笔记","双链","检索"] },
  { name:"wiki_graph", namespace:"wiki", connector:"doc-wiki", summary:"[Workspace DocWiki] Traverse multi-hop [[wikilink]] relationships across workspace documents.", keywords:["wiki","graph","wikilink","knowledge","图谱","关联","知识图谱"] },
  { name:"wiki_ingest", namespace:"wiki", connector:"doc-wiki", summary:"[Workspace DocWiki] Rebuild the workspace Markdown document wiki index in runtime storage.", keywords:["wiki","ingest","reindex","rebuild","知识库重建","索引"] },
  { name:"skill_search", namespace:"skills", connector:"skills", summary:"Search reusable procedural skills (SKILL.md) across user and project skill libraries.", keywords:["skill","playbook","sop","workflow","技能","经验","流程"] },
  { name:"skill_list", namespace:"skills", connector:"skills", summary:"List installed procedural skills and triggers.", keywords:["skill","list","技能列表"] },
  { name:"skill_learn", namespace:"skills", connector:"skills", summary:"Create or update a reusable procedural skill through the guarded review lifecycle.", keywords:["skill","learn","teach","沉淀技能","经验沉淀","学习"] },
  { name:"skill_install", namespace:"skills", connector:"skills", summary:"Install a procedural skill from GitHub with versioned rollback.", keywords:["skill","install","github","安装技能"] },
  { name:"ask_user", namespace:"interaction", connector:"ui", summary:"Ask the user a focused decision or clarification question with structured options.", keywords:["ask","clarify","question","confirm","询问","确认","决策"] },
  { name:"schedule_manage", namespace:"automation", connector:"automation", summary:"List or request individual approval to change a scheduled task.", keywords:["cron","schedule","automation","定时","计划任务","自动化"] },
  { name:"notify_user", namespace:"automation", connector:"automation", summary:"Notify the user through existing channels.", keywords:["notify","notification","通知","提醒"] },
  { name:"personal_profile", namespace:"personal", connector:"personal-assistant", summary:"[Personal Home] Read or update user profile, timezone, quiet hours, digest times, and node privacy role.", keywords:["profile","personal","timezone","quiet","preference","个人画像","偏好","作息","免打扰","主节点"] },
  { name:"personal_todo", namespace:"personal", connector:"personal-assistant", summary:"[Personal Home] Manage cross-session personal todos and long-lived follow-ups outside Git projects.", keywords:["personal","todo","followup","follow-up","task","待办","跟进","个人事项","个人待办"] },
  { name:"reminder_manage", namespace:"personal", connector:"personal-assistant", summary:"[Personal Home] Create, snooze, ack, or cancel zero-LLM deterministic reminders (in/at/cron/every).", keywords:["reminder","alarm","snooze","timer","提醒","闹钟","喝水","推迟","准点提醒"] },
  { name:"inbox_query", namespace:"personal", connector:"personal-assistant", summary:"[Personal Home] Query or mark read items in the unified Personal Assistant inbox (reminders, digests, alerts).", keywords:["inbox","digest","briefing","alerts","收件箱","简报","早报","晚报","消息汇总"] },
  { name:"mail_connector", namespace:"personal", connector:"mail", summary:"[Personal Home] Read, search, draft, or (with explicit approval) send email via QQ Mail / IMAP+SMTP.", keywords:["mail","email","qq","imap","smtp","inbox","邮件","邮箱","qq邮箱","发邮件","草稿"] },
  { name:"notes_vault", namespace:"personal", connector:"notes", summary:"[Personal Home] Search, read, and write local Obsidian / Markdown vault notes and daily notes.", keywords:["notes","obsidian","vault","markdown","daily","笔记","日记","知识库","双链"] },
  { name:"watcher_manage", namespace:"personal", connector:"watcher", summary:"[Personal Home] Manage zero-LLM HTTP/RSS/directory change watchers with SSRF protection.", keywords:["watcher","monitor","rss","feed","release","监控","订阅","更新提醒","目录变化"] },
  { name:"personal_digest", namespace:"personal", connector:"personal-assistant", summary:"[Personal Home] Generate structured Morning Briefing or Evening Review across todos, reminders, watchers, and mail.", keywords:["digest","briefing","morning","evening","summary","早报","晨报","晚报","复盘","每日简报"] },
  { name:"file_organizer", namespace:"personal", connector:"file-organizer", summary:"[Personal Home] Plan, apply, and conflict-safe undo local folder organization with sha256 undo-log.", keywords:["organize","downloads","folder","sort","undo","整理","下载目录","归类","文件整理","回滚"] },
  { name:"desktop_sense", namespace:"personal", connector:"desktop-sense", summary:"[Personal Home] Opt-in local clipboard read or scoped window screenshot (always asks for explicit approval).", keywords:["clipboard","screenshot","window","screen","剪贴板","截屏","窗口截图","桌面感知"] },
  { name:"ecosystem_catalog", namespace:"personal", connector:"ecosystem", summary:"[Ecosystem] Browse 10 IM channels, 17 mail presets, 22+ consumer apps & install Muse-style MCP connectors.", keywords:["catalog","ecosystem","mcp","wecom","qqbot","wechat","slack","whatsapp","line","企业微信","微信","qq机器人","连接器","生态市场"] },
  { name:"app_connector", namespace:"personal", connector:"ecosystem", summary:"[Ecosystem] Query or update Amap maps/weather/route, Dida365/TickTick, Yuque, Notion, Todoist, CalDAV/Google Calendar, and Home Assistant.", keywords:["amap","dida365","ticktick","yuque","notion","todoist","caldav","calendar","icloud","home_assistant","高德","天气","路线","滴答清单","语雀","日历","智能家居"] },
  { name:"consumer_app_handoff", namespace:"personal", connector:"ecosystem", summary:"[Ecosystem] Build safe deep-link handoff & governed browser recipe for Meituan, Dianping, Eleme, Didi, 12306, Ctrip, Taobao, JD, XHS, Bilibili, Alipay, Uber, Spotify.", keywords:["meituan","dianping","eleme","didi","12306","ctrip","taobao","jd","pdd","alipay","xiaohongshu","bilibili","uber","spotify","美团","外卖","大众点评","饿了么","滴滴","打车","高铁","携程","淘宝","京东","小红书","b站","支付宝"] },
  { name:"mail_accounts", namespace:"personal", connector:"mail", summary:"[Ecosystem] Manage multiple CN & global mail accounts (QQ/163/126/Aliyun/Gmail/Outlook/iCloud) and query unified inbox.", keywords:["163","126","gmail","outlook","icloud","fastmail","mail","multi-mail","网易邮箱","多邮箱","统一收件箱"] },
  { name: "code_graph_query", namespace: "code_graph", connector: "code_graph", summary: "Trace symbol callers, callees, importers and impact across files.", keywords: ["impact","dead_code","callers","callees","importers","refactor","truncat","调用链","影响面","跨文件","重构","大文件","截断","死代码"] },
  { name: "code_graph_rebuild", namespace: "code_graph", connector: "code_graph", summary: "Rebuild the project code graph.", keywords: ["reindex","rebuild","重建索引","更新图谱"] },
  { name: "ast_inspect", namespace: "ast", connector: "ast", summary: "Locate JavaScript and TypeScript symbols and references.", keywords: ["symbol","refactor","rename","truncat","重构","定位","符号","跨文件","截断","大文件"] },
  { name: "ast_rename", namespace: "ast", connector: "ast", summary: "Preview or apply a symbol rename across files.", keywords: ["refactor","rename","重命名","重构","跨文件"] },
  { name: "checkpoint_diff", namespace: "checkpoint", connector: "checkpoint", summary: "Show the current session's changes and diff.", keywords: ["diff","changes","改动","差异","检查点"] },
  { name: "checkpoint_undo", namespace: "checkpoint", connector: "checkpoint", summary: "Preview or undo one file edited by this session.", keywords: ["undo","rollback","revert","撤销","回滚","还原"] },
  { name: "browser_action", namespace: "browser", connector: "browser",
    summary: "Inspect page layout, rendered DOM, collapsible regions, screenshots and browser diagnostics.",
    keywords: ["browser", "ui", "css", "style", "layout", "visual", "render", "preview", "screenshot", "snapshot",
      "dom", "collapsible", "details", "aria-expanded", "界面", "样式", "排版", "预览", "截图", "视觉", "折叠", "展开", "前端"] },
  { name: "read", namespace: "workspace", connector: "filesystem", summary: "Read a text file inside the current workspace.", keywords: ["read", "file", "文件", "查看"] },
  { name: "write", namespace: "workspace", connector: "filesystem", summary: "Create or replace a workspace file.", keywords: ["write", "create", "file", "写入", "创建"] },
  { name: "edit", namespace: "workspace", connector: "filesystem", summary: "Apply a targeted edit to a workspace file.", keywords: ["edit", "patch", "modify", "修改", "编辑"] },
  { name: "multi_edit", namespace: "workspace", connector: "filesystem", summary: "Atomically apply multiple non-overlapping targeted edits to workspace files.", keywords: ["multi_edit", "edit", "patch", "atomic", "批量编辑", "原子修改"] },
  { name: "grep", namespace: "workspace", connector: "filesystem", summary: "Search workspace file contents with literal or regex patterns.", keywords: ["grep", "search", "regex", "ripgrep", "文本搜索", "代码查找"] },
  { name: "grep_batch", namespace: "workspace", connector: "filesystem", summary: "Run multiple governed read-only content grep queries across the workspace in one pass.", keywords: ["grep_batch", "batch", "grep", "search", "multi", "批量搜索", "多关键词", "代码检索"] },
  { name: "find", namespace: "workspace", connector: "filesystem", summary: "Find workspace files matching glob patterns.", keywords: ["find", "glob", "files", "path", "文件查找"] },
  { name: "ls", namespace: "workspace", connector: "filesystem", summary: "List files and directories inside the current workspace.", keywords: ["ls", "list", "directory", "folder", "目录列表"] },
  { name: "bash", namespace: "execution", connector: "shell", summary: "Run a shell command in the current workspace.", keywords: ["shell", "command", "terminal", "命令", "执行"] },
  { name: "lsp_query", namespace: "code-intelligence", connector: "lsp-adapter", summary: "Query persistent LSP session for definition, references, hover, symbols, or diagnostics.", keywords: ["lsp", "lsp_query", "definition", "references", "hover", "symbols", "diagnostics", "跳转", "引用"] },
  { name: "todo_write", namespace: "tasks", connector: "task-graph", summary: "[Session Task Graph] Create or replace structured in-session checklist items with dependencies.", keywords: ["todo", "todo_write", "checklist", "plan", "待办", "任务清单"] },
  { name: "task_update", namespace: "tasks", connector: "task-graph", summary: "[Session Task Graph] Atomically update an in-session task item status, dependencies, owner, or completion evidence.", keywords: ["task", "task_update", "progress", "blocked", "任务更新"] },
  { name: "task_list", namespace: "tasks", connector: "task-graph", summary: "[Session Task Graph] Query the in-session task graph filtered by status, owner, or readiness.", keywords: ["task", "task_list", "todos", "status", "任务列表"] },
  { name: "goal_status", namespace: "goal", connector: "goal-state", summary: "[Persistent Goal] Inspect active cross-session project goals, milestones, and progress.", keywords: ["goal", "goal_status", "milestone", "objective", "target", "长期目标", "目标状态", "里程碑"] },
  { name: "goal_manage", namespace: "goal", connector: "goal-state", summary: "[Persistent Goal] Create, update, advance milestones, or close a persistent project goal.", keywords: ["goal", "goal_manage", "milestone", "objective", "create", "complete", "目标管理", "设置目标", "推进里程碑"] },
  { name: "subagent_schedule", namespace: "subagent", connector: "subagent-runtime", summary: "[Ephemeral Subagent] Schedule a DAG of isolated in-session subagents with automatic upstream result handoff (no shared board).", keywords: ["subagent", "subagent_schedule", "dag", "parallel", "delegate", "pipeline", "子代理", "并行编排", "委派"] },
  { name: "subagent_spawn", namespace: "subagent", connector: "subagent-runtime", summary: "[Ephemeral Subagent] Spawn a single isolated in-session subagent with optional worktree, role, and dependencies (no shared board).", keywords: ["subagent", "subagent_spawn", "spawn", "delegate", "background", "子代理", "派生"] },
  { name: "subagent_wait", namespace: "subagent", connector: "subagent-runtime", summary: "[Ephemeral Subagent] Wait for one or more in-session subagents to settle with optional timeoutMs and abort support.", keywords: ["subagent", "subagent_wait", "wait", "collect", "join", "子代理", "等待结果"] },
  { name: "subagent_check", namespace: "subagent", connector: "subagent-runtime", summary: "[Ephemeral Subagent] Non-blocking progress and status peek for a running or settled in-session subagent.", keywords: ["subagent", "subagent_check", "check", "poll", "progress", "子代理", "进度检查"] },
  { name: "swarm", namespace: "swarm", connector: "swarm-runtime", summary: "[Collaborative Swarm] Coordinate a single-task named worker team via shared message board, isolated worktrees, and model switching.", keywords: ["swarm", "worker", "multi-agent", "worktree", "协作", "多智能体"] },
  { name: "post_message", namespace: "swarm", connector: "swarm-runtime", summary: "[Collaborative Swarm] Post a message onto the shared swarm board and wake @mentioned workers.", keywords: ["swarm", "post", "message", "board", "reply", "mention", "公告板", "消息板", "回报"] },
  { name: "read_board", namespace: "swarm", connector: "swarm-runtime", summary: "[Collaborative Swarm] Read swarm message board entries oldest first (supports since cursor or seqs).", keywords: ["swarm", "read", "board", "messages", "reply", "replies", "公告板", "消息板"] },
  { name: "swarm_wait", namespace: "swarm", connector: "swarm-runtime", summary: "[Collaborative Swarm] Park cleanly at zero tokens until a matching swarm board message or worker reply arrives.", keywords: ["swarm", "wait", "swarm_wait", "board", "reply", "replies", "等待", "唤醒"] },
  { name: "companion_create_teammate", namespace: "companion", connector: "companion-runtime", summary: "[Persistent Companion] Create or update a cross-session persistent AI teammate with its own persona, workspace, and optional model.", keywords: ["companion", "teammate", "persistent", "persona", "跨会话", "持久队友", "常驻队友"] },
  { name: "companion_submit_task", namespace: "companion", connector: "companion-runtime", summary: "[Persistent Companion] Queue an asynchronous task for a cross-session persistent AI teammate in its dedicated workspace.", keywords: ["companion", "teammate", "persistent", "inbox", "routine", "跨会话", "持久队友", "异步队列"] },
  { name: "web_search", namespace: "web", connector: "web-crawler", summary: "Search the web via multi-engine zero-config cascade (DuckDuckGo/Bing/Wikipedia/API) with optional top-page extraction.", keywords: ["web", "search", "internet", "query", "research", "google", "bing", "duckduckgo", "联网", "搜索", "查询", "调研"] },
  { name: "web_crawl", namespace: "web", connector: "web-crawler", summary: "Fetch public HTTP/HTTPS pages (single or batch URLs) as structured Markdown with proxy/TUN and SSRF checks.", keywords: ["web", "http", "https", "url", "fetch", "scrape", "read", "markdown", "docs", "网页", "抓取", "正文"] },
  { name: "memory", namespace: "memory", connector: "memory-mcp", summary: "[Project Memory] View, create, replace, insert, delete, or rename durable cross-session project memory files (MEMORY.md, notes/, wiki/).", keywords: ["memory", "view", "create", "notes", "wiki", "search", "记忆", "笔记", "搜索"] },
  { name: "settings_panel", namespace: "settings", connector: "settings-panel", summary: "Inspect effective Equaxis and Pi settings across 7 sections and 4 configuration layers.", keywords: ["settings", "settings_panel", "config", "panel", "设置", "配置", "面板"] },
  { name: "advisor_consult", namespace: "advisor", connector: "mcp-bridge", summary: "Prepare a redacted recommendation-only advisor request for risky decisions.", keywords: ["advisor", "review", "recommend", "risk", "建议", "审查"] },
  { name: "lsp_probe", namespace: "protocol", connector: "lsp-adapter", summary: "Run an LSP initialize/definition/diagnostics probe using memory or a configured stdio server.", keywords: ["lsp", "language", "definition", "diagnostics", "语言服务器"] },
  { name: "dap_probe", namespace: "protocol", connector: "dap-adapter", summary: "Launch or attach through DAP and inspect breakpoints, threads, stacks, scopes, variables, and session state.", keywords: ["dap", "debug", "breakpoint", "stack", "调试"] }
];

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

const tokenize = (value) => {
  const base = String(value ?? "").toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter(Boolean);
  const out = [];
  for (const part of base) {
    if (CJK_RE.test(part)) {
      const segs = part.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu) ?? [part];
      for (const seg of segs) {
        out.push(seg);
        if (CJK_RE.test(seg) && seg.length >= 2) {
          const chars = [...seg];
          for (let i = 0; i < chars.length - 1; i += 1) out.push(chars[i] + chars[i + 1]);
        }
      }
    } else {
      out.push(part);
    }
  }
  return [...new Set(out)];
};

export function scoreScenarioBoost(tool, query, tokens) {
  if (tokens.includes(tool.name)) return 40;
  const graph = tool.name === "code_graph_query";
  const inspect = tool.name === "ast_inspect";
  if (graph && /callers|callees|importers|impact|dead_code|调用链|影响面|死代码/.test(query)) return 4;
  if (/rename|refactor|重命名|重构/.test(query)) {
    if (tool.name === "ast_rename") return 4;
    if (inspect || graph) return 3;
  }
  if (/truncat|large file|cross.file|大文件|截断|跨文件|符号定位/.test(query)) return graph ? 5 : inspect ? 2 : 0;
  if (/csv|tsv|xlsx|excel|docx|pptx|pdf|spreadsheet|表格|数据|幻灯片|报表|论文/.test(query)) {
    if (tool.name === "document_inspect" || tool.name === "document_query") return 4;
  }
  if (/rsi|friction|self-improve|evolve|自进化|摩擦|复盘|改进提案|退化/.test(query)) {
    if (tool.name === "rsi_scan" || tool.name === "refine_propose") return 4;
  }
  if (/wiki|knowledge|知识库|双链|文档库/.test(query)) {
    if (tool.name === "wiki_search" || tool.name === "wiki_graph") return 4;
  }
  if (/goal|milestone|长期目标|里程碑|阻塞门/.test(query)) {
    if (tool.name === "goal_status" || tool.name === "goal_manage") return 4;
  }
  if (/web|internet|online|fetch|url|http|联网|网页|抓取|搜索/.test(query)) {
    if (tool.name === "web_search" || tool.name === "web_crawl") return 4;
  }
  if (/todo|checklist|task|待办|任务清单|任务列表/.test(query)) {
    if (tool.name === "todo_write" || tool.name === "task_update" || tool.name === "task_list" || tool.name === "personal_todo") return 4;
  }
  if (/reminder|alarm|snooze|提醒|闹钟|推迟/.test(query)) {
    if (tool.name === "reminder_manage") return 5;
  }
  if (/inbox|digest|brief|收件箱|简报|早报|晚报/.test(query)) {
    if (tool.name === "inbox_query" || tool.name === "personal_digest") return 5;
  }
  if (/mail|email|qq|imap|smtp|邮件|邮箱/.test(query)) {
    if (tool.name === "mail_connector") return 5;
  }
  if (/obsidian|vault|note|笔记|日记/.test(query)) {
    if (tool.name === "notes_vault") return 5;
  }
  if (/watcher|rss|monitor|监控|订阅/.test(query)) {
    if (tool.name === "watcher_manage") return 5;
  }
  if (/organize|sort|download|整理|归类|文件整理/.test(query)) {
    if (tool.name === "file_organizer") return 5;
  }
  if (
    /clipboard|剪贴板|截屏|窗口截图|桌面截图|桌面感知|(?:desktop|window|os)\s*screenshot|screen\s*capture/.test(query)
  ) {
    if (tool.name === "desktop_sense") return 5;
  }
  if (/美团|外卖|大众点评|饿了么|滴滴|打车|12306|携程|淘宝|京东|小红书|b站|meituan|dianping|taobao|uber|spotify/.test(query)) {
    if (tool.name === "consumer_app_handoff") return 6;
  }
  if (/高德|滴答|语雀|notion|todoist|caldav|日历|智能家居|amap|dida365|yuque|calendar|home.?assistant/.test(query)) {
    if (tool.name === "app_connector") return 5;
  }
  if (/163|126|gmail|outlook|icloud|多邮箱|统一收件箱/.test(query)) {
    if (tool.name === "mail_accounts" || tool.name === "mail_connector") return 5;
  }
  if (/生态|接入|连接器|企业微信|微信|qq机器人|slack|whatsapp|catalog/.test(query)) {
    if (tool.name === "ecosystem_catalog") return 5;
  }
  if (/profile|personal|quiet|作息|个人画像|免打扰/.test(query)) {
    if (tool.name === "personal_profile") return 4;
  }
  if (/memory|remember|记忆|记住|偏好/.test(query)) {
    if (tool.name === "memory") return 4;
  }
  if (/settings|config|设置|配置/.test(query)) {
    if (tool.name === "settings_panel") return 4;
  }
  return 0;
}

const GENERIC_VERB_TOKENS = new Set(["search", "list", "query", "get", "check", "run", "read", "write", "update", "status", "manage"]);

function scoreTool(tool, queryTokens) {
  const nameTokens = tokenize(tool.name.replaceAll("_", " "));
  const searchable = [
    ...nameTokens,
    ...tokenize(tool.namespace),
    ...tokenize(tool.connector),
    ...tokenize(tool.server),
    ...tool.keywords.flatMap(tokenize),
    ...tokenize(tool.summary)
  ];
  let score = 0;
  for (const token of queryTokens) {
    if (nameTokens.includes(token)) score += GENERIC_VERB_TOKENS.has(token) ? 2 : 5;
    else if (searchable.includes(token)) score += 2;
    else if (
      searchable.some(
        (candidate) =>
          candidate.length >= 2 &&
          token.length >= 2 &&
          (candidate.includes(token) || token.includes(candidate))
      )
    ) score += 1;
  }
  return score;
}

const COMMON_TOOL_NAMES = new Set([
  "read", "write", "edit", "multi_edit", "bash", "grep", "find", "ls", "glob",
  "memory", "todo_write", "task_update", "task_list", "web_search", "web_crawl"
]);

/**
 * 规范化工具目录条目，补充可选的 `server` 与 `connector` 元数据。
 *
 * @param {any} entry
 */
function normalizeCatalogEntry(entry) {
  const parsed = parseConnectorToolTarget(entry?.name);
  const explicitServer = typeof entry?.server === "string" && entry.server.trim() ? entry.server.trim() : undefined;
  const server = explicitServer ?? parsed.server ?? undefined;
  const explicitConnector =
    typeof entry?.connector === "string" && entry.connector.trim() ? entry.connector.trim() : undefined;
  const connector = explicitConnector ?? server ?? undefined;
  return {
    ...entry,
    keywords: Array.isArray(entry?.keywords) ? [...entry.keywords] : [],
    ...(connector ? { connector } : {}),
    ...(server ? { server } : {})
  };
}

/**
 * 结合工具条目显式声明的 `server` / `connector` 元数据解析其最终权限策略。
 *
 * @param {{ name: string; connector?: string; server?: string }} tool
 * @param {unknown} policies
 */
export function resolveCatalogEntryPolicy(tool, policies) {
  const direct = resolveConnectorToolPolicy(tool?.name, policies);
  if (direct.matched && direct.scope === "tool") {
    return direct;
  }

  const parsed = parseConnectorToolTarget(tool?.name);
  if (!parsed.server) {
    if (tool?.server) {
      const byServer = resolveConnectorToolPolicy(`${tool.server}:${tool.name}`, policies);
      if (byServer.matched) return byServer;
    }
    if (tool?.connector && tool.connector !== tool.server) {
      const byConnector = resolveConnectorToolPolicy(`${tool.connector}:${tool.name}`, policies);
      if (byConnector.matched) return byConnector;
    }
  }

  return direct;
}

/**
 * 为工具目录条目附加策略匹配结果（默认策略为 `"allow"`）。
 *
 * @param {any} tool
 * @param {unknown} policies
 * @param {{ defaultPolicy?: "allow" | "ask" | "block" }} [options]
 */
export function annotateCatalogEntryPolicy(tool, policies, options = {}) {
  const defaultPolicy = options.defaultPolicy ?? "allow";
  const resolved = resolveCatalogEntryPolicy(tool, policies);
  const effectivePolicy = resolved.matched && resolved.policy ? resolved.policy : defaultPolicy;
  return {
    ...tool,
    keywords: Array.isArray(tool?.keywords) ? [...tool.keywords] : [],
    policy: effectivePolicy,
    policyMatched: Boolean(resolved.matched),
    policyScope: resolved.matched ? (resolved.scope ?? "category") : "default",
    matchedRule: resolved.matched ? (resolved.matchedRule ?? null) : null,
    policyConnector: resolved.matched
      ? (resolved.connector ?? tool?.connector ?? tool?.server ?? null)
      : (tool?.connector ?? tool?.server ?? null)
  };
}

export function createToolCatalog(entries = DEFAULT_TOOLS) {
  const tools = entries.map(normalizeCatalogEntry);
  const common = tools.filter((tool) => COMMON_TOOL_NAMES.has(tool.name));
  const tail = tools.filter((tool) => !COMMON_TOOL_NAMES.has(tool.name));

  /**
   * 为目录内所有工具附加策略判定标记。
   *
   * @param {unknown} policies
   * @param {{ defaultPolicy?: "allow" | "ask" | "block" }} [options]
   */
  const annotatePolicy = (policies, options = {}) =>
    tools.map((tool) => annotateCatalogEntryPolicy(tool, policies, options));

  /**
   * 按连接器/工具级权限策略过滤可用工具目录（默认剔除 `block` 工具）。
   *
   * @param {unknown} policies
   * @param {{
   *   defaultPolicy?: "allow" | "ask" | "block";
   *   excludeBlocked?: boolean;
   *   includeAsk?: boolean;
   *   allowedDecisions?: Array<"allow" | "ask" | "block">;
   * }} [options]
   */
  const filterByPolicy = (policies, options = {}) => {
    const excludeBlocked = options.excludeBlocked !== false;
    const includeAsk = options.includeAsk !== false;
    const allowedSet = Array.isArray(options.allowedDecisions)
      ? new Set(options.allowedDecisions)
      : null;

    return annotatePolicy(policies, options).filter((entry) => {
      if (allowedSet) return allowedSet.has(entry.policy);
      if (excludeBlocked && entry.policy === "block") return false;
      if (!includeAsk && entry.policy === "ask") return false;
      return true;
    });
  };

  return Object.freeze({
    size: tools.length,
    namespaces: [...new Set(tools.map((tool) => tool.namespace))].sort(),
    list() {
      return tools.map((tool) => ({ ...tool, keywords: [...tool.keywords] }));
    },
    /**
     * Progressive disclosure (DSH ToolSearch): context gets full descriptions
     * for the common tools and a name-only tail, so long-tail tool schemas do
     * not consume the whole prompt budget. The tail can be expanded via search.
     */
    contextPreview() {
      const toolNames = new Set(tools.map((tool) => tool.name));
      const pickPresent = (names) => names.filter((name) => toolNames.has(name));

      const orchestration = Object.values(ORCHESTRATION_MODES)
        .map((meta) => ({
          mode: meta.mode,
          name: meta.name,
          lifecycle: meta.lifecycle,
          scope: meta.scope,
          sharedBoard: meta.sharedBoard,
          supportsWorktree: meta.supportsWorktree,
          crossSession: meta.crossSession,
          defaultTool: meta.defaultTool,
          tools: pickPresent(meta.primaryTools),
          summary: meta.summary
        }))
        .filter((entry) => entry.tools.length > 0);

      const knowledge = [
        {
          source: "memory",
          name: "Project Memory",
          scope: "cross-session durable notes & memory wiki (~/.equaxis/projects/<slug>/memory/)",
          tools: pickPresent(["memory", "cross_project_memory"]),
          summary:
            "Manage durable cross-session facts, preferences, feedback, and project memory wiki entries."
        },
        {
          source: "doc_wiki",
          name: "Workspace DocWiki",
          scope: "workspace Markdown documentation & [[wikilink]] graph (runtime-indexed, zero workspace pollution)",
          tools: pickPresent(["wiki_search", "wiki_graph", "wiki_ingest"]),
          summary:
            "Search and traverse workspace Markdown documentation and [[wikilink]] relationships."
        }
      ].filter((entry) => entry.tools.length > 0);

      const tasks = [
        {
          layer: "task_graph",
          name: "Session Task Graph",
          scope: "in-session DAG checklist & workflow pipeline progress",
          tools: pickPresent(["todo_write", "task_update", "task_list"])
        },
        {
          layer: "goal",
          name: "Persistent Goal",
          scope: "cross-session project milestones & gates",
          tools: pickPresent(["goal_status", "goal_manage"])
        },
        {
          layer: "scheduled",
          name: "Scheduled Tasks",
          scope: "cron-driven isolated worktree governance tasks",
          tools: pickPresent(["schedule_manage"])
        }
      ].filter((entry) => entry.tools.length > 0);

      return {
        common: common.map((tool) => ({ name: tool.name, namespace: tool.namespace, summary: tool.summary })),
        tail: tail.map((tool) => tool.name),
        total: tools.length,
        roleGuides: {
          orchestration,
          knowledge,
          tasks
        }
      };
    },
    annotatePolicy,
    filterByPolicy,
    resolvePolicy(toolName, policies) {
      const target = tools.find((item) => item.name === toolName);
      return target
        ? resolveCatalogEntryPolicy(target, policies)
        : resolveConnectorToolPolicy(toolName, policies);
    },
    search(query, options = {}) {
      const limit = Math.min(10, Math.max(1, Number(options.limit ?? 5)));
      const namespace = options.namespace ? String(options.namespace).toLowerCase() : null;
      const policies = options.policies ?? options.connectorPolicies;
      const excludeBlocked = options.excludeBlocked !== false;
      const queryTokens = tokenize(query);
      const ranked = tools
        .filter((tool) => !namespace || tool.namespace === namespace)
        .map((tool) => {
          const annotated = policies ? annotateCatalogEntryPolicy(tool, policies, options) : null;
          return { tool, annotated, score: scoreTool(tool, queryTokens) + scoreScenarioBoost(tool, String(query).toLowerCase(), queryTokens) };
        })
        .filter(({ annotated, score }) => {
          if (annotated && excludeBlocked && annotated.policy === "block") return false;
          return score > 0 || queryTokens.length === 0;
        })
        .sort((left, right) => right.score - left.score || left.tool.name.localeCompare(right.tool.name))
        .slice(0, limit)
        .map(({ tool, annotated, score }) => ({
          name: tool.name,
          namespace: tool.namespace,
          summary: tool.summary,
          score,
          ...(tool.connector ? { connector: tool.connector } : {}),
          ...(tool.server ? { server: tool.server } : {}),
          ...(annotated
            ? {
                policy: annotated.policy,
                policyScope: annotated.policyScope,
                matchedRule: annotated.matchedRule
              }
            : {})
        }));
      if (!options.maxTokens) return ranked;
      return selectWithinBudget(ranked, { maxTokens: options.maxTokens }).selected
        .map(({ estimatedTokens: _estimatedTokens, ...tool }) => tool);
    }
  });
}

export const defaultToolCatalog = createToolCatalog();
