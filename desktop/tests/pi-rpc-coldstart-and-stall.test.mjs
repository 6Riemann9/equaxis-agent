import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const tmpBuildDir = fs.mkdtempSync(
  path.join(os.tmpdir(), `equaxis-pi-rpc-coldstart-${process.pid}-`)
);
after(() => {
  fs.rmSync(tmpBuildDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

await build({
  entryPoints: ["pi-rpc-transport.ts", "pi-rpc-adapter.ts"].map((file) =>
    path.join(desktopRoot, "src", "main", file)
  ),
  outdir: tmpBuildDir,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  splitting: false,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["electron", "ws", "@earendil-works/*", "fsevents"],
  logLevel: "silent"
});

const [{ ManagedPiRpcClient, sanitizeRpcStartupStderr }, { PiRpcAdapter }] = await Promise.all([
  import(pathToFileURL(path.join(tmpBuildDir, "pi-rpc-transport.mjs")).href),
  import(pathToFileURL(path.join(tmpBuildDir, "pi-rpc-adapter.mjs")).href)
]);

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    for (let i = 0; i < 15; i += 1) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        return;
      } catch (err) {
        if (err?.code === "ENOENT" || i === 14) return;
        await new Promise((r) => setTimeout(r, 60));
      }
    }
  });
  return dir;
}

test("BUG-026: ManagedPiRpcClient 冷启动 get_state 握手等待就绪，且匹配模型时跳过冗余 set_model 并清除良性警告", async (t) => {
  const dir = makeTempDir(t, "equaxis-coldstart-");
  const cliPath = path.join(dir, "slow-boot-cli.mjs");
  const rpcLogPath = path.join(dir, "rpc.jsonl");

  fs.writeFileSync(
    cliPath,
    `
import fs from "node:fs";
import readline from "node:readline";
process.stderr.write("Warning: No project session found with id abc-123\\n");
setTimeout(() => {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("close", () => process.exit(0));
  rl.on("line", (line) => {
    if (!line.trim()) return;
    fs.appendFileSync(${JSON.stringify(rpcLogPath)}, line + "\\n", "utf8");
    const cmd = JSON.parse(line);
    if (cmd.type === "get_state") {
      process.stdout.write(JSON.stringify({
        id: cmd.id,
        type: "response",
        command: "get_state",
        success: true,
        data: {
          sessionId: "cold-1",
          model: { provider: "openai", id: "gpt-5" },
          thinkingLevel: "high"
        }
      }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} }) + "\\n");
    }
  });
}, 180);
`.trim(),
    "utf8"
  );

  const adapter = new PiRpcAdapter({ repoRoot, cliPath });
  const events = [];
  adapter.onEvent((e) => events.push(e));
  t.after(() => adapter.stop());

  await adapter.start({
    sessionId: "cold-1",
    cwd: dir,
    model: { provider: "openai", modelId: "gpt-5" },
    thinkingLevel: "high"
  });

  const rpcCommands = fs
    .readFileSync(rpcLogPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l).type);
  assert.deepEqual(rpcCommands, ["get_state"], "get_state 已返回一致模型与思考等级时应跳过冗余 set_model/set_thinking_level");
  assert.equal(events.some((e) => e.type === "system_notice"), false);
  await adapter.stop();

  // 验证良性 stderr 清理，并验证 setModel 超时报错不向气泡透出原始 No project session found 警告
  assert.equal(sanitizeRpcStartupStderr("Warning: No project session found with id xyz\nreal error"), "real error");

  const proc = new EventEmitter();
  proc.pid = 77777;
  proc.stdin = { writable: true, destroyed: false, write() {}, destroy() {} };
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  const noisyAdapter = new PiRpcAdapter({
    repoRoot,
    loadPiModule: async () => ({
      RpcClient: class {
        process = proc;
        onEvent() { return () => {}; }
        getStderr() { return "Warning: No project session found with id xyz"; }
        async start() {}
        async stop() {}
        async getState() { return {}; }
        async setModel() {
          throw new Error("Timeout waiting for response to set_model. Stderr: Warning: No project session found with id xyz");
        }
      }
    })
  });
  const noisyEvents = [];
  noisyAdapter.onEvent((e) => noisyEvents.push(e));
  await noisyAdapter.start({
    sessionId: "noisy-1",
    cwd: dir,
    model: { provider: "openai", modelId: "gpt-5" }
  });
  const warnNotice = noisyEvents.find((e) => e.type === "system_notice");
  assert.ok(warnNotice);
  assert.equal(warnNotice.message.includes("No project session found"), false);
});

