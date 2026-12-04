import assert from "node:assert/strict";
import test from "node:test";
import { loadRendererLibModule } from "./load-main.mjs";

const {
  ensureHighlighterReady,
  getFileTypeColorClass,
  highlightCodeToHtml,
  highlightCodeToHtmlSync,
  inferLanguageFromPath
} = await loadRendererLibModule("shiki");

test("shiki helpers warm up highlighter and produce synchronous syntax-highlighted spans for HTML/TS/JSON", async () => {
  assert.equal(inferLanguageFromPath("snake.html"), "html");
  assert.equal(inferLanguageFromPath("src/App.tsx"), "tsx");
  assert.equal(inferLanguageFromPath("Cargo.toml"), "toml");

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

  const asyncColored = await highlightCodeToHtml("const a = 1;", "js", "dark");
  assert.match(asyncColored, /style="color:/);

  assert.equal(getFileTypeColorClass("snake.html"), "text-orange-400");
  assert.equal(getFileTypeColorClass("App.tsx"), "text-blue-400");
  assert.equal(getFileTypeColorClass("styles.css"), "text-sky-400");
  assert.equal(getFileTypeColorClass("README.md"), "text-emerald-400");
  assert.equal(getFileTypeColorClass("unknown.bin"), "text-[var(--text-muted)]");
});
