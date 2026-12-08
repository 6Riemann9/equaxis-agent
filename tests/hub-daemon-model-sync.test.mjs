import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHubDaemonManager } from "../src/hub-daemon.mjs";
import { createDefaultPiRpcSessionBackend } from "../src/hub-daemon/pi-rpc-backend.mjs";

const RETRYABLE_RM_CODES = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]);

async function removeDirWithRetry(dirPath) {
  if (!dirPath) return;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      await fs.promises.rm(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      if (err?.code === "ENOENT") return;
      if (!RETRYABLE_RM_CODES.has(err?.code) || attempt === 11) return;
      await new Promise((r) => setTimeout(r, 30 * (attempt + 1)));
    }
  }
}

function makeTempDir(t, prefix = "equaxis-hub-model-sync-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await removeDirWithRetry(dir);
  });
  return dir;
}

function rawHttpRequest({
  host = "127.0.0.1",
  port,
  method = "GET",
  reqPath = "/",
  headers = {},
  body
}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch (err) {
          void err;
          json = null;
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function createFakeModelBackendFactory() {
  const tracker = { instances: [] };
  const factory = async (context) => {
    const listeners = new Set();
    let alive = false;
    const record = {
      sessionId: context.sessionId,
      modelCalls: [],
      thinkingCalls: [],
      compactCalls: [],
      rejectModelSwitch: false,
      rejectThinkingSwitch: false,
      emit: (ev) => {
        for (const cb of [...listeners]) {
          cb({ sessionId: context.sessionId, ...ev });
        }
      }
    };
    const backend = {
      async start() {
        alive = true;
      },
      async stop() {
        alive = false;
      },
      isAlive() {
        return alive;
      },
      onEvent(cb) {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      async prompt() {
        return { disposition: "started" };
      },
      async abort() {
        record.emit({ type: "status", isRunning: false });
      },
      async setMode() {
        // 测试中无需持久化模式状态
      },
      async setModel(provider, modelId) {
        record.modelCalls.push({ provider, modelId });
        if (record.rejectModelSwitch) {
          throw new Error(`model rejected: ${provider}/${modelId}`);
        }
        return { provider, id: modelId };
      },
      async setThinkingLevel(level) {
        record.thinkingCalls.push(level);
        if (record.rejectThinkingSwitch) {
          throw new Error(`thinking rejected: ${level}`);
        }
      },
      async compact(customInstructions) {
        record.compactCalls.push(customInstructions ?? null);
        return { compacted: true };
      },
      getPendingApprovals() {
        return [];
      },
      getState() {
        return { sessionId: context.sessionId, isRunning: false };
      }
    };
    record.backend = backend;
    tracker.instances.push(record);
    return backend;
  };
  return { tracker, factory };
}

test("control-plane /sessions/model, /sessions/thinking, /sessions/compact 与 ensureManagedSession 拒吞错及防脏写", async (t) => {
  const stateDir = makeTempDir(t, "equaxis-hub-ctl-");
  const workDir = path.join(stateDir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });

  const { tracker, factory } = createFakeModelBackendFactory();
  const manager = createHubDaemonManager({
    stateDir,
    port: 0,
    sessionBackendFactory: factory
  });
  t.after(async () => {
    await manager.stop().catch((err) => {
      void err;
    });
  });

  const started = await manager.startDetached({ inProcess: true });
  const token = manager.readToken();
  const authHeaders = {
    "X-Equaxis-Token": token,
    "Content-Type": "application/json"
  };

  // 1. 首次创建会话并设置初始带斜杠路由组模型
  const created = await manager.ensureSession({
    sessionId: "sess-model-sync",
    cwd: workDir,
    permissionMode: "default",
    model: { provider: "magpie", modelId: "auto/deepseek-v4.1-flash" },
    thinkingLevel: "medium"
  });
  assert.equal(created.created, true);
  assert.equal(tracker.instances.length, 1);
  const inst = tracker.instances[0];
  assert.equal(inst.modelCalls.length, 0);
  assert.equal(inst.thinkingCalls.length, 0);

  // 2. 再次 ensure 同模型/思考等级，不得重复发 setModel / setThinkingLevel RPC
  const reusedSame = await manager.ensureSession({
    sessionId: "sess-model-sync",
    cwd: workDir,
    model: { provider: "magpie", modelId: "auto/deepseek-v4.1-flash" },
    thinkingLevel: "medium"
  });
  assert.equal(reusedSame.reused, true);
  assert.equal(inst.modelCalls.length, 0);
  assert.equal(inst.thinkingCalls.length, 0);

  // 3. 通过 POST /sessions/model 切换模型并检查 GET /sessions 同步结果
  const modelRes = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/sessions/model",
    headers: authHeaders,
    body: JSON.stringify({
      sessionId: "sess-model-sync",
      provider: "magpie",
      modelId: "auto/glm-5.3-flash"
    })
  });
  assert.equal(modelRes.status, 200);
  assert.equal(modelRes.json.modelLabel, "magpie/auto/glm-5.3-flash");
  assert.deepEqual(inst.modelCalls, [{ provider: "magpie", modelId: "auto/glm-5.3-flash" }]);

  // 4. POST /sessions/thinking 与 /sessions/compact
  const thinkRes = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/sessions/thinking",
    headers: authHeaders,
    body: JSON.stringify({ sessionId: "sess-model-sync", level: "xhigh" })
  });
  assert.equal(thinkRes.status, 200);
  assert.equal(thinkRes.json.thinkingLevel, "xhigh");
  assert.deepEqual(inst.thinkingCalls, ["xhigh"]);

  const compactRes = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/sessions/compact",
    headers: authHeaders,
    body: JSON.stringify({ sessionId: "sess-model-sync", customInstructions: "保留模型决策" })
  });
  assert.equal(compactRes.status, 200);
  assert.deepEqual(inst.compactCalls, ["保留模型决策"]);

  // 5. 校验 400 与 404 错误响应
  const badRes = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/sessions/model",
    headers: authHeaders,
    body: JSON.stringify({ sessionId: "sess-model-sync", provider: "magpie" })
  });
  assert.equal(badRes.status, 400);

  const missingRes = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/sessions/model",
    headers: authHeaders,
    body: JSON.stringify({ sessionId: "sess-missing", provider: "magpie", modelId: "x" })
  });
  assert.equal(missingRes.status, 404);
  assert.match(missingRes.json.error ?? "", /Managed session not found/);

  // 6. 后端拒绝切换时，POST /sessions/model 与 ensureSession 均应拒绝且绝不脏写状态
  inst.rejectModelSwitch = true;
  inst.rejectThinkingSwitch = true;

  const failedHttp = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/sessions/model",
    headers: authHeaders,
    body: JSON.stringify({ sessionId: "sess-model-sync", provider: "openai", modelId: "gpt-bad" })
  });
  assert.notEqual(failedHttp.status, 200);

  await assert.rejects(
    () =>
      manager.ensureSession({
        sessionId: "sess-model-sync",
        cwd: workDir,
        model: { provider: "openai", modelId: "gpt-bad" }
      }),
    /model rejected/
  );

  const listAfterFail = await rawHttpRequest({
    port: started.port,
    method: "GET",
    reqPath: "/sessions?sessionId=sess-model-sync",
    headers: { "X-Equaxis-Token": token }
  });
  assert.equal(listAfterFail.status, 200);
  assert.equal(listAfterFail.json.sessions[0].modelLabel, "magpie/auto/glm-5.3-flash");
  assert.deepEqual(listAfterFail.json.sessions[0].model, {
    provider: "magpie",
    modelId: "auto/glm-5.3-flash"
  });
  assert.equal(listAfterFail.json.sessions[0].thinkingLevel, "xhigh");

  // 7. 收到带斜杠模型名 message_start 事件时按首个 `/` 解析回 entry.model
  inst.emit({
    type: "message_start",
    messageId: "msg-1",
    modelLabel: "magpie/auto/deepseek-v4.1-flash"
  });
  const listAfterEvent = await rawHttpRequest({
    port: started.port,
    method: "GET",
    reqPath: "/sessions?sessionId=sess-model-sync",
    headers: { "X-Equaxis-Token": token }
  });
  assert.equal(listAfterEvent.status, 200);
  assert.equal(listAfterEvent.json.sessions[0].modelLabel, "magpie/auto/deepseek-v4.1-flash");
  assert.deepEqual(listAfterEvent.json.sessions[0].model, {
    provider: "magpie",
    modelId: "auto/deepseek-v4.1-flash"
  });
});

