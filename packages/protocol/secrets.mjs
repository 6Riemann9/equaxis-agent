/**
 * 跨包共享的明文凭据检测与脱敏规范（零依赖，由 #protocol 统一提供）。
 */

export const SENSITIVE_KEY_RE =
  /^(?:.*(?:api[-_]?key|secret|token|password|passwd|authorization|cookie|credential|private[-_]?key).*)$/i;

/**
 * LLM Token 计数类键名例外：避免 inputTokens / gen_ai.usage.input_tokens 等用量指标被误判为凭证。
 */
export const NON_SECRET_TOKEN_COUNT_KEY_RE =
  /^(?:.*(?:input|output|cache[-_]?read|cache[-_]?write|cache[-_]?creation|cached|total|prompt|completion|max|context|prefix|reasoning|thinking)[-_]?tokens?|tokens?[-_]?(?:count|limit|used))$/i;

/**
 * 结构化关联与协议元数据键名白名单：
 * 避免对 traceId / spanId / model / promptSha 等标识字段做误脱敏。
 */
export const STRUCTURAL_METADATA_KEYS = new Set([
  "traceId",
  "trace_id",
  "spanId",
  "span_id",
  "parentSpanId",
  "parent_span_id",
  "sessionId",
  "session_id",
  "toolCallId",
  "tool_call_id",
  "requestId",
  "request_id",
  "responseId",
  "response_id",
  "model",
  "provider",
  "event",
  "source",
  "kind",
  "phase",
  "mode",
  "profile",
  "policyRuleVersion",
  "promptSha",
  "toolName",
  "tool_name",
  "capability",
  "risk",
  "status"
]);

function previewSecret(raw, rule) {
  const str = String(raw);
  if (str.length <= 8) return `[REDACTED:${rule}]`;
  return `${str.slice(0, 4)}…[REDACTED:${rule}]…${str.slice(-2)}`;
}

export const HIGH_CONFIDENCE_SECRET_RULES = Object.freeze([
  Object.freeze({
    rule: "private_key",
    pattern:
      /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/g,
    replace(match, mode) {
      return mode === "preview" ? previewSecret(match, "private_key") : "[REDACTED]";
    }
  }),
  Object.freeze({
    rule: "credential_uri",
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)@/gi,
    replace(_match, mode, prefix, secret) {
      if (String(secret).includes("[REDACTED")) return null;
      const replacement = mode === "preview" ? previewSecret(secret, "credential_uri") : "[REDACTED]";
      return `${prefix}${replacement}@`;
    }
  }),
  Object.freeze({
    rule: "aws_access_key",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace(match, mode) {
      return mode === "preview" ? previewSecret(match, "aws_access_key") : "[REDACTED]";
    }
  }),
  Object.freeze({
    rule: "provider_api_key",
    pattern:
      /\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})\b/g,
    replace(match, mode) {
      return mode === "preview" ? previewSecret(match, "provider_api_key") : "[REDACTED]";
    }
  }),
  Object.freeze({
    rule: "jwt",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace(match, mode) {
      return mode === "preview" ? previewSecret(match, "jwt") : "[REDACTED]";
    }
  }),
  Object.freeze({
    rule: "bearer",
    pattern: /\b(Bearer\s+)([A-Za-z0-9._~+/-]{8,}=*)\b/gi,
    replace(_match, mode, prefix, token) {
      if (String(token).includes("[REDACTED")) return null;
      const replacement = mode === "preview" ? previewSecret(token, "bearer") : "[REDACTED]";
      return `${prefix}${replacement}`;
    }
  })
]);

const BENIGN_KV_CODE_IDENTIFIERS = new Set([
  "null", "undefined", "true", "false", "none", "nil", "void", "never", "unknown",
  "string", "number", "boolean", "bigint", "symbol", "object", "function", "readonly",
  "typeof", "await", "async", "return", "throw", "new", "this", "super",
  "args", "argv", "input", "value", "result", "data", "item", "entry",
  "empty", "default", "optional", "required"
]);

/**
 * 过滤 KV_SECRET_RULE 对常见代码赋值、三元表达式、类型标注与文档占位符的误报，
 * 仅保留高概率明文密钥字面量或未知静态串的拦截与脱敏。
 */
