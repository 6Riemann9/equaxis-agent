import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import { desktopRoot, repoRoot } from "./load-main.mjs";

const tmpBuildDir = fs.mkdtempSync(path.join(os.tmpdir(), `equaxis-acp-adapter-${process.pid}-`));
process.on("exit", () => {
  try {
    fs.rmSync(tmpBuildDir, { recursive: true, force: true });
  } catch {
    // 清理临时构建目录失败时忽略
  }
});

async function compileMainModules() {
  const entries = [
    "acp-adapter.ts",
    "pi-rpc-adapter.ts",
    "agent-backend.ts",
    "agent-bridge.ts",
    "equaxis-services.ts",
    "native-client.ts"
  ].map((file) => path.join(desktopRoot, "src", "main", file));

  await build({
    entryPoints: entries,
    outdir: tmpBuildDir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    splitting: false,
    platform: "node",
    format: "esm",
    target: "node22",
    alias: getProtocolEsbuildAlias(repoRoot),
    external: ["electron", "ws", "@earendil-works/*", "fsevents"],
    logLevel: "silent"
  });

  const load = (name) => import(pathToFileURL(path.join(tmpBuildDir, `${name}.mjs`)).href);
  const [acpMod, bridgeMod, servicesMod, nativeMod] = await Promise.all([
    load("acp-adapter"),
    load("agent-bridge"),
    load("equaxis-services"),
    load("native-client")
  ]);
  return { ...acpMod, ...bridgeMod, ...servicesMod, ...nativeMod };
}

const { AcpAdapter, AgentBridge, EquaxisServices, NativeClient } = await compileMainModules();

function writeAcpHarnessScript(scriptPath, acpServerModulePath) {
  const src = `
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const { runAcpStdioServer } = await import(${JSON.stringify(pathToFileURL(acpServerModulePath).href)});
const logFile = process.env.EQUAXIS_TEST_ACP_LOG || "";

const log = (entry) => {
  if (!logFile) return;
  fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n", "utf8");
};

log({
  kind: "boot",
  argv: process.argv.slice(2),
  customFlag: process.env.EQUAXIS_TEST_CUSTOM_ENV ?? null
});

const controller = runAcpStdioServer({
  runner: {
    async setMode({ session, mode }) {
      log({ kind: "set_mode", sessionId: session.id, mode });
    },
    async cancel({ session }) {
      log({ kind: "cancel", sessionId: session.id });
    },
    async runPrompt({ session, text, images, mode, signal, emit }) {
      log({ kind: "prompt", sessionId: session.id, text, imageCount: images.length, mode });

      if (text.includes("[slow-cancel]")) {
        emit({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Starting slow work..." }
        });
        return await new Promise((resolve) => {
          if (signal.aborted) {
            resolve({ stopReason: "cancelled" });
            return;
          }
          signal.addEventListener(
            "abort",
            () => resolve({ stopReason: "cancelled" }),
            { once: true }
          );
        });
      }

      emit({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Analyzing request" }
      });
      emit({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Hello " }
      });
      emit({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "ACP" }
      });
      emit({
        sessionUpdate: "tool_call",
        toolCallId: "acp-tool-1",
        title: "read",
        kind: "read",
        status: "in_progress",
        rawInput: { path: "package.json" },
        _meta: { toolName: "read" }
      });
      emit({
        sessionUpdate: "tool_call_update",
        toolCallId: "acp-tool-1",
        status: "in_progress",
        rawOutput: "partial-output"
      });
      emit({
        sessionUpdate: "tool_call_update",
        toolCallId: "acp-tool-1",
        status: "completed",
        rawOutput: { content: [{ type: "text", text: "final-output" }] },
        _meta: { durationMs: 42 }
      });

      return { stopReason: "end_turn" };
    }
  }
});

await controller.closed;
`.trim();

  fs.writeFileSync(scriptPath, src, "utf8");
}