test("BUG-026 & BUG-024: PiRpcAdapter 默认不自动重发在途假死，显式开启 autoRetryOnTtftStall 时才重试并显示序号", async (t) => {
  // 0) 默认行为：0-token TTFT 假死时绝不自动重发，发出清晰 error 与手动重试指引
  {
    const defaultPrompts = [];
    const defaultEvents = [];
    const defaultProc = new EventEmitter();
    defaultProc.pid = 88887;
    defaultProc.stdin = { writable: true, destroyed: false, write() {}, destroy() {} };
    let defaultEmit = null;

    const defaultAdapter = new PiRpcAdapter({
      repoRoot,
      ttftTimeoutMs: 45,
      streamIdleTimeoutMs: 180,
      loadPiModule: async () => ({
        RpcClient: class {
          process = defaultProc;
          onEvent(cb) {
            defaultEmit = cb;
            return () => { defaultEmit = null; };
          }
          getStderr() { return ""; }
          async start() {}
          async stop() {}
          async getState() { return {}; }
          async prompt(msg) {
            defaultPrompts.push(msg);
            queueMicrotask(() => {
              defaultEmit?.({ type: "agent_start" });
              defaultEmit?.({ type: "message_start", message: { role: "assistant" } });
            });
            return "started";
          }
          async abort() {
            defaultEmit?.({ type: "agent_end" });
            defaultEmit?.({ type: "agent_settled" });
          }
        }
      })
    });
    defaultAdapter.onEvent((e) => defaultEvents.push(e));
    t.after(() => defaultAdapter.stop());
    await defaultAdapter.start({ sessionId: "default-no-retry", cwd: process.cwd() });
    await defaultAdapter.prompt({ message: "hello" });

    const errDeadline = Date.now() + 2000;
    while (Date.now() < errDeadline && !defaultEvents.some((e) => e.type === "error" && /stream_stalled/.test(e.message))) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(defaultPrompts.length, 1, "默认情况下 TTFT 假死绝不可自动重发");
    assert.ok(
      defaultEvents.some((e) => e.type === "error" && /stream_stalled: 0-token TTFT timeout/.test(e.message) && /重试|编辑后重发/.test(e.message))
    );
  }

  const promptCalls = [];
  let emitFn = null;
  const proc = new EventEmitter();
  proc.pid = 88888;
  proc.stdin = { writable: true, destroyed: false, write() {}, destroy() {} };

  const adapter = new PiRpcAdapter({
    repoRoot,
    ttftTimeoutMs: 50,
    streamIdleTimeoutMs: 120,
    promptDedupWindowMs: 500,
    autoRetryOnTtftStall: true,
    loadPiModule: async () => ({
      RpcClient: class {
        process = proc;
        onEvent(cb) {
          emitFn = cb;
          return () => { emitFn = null; };
        }
        getStderr() { return ""; }
        async start() {}
        async stop() {}
        async getState() { return {}; }
        async prompt(msg) {
          promptCalls.push(msg);
          queueMicrotask(() => {
            emitFn?.({ type: "agent_start" });
            emitFn?.({ type: "message_start", message: { role: "assistant" } });
            if (promptCalls.length >= 2) {
              emitFn?.({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "recovered" } });
              emitFn?.({ type: "tool_execution_start", toolCallId: "tc-hold", toolName: "bash", args: { command: "echo hi" } });
            }
          });
          return "started";
        }
        async abort() {}
      }
    })
  });

  const events = [];
  adapter.onEvent((e) => events.push(e));
  t.after(() => adapter.stop());
  await adapter.start({ sessionId: "dedup-stall", cwd: process.cwd() });

  // 1) 短窗重复发送去重
  const first = await adapter.prompt({ message: "hello" });
  const dup = await adapter.prompt({ message: "hello" });
  assert.equal(first.disposition, "started");
  assert.equal(dup.disposition, "deduplicated");
  assert.equal(promptCalls.length, 1);

  // 2) 第 1 次 0-token TTFT 假死触发中止并自动重试（带 1/2 序号）
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && !events.some((e) => e.type === "text_delta" && e.delta === "recovered")) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(promptCalls.length, 2);
  assert.ok(events.some((e) => e.type === "system_notice" && /stream_stalled/.test(e.message) && /1\/2/.test(e.message)));

  // 3) 工具执行期间暂停 idle 超时，工具结束并静默超过 idleTimeoutMs 后触发 stream_stalled 错误且解锁状态
  await new Promise((r) => setTimeout(r, 160));
  assert.equal(events.some((e) => e.type === "error" && /stream_stalled/.test(e.message)), false);

  emitFn?.({ type: "tool_execution_end", toolCallId: "tc-hold", isError: false, result: { content: [{ type: "text", text: "ok" }] } });
  const errDeadline = Date.now() + 2000;
  while (Date.now() < errDeadline && !events.some((e) => e.type === "error" && /stream_stalled/.test(e.message))) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(events.some((e) => e.type === "error" && /stream_stalled: stream idle timeout/.test(e.message)));
  assert.equal(events.at(-1)?.type, "status");
  assert.equal(events.at(-1)?.isRunning, false);

  // 4) abort 后允许立即重发同内容
  await adapter.abort();
  const afterAbort = await adapter.prompt({ message: "hello" });
  assert.equal(afterAbort.disposition, "started");
});

