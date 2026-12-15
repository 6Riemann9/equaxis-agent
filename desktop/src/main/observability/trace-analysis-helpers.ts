import type {
  TraceStepItem
} from "../../shared/protocol.js";
import {
  HUMAN_OR_COORD_WAIT_TOOLS,
  EXPLORATION_LOOP_TOOLS,
  KNOWN_LEAKED_TOOL_NAMES
} from "./shared.js";

export function firstNonEmptyLineClipped(raw: string | undefined, maxChars = 180): string {
  if (typeof raw !== "string") return "";
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) {
      return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}…` : trimmed;
    }
  }
  return "";
}

export function formatDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms < 1000) return `${Math.max(0, Math.round(ms || 0))}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function isHumanOrCoordWaitTool(toolName: string): boolean {
  const norm = String(toolName ?? "").trim().toLowerCase();
  if (!norm) return false;
  return (
    HUMAN_OR_COORD_WAIT_TOOLS.has(norm) ||
    norm.endsWith(".ask_user") ||
    norm.endsWith(".swarm_wait") ||
    norm.endsWith("__ask_user") ||
    norm.endsWith("__swarm_wait")
  );
}

export function isInteractiveExploreTool(toolName: string): boolean {
  const norm = String(toolName ?? "").trim().toLowerCase();
  if (!norm) return false;
  if (EXPLORATION_LOOP_TOOLS.has(norm)) return true;
  return (
    /^browser[_.-]/.test(norm) ||
    norm.endsWith("_browser_action") ||
    norm.endsWith(".browser_action") ||
    norm.endsWith(".web_crawl") ||
    norm.endsWith("__web_crawl") ||
    norm.endsWith(".web_search") ||
    norm.endsWith("__web_search")
  );
}

export function normalizeToolArgsSignature(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return "";
    try {
      const parsed = JSON.parse(trimmed);
      return normalizeToolArgsSignature(parsed);
    } catch {
      return trimmed.replace(/\s+/g, " ");
    }
  }
  if (Array.isArray(raw)) {
    return `[${raw.map((item) => normalizeToolArgsSignature(item)).join(",")}]`;
  }
  if (typeof raw === "object") {
    const entries = Object.entries(raw as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${normalizeToolArgsSignature(v)}`);
    return `{${entries.join(",")}}`;
  }
  return String(raw);
}

export function extractToolDedupSignature(toolName: string, rawArgs: string): string {
  const canonical = normalizeToolArgsSignature(rawArgs);
  if (!canonical) return "";
  const normTool = String(toolName ?? "").trim().toLowerCase();
  if (
    normTool === "web_crawl" ||
    normTool === "web_fetch" ||
    normTool === "web_search" ||
    normTool.endsWith(".web_crawl") ||
    normTool.endsWith("__web_crawl") ||
    normTool.endsWith(".web_search") ||
    normTool.endsWith("__web_search")
  ) {
    try {
      const parsed = JSON.parse(rawArgs) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        if (normTool.includes("web_crawl") || normTool === "web_fetch") {
          if (typeof parsed.url === "string" && parsed.url.trim()) {
            return `url:${parsed.url.trim()}`;
          }
          if (Array.isArray(parsed.urls) && parsed.urls.length > 0) {
            const normalizedUrls = parsed.urls
              .map((u) => (typeof u === "string" ? u.trim() : ""))
              .filter(Boolean)
              .sort();
            if (normalizedUrls.length > 0) return `urls:${normalizedUrls.join("|")}`;
          }
        } else if (normTool.includes("web_search")) {
          if (typeof parsed.query === "string" && parsed.query.trim()) {
            const prov = typeof parsed.provider === "string" ? parsed.provider.trim().toLowerCase() : "";
            return `query:${parsed.query.trim().toLowerCase()}|provider:${prov}`;
          }
        }
      }
    } catch {
      // catch-ok: 非 JSON 入参回落到 canonical
    }
  }
  return canonical;
}

export function extractStepRawArguments(step: TraceStepItem): string {
  if (!step.dataPreview) return "";
  try {
    const parsed = JSON.parse(step.dataPreview) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if (parsed.arguments !== undefined) {
        return typeof parsed.arguments === "string" ? parsed.arguments : JSON.stringify(parsed.arguments);
      }
      if (parsed.input !== undefined) {
        return typeof parsed.input === "string" ? parsed.input : JSON.stringify(parsed.input);
      }
    }
  } catch {
    // 截断的 dataPreview 尝试提取 arguments 字段片段用于重复比对
    const match = step.dataPreview.match(/"arguments"\s*:\s*(\{[\s\S]*\}|\[[\s\S]*\]|"[^"]*")/);
    if (match?.[1]) return match[1].replace(/\s+/g, " ").trim();
  }
  return "";
}

export function isEmptyObjectArgs(raw: string | undefined): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "{}") return true;
  try {
    const parsed = JSON.parse(trimmed);
    return Boolean(
      parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed).length === 0
    );
  } catch {
    return /^\{\s*\}$/.test(trimmed);
  }
}

export function stripMarkdownCodeSegments(text: string): string {
  const lines = text.split(/\r?\n/);
  const keptLines: string[] = [];
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    if (!fenceChar) {
      const openMatch = line.match(/^[ \t]*(`{3,}|~{3,})(.*)$/);
      if (openMatch) {
        const marker = openMatch[1];
        const info = openMatch[2] ?? "";
        // CommonMark 规范：反引号围栏的 info string 不能再包含反引号，否则属于单行行内代码
        if (marker[0] === "~" || !info.includes("`")) {
          fenceChar = marker[0];
          fenceLen = marker.length;
          keptLines.push("");
          continue;
        }
      }
      // 剥离行内反引号代码片段，避免将文档示例中的 `<tool_call>` 误报为泄露
      keptLines.push(line.replace(/(`+)([^`\r\n]*?)\1/g, " "));
    } else {
      const trimmed = line.trim();
      if (
        trimmed.length >= fenceLen &&
        trimmed[0] === fenceChar &&
        new RegExp(`^\\${fenceChar}{${fenceLen},}[ \\t]*$`).test(trimmed)
      ) {
        fenceChar = "";
        fenceLen = 0;
      }
      keptLines.push("");
    }
  }

  return keptLines.join("\n");
}

