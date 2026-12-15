/**
 * Helpers for consuming Pi extension events across the 0.83 → 1.x boundary.
 *
 * Pi 1.2.0 turned `BeforeAgentStartEvent` into a union: runs started by a
 * user prompt carry `prompt` (messageType "user"), while runs started by
 * `pi.sendMessage(..., { triggerTurn: true })` carry a `message` custom
 * message instead (messageType "custom").
 */

/**
 * Best-effort plain-text view of whatever started this run: the user prompt
 * for user runs, or the text content of the custom message for custom runs.
 * Pi 0.83 events have no messageType but always carry `prompt` — treat a
 * present string prompt as a user run so extensions stay dual-compatible.
 * Always returns a string (possibly empty).
 */
export function beforeAgentStartText(event) {
  if (!event || typeof event !== "object") return "";
  if (event.messageType === "user" || (event.messageType == null && typeof event.prompt === "string")) {
    return String(event.prompt ?? "");
  }
  const content = event.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((block) => block?.type === "text")
      .map((block) => String(block.text ?? ""))
      .join("\n");
  }
  return "";
}

/** True when this run was started by a real user prompt (0.83: always;
 * 1.2+: only messageType "user"). Custom-message runs return false. */
export function isBeforeAgentStartUserRun(event) {
  if (!event || typeof event !== "object") return false;
  return event.messageType === "user" || (event.messageType == null && typeof event.prompt === "string");
}

const PAIRED_CONTROL_BLOCK_RE =
  /<(equaxis_[a-z0-9_]+|skill|attached_file)\b[^>]*>[\s\S]*?<\/\1>[ \t]*(?:\r?\n)*/gi;
const SELF_CLOSING_ATTACHMENT_RE =
  /<attached_(?:file|folder)\b[^>]*\/>[ \t]*(?:\r?\n)*/gi;
const CONTROL_BLOCK_FAST_TEST_RE =
  /<(?:equaxis_[a-z0-9_]+|skill|attached_(?:file|folder))\b/i;

/**
 * 循环剥离成对的 `<equaxis_*>`、`<skill>`、`<attached_file>` 及自闭合附件控制块与前导 `User request:`，返回干净的用户正文。
 */
export function stripEquaxisControlBlocks(text) {
  if (typeof text !== "string" || !text) return "";
  if (!CONTROL_BLOCK_FAST_TEST_RE.test(text)) return text.trim();

  let current = text;
  let strippedEquaxisBlock = false;
  while (true) {
    PAIRED_CONTROL_BLOCK_RE.lastIndex = 0;
    let next = current.replace(PAIRED_CONTROL_BLOCK_RE, (_full, tag) => {
      if (String(tag).toLowerCase().startsWith("equaxis_")) strippedEquaxisBlock = true;
      return "";
    });
    SELF_CLOSING_ATTACHMENT_RE.lastIndex = 0;
    next = next.replace(SELF_CLOSING_ATTACHMENT_RE, "");
    if (next === current) break;
    current = next;
  }

  if (strippedEquaxisBlock) {
    current = current.replace(/^\s*User request:[ \t]*(?:\r?\n)*/i, "");
  }

  return current.trim();
}

/**
 * 提取剥离内部 `<equaxis_*>` 控制块后的纯用户输入文本，防止偏好等包装标签污染检索或意图匹配。
 */
export function beforeAgentStartUserText(event) {
  return stripEquaxisControlBlocks(beforeAgentStartText(event));
}