test("AcpAdapter drives createAcpServer over real stdio and normalizes AgentStreamEvent lifecycle", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-acp-e2e-"));
  const harnessPath = path.join(tempDir, "acp-harness.mjs");
  const logPath = path.join(tempDir, "acp-events.jsonl");
  const acpServerPath = path.join(repoRoot, "src", "acp", "acp-server.mjs");
  writeAcpHarnessScript(harnessPath, acpServerPath);

  const adapter = new AcpAdapter({
    command: process.execPath,
    args: [harnessPath, "--custom-acp-flag"],
    agentName: "equaxis-test-acp",
    repoRoot,
    env: {
      EQUAXIS_TEST_ACP_LOG: logPath,
      EQUAXIS_TEST_CUSTOM_ENV: "codex-like"
    }
  });

  const events = [];
  const unsub = adapter.onEvent((ev) => events.push(ev));

  t.after(async () => {
    unsub();
    await adapter.stop();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  await adapter.start({
    sessionId: "desk-acp-1",
    cwd: tempDir,
    permissionMode: "acceptEdits"
  });

  assert.equal(adapter.kind, "acp");
  assert.equal(adapter.isAlive(), true);
  const info = adapter.getNegotiatedInfo();
  assert.equal(info.protocolVersion, 1);
  assert.equal(info.agentInfo?.name, "equaxis");
  assert.ok(info.remoteSessionId?.startsWith("acp_"));

  // 1. 完整流式问答与工具卡片事件归并
  const result = await adapter.prompt({
    message: "Inspect package.json",
    images: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }]
  });
  assert.equal(result.stopReason, "end_turn");

  const types = events.map((e) => e.type);
  assert.deepEqual(types, [
    "status",
    "message_start",
    "thinking_delta",
    "text_delta",
    "text_delta",
    "tool_start",
    "tool_update",
    "tool_end",
    "message_end",
    "agent_end",
    "status"
  ]);

  assert.equal(events[0].isRunning, true);
  assert.equal(events[2].delta, "Analyzing request");
  assert.equal(events[3].delta + events[4].delta, "Hello ACP");
  assert.equal(events[5].tool.name, "read");
  assert.equal(events[5].tool.argsSummary, "package.json");
  assert.equal(events[6].output, "partial-output");
  assert.equal(events[7].status, "done");
  assert.equal(events[7].output, "final-output");
  assert.equal(events[7].durationMs, 42);
  assert.equal(events[10].isRunning, false);

  // 2. 切换为 plan 模式并验证 planPending 标记
  await adapter.setMode("plan");
  events.length = 0;
  await adapter.prompt({ message: "Plan changes" });
  const msgEnd = events.find((e) => e.type === "message_end");
  assert.equal(msgEnd?.planPending, true);

  // 3. 在途取消（session/cancel）
  events.length = 0;
  const slowPromise = adapter.prompt({ message: "run [slow-cancel]" });
  await new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const timer = setInterval(() => {
      if (events.some((e) => e.type === "text_delta")) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() > deadline) {
        clearInterval(timer);
        reject(new Error("Timed out waiting for streaming chunk before cancel"));
      }
    }, 10);
  });

  await adapter.abort();
  const slowRes = await slowPromise;
  assert.equal(slowRes.stopReason, "cancelled");
  assert.equal((await adapter.getState()).isRunning, false);

  await adapter.stop();
  assert.equal(adapter.isAlive(), false);

  const logs = fs
    .readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  assert.equal(logs[0].kind, "boot");
  assert.deepEqual(logs[0].argv, ["--custom-acp-flag"]);
  assert.equal(logs[0].customFlag, "codex-like");
  assert.equal(logs.some((l) => l.kind === "set_mode" && l.mode === "plan"), true);
  assert.equal(logs.some((l) => l.kind === "cancel"), true);
});