export function escapeRegexLiteral(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function clipLeakSnippet(raw: string, maxChars = 110): string {
  const compact = raw.replace(/\s+/g, " ").trim();
  return compact.length > maxChars ? `${compact.slice(0, maxChars)}…` : compact;
}

export function detectLeakedToolXmlSnippets(text: string, extraToolNames?: Iterable<string>): string[] {
  if (!text || !text.includes("<")) return [];
  const cleaned = stripMarkdownCodeSegments(text);
  if (!cleaned.includes("<")) return [];

  const toolNameSet = new Set<string>(KNOWN_LEAKED_TOOL_NAMES);
  if (extraToolNames) {
    for (const rawName of extraToolNames) {
      const name = String(rawName ?? "").trim();
      // 动态补充带下划线的自定义/MCP 工具名，避免误命中普通 HTML 标签
      if (name && name.includes("_") && /^[A-Za-z][A-Za-z0-9_.-]{1,63}$/.test(name)) {
        toolNameSet.add(name);
      }
    }
  }
  const toolAlt = [...toolNameSet].map(escapeRegexLiteral).join("|");
  const genericRe = /<(tool_call|function_call)"?(?:\s[^>\r\n]{0,120})?>(?:[\s\S]{0,800}?<\/\1>)?/gi;
  const pairedToolRe = new RegExp(`<(${toolAlt})"?\\s*>[\\s\\S]{0,800}?<\\/\\1>`, "gi");
  const malformedOpenToolRe = new RegExp(`<(${toolAlt})"\\s*>`, "gi");

  const snippets: string[] = [];
  const matchedRanges: Array<[number, number]> = [];
  const recordMatch = (start: number, end: number, raw: string) => {
    for (const [s, e] of matchedRanges) {
      if (start >= s && end <= e) return;
    }
    matchedRanges.push([start, end]);
    const snippet = clipLeakSnippet(raw);
    if (snippet) snippets.push(snippet);
  };

  for (const re of [genericRe, pairedToolRe, malformedOpenToolRe]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(cleaned)) !== null) {
      recordMatch(m.index, m.index + m[0].length, m[0]);
      if (snippets.length >= 8) break;
    }
    if (snippets.length >= 8) break;
  }

  return snippets;
}

export function describeThinkingRequestParam(params: Record<string, unknown> | undefined): string | null {
  if (!params || typeof params !== "object") return null;
  const disabledValues = new Set(["none", "off", "disabled", "false", "0"]);

  const rawEffort =
    params.reasoning_effort ??
    params.reasoningEffort ??
    (params.reasoning && typeof params.reasoning === "object" && !Array.isArray(params.reasoning)
      ? (params.reasoning as Record<string, unknown>).effort
      : undefined);
  if (typeof rawEffort === "string") {
    const trimmed = rawEffort.trim();
    if (trimmed && !disabledValues.has(trimmed.toLowerCase())) {
      return `reasoning_effort="${trimmed}"`;
    }
  }

  const rawThinking = params.thinking;
  if (rawThinking === true) {
    return "thinking=true";
  }
  if (typeof rawThinking === "string") {
    const trimmed = rawThinking.trim();
    if (trimmed && !disabledValues.has(trimmed.toLowerCase())) {
      return `thinking="${trimmed}"`;
    }
  }
  if (rawThinking && typeof rawThinking === "object" && !Array.isArray(rawThinking)) {
    const rec = rawThinking as Record<string, unknown>;
    const typeStr = typeof rec.type === "string" ? rec.type.trim().toLowerCase() : "";
    if (typeStr && !disabledValues.has(typeStr)) {
      return `thinking.type="${typeStr}"`;
    }
    if (rec.enabled === true) {
      return "thinking.enabled=true";
    }
    const budget = Number(rec.budget_tokens ?? rec.budgetTokens ?? 0);
    if (!disabledValues.has(typeStr) && Number.isFinite(budget) && budget > 0) {
      return `thinking.budget_tokens=${Math.round(budget)}`;
    }
  }

  if (params.enable_thinking === true || params.enableThinking === true) {
    return "enable_thinking=true";
  }

  return null;
}

export function extractExchangeReasoningTokens(usage: Record<string, unknown> | undefined): number | null {
  if (!usage || typeof usage !== "object") return null;
  const raw =
    usage.reasoning ??
    usage.reasoningTokens ??
    usage.reasoning_tokens ??
    (usage.completion_tokens_details && typeof usage.completion_tokens_details === "object"
      ? (usage.completion_tokens_details as Record<string, unknown>).reasoning_tokens
      : undefined);
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return raw;
  }
  return null;
}
