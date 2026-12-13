const IPC_PREFIX_RE = /^(?:Error:\s*)?Error invoking remote method '[^']+':\s*/i;
const LEADING_ERROR_PREFIX_RE = /^(?:[A-Z][A-Za-z0-9_]*Error|Error):\s*/;
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const KEY_PREFIX_RE = /\b(?:sk|ghp|gho|ghu|ghs|xox[baprs])-[A-Za-z0-9_-]{12,}/g;
const GHP_UNDERSCORE_RE = /\bghp_[A-Za-z0-9]{12,}/g;
const QUERY_TOKEN_RE = /([?&](?:token|access_token|api_key|apikey)=)[^&\s]+/gi;
const KV_TOKEN_RE = /((?:x-equaxis-token|authorization|api[-_ ]?key|secret|password)\s*=\s*["']?)[^\s"',;]+/gi;
// 仅对高熵凭证形态或显式 x-equaxis-token / Bearer / 已知密钥前缀脱敏，避免误伤 "Missing API key: please configure it" 类自然语言提示
const HEADER_TOKEN_RE =
  /(?:(x-equaxis-token\s*:\s*["']?)[^\s"',;]+|((?:authorization|api[-_ ]?key|secret|password)\s*:\s*["']?)(?:(?:Bearer|Basic)\s+[^\s"',;]+|(?:sk|pk|rk|ghp|gho|ghu|ghs|xox[baprs]|eqx|tok|sec|pat)[-_][A-Za-z0-9._-]+|(?=[A-Za-z0-9._~+/=!@#$%^&*-]{8,}\b)(?=[A-Za-z0-9._~+/=!@#$%^&*-]*\d)(?=[A-Za-z0-9._~+/=!@#$%^&*-]*[A-Za-z])[A-Za-z0-9._~+/=!@#$%^&*-]+))/gi;
const STACK_LINE_RE = /\n\s+at\s+.*/s;

/**
 * 清洗主进程/IPC 异常文案后再展示到 UI 横幅（剥离 IPC 包装、截断堆栈、脱敏凭证并防超长撑破布局）。
 */
export function sanitizeUserFacingError(raw: unknown, fallback = "Operation failed"): string {
  const rawText = raw instanceof Error ? raw.message : typeof raw === "string" ? raw : String(raw ?? "");
  let text = rawText.trim();
  if (!text) return fallback;

  for (let i = 0; i < 3; i += 1) {
    const stripped = text.replace(IPC_PREFIX_RE, "").replace(LEADING_ERROR_PREFIX_RE, "").trim();
    if (stripped === text) break;
    text = stripped;
  }

  text = text
    .replace(STACK_LINE_RE, "")
    .replace(BEARER_RE, "$1[REDACTED]")
    .replace(QUERY_TOKEN_RE, "$1[REDACTED]")
    .replace(KV_TOKEN_RE, "$1[REDACTED]")
    .replace(HEADER_TOKEN_RE, (_m, g1?: string, g2?: string) => `${g1 ?? g2 ?? ""}[REDACTED]`)
    .replace(KEY_PREFIX_RE, "[REDACTED]")
    .replace(GHP_UNDERSCORE_RE, "[REDACTED]");

  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)[0];

  if (!firstLine) return fallback;
  if (firstLine.length > 240) {
    return `${firstLine.slice(0, 237)}...`;
  }
  return firstLine;
}
