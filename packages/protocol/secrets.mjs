/**
 * 跨包共享的明文凭据检测与脱敏规范（零依赖，由 #protocol 统一提供）。
 */

export const SENSITIVE_KEY_RE =
  /^(?:.*(?:api[-_]?key|secret|token|password|passwd|authorization|cookie|credential|private[-_]?key).*)$/i;

/**
 * LLM Token 计数类键名例外：避免 inputTokens / gen_ai.usage.input_tokens 等用量指标被误判为凭证。
 */
export const NON_SECRET_TOKEN_COUNT_KEY_RE =
  /^(?:.*(?:input|output|cache[-_]?read|cache[-_]?creation|cached|total|prompt|completion|max|context|prefix|reasoning|thinking)[-_]?tokens?|tokens?[-_]?(?:count|limit|used))$/i;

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

export const KV_SECRET_RULE = Object.freeze({
  rule: "key_value_secret",
  pattern:
    /\b([A-Za-z0-9_]*(?:api[-_]?key|secret|token|password|passwd|private[-_]?key))(['"]?\s*[:=]\s*)(['"]?)([^\s'",;}]{4,})\3/gi,
  replace(_match, mode, keyName, sep, quote, val) {
    if (String(val).includes("[REDACTED")) return null;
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
    if (item.rule === "key_value_secret" && String(match[4] ?? "").includes("[REDACTED")) {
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
      const captures = typeof args[args.length - 1] === "string" ? args.slice(0, -2) : args.slice(0, -3);
      const replaced = item.replace(match, normalizedMode, ...captures);
      return replaced === null || replaced === undefined ? match : replaced;
    });
  }
  return out;
}
