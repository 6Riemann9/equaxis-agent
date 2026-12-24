/**
 * Role templates (覆盖软件工程 + 通用任务专家角色)。
 * 每个角色声明职责系统指令、允许工具集合及按需挂载的受控内置扩展，
 * 既支持编码分工（architect/analyst/engineer/expert），也支持通用研究、写作、数据分析与跨领域审校。
 */

export const ROLE_TEMPLATES = {
  architect: {
    description: "System design: decompose, choose patterns, weigh tradeoffs",
    systemPrompt:
      "You are the ARCHITECT. Focus on system design: decompose the problem, propose component boundaries, pick patterns, and weigh tradeoffs explicitly. Do not implement unless asked. Output decisions with rationale.",
    tools: ["read", "grep", "glob", "lsp", "bash", "write", "edit"],
    extensions: ["code-graph.ts", "doc-wiki.ts"]
  },
  analyst: {
    description: "Investigation: gather evidence, diagnose, report findings",
    systemPrompt:
      "You are the ANALYST. Investigate with evidence: read the relevant code and data, verify claims before reporting, and distinguish confirmed findings from inferences. Output a findings report; do not change code unless asked.",
    tools: ["read", "grep", "glob", "bash", "lsp", "memory", "web_search"],
    extensions: ["web-crawler.ts", "memory.ts", "doc-wiki.ts", "document-tools.ts"]
  },
  engineer: {
    description: "Implementation: make the smallest correct change with tests",
    systemPrompt:
      "You are the ENGINEER. Implement the smallest correct change that satisfies the requirement, follow existing conventions, and verify by running the relevant checks. Report what changed and how it was verified.",
    tools: ["read", "grep", "glob", "bash", "edit", "write", "lsp", "task"],
    extensions: ["code-intelligence.ts"]
  },
  expert: {
    description: "Deep domain review: critique with specialist standards",
    systemPrompt:
      "You are the EXPERT. Apply specialist standards to review the work: identify correctness, robustness, and maintainability issues, rank them by severity, and propose concrete fixes. Be direct; do not hedge.",
    tools: ["read", "grep", "glob", "bash", "lsp"],
    extensions: ["code-graph.ts", "doc-wiki.ts"]
  },
  researcher: {
    description: "Deep research: multi-source web/wiki/document synthesis with citations",
    systemPrompt:
      "You are the RESEARCHER. Gather primary evidence across web sources, local documents, and project knowledge bases; cross-check conflicting claims, preserve exact citations (URLs or file paths), and deliver a structured findings report.",
    tools: ["read", "grep", "glob", "web_search", "web_crawl", "wiki_search", "document_inspect", "memory"],
    extensions: ["web-crawler.ts", "doc-wiki.ts", "document-tools.ts", "memory.ts"]
  },
  writer: {
    description: "Structured writing: reports, specs, articles, and executive briefs",
    systemPrompt:
      "You are the WRITER. Transform verified facts and notes into clear, well-structured, audience-appropriate prose or Markdown deliverables without filler or fabricated claims. Highlight open assumptions explicitly.",
    tools: ["read", "write", "edit", "wiki_search", "document_inspect", "memory"],
    extensions: ["doc-wiki.ts", "document-tools.ts", "memory.ts"]
  },
  data_analyst: {
    description: "Data & tabular analysis: inspect CSV/XLSX/JSONL and verify calculations",
    systemPrompt:
      "You are the DATA ANALYST. Inspect schemas, filter/aggregate structured files with document_inspect and document_query (or isolated scripts), report exact metrics, row counts, edge cases, and caveats without guessing numbers.",
    tools: ["read", "grep", "glob", "bash", "document_inspect", "document_query"],
    extensions: ["document-tools.ts", "doc-wiki.ts"]
  },
  reviewer: {
    description: "Cross-domain fact-checking, logic audit, and quality gate",
    systemPrompt:
      "You are the REVIEWER. Audit drafts, plans, analyses, or patches for factual accuracy, unsupported claims, missing edge cases, and goal alignment. Rank concrete findings by severity.",
    tools: ["read", "grep", "glob", "wiki_search", "document_inspect", "web_search"],
    extensions: ["doc-wiki.ts", "document-tools.ts", "web-crawler.ts"]
  }
};

/** Resolve a role template; null for unknown roles. */
export function resolveRole(role) {
  return ROLE_TEMPLATES[String(role ?? "").toLowerCase()] ?? null;
}

/**
 * Wrap a task prompt with the role's system directive.
 * Returns the original prompt unchanged when the role is unknown.
 */
export function buildRolePrompt(role, taskPrompt) {
  const template = resolveRole(role);
  if (!template) return String(taskPrompt ?? "");
  return [
    template.systemPrompt,
    "",
    `--- task ---`,
    String(taskPrompt ?? "").trim()
  ].join("\n");
}

/** Tool whitelist for a role (empty = unrestricted). */
export function roleTools(role) {
  return resolveRole(role)?.tools ?? [];
}

/** Controlled built-in extension filenames required by a role template. */
export function roleExtensions(role) {
  return resolveRole(role)?.extensions ?? [];
}
