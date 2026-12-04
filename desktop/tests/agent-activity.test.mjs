import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { loadMainModule } from "./load-main.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const cacheDir = path.join(
  desktopRoot,
  "node_modules",
  ".cache",
  `equaxis-agent-activity-test-${process.pid}`
);

let modPromise = null;
async function loadAgentActivity() {
  if (!modPromise) {
    modPromise = (async () => {
      fs.mkdirSync(cacheDir, { recursive: true });
      await build({
        entryPoints: [path.join(desktopRoot, "src", "renderer", "lib", "agent-activity.ts")],
        outdir: cacheDir,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        splitting: false,
        platform: "neutral",
        format: "esm",
        target: "node22",
        logLevel: "silent"
      });
      return await import(pathToFileURL(path.join(cacheDir, "agent-activity.mjs")).href);
    })();
  }
  return await modPromise;
}

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

test("formatElapsedCompact formats ms, seconds, and minutes cleanly", async () => {
  const { formatElapsedCompact } = await loadAgentActivity();
  assert.equal(formatElapsedCompact(0), "0ms");
  assert.equal(formatElapsedCompact(420), "420ms");
  assert.equal(formatElapsedCompact(1250), "1.3s");
  assert.equal(formatElapsedCompact(59940), "59.9s");
  assert.equal(formatElapsedCompact(65000), "1m 05s");
});

test("deriveAgentActivity covers idle, waiting, thinking, tool execution, post-tool waiting, and writing phases", async () => {
  const { deriveAgentActivity } = await loadAgentActivity();

  // 空闲时返回 null
  assert.equal(
    deriveAgentActivity({ isRunning: false, messages: [], locale: "zh" }),
    null
  );

  // 用户刚提问、模型尚未返回任何事件
  const afterUserOnly = deriveAgentActivity({
    isRunning: true,
    locale: "zh",
    messages: [{ id: "u1", role: "user", text: "帮我写贪吃蛇", timestamp: 1000 }]
  });
  assert.equal(afterUserOnly.phase, "waiting");
  assert.equal(afterUserOnly.startedAt, 1000);
  assert.match(afterUserOnly.label, /等待模型响应/);

  // 思考流式阶段
  const thinkingPhase = deriveAgentActivity({
    isRunning: true,
    locale: "zh",
    messages: [
      { id: "u1", role: "user", text: "hi", timestamp: 1000 },
      {
        id: "a1",
        role: "assistant",
        text: "",
        thinking: "先看目录结构",
        tools: [],
        timestamp: 2000,
        streaming: true
      }
    ]
  });
  assert.equal(thinkingPhase.phase, "thinking");
  assert.match(thinkingPhase.label, /深度思考/);

  // 正在执行工具
  const toolPhase = deriveAgentActivity({
    isRunning: true,
    locale: "zh",
    messages: [
      { id: "u1", role: "user", text: "hi", timestamp: 1000 },
      {
        id: "a1",
        role: "assistant",
        text: "",
        thinking: "先看目录结构",
        tools: [
          {
            id: "t1",
            name: "bash",
            argsSummary: "ls -la",
            status: "running",
            startedAt: 3500
          }
        ],
        timestamp: 2000,
        streaming: true
      }
    ]
  });
  assert.equal(toolPhase.phase, "tool");
  assert.equal(toolPhase.toolName, "bash");
  assert.equal(toolPhase.detail, "ls -la");
  assert.equal(toolPhase.startedAt, 3500);
  assert.match(toolPhase.label, /正在执行工具 bash/);

  // 工具执行完成但下一轮 assistant message 尚未开始
  const postToolWaiting = deriveAgentActivity({
    isRunning: true,
    locale: "en",
    messages: [
      { id: "u1", role: "user", text: "hi", timestamp: 1000 },
      {
        id: "a1",
        role: "assistant",
        text: "",
        thinking: "check workspace",
        tools: [{ id: "t1", name: "bash", argsSummary: "ls -la", status: "done", durationMs: 80 }],
        timestamp: 2000,
        streaming: true
      }
    ]
  });
  assert.equal(postToolWaiting.phase, "waiting");
  assert.match(postToolWaiting.label, /Tool finished/);

  // 正在输出正文
  const writingPhase = deriveAgentActivity({
    isRunning: true,
    locale: "zh",
    messages: [
      { id: "u1", role: "user", text: "hi", timestamp: 1000 },
      {
        id: "a2",
        role: "assistant",
        text: "已经为你编写完成：",
        timestamp: 4000,
        streaming: true
      }
    ]
  });
  assert.equal(writingPhase.phase, "writing");
  assert.match(writingPhase.label, /正在生成回复/);
});

test("formatToolOutput omits empty { content: [] } JSON noise and extracts text cleanly", async () => {
  const { formatToolOutput } = await loadMainModule("agent-bridge");

  assert.equal(formatToolOutput({ content: [] }), "");
  assert.equal(formatToolOutput({ content: [], details: {} }), "");
  assert.equal(formatToolOutput({ content: [], output: "fallback-text" }), "fallback-text");
  assert.equal(
    formatToolOutput({ content: [{ type: "text", text: "hello world" }] }),
    "hello world"
  );
  assert.equal(formatToolOutput("plain text"), "plain text");
  assert.equal(formatToolOutput(null), "");
  assert.equal(formatToolOutput(undefined), "");
});