test("AcpAdapter connects to real scripts/equaxis.mjs --acp entrypoint and negotiates protocol", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-real-acp-"));
  const adapter = new AcpAdapter({ repoRoot });

  t.after(async () => {
    await adapter.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  await adapter.start({
    sessionId: "real-equaxis-acp",
    cwd: tempDir,
    permissionMode: "default",
    args: ["--profile", "minimal"]
  });

  const info = adapter.getNegotiatedInfo();
  assert.equal(info.protocolVersion, 1);
  assert.equal(info.agentInfo?.name, "equaxis");
  assert.ok(info.remoteSessionId?.startsWith("acp_"));

  await adapter.setMode("acceptEdits");
  const state = await adapter.getState();
  assert.equal(state.permissionMode, "acceptEdits");
  assert.equal(state.isRunning, false);
});

test("AcpAdapter handles server->client session/request_permission across permission modes", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-acp-perm-"));
  const permServerPath = path.join(tempDir, "perm-acp-server.mjs");

  fs.writeFileSync(
    permServerPath,
    `
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let pendingPrompt = null;
let mode = "default";

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    if (pendingPrompt && msg.id === 9001) {
      const p = pendingPrompt;
      pendingPrompt = null;
      const outcome = msg.result?.outcome?.optionId ?? msg.result?.outcome?.outcome ?? "cancelled";
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "perm=" + outcome } }
        }
      });
      send({ jsonrpc: "2.0", id: p.id, result: { stopReason: "end_turn" } });
    }
    return;
  }

  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock-ext" }, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } });
  } else if (msg.method === "session/set_mode") {
    mode = msg.params.modeId;
    send({ jsonrpc: "2.0", id: msg.id, result: { modeId: mode } });
  } else if (msg.method === "session/prompt") {
    pendingPrompt = { id: msg.id };
    send({
      jsonrpc: "2.0",
      id: 9001,
      method: "session/request_permission",
      params: {
        sessionId: "s1",
        toolCall: { toolCallId: "tc-perm-1", title: "bash", rawInput: { command: "npm test" } },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" }
        ]
      }
    });
  }
});
    `.trim(),
    "utf8"
  );

  const adapter = new AcpAdapter({
    command: process.execPath,
    args: [permServerPath],
    repoRoot
  });

  const events = [];
  const unsub = adapter.onEvent((ev) => events.push(ev));
  t.after(async () => {
    unsub();
    await adapter.stop();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  await adapter.start({ sessionId: "perm-sess", cwd: tempDir, permissionMode: "default" });

  // default 模式下发出 approval_requested，调用 resolveApprovalDialog 放行
  const promptPromise = adapter.prompt({ message: "run test" });
  await new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const timer = setInterval(() => {
      if (events.some((e) => e.type === "approval_requested")) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() > deadline) {
        clearInterval(timer);
        reject(new Error("Timed out waiting for approval_requested"));
      }
    }, 10);
  });

  assert.equal(adapter.getPendingApprovals().length, 1);
  assert.equal(adapter.resolveApprovalDialog("tc-perm-1", "approve"), true);
  await promptPromise;
  assert.match(events.find((e) => e.type === "text_delta")?.delta ?? "", /perm=allow-once/);

  // dontAsk 模式下自动拒绝
  events.length = 0;
  await adapter.setMode("dontAsk");
  await adapter.prompt({ message: "run test again" });
  assert.match(events.find((e) => e.type === "text_delta")?.delta ?? "", /perm=cancelled/);
});

