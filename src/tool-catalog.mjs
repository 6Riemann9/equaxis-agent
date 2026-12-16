import { selectWithinBudget } from "./context-budget.mjs";
import { parseConnectorToolTarget, resolveConnectorToolPolicy } from "./policy.mjs";

const DEFAULT_TOOLS = [
  { name:"context_pin", namespace:"context", connector:"context", summary:"Pin key facts or discard an exploration before compaction.", keywords:["pin","discard","compaction","钉选","上下文","压缩"] },
  { name:"cross_project_memory", namespace:"memory", connector:"memory", summary:"Search or share experience across authorized projects.", keywords:["cross-project","experience","跨项目","经验"] },
  { name:"refine_propose", namespace:"refine", connector:"refine", summary:"Propose an editable file or config change for human review.", keywords:["propose","proposal","提案","建议","样板"] },
  { name:"schedule_manage", namespace:"automation", connector:"automation", summary:"List or request individual approval to change a scheduled task.", keywords:["cron","schedule","automation","定时","计划任务","自动化"] },
  { name:"notify_user", namespace:"automation", connector:"automation", summary:"Notify the user through existing channels.", keywords:["notify","notification","通知","提醒"] },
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
  { name: "todo_write", namespace: "tasks", connector: "task-graph", summary: "Create or replace structured session checklist items with dependencies.", keywords: ["todo", "todo_write", "checklist", "plan", "待办", "任务清单"] },
  { name: "task_update", namespace: "tasks", connector: "task-graph", summary: "Atomically update a task item status, dependencies, owner, or completion evidence.", keywords: ["task", "task_update", "progress", "blocked", "任务更新"] },
  { name: "task_list", namespace: "tasks", connector: "task-graph", summary: "Query the session task graph filtered by status, owner, or readiness.", keywords: ["task", "task_list", "todos", "status", "任务列表"] },
  { name: "goal_status", namespace: "goal", connector: "goal-state", summary: "Inspect active persistent project goals, milestones, and progress.", keywords: ["goal", "goal_status", "milestone", "objective", "target", "长期目标", "目标状态", "里程碑"] },
  { name: "goal_manage", namespace: "goal", connector: "goal-state", summary: "Create, update, advance milestones, or close a persistent project goal.", keywords: ["goal", "goal_manage", "milestone", "objective", "create", "complete", "目标管理", "设置目标", "推进里程碑"] },
  { name: "subagent_schedule", namespace: "subagent", connector: "subagent-runtime", summary: "Schedule a DAG of isolated subagents with automatic upstream result handoff.", keywords: ["subagent", "subagent_schedule", "dag", "parallel", "delegate", "pipeline", "子代理", "并行编排", "委派"] },
  { name: "subagent_spawn", namespace: "subagent", connector: "subagent-runtime", summary: "Spawn a single isolated subagent with optional worktree, role, and dependencies.", keywords: ["subagent", "subagent_spawn", "spawn", "delegate", "background", "子代理", "派生"] },
  { name: "subagent_wait", namespace: "subagent", connector: "subagent-runtime", summary: "Wait for one or more subagents to settle with optional timeoutMs and abort support.", keywords: ["subagent", "subagent_wait", "wait", "collect", "join", "子代理", "等待结果"] },
  { name: "subagent_check", namespace: "subagent", connector: "subagent-runtime", summary: "Non-blocking progress and status peek for a running or settled subagent.", keywords: ["subagent", "subagent_check", "check", "poll", "progress", "子代理", "进度检查"] },
  { name: "swarm", namespace: "swarm", connector: "swarm-runtime", summary: "Coordinate named swarm workers, shared message board, worktrees, and model switching.", keywords: ["swarm", "worker", "multi-agent", "worktree", "协作", "多智能体"] },
  { name: "post_message", namespace: "swarm", connector: "swarm-runtime", summary: "Post a message onto the shared swarm board and wake @mentioned workers.", keywords: ["swarm", "post", "message", "board", "reply", "mention", "公告板", "消息板", "回报"] },
  { name: "read_board", namespace: "swarm", connector: "swarm-runtime", summary: "Read swarm message board entries oldest first (supports since cursor or seqs).", keywords: ["swarm", "read", "board", "messages", "reply", "replies", "公告板", "消息板"] },
  { name: "swarm_wait", namespace: "swarm", connector: "swarm-runtime", summary: "Park cleanly at zero tokens until a matching swarm board message or worker reply arrives.", keywords: ["swarm", "wait", "swarm_wait", "board", "reply", "replies", "等待", "唤醒"] },
  { name: "web_search", namespace: "web", connector: "web-crawler", summary: "Search the web via multi-engine zero-config cascade (DuckDuckGo/Bing/Wikipedia/API) with optional top-page extraction.", keywords: ["web", "search", "internet", "query", "research", "google", "bing", "duckduckgo", "联网", "搜索", "查询", "调研"] },
  { name: "web_crawl", namespace: "web", connector: "web-crawler", summary: "Fetch public HTTP/HTTPS pages (single or batch URLs) as structured Markdown with proxy/TUN and SSRF checks.", keywords: ["web", "http", "https", "url", "fetch", "scrape", "read", "markdown", "docs", "网页", "抓取", "正文"] },
  { name: "memory", namespace: "memory", connector: "memory-mcp", summary: "View, create, replace, insert, delete, or rename durable project memory files (MEMORY.md, notes/, wiki/).", keywords: ["memory", "view", "create", "notes", "wiki", "search", "记忆", "笔记", "搜索"] },
  { name: "advisor_consult", namespace: "advisor", connector: "mcp-bridge", summary: "Prepare a redacted recommendation-only advisor request for risky decisions.", keywords: ["advisor", "review", "recommend", "risk", "建议", "审查"] },
  { name: "lsp_probe", namespace: "protocol", connector: "lsp-adapter", summary: "Run an LSP initialize/definition/diagnostics probe using memory or a configured stdio server.", keywords: ["lsp", "language", "definition", "diagnostics", "语言服务器"] },
  { name: "dap_probe", namespace: "protocol", connector: "dap-adapter", summary: "Launch or attach through DAP and inspect breakpoints, threads, stacks, scopes, variables, and session state.", keywords: ["dap", "debug", "breakpoint", "stack", "调试"] }
];

const tokenize = (value) => String(value ?? "").toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter(Boolean);

export function scoreScenarioBoost(tool, query, tokens) {
  if (tokens.includes(tool.name)) return 40;
  const graph = tool.name === "code_graph_query";
  const inspect = tool.name === "ast_inspect";
  if (graph && /callers|callees|importers|impact|dead_code|调用链|影响面|死代码/.test(query)) return 4;
  if (/rename|refactor|重命名|重构/.test(query)) {
    if (tool.name === "ast_rename") return 4;
    if (inspect || graph) return 3;
  }
  if (/truncat|large file|cross.file|大文件|截断|跨文件|符号定位/.test(query)) return graph ? 3 : inspect ? 2 : 0;
  return 0;
}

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
    if (nameTokens.includes(token)) score += 5;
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
      return {
        common: common.map((tool) => ({ name: tool.name, namespace: tool.namespace, summary: tool.summary })),
        tail: tail.map((tool) => tool.name),
        total: tools.length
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
