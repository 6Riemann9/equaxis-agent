import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { desktopRoot, loadRendererLibModule } from "./load-main.mjs";

const {
  SUPPORTED_SHIKI_LANGS,
  SUPPORTED_SHIKI_THEMES,
  ensureHighlighterReady,
  getFileTypeColorClass,
  highlightCodeToHtml,
  highlightCodeToHtmlSync,
  inferLanguageFromPath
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
