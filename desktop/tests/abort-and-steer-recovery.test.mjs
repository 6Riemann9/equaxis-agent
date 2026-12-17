import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import { desktopRoot, loadMainModule, repoRoot } from "./load-main.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const tmpBuildDir = fs.mkdtempSync(
  path.join(cacheBaseDir, `equaxis-abort-steer-${process.pid}-`)
);

after(() => {
  try {
    fs.rmSync(tmpBuildDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: 测试临时构建目录清理失败时静默忽略，避免阻塞进程退出
  }
});

const zustandWrapperPlugin = {
  name: "zustand-ssr-live-state",
  setup(buildApi) {
    buildApi.onResolve({ filter: /^zustand$/ }, (args) => {
      if (args.namespace === "zustand-wrapper") {
        return { path: "zustand", external: true };
      }
      return { path: "zustand", namespace: "zustand-wrapper" };
    });
    buildApi.onLoad({ filter: /.*/, namespace: "zustand-wrapper" }, () => ({
      contents: `
        import { create as realCreate } from "zustand";
        export * from "zustand";
        export const create = (fn) => {
          if (typeof fn !== "function") {
            return (inner) => create(inner);
          }
          return realCreate((set, get, api) => {
            api.getInitialState = () => api.getState();
            return fn(set, get, api);
          });
        };
      `,
      loader: "js"
    }));
  }
};

await Promise.all([
  build({
    stdin: {
      contents: [
        'export { PiRpcAdapter } from "./src/main/pi-rpc-adapter.ts";',
        'export { ManagedPiRpcClient } from "./src/main/pi-rpc-transport.ts";',
        'export { handlePiRpcEvent } from "./src/main/pi-rpc/pi-rpc-event-handler.ts";'
      ].join("\n"),
      resolveDir: desktopRoot,
      loader: "ts"
    },
    outfile: path.join(tmpBuildDir, "rpc-bundle.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    alias: getProtocolEsbuildAlias(repoRoot),
    external: ["electron", "ws", "@earendil-works/*", "fsevents"],
    logLevel: "silent"
  }),
  build({
    stdin: {
      contents: [
        'export { useDesktopStore, reduceAgentEvent } from "./src/renderer/store/slices/session-slice.ts";'
      ]
        .join("\n")
        .replace(
          'export { useDesktopStore, reduceAgentEvent } from "./src/renderer/store/slices/session-slice.ts";',
          [
            'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
            'export { reduceAgentEvent } from "./src/renderer/store/slices/session/session-event-reducer.ts";',
            'export { deriveAgentActivity } from "./src/renderer/lib/agent-activity.ts";'
          ].join("\n")
        ),
      resolveDir: desktopRoot,
      loader: "ts"
    },
    outfile: path.join(tmpBuildDir, "renderer-bundle.mjs"),
    bundle: true,
    splitting: false,
    platform: "browser",
    format: "esm",
    target: "es2022",
    tsconfig: path.join(desktopRoot, "tsconfig.json"),
    external: [
      "react",
      "react/*",
      "react-dom",
      "react-dom/*",
      "lucide-react",
      "zustand",
      "zustand/*"
    ],
    plugins: [zustandWrapperPlugin],
    logLevel: "silent"
  })
]);

const { AgentBridge, mapSessionMessagesToChat } = await loadMainModule("agent-bridge");
const { EquaxisServices } = await loadMainModule("equaxis-services");
const { NativeClient } = await loadMainModule("native-client");
const { PiRpcAdapter, ManagedPiRpcClient, handlePiRpcEvent } = await import(
  pathToFileURL(path.join(tmpBuildDir, "rpc-bundle.mjs")).href
);
const { useDesktopStore, reduceAgentEvent, deriveAgentActivity } = await import(
  pathToFileURL(path.join(tmpBuildDir, "renderer-bundle.mjs")).href
);

async function waitForCondition(predicate, timeoutMs = 6000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
}

function readJsonLines(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("用例1：手动停止(abort)耗时未完成时立刻发送新消息，先清队再等待 abort 完成且以普通 prompt 正常回复", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-abort-race-"));
  const workDir = path.join(tempDir, "repo");
  fs.mkdirSync(workDir, { recursive: true });
  const cmdLogPath = path.join(tempDir, "cmds.jsonl");
  const mockCliPath = path.join(tempDir, "mock-abort-race-cli.mjs");

  fs.writeFileSync(
    mockCliPath,
    `
import fs from "node:fs";
import readline from "node:readline";

const logFile = ${JSON.stringify(cmdLogPath)};
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));

let promptSeq = 0;
let running = false;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  fs.appendFileSync(logFile, JSON.stringify({
    pid: process.pid,
    type: cmd.type,
    message: cmd.message ?? null,
    streamingBehavior: cmd.streamingBehavior ?? null
  }) + "\\n");

  if (cmd.type === "clear_queue") {
    emit({ id: cmd.id, type: "response", command: "clear_queue", success: true, data: { steering: [], followUp: [] } });
    return;
  }

  if (cmd.type === "abort") {
    setTimeout(() => {
      running = false;
      emit({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "bash", result: { content: [{ type: "text", text: "Operation aborted" }] }, isError: true });
      emit({ type: "message_start", message: { role: "assistant", provider: "magpie", model: "deepseek" } });
      emit({ type: "message_end", message: { role: "assistant", stopReason: "aborted", errorMessage: "Request was aborted", content: [] } });
      emit({ type: "turn_end" });
      emit({ type: "agent_end" });
      emit({ type: "agent_settled", aborted: true });
      emit({ id: cmd.id, type: "response", command: "abort", success: true });
    }, 150);
    return;
  }

  if (cmd.type === "prompt") {
    promptSeq += 1;
    if (promptSeq === 1) {
      running = true;
      emit({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      emit({ type: "agent_start" });
      emit({ type: "turn_start" });
      emit({ type: "message_start", message: { role: "assistant", provider: "magpie", model: "deepseek" } });
      emit({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "bash", args: { command: "Start-Sleep 180" } });
      return;
    }
    if (running && cmd.streamingBehavior === "steer") {
      emit({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "queued" } });
      return;
    }
    emit({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    emit({ type: "agent_start" });
    emit({ type: "turn_start" });
    emit({ type: "message_start", message: { role: "assistant", provider: "magpie", model: "deepseek" } });
    emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "recovered-ok" } });
    emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "recovered-ok" }] } });
    emit({ type: "turn_end" });
    emit({ type: "agent_end" });
    emit({ type: "agent_settled", aborted: false });
    return;
  }

  emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
});
    `.trim(),
    "utf8"
  );

  const nativeClient = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: path.join(os.tmpdir(), "nonexistent-native.exe")
  });
  const services = new EquaxisServices({ repoRoot });
  const bridge = new AgentBridge({
    repoRoot,
    nativeClient,
    services,
    settingsFile: path.join(tempDir, "settings.json"),
    piAgentHomeDir: path.join(tempDir, "pi-home"),
    cliPath: mockCliPath
  });

  t.after(async () => {
    await bridge.dispose();
    await nativeClient.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const events = [];
  const off = bridge.onAgentEvent((ev) => events.push(ev));
  t.after(off);

  const created = await bridge.sessionsCreate({ cwd: workDir, permissionMode: "auto" });
  await bridge.agentSend({
    sessionId: created.session.id,
    cwd: workDir,
    sessionFile: created.session.path,
    message: "first long task",
    permissionMode: "auto"
  });

  await waitForCondition(() => events.some((e) => e.type === "tool_start" && e.tool?.id === "tc-1"));

  const abortPromise = bridge.agentAbort({ sessionId: created.session.id });
  await new Promise((r) => setTimeout(r, 15));
  const secondSendPromise = bridge.agentSend({
    sessionId: created.session.id,
    cwd: workDir,
    sessionFile: created.session.path,
    message: "after abort",
    permissionMode: "auto"
  });

  const [, sendRes] = await Promise.all([abortPromise, secondSendPromise]);
  assert.equal(sendRes.accepted, true);
  assert.equal(sendRes.disposition, "started");

  const gotReply = await waitForCondition(() =>
    events.some((e) => e.type === "text_delta" && e.delta.includes("recovered-ok"))
  );
  assert.ok(gotReply, "新消息必须在手动停止后正常收到回复");

  const cmds = readJsonLines(cmdLogPath);
  const clearIdx = cmds.findIndex((c) => c.type === "clear_queue");
  const abortIdx = cmds.findIndex((c) => c.type === "abort");
  const secondPrompt = cmds.filter((c) => c.type === "prompt")[1];
  assert.ok(clearIdx >= 0, "abort 前应调用 clear_queue 清空残留队列");
  assert.ok(clearIdx < abortIdx, "clear_queue 应在 abort 之前触发");
  assert.equal(secondPrompt?.message, "after abort");
  assert.equal(secondPrompt?.streamingBehavior, null, "等待 abort 完成后发出新消息不得携带 steer");
});

test("用例2：abort 超时卡死时强制回收子进程并解锁，下一次发送自动重建新 PID 并正常回复", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-abort-hang-"));
  const workDir = path.join(tempDir, "repo");
  fs.mkdirSync(workDir, { recursive: true });
  const cmdLogPath = path.join(tempDir, "cmds.jsonl");
  const mockCliPath = path.join(tempDir, "mock-abort-hang-cli.mjs");

  fs.writeFileSync(
    mockCliPath,
    `
import fs from "node:fs";
import readline from "node:readline";

const logFile = ${JSON.stringify(cmdLogPath)};
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));

const priorEntries = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split(/\\r?\\n/).filter(Boolean) : [];
const isSecondProcess = priorEntries.length > 0;
fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, type: "boot", argv: process.argv.slice(2) }) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, type: cmd.type, message: cmd.message ?? null }) + "\\n");

  if (cmd.type === "abort" && !isSecondProcess) {
    // 故意不回复 abort，模拟阻塞卡死进程
    return;
  }

  if (cmd.type === "prompt") {
    emit({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    emit({ type: "agent_start" });
    emit({ type: "turn_start" });
    emit({ type: "message_start", message: { role: "assistant", provider: "magpie", model: "deepseek" } });
    if (isSecondProcess) {
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "reborn-ok" } });
      emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "reborn-ok" }] } });
      emit({ type: "turn_end" });
      emit({ type: "agent_end" });
      emit({ type: "agent_settled", aborted: false });
    }
    return;
  }

  emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
});
    `.trim(),
    "utf8"
  );

  const nativeClient = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: path.join(os.tmpdir(), "nonexistent-native.exe")
  });
  const services = new EquaxisServices({ repoRoot });
  const bridge = new AgentBridge({
    repoRoot,
    nativeClient,
    services,
    settingsFile: path.join(tempDir, "settings.json"),
    piAgentHomeDir: path.join(tempDir, "pi-home"),
    cliPath: mockCliPath,
    backendFactory: () =>
      new PiRpcAdapter({
        repoRoot,
        cliPath: mockCliPath,
        loadPiModule: async () => ({
          RpcClient: class extends ManagedPiRpcClient {
            constructor(opts) {
              super({ ...opts, repoRoot, requestTimeoutMs: 5000 });
            }
            async abort(timeoutMs) {
              return await super.abort(timeoutMs ?? 180);
            }
          }
        })
      })
  });

  t.after(async () => {
    await bridge.dispose();
    await nativeClient.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const events = [];
  const off = bridge.onAgentEvent((ev) => events.push(ev));
  t.after(off);

  const isolatedSessionFile = path.join(tempDir, "hang-session.jsonl");
  fs.writeFileSync(
    isolatedSessionFile,
    JSON.stringify({ type: "session", version: 3, id: "s-hang-1", cwd: workDir }) + "\n",
    "utf8"
  );
  await bridge.agentSend({
    sessionId: "s-hang-1",
    cwd: workDir,
    sessionFile: isolatedSessionFile,
    message: "hang forever",
    permissionMode: "auto"
  });
  await waitForCondition(() =>
    events.some((e) => e.type === "status" && e.isRunning === true)
  );

  await bridge.agentAbort({ sessionId: "s-hang-1" });
  assert.equal(
    events.some((e) => e.type === "status" && e.isRunning === false),
    true,
    "abort 超时回收后必须恢复空闲 status(false)"
  );

  await bridge.agentSend({
    sessionId: "s-hang-1",
    cwd: workDir,
    sessionFile: isolatedSessionFile,
    message: "recover after hang",
    permissionMode: "auto"
  });

  const recovered = await waitForCondition(() =>
    events.some((e) => e.type === "text_delta" && e.delta.includes("reborn-ok"))
  );
  assert.ok(recovered, "回收卡死进程后发送新消息必须重建进程并恢复回复");

  const cmds = readJsonLines(cmdLogPath);
  const boots = cmds.filter((c) => c.type === "boot");
  assert.equal(boots.length, 2);
  assert.notEqual(boots[0].pid, boots[1].pid);
  assert.ok(boots[1].argv.includes("--session"));
});

test("用例3：工具执行阻塞或流式等待卡顿期间发话插队(steer)，立即可打断并回复且超时可透明重建", async (t) => {
  // 3a & 3b: 同进程打断阻塞中的 tool_execution_start 与无增量 message_start
  {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-steer-int-"));
    const workDir = path.join(tempDir, "repo");
    fs.mkdirSync(workDir, { recursive: true });
    const cmdLogPath = path.join(tempDir, "cmds.jsonl");
    const mockCliPath = path.join(tempDir, "mock-steer-int-cli.mjs");

    fs.writeFileSync(
      mockCliPath,
      `
import fs from "node:fs";
import readline from "node:readline";

const logFile = ${JSON.stringify(cmdLogPath)};
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));

let phase = "idle";

rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  fs.appendFileSync(logFile, JSON.stringify({
    pid: process.pid,
    type: cmd.type,
    message: cmd.message ?? null,
    streamingBehavior: cmd.streamingBehavior ?? null
  }) + "\\n");

  if (cmd.type === "clear_queue") {
    emit({ id: cmd.id, type: "response", command: "clear_queue", success: true, data: {} });
    return;
  }

  if (cmd.type === "abort") {
    if (phase === "tool") {
      emit({ type: "tool_execution_end", toolCallId: "tc-sleep", toolName: "bash", result: { content: [{ type: "text", text: "Operation aborted" }] }, isError: true });
    }
    emit({ type: "message_end", message: { role: "assistant", stopReason: "aborted", errorMessage: "Request was aborted", content: [] } });
    emit({ type: "turn_end" });
    emit({ type: "agent_end" });
    emit({ type: "agent_settled", aborted: true });
    phase = "idle";
    emit({ id: cmd.id, type: "response", command: "abort", success: true });
    return;
  }

  if (cmd.type === "prompt") {
    const msg = String(cmd.message ?? "");
    emit({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    emit({ type: "agent_start" });
    emit({ type: "turn_start" });
    emit({ type: "message_start", message: { role: "assistant", provider: "magpie", model: "deepseek" } });

    if (msg.includes("START_TOOL_BLOCK")) {
      phase = "tool";
      emit({ type: "tool_execution_start", toolCallId: "tc-sleep", toolName: "bash", args: { command: "Start-Sleep 180" } });
      return;
    }
    if (msg.includes("START_MSG_WAIT")) {
      phase = "wait";
      return;
    }

    phase = "idle";
    const tag = msg.includes("STEER_TOOL") ? "steered-tool-ok" : "steered-wait-ok";
    emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: tag } });
    emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: tag }] } });
    emit({ type: "turn_end" });
    emit({ type: "agent_end" });
    emit({ type: "agent_settled", aborted: false });
    return;
  }

  emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
});
      `.trim(),
      "utf8"
    );

    const nativeClient = new NativeClient({
      desktopRoot,
      repoRoot,
      binaryPath: path.join(os.tmpdir(), "nonexistent-native.exe")
    });
    const services = new EquaxisServices({ repoRoot });
    const bridge = new AgentBridge({
      repoRoot,
      nativeClient,
      services,
      settingsFile: path.join(tempDir, "settings.json"),
      piAgentHomeDir: path.join(tempDir, "pi-home"),
      cliPath: mockCliPath
    });

    t.after(async () => {
      await bridge.dispose();
      await nativeClient.dispose();
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    const events = [];
    const off = bridge.onAgentEvent((ev) => events.push(ev));
    t.after(off);

    const created = await bridge.sessionsCreate({ cwd: workDir, permissionMode: "auto" });

    // 3a: 工具阻塞中发话插队
    await bridge.agentSend({
      sessionId: created.session.id,
      cwd: workDir,
      sessionFile: created.session.path,
      message: "START_TOOL_BLOCK",
      permissionMode: "auto"
    });
    await waitForCondition(() => events.some((e) => e.type === "tool_start" && e.tool?.id === "tc-sleep"));

    const eventsBeforeSteerA = events.length;
    await bridge.agentSend({
      sessionId: created.session.id,
      cwd: workDir,
      sessionFile: created.session.path,
      message: "STEER_TOOL",
      streamingBehavior: "steer",
      permissionMode: "auto"
    });
    const gotA = await waitForCondition(() =>
      events.some((e) => e.type === "text_delta" && e.delta.includes("steered-tool-ok"))
    );
    assert.ok(gotA, "工具执行阻塞期间插队必须打断工具并立刻得到新回复");
    await waitForCondition(() =>
      events.slice(eventsBeforeSteerA).some((e) => e.type === "status" && e.isRunning === false)
    );
    const steerSlice = events.slice(eventsBeforeSteerA);
    const replyIdxA = steerSlice.findIndex((e) => e.type === "text_delta" && e.delta.includes("steered-tool-ok"));
    const falseStopBeforeReply = steerSlice
      .slice(0, replyIdxA)
      .some((e) => e.type === "agent_end" || (e.type === "status" && e.isRunning === false));
    assert.equal(falseStopBeforeReply, false, "插队打断过渡期间不应向前端泄露虚假 agent_end / status:false");

    // 3b: 模型流式等待无输出期间发话插队
    await bridge.agentSend({
      sessionId: created.session.id,
      cwd: workDir,
      sessionFile: created.session.path,
      message: "START_MSG_WAIT",
      permissionMode: "auto"
    });
    await waitForCondition(() =>
      events.filter((e) => e.type === "message_start").length >= 3
    );

    await bridge.agentSend({
      sessionId: created.session.id,
      cwd: workDir,
      sessionFile: created.session.path,
      message: "STEER_WAIT",
      streamingBehavior: "steer",
      permissionMode: "auto"
    });
    const gotB = await waitForCondition(() =>
      events.some((e) => e.type === "text_delta" && e.delta.includes("steered-wait-ok"))
    );
    assert.ok(gotB, "等待模型响应卡顿时插队必须打断旧请求并立刻回复");

    const cmds = readJsonLines(cmdLogPath);
    const pids = new Set(cmds.map((c) => c.pid));
    assert.equal(pids.size, 1, "可中断情况下 steer 应在同 PID 内完成打断与重发");
    const steerPrompts = cmds.filter((c) => c.type === "prompt" && String(c.message).includes("STEER_"));
    assert.equal(steerPrompts.length, 2);
    assert.equal(steerPrompts[0].streamingBehavior, null);
    assert.equal(steerPrompts[1].streamingBehavior, null);
  }

  // 3c: 插队打断时的 abort 超时 → 重建进程恢复可用态，但严禁自动重发在途状态不确定的插队消息
  {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-steer-timeout-"));
    const workDir = path.join(tempDir, "repo");
    fs.mkdirSync(workDir, { recursive: true });
    const cmdLogPath = path.join(tempDir, "cmds.jsonl");
    const mockCliPath = path.join(tempDir, "mock-steer-timeout-cli.mjs");

    fs.writeFileSync(
      mockCliPath,
      `
import fs from "node:fs";
import readline from "node:readline";

const logFile = ${JSON.stringify(cmdLogPath)};
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));

const prior = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split(/\\r?\\n/).filter(Boolean) : [];
const isSecond = prior.length > 0;
fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, type: "boot" }) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, type: cmd.type, message: cmd.message ?? null }) + "\\n");
  if (cmd.type === "abort" && !isSecond) return;
  if (cmd.type === "prompt") {
    emit({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    emit({ type: "agent_start" });
    emit({ type: "turn_start" });
    emit({ type: "message_start", message: { role: "assistant", provider: "magpie", model: "deepseek" } });
    if (!isSecond) {
      emit({ type: "tool_execution_start", toolCallId: "tc-hung", toolName: "bash", args: { command: "hang" } });
      return;
    }
    emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "steered-recycled-ok" } });
    emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "steered-recycled-ok" }] } });
    emit({ type: "turn_end" });
    emit({ type: "agent_end" });
    emit({ type: "agent_settled", aborted: false });
    return;
  }
  emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
});
      `.trim(),
      "utf8"
    );

    const nativeClient = new NativeClient({
      desktopRoot,
      repoRoot,
      binaryPath: path.join(os.tmpdir(), "nonexistent-native.exe")
    });
    const services = new EquaxisServices({ repoRoot });
    const bridge = new AgentBridge({
      repoRoot,
      nativeClient,
      services,
      settingsFile: path.join(tempDir, "settings.json"),
      piAgentHomeDir: path.join(tempDir, "pi-home"),
      cliPath: mockCliPath,
      backendFactory: () =>
        new PiRpcAdapter({
          repoRoot,
          cliPath: mockCliPath,
          loadPiModule: async () => ({
            RpcClient: class extends ManagedPiRpcClient {
              constructor(opts) {
                super({ ...opts, repoRoot, requestTimeoutMs: 5000 });
              }
              async abort(timeoutMs) {
                return await super.abort(timeoutMs ?? 180);
              }
            }
          })
        })
    });

    t.after(async () => {
      await bridge.dispose();
      await nativeClient.dispose();
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    const events = [];
    const off = bridge.onAgentEvent((ev) => events.push(ev));
    t.after(off);

    const created = await bridge.sessionsCreate({ cwd: workDir, permissionMode: "auto" });
    await bridge.agentSend({
      sessionId: created.session.id,
      cwd: workDir,
      sessionFile: created.session.path,
      message: "start hung",
      permissionMode: "auto"
    });
    await waitForCondition(() => events.some((e) => e.type === "tool_start" && e.tool?.id === "tc-hung"));

    await assert.rejects(
      () =>
        bridge.agentSend({
          sessionId: created.session.id,
          cwd: workDir,
          sessionFile: created.session.path,
          message: "steer timeout recover",
          streamingBehavior: "steer",
          permissionMode: "auto"
        }),
      /未自动重发|请求是否已发出不确定|检查上下文/
    );
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      events.some((e) => e.type === "text_delta" && e.delta.includes("steered-recycled-ok")),
      false,
      "中断重启后绝不能自动重发在途状态不确定的消息"
    );

    const manualRetryRes = await bridge.agentSend({
      sessionId: created.session.id,
      cwd: workDir,
      sessionFile: created.session.path,
      message: "manual retry after recycle",
      permissionMode: "auto"
    });
    assert.equal(manualRetryRes.accepted, true);

    const got = await waitForCondition(() =>
      events.some((e) => e.type === "text_delta" && e.delta.includes("steered-recycled-ok"))
    );
    assert.ok(got, "进程重建恢复可用态后，用户手动重试必须可以正常发出并收到回复");
  }
});

test("用例4：协作式 steer 撞上回合结束的 alreadySettled 误判与滞留队列自动兜底重发", async (t) => {
  // 4a: 旧回合先 emit agent_settled 再响应 prompt(started)，不得误 emit status(false)
  {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-steer-race-a-"));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

    let rpcInstance;
    class FakeRaceRpcClient {
      constructor() {
        rpcInstance = this;
        this.listeners = new Set();
        this.process = {
          pid: 1001,
          stdin: { writable: true, destroyed: false, write() {}, destroy() {} },
          stdout: { destroy() {} },
          stderr: { destroy() {} },
          once() {}
        };
      }
      async start() {}
      async stop() {}
      onEvent(fn) {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
      }
      emitRaw(ev) {
        for (const fn of this.listeners) fn(ev);
      }
      getStderr() {
        return "";
      }
      async prompt(msg) {
        if (msg === "first") {
          this.emitRaw({ type: "agent_start" });
          return "started";
        }
        // 旧回合刚好此时 settled（turn 未开始所以未发 turn_start）
        this.emitRaw({ type: "agent_settled", aborted: false });
        return "started";
      }
      async abort() {}
      async setModel() {}
      async setThinkingLevel() {}
      async getState() {
        return { pendingMessageCount: 0 };
      }
      async getAvailableModels() {
        return [];
      }
      async getCommands() {
        return [];
      }
    }

    const adapter = new PiRpcAdapter({
      repoRoot,
      loadPiModule: async () => ({ RpcClient: FakeRaceRpcClient })
    });
    const events = [];
    adapter.onEvent((ev) => events.push(ev));

    await adapter.start({ sessionId: "s-race-a", cwd: tempDir, permissionMode: "auto" });
    await adapter.prompt({ message: "first" });
    const countBeforeSteer = events.length;
    const res = await adapter.prompt({ message: "steer-started", streamingBehavior: "steer" });
    assert.equal(res.disposition, "started");
    assert.equal((await adapter.getState()).isRunning, true);

    const statusAfter = events.slice(countBeforeSteer).filter((e) => e.type === "status");
    assert.equal(
      statusAfter.at(-1)?.isRunning,
      true,
      "新回合以 started 启动时，最终运行态必须恢复为 true 且不能被旧回合的 settledCounter 覆盖为 false"
    );
    assert.equal(
      statusAfter.filter((e) => e.isRunning === false).length,
      1,
      "新回合 started 返回后不应追加第二个虚假 status(false)"
    );
    assert.ok(rpcInstance);
    await adapter.stop();
  }

  // 4b: 协作式 steer 返回 queued 且恰好旧回合结束（isStreaming=false, pendingMessageCount=1），自动 clear_queue 并重发
  {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-steer-race-b-"));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

    const promptCalls = [];
    let clearQueueCalls = 0;
    let queuedCount = 0;

    class FakeQueuedRpcClient {
      constructor() {
        this.listeners = new Set();
        this.process = {
          pid: 1002,
          stdin: { writable: true, destroyed: false, write() {}, destroy() {} },
          stdout: { destroy() {} },
          stderr: { destroy() {} },
          once() {}
        };
      }
      async start() {}
      async stop() {}
      onEvent(fn) {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
      }
      emitRaw(ev) {
        for (const fn of this.listeners) fn(ev);
      }
      getStderr() {
        return "";
      }
      async clearQueue() {
        clearQueueCalls += 1;
        queuedCount = 0;
        return { steering: ["orphan-steer"], followUp: [] };
      }
      async prompt(msg, _images, behavior) {
        promptCalls.push({ msg, behavior: behavior ?? null });
        if (msg === "first") {
          this.emitRaw({ type: "agent_start" });
          return "started";
        }
        if (behavior === "steer") {
          queuedCount = 1;
          this.emitRaw({ type: "agent_settled", aborted: false });
          return "queued";
        }
        this.emitRaw({ type: "agent_start" });
        this.emitRaw({ type: "message_start", message: { role: "assistant" } });
        this.emitRaw({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "rescued-ok" } });
        this.emitRaw({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "rescued-ok" }] } });
        this.emitRaw({ type: "agent_end" });
        this.emitRaw({ type: "agent_settled", aborted: false });
        return "started";
      }
      async abort() {}
      async setModel() {}
      async setThinkingLevel() {}
      async getState() {
        return { isStreaming: false, pendingMessageCount: queuedCount };
      }
      async getAvailableModels() {
        return [];
      }
      async getCommands() {
        return [];
      }
    }

    const adapter = new PiRpcAdapter({
      repoRoot,
      loadPiModule: async () => ({ RpcClient: FakeQueuedRpcClient })
    });
    const events = [];
    adapter.onEvent((ev) => events.push(ev));

    await adapter.start({ sessionId: "s-race-b", cwd: tempDir, permissionMode: "auto" });
    await adapter.prompt({ message: "first" });
    const res = await adapter.prompt({ message: "orphan-steer", streamingBehavior: "steer" });

    assert.equal(res.disposition, "started");
    assert.equal(clearQueueCalls, 1);
    assert.deepEqual(promptCalls.slice(1), [
      { msg: "orphan-steer", behavior: "steer" },
      { msg: "orphan-steer", behavior: null }
    ]);
    assert.equal(
      events.some((e) => e.type === "text_delta" && e.delta === "rescued-ok"),
      true
    );
    await adapter.stop();
  }
});