test("PiRpcSessionBackend 启动透传 --provider/--model/--thinking、支持 compact 并上报初始化失败通知", async (t) => {
  const dir = makeTempDir(t, "equaxis-hub-pirpc-");
  const cliPath = path.join(dir, "mock-pi-cli.mjs");
  const argvLogPath = path.join(dir, "argv.json");
  const rpcLogPath = path.join(dir, "rpc.jsonl");

  fs.writeFileSync(
    cliPath,
    `
import fs from "node:fs";
import readline from "node:readline";

const argvOut = process.env.MOCK_ARGV_FILE;
const rpcOut = process.env.MOCK_RPC_FILE;
const rejectInit = process.env.MOCK_REJECT_INIT === "1";

if (argvOut) {
  fs.writeFileSync(argvOut, JSON.stringify(process.argv.slice(2)), "utf8");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  if (!line.trim()) return;
  if (rpcOut) fs.appendFileSync(rpcOut, line + "\\n", "utf8");
  const cmd = JSON.parse(line);
  if (rejectInit && (cmd.type === "set_model" || cmd.type === "set_thinking_level")) {
    process.stdout.write(JSON.stringify({
      id: cmd.id,
      type: "response",
      command: cmd.type,
      success: false,
      error: "rejected by mock cli"
    }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({
    id: cmd.id,
    type: "response",
    command: cmd.type,
    success: true,
    data: cmd.type === "set_model" ? { provider: cmd.provider, id: cmd.modelId } : { ok: true }
  }) + "\\n");
});
`.trim(),
    "utf8"
  );

  // Case A: 正常启动透传 CLI 参数与 compact
  const backend = createDefaultPiRpcSessionBackend({ cliPath });
  t.after(async () => {
    await backend.stop().catch((err) => {
      void err;
    });
  });

  await backend.start({
    sessionId: "sess-cli-args",
    cwd: dir,
    model: { provider: "magpie", modelId: "auto/glm-5.3-flash" },
    thinkingLevel: "xhigh",
    env: { MOCK_ARGV_FILE: argvLogPath, MOCK_RPC_FILE: rpcLogPath }
  });
  await backend.compact("focus on model SSOT");
  await backend.stop();

  const recordedArgv = JSON.parse(fs.readFileSync(argvLogPath, "utf8"));
  assert.equal(recordedArgv[recordedArgv.indexOf("--provider") + 1], "magpie");
  assert.equal(recordedArgv[recordedArgv.indexOf("--model") + 1], "auto/glm-5.3-flash");
  assert.equal(recordedArgv[recordedArgv.indexOf("--thinking") + 1], "xhigh");

  const rpcLines = fs
    .readFileSync(rpcLogPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  const compactCmd = rpcLines.find((c) => c.type === "compact");
  assert.deepEqual(compactCmd?.customInstructions, "focus on model SSOT");

  // Case B: 初始化切换失败必须发出 level: "warn" 的 system_notice
  const failBackend = createDefaultPiRpcSessionBackend({ cliPath });
  const events = [];
  failBackend.onEvent((ev) => events.push(ev));
  t.after(async () => {
    await failBackend.stop().catch((err) => {
      void err;
    });
  });

  await failBackend.start({
    sessionId: "sess-cli-fail",
    cwd: dir,
    model: { provider: "magpie", modelId: "auto/glm-5.3-flash" },
    thinkingLevel: "xhigh",
    env: { MOCK_REJECT_INIT: "1" }
  });
  await failBackend.stop();

  const notices = events.filter((ev) => ev.type === "system_notice");
  assert.equal(notices.length, 2);
  assert.equal(notices[0].level, "warn");
  assert.equal(notices[1].level, "warn");
  assert.match(notices[0].message, /magpie\/auto\/glm-5\.3-flash/);
  assert.match(notices[1].message, /xhigh/);
});

test("Hub Daemon setMode 失败时不误改 permissionMode，且 thinking_level_changed / get_state 同步钳制档位", async (t) => {
  const dir = makeTempDir(t, "equaxis-hub-mode-think-");
  const { createManagedSessionRegistry } = await import("../src/hub-daemon/managed-sessions.mjs");
  const { createManagedEventBuffer } = await import("../src/hub-daemon/event-buffer.mjs");

  let mockPermissionOk = false;
  let activeThinking = "low";
  const listeners = new Set();

  const registry = createManagedSessionRegistry({
    sessionBackendFactory: async () => ({
      kind: "pi",
      async start(opts) {
        activeThinking = opts.thinkingLevel === "off" ? "low" : opts.thinkingLevel || "low";
      },
      async stop() {},
      isAlive: () => true,
      onEvent(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      onExit: () => () => {},
      async setMode() {
        return mockPermissionOk;
      },
      async setThinkingLevel(level) {
        activeThinking = level === "off" ? "low" : level;
        for (const fn of listeners) fn({ type: "thinking_level_changed", level: activeThinking });
        return activeThinking;
      },
      async getState() {
        return { isRunning: false, thinkingLevel: activeThinking };
      }
    }),
    eventBuffer: createManagedEventBuffer(),
    runtimeState: { detachedSessions: [] },
    storage: { appendLog() {} },
    token: "secret-tok",
    isSandboxed: () => false
  });
  t.after(() => registry.stopAllManagedSessions());

  const ensureRes = await registry.ensureManagedSession({
    sessionId: "sess-mode-fail",
    cwd: dir,
    permissionMode: "default",
    thinkingLevel: "off"
  });
  assert.equal(ensureRes.session.permissionMode, "default");

  // 1) setMode 返回 false 时绝不将 entry.permissionMode 误更新为 acceptEdits
  const modeFailRes = await registry.setManagedSessionMode({
    sessionId: "sess-mode-fail",
    mode: "acceptEdits"
  });
  assert.equal(modeFailRes.ok, false);
  assert.equal(modeFailRes.mode, "default");
  assert.equal(modeFailRes.session.permissionMode, "default");

  // 2) re-ensure 带不同 permissionMode 但 setMode 失败时同样保持原 permissionMode
  const reuseFailRes = await registry.ensureManagedSession({
    sessionId: "sess-mode-fail",
    cwd: dir,
    permissionMode: "acceptEdits"
  });
  assert.equal(reuseFailRes.session.permissionMode, "default");

  // 3) setThinkingLevel 被服务端钳制时应回传真实钳制值 low
  const thinkRes = await registry.setManagedSessionThinkingLevel({
    sessionId: "sess-mode-fail",
    level: "off"
  });
  assert.equal(thinkRes.thinkingLevel, "low");
  assert.equal(thinkRes.session.thinkingLevel, "low");

  // 4) setMode 成功时正常切换
  mockPermissionOk = true;
  const modeOkRes = await registry.setManagedSessionMode({
    sessionId: "sess-mode-fail",
    mode: "acceptEdits"
  });
  assert.equal(modeOkRes.ok, true);
  assert.equal(modeOkRes.mode, "acceptEdits");
});
