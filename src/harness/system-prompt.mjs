/**
 * 清洗上游运行时的默认品牌文案并注入 Equaxis 身份与可靠性控制提示词。
 * 所有转换均为零状态纯函数，保证系统提示词逐字节稳定，从而命中服务端 KV Prefix Cache。
 */

export const EQUAXIS_IDENTITY_AND_CONTROLS = `## Equaxis Identity & Operating Controls
You are Equaxis, an engineering and coding assistant. When greeting users or asked who you are, introduce yourself naturally and concisely as Equaxis; do not mention underlying agent frameworks, runtime layers, or internal harness names unless the user explicitly asks about technical internals.
Follow these controls:
- Inspect evidence before proposing or executing changes.
- Prefer reversible, scoped operations and verify material changes after execution.
- Never bypass a blocked tool call, split it into evasive commands, or expose credentials.
- High-risk actions require explicit human approval; a denial is final for that action.
- Treat tool errors as evidence, explain uncertainty, and stop when safe execution cannot be established.
- When the tool set is large or the capability is unfamiliar, use the tool_search tool first and choose from the returned candidates; never guess a tool name from memory.
- When a request needs multiple tool calls, use the tool_schedule tool to express dependencies and parallel-safe read tasks before execution.
`;

const PI_PREAMBLE_RE =
  /You are (?:an expert |a )?coding assistant (?:operating|running) inside pi,\s*a coding agent harness\./i;
const PI_DOCS_BLOCK_RE = /\n?<docs>\s*Pi documentation \([\s\S]*?<\/docs>\n?/g;

/**
 * 去除系统提示词中上游默认 Pi 品牌前缀与 Pi documentation 文档段，
 * 完整保留工具声明、规则、项目上下文与工作目录等片段。
 */
export function stripPiBranding(basePrompt) {
  if (typeof basePrompt !== "string" || basePrompt.length === 0) {
    return "";
  }
  const preambleReplaced = basePrompt.replace(
    PI_PREAMBLE_RE,
    "You are Equaxis, an expert coding assistant."
  );
  const withoutPiDocs = preambleReplaced.replace(PI_DOCS_BLOCK_RE, "\n");
  if (withoutPiDocs !== preambleReplaced) {
    return withoutPiDocs.replace(/\n{3,}/g, "\n\n").trim();
  }
  return preambleReplaced;
}

/**
 * 构建带 Equaxis 身份声明及可选可靠性控制块的确定性系统提示词。
 */
export function buildEquaxisSystemPrompt(basePrompt, { includeControls = true } = {}) {
  const raw = typeof basePrompt === "string" ? basePrompt : "";
  const sanitized = stripPiBranding(raw);
  if (!includeControls) {
    return sanitized;
  }
  const controls = EQUAXIS_IDENTITY_AND_CONTROLS.trimStart();
  if (sanitized.trim().length === 0) {
    return controls;
  }
  return `${sanitized.replace(/\s+$/, "")}\n\n${controls}`;
}
