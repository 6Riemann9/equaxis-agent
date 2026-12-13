import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-gap-closure-${process.pid}-`));
const outfile = path.join(cacheDir, "bundle.mjs");

let compiledPromise = null;
async function loadHelpers() {
  if (!compiledPromise) {
    compiledPromise = (async () => {
      await build({
        stdin: {
          contents: `
            export { sanitizeUserFacingError } from "./src/renderer/lib/sanitize-notice.ts";
            export { formatVoiceErrorMessage } from "./src/renderer/lib/voice-dictation.ts";
            export { summarizeTurnWorkStats } from "./src/renderer/lib/chat-turn-groups.ts";
            export { resolveSlotScenePreset } from "./src/renderer/components/settings/model-presets.ts";
            export { mapSessionMessagesToChat } from "./src/main/agent-bridge/message-mapper.ts";
          `,
          resolveDir: desktopRoot,
          loader: "ts"
        },
        outfile,
        bundle: true,
        format: "esm",
        platform: "node",
        target: "node22",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        alias: {
          "@shared": path.join(desktopRoot, "src", "shared")
        }
      });
      return await import(pathToFileURL(outfile).href);
    })();
  }
  return await compiledPromise;
}

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  } catch {
    // catch-ok: 测试临时编译目录清理尽力而为
  }
});

test("Hub 错误映射：403 EFORBIDDENMODE、429 限流与 504 超时不再退化为 Internal server error", async () => {
  const { safeHubHttpErrorMessage } = await import(
    pathToFileURL(path.join(repoRoot, "src", "hub-daemon", "http-utils.mjs")).href
  );
  const { normalizePermissionMode } = await import(
    pathToFileURL(path.join(repoRoot, "src", "hub-daemon", "session-approvals.mjs")).href
  );

  assert.throws(
    () => normalizePermissionMode("bypass", "default", () => false),
    (err) => {
      assert.equal(err.code, "EFORBIDDENMODE");
      assert.equal(err.statusCode, 403);
      assert.match(safeHubHttpErrorMessage(err.statusCode, err.code, err), /isolated sandbox/i);
      return true;
    }
  );
  assert.equal(safeHubHttpErrorMessage(403, undefined), "Forbidden request");
  assert.equal(safeHubHttpErrorMessage(429, "ERATELIMIT"), "Model provider rate limit or quota exceeded");
  assert.equal(safeHubHttpErrorMessage(504, "ETIMEOUT"), "Operation timed out");
});

test("Renderer 报错清洗器：彻底剥离 Electron IPC 包装与 HubDaemonClientError 等子类前缀", async () => {
  const { sanitizeUserFacingError, formatVoiceErrorMessage } = await loadHelpers();

  const rawIpc =
    "Error invoking remote method 'equaxis:agentSend': HubDaemonClientError: Model provider rate limit exceeded";
  assert.equal(sanitizeUserFacingError(rawIpc), "Model provider rate limit exceeded");
  assert.equal(formatVoiceErrorMessage(rawIpc), "Model provider rate limit exceeded");

  const nested = "Error: Error invoking remote method 'equaxis:gitStatus': NativeClientError: ENOENT: no such file";
  assert.equal(sanitizeUserFacingError(nested), "ENOENT: no such file");
});

test("mapSessionMessagesToChat 保留历史消息真实 Usage（含 cacheRead/cacheWrite/costUsd）", async () => {
  const { mapSessionMessagesToChat } = await loadHelpers();

  const mapped = mapSessionMessagesToChat([
    {
      role: "assistant",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      timestamp: 1700000000000,
      content: [{ type: "text", text: "Done." }],
      usage: {
        input: 1200,
        output: 350,
        cacheRead: 8800,
        cacheWrite: 400,
        totalTokens: 10750,
        cost: { total: 0.0124 }
      }
    }
  ]);

  assert.equal(mapped.length, 1);
  assert.deepEqual(mapped[0].usage, {
    inputTokens: 1200,
    outputTokens: 350,
    cacheReadTokens: 8800,
    cacheWriteTokens: 400,
    totalTokens: 10750,
    costUsd: 0.0124
  });
});

test("history keeps shell isolation details and discards arbitrary result metadata", async () => {
  const { mapSessionMessagesToChat } = await loadHelpers();
  const execution = { effectiveTier: "os-sandbox", engine: "windows-restricted-token",
    networkIsolationMode: "proxy-env", networkEnforcedByKernel: false, exitCode: 1 };
  const messages = mapSessionMessagesToChat([
    { role: "assistant", content: [{ type: "toolCall", id: "sh1", name: "bash", arguments: { command: "cat file" } }] },
    { role: "toolResult", toolCallId: "sh1", toolName: "bash", isError: true,
      details: { equaxisExecution: { ...execution, env: "private" } }, content: [] }
  ]);
  assert.deepEqual(messages[0].tools[0].execution, execution);
  assert.equal(messages[0].tools[0].status, "error");
});

test("summarizeTurnWorkStats 补齐调研类工具统计与运行中活跃工具名", async () => {
  const { summarizeTurnWorkStats } = await loadHelpers();

  const msg = {
    id: "m1",
    role: "assistant",
    text: "",
    timestamp: 1000,
    streaming: true,
    tools: [
      { id: "t1", name: "read", argsSummary: "a.ts", status: "done" },
      { id: "t2", name: "grep", argsSummary: "foo", status: "done" },
      { id: "t3", name: "bash", argsSummary: "npm test", status: "running" }
    ]
  };
  const stats = summarizeTurnWorkStats({
    id: "m1",
    messages: [msg],
    processSteps: [msg],
    finalMessage: null,
    finalMessageIds: [],
    lastMessage: msg,
    memberMessageIds: ["m1"],
    isActive: true,
    hasPendingApproval: false,
    hasProcess: true,
    elapsedMs: 1200,
    stepCount: 1,
    toolCount: 3
  });
  assert.equal(stats.inspectCount, 2);
  assert.equal(stats.commandCount, 1);
  assert.equal(stats.activeToolName, "bash");
});

test("resolveSlotScenePreset 智能推导省钱混搭、旗舰深度与全本地离线槽位映射", async () => {
  const { resolveSlotScenePreset } = await loadHelpers();

  const models = [
    { provider: "anthropic", id: "claude-opus-4-6" },
    { provider: "deepseek", id: "deepseek-v4-flash" },
    { provider: "ollama", id: "qwen2.5-coder:32b", baseUrl: "http://127.0.0.1:11434/v1" }
  ];

  const balanced = resolveSlotScenePreset("balanced", models, { hasWorkspace: true });
  const bySlot = Object.fromEntries(balanced.assignments.map((a) => [a.slotId, `${a.provider}/${a.model}`]));
  assert.equal(bySlot.planner, "anthropic/claude-opus-4-6");
  assert.equal(bySlot.advisor, "anthropic/claude-opus-4-6");
  assert.equal(bySlot.worker, "deepseek/deepseek-v4-flash");
  assert.equal(bySlot.dream, "deepseek/deepseek-v4-flash");

  const flagship = resolveSlotScenePreset("flagship", models, { hasWorkspace: true });
  assert.ok(flagship.assignments.every((a) => a.model === "claude-opus-4-6"));

  const localOk = resolveSlotScenePreset("local", models, { hasWorkspace: true });
  assert.equal(localOk.assignments.length, 5);
  const endpoints = resolveSlotScenePreset("local", [
    { provider: "ollama-cloud", id: "x", baseUrl: "https://models.example.invalid/v1" },
    { provider: "magpie", id: "auto/x", baseUrl: "http://127.0.0.1:3425/v1" },
    { provider: "local-unverified", id: "z" },
    { provider: "personal", id: "y", baseUrl: "http://localhost:11434/v1" }
  ]);
  assert.deepEqual(endpoints.assignments.map(a => a.provider), Array(5).fill("personal"));
  assert.ok(localOk.assignments.every((a) => a.provider === "ollama"));

  const localMissing = resolveSlotScenePreset(
    "local",
    [{ provider: "openai", id: "gpt-5" }],
    { hasWorkspace: true }
  );
  assert.equal(localMissing.assignments.length, 0);
  assert.equal(localMissing.reasonKey, "sx.models.presetNoLocalModel");
});

test("Hub 事件脱敏器不得将 cacheWriteTokens / cacheReadTokens 误判为凭据而导致缓存命中率 NaN 消失", async () => {
  const { scrubValueSecrets } = await import(
    pathToFileURL(path.join(repoRoot, "src", "hub-daemon", "security-utils.mjs")).href
  );

  const event = {
    sessionId: "s-cache-1",
    type: "message_end",
    messageId: "m-1",
    usage: {
      inputTokens: 867,
      outputTokens: 1406,
      cacheReadTokens: 14592,
      cacheWriteTokens: 0,
      totalTokens: 16865,
      costUsd: 0.001017
    }
  };
  const scrubbed = scrubValueSecrets(event, "secret-hub-token-123456");
  assert.equal(scrubbed.usage.inputTokens, 867);
  assert.equal(scrubbed.usage.outputTokens, 1406);
  assert.equal(scrubbed.usage.cacheReadTokens, 14592);
  assert.equal(scrubbed.usage.cacheWriteTokens, 0);
  assert.equal(scrubbed.usage.totalTokens, 16865);
  assert.equal(typeof scrubbed.usage.cacheWriteTokens, "number");
  const denom =
    scrubbed.usage.inputTokens + scrubbed.usage.cacheReadTokens + scrubbed.usage.cacheWriteTokens;
  assert.equal(Math.round((scrubbed.usage.cacheReadTokens / denom) * 100), 94);
});
