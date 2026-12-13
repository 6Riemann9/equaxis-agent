import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Compile as browser code without Electron or any model adapter.
const desktop = fileURLToPath(new URL("../", import.meta.url));
const { outputFiles } = await build({
  stdin: {
    contents: 'export * from "./src/shared/session-naming.ts"; export { extractMatchSnippet } from "./src/main/session-index-fts.ts";',
    resolveDir: path.resolve(desktop),
    loader: "ts"
  },
  platform: "browser", format: "esm", target: "es2022", bundle: true, write: false
});
const api = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));

test("screen titles mask existing names, custom names and first messages without changing the source", () => {
  const text = "配置模型，sk-" + "EXAMPLE_FAKE_ONLY_00000，下一步";
  const session = Object.freeze({ id: "s1", firstMessage: text });
  const masked = "配置模型，•••，下一步";
  assert.equal(api.deriveSessionTitleFromMessage(text), masked);
  assert.equal(api.resolveSessionDisplayTitle(session), masked);
  assert.equal(api.resolveSessionDisplayTitle({ ...session, name: text }), masked);
  assert.equal(api.resolveSessionDisplayTitle(session, text), masked);
  assert.equal(api.resolveSessionDisplayTitle(session, "项目概况"), "项目概况");
  const placeholder = { id: "s1", name: "Session (sk-FAKE_ONLY_00000000)" };
  assert.equal(api.resolveSessionDisplayTitle(placeholder), "Session (•••)");
  assert.equal(session.firstMessage, text);
});

test("legacy clipped credentials and header values do not appear in previews", () => {
  for (const raw of ["sk-FAKE", "sk-FAKE…", "sk-proj-FAKE...", "sk-", "ghp_FAKE", "Bearer FAKE",
    "Bearer FAKE_EXAMPLE.ONLY==", "api_key='FAKE_EXAMPLE_123'", "OPENAI_API_KEY=FAKE_EXAMPLE",
    "api_key='FAKE_EXAMPLE", "apiKey：FAKE_EXAMPLE", "API Key: FAKE_EXAMPLE"]) {
    assert.doesNotMatch(api.redactSessionPreview(raw), /FAKE|sk-/);
  }
  assert.equal(api.redactSessionPreview("mask-title · task-123 · inputTokens=5000"), "mask-title · task-123 · inputTokens=5000");
  assert.equal(api.redactSessionPreview(undefined), "");
  assert.equal(api.deriveSessionTitleFromMessage("x".repeat(43) + " sk-FAKE_EXAMPLE"), "x".repeat(43) + " •••");
});

test("search excerpts redact before clipping away the prefix of a long key", () => {
  const text = "sk-" + "FAKE".repeat(60) + " 快捷键";
  const hit = api.extractMatchSnippet({ id: "s1", cwd: "", name: "测试", firstMessage: text, searchText: text }, "快捷键");
  assert.match(hit.snippet, /快捷键/);
  assert.doesNotMatch(hit.snippet, /FAKE/);
});
