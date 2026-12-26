const CJK_CHAR_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF\u3000-\u303F\uFF00-\uFFEF\u{20000}-\u{3FFFF}]/gu;

function safeSliceHead(text, maxChars) {
  if (typeof text !== "string" || maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0 && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function stringifyForEstimate(value) {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized === "string") return serialized;
  } catch {
    // catch-ok: 含 BigInt 或循环引用时改用安全 replacer 序列化，避免空原型对象回退 String() 抛错或低估体积
    try {
      const seen = new WeakSet();
      const serialized = JSON.stringify(value, (_key, val) => {
        if (typeof val === "bigint") return `${val.toString()}n`;
        if (val && typeof val === "object") {
          if (seen.has(val)) return "[Circular]";
          seen.add(val);
        }
        return val;
      });
      if (typeof serialized === "string") return serialized;
    } catch {
      // catch-ok: 自定义 toJSON 或 getter 抛错时回退安全字符串化
    }
  }
  try {
    return String(value);
  } catch {
    // catch-ok: Object.create(null) 或自定义 toString/toPrimitive 抛错时回退原型标识
    try {
      return Object.prototype.toString.call(value);
    } catch {
      // catch-ok: Symbol.toStringTag getter 抛错时回退空串，绝不阻断预算计算
      return "";
    }
  }
}

/**
 * 估算文本或对象的 Token 数量：纯 ASCII 保持 ceil(len / 4) 兼容，CJK 字符按 ~1.5 tokens/字加权。
 */
export function estimateTokens(value) {
  const text = stringifyForEstimate(value);
  if (text.length === 0) return 0;
  const cjkMatches = text.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  if (cjkCount === 0) {
    return Math.ceil(text.length / 4);
  }
  let cjkCodeUnits = 0;
  for (const ch of cjkMatches) cjkCodeUnits += ch.length;
  return Math.ceil(Math.max(0, text.length - cjkCodeUnits) / 4 + cjkCount * 1.5);
}

function relevance(item) {
  const rel = Number(item.relevance ?? item.score ?? 0);
  const prio = Number(item.priority ?? 0);
  return (Number.isFinite(rel) ? rel : 0) + (Number.isFinite(prio) ? prio : 0) * 0.1;
}

/** Select context items under a hard token budget while preserving required items. */
export function selectWithinBudget(items, options = {}) {
  const rawMax = Number(options.maxTokens);
  const maxTokens = Number.isFinite(rawMax) ? Math.max(1, Math.floor(rawMax)) : 2000;
  const required = new Set(options.requiredNames ?? []);
  const ordered = [...items].sort((left, right) => {
    const requiredDelta = Number(required.has(right.name)) - Number(required.has(left.name));
    return requiredDelta || relevance(right) - relevance(left) || String(left.name).localeCompare(String(right.name));
  });
  const selected = [];
  const omitted = [];
  let usedTokens = 0;
  for (const item of ordered) {
    const tokens = estimateTokens(item.content ?? item.summary ?? item);
    if (required.has(item.name) || usedTokens + tokens <= maxTokens) {
      selected.push({ ...item, estimatedTokens: tokens });
      usedTokens += tokens;
    } else omitted.push({ name: item.name, estimatedTokens: tokens, reason: "context_budget" });
  }
  return { selected, omitted, usedTokens, maxTokens, utilization: Number((usedTokens / maxTokens).toFixed(4)) };
}

export function buildSkillManifest(skills) {
  return skills.map((skill) => {
    const summary = safeSliceHead(String(skill.summary ?? ""), 240);
    return {
      name: skill.name,
      summary,
      triggers: [...(skill.triggers ?? [])],
      estimatedTokens: estimateTokens(summary || skill.name)
    };
  });
}
