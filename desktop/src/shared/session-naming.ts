/**
 * 会话标题清洗、占位符识别与自动命名推导纯函数（主进程索引、AgentBridge 与渲染层共享单一事实源）。
 */
import { redactSecretText } from "#protocol/secrets";

const EQUAXIS_PAIRED_TAG_RE = /<(equaxis_[a-z0-9_]+)\b[^>]*>[\s\S]*?<\/\1>/gi;
const EQUAXIS_STRAY_TAG_RE = /<\/?equaxis_[a-z0-9_]+\b[^>]*>/gi;
const PLACEHOLDER_HEX_ID_RE = /^Session [0-9a-f]{8}$/i;
const PLACEHOLDER_BRANCH_RE = /^Session \([^)]+\)$/;
const ANSI_ESCAPE_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]|\x1B\][^\x07]*(?:\x07|\x1B\\)|\x1B[@-Z\\-_]/g;

/** 剥离终端 ANSI/VT 控制转义序列，避免报错文案在 UI 中出现 `[31m` 等乱码。 */
export function stripAnsiEscapes(raw: string | undefined | null): string {
  if (typeof raw !== "string" || !raw) return "";
  return raw.replace(ANSI_ESCAPE_RE, "");
}

/** Old titles can cut a token before it reaches the full credential detector's minimum length. */
export function redactSessionPreview(raw: string | undefined | null): string {
  if (!raw) return "";
  const text = stripAnsiEscapes(raw)
    .replace(/\b(Bearer\s+)[a-z0-9._~+/-]+=*/gi, "$1•••")
    .replace(/((?:\b|_)api[-_ ]?key["']?\s*[:=：]\s*["']?)[a-z0-9._~+/-]+=*/gi, "$1•••")
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[a-z0-9_-]*/gi, "•••");
  return redactSecretText(text, { mode: "full" }).replace(/\[REDACTED\]/g, "•••");
}

/**
 * 剥离 `<equaxis_*>` 内部控制块（如 `<equaxis_plan_mode>`、`<equaxis_user_preferences>` 等）及随附引导前缀，
 * 并过滤 Pi 空会话哨兵文本 `"(no messages)"`。
 */
export function stripEquaxisControlBlocks(raw: string | undefined | null): string {
  if (typeof raw !== "string" || !raw) return "";
  let text = raw;
  let strippedBlock = false;

  let next = text.replace(EQUAXIS_PAIRED_TAG_RE, () => {
    strippedBlock = true;
    return " ";
  });
  while (next !== text) {
    text = next;
    next = text.replace(EQUAXIS_PAIRED_TAG_RE, () => {
      strippedBlock = true;
      return " ";
    });
  }

  if (EQUAXIS_STRAY_TAG_RE.test(text)) {
    strippedBlock = true;
    EQUAXIS_STRAY_TAG_RE.lastIndex = 0;
    text = text.replace(EQUAXIS_STRAY_TAG_RE, " ");
  }

  if (strippedBlock) {
    // composeAgentPromptMessage 在 <equaxis_plan_mode> 块后可能拼接 "User request:\n"
    text = text.replace(/^\s*User request:\s*/i, "");
  }

  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized || normalized === "(no messages)") {
    return "";
  }
  return normalized;
}

/**
 * 判断会话标题是否属于系统初始占位名（空白、`Session <id前8位>` 或 `Session (<branch>)`）。
 */
export function isPlaceholderSessionName(
  name: string | undefined | null,
  sessionId?: string | null
): boolean {
  if (typeof name !== "string") return true;
  const trimmed = name.trim();
  if (!trimmed || trimmed === "(no messages)") return true;

  if (typeof sessionId === "string") {
    const cleanId = sessionId.trim();
    if (
      cleanId &&
      (trimmed === `Session ${cleanId.slice(0, 8)}` || trimmed === `Session ${cleanId}`)
    ) {
      return true;
    }
  }

  if (PLACEHOLDER_HEX_ID_RE.test(trimmed)) return true;
  if (PLACEHOLDER_BRANCH_RE.test(trimmed)) return true;
  return false;
}

/**
 * 从用户首条有效消息推导简洁的会话展示标题（默认上限 48 字符）。
 */
export function deriveSessionTitleFromMessage(
  raw: string | undefined | null,
  maxLength = 48
): string {
  const cleaned = redactSessionPreview(stripEquaxisControlBlocks(raw));
  if (!cleaned || maxLength <= 0) return "";
  if (cleaned.length <= maxLength) return cleaned;
  return cleaned.slice(0, maxLength).trim();
}

/**
 * 按「用户自定义名 > 非占位会话名 > 剥离控制块后的首条消息 > 占位名/ID 兜底」解析最终展示标题。
 */
export function resolveSessionDisplayTitle(
  session: { id: string; name?: string | null; firstMessage?: string | null },
  customName?: string | null
): string {
  const custom = typeof customName === "string" ? customName.trim() : "";
  if (custom) return redactSessionPreview(custom);

  const rawName = typeof session.name === "string" ? session.name.trim() : "";
  if (rawName && !isPlaceholderSessionName(rawName, session.id)) {
    return redactSessionPreview(rawName);
  }

  const fromFirst = deriveSessionTitleFromMessage(session.firstMessage);
  if (fromFirst) return fromFirst;

  return redactSessionPreview(rawName) || session.id.slice(0, 8);
}
