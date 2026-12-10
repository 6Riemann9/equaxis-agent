const CJK_CHAR_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF\u3000-\u303F\uFF00-\uFFEF]/g;

/**
 * 估算文本或对象的 Token 数量：纯 ASCII 保持 ceil(len / 4) 兼容，CJK 字符按 ~1.5 tokens/字加权。
 */
export function estimateTokens(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  if (text.length === 0) return 0;
  const cjkMatches = text.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  if (cjkCount === 0) {
    return Math.ceil(text.length / 4);
  }
  return Math.ceil((text.length - cjkCount) / 4 + cjkCount * 1.5);
}

function relevance(item) {
  return Number(item.relevance ?? item.score ?? 0) + Number(item.priority ?? 0) * 0.1;
}

/** Select context items under a hard token budget while preserving required items. */
export function selectWithinBudget(items, options = {}) {
  const maxTokens = Math.max(1, Math.floor(Number(options.maxTokens ?? 2000)));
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
  return skills.map((skill) => ({
    name: skill.name,
    summary: String(skill.summary ?? "").slice(0, 240),
    triggers: [...(skill.triggers ?? [])],
    estimatedTokens: estimateTokens(String(skill.summary ?? "").slice(0, 240) || skill.name)
  }));
}
