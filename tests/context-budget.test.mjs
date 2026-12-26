import test from "node:test";
import assert from "node:assert/strict";
import { buildSkillManifest, estimateTokens, selectWithinBudget } from "../src/context-budget.mjs";

test("selects high relevance context under a hard budget", () => {
  const result = selectWithinBudget([
    { name: "low", content: "x".repeat(100), relevance: 0.1 },
    { name: "high", content: "x".repeat(20), relevance: 1 },
    { name: "mid", content: "x".repeat(20), relevance: 0.5 }
  ], { maxTokens: 12 });
  assert.equal(result.selected[0].name, "high");
  assert.ok(result.omitted.some((item) => item.name === "low"));
  assert.ok(result.usedTokens <= result.maxTokens);
});

test("preserves required context and reports budget overflow", () => {
  const result = selectWithinBudget([{ name: "policy", content: "x".repeat(100) }], { maxTokens: 2, requiredNames: ["policy"] });
  assert.equal(result.selected[0].name, "policy");
  assert.ok(result.usedTokens > result.maxTokens);
});

test("builds compact skill manifests instead of loading full skill bodies", () => {
  const manifest = buildSkillManifest([{ name: "deploy", summary: "x".repeat(500), triggers: ["release"] }]);
  assert.equal(manifest[0].summary.length, 240);
  assert.equal(manifest[0].triggers[0], "release");
  assert.ok(manifest[0].estimatedTokens < estimateTokens("x".repeat(500)));
});

test("estimateTokens preserves ASCII ceil(len/4) and weights CJK characters", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("abcdefgh"), 2);
  assert.equal(estimateTokens("hello world!"), 3);
  // 10 个中文汉字按 ~1.5 tokens/字计，应显著高于旧 len/4=3
  const zhOnly = "中文Token预算测试";
  assert.ok(estimateTokens(zhOnly) > Math.ceil(zhOnly.length / 4));
  assert.equal(estimateTokens("中"), 2);
  assert.equal(estimateTokens("你好世界"), 6);
});

test("estimateTokens handles nullish, non-JSON, circular values, and supplementary CJK surrogate pairs safely", () => {
  assert.equal(estimateTokens(undefined), 0);
  assert.equal(estimateTokens(null), 0);
  assert.doesNotThrow(() => estimateTokens(() => {}));
  assert.doesNotThrow(() => estimateTokens(Symbol("sym")));
  const cyclic = { label: "loop" };
  cyclic.self = cyclic;
  assert.ok(estimateTokens(cyclic) > 0);
  // 空原型对象含 BigInt / 循环引用 / 抛错 toJSON 时绝不能因 String(value) 抛 TypeError
  const nullProtoBigInt = Object.create(null);
  nullProtoBigInt.n = 42n;
  nullProtoBigInt.pad = "x".repeat(400);
  assert.ok(estimateTokens(nullProtoBigInt) >= 100);
  const nullProtoCyclic = Object.create(null);
  nullProtoCyclic.self = nullProtoCyclic;
  nullProtoCyclic.label = "loop";
  assert.ok(estimateTokens(nullProtoCyclic) > 0);
  const throwingNullProto = Object.create(null);
  Object.defineProperty(throwingNullProto, "toJSON", { value() { throw new Error("boom"); } });
  assert.doesNotThrow(() => estimateTokens(throwingNullProto));
  const budgetRes = selectWithinBudget(
    [
      { name: "np-bigint", content: nullProtoBigInt },
      { name: "np-cyclic", content: nullProtoCyclic }
    ],
    { maxTokens: 500 }
  );
  assert.equal(budgetRes.selected.length, 2);
  // 4 个 CJK Extension B 汉字（代理对，length=8），应按 CJK 加权而非普通 ASCII
  const extB = "𠮷𠀀𠀁𠀂";
  assert.equal(estimateTokens(extB), 6);
});

test("selectWithinBudget falls back safely on NaN maxTokens/relevance and buildSkillManifest avoids lone UTF-16 surrogates", () => {
  const res = selectWithinBudget(
    [
      { name: "b", content: "hello", relevance: Number.NaN },
      { name: "a", content: "world", relevance: 1 }
    ],
    { maxTokens: Number.NaN }
  );
  assert.equal(res.maxTokens, 2000);
  assert.equal(res.selected.length, 2);
  assert.equal(res.selected[0].name, "a");

  const manifest = buildSkillManifest([{ name: "emoji-skill", summary: "a".repeat(239) + "🚀tail" }]);
  assert.equal(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(manifest[0].summary),
    false,
    "buildSkillManifest must not split UTF-16 surrogate pairs"
  );
  assert.equal(manifest[0].summary, "a".repeat(239));
});