test("用例5：空白中止助手卡片清理、工具异常结算、Plan 防误标、历史映射与活动状态条准确性", () => {
  // 5a: handlePiRpcEvent 在 stopReason === 'aborted' 时透传 aborted:true 且 plan 模式不标 planPending
  const emitted = [];
  const streamState = {
    isRunning: true,
    currentMessageId: null,
    lastAssistantMessageId: null,
    agentStartCounter: 1,
    settledCounter: 0,
    turnInProgress: false,
    interruptingForSteer: false
  };
  const ctx = {
    sessionId: "s-evt",
    permissionMode: "plan",
    isSandboxed: () => false,
    pendingApprovalDialogs: new Map(),
    stagedStructuredEvents: [],
    sessionApprovalRules: [],
    sendExtensionUiResponse: () => {},
    emit: (ev) => emitted.push(ev),
    streamState,
    activeTools: new Map(),
    toolMessageByCallId: new Map()
  };

  handlePiRpcEvent(ctx, { type: "message_start", message: { role: "assistant", provider: "magpie", model: "ds" } });
  handlePiRpcEvent(ctx, { type: "message_end", message: { role: "assistant", stopReason: "aborted", errorMessage: "Request was aborted", content: [] } });

  const msgEnd = emitted.find((e) => e.type === "message_end");
  assert.ok(msgEnd);
  assert.equal(msgEnd.aborted, true);
  assert.notEqual(msgEnd.planPending, true);

  // 5b: reduceAgentEvent 清理空白中止卡片，并把有内容卡片上的 running 工具结算为 aborted
  const baseState = {
    activeSessionId: "s-red",
    activeModel: null,
    sessions: [
      { id: "s-red", path: "s-red.jsonl", cwd: ".", name: "s", createdAt: "", updatedAt: "", messageCount: 0, firstMessage: "", isRunning: true, permissionMode: "default" }
    ],
    streamingSessionIds: ["s-red"],
    messagesBySession: {
      "s-red": [
        { id: "u1", role: "user", text: "hi", timestamp: 1 },
        { id: "m-blank", role: "assistant", text: "", thinking: "", tools: [], timestamp: 2, streaming: true }
      ]
    },
    messageWindowBySession: {},
    sessionAccessOrder: ["s-red"],
    approvals: [],
    taskGraphsBySession: {},
    swarmsById: {},
    activeSwarmId: null
  };

  const patchBlank = reduceAgentEvent(baseState, {
    sessionId: "s-red",
    type: "message_end",
    messageId: "m-blank",
    aborted: true
  });
  assert.deepEqual(
    patchBlank.messagesBySession["s-red"].map((m) => m.id),
    ["u1"],
    "空白中止助手消息必须从消息列表移除，不能残留空白头"
  );

  const stateWithTool = {
    ...baseState,
    messagesBySession: {
      "s-red": [
        {
          id: "m-tool",
          role: "assistant",
          text: "",
          thinking: "running check",
          tools: [{ id: "tc-1", name: "bash", argsSummary: "sleep", status: "running", startedAt: 100 }],
          timestamp: 2,
          streaming: true
        }
      ]
    }
  };
  const patchTool = reduceAgentEvent(stateWithTool, {
    sessionId: "s-red",
    type: "status",
    isRunning: false
  });
  assert.equal(patchTool.messagesBySession["s-red"][0].streaming, false);
  assert.equal(patchTool.messagesBySession["s-red"][0].tools[0].status, "aborted");

  // 5c: mapSessionMessagesToChat 跳过空白 aborted 占位消息，保留有效内容与普通 error 消息
  const mapped = mapSessionMessagesToChat([
    { role: "user", content: [{ type: "text", text: "q1" }], timestamp: 1 },
    { role: "assistant", provider: "magpie", model: "ds", stopReason: "aborted", errorMessage: "Request was aborted", content: [], timestamp: 2 },
    { role: "assistant", provider: "magpie", model: "ds", stopReason: "aborted", errorMessage: "Request was aborted", content: [{ type: "text", text: "partial answer" }], timestamp: 3 },
    { role: "assistant", provider: "magpie", model: "ds", stopReason: "error", errorMessage: "rate limited", content: [], timestamp: 4 }
  ]);
  assert.equal(mapped.length, 3);
  assert.equal(mapped[1].text, "partial answer");
  assert.match(mapped[2].text, /rate limited/);

  // 5d: deriveAgentActivity 在插入插队用户消息后，如前序工具仍在 running，仍展示工具状态而非等待模型响应
  const activity = deriveAgentActivity({
    isRunning: true,
    locale: "zh",
    messages: [
      { id: "u1", role: "user", text: "run", timestamp: 1000 },
      {
        id: "a1",
        role: "assistant",
        text: "",
        tools: [{ id: "tc-1", name: "bash", argsSummary: "Start-Sleep", status: "running", startedAt: 1010 }],
        timestamp: 1005,
        streaming: true
      },
      { id: "u2", role: "user", text: "？", timestamp: 2000 }
    ]
  });
  assert.equal(activity?.phase, "tool");
  assert.equal(activity?.toolName, "bash");
});