test("AgentBridge orchestrates AcpAdapter via registered backend factory and keeps permission/abort semantics", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-bridge-acp-"));
  const harnessPath = path.join(tempDir, "acp-harness.mjs");
  const logPath = path.join(tempDir, "bridge-acp.jsonl");
  const policiesFile = path.join(tempDir, "connector-policies.json");
  const settingsFile = path.join(tempDir, "settings.json");
  writeAcpHarnessScript(harnessPath, path.join(repoRoot, "src", "acp", "acp-server.mjs"));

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
    connectorPoliciesFile: policiesFile,
    settingsFile,
    defaultBackendKind: "acp",
    backendFactories: {
      acp: (ctx) =>
        new AcpAdapter({
          command: process.execPath,
          args: [harnessPath],
          repoRoot: ctx.repoRoot,
          env: { EQUAXIS_TEST_ACP_LOG: logPath }
        })
    }
  });

  const events = [];
  const unsub = bridge.onAgentEvent((ev) => events.push(ev));

  t.after(async () => {
    unsub();
    await bridge.dispose();
    await nativeClient.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const created = await bridge.sessionsCreate({
    cwd: tempDir,
    permissionMode: "default",
    backendKind: "acp"
  });
  assert.equal(bridge.getSessionBackendKind(created.session.id), "acp");

  const sendRes = await bridge.agentSend({
    sessionId: created.session.id,
    cwd: tempDir,
    sessionFile: created.session.path,
    message: "Say hello via ACP",
    permissionMode: "acceptEdits"
  });
  assert.equal(sendRes.accepted, true);
  assert.equal(events.some((e) => e.type === "text_delta" && e.delta === "Hello "), true);
  assert.equal(events.some((e) => e.type === "tool_end" && e.toolId === "acp-tool-1"), true);
  assert.equal(events.some((e) => e.type === "agent_end"), true);

  // 非沙箱环境仍阻止 bypass（setPermissionMode 返回 ok=false 且 agentSend 抛错拒绝）
  const bypassCheck = await bridge.setPermissionMode({
    sessionId: created.session.id,
    cwd: tempDir,
    mode: "bypass"
  });
  assert.equal(bypassCheck.ok, false);
  await assert.rejects(
    () =>
      bridge.agentSend({
        sessionId: created.session.id,
        cwd: tempDir,
        sessionFile: created.session.path,
        message: "forbidden bypass",
        permissionMode: "bypass"
      }),
    /forbidden|sandbox/i
  );

  // 验证 bridge.agentAbort 发送 session/cancel 中止在途任务
  events.length = 0;
  const abortableSend = bridge.agentSend({
    sessionId: created.session.id,
    cwd: tempDir,
    sessionFile: created.session.path,
    message: "trigger [slow-cancel]",
    permissionMode: "acceptEdits"
  });
  await new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const timer = setInterval(() => {
      if (events.some((e) => e.type === "text_delta")) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() > deadline) {
        clearInterval(timer);
        reject(new Error("Timed out waiting for slow ACP chunk"));
      }
    }, 10);
  });
  await bridge.agentAbort({ sessionId: created.session.id });
  await abortableSend;

  const planCheck = await bridge.setPermissionMode({
    sessionId: created.session.id,
    cwd: tempDir,
    mode: "plan"
  });
  assert.equal(planCheck.ok, true);

  // Plan 模式下发消息自动附带 plan 约束并透传至 ACP 后端
  await bridge.agentSend({
    sessionId: created.session.id,
    cwd: tempDir,
    sessionFile: created.session.path,
    message: "Draft refactor plan",
    permissionMode: "plan"
  });

  const logs = fs
    .readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  assert.equal(logs.some((l) => l.kind === "set_mode" && l.mode === "plan"), true);
  assert.equal(
    logs.some((l) => l.kind === "prompt" && String(l.text).includes("<equaxis_plan_mode>")),
    true
  );
});

