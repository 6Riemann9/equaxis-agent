import {
  HIGH_CONFIDENCE_SECRET_RULES,
  KV_SECRET_RULE,
  NON_SECRET_TOKEN_COUNT_KEY_RE,
  SENSITIVE_KEY_RE,
  STRUCTURAL_METADATA_KEYS
} from "#protocol/secrets";

export {
  HIGH_CONFIDENCE_SECRET_RULES,
  KV_SECRET_RULE,
  NON_SECRET_TOKEN_COUNT_KEY_RE,
  SENSITIVE_KEY_RE,
  STRUCTURAL_METADATA_KEYS
};

function previewSecret(raw, rule) {
  const str = String(raw);
  if (str.length <= 8) return `[REDACTED:${rule}]`;
  return `${str.slice(0, 4)}…[REDACTED:${rule}]…${str.slice(-2)}`;
}

function recordHit(stats, rule) {
  stats.total += 1;
  stats.byRule[rule] = (stats.byRule[rule] ?? 0) + 1;
}

function redactStringWithStats(raw, mode, stats, structuralKey = false) {
  if (mode === "disabled") return String(raw);
  let out = String(raw);
  const rules = structuralKey
    ? HIGH_CONFIDENCE_SECRET_RULES
    : [...HIGH_CONFIDENCE_SECRET_RULES, KV_SECRET_RULE];

  for (const item of rules) {
    // 构造局部 RegExp 避免全局 lastIndex 在多次或并发脱敏间产生状态污染
    const re = new RegExp(item.pattern.source, item.pattern.flags);
    out = out.replace(re, (match, ...args) => {
      const metaLen = typeof args[args.length - 1] === "string" ? 2 : 3;
      const captures = args.slice(0, -metaLen);
      const offset = args[args.length - metaLen];
      const fullText = args[args.length - metaLen + 1];
      const replaced = item.replace(match, mode, ...captures, offset, fullText);
      if (replaced === null || replaced === undefined || replaced === match) return match;
      recordHit(stats, item.rule);
      return replaced;
    });
  }
  return out;
}

function redactRecursive(value, depth, seen, mode, stats, structuralKey = false) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return redactStringWithStats(value, mode, stats, structuralKey);
  }
  if (typeof value !== "object") return value;
  if (depth >= 8) return "[MAX_DEPTH]";
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactRecursive(item, depth + 1, seen, mode, stats, structuralKey));
    }

    const clean = {};
    for (const [key, item] of Object.entries(value)) {
      if (mode !== "disabled" && SENSITIVE_KEY_RE.test(key) && !NON_SECRET_TOKEN_COUNT_KEY_RE.test(key)) {
        recordHit(stats, "sensitive_key");
        clean[key] =
          mode === "preview" && typeof item === "string"
            ? previewSecret(item, "sensitive_key")
            : "[REDACTED]";
      } else {
        const isStructural = STRUCTURAL_METADATA_KEYS.has(key);
        clean[key] = redactRecursive(item, depth + 1, seen, mode, stats, isStructural);
      }
    }
    return clean;
  } finally {
    // 离开当前路径节点时从祖先集合退栈，避免无环共享引用（DAG）误报 "[CIRCULAR]"
    seen.delete(value);
  }
}

/**
 * 执行结构化密钥脱敏并返回脱敏统计信息（`{ value, stats: { total, byRule } }`）。
 */
export function redactWithStats(value, { mode = "full" } = {}) {
  const normalizedMode = mode === "preview" || mode === "disabled" ? mode : "full";
  const stats = { total: 0, byRule: {} };
  if (normalizedMode === "disabled") {
    return { value, stats };
  }
  const clean = redactRecursive(value, 0, new WeakSet(), normalizedMode, stats, false);
  return { value: clean, stats };
}

/**
 * 对字符串与结构化对象进行写前密钥脱敏（只读纯函数，防循环引用，兼容既有签名）。
 */
export function redactSensitiveValue(value, depth = 0, seen = new WeakSet()) {
  const stats = { total: 0, byRule: {} };
  return redactRecursive(value, depth, seen, "full", stats, false);
}