test("用例6：Renderer abortAgent 同步释放运行态且后续 sendPrompt 等待在途 abort 完成后以普通消息发出", async (t) => {
  const prevWindow = globalThis.window;
  let resolveAbortIpc;
  const abortPromiseFromIpc = new Promise((resolve) => {
    resolveAbortIpc = resolve;
  });
  const sentCalls = [];
  let abortReleased = false;

  globalThis.window = {
    equaxis: {
      isElectron: true,
      platform: "win32",
      getBootstrap: async () => ({
        defaultCwd: "D:\\proj",
        equaxisVersion: "1.0.0",
        piVersion: "1.8.0",
        sandboxed: false,
        engineHealth: { ok: true, engine: "rust" },
        recentWorkspaces: []
      }),
      onAgentEvent: () => () => {},
      onPreviewEvent: () => () => {},
      sessionsList: async () => [],
      agentAbort: async () => {
        await abortPromiseFromIpc;
        abortReleased = true;
      },
      agentSend: async (p) => {
        sentCalls.push({ ...p, abortWasFinished: abortReleased });
        return { accepted: true, disposition: "started" };
      },
      approvalsList: async () => [],
      sessionApprovalRulesList: async () => [],
      backgroundTasksSnapshot: async () => null
    }
  };
  t.after(() => {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  });

  useDesktopStore.setState({
    cwd: "D:\\proj",
    activeSessionCwd: "D:\\proj",
    activeSessionId: "s-ui-1",
    activeSessionPath: "D:\\proj\\s-ui-1.jsonl",
    sessions: [
      {
        id: "s-ui-1",
        path: "D:\\proj\\s-ui-1.jsonl",
        cwd: "D:\\proj",
        name: "S1",
        createdAt: "2026-12-07T00:00:00.000Z",
        updatedAt: "2026-12-07T00:00:00.000Z",
        messageCount: 1,
        firstMessage: "hi",
        isRunning: true,
        permissionMode: "auto"
      }
    ],
    streamingSessionIds: ["s-ui-1"],
    queuedPromptsBySession: {},
    messagesBySession: {
      "s-ui-1": [
        {
          id: "a-run",
          role: "assistant",
          text: "",
          tools: [{ id: "tc-run", name: "bash", argsSummary: "sleep", status: "running", startedAt: 100 }],
          timestamp: 100,
          streaming: true
        }
      ]
    },
    activeModel: { provider: "magpie", id: "auto/deepseek-v4.1-flash" },
    thinkingLevel: "medium",
    permissionNotice: null,
    approvals: [],
    backgroundTasks: null
  });

  const abortTask = useDesktopStore.getState().abortAgent();
  // 立即断言乐观 UI 已释放在途态，不再让用户看到“停止中却仍能 steer”
  assert.equal(useDesktopStore.getState().sessions[0].isRunning, false);
  assert.deepEqual(useDesktopStore.getState().streamingSessionIds, []);
  assert.equal(useDesktopStore.getState().messagesBySession["s-ui-1"][0].tools[0].status, "aborted");

  const sendTask = useDesktopStore.getState().sendPrompt("立即追问");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sentCalls.length, 0, "在途 agentAbort 未结束前不应提前调用 agentSend");

  resolveAbortIpc();
  const [, sentOk] = await Promise.all([abortTask, sendTask]);
  assert.equal(sentOk, true);
  assert.equal(sentCalls.length, 1);
  assert.equal(sentCalls[0].abortWasFinished, true);
  assert.equal(sentCalls[0].streamingBehavior, undefined);
  assert.equal(sentCalls[0].message, "立即追问");
});
