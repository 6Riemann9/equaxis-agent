import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { desktopRoot, loadRendererLibModule } from "./load-main.mjs";

const {
  MAX_HIGHLIGHT_CACHE_ENTRY_CHARS,
  MAX_HIGHLIGHT_CACHE_TOTAL_CHARS,
  MAX_SHIKI_HIGHLIGHT_CHARS,
  MAX_SHIKI_HIGHLIGHT_LINE_LENGTH,
  SUPPORTED_SHIKI_LANGS,
  SUPPORTED_SHIKI_THEMES,
  clearHighlightCache,
  ensureHighlighterReady,
  getFileTypeColorClass,
  getHighlightCacheStats,
  highlightCodeToHtml,
  highlightCodeToHtmlSync,
  inferLanguageFromPath,
  shouldFallbackToPlainHighlight
} = await loadRendererLibModule("shiki");

test("shiki 模块切换为纯 JS 正则引擎且不含 bundle/web 与 wasm 依赖", () => {
  const shikiSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "lib", "shiki.ts"),
    "utf8"
  );
  assert.equal(shikiSrc.includes("shiki/bundle/web"), false, "不得继续依赖全量 shiki/bundle/web");
  assert.equal(/wasm|oniguruma/i.test(shikiSrc.replace(/彻底移除 onig\.wasm 依赖/g, "")), false, "不得引入任何 wasm/oniguruma 运行时");
  assert.match(shikiSrc, /import\(\s*["']shiki\/core["']\s*\)/);
  assert.match(shikiSrc, /import\(\s*["']shiki\/engine\/javascript["']\s*\)/);
  assert.equal(SUPPORTED_SHIKI_LANGS.length, 20);
  assert.deepEqual([...SUPPORTED_SHIKI_LANGS], [
    "typescript",
    "javascript",
    "tsx",
    "jsx",
    "python",
    "rust",
    "go",
    "bash",
    "powershell",
    "json",
    "yaml",
    "sql",
    "css",
    "html",
    "markdown",
    "diff",
    "toml",
    "c",
    "cpp",
    "java"
  ]);
  assert.ok(SUPPORTED_SHIKI_THEMES.includes("github-dark-default"));
  assert.ok(SUPPORTED_SHIKI_THEMES.includes("github-light-default"));
});

test("shiki 扩展名/别名映射与 20 种高频语言纯 JS 高亮工作正常", async () => {
  assert.equal(inferLanguageFromPath("snake.html"), "html");
  assert.equal(inferLanguageFromPath("src/App.tsx"), "tsx");
  assert.equal(inferLanguageFromPath("Cargo.toml"), "toml");
  assert.equal(inferLanguageFromPath("config.yml"), "yaml");
  assert.equal(inferLanguageFromPath("worker.mjs"), "javascript");
  assert.equal(inferLanguageFromPath("index.ts"), "typescript");
  assert.equal(inferLanguageFromPath("script.py"), "python");
  assert.equal(inferLanguageFromPath("deploy.sh"), "bash");
  assert.equal(inferLanguageFromPath("setup.ps1"), "powershell");
  assert.equal(inferLanguageFromPath("lib.rs"), "rust");
  assert.equal(inferLanguageFromPath("main.go"), "go");

  const ready = await ensureHighlighterReady("html", "dark", "github-dark-default");
  assert.equal(ready, true);

  const htmlColored = highlightCodeToHtmlSync(
    "<!doctype html><html><script>const x = 1;</script></html>",
    "html",
    "dark",
    "github-dark-default"
  );
  assert.ok(htmlColored);
  assert.match(htmlColored, /<pre[^>]*class="shiki/);
  assert.match(htmlColored, /style="color:/);

  const tsColored = highlightCodeToHtmlSync(
    "export const score: number = 10;",
    "ts",
    "light",
    "github-light-default"
  );
  assert.ok(tsColored);
  assert.match(tsColored, /style="color:/);

  const samples = [
    ["mjs", "export const ok = true;"],
    ["yml", "service:\n  port: 8080"],
    ["py", "def greet(name: str) -> str:\n  return f'hi {name}'"],
    ["sh", "echo 'hello' && exit 0"],
    ["rust", "pub fn add(a: i32, b: i32) -> i32 { a + b }"],
    ["go", "package main\nfunc main() { println(1) }"],
    ["powershell", "$env:PATH = 'C:\\bin'; Write-Output 'ok'"],
    ["diff", "--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-const a = 1;\n+const a = 2;"],
    ["toml", "[package]\nname = \"equaxis\""],
    ["cpp", "#include <vector>\nint main() { return 0; }"],
    ["java", "public class Main { public static void main(String[] a) {} }"]
  ];
  for (const [lang, code] of samples) {
    const rendered = await highlightCodeToHtml(code, lang, "dark", "tokyo-night");
    assert.match(rendered, /<pre[^>]*class="shiki/, `${lang} 应输出 shiki pre 容器`);
    assert.match(rendered, /style="color:/, `${lang} 应输出真实语法着色 span`);
  }

  assert.equal(getFileTypeColorClass("snake.html"), "text-orange-400");
  assert.equal(getFileTypeColorClass("App.tsx"), "text-blue-400");
  assert.equal(getFileTypeColorClass("styles.css"), "text-sky-400");
  assert.equal(getFileTypeColorClass("README.md"), "text-emerald-400");
  assert.equal(getFileTypeColorClass("unknown.bin"), "text-[var(--text-muted)]");
});

test("shiki 超长单行压缩代码与超大文本走快速纯文本安全降级且不阻塞主线程 (#127.2)", async () => {
  clearHighlightCache();
  const ready = await ensureHighlighterReady("js", "dark", "github-dark-default");
  assert.equal(ready, true);

  // 正常代码仍走完整语法着色
  const normal = highlightCodeToHtmlSync(
    "export function add(a, b) {\n  return a + b;\n}",
    "js",
    "dark",
    "github-dark-default"
  );
  assert.ok(normal);
  assert.match(normal, /style="color:/);
  assert.equal(shouldFallbackToPlainHighlight("const x = 1;\nconst y = 2;"), false);

  // 20 KB 压缩单行 JS（含 HTML 特殊字符）触发单行长度阈值快速纯文本回退（防止 500ms 正则卡死）
  const minified20k = `const x = '<script>&"';${"a=1;".repeat(5_100)}`;
  assert.ok(minified20k.length > MAX_SHIKI_HIGHLIGHT_LINE_LENGTH);
  assert.equal(shouldFallbackToPlainHighlight(minified20k), true);

  const t0 = performance.now();
  const html20k = await highlightCodeToHtml(minified20k, "js", "dark", "github-dark-default");
  const elapsed20k = performance.now() - t0;
  assert.match(html20k, /^<pre class="shiki"><code><span class="line">/);
  assert.ok(html20k.includes("&lt;script&gt;&amp;&quot;"), "纯文本回退必须严格转义 HTML 特殊字符");
  assert.equal(html20k.includes("<script>"), false);
  assert.ok(elapsed20k < 100, `20KB 压缩单行降级应远快于正则超时，实际 ${elapsed20k.toFixed(1)}ms`);

  // >120 KB 大代码块（即使每行很短）同样触发总字符上限回退
  const hugeMultiline = Array.from({ length: 6_000 }, (_, i) => `const line_${i} = ${i};`).join("\n");
  assert.ok(hugeMultiline.length > MAX_SHIKI_HIGHLIGHT_CHARS);
  assert.equal(shouldFallbackToPlainHighlight(hugeMultiline), true);

  const t1 = performance.now();
  const htmlHuge = highlightCodeToHtmlSync(hugeMultiline, "js", "dark", "github-dark-default");
  const elapsedHuge = performance.now() - t1;
  assert.ok(htmlHuge);
  assert.match(htmlHuge, /^<pre class="shiki"><code>/);
  assert.ok(elapsedHuge < 150, `超大代码块纯文本回退耗时异常：${elapsedHuge.toFixed(1)}ms`);
});

test("shiki 高亮缓存严格执行单条体积上限与总字符预算上限 (#127.2)", async () => {
  clearHighlightCache();
  await ensureHighlighterReady("js", "dark", "github-dark-default");

  // 1. 单条 > MAX_HIGHLIGHT_CACHE_ENTRY_CHARS（但 <= MAX_SHIKI_HIGHLIGHT_CHARS 且每行短）可正常高亮但不写入常驻缓存
  const bigNormalCode = Array.from({ length: 1_000 }, (_, i) => `const value_${i} = ${i};`).join("\n");
  assert.ok(bigNormalCode.length > MAX_HIGHLIGHT_CACHE_ENTRY_CHARS);
  assert.ok(bigNormalCode.length <= MAX_SHIKI_HIGHLIGHT_CHARS);
  assert.equal(shouldFallbackToPlainHighlight(bigNormalCode), false);

  const bigRendered = highlightCodeToHtmlSync(bigNormalCode, "js", "dark", "github-dark-default");
  assert.ok(bigRendered);
  assert.match(bigRendered, /style="color:/, "超过缓存阈值但未超安全上限的正常多行代码仍应着色");
  assert.equal(getHighlightCacheStats().entries, 0, "超过单条缓存上限的源码不得进入常驻缓存");

  // 2. 连续缓存多段 10 KB 唯一代码：缓存总字符预算必须始终被严格钳制在 MAX_HIGHLIGHT_CACHE_TOTAL_CHARS 以内
  for (let i = 0; i < 40; i += 1) {
    const uniqueBlock = Array.from(
      { length: 260 },
      (_, line) => `const item_${i}_${line} = ${i + line};`
    ).join("\n");
    const rendered = highlightCodeToHtmlSync(uniqueBlock, "js", "dark", "github-dark-default");
    assert.ok(rendered);
    const stats = getHighlightCacheStats();
    assert.ok(
      stats.totalChars <= MAX_HIGHLIGHT_CACHE_TOTAL_CHARS,
      `第 ${i} 次写入后缓存总字符 ${stats.totalChars} 超过上限 ${MAX_HIGHLIGHT_CACHE_TOTAL_CHARS}`
    );
  }
  const finalStats = getHighlightCacheStats();
  assert.ok(finalStats.entries > 0 && finalStats.entries < 40, `应触发按字节/字符预算 LRU 淘汰，当前 entries=${finalStats.entries}`);
  clearHighlightCache();
  assert.deepEqual(getHighlightCacheStats(), { entries: 0, totalChars: 0 });
});

test("shiki 对抗多行稠密近阈值 JS（60×1990 / 64×499 / 160×199）杜绝多秒主线程卡死 (#147.4)", async () => {
  clearHighlightCache();
  await ensureHighlighterReady("js", "dark", "github-dark-default");

  const unit = "const x=1,y=2;function f(a,b){return a+b;}";
  // 反例 A：60 行 × 1,990 字符稠密 JS（旧 120KB/2000 阈值下曾阻塞主线程 7,363 ms）
  const denseLine1990 = unit.repeat(48).slice(0, 1990);
  const attack118k = Array(60).fill(denseLine1990).join("\n");
  assert.equal(shouldFallbackToPlainHighlight(attack118k), true);
  const t0 = performance.now();
  const htmlA = await highlightCodeToHtml(attack118k, "js", "dark", "github-dark-default");
  const msA = performance.now() - t0;
  assert.match(htmlA, /^<pre class="shiki"><code>/);
  assert.ok(msA < 100, `60×1990 稠密代码应快速纯文本降级，实测 ${msA.toFixed(1)}ms`);

  // 反例 B：64 行 × 499 字符折叠压缩代码（累计超长行预算触发快速降级）
  const denseLine499 = unit.repeat(13).slice(0, 499);
  const attack32kWrapped = Array(64).fill(denseLine499).join("\n");
  assert.equal(shouldFallbackToPlainHighlight(attack32kWrapped), true);
  const t1 = performance.now();
  await highlightCodeToHtml(attack32kWrapped, "js", "dark", "github-dark-default");
  const msB = performance.now() - t1;
  assert.ok(msB < 100, `64×499 折叠压缩代码应快速降级，实测 ${msB.toFixed(1)}ms`);

  // 反例 C：贴近单行常规阈值（199 字符）的最坏稠密 JS 仍须在 <500ms 内完成，不得卡死数秒
  const denseLine199 = unit.repeat(6).slice(0, 199);
  const nearBoundary = Array(155).fill(denseLine199).join("\n");
  assert.equal(shouldFallbackToPlainHighlight(nearBoundary), true, "155×199 压缩级稠密 JS 应命中稠密预算快速回退");
  const t2 = performance.now();
  const htmlC = await highlightCodeToHtml(nearBoundary, "js", "dark", "github-dark-default");
  const msC = performance.now() - t2;
  assert.match(htmlC, /^<pre[^>]*class="shiki/);
  assert.ok(msC < 500, `最坏贴边稠密代码主线程耗时不得超 500ms，实测 ${msC.toFixed(1)}ms`);

  // 反例 D：平滑覆盖 119 列 3 字符/$_ 标识符折行、长括号参数列表、短行无分号表达式、链式成员访问与模板插值
  const denseLine99 = unit.repeat(3).slice(0, 99);
  const wrappedDense99 = Array(310).fill(denseLine99).join("\r\n");
  const aaa119 = Array(265)
    .fill("const aaa=111,bbb=222;function fun(aaa,bbb){return aaa+bbb;}".repeat(2).slice(0, 119))
    .join("\n");
  const dollar119 = Array(265)
    .fill("const $_a=$_b+$_c,$_d=$_e+$_f;function $_f($_x,$_y){return $_x+$_y;}".repeat(2).slice(0, 119))
    .join("\n");
  const makeParamLine = (n) =>
    `(${Array.from({ length: n }, (_, i) => `param_${String(i).padStart(2, "0")}`).join(",")})`;
  const parenCommaMixed = [...Array(8).fill(makeParamLine(55)), ...Array(139).fill(makeParamLine(22))].join("\n");
  const parenCommaTs159 = Array(159).fill(makeParamLine(22)).join("\n");
  const noSemiUnit = "const x=a(b(c(d+e*f-g/h,i?j:k),[1,2,3],{p:q,r:s}))";
  const packedNoSemi = Array(500).fill(noSemiUnit.repeat(2).slice(0, 60)).join("\n");
  const dotShort = Array(155).fill("a.b.c.d.e.f.g.h.i.j.k.l.m.n.o.p.q.r.s.t.u.v.w.x.y.z.".repeat(4).slice(0, 199)).join("\n");
  const tmplExpr = Array(155).fill("`${a+b+c+d+e+f+g+h+i+j+k+l+m+n+o+p+q+r+s+t+u+v+w+x+y+z}`".repeat(4).slice(0, 199)).join("\n");
  const adversarialPayloads = [
    ["310x99 CRLF", "js", wrappedDense99],
    ["265x119 aaa/bbb", "js", aaa119],
    ["265x119 $_a/$_b", "js", dollar119],
    ["8x496+139x199 param", "js", parenCommaMixed],
    ["159x199 param TS", "ts", parenCommaTs159],
    ["500x60 noSemi", "js", packedNoSemi],
    ["155x199 dotShort", "js", dotShort],
    ["155x199 tmplExpr", "js", tmplExpr]
  ];
  const t3 = performance.now();
  for (const [label, lang, payload] of adversarialPayloads) {
    assert.equal(shouldFallbackToPlainHighlight(payload), true, `${label} 必须触发平滑语法预算快速降级`);
    const rendered = await highlightCodeToHtml(payload, lang, "dark", "github-dark-default");
    assert.match(rendered, /^<pre class="shiki"><code>/);
  }
  const msD = performance.now() - t3;
  assert.ok(msD < 150, `对抗载荷批量快速降级耗时异常：${msD.toFixed(1)}ms`);

  // 正常多行代码、160 行 Tailwind JSX、240 行 Markdown 表格及真实仓库源码文件均须保留完整语法着色
  const normalWithOneLongLine = [
    `// reference: https://example.com/${"segment/".repeat(35)}`,
    ...Array.from({ length: 200 }, (_, i) => `export const item_${i} = ${i} * 2;`)
  ].join("\n");
  assert.equal(shouldFallbackToPlainHighlight(normalWithOneLongLine), false);
  const htmlNorm = await highlightCodeToHtml(normalWithOneLongLine, "js", "dark", "github-dark-default");
  assert.match(htmlNorm, /style="color:/);

  const tailwindJsx160 = Array(160)
    .fill('      <div className="flex items-center justify-between gap-2 rounded-md border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-xs text-[var(--text-primary)]">')
    .join("\n");
  assert.equal(shouldFallbackToPlainHighlight(tailwindJsx160), false, "160 行 Tailwind JSX 不得被误判为压缩代码");
  const htmlTailwind = await highlightCodeToHtml(tailwindJsx160, "tsx", "dark", "github-dark-default");
  assert.match(htmlTailwind, /style="color:/);

  const markdownTable240 = Array(240)
    .fill("| Column Alpha | Column Beta | `some-kebab-value` | Description with words and https://example.com/a/b/c |")
    .join("\n");
  assert.equal(shouldFallbackToPlainHighlight(markdownTable240), false, "240 行 Markdown 表格不得被误判为压缩代码");
  const htmlMd = await highlightCodeToHtml(markdownTable240, "md", "dark", "github-dark-default");
  assert.match(htmlMd, /style="color:/);

  for (const [relPath, lang] of [
    ["src/renderer/lib/shiki.ts", "ts"],
    ["src/renderer/components/icons/registry.tsx", "tsx"]
  ]) {
    const srcText = fs.readFileSync(path.join(desktopRoot, relPath), "utf8");
    assert.equal(shouldFallbackToPlainHighlight(srcText), false, `真实源码 ${relPath} 不得被误判为压缩代码`);
    const htmlReal = await highlightCodeToHtml(srcText, lang, "dark", "github-dark-default");
    assert.match(htmlReal, /style="color:/);
  }
});
