import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { WebSocket } from "ws";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";
import { desktopRoot, loadMainModule, repoRoot } from "./load-main.mjs";

let suiteHome;
before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-sess-rel-m3-home-");
});
after(async () => {
  await suiteHome?.restore();
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const tmpBuildDir = fs.mkdtempSync(
  path.join(cacheBaseDir, `equaxis-m3-rel-${process.pid}-`)
);

after(() => {
  try {
    fs.rmSync(tmpBuildDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // 清理临时构建缓存失败时静默忽略
  }
});

await Promise.all([
  build({
    entryPoints: [path.join(desktopRoot, "src", "main", "pi-rpc-adapter.ts")],
    outfile: path.join(tmpBuildDir, "pi-rpc-adapter.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["electron", "ws", "@earendil-works/*", "fsevents"],
    logLevel: "silent"
  }),
  build({
    entryPoints: [path.join(desktopRoot, "src", "renderer", "lib", "client.ts")],
    outfile: path.join(tmpBuildDir, "renderer-client.mjs"),
    bundle: true,
    platform: "neutral",
    format: "esm",
    target: "es2022",
    tsconfig: path.join(desktopRoot, "tsconfig.json"),
    logLevel: "silent"
  }),
  (async () => {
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
    await build({
      stdin: {
        contents: [
          'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
          'export { findStaleStreamingSessionIds, STREAMING_WATCHDOG_INTERVAL_MS, STREAMING_WATCHDOG_TIMEOUT_MS } from "./src/renderer/store/slices/session-slice.ts";'
        ].join("\n"),
        resolveDir: desktopRoot,
        loader: "ts"
      },
      outfile: path.join(tmpBuildDir, "store-bundle.mjs"),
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
    });
  })()
]);

const { AgentBridge, computeRuntimeConfigSignature } = await loadMainModule("agent-bridge");
const { DesktopRuntime } = await loadMainModule("desktop-runtime");
const { startDesktopBridgeServer } = await loadMainModule("bridge-server");
const { EquaxisServices } = await loadMainModule("equaxis-services");
const { NativeClient } = await loadMainModule("native-client");
const { PiRpcAdapter } = await import(pathToFileURL(path.join(tmpBuildDir, "pi-rpc-adapter.mjs")).href);
const { disposeDesktopClient, getDesktopClient } = await import(
  pathToFileURL(path.join(tmpBuildDir, "renderer-client.mjs")).href
);
const {
  useDesktopStore,
  findStaleStreamingSessionIds,
  STREAMING_WATCHDOG_INTERVAL_MS,
  STREAMING_WATCHDOG_TIMEOUT_MS
} = await import(pathToFileURL(path.join(tmpBuildDir, "store-bundle.mjs")).href);

async function waitForCondition(predicate, timeoutMs = 5000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
}

test("D1: AgentBridge.stopSessionRuntime emits status:false when stopping a running runtime", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-m3-stop-running-"));
  const policiesFile = path.join(tempDir, "connector-policies.json");
  fs.writeFileSync(policiesFile, "{}", "utf8");

  const nativeClient = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: path.join(os.tmpdir(), "nonexistent-native.exe")
  });
  const services = new EquaxisServices({ repoRoot });
  let stopCalled = 0;

  const bridge = new AgentBridge({
    repoRoot,
    nativeClient,
    services,
    connectorPoliciesFile: policiesFile,
    mcpServersFile: path.join(tempDir, "mcp-servers.json"),
    hooksGlobalFile: path.join(tempDir, "hooks.json"),
    userSkillsDir: path.join(tempDir, "skills"),
    backendFactory: () => {
      const listeners = new Set();
      let alive = true;
      return {
        kind: "pi",
        async start() {},
        async stop() {
          stopCalled += 1;
          alive = false;
          // 注意：此处即便不发射或发射 status:false，stopRuntimeEntry 已先 unsubscribeEvents，
          // 必须由 stopRuntimeEntry 在 stop 后主动补偿 status:false
          for (const fn of listeners) fn({ sessionId: "sess-stop-1", type: "status", isRunning: false });
        },
        isAlive: () => alive,
        async prompt() {
          for (const fn of listeners) fn({ sessionId: "sess-stop-1", type: "status", isRunning: true });
          return { disposition: "started" };
        },
        async abort() {},
        async getState() {
          return { isRunning: alive };
        },
        onEvent(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        }
      };
    }
  });

  t.after(async () => {
    await bridge.dispose();
    await nativeClient.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const events = [];
  const off = bridge.onAgentEvent((ev) => events.push(ev));
  t.after(off);

  await bridge.agentSend({
    sessionId: "sess-stop-1",
    cwd: tempDir,
    message: "run long task",
    permissionMode: "default"
  });
  assert.equal(events.some((e) => e.type === "status" && e.isRunning === true), true);

  await bridge.stopSessionRuntime("sess-stop-1");
  assert.equal(stopCalled, 1);

  const statusEvents = events.filter((e) => e.sessionId === "sess-stop-1" && e.type === "status");
  assert.equal(statusEvents.length, 2);
  assert.equal(statusEvents[1].isRunning, false);
});

test("D1 & D2: PiRpcAdapter emits redacted crash error before status:false on unexpected exit and warns on startup model/thinking failure", async () => {
  const proc = new EventEmitter();
  proc.pid = 424242;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.stdin = { writable: true, destroyed: false, write() {}, destroy() {} };
  proc.stdout = { destroy() {} };
  proc.stderr = { destroy() {} };

  const stderrLines = [
    ...Array.from({ length: 18 }, (_, i) => `stderr line ${i + 1}`),
    "FATAL token=Bearer supersecrettoken12345",
    "KEY=sk-ant-api03-verysecretkeyvalue999"
  ].join("\n");

  class MockRpcClient {
    constructor() {
      this.process = proc;
    }
    async start() {}
    async stop() {}
    onEvent() {
      return () => {};
    }
    getStderr() {
      return stderrLines;
    }
    async prompt() {
      return "started";
    }
    async abort() {}
    async compact() {}
    async setModel() {
      throw new Error("model quota exceeded");
    }
    async setThinkingLevel() {
      throw new Error("thinking level unsupported");
    }
    async getState() {
      return {};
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
    loadPiModule: async () => ({ RpcClient: MockRpcClient })
  });

  const events = [];
  const exits = [];
  adapter.onEvent((ev) => events.push(ev));
  adapter.onExit((info) => exits.push(info));

  await adapter.start({
    sessionId: "sess-crash",
    cwd: repoRoot,
    permissionMode: "default",
    model: { provider: "anthropic", modelId: "claude-opus-4" },
    thinkingLevel: "high"
  });

  // D2: start() 中 setModel/setThinkingLevel 失败不再吞错，必须发出 level:"warn" 的 system_notice
  const notices = events.filter((e) => e.type === "system_notice");
  assert.equal(notices.length, 2);
  assert.equal(notices[0].level, "warn");
  assert.match(notices[0].message, /anthropic\/claude-opus-4/);
  assert.match(notices[0].message, /model quota exceeded/);
  assert.equal(notices[1].level, "warn");
  assert.match(notices[1].message, /high/);
  assert.match(notices[1].message, /thinking level unsupported/);

  // 模拟进入运行状态后子进程非预期退出
  await adapter.prompt({ message: "hello" });
  const beforeCrashLen = events.length;
  proc.emit("exit", 137, "SIGKILL");

  const afterCrash = events.slice(beforeCrashLen);
  const errorIdx = afterCrash.findIndex((e) => e.type === "error");
  const statusFalseIdx = afterCrash.findIndex((e) => e.type === "status" && e.isRunning === false);
  assert.ok(errorIdx !== -1, "unexpected crash must emit error event");
  assert.ok(statusFalseIdx !== -1, "unexpected crash must emit status:false");
  assert.ok(errorIdx < statusFalseIdx, "error event must be emitted BEFORE status:false");

  const crashMsg = afterCrash[errorIdx].message;
  assert.match(crashMsg, /exit code 137/i);
  assert.match(crashMsg, /signal SIGKILL/i);
  assert.match(crashMsg, /\[REDACTED\]/);
  assert.equal(crashMsg.includes("supersecrettoken12345"), false);
  assert.equal(crashMsg.includes("verysecretkeyvalue999"), false);
  // 仅保留末尾最多 15 行（总 20 行，前 5 行不应出现，第 6..18 行应保留）
  assert.equal(crashMsg.includes("stderr line 5\n"), false);
  assert.equal(crashMsg.includes("stderr line 6"), true);
  assert.equal(crashMsg.includes("stderr line 18"), true);
  assert.deepEqual(exits, [{ code: 137, signal: "SIGKILL" }]);

  // 正常 stop()（stopping=true）触发的非 0 exit 不得误发崩溃 error
  const stopProc = new EventEmitter();
  stopProc.pid = 424243;
  stopProc.exitCode = null;
  stopProc.signalCode = null;
  stopProc.stdin = { writable: true, destroyed: false, write() {}, destroy() {} };
  stopProc.stdout = { destroy() {} };
  stopProc.stderr = { destroy() {} };
  const stopAdapter = new PiRpcAdapter({
    repoRoot,
    loadPiModule: async () => ({
      RpcClient: class {
        constructor() {
          this.process = stopProc;
        }
        async start() {}
        async stop() {
          stopProc.emit("exit", 1, null);
        }
        onEvent() { return () => {}; }
        getStderr() { return "expected shutdown"; }
        async prompt() { return "started"; }
        async abort() {}
        async compact() {}
        async setModel() {}
        async setThinkingLevel() {}
        async getState() { return {}; }
        async getAvailableModels() { return []; }
        async getCommands() { return []; }
      }
    })
  });
  const stopEvents = [];
  stopAdapter.onEvent((ev) => stopEvents.push(ev));
  await stopAdapter.start({ sessionId: "sess-clean-stop", cwd: repoRoot, permissionMode: "default" });
  await stopAdapter.stop();
  assert.equal(stopEvents.some((e) => e.type === "error"), false);
});

test("D2: AgentBridge.agentSend emits system_notice warn when setModel/setThinkingLevel fails on reused runtime", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-m3-d2-bridge-"));
  const policiesFile = path.join(tempDir, "connector-policies.json");
  fs.writeFileSync(policiesFile, "{}", "utf8");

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
    mcpServersFile: path.join(tempDir, "mcp-servers.json"),
    hooksGlobalFile: path.join(tempDir, "hooks.json"),
    userSkillsDir: path.join(tempDir, "skills"),
    backendFactory: () => {
      const listeners = new Set();
      return {
        kind: "pi",
        async start() {},
        async stop() {},
        isAlive: () => true,
        async prompt() {
          for (const fn of listeners) fn({ sessionId: "sess-d2-warn", type: "agent_end" });
          for (const fn of listeners) fn({ sessionId: "sess-d2-warn", type: "status", isRunning: false });
          return { disposition: "started" };
        },
        async abort() {},
        async getState() {
          return { isRunning: false };
        },
        async setModel() {
          throw new Error("unknown model");
        },
        async setThinkingLevel() {
          throw new Error("invalid thinking level");
        },
        onEvent(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        }
      };
    }
  });

  t.after(async () => {
    await bridge.dispose();
    await nativeClient.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const notices = [];
  const off = bridge.onAgentEvent((ev) => {
    if (ev.type === "system_notice") notices.push(ev);
  });
  t.after(off);

  // 首轮启动建立运行时
  await bridge.agentSend({
    sessionId: "sess-d2-warn",
    cwd: tempDir,
    message: "turn 1",
    permissionMode: "default"
  });

  // A failed explicit switch must not send the prompt to the previous provider.
  await assert.rejects(bridge.agentSend({
    sessionId: "sess-d2-warn",
    cwd: tempDir,
    message: "turn 2",
    permissionMode: "default",
    model: { provider: "openai", modelId: "bad-model" }
  }), /not sent/);
  await bridge.agentSend({
    sessionId: "sess-d2-warn",
    cwd: tempDir,
    message: "turn 3",
    permissionMode: "default",
    thinkingLevel: "xhigh"
  });

  assert.equal(notices.length, 2);
  assert.equal(notices[0].level, "warn");
  assert.match(notices[0].message, /openai\/bad-model/);
  assert.match(notices[0].message, /unknown model/);
  assert.equal(notices[1].level, "warn");
  assert.match(notices[1].message, /xhigh/);
  assert.match(notices[1].message, /invalid thinking level/);
});

test("D3: computeRuntimeConfigSignature detects config & skill edits and defers restart while turn is running", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-m3-d3-"));
  const workDir = path.join(tempDir, "workspace");
  const piDir = path.join(workDir, ".pi");
  const projectSkillsDir = path.join(piDir, "skills");
  const userSkillsDir = path.join(tempDir, "user-skills");
  const mcpGlobalFile = path.join(tempDir, "mcp-servers.json");
  const hooksGlobalFile = path.join(tempDir, "hooks.json");
  const policiesFile = path.join(tempDir, "connector-policies.json");

  fs.mkdirSync(projectSkillsDir, { recursive: true });
  fs.mkdirSync(userSkillsDir, { recursive: true });
  fs.writeFileSync(policiesFile, "{}", "utf8");

  // 1. 缺失文件时签名完全确定，修改任一配置文件或 skills 目录均改变签名
  const sigEmptyA = computeRuntimeConfigSignature({
    cwd: workDir,
    mcpServersFile: mcpGlobalFile,
    hooksGlobalFile,
    userSkillsDir
  });
  const sigEmptyB = computeRuntimeConfigSignature({
    cwd: workDir,
    mcpServersFile: mcpGlobalFile,
    hooksGlobalFile,
    userSkillsDir
  });
  assert.equal(sigEmptyA, sigEmptyB);

  const projectMcpFile = path.join(workDir, ".mcp.json");
  fs.writeFileSync(projectMcpFile, JSON.stringify({ mcpServers: { demo: { command: "node" } } }), "utf8");
  const sigAfterMcp = computeRuntimeConfigSignature({
    cwd: workDir,
    mcpServersFile: mcpGlobalFile,
    hooksGlobalFile,
    userSkillsDir
  });
  assert.notEqual(sigAfterMcp, sigEmptyA);

  const skillDir = path.join(projectSkillsDir, "demo-skill");
  fs.mkdirSync(skillDir, { recursive: true });
  const skillFile = path.join(skillDir, "SKILL.md");
  fs.writeFileSync(skillFile, "---\nname: demo\n---\nbody\n", "utf8");
  const sigAfterSkill = computeRuntimeConfigSignature({
    cwd: workDir,
    mcpServersFile: mcpGlobalFile,
    hooksGlobalFile,
    userSkillsDir
  });
  assert.notEqual(sigAfterSkill, sigAfterMcp);

  // mtime 变化也必须反映在签名中
  const futureTime = new Date(Date.now() + 60_000);
  fs.utimesSync(skillFile, futureTime, futureTime);
  const sigAfterMtime = computeRuntimeConfigSignature({
    cwd: workDir,
    mcpServersFile: mcpGlobalFile,
    hooksGlobalFile,
    userSkillsDir
  });
  assert.notEqual(sigAfterMtime, sigAfterSkill);

  // 校验全局 mcpServersFile / hooksGlobalFile / 项目 .pi/equaxis.json / userSkillsDir 变化均会改变签名
  fs.writeFileSync(mcpGlobalFile, JSON.stringify({ mcpServers: { g: { command: "echo" } } }), "utf8");
  const sigAfterGlobalMcp = computeRuntimeConfigSignature({ cwd: workDir, mcpServersFile: mcpGlobalFile, hooksGlobalFile, userSkillsDir });
  assert.notEqual(sigAfterGlobalMcp, sigAfterMtime);

  fs.writeFileSync(path.join(piDir, "equaxis.json"), JSON.stringify({ schemaVersion: 1 }), "utf8");
  const sigAfterEquaxis = computeRuntimeConfigSignature({ cwd: workDir, mcpServersFile: mcpGlobalFile, hooksGlobalFile, userSkillsDir });
  assert.notEqual(sigAfterEquaxis, sigAfterGlobalMcp);

  fs.writeFileSync(hooksGlobalFile, JSON.stringify({ version: 1, hooks: [] }), "utf8");
  const sigAfterGlobalHooks = computeRuntimeConfigSignature({ cwd: workDir, mcpServersFile: mcpGlobalFile, hooksGlobalFile, userSkillsDir });
  assert.notEqual(sigAfterGlobalHooks, sigAfterEquaxis);

  const userSkillSub = path.join(userSkillsDir, "u-skill");
  fs.mkdirSync(userSkillSub, { recursive: true });
  fs.writeFileSync(path.join(userSkillSub, "SKILL.md"), "---\nname: u\n---\n", "utf8");
  const sigAfterUserSkill = computeRuntimeConfigSignature({ cwd: workDir, mcpServersFile: mcpGlobalFile, hooksGlobalFile, userSkillsDir });
  assert.notEqual(sigAfterUserSkill, sigAfterGlobalHooks);

  // 2. 运行中回合保护：变更配置时绝不强杀当前回合，标记 pendingRestart 并在回合结束或下一轮重启
  const mockCliPath = path.join(tempDir, "mock-d3-cli.mjs");
  const promptLogPath = path.join(workDir, "prompt-log.jsonl");
  fs.writeFileSync(
    mockCliPath,
    `
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const logFile = path.join(process.cwd(), "prompt-log.jsonl");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));

rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    const msg = String(cmd.message ?? "");
    const hooksContent = fs.existsSync(path.join(process.cwd(), ".pi", "hooks.json"))
      ? fs.readFileSync(path.join(process.cwd(), ".pi", "hooks.json"), "utf8")
      : "";
    fs.appendFileSync(
      logFile,
      JSON.stringify({ pid: process.pid, message: msg, streamingBehavior: cmd.streamingBehavior ?? null, hooksContent }) + "\\n",
      "utf8"
    );
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
    if (msg.includes("STAY_RUNNING")) {
      process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
      return;
    }
    process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} }) + "\\n");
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
    connectorPoliciesFile: policiesFile,
    mcpServersFile: mcpGlobalFile,
    hooksGlobalFile,
    userSkillsDir,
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

  const created = await bridge.sessionsCreate({ cwd: workDir, permissionMode: "default" });

  // 启动运行中回合（不立即结束）
  await bridge.agentSend({
    sessionId: created.session.id,
    cwd: workDir,
    sessionFile: created.session.path,
    message: "STAY_RUNNING turn 1",
    permissionMode: "default"
  });
  await waitForCondition(() =>
    events.some((e) => e.sessionId === created.session.id && e.type === "status" && e.isRunning === true)
  );

  // 回合执行期间修改 .pi/hooks.json 并发送 steer 消息：必须复用原进程而不强杀
  fs.writeFileSync(path.join(piDir, "hooks.json"), JSON.stringify({ version: 1, hooks: [{ id: "h1" }] }), "utf8");
  await bridge.agentSend({
    sessionId: created.session.id,
    cwd: workDir,
    sessionFile: created.session.path,
    message: "STEER_AND_FINISH",
    permissionMode: "default"
  });

  const turnEnded = await waitForCondition(() =>
    events.some((e) => e.sessionId === created.session.id && e.type === "status" && e.isRunning === false)
  );
  assert.ok(turnEnded, "steer finishing message should settle turn 1");

  // 回合结束后再次发送消息：应已重启为新进程（不同 PID）并加载新配置
  await bridge.agentSend({
    sessionId: created.session.id,
    cwd: workDir,
    sessionFile: created.session.path,
    message: "FRESH_TURN_AFTER_RESTART",
    permissionMode: "default"
  });

  const rows = await waitForCondition(() => {
    if (!fs.existsSync(promptLogPath)) return null;
    const list = fs
      .readFileSync(promptLogPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    return list.length >= 3 ? list : null;
  });

  assert.ok(rows);
  assert.equal(rows[0].pid, rows[1].pid, "steer during running turn must reuse existing PID");
  assert.equal(rows[1].streamingBehavior, "steer");
  assert.notEqual(rows[2].pid, rows[0].pid, "after turn completes, next send must use restarted PID");
  assert.match(rows[2].hooksContent, /"h1"/);
});

test("D3 回归: steer 响应与 agent_end 同 chunk 先到达而 agent_settled 跨 chunk 延迟到达时，不得误吞 agent_settled 导致状态悬挂", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-m3-d3-split-"));
  const workDir = path.join(tempDir, "workspace");
  const piDir = path.join(workDir, ".pi");
  const policiesFile = path.join(tempDir, "connector-policies.json");
  fs.mkdirSync(piDir, { recursive: true });
  fs.writeFileSync(policiesFile, "{}", "utf8");

  const mockCliPath = path.join(tempDir, "mock-d3-split-cli.mjs");
  const promptLogPath = path.join(workDir, "prompt-log.jsonl");
  fs.writeFileSync(
    mockCliPath,
    `
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const logFile = path.join(process.cwd(), "prompt-log.jsonl");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));

rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    const msg = String(cmd.message ?? "");
    const hooksContent = fs.existsSync(path.join(process.cwd(), ".pi", "hooks.json"))
      ? fs.readFileSync(path.join(process.cwd(), ".pi", "hooks.json"), "utf8")
      : "";
    fs.appendFileSync(
      logFile,
      JSON.stringify({ pid: process.pid, message: msg, streamingBehavior: cmd.streamingBehavior ?? null, hooksContent }) + "\\n",
      "utf8"
    );
    if (msg.includes("STAY_RUNNING")) {
      process.stdout.write(
        JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n" +
        JSON.stringify({ type: "agent_start" }) + "\\n"
      );
      return;
    }
    if (msg.includes("STEER_AND_FINISH")) {
      // 将 response(prompt) 与 agent_end 合并到同一 chunk，延迟发送 agent_settled 稳定复现跨 chunk 竞态
      process.stdout.write(
        JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n" +
        JSON.stringify({ type: "agent_end" }) + "\\n"
      );
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
      }, 40);
      return;
    }
    process.stdout.write(
      JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n" +
      JSON.stringify({ type: "agent_end" }) + "\\n" +
      JSON.stringify({ type: "agent_settled" }) + "\\n"
    );
    return;
  }
  process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} }) + "\\n");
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
    connectorPoliciesFile: policiesFile,
    mcpServersFile: path.join(tempDir, "mcp-servers.json"),
    hooksGlobalFile: path.join(tempDir, "hooks.json"),
    userSkillsDir: path.join(tempDir, "skills"),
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

  const created = await bridge.sessionsCreate({ cwd: workDir, permissionMode: "default" });
  await bridge.agentSend({
    sessionId: created.session.id,
    cwd: workDir,
    sessionFile: created.session.path,
    message: "STAY_RUNNING turn 1",
    permissionMode: "default"
  });
  await waitForCondition(() =>
    events.some((e) => e.sessionId === created.session.id && e.type === "status" && e.isRunning === true)
  );

  fs.writeFileSync(path.join(piDir, "hooks.json"), JSON.stringify({ version: 1, hooks: [{ id: "h-split" }] }), "utf8");
  await bridge.agentSend({
    sessionId: created.session.id,
    cwd: workDir,
    sessionFile: created.session.path,
    message: "STEER_AND_FINISH",
    permissionMode: "default"
  });

  const turnEnded = await waitForCondition(() =>
    events.some((e) => e.sessionId === created.session.id && e.type === "status" && e.isRunning === false)
  );
  assert.ok(turnEnded, "delayed agent_settled after chunk-split steer response+agent_end must settle turn 1");

  await bridge.agentSend({
    sessionId: created.session.id,
    cwd: workDir,
    sessionFile: created.session.path,
    message: "FRESH_TURN_AFTER_RESTART",
    permissionMode: "default"
  });

  const rows = await waitForCondition(() => {
    if (!fs.existsSync(promptLogPath)) return null;
    const list = fs
      .readFileSync(promptLogPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    return list.length >= 3 ? list : null;
  });
  assert.ok(rows);
  assert.equal(rows[0].pid, rows[1].pid);
  assert.equal(rows[1].streamingBehavior, "steer");
  assert.notEqual(rows[2].pid, rows[0].pid, "pendingRestart runtime must tear down and restart after delayed settle");
  assert.match(rows[2].hooksContent, /"h-split"/);
});

test("D6: bridge-server emits agent.cursor_gap after WS backpressure drops frames and buffer recovers", async (t) => {
  withIsolatedHome(t, "equaxis-m3-d6-bs-");
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-m3-d6-bs-"));
  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: repoRoot,
    uiStateFile: path.join(tempDir, "ui-state.json"),
    settingsFile: path.join(tempDir, "settings.json"),
    projectsFile: path.join(tempDir, "projects.json"),
    scratchSessionsDir: path.join(tempDir, "scratch-sessions"),
    autoStartScheduleRunner: false
  });
  const handle = await startDesktopBridgeServer({
    port: 0,
    runtime,
    ownsRuntime: true
  });
  t.after(async () => {
    await handle.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const receivedFrames = [];
  const clientWs = new WebSocket(
    `ws://127.0.0.1:${handle.port}/ws`,
    {
      origin: `http://127.0.0.1:${handle.port}`,
      headers: { "X-Equaxis-Token": handle.authToken }
    }
  );
  await new Promise((resolve, reject) => {
    clientWs.once("open", resolve);
    clientWs.once("error", reject);
  });
  clientWs.on("message", (raw) => receivedFrames.push(JSON.parse(raw.toString())));
  t.after(() => clientWs.close());

  const serverWs = await waitForCondition(() => {
    const first = [...handle.wss.clients][0];
    return first ?? null;
  });
  assert.ok(serverWs);

  let fakeBuffered = 0;
  Object.defineProperty(serverWs, "bufferedAmount", {
    configurable: true,
    get: () => fakeBuffered
  });

  const emitBridgeEvent = (ev) => runtime.agentBridge.emit(ev);

  // 帧 1 正常发送
  emitBridgeEvent({ sessionId: "s-bp", type: "text_delta", messageId: "m1", delta: "one" });
  await waitForCondition(() => receivedFrames.length >= 1);

  // 触发背压：bufferedAmount > 2MB，跳过帧 2 和帧 3
  fakeBuffered = 3 * 1024 * 1024;
  emitBridgeEvent({ sessionId: "s-bp", type: "text_delta", messageId: "m1", delta: "two-drop" });
  emitBridgeEvent({ sessionId: "s-bp", type: "text_delta", messageId: "m1", delta: "three-drop" });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(receivedFrames.length, 1);

  // 缓冲恢复，发送帧 4：服务端必须先主动补发 agent.cursor_gap，再发送帧 4
  fakeBuffered = 0;
  emitBridgeEvent({ sessionId: "s-bp", type: "text_delta", messageId: "m1", delta: "four" });
  await waitForCondition(() => receivedFrames.length >= 3);

  assert.equal(receivedFrames[0].event, "agent.event");
  assert.equal(receivedFrames[0].payload.delta, "one");
  assert.equal(receivedFrames[1].event, "agent.cursor_gap");
  assert.equal(receivedFrames[1].payload.backpressure, true);
  assert.equal(receivedFrames[1].payload.latestCursor, 3);
  assert.equal(receivedFrames[2].event, "agent.event");
  assert.equal(receivedFrames[2].payload.delta, "four");
  assert.equal(receivedFrames[2].payload.cursor, 4);
});

test("D6: WebSocketEventBus detects cursor jumps, runs single-flight delta catchup in order, and dispatches equaxis:ws-reconnected on cursorGap", async (t) => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevFetch = globalThis.fetch;
  const prevWebSocket = globalThis.WebSocket;

  const sockets = [];
  class MockWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = MockWebSocket.CONNECTING;
      sockets.push(this);
    }
    send() {}
    close() {
      this.readyState = MockWebSocket.CLOSED;
    }
    emitOpen() {
      this.readyState = MockWebSocket.OPEN;
      this.onopen?.();
    }
    emitMessage(obj) {
      this.onmessage?.({ data: JSON.stringify(obj) });
    }
  }

  const dispatchedEvents = [];
  globalThis.WebSocket = MockWebSocket;
  globalThis.document = { querySelector: () => null };
  globalThis.window = {
    __EQUAXIS_BRIDGE_TOKEN__: "tok-m3-d6",
    location: { protocol: "http:", host: "127.0.0.1:30142" },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    dispatchEvent: (ev) => {
      dispatchedEvents.push(ev.type);
      return true;
    }
  };

  const deltaCalls = [];
  let pendingDeltaResolve = null;
  let nextDeltaPayload = null;
  globalThis.fetch = async (url) => {
    deltaCalls.push(String(url));
    if (nextDeltaPayload) {
      const data = nextDeltaPayload;
      nextDeltaPayload = null;
      return { ok: true, status: 200, async json() { return data; } };
    }
    return await new Promise((resolve) => {
      pendingDeltaResolve = (payload) =>
        resolve({ ok: true, status: 200, async json() { return payload; } });
    });
  };

  t.after(() => {
    disposeDesktopClient();
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    if (prevFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = prevFetch;
    if (prevWebSocket === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = prevWebSocket;
  });

  disposeDesktopClient();
  const client = getDesktopClient();
  const received = [];
  const off = client.onAgentEvent((ev) => received.push(ev));
  t.after(off);

  sockets[0].emitOpen();
  sockets[0].emitMessage({
    event: "agent.event",
    payload: { sessionId: "s1", type: "text_delta", messageId: "m1", delta: "c1", cursor: 1 }
  });
  sockets[0].emitMessage({
    event: "agent.event",
    payload: { sessionId: "s1", type: "text_delta", messageId: "m1", delta: "c2", cursor: 2 }
  });

  // 跳变 2 -> 5，且在 delta 请求返回前再到达 6 和重复 5（必须单飞防重入）
  sockets[0].emitMessage({
    event: "agent.event",
    payload: { sessionId: "s1", type: "text_delta", messageId: "m1", delta: "c5", cursor: 5 }
  });
  sockets[0].emitMessage({
    event: "agent.event",
    payload: { sessionId: "s1", type: "text_delta", messageId: "m1", delta: "c6", cursor: 6 }
  });
  sockets[0].emitMessage({
    event: "agent.event",
    payload: { sessionId: "s1", type: "text_delta", messageId: "m1", delta: "c5-dup", cursor: 5 }
  });

  assert.equal(deltaCalls.length, 1);
  assert.equal(deltaCalls[0], "/api/events/delta?since=2");
  assert.deepEqual(received.map((e) => e.cursor), [1, 2]);

  // 补齐 3, 4, 5（同时含重复 5）
  pendingDeltaResolve({
    events: [
      { sessionId: "s1", type: "text_delta", messageId: "m1", delta: "c3", cursor: 3 },
      { sessionId: "s1", type: "text_delta", messageId: "m1", delta: "c4", cursor: 4 },
      { sessionId: "s1", type: "text_delta", messageId: "m1", delta: "c5", cursor: 5 }
    ],
    latestCursor: 6,
    oldestCursor: 1,
    gap: false,
    hasMore: false
  });

  await waitForCondition(() => received.length >= 6);
  assert.deepEqual(
    received.map((e) => ({ cursor: e.cursor, delta: e.delta })),
    [
      { cursor: 1, delta: "c1" },
      { cursor: 2, delta: "c2" },
      { cursor: 3, delta: "c3" },
      { cursor: 4, delta: "c4" },
      { cursor: 5, delta: "c5" },
      { cursor: 6, delta: "c6" }
    ]
  );
  assert.equal(dispatchedEvents.length, 0);

  // 再次发生游标跳变且响应包含 cursorGap: true -> 必须派发 equaxis:ws-reconnected
  nextDeltaPayload = {
    events: [{ sessionId: "s1", type: "text_delta", messageId: "m1", delta: "c9", cursor: 9 }],
    latestCursor: 10,
    oldestCursor: 9,
    gap: false,
    cursorGap: true,
    hasMore: false
  };
  sockets[0].emitMessage({
    event: "agent.event",
    payload: { sessionId: "s1", type: "text_delta", messageId: "m1", delta: "c10", cursor: 10 }
  });

  await waitForCondition(() => dispatchedEvents.includes("equaxis:ws-reconnected"));
  assert.equal(deltaCalls[1], "/api/events/delta?since=6");
  assert.deepEqual(received.slice(6).map((e) => e.cursor), [9, 10]);
});

test("D1 & D2: session-slice handles abortAgent failure cleanup, model/thinking rollback, sendPrompt/compactSession contract, and streaming watchdog", async (t) => {
  // 1. 纯函数 findStaleStreamingSessionIds 单元测试
  assert.equal(STREAMING_WATCHDOG_INTERVAL_MS, 20_000);
  assert.equal(STREAMING_WATCHDOG_TIMEOUT_MS, 30_000);
  assert.deepEqual(
    findStaleStreamingSessionIds(
      ["s-stale", "s-fresh", "s-approval"],
      { "s-stale": 1000, "s-fresh": 25_000, "s-approval": 1000 },
      [{ id: "apr-1", sessionId: "s-approval", status: "pending" }],
      40_000,
      30_000
    ),
    ["s-stale"]
  );

  // 2. Store 状态与行为测试
  const prevWindow = globalThis.window;
  let abortImpl = async () => {};
  let setModelImpl = async () => {};
  let setThinkingImpl = async () => {};
  let sendImpl = async () => ({ accepted: true, disposition: "started" });
  let compactImpl = async () => {};
  let sessionsListCalls = 0;
  let serverSessions = [];

  globalThis.window = {
    equaxis: {
      isElectron: true,
      platform: "win32",
      getBootstrap: async () => ({
        defaultCwd: "D:\\proj",
        equaxisVersion: "1.0.0",
        piVersion: "1.3.0",
        sandboxed: false,
        engineHealth: { ok: true, engine: "rust" },
        recentWorkspaces: []
      }),
      onAgentEvent: () => () => {},
      onPreviewEvent: () => () => {},
      sessionsList: async () => {
        sessionsListCalls += 1;
        return serverSessions;
      },
      agentAbort: async (p) => abortImpl(p),
      agentSetModel: async (p) => setModelImpl(p),
      agentSetThinkingLevel: async (p) => setThinkingImpl(p),
      agentSend: async (p) => sendImpl(p),
      agentCompact: async (p) => compactImpl(p),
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
    activeSessionId: "s1",
    activeSessionPath: "D:\\proj\\s1.jsonl",
    sessions: [
      {
        id: "s1",
        path: "D:\\proj\\s1.jsonl",
        cwd: "D:\\proj",
        name: "S1",
        createdAt: "2026-12-05T00:00:00.000Z",
        updatedAt: "2026-12-05T00:00:00.000Z",
        messageCount: 0,
        firstMessage: "",
        isRunning: true,
        permissionMode: "default"
      }
    ],
    streamingSessionIds: ["s1"],
    messagesBySession: { s1: [] },
    activeModel: { provider: "openai", id: "gpt-4.1" },
    thinkingLevel: "medium",
    permissionNotice: null,
    approvals: [],
    backgroundTasks: null
  });

  // D1: abortAgent 即使抛错也必须清理 isRunning 与 streamingSessionIds 并写 permissionNotice
  abortImpl = async () => {
    throw new Error("abort IPC failed");
  };
  await useDesktopStore.getState().abortAgent();
  assert.match(useDesktopStore.getState().permissionNotice ?? "", /abort IPC failed/);
  assert.equal(useDesktopStore.getState().sessions[0].isRunning, false);
  assert.deepEqual(useDesktopStore.getState().streamingSessionIds, []);

  // D2: setModel / setThinkingLevel 失败立即回滚并设 permissionNotice
  setModelImpl = async () => {
    throw new Error("provider unreachable");
  };
  await useDesktopStore.getState().setModel("anthropic", "claude-opus-4");
  assert.deepEqual(useDesktopStore.getState().activeModel, { provider: "openai", id: "gpt-4.1" });
  assert.match(useDesktopStore.getState().permissionNotice ?? "", /provider unreachable/);

  setThinkingImpl = async () => {
    throw new Error("xhigh unsupported");
  };
  await useDesktopStore.getState().setThinkingLevel("xhigh");
  assert.equal(useDesktopStore.getState().thinkingLevel, "medium");
  assert.match(useDesktopStore.getState().permissionNotice ?? "", /xhigh unsupported/);

  // D4 接口契约: sendPrompt 成功返回 true，拒收/抛错返回 false 且保留 system error message
  sendImpl = async () => ({ accepted: false, disposition: "blocked by policy" });
  const rejectedRes = await useDesktopStore.getState().sendPrompt("test reject");
  assert.equal(rejectedRes, false);
  assert.equal(useDesktopStore.getState().sessions[0].isRunning, false);
  assert.equal(
    useDesktopStore.getState().messagesBySession.s1.some((m) => m.role === "system" && /blocked by policy/.test(m.text)),
    true
  );

  sendImpl = async () => {
    throw new Error("network down");
  };
  const errRes = await useDesktopStore.getState().sendPrompt("test throw");
  assert.equal(errRes, false);
  assert.equal(
    useDesktopStore.getState().messagesBySession.s1.some((m) => m.role === "system" && /network down/.test(m.text)),
    true
  );

  // D4 接口契约: compactSession 无 activeSessionId 或失败返回 false 并设置 permissionNotice
  useDesktopStore.setState({ activeSessionId: null, permissionNotice: null });
  const compactNoSess = await useDesktopStore.getState().compactSession();
  assert.equal(compactNoSess, false);
  assert.ok(useDesktopStore.getState().permissionNotice);

  useDesktopStore.setState({ activeSessionId: "s1", permissionNotice: null });
  compactImpl = async () => {
    throw new Error("compact failed");
  };
  const compactErr = await useDesktopStore.getState().compactSession();
  assert.equal(compactErr, false);
  assert.match(useDesktopStore.getState().permissionNotice ?? "", /compact failed/);

  compactImpl = async () => {};
  assert.equal(await useDesktopStore.getState().compactSession(), true);

  // D1: 20s/30s 流式看门狗在假定时器下校验服务端真实状态并校正卡死会话，结束后取消无谓扫描
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  sendImpl = async () => ({ accepted: true, disposition: "started" });
  serverSessions = [
    {
      ...useDesktopStore.getState().sessions[0],
      isRunning: false
    }
  ];

  const okSend = await useDesktopStore.getState().sendPrompt("watchdog test");
  assert.equal(okSend, true);
  assert.deepEqual(useDesktopStore.getState().streamingSessionIds, ["s1"]);

  // 20s 第一次扫描时仅经过 20s (< 30s)，不应触发 sessionsList
  t.mock.timers.tick(20_000);
  await Promise.resolve();
  assert.equal(sessionsListCalls, 0);

  // 40s 第二次扫描时已超过 30s 无流式事件且无审批卡片，必须调用 sessionsList() 并同步校正状态
  t.mock.timers.tick(20_000);
  for (let i = 0; i < 15 && useDesktopStore.getState().streamingSessionIds.length > 0; i += 1) {
    await Promise.resolve();
  }
  assert.equal(sessionsListCalls, 1);
  assert.equal(useDesktopStore.getState().sessions[0].isRunning, false);
  assert.deepEqual(useDesktopStore.getState().streamingSessionIds, []);

  // 会话结束后再推进 60s 不应继续无谓轮询
  t.mock.timers.tick(60_000);
  await Promise.resolve();
  assert.equal(sessionsListCalls, 1);

  // 有待审批卡片时，看门狗超过 30s 也不得误杀或发起多余校验
  useDesktopStore.setState({
    approvals: [{ id: "apr-hold", toolName: "bash", summary: "rm", risk: "high", createdAt: new Date().toISOString(), status: "pending" }]
  });
  await useDesktopStore.getState().sendPrompt("approval hold test");
  t.mock.timers.tick(40_000);
  await Promise.resolve();
  assert.equal(sessionsListCalls, 1);
  assert.deepEqual(useDesktopStore.getState().streamingSessionIds, ["s1"]);

  // 收到 agent_end 清理定时器并恢复状态
  useDesktopStore.getState().handleAgentEvent({ sessionId: "s1", type: "approval_resolved", id: "apr-hold", decision: "approve", outcome: "approved" });
  useDesktopStore.getState().handleAgentEvent({ sessionId: "s1", type: "status", isRunning: false });
  assert.deepEqual(useDesktopStore.getState().streamingSessionIds, []);
  t.mock.timers.reset();
});

test("M5 回归：AgentBridge 默认启用 ManagedPiRpcClient 透传 abort 失败，且 selectSession 不覆盖内存对话", async (t) => {
  // 1. AgentBridge 默认不传入上游 loadPiModule，走 ManagedPiRpcClient 从而真实捕获 abort success:false 报错
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-m5-reg-"));
  const workDir = path.join(tempDir, "repo");
  fs.mkdirSync(workDir, { recursive: true });
  const mockCliPath = path.join(tempDir, "mock-abort-fail-cli.mjs");
  fs.writeFileSync(
    mockCliPath,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
    return;
  }
  if (cmd.type === "abort") {
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "abort", success: false, error: "simulated abort failure" }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} }) + "\\n");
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
    cliPath: mockCliPath
  });

  t.after(async () => {
    await bridge.dispose();
    await nativeClient.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const created = await bridge.sessionsCreate({ cwd: workDir, permissionMode: "default" });
  const events = [];
  const off = bridge.onAgentEvent((ev) => events.push(ev));
  t.after(off);

  await bridge.agentSend({
    sessionId: created.session.id,
    cwd: workDir,
    sessionFile: created.session.path,
    message: "run abort-fail probe",
    permissionMode: "default"
  });
  await waitForCondition(() =>
    events.some((e) => e.sessionId === created.session.id && e.type === "status" && e.isRunning === true)
  );

  await assert.rejects(
    () => bridge.agentAbort({ sessionId: created.session.id }),
    /simulated abort failure/
  );

  // 2. selectSession 与 setSplitSessionId 收到空 detail.messages 或 streaming 更短消息时，保留内存已有对话
  const prevWindow = globalThis.window;
  let readPayloads = {
    sA: {
      session: {
        id: "sA",
        path: "D:\\proj\\sA.jsonl",
        cwd: "D:\\proj",
        name: "Session A",
        createdAt: "2026-12-05T00:00:00.000Z",
        updatedAt: "2026-12-05T00:00:00.000Z",
        messageCount: 0,
        firstMessage: "",
        isRunning: false,
        permissionMode: "default"
      },
      messages: [],
      model: null,
      thinkingLevel: "medium"
    }
  };

  globalThis.window = {
    equaxis: {
      isElectron: true,
      platform: "win32",
      getBootstrap: async () => ({
        defaultCwd: "D:\\proj",
        equaxisVersion: "1.0.0",
        piVersion: "1.3.0",
        sandboxed: false,
        engineHealth: { ok: true, engine: "rust" },
        recentWorkspaces: []
      }),
      onAgentEvent: () => () => {},
      onPreviewEvent: () => () => {},
      sessionsList: async () => [],
      sessionsRead: async ({ sessionPath }) => {
        if (sessionPath.includes("sA")) return readPayloads.sA;
        throw new Error(`unexpected path: ${sessionPath}`);
      },
      gitStatus: async () => ({ branch: "main", dirty: false, staged: [], modified: [], untracked: [] }),
      fsTree: async () => [],
      approvalsList: async () => [],
      sessionApprovalRulesList: async () => [],
      backgroundTasksSnapshot: async () => null
    }
  };
  t.after(() => {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  });

  const sessionA = {
    id: "sA",
    path: "D:\\proj\\sA.jsonl",
    cwd: "D:\\proj",
    name: "Session A",
    createdAt: "2026-12-05T00:00:00.000Z",
    updatedAt: "2026-12-05T00:00:00.000Z",
    messageCount: 2,
    firstMessage: "hi",
    isRunning: false,
    permissionMode: "default"
  };
  const sessionB = {
    ...sessionA,
    id: "sB",
    path: "D:\\proj\\sB.jsonl",
    name: "Session B"
  };
  const cachedA = [
    { id: "m-u1", role: "user", text: "ALPHA prompt", timestamp: "2026-12-05T00:00:01.000Z" },
    { id: "m-a1", role: "assistant", text: "ALPHA:完成", timestamp: "2026-12-05T00:00:02.000Z" }
  ];

  useDesktopStore.setState({
    cwd: "D:\\proj",
    activeSessionCwd: "D:\\proj",
    activeSessionId: "sB",
    activeSessionPath: sessionB.path,
    splitSessionId: null,
    sessions: [sessionA, sessionB],
    streamingSessionIds: [],
    messagesBySession: { sA: cachedA, sB: [] },
    sessionAccessOrder: ["sB", "sA"],
    activeModel: { provider: "openai", id: "gpt-4.1" },
    thinkingLevel: "medium"
  });

  await useDesktopStore.getState().selectSession(sessionA);
  assert.deepEqual(
    useDesktopStore.getState().messagesBySession.sA.map((m) => m.text),
    ["ALPHA prompt", "ALPHA:完成"]
  );

  // streaming 期间若磁盘读出仅 1 条（短于内存 2 条），同样不得覆写截断
  readPayloads.sA = {
    ...readPayloads.sA,
    messages: [{ id: "m-u1", role: "user", text: "ALPHA prompt", timestamp: "2026-12-05T00:00:01.000Z" }]
  };
  useDesktopStore.setState({ activeSessionId: "sB", streamingSessionIds: ["sA"] });
  await useDesktopStore.getState().selectSession(sessionA);
  assert.deepEqual(
    useDesktopStore.getState().messagesBySession.sA.map((m) => m.text),
    ["ALPHA prompt", "ALPHA:完成"]
  );
});