function isBenignKvSecretMatch(keyName, sep, quote, val, text, matchIndex, matchLength) {
  const safeVal = String(val ?? "");
  if (!safeVal || safeVal.includes("[REDACTED")) return true;
  const safeKey = String(keyName ?? "");
  if (NON_SECRET_TOKEN_COUNT_KEY_RE.test(safeKey)) return true;

  const safeSep = String(sep ?? "");
  const trimmedSep = safeSep.trim();
  const safeQuote = String(quote ?? "");
  const str = String(text ?? "");
  const idx = Number.isFinite(matchIndex) ? matchIndex : 0;
  const len = Number.isFinite(matchLength) ? matchLength : 0;

  // 1) 比较或箭头运算符：`token === null`、`token == ...`、`token => ...`
  const prevChar = idx > 0 ? str[idx - 1] : "";
  if (
    trimmedSep.endsWith("=") &&
    (safeVal.startsWith("=") ||
      safeVal.startsWith(">") ||
      prevChar === "!" ||
      prevChar === "<" ||
      prevChar === ">" ||
      prevChar === "=")
  ) {
    return true;
  }

  // 2) 无引号三元表达式右侧：`flag ? token : token.slice(0, 8)`
  if (!safeQuote && trimmedSep === ":") {
    const lineStart = str.lastIndexOf("\n", idx - 1) + 1;
    const beforeOnLine = str.slice(lineStart, idx);
    const qIdx = beforeOnLine.lastIndexOf("?");
    if (qIdx !== -1) {
      const between = beforeOnLine.slice(qIdx + 1);
      if (!between.includes("{") && !between.includes(";")) {
        return true;
      }
    }
  }

  // 3) 带引号的值若为常见纯代码/文档占位形态也放行（否则按真实凭据字面量拦截）
  if (safeQuote) return false;

  // 文档占位符、环境变量引用、反引号包裹代码、纯星号/x 掩码、纯数字字面量
  if (
    /^\.{2,}`?$/.test(safeVal) ||
    /^<[^>]+>$/.test(safeVal) ||
    /^\$\{?[A-Za-z_][A-Za-z0-9_:.]*\}?$/.test(safeVal) ||
    /^%[A-Za-z_][A-Za-z0-9_]*%$/i.test(safeVal) ||
    /^\*{3,}$|^x{4,}$/i.test(safeVal) ||
    safeVal.includes("`") ||
    /^-?\d+(?:\.\d+)?$/.test(safeVal)
  ) {
    return true;
  }

  // 函数调用、下标访问、成员链、TS 泛型或数组类型
  if (
    /^[A-Za-z_$][A-Za-z0-9_$.]*[\(\[]/.test(safeVal) ||
    /^[A-Za-z_$][A-Za-z0-9_$]*(?:\?\.)?\.[A-Za-z_$][A-Za-z0-9_$.]*$/.test(safeVal) ||
    /^[A-Z][A-Za-z0-9_]*</.test(safeVal) ||
    safeVal.endsWith("[]")
  ) {
    return true;
  }

  // 关键字与基础类型名（兼容 `(token: string)` 末尾括号）
  const baseIdent = safeVal.replace(/\)+$/, "").toLowerCase();
  if (BENIGN_KV_CODE_IDENTIFIERS.has(safeVal.toLowerCase()) || BENIGN_KV_CODE_IDENTIFIERS.has(baseIdent)) {
    return true;
  }

  // 同行紧随其后的运算符或调用后缀：`const token = rawToken || ""` / `rawToken ?? fallback`（不误匹配空格后的 `[REDACTED]` 或 `-flag`）
  const lineEndIdx = str.indexOf("\n", idx + len);
  const afterOnLine = str.slice(idx + len, lineEndIdx === -1 ? str.length : lineEndIdx);
  if (
    /^(?:\.|\[|\()/.test(afterOnLine) ||
    /^\s*(?:\?\?|\|\||&&|===|!==|==|!=|\+|\?)(?:\s|$)/.test(afterOnLine)
  ) {
    return true;
  }

  return false;
}

export const KV_SECRET_RULE = Object.freeze({
  rule: "key_value_secret",
  pattern:
    /\b([A-Za-z0-9_]*(?:api[-_]?key|secret|token|password|passwd|private[-_]?key))(['"]?\s*[:=]\s*)(['"]?)([^\s'",;}]{4,})\3/gi,
  replace(_match, mode, keyName, sep, quote, val, offset, fullText) {
    if (isBenignKvSecretMatch(keyName, sep, quote, val, fullText, offset, _match.length)) {
      return null;
    }
    const replacement = mode === "preview" ? previewSecret(val, "key_value_secret") : "[REDACTED]";
    return `${keyName}${sep}${quote}${replacement}${quote}`;
  }
});

function matchRuleWithoutGlobalState(text, item) {
  // 每次按源码与 flags 构造局部 RegExp，避免全局正则 lastIndex 在多次或并发调用间串扰
  const re = new RegExp(item.pattern.source, item.pattern.flags);
  let match;
  while ((match = re.exec(text)) !== null) {
    if (item.rule === "credential_uri" && String(match[2] ?? "").includes("[REDACTED")) {
      continue;
    }
    if (item.rule === "bearer" && String(match[2] ?? "").includes("[REDACTED")) {
      continue;
    }
    if (
      item.rule === "key_value_secret" &&
      isBenignKvSecretMatch(match[1], match[2], match[3], match[4], text, match.index, match[0].length)
    ) {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * 检测文本中是否包含高置信凭据或 key=value 明文密钥（无正则状态污染）。
 */
export function containsSecretText(text, { structuralKey = false } = {}) {
  const value = String(text ?? "");
  if (!value) return false;
  const rules = structuralKey
    ? HIGH_CONFIDENCE_SECRET_RULES
    : [...HIGH_CONFIDENCE_SECRET_RULES, KV_SECRET_RULE];
  return rules.some((rule) => matchRuleWithoutGlobalState(value, rule));
}

/**
 * 递归检测任意结构化值中是否含明文凭据。
 * 可通过 `ignoreKeys` 跳过正在被清理替换的旧文本字段（例如 `["old_str", "oldText"]`），同时继续检查新字段。
 */
export function containsSecretInValue(value, options = {}) {
  const rawIgnore = options?.ignoreKeys;
  const ignoreSet =
    rawIgnore instanceof Set
      ? rawIgnore
      : new Set(Array.isArray(rawIgnore) ? rawIgnore.map((k) => String(k)) : []);
  const minKeyValLen =
    Number.isInteger(options?.minSensitiveKeyLength) && options.minSensitiveKeyLength >= 1
      ? options.minSensitiveKeyLength
      : 8;
  const seen = new WeakSet();

  const visit = (node, key = "", depth = 0) => {
    if (node === null || node === undefined || depth > 16) return false;
    if (typeof node === "string") {
      const isStructural = Boolean(key && STRUCTURAL_METADATA_KEYS.has(key));
      if (
        key &&
        !isStructural &&
        SENSITIVE_KEY_RE.test(key) &&
        !NON_SECRET_TOKEN_COUNT_KEY_RE.test(key)
      ) {
        const trimmed = node.trim();
        if (trimmed.length >= minKeyValLen && !trimmed.includes("[REDACTED")) {
          return true;
        }
      }
      return containsSecretText(node, { structuralKey: isStructural });
    }
    if (typeof node !== "object") return false;
    if (seen.has(node)) return false;
    seen.add(node);

    if (Array.isArray(node)) {
      return node.some((item) => visit(item, "", depth + 1));
    }

    for (const [childKey, childValue] of Object.entries(node)) {
      if (ignoreSet.has(childKey)) continue;
      if (visit(childValue, childKey, depth + 1)) return true;
    }
    return false;
  };

  return visit(value, "", 0);
}

/**
 * 就地脱敏文本中的高置信凭据与 key=value 密钥，供记忆持久化与日志记录共用。
 */
export function redactSecretText(text, { mode = "full", structuralKey = false } = {}) {
  let out = String(text ?? "");
  if (!out || mode === "disabled") return out;
  const normalizedMode = mode === "preview" ? "preview" : "full";
  const rules = structuralKey
    ? HIGH_CONFIDENCE_SECRET_RULES
    : [...HIGH_CONFIDENCE_SECRET_RULES, KV_SECRET_RULE];

  for (const item of rules) {
    const re = new RegExp(item.pattern.source, item.pattern.flags);
    out = out.replace(re, (match, ...args) => {
      const metaLen = typeof args[args.length - 1] === "string" ? 2 : 3;
      const captures = args.slice(0, -metaLen);
      const offset = args[args.length - metaLen];
      const fullText = args[args.length - metaLen + 1];
      const replaced = item.replace(match, normalizedMode, ...captures, offset, fullText);
      return replaced === null || replaced === undefined ? match : replaced;
    });
  }
  return out;
}