test("ManagedPiRpcClient.start 对不存在的 cwd 精准提示 Workspace directory does not exist", async (t) => {
  const dir = makeTempDir(t, "equaxis-missing-cwd-");
  const missingCwd = path.join(dir, "deleted-subdir");
  const client = new ManagedPiRpcClient({
    repoRoot,
    cwd: missingCwd
  });

  await assert.rejects(
    () => client.start(),
    (err) => {
      assert.match(err.message, /Workspace directory does not exist/);
      assert.ok(err.message.includes("deleted-subdir"));
      assert.equal(/\bENOENT\b/.test(err.message), false);
      return true;
    }
  );
});

test("PiRpcAdapter 工具完成后新子回合 (turn_start) 0-token 假死按 ttftTimeoutMs 中止且绝不注入伪造 Continue 用户消息", async (t) => {
  let emitFn = null;
  const promptCalls = [];
  let abortCalls = 0;
  let activeThinking = "low";
  const proc = { pid: 9992, exitCode: null, signalCode: null, stdin: { writable: true, destroyed: false, write() {} } };

  const adapter = new PiRpcAdapter({
    repoRoot,
    ttftTimeoutMs: 55,
    streamIdleTimeoutMs: 600,
    loadPiModule: async () => ({
      RpcClient: class {
        process = proc;
        onEvent(cb) {
          emitFn = cb;
          return () => { emitFn = null; };
        }
        getStderr() { return ""; }
        async start() {}
        async stop() {}
        async getState() { return { thinkingLevel: activeThinking }; }
        async setThinkingLevel(reqLevel) {
          // 模拟服务端将不支持的 off 自动钳制为 low 并广播 thinking_level_changed
          activeThinking = reqLevel === "off" ? "low" : reqLevel;
          emitFn?.({ type: "thinking_level_changed", level: activeThinking });
        }
        async prompt(msg) {
          promptCalls.push(msg);
          queueMicrotask(() => {
            emitFn?.({ type: "agent_start" });
            emitFn?.({ type: "turn_start" });
            emitFn?.({ type: "message_start", message: { role: "assistant" } });
            emitFn?.({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "running tool" } });
            emitFn?.({ type: "tool_execution_start", toolCallId: "tc-adapter-sub", toolName: "bash", args: { command: "git status" } });
            emitFn?.({ type: "tool_execution_end", toolCallId: "tc-adapter-sub", isError: false, result: { content: [{ type: "text", text: "clean" }] } });
            emitFn?.({ type: "turn_end" });
            emitFn?.({ type: "turn_start" });
          });
          return "started";
        }
        async abort() {
          abortCalls += 1;
          emitFn?.({ type: "agent_end" });
          emitFn?.({ type: "agent_settled" });
        }
      }
    })
  });

  const events = [];
  adapter.onEvent((e) => events.push(e));
  t.after(() => adapter.stop());
  await adapter.start({ sessionId: "subturn-ttft-adapter", cwd: process.cwd(), thinkingLevel: "off" });

  // 验证启动钳制后同步回真实 thinkingLevel
  const initState = await adapter.getState();
  assert.equal(initState.thinkingLevel, "low");

  // 验证 setThinkingLevel 遇服务端钳制时返回并持久化真实钳制后档位
  const actualLevel = await adapter.setThinkingLevel("off");
  assert.equal(actualLevel, "low");
  assert.equal((await adapter.getState()).thinkingLevel, "low");

  const t0 = Date.now();
  await adapter.prompt({ message: "run checks" });

  const deadline = Date.now() + 2500;
  while (Date.now() < deadline && !events.some((e) => e.type === "error" && /stream_stalled/.test(e.message))) {
    await new Promise((r) => setTimeout(r, 15));
  }
  const elapsed = Date.now() - t0;

  assert.equal(abortCalls, 1);
  assert.equal(promptCalls.length, 1, "子回合假死绝不可再次调用 prompt 注入伪造用户消息");
  assert.equal(elapsed < 450, true, `PiRpcAdapter 应在 ttftTimeoutMs 内中止 (elapsed=${elapsed}ms)`);
  const errIdx = events.findIndex((e) => e.type === "error" && /stream_stalled: 0-token TTFT timeout after tool calls/.test(e.message));
  const stopIdx = events.findIndex((e) => e.type === "status" && e.isRunning === false);
  assert.ok(errIdx >= 0 && stopIdx > errIdx, "PiRpcAdapter 子回合 TTFT 超时 error 必须严格先于 status:isRunning=false 到达");
  assert.equal(events.filter((e) => e.type === "status" && e.isRunning === false).length, 1);
  assert.equal(events.at(-1)?.type, "status");
  assert.equal(events.at(-1)?.isRunning, false);
});