test("AcpAdapter enforces auto approval escalation, approve_session preference, setMode atomicity, turn generation isolation, and grandchild kill on stop", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-acp-hardening-"));
  const serverPath = path.join(tempDir, "hardening-acp.mjs");
  const grandchildPidFile = path.join(tempDir, "grandchild.pid");
  fs.writeFileSync(
    serverPath,
    `
import { spawn } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
let permWaiter = null;
let slowPromptIds = [];

rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id && permWaiter && !msg.method) {
    const w = permWaiter;
    permWaiter = null;
    w(msg.result);
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "hard-1", modes: { currentModeId: "default" } } });
    return;
  }
  if (msg.method === "session/set_mode") {
    if (msg.params?.modeId === "invalidMode") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Unsupported mode" } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/cancel") {
    // Intentionally delay old prompt cancellation response so next prompt starts first
    const ids = slowPromptIds.splice(0);
    setTimeout(() => {
      for (const pid of ids) {
        send({ jsonrpc: "2.0", id: pid, result: { stopReason: "cancelled" } });
      }
    }, 120);
    return;
  }
  if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text ?? "";
    if (text === "perm-auto" || text === "perm-session-always" || text === "perm-session-once") {
      const options = text === "perm-session-once"
        ? [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }, { optionId: "reject-once", name: "Reject", kind: "reject_once" }]
        : [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }, { optionId: "allow-always", name: "Allow always", kind: "allow_always" }, { optionId: "reject-once", name: "Reject", kind: "reject_once" }];
      permWaiter = (result) => {
        const out = result?.outcome?.optionId ?? result?.outcome?.outcome ?? "none";
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "hard-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "outcome=" + out } } } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      };
      send({ jsonrpc: "2.0", id: "p-" + text, method: "session/request_permission", params: { toolCall: { toolCallId: "tc-" + text, title: "bash", rawInput: { command: "rm -rf /tmp/x" } }, options } });
      return;
    }
    if (text === "cancel-aborted") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "hard-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
      return;
    }
    if (text === "slow-turn-1") {
      slowPromptIds.push(msg.id);
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "hard-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn1" } } } });
      return;
    }
    if (text === "fast-turn-2") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "hard-1", update: { sessionUpdate: "tool_call", toolCallId: "tool-t2", title: "read", status: "in_progress" } } });
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "hard-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "turn2-done" } } } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }, 220);
      return;
    }
    if (text === "spawn-grandchild-and-exit") {
      const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
      fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(child.pid), "utf8");
      child.unref();
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      setTimeout(() => process.exit(0), 20);
      return;
    }
  }
});
    `.trim(),
    "utf8"
  );

  const adapter = new AcpAdapter({ command: process.execPath, args: [serverPath], repoRoot });
  const events = [];
  const unsub = adapter.onEvent((ev) => events.push(ev));
  t.after(async () => {
    unsub();
    if (fs.existsSync(grandchildPidFile)) {
      const gpid = Number(fs.readFileSync(grandchildPidFile, "utf8").trim());
      if (Number.isInteger(gpid) && gpid > 1) {
        try { process.kill(gpid, "SIGKILL"); } catch { /* catch-ok: 测试清理兜底 */ }
      }
    }
    await adapter.stop();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  await adapter.start({ sessionId: "hard-sess", cwd: tempDir, permissionMode: "default" });

  // 1) setMode failure must NOT mutate local permissionMode
  await adapter.setMode("auto");
  assert.equal((await adapter.getState()).permissionMode, "auto");
  await assert.rejects(() => adapter.setMode("invalidMode"), /Unsupported mode/);
  assert.equal((await adapter.getState()).permissionMode, "auto");

  const waitForApproval = async (id) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (events.some((e) => e.type === "approval_requested" && e.approval.id === id)) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`Timed out waiting for approval ${id}`);
  };

  // 2) auto mode must NOT auto-approve high-risk permission requests
  events.length = 0;
  const autoP = adapter.prompt({ message: "perm-auto" });
  await waitForApproval("tc-perm-auto");
  assert.equal(adapter.resolveApprovalDialog("tc-perm-auto", "approve_session"), true);
  await autoP;
  assert.match(events.find((e) => e.type === "text_delta")?.delta ?? "", /outcome=allow-always/);

  // 3) approve_session falls back to allow_once when allow_always is absent
  events.length = 0;
  const onceP = adapter.prompt({ message: "perm-session-once" });
  await waitForApproval("tc-perm-session-once");
  assert.equal(adapter.resolveApprovalDialog("tc-perm-session-once", "approve_session"), true);
  await onceP;
  assert.match(events.find((e) => e.type === "text_delta")?.delta ?? "", /outcome=allow-once/);

  // 4) cancelled prompt emits aborted: true on message_end
  events.length = 0;
  await adapter.prompt({ message: "cancel-aborted" });
  const abortedEnd = events.find((e) => e.type === "message_end");
  assert.equal(abortedEnd?.aborted, true);

  // 5) abort() + immediate next prompt(): stale turn 1 settlement must NOT clobber turn 2
  events.length = 0;
  const turn1 = adapter.prompt({ message: "slow-turn-1" });
  await new Promise((r) => setTimeout(r, 30));
  await adapter.abort();
  const turn2 = adapter.prompt({ message: "fast-turn-2" });
  await turn1;
  // Wait briefly after turn1 resolved (120ms) while turn2 is still running (220ms)
  assert.equal((await adapter.getState()).isRunning, true, "stale turn1 settlement must not clear turn2 isRunning");
  assert.equal(events.some((e) => e.type === "agent_end"), false, "stale turn1 must not emit agent_end over turn2");
  await turn2;
  assert.equal((await adapter.getState()).isRunning, false);
  assert.ok(events.some((e) => e.type === "text_delta" && e.delta === "turn2-done"));

  // 6) stop() invokes killProcessTreeSafe even if wrapper exited quickly (grandchild cleanup)
  await adapter.prompt({ message: "spawn-grandchild-and-exit" });
  await new Promise((r) => setTimeout(r, 80));
  const gpid = Number(fs.readFileSync(grandchildPidFile, "utf8").trim());
  assert.ok(Number.isInteger(gpid) && gpid > 1);
  await adapter.stop();
  let alive = true;
  const reapDeadline = Date.now() + 500;
  while (Date.now() < reapDeadline) {
    try {
      process.kill(gpid, 0);
      await new Promise((r) => setTimeout(r, 15));
    } catch {
      // catch-ok: ESRCH 表示孙进程已被进程树清理
      alive = false;
      break;
    }
  }
  assert.equal(alive, false, "stop() must kill descendant tree even when wrapper already exited");
});