test("PiRpcAdapter 在 compaction_start 与 auto_retry_start 期间暂停 TTFT 看门狗并在结束后恢复", async (t) => {
  let emitFn = null;
  let abortCalls = 0;
  const proc = { pid: 9993, exitCode: null, signalCode: null, stdin: { writable: true, destroyed: false, write() {} } };

  const adapter = new PiRpcAdapter({
    repoRoot,
    ttftTimeoutMs: 55,
    streamIdleTimeoutMs: 500,
    loadPiModule: async () => ({
      RpcClient: class {
        process = proc;
        onEvent(cb) {
          emitFn = cb;
          return () => { emitFn = null; };
        }
        getStderr() { return ""; }
        async start() {}
        async stop() {}
        async getState() { return {}; }
        async prompt() {
          queueMicrotask(() => {
            emitFn?.({ type: "agent_start" });
            emitFn?.({ type: "turn_start" });
            emitFn?.({ type: "tool_execution_start", toolCallId: "tc-c1", toolName: "bash", args: { command: "echo 1" } });
            emitFn?.({ type: "tool_execution_end", toolCallId: "tc-c1", isError: false, result: { content: [{ type: "text", text: "1" }] } });
            emitFn?.({ type: "turn_end" });
            emitFn?.({ type: "turn_start" });
            emitFn?.({ type: "compaction_start", reason: "threshold" });
          });
          return "started";
        }
        async abort() {
          abortCalls += 1;
          emitFn?.({ type: "agent_end" });
          emitFn?.({ type: "agent_settled" });
        }
      }
    })
  });

  const events = [];
  adapter.onEvent((e) => events.push(e));
  t.after(() => adapter.stop());
  await adapter.start({ sessionId: "compaction-hold-adapter", cwd: process.cwd() });
  await adapter.prompt({ message: "long task" });

  await new Promise((r) => setTimeout(r, 140));
  assert.equal(abortCalls, 0, "compaction_start 期间不应触发 TTFT 超时中止");

  emitFn?.({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: false });
  emitFn?.({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 200 });
  await new Promise((r) => setTimeout(r, 140));
  assert.equal(abortCalls, 0, "auto_retry_start 期间不应触发 TTFT 超时中止");

  emitFn?.({ type: "auto_retry_end", success: true, attempt: 1 });
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline && !events.some((e) => e.type === "error" && /stream_stalled/.test(e.message))) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(abortCalls, 1, "auto_retry_end 后若仍 0-token 静默应恢复触发中止");
});

test("P1-2 (场景 1): recoverStrandedQueuedPromptIfNeeded 补发失败后脱敏日志、发 system_notice、精准重入 followUp 并恢复 pendingQueuedRecovery", async (t) => {
  const origWarn = console.warn;
  const warnLogs = [];
  console.warn = (...args) => {
    warnLogs.push(args.map((a) => String(a)).join(" "));
  };

  let emitFn = null;
  let recoveryAttempt = 0;
  let clearQueueCalls = 0;
  const followUpRequeues = [];
  const recoveryDispatches = [];
  const proc = {
    pid: 9994,
    exitCode: null,
    signalCode: null,
    stdin: {
      writable: true,
      destroyed: false,
      write() {},
      destroy() {
        this.destroyed = true;
        this.writable = false;
      }
    }
  };

  const adapter = new PiRpcAdapter({
    repoRoot,
    ttftTimeoutMs: 5000,
    streamIdleTimeoutMs: 5000,
    loadPiModule: async () => ({
      RpcClient: class {
        process = proc;
        onEvent(cb) {
          emitFn = cb;
          return () => {
            emitFn = null;
          };
        }
        getStderr() {
          return "";
        }
        async start() {}
        async stop() {}
        async getState() {
          return { isStreaming: false, pendingMessageCount: 1 };
        }
        async clearQueue() {
          clearQueueCalls += 1;
          if (clearQueueCalls === 1) {
            return { followUp: ["pending queued prompt", "later-follow-up"] };
          }
          return { followUp: ["pending queued prompt"] };
        }
        async prompt(message, _images, streamingBehavior) {
          if (message === "initial turn") {
            emitFn?.({ type: "agent_start" });
            return "started";
          }
          if (message === "pending queued prompt" && streamingBehavior === "followUp") {
            return "queued";
          }
          if (streamingBehavior === "followUp") {
            followUpRequeues.push(message);
            return "queued";
          }
          if (message === "pending queued prompt" && streamingBehavior === undefined) {
            recoveryAttempt += 1;
            if (recoveryAttempt === 1) {
              throw new Error("Prompt dispatch boom sk-leak-9876543210");
            }
            recoveryDispatches.push(message);
            queueMicrotask(() => {
              emitFn?.({ type: "agent_start" });
              emitFn?.({ type: "agent_end" });
              emitFn?.({ type: "agent_settled" });
            });
            return "started";
          }
          return "started";
        }
        async abort() {}
      }
    })
  });

  const events = [];
  adapter.onEvent((e) => events.push(e));
  t.after(async () => {
    console.warn = origWarn;
    await adapter.stop();
  });

  await adapter.start({ sessionId: "recover-p1-2-s1", cwd: process.cwd() });
  await adapter.prompt({ message: "initial turn" });
  const queuedRes = await adapter.prompt({
    message: "pending queued prompt",
    streamingBehavior: "followUp"
  });
  assert.equal(queuedRes.disposition, "queued");

  // 触发首次 agent_settled：触发补发但因 rpc.prompt 抛错进入 catch
  emitFn?.({ type: "agent_end" });
  emitFn?.({ type: "agent_settled" });

  const deadline1 = Date.now() + 2000;
  while (
    Date.now() < deadline1 &&
    (!events.some((e) => e.type === "system_notice") || followUpRequeues.length < 1)
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(recoveryAttempt, 1);
  assert.ok(
    warnLogs.some((line) => line.includes("recoverStrandedQueuedPromptIfNeeded failed")),
    "补发失败必须记录 console.warn"
  );
  assert.equal(
    warnLogs.some((line) => line.includes("sk-leak-9876543210")),
    false,
    "warn 日志必须经过脱敏"
  );
  const notice = events.find((e) => e.type === "system_notice");
  assert.ok(notice, "补发失败必须向渲染层发出 system_notice");
  assert.equal(notice.level, "warn");
  assert.match(notice.message, /^Queued prompt recovery failed:/);
  assert.equal(notice.message.includes("sk-leak-9876543210"), false);
  assert.deepEqual(followUpRequeues, ["later-follow-up"]);

  // 再次触发 agent_settled：验证 pendingQueuedRecovery 已真正恢复且不会重复重入 later-follow-up
  emitFn?.({ type: "agent_settled" });
  const deadline2 = Date.now() + 2000;
  while (Date.now() < deadline2 && recoveryDispatches.length < 1) {
    await new Promise((r) => setTimeout(r, 15));
  }
  await new Promise((r) => setTimeout(r, 30));

  assert.deepEqual(recoveryDispatches, ["pending queued prompt"]);
  assert.deepEqual(followUpRequeues, ["later-follow-up"]);
});

test("P1-2 (场景 2): recoverStrandedQueuedPromptIfNeeded 补发期间若 abort() 推进世代，catch 阶段不得恢复任务或重入 followUp", async (t) => {
  const origWarn = console.warn;
  const warnLogs = [];
  console.warn = (...args) => {
    warnLogs.push(args.map((a) => String(a)).join(" "));
  };

  let emitFn = null;
  let recoveryPromptCalls = 0;
  const followUpRequeues = [];
  let notifyInFlight = null;
  let rejectInFlight = null;
  const proc = {
    pid: 9995,
    exitCode: null,
    signalCode: null,
    stdin: {
      writable: true,
      destroyed: false,
      write() {},
      destroy() {
        this.destroyed = true;
        this.writable = false;
      }
    }
  };

  const adapter = new PiRpcAdapter({
    repoRoot,
    ttftTimeoutMs: 5000,
    streamIdleTimeoutMs: 5000,
    loadPiModule: async () => ({
      RpcClient: class {
        process = proc;
        onEvent(cb) {
          emitFn = cb;
          return () => {
            emitFn = null;
          };
        }
        getStderr() {
          return "";
        }
        async start() {}
        async stop() {}
        async getState() {
          return { isStreaming: false, pendingMessageCount: 1 };
        }
        async clearQueue() {
          return { followUp: ["pending abort prompt", "stranded-follow-up"] };
        }
        async prompt(message, _images, streamingBehavior) {
          if (message === "initial abort turn") {
            emitFn?.({ type: "agent_start" });
            return "started";
          }
          if (message === "pending abort prompt" && streamingBehavior === "followUp") {
            return "queued";
          }
          if (streamingBehavior === "followUp") {
            followUpRequeues.push(message);
            return "queued";
          }
          if (message === "pending abort prompt" && streamingBehavior === undefined) {
            recoveryPromptCalls += 1;
            return await new Promise((_resolve, reject) => {
              rejectInFlight = reject;
              notifyInFlight?.();
            });
          }
          return "started";
        }
        async abort() {
          emitFn?.({ type: "agent_end" });
          emitFn?.({ type: "agent_settled" });
        }
      }
    })
  });

  const events = [];
  adapter.onEvent((e) => events.push(e));
  t.after(async () => {
    console.warn = origWarn;
    await adapter.stop();
  });

  await adapter.start({ sessionId: "recover-p1-2-s2", cwd: process.cwd() });
  await adapter.prompt({ message: "initial abort turn" });
  await adapter.prompt({ message: "pending abort prompt", streamingBehavior: "followUp" });

  const waitForInFlight = new Promise((resolve) => {
    notifyInFlight = resolve;
  });
  emitFn?.({ type: "agent_end" });
  emitFn?.({ type: "agent_settled" });
  await waitForInFlight;

  // 在补发 promise 尚未结束前发起 abort() 推进 abortEpoch，随后让挂起请求带着含密钥错误失败
  const abortPromise = adapter.abort();
  rejectInFlight?.(new Error("aborted race error sk-abort-race-123456"));
  await abortPromise;
  await new Promise((r) => setTimeout(r, 40));

  // 再触发一次 agent_settled，确认没有复活旧代 pendingQueuedRecovery
  emitFn?.({ type: "agent_settled" });
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(recoveryPromptCalls, 1, "过时世代被 abort 后不得复活并重发旧请求");
  assert.deepEqual(followUpRequeues, []);
  assert.equal(
    events.some((e) => e.type === "system_notice" && /Queued prompt recovery failed/.test(e.message)),
    false,
    "过时世代不应误发恢复失败 system_notice"
  );
  assert.ok(warnLogs.some((line) => line.includes("recoverStrandedQueuedPromptIfNeeded failed")));
  assert.equal(
    warnLogs.some((line) => line.includes("sk-abort-race-123456")),
    false
  );
});
