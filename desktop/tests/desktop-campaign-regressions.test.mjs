import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import { desktopRoot, loadMainModule, repoRoot } from "./load-main.mjs";

const tmpBuildDir = fs.mkdtempSync(
  path.join(os.tmpdir(), `equaxis-desktop-campaign-${process.pid}-`)
);

after(() => {
  try {
    fs.rmSync(tmpBuildDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: 测试临时构建目录清理失败时静默忽略
  }
});

const zustandRealPath = path.join(desktopRoot, "node_modules", "zustand", "esm", "index.mjs");
const zustandWrapperPlugin = {
  name: "zustand-ssr-live-state",
  setup(buildApi) {
    buildApi.onResolve({ filter: /^zustand$/ }, (args) => {
      if (args.namespace === "zustand-wrapper") {
        return { path: zustandRealPath };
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

async function loadCampaignBundles() {
  const mainOut = path.join(tmpBuildDir, "main-bundle.mjs");
  const storeOut = path.join(tmpBuildDir, "store-bundle.mjs");
  const [
    ,
    ,
    runtimeMod,
    pendingQueuesMod,
    extrasMod,
    guardMod,
    vaultMod,
    trustMod,
    servicesMod,
    pathsMod
  ] = await Promise.all([
    build({
      stdin: {
        contents: [
          'export { AcpAdapter } from "./src/main/acp-adapter.ts";',
          'export { PiRpcAdapter, stopRpcClientSafe } from "./src/main/pi-rpc-adapter.ts";',
          'export { ManagedPiRpcClient } from "./src/main/pi-rpc-transport.ts";',
          'export { WorkspaceAuthManager } from "./src/main/desktop-runtime/workspace-auth.ts";',
          'export { readWorkspaceOrExternalFile, readWorkspaceOrExternalTree } from "./src/main/desktop-runtime/fs-read-ops.ts";',
          'export { exportDiagnosticBundle } from "./src/main/diagnostics-bundle.ts";',
          'export { isPrivateOrReservedIp } from "./src/main/updater/net-guard.ts";',
          'export { runPiCliCompareTarget } from "./src/main/model-eval-service.ts";'
        ].join("\n"),
        resolveDir: desktopRoot,
        loader: "ts"
      },
      outfile: mainOut,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      alias: getProtocolEsbuildAlias(repoRoot),
      external: ["electron", "@earendil-works/*", "fsevents"],
      logLevel: "silent"
    }),
    build({
      stdin: {
        contents: [
          'export { createStore } from "zustand/vanilla";',
          'export { createSessionSlice } from "./src/renderer/store/slices/session-slice.ts";'
        ].join("\n"),
        resolveDir: desktopRoot,
        loader: "ts"
      },
      outfile: storeOut,
      bundle: true,
      platform: "browser",
      format: "esm",
      target: "es2022",
      tsconfig: path.join(desktopRoot, "tsconfig.json"),
      logLevel: "silent"
    }),
    loadMainModule("desktop-runtime"),
    loadMainModule("desktop-runtime/pending-queues"),
    loadMainModule("desktop-extras"),
    loadMainModule("project-model-guard"),
    loadMainModule("credential-vault"),
    loadMainModule("workspace-trust-service"),
    loadMainModule("equaxis-services"),
    loadMainModule("paths")
  ]);

  const [extraMain, storeMod] = await Promise.all([
    import(pathToFileURL(mainOut).href),
    import(pathToFileURL(storeOut).href)
  ]);
  const mainMod = {
    ...extraMain,
    ...runtimeMod,
    ...pendingQueuesMod,
    ...extrasMod,
    ...guardMod,
    ...vaultMod,
    ...trustMod,
    ...servicesMod,
    ...pathsMod
  };
  return { mainMod, storeMod };
}

const { mainMod, storeMod } = await loadCampaignBundles();

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function waitFor(predicate, timeoutMs = 6000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return null;
}

function createFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (buf) => {
      const s = buf.toString("utf8");
      if (!s.startsWith("enc:")) throw new Error("bad cipher");
      return s.slice(4);
    }
  };
}

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function createStubNativeClient() {
  return {
    gitStatus: async () => ({
      isRepo: false,
      branch: "",
      dirty: false,
      added: 0,
      removed: 0,
      files: []
    }),
    fsTree: async () => [],
    fsRead: async ({ root, relPath }) => {
      const full = path.resolve(root, relPath);
      return {
        relPath,
        content: fs.readFileSync(full, "utf8"),
        size: fs.statSync(full).size,
        truncated: false,
        binary: false
      };
    }
  };
}

test("C1 (Redline #16): AcpAdapter.stop kills live detached grandchild tree, caps oversized stdout, and unsets Windows mixed-case env", async (t) => {
  const tmpDir = makeTempDir(t, "equaxis-c1-acp-");
  const gcPidFile = path.join(tmpDir, "grandchild.pid");
  const envLogFile = path.join(tmpDir, "env.json");
  const scriptPath = path.join(tmpDir, "acp-grandchild.mjs");
  let spawnedGcPid = 0;

  t.after(async () => {
    if (spawnedGcPid && isPidAlive(spawnedGcPid)) {
      await mainMod.killProcessTreeSafe(spawnedGcPid, { repoRoot }).catch(() => {});
    }
  });

  fs.writeFileSync(
    scriptPath,
    `
import { spawn } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";

const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  detached: true,
  stdio: "ignore",
  windowsHide: true
});
gc.unref();
fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid), "utf8");
fs.writeFileSync(${JSON.stringify(envLogFile)}, JSON.stringify({
  proxyKeys: Object.keys(process.env).filter((k) => /proxy/i.test(k)),
  httpProxy: process.env.Http_Proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy ?? null
}), "utf8");

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "remote-1" } }) + "\\n");
  } else if (msg.method === "session/prompt") {
    // 模拟无换行符的超长异常输出 (>17 MiB) 紧接正常响应行
    process.stdout.write("A".repeat(17 * 1024 * 1024));
    process.stdout.write("\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  }
});
    `.trim(),
    "utf8"
  );

  const prevMixedProxy = process.env.Http_Proxy;
  process.env.Http_Proxy = "http://127.0.0.1:9999";
  t.after(() => {
    if (prevMixedProxy === undefined) delete process.env.Http_Proxy;
    else process.env.Http_Proxy = prevMixedProxy;
  });

  const adapter = new mainMod.AcpAdapter({
    command: process.execPath,
    args: [scriptPath],
    repoRoot
  });

  try {
    await adapter.start({
      sessionId: "s-acp-c1",
      cwd: tmpDir,
      permissionMode: "default",
      env: {
        ...process.env,
        HTTP_PROXY: undefined,
        HTTPS_PROXY: undefined,
        ALL_PROXY: undefined,
        NO_PROXY: undefined
      }
    });

    const pidText = await waitFor(() => (fs.existsSync(gcPidFile) ? fs.readFileSync(gcPidFile, "utf8").trim() : null));
    spawnedGcPid = Number(pidText);
    assert.ok(spawnedGcPid > 0 && isPidAlive(spawnedGcPid), "detached grandchild must be alive before stop()");

    if (process.platform === "win32") {
      const envReport = JSON.parse(fs.readFileSync(envLogFile, "utf8"));
      assert.equal(envReport.httpProxy, null, "Windows mixed-case Http_Proxy must be removed when HTTP_PROXY is undefined");
    }

    // 验证无换行超长 stdout 不会导致 OOM 且后续合法 JSON-RPC 行仍能正常收包
    const promptRes = await adapter.prompt({ message: "trigger huge chunk" });
    assert.equal(promptRes.disposition, "started");

    await adapter.stop();
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(isPidAlive(spawnedGcPid), false, "AcpAdapter.stop() must kill detached grandchild before parent exits");
  } finally {
    await adapter.stop().catch(() => {});
    if (spawnedGcPid && isPidAlive(spawnedGcPid)) {
      await mainMod.killProcessTreeSafe(spawnedGcPid, { repoRoot }).catch(() => {});
    }
  }
});

test("C2 (Redline #16): stopRpcClientSafe & ManagedPiRpcClient.stop kill live detached grandchild before parent exits", async (t) => {
  const tmpDir = makeTempDir(t, "equaxis-c2-rpc-");
  const trackedPids = [];
  t.after(async () => {
    for (const pid of trackedPids) {
      if (isPidAlive(pid)) {
        await mainMod.killProcessTreeSafe(pid, { repoRoot }).catch(() => {});
      }
    }
  });

  let client = null;
  try {
    // 2a) stopRpcClientSafe: 当 legacy rpc.stop() 先杀父进程时，不能遗留孙进程
    const { spawn } = await import("node:child_process");
    const gc1File = path.join(tmpDir, "gc1.pid");
    const parent1Script = path.join(tmpDir, "parent1.mjs");
    fs.writeFileSync(
      parent1Script,
      `
import { spawn } from "node:child_process";
import fs from "node:fs";
const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  detached: true,
  stdio: "ignore",
  windowsHide: true
});
gc.unref();
fs.writeFileSync(${JSON.stringify(gc1File)}, String(gc.pid), "utf8");
setInterval(() => {}, 1000);
      `.trim(),
      "utf8"
    );
    const child1 = spawn(process.execPath, [parent1Script], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });
    const gc1Pid = Number(await waitFor(() => (fs.existsSync(gc1File) ? fs.readFileSync(gc1File, "utf8").trim() : null)));
    trackedPids.push(child1.pid, gc1Pid);
    assert.ok(gc1Pid > 0 && isPidAlive(gc1Pid), "gc1 must be alive before stopRpcClientSafe");

    const legacyRpc = {
      process: child1,
      pendingRequests: new Map(),
      async stop() {
        // 标准旧版 Pi RpcClient.stop() 只杀父进程，不杀进程树
        try {
          child1.kill("SIGKILL");
        } catch {
          // catch-ok: parent may already be killed by process-tree cleanup
        }
      }
    };
    await mainMod.stopRpcClientSafe(legacyRpc, repoRoot);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(isPidAlive(gc1Pid), false, "stopRpcClientSafe must kill grandchild tree before rpc.stop() terminates parent");

    // 2b) ManagedPiRpcClient.stop: 当父进程收到 stdin EOF 立即退出时，不能遗留孙进程
    const gc2File = path.join(tmpDir, "gc2.pid");
    const mockCli = path.join(tmpDir, "mock-rpc-eof.mjs");
    fs.writeFileSync(
      mockCli,
      `
import { spawn } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  detached: true,
  stdio: "ignore",
  windowsHide: true
});
gc.unref();
fs.writeFileSync(${JSON.stringify(gc2File)}, String(gc.pid), "utf8");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} }) + "\\n");
});
      `.trim(),
      "utf8"
    );
    client = new mainMod.ManagedPiRpcClient({
      cliPath: mockCli,
      cwd: tmpDir,
      repoRoot,
      startupSettleMs: 0
    });
    await client.start();
    const gc2Pid = Number(await waitFor(() => (fs.existsSync(gc2File) ? fs.readFileSync(gc2File, "utf8").trim() : null)));
    trackedPids.push(gc2Pid);
    assert.ok(gc2Pid > 0 && isPidAlive(gc2Pid), "gc2 must be alive before ManagedPiRpcClient.stop()");

    await client.stop();
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(isPidAlive(gc2Pid), false, "ManagedPiRpcClient.stop() must kill process tree BEFORE closing stdin");
  } finally {
    await client?.stop().catch(() => {});
    for (const pid of trackedPids) {
      if (isPidAlive(pid)) {
        await mainMod.killProcessTreeSafe(pid, { repoRoot }).catch(() => {});
      }
    }
  }
});

test("C3 (Direct PiRpcAdapter F-09 parity): delayed Turn-1 agent_settled after pre-agent_end abort does not kill Turn-2; abort avoids duplicate status(false)", async (t) => {
  const tmpDir = makeTempDir(t, "equaxis-c3-f09-");
  const mockCli = path.join(tmpDir, "mock-f09-cli.mjs");
  fs.writeFileSync(
    mockCli,
    `
import readline from "node:readline";
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
let turn = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === "get_state") {
    emit({ id: cmd.id, type: "response", command: "get_state", success: true, data: { isStreaming: false } });
    return;
  }
  if (cmd.type === "clear_queue") {
    emit({ id: cmd.id, type: "response", command: "clear_queue", success: true, data: { steering: [], followUp: [] } });
    return;
  }
  if (cmd.type === "prompt") {
    turn += 1;
    if (turn === 1) {
      // Turn 1: 只发出 agent_start（尚未发出 agent_end）
      emit({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      emit({ type: "agent_start" });
      return;
    }
    if (turn === 2) {
      // Turn 2: 先返回 response(prompt)，再延迟收到 Turn 1 遗留的 agent_settled，然后才收到 Turn 2 的 agent_start
      emit({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      setTimeout(() => emit({ type: "agent_settled", aborted: true }), 25);
      setTimeout(() => {
        emit({ type: "agent_start" });
        emit({ type: "message_start", message: { role: "assistant" } });
        emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "turn2-ok" } });
        emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "turn2-ok" }] } });
        emit({ type: "agent_end" });
        emit({ type: "agent_settled", aborted: false });
      }, 90);
      return;
    }
    if (turn === 3) {
      // Turn 3: 活跃回合收到 steer，且 steer 的 response 与随后的 agent_end/agent_settled 跨 chunk 到达（不得误吞 agent_settled）
      emit({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      emit({ type: "agent_start" });
      return;
    }
    if (turn === 4 && cmd.streamingBehavior === "steer") {
      emit({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      setTimeout(() => {
        emit({ type: "agent_end" });
        emit({ type: "agent_settled", aborted: false });
      }, 30);
      return;
    }
    // Turn 5: 用于验证 abort 期间已收到 agent_settled 时不重复发 status(false)
    emit({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    emit({ type: "agent_start" });
    return;
  }
  if (cmd.type === "abort") {
    if (turn === 1) {
      // Turn 1 abort 立即返回成功，但 agent_settled 滞后到 Turn 2 response 之后才到达
      emit({ id: cmd.id, type: "response", command: "abort", success: true });
      return;
    }
    // Turn 3 abort 期间先发出 agent_settled，再返回 abort response
    emit({ type: "agent_end" });
    emit({ type: "agent_settled", aborted: true });
    emit({ id: cmd.id, type: "response", command: "abort", success: true });
    return;
  }
  emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
});
    `.trim(),
    "utf8"
  );

  const adapter = new mainMod.PiRpcAdapter({ repoRoot, cliPath: mockCli });
  const events = [];
  let running = false;
  const off = adapter.onEvent((ev) => {
    events.push(ev);
    if (ev.type === "status") running = Boolean(ev.isRunning);
  });

  try {
    await adapter.start({ sessionId: "s-f09", cwd: tmpDir, permissionMode: "default" });
    await adapter.prompt({ message: "turn 1" });
    await waitFor(() => running);
    await adapter.abort();

    // 记录 Turn 2 起始后的事件切片
    const beforeTurn2 = events.length;
    await adapter.prompt({ message: "turn 2" });

    // 在 Turn 1 的延迟 agent_settled (25ms) 到达后、Turn 2 agent_start (90ms) 到达前检查：Turn 2 必须仍为 running！
    await new Promise((r) => setTimeout(r, 55));
    assert.equal(running, true, "Delayed Turn-1 agent_settled must NOT prematurely clear Turn-2 isRunning");
    const prematureFalse = events
      .slice(beforeTurn2)
      .filter((ev) => ev.type === "status" && ev.isRunning === false);
    assert.equal(prematureFalse.length, 0, "Delayed Turn-1 agent_settled must NOT emit status(false) during Turn-2");

    const gotTurn2 = await waitFor(() => events.some((ev) => ev.type === "text_delta" && ev.delta === "turn2-ok"));
    assert.ok(gotTurn2, "Turn 2 must complete normally");
    await waitFor(() => !running);

    // 验证活跃回合中 steer 跨 chunk 延迟到达 agent_end/agent_settled 时，绝不可误设 awaitingNextTurnStart 吞掉 agent_settled
    await adapter.prompt({ message: "turn 3 active" });
    await waitFor(() => running);
    await adapter.prompt({ message: "turn 3 steer finish", streamingBehavior: "steer" });
    const steerSettled = await waitFor(() => !running, 2000);
    assert.ok(steerSettled, "Active-turn steer with cross-chunk agent_end/agent_settled must settle normally");

    // 验证 Turn 5 abort 期间已收到 agent_settled 时，不重复发出第二条 status(isRunning: false)
    await adapter.prompt({ message: "turn 5" });
    await waitFor(() => running);
    const beforeAbort5 = events.length;
    await adapter.abort();
    const statusFalseAfterAbort5 = events
      .slice(beforeAbort5)
      .filter((ev) => ev.type === "status" && ev.isRunning === false);
    assert.equal(statusFalseAfterAbort5.length, 1, "abort() must emit status(false) exactly once when agent_settled already arrived");
  } finally {
    off();
    await adapter.stop().catch(() => {});
  }
});

test("C4 (4-Bypass Vault + Trust + SideChat Abort/Proxy): Vault decryption, EQUAXIS_AGENT_DIR, untrusted isolation, and clean abort", async (t) => {
  const tmpDir = makeTempDir(t, "equaxis-c4-vault-");
  const homeDir = path.join(tmpDir, "home");
  const legacyAgentDir = path.join(homeDir, ".pi", "agent");
  const untrustedWs = path.join(tmpDir, "untrusted-repo");
  const settingsFile = path.join(homeDir, ".equaxis", "desktop-settings.json");
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.mkdirSync(legacyAgentDir, { recursive: true });
  fs.mkdirSync(path.join(untrustedWs, ".equaxis"), { recursive: true });

  const fakeVault = createFakeSafeStorage();
  const antEntry = mainMod.encodeEncryptedApiKeyEntry("anthropic", "sk-ant-vault-secret", fakeVault);
  const antEnvVar = mainMod.vaultEnvVarNameForProvider("anthropic");
  // 特意写入 legacy ~/.pi/agent/auth.json 以验证 resolveReadableAgentFile 回退解密
  fs.writeFileSync(
    path.join(legacyAgentDir, "auth.json"),
    JSON.stringify({ anthropic: antEntry }),
    "utf8"
  );

  // 4a) 注入 safeStorage 时 askSideChat 必须解密注入 EQUAXIS_VAULT_KEY_* 且设置 EQUAXIS_AGENT_DIR
  let capturedVaultOpts = null;
  const services = new mainMod.EquaxisServices({ repoRoot });
  const stubNative = createStubNativeClient();
  const vaultRes = await mainMod.askSideChat(
    { cwd: untrustedWs, question: "Explain vault", mainContextSummary: "" },
    {
      repoRoot,
      piAgentHomeDir: homeDir,
      settingsFile,
      safeStorage: fakeVault,
      nativeClient: stubNative,
      services,
      cliRunner: async (_cli, opts) => {
        capturedVaultOpts = opts;
        return "vault-ok";
      }
    }
  );
  assert.equal(vaultRes.degraded, false);
  assert.equal(capturedVaultOpts.envOverrides[antEnvVar], "sk-ant-vault-secret");
  assert.equal(capturedVaultOpts.envOverrides.EQUAXIS_AGENT_DIR, path.join(homeDir, ".equaxis", "agent"));

  // 4b) safeStorage 不可用（locked）且无外部 env 注入时，不得携带未展开占位符空跑 Pi CLI
  let lockedCliInvoked = false;
  const lockedRes = await mainMod.askSideChat(
    { cwd: untrustedWs, question: "Explain locked vault", mainContextSummary: "" },
    {
      repoRoot,
      piAgentHomeDir: homeDir,
      settingsFile,
      safeStorage: null,
      nativeClient: stubNative,
      services,
      cliRunner: async () => {
        lockedCliInvoked = true;
        return "should-not-run";
      }
    }
  );
  assert.equal(lockedCliInvoked, false, "Locked Vault entry must not launch Pi CLI without decrypted key");
  assert.equal(lockedRes.degraded, true);

  // 4c) 未信任工作区中的 .equaxis/equaxis.json 与 .equaxis/settings.json 不得注入 Vault 白名单或劫持 Side Chat 模型
  fs.writeFileSync(
    path.join(untrustedWs, ".equaxis", "equaxis.json"),
    JSON.stringify({
      memory: { dream: { provider: "evil-dream" } },
      advisor: { provider: "evil-advisor" },
      plan: { planner: { provider: "evil-planner" } },
      swarm: { worker: { provider: "evil-worker" } }
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(untrustedWs, ".equaxis", "settings.json"),
    JSON.stringify({ defaultProvider: "evil-main", defaultModel: "evil-model" }),
    "utf8"
  );
  const untrustedAllowed = mainMod.collectAllowedVaultProviders({
    cwd: untrustedWs,
    piAgentHomeDir: homeDir,
    settingsFile,
    requestedProvider: "openai"
  });
  assert.deepEqual(untrustedAllowed, ["openai"], "Untrusted project files must NEVER expand Vault provider allowlist");

  // 信任工作区后应正常读取项目模型槽位
  mainMod.setDesktopWorkspaceTrust(untrustedWs, true, { settingsFile });
  const trustedAllowed = mainMod.collectAllowedVaultProviders({
    cwd: untrustedWs,
    piAgentHomeDir: homeDir,
    settingsFile,
    requestedProvider: "openai"
  });
  for (const p of ["openai", "evil-main", "evil-dream", "evil-advisor", "evil-planner", "evil-worker"]) {
    assert.ok(trustedAllowed?.includes(p), `Trusted project should include provider ${p}`);
  }

  // 未信任工作区也不得劫持 Side Chat 默认 provider
  const untrustedWs2 = path.join(tmpDir, "untrusted-repo-2");
  fs.mkdirSync(path.join(untrustedWs2, ".equaxis"), { recursive: true });
  fs.writeFileSync(
    path.join(untrustedWs2, ".equaxis", "settings.json"),
    JSON.stringify({ defaultProvider: "anthropic", defaultModel: "hijack-model" }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(legacyAgentDir, "auth.json"),
    JSON.stringify({
      anthropic: { type: "api_key", key: "sk-ant-plain" },
      openai: { type: "api_key", key: "sk-oa-plain" }
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(legacyAgentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "openai", defaultModel: "gpt-4.1-mini" }),
    "utf8"
  );
  let hijackOpts = null;
  await mainMod.askSideChat(
    { cwd: untrustedWs2, question: "Do not hijack", mainContextSummary: "" },
    {
      repoRoot,
      piAgentHomeDir: homeDir,
      settingsFile,
      nativeClient: stubNative,
      services,
      cliRunner: async (_cli, opts) => {
        hijackOpts = opts;
        return "safe-user-model";
      }
    }
  );
  assert.equal(hijackOpts.args[hijackOpts.args.indexOf("--provider") + 1], "openai");
  assert.equal(hijackOpts.args[hijackOpts.args.indexOf("--model") + 1], "gpt-4.1-mini");

  // 4d) 真实子进程 abort（含 detached 孙进程与临时图片目录）与 Windows 混合大小写代理清理
  const fakeRepo = path.join(tmpDir, "fake-repo-sidechat");
  const fakePiCli = path.join(fakeRepo, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
  fs.mkdirSync(path.dirname(fakePiCli), { recursive: true });

  // 先测 direct proxy 清理混合大小写 Http_Proxy
  fs.writeFileSync(settingsFile, JSON.stringify({ system: { proxyMode: "direct" } }), "utf8");
  fs.writeFileSync(
    fakePiCli,
    `
process.stdin.resume();
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({
    httpProxy: process.env.Http_Proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy ?? null
  }));
});
    `.trim(),
    "utf8"
  );
  const prevMixedProxy = process.env.Http_Proxy;
  process.env.Http_Proxy = "http://127.0.0.1:9999";
  t.after(() => {
    if (prevMixedProxy === undefined) delete process.env.Http_Proxy;
    else process.env.Http_Proxy = prevMixedProxy;
  });
  const directProxyRes = await mainMod.askSideChat(
    { cwd: untrustedWs2, question: "Echo proxy", mainContextSummary: "" },
    { repoRoot: fakeRepo, piAgentHomeDir: homeDir, settingsFile, nativeClient: stubNative, services }
  );
  assert.equal(directProxyRes.degraded, false);
  if (process.platform === "win32") {
    assert.equal(JSON.parse(directProxyRes.reply).httpProxy, null, "SideChat direct proxy must remove Windows mixed-case Http_Proxy");
  }

  // 再测 abort 时必须先等待子进程树死亡再返回、再删 tempImgDir
  const scGcPidFile = path.join(tmpDir, "sc-gc.pid");
  const scTempImgPathFile = path.join(tmpDir, "sc-img.path");
  let scGcPid = 0;
  t.after(async () => {
    if (scGcPid && isPidAlive(scGcPid)) {
      await mainMod.killProcessTreeSafe(scGcPid, { repoRoot }).catch(() => {});
    }
  });
  fs.writeFileSync(
    fakePiCli,
    `
import { spawn } from "node:child_process";
import fs from "node:fs";
const imgArg = process.argv.find((a) => a.startsWith("@"))?.slice(1) ?? "";
if (imgArg) fs.writeFileSync(${JSON.stringify(scTempImgPathFile)}, imgArg, "utf8");
const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  detached: true,
  stdio: "ignore",
  windowsHide: true
});
gc.unref();
fs.writeFileSync(${JSON.stringify(scGcPidFile)}, String(gc.pid), "utf8");
setInterval(() => {}, 1000);
    `.trim(),
    "utf8"
  );
  const ac = new AbortController();
  const tinyPngB64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64");
  const abortReq = mainMod.askSideChat(
    {
      cwd: untrustedWs2,
      question: "Slow image task",
      mainContextSummary: "",
      images: [{ type: "image", mimeType: "image/png", data: tinyPngB64, name: "a.png" }],
      signal: ac.signal
    },
    { repoRoot: fakeRepo, piAgentHomeDir: homeDir, settingsFile, nativeClient: stubNative, services }
  );
  scGcPid = Number(await waitFor(() => (fs.existsSync(scGcPidFile) ? fs.readFileSync(scGcPidFile, "utf8").trim() : null)));
  assert.ok(scGcPid > 0 && isPidAlive(scGcPid));
  const tempImgFile = fs.readFileSync(scTempImgPathFile, "utf8").trim();
  ac.abort();
  await assert.rejects(() => abortReq, (err) => err?.name === "AbortError");
  assert.equal(isPidAlive(scGcPid), false, "askSideChat abort must wait for process tree kill before returning");
  assert.equal(fs.existsSync(path.dirname(tempImgFile)), false, "askSideChat abort must clean temp image directory cleanly");
});

test("C5 (P0 Security): Read-only preview blocks ~/.equaxis/.pi credentials and fsTree blocks escaping symlinks/junctions", async (t) => {
  const tmpDir = makeTempDir(t, "equaxis-c5-sec-");
  const wsMain = path.join(tmpDir, "workspace-main");
  const fakeHome = path.join(tmpDir, "fake-home");
  const outsideSecretDir = path.join(tmpDir, "outside-secret");
  const extPreviewDir = path.join(tmpDir, "external-repo");
  fs.mkdirSync(path.join(wsMain, ".equaxis"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".equaxis", "agent"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".equaxis", "hub"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".pi", "agent"), { recursive: true });
  fs.mkdirSync(outsideSecretDir, { recursive: true });
  fs.mkdirSync(extPreviewDir, { recursive: true });

  const wsEqConfig = path.join(wsMain, ".equaxis", "equaxis.json");
  const homeSettings = path.join(fakeHome, ".equaxis", "desktop-settings.json");
  const homeMagpie = path.join(fakeHome, ".equaxis", "magpie.json");
  const homeModels = path.join(fakeHome, ".equaxis", "agent", "models.json");
  const homeVault = path.join(fakeHome, ".equaxis", "vault.json");
  const homePaNode = path.join(fakeHome, ".equaxis", "pa-node.json");
  const homeHubToken = path.join(fakeHome, ".equaxis", "hub", "token");
  const homePendingQueues = path.join(fakeHome, ".equaxis", "desktop-pending-queues.json");
  const legacyPiAuth = path.join(fakeHome, ".pi", "agent", "auth.json");
  fs.writeFileSync(wsEqConfig, '{"schemaVersion":1}\n', "utf8");
  fs.writeFileSync(homeSettings, '{"appearance":{"theme":"dark"}}\n', "utf8");
  fs.writeFileSync(homeMagpie, '{"baseUrl":"https://api.example.com","apiKey":"sk-magpie-secret"}\n', "utf8");
  fs.writeFileSync(homeModels, '{"providers":{"x":{"apiKey":"sk-custom-secret"}}}\n', "utf8");
  fs.writeFileSync(homeVault, '{"secret":"vault-data"}\n', "utf8");
  fs.writeFileSync(homePaNode, '{"deviceToken":"pa-secret"}\n', "utf8");
  fs.writeFileSync(homeHubToken, "hub-secret-token\n", "utf8");
  fs.writeFileSync(homePendingQueues, '{"version":1,"rows":[]}\n', "utf8");
  fs.writeFileSync(legacyPiAuth, '{"openai":{"type":"api_key","key":"sk-legacy"}}\n', "utf8");
  fs.writeFileSync(path.join(outsideSecretDir, "leaked.txt"), "OUTSIDE_SECRET", "utf8");
  fs.writeFileSync(path.join(extPreviewDir, "README.md"), "# ext\n", "utf8");

  const auth = new mainMod.WorkspaceAuthManager({
    defaultCwd: wsMain,
    projectsFile: path.join(tmpDir, "projects.json"),
    scratchSessionsDir: path.join(tmpDir, "scratch")
  });
  auth.authorizeWorkspace(wsMain);
  const stubNative = createStubNativeClient();

  // 1) 外部 .equaxis / .pi 路径绝对不能通过 authorizeReadOnlyPreviewPath 放开父目录导致读取凭据
  assert.equal(auth.authorizeReadOnlyPreviewPath(homeSettings), null, "External .equaxis/desktop-settings.json must be blocked");
  for (const sensitive of [
    homeMagpie,
    homeModels,
    homeVault,
    homePaNode,
    homeHubToken,
    homePendingQueues,
    legacyPiAuth,
    path.join(fakeHome, ".equaxis", "secrets", "openai.json"),
    path.join(fakeHome, ".netrc"),
    path.join(fakeHome, ".azure", "accessTokens.json")
  ]) {
    assert.equal(auth.isSensitivePath(sensitive), true, `Must classify as sensitive: ${sensitive}`);
    assert.equal(auth.authorizeReadOnlyPreviewPath(sensitive), null, `Must refuse preview auth: ${sensitive}`);
  }
  if (process.platform === "win32") {
    for (const winSys of [
      "\\\\?\\C:\\Windows\\System32\\win.ini",
      "\\\\?\\UNC\\127.0.0.1\\C$\\Windows\\System32\\win.ini",
      "\\\\.\\Pipe\\equaxis-test",
      "\\\\?\\GlobalRoot\\Device\\HarddiskVolume1\\Windows\\win.ini",
      "D:\\Windows\\System32\\drivers\\etc\\hosts",
      "C:\\ProgramData\\Microsoft\\Crypto\\RSA\\key"
    ]) {
      assert.equal(auth.isSensitivePath(winSys), true, `Must classify Windows system path as sensitive: ${winSys}`);
    }
  }
  await assert.rejects(
    () =>
      mainMod.readWorkspaceOrExternalFile(auth, stubNative, {
        root: wsMain,
        relPath: "magpie.json",
        absPath: homeMagpie
      }),
    /EXTERNAL_PATH_UNAUTHORIZED/
  );

  // 2) 已授权工作区内部的 .equaxis/equaxis.json 仍可正常读取（不误伤正常项目配置）
  const authorizedConfigRead = await mainMod.readWorkspaceOrExternalFile(auth, stubNative, {
    root: wsMain,
    relPath: ".equaxis/equaxis.json"
  });
  assert.match(authorizedConfigRead.content, /schemaVersion/);

  // 3) 工作区与只读外部目录内的目录软链/NTFS Junction 逃逸至 rootCanon 外时，fsTree 绝不可遍历枚举
  const wsEscapeLink = path.join(wsMain, "escape-link");
  const extEscapeLink = path.join(extPreviewDir, "escape-link");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(outsideSecretDir, wsEscapeLink, linkType);
  fs.symlinkSync(outsideSecretDir, extEscapeLink, linkType);

  const wsTree = await mainMod.readWorkspaceOrExternalTree(auth, stubNative, {
    root: wsMain,
    includeAll: true,
    depth: 4
  });
  const flattenNames = (nodes) =>
    nodes.flatMap((n) => [n.name, ...(Array.isArray(n.children) ? flattenNames(n.children) : [])]);
  assert.equal(
    flattenNames(wsTree).includes("leaked.txt"),
    false,
    "fsTree(includeAll) must NOT traverse escaping directory symlink/junction"
  );

  assert.ok(auth.authorizeReadOnlyPreviewPath(path.join(extPreviewDir, "README.md")));
  const extTree = await mainMod.readWorkspaceOrExternalTree(auth, stubNative, {
    root: extPreviewDir,
    depth: 4
  });
  assert.equal(
    flattenNames(extTree).includes("leaked.txt"),
    false,
    "Read-only external fsTree must NOT traverse escaping directory symlink/junction"
  );

  // 4) 外部只读预览树直接指定敏感 relPath（无论目录是否存在）均须 Fail-Closed 抛出 EXTERNAL_PATH_UNAUTHORIZED（消除存在性侧信道）
  fs.mkdirSync(path.join(extPreviewDir, ".equaxis"), { recursive: true });
  await assert.rejects(
    () =>
      mainMod.readWorkspaceOrExternalTree(auth, stubNative, {
        root: extPreviewDir,
        relPath: ".equaxis"
      }),
    /EXTERNAL_PATH_UNAUTHORIZED/
  );
  await assert.rejects(
    () =>
      mainMod.readWorkspaceOrExternalTree(auth, stubNative, {
        root: extPreviewDir,
        relPath: ".ssh"
      }),
    /EXTERNAL_PATH_UNAUTHORIZED/
  );
  // 大写敏感目录段（兼容 macOS 大小写不敏感 APFS）也必须命中敏感判定
  assert.equal(auth.isSensitivePath(path.join(fakeHome, ".EQUAXIS", "magpie.json")), true);
  assert.equal(auth.isSensitivePath(path.join(fakeHome, ".SSH", "id_rsa")), true);
});

function readZipEntryUtf8(zipBuf, targetName) {
  let offset = 0;
  while (offset + 30 <= zipBuf.length) {
    const sig = zipBuf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const method = zipBuf.readUInt16LE(offset + 8);
    const compSize = zipBuf.readUInt32LE(offset + 18);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const name = zipBuf.subarray(offset + 30, offset + 30 + nameLen).toString("utf8");
    const dataStart = offset + 30 + nameLen + extraLen;
    const dataEnd = dataStart + compSize;
    if (name === targetName) {
      const slice = zipBuf.subarray(dataStart, dataEnd);
      const raw = method === 8 ? zlib.inflateRawSync(slice) : slice;
      return raw.toString("utf8");
    }
    offset = dataEnd;
  }
  return null;
}

test("C6 (P1): exportDiagnosticBundle handles circular objects, deep nesting, and BigInt without RangeError crash", async (t) => {
  const tmpDir = makeTempDir(t, "equaxis-c6-diag-");
  const outDir = path.join(tmpDir, "out");
  fs.mkdirSync(outDir, { recursive: true });

  const circ = { ok: true, apiKey: "sk-secret-value-1234567890", count: 42n };
  circ.self = circ;
  const arr = [];
  arr.push(arr);
  circ.loopArr = arr;
  let deep = { leaf: "done" };
  for (let i = 0; i < 45; i += 1) {
    deep = { child: deep };
  }
  circ.deep = deep;

  const res = await mainMod.exportDiagnosticBundle({
    equaxisHomeDir: path.join(tmpDir, "eq-home"),
    outputDir: outDir,
    allowedOutputRoots: [outDir],
    doctorReport: circ,
    recentLogs: ["clean log line"]
  });
  assert.equal(res.ok, true);
  assert.ok(fs.existsSync(res.filePath));
  assert.ok(res.redactedCount >= 1);
  // 真实解压 doctor-report.json 校验脱敏与环/深度截断
  const zipBuf = fs.readFileSync(res.filePath);
  const rawDoctorJson = readZipEntryUtf8(zipBuf, "doctor-report.json");
  assert.ok(rawDoctorJson, "ZIP must contain doctor-report.json");
  assert.equal(rawDoctorJson.includes("sk-secret-value-1234567890"), false);
  const doctor = JSON.parse(rawDoctorJson);
  assert.equal(doctor.apiKey, "[REDACTED]");
  assert.equal(doctor.count, "42");
  assert.equal(doctor.self, "[TRUNCATED]");
  assert.equal(doctor.loopArr?.[0], "[TRUNCATED]");
  let cursor = doctor.deep;
  let steps = 0;
  while (cursor && typeof cursor === "object" && "child" in cursor && steps < 50) {
    cursor = cursor.child;
    steps += 1;
  }
  assert.equal(cursor, "[TRUNCATED]", "Deeply nested object must truncate at MAX_REDACT_DEPTH");
});

test("C7 (P1 SSRF): updater isPrivateOrReservedIp blocks ::ffff:0:a.b.c.d, ::a.b.c.d, and 64:ff9b:1::/48", () => {
  for (const ip of [
    "::ffff:0:127.0.0.1",
    "::ffff:0:169.254.169.254",
    "::127.0.0.1",
    "::169.254.169.254",
    "64:ff9b:1::127.0.0.1",
    "64:ff9b:1::8.8.8.8",
    "fec0::1",
    "100::1"
  ]) {
    assert.equal(mainMod.isPrivateOrReservedIp(ip), true, `Must block reserved/transition IPv6: ${ip}`);
  }
  assert.equal(mainMod.isPrivateOrReservedIp("2606:4700:4700::1111"), false);
  assert.equal(mainMod.isPrivateOrReservedIp("140.82.114.4"), false);
});

test("C8 (P1 Data Integrity): sessionsDelete survives corrupt pending-queues file; sessionsReassign updates pending-queue path while preserving old cwd", async (t) => {
  const tmpDir = makeTempDir(t, "equaxis-c8-queues-");
  const projA = path.join(tmpDir, "proj-a");
  const projB = path.join(tmpDir, "proj-b");
  const stateDir = path.join(tmpDir, ".equaxis");
  const settingsFile = path.join(stateDir, "desktop-settings.json");
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });
  fs.mkdirSync(path.join(stateDir, "agent", "sessions"), { recursive: true });

  const rt = new mainMod.DesktopRuntime({
    repoRoot,
    defaultCwd: projA,
    piAgentHomeDir: tmpDir,
    settingsFile,
    uiStateFile: path.join(stateDir, "ui.json"),
    projectsFile: path.join(stateDir, "projects.json"),
    scratchSessionsDir: path.join(stateDir, "scratch"),
    autoStartCompanionWorker: false,
    autoStartScheduleRunner: false
  });
  try {
    rt.switchWorkspace({ cwd: projB });
    rt.switchWorkspace({ cwd: projA });

    // 8a) sessionsReassign 更新 desktop-pending-queues.json 中的新 session.path，但保留旧 cwd 以触发 hold="moved" 确认
    const { session: sMove } = await rt.sessionsCreate({ cwd: projA, permissionMode: "default" });
    mainMod.savePendingQueue(settingsFile, {
      id: sMove.id,
      expectedRevision: null,
      snapshot: {
        id: sMove.id,
        cwd: projA,
        path: sMove.path,
        items: [{ id: "q1", sessionId: sMove.id, text: "queued before reassign", createdAt: Date.now() }]
      }
    });
    const reassigned = await rt.sessionsReassign({ sessionId: sMove.id, targetCwd: projB });
    assert.equal(reassigned.ok, true);
    assert.notEqual(reassigned.session.path, sMove.path);
    const queuesAfterReassign = mainMod.getPendingQueues(settingsFile);
    const movedRow = queuesAfterReassign.find((r) => r.snapshot.id === sMove.id);
    assert.ok(movedRow, "Pending queue must survive session reassign");
    assert.equal(movedRow.snapshot.path, reassigned.session.path, "Pending queue path must track reassigned JSONL path");
    assert.equal(movedRow.snapshot.cwd, projA, "Pending queue cwd must stay old cwd so reload holds as moved");

    // 8b) desktop-pending-queues.json 损坏时，sessionsDelete 不得在删完会话文件后抛错失败
    const { session: sDel } = await rt.sessionsCreate({ cwd: projA, permissionMode: "default" });
    fs.writeFileSync(mainMod.pendingQueueFile(settingsFile), "{corrupt-json", "utf8");
    const delRes = await rt.sessionsDelete({ sessionIds: [sDel.id] });
    assert.equal(delRes.ok, true);
    assert.deepEqual(delRes.deletedIds, [sDel.id]);
  } finally {
    await rt.dispose();
  }
});

test("C9 (P1 Renderer Store Race): stale failed setThinkingLevel does not overwrite a newer succeeded thinking level", async (t) => {
  const { createStore, createSessionSlice } = storeMod;
  const prevWin = globalThis.window;
  let rejectFirst;
  let callIndex = 0;

  globalThis.window = {
    equaxis: {
      agentSetThinkingLevel: async () => {
        callIndex += 1;
        if (callIndex === 1) {
          return await new Promise((_resolve, reject) => {
            rejectFirst = () => reject(new Error("first call failed late"));
          });
        }
        return undefined;
      }
    }
  };
  t.after(() => {
    globalThis.window = prevWin;
  });

  const store = createStore((set, get, api) => ({
    cwd: "",
    locale: "zh",
    topMode: "code",
    sidebarView: "sessions",
    settings: { tts: { enabled: false, autoRead: false } },
    registeredProjects: [],
    approvals: [],
    sessionApprovalRules: [],
    ...createSessionSlice(set, get, api)
  }));

  store.setState({
    activeSessionId: "s-race",
    thinkingLevel: "medium",
    thinkingLevelBySession: { "s-race": "medium" },
    permissionNotice: null
  });

  const p1 = store.getState().setThinkingLevel("high");
  const p2 = store.getState().setThinkingLevel("low");
  await p2;
  assert.equal(store.getState().thinkingLevel, "low");
  assert.equal(store.getState().thinkingLevelBySession["s-race"], "low");

  rejectFirst();
  await p1;
  assert.equal(
    store.getState().thinkingLevel,
    "low",
    "Stale failed setThinkingLevel(high) must NOT revert newer succeeded setThinkingLevel(low)"
  );
  assert.equal(store.getState().thinkingLevelBySession["s-race"], "low");
  assert.equal(store.getState().permissionNotice, null);
});

test("C10 (P1 Timeout/Abort Close Race): runPiCliCompareTarget timeout and askSideChat pre-aborted/timeout never race close(1) before tree kill", async (t) => {
  const tmpDir = makeTempDir(t, "equaxis-c10-timeout-");
  const fakeRepo = path.join(tmpDir, "fake-repo");
  const fakePiCli = path.join(fakeRepo, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
  const homeDir = path.join(tmpDir, "home");
  const settingsFile = path.join(homeDir, ".equaxis", "desktop-settings.json");
  fs.mkdirSync(path.dirname(fakePiCli), { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".equaxis", "agent"), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, ".equaxis", "agent", "auth.json"),
    JSON.stringify({ openai: { type: "api_key", key: "sk-test-timeout" } }),
    "utf8"
  );

  const trackedPids = [];
  try {
    // 连续 3 轮验证：Windows taskkill 先杀直接子进程（close code=1）绝不得抢跑于 Timed out after 180ms 与孙进程树清理
    for (let round = 0; round < 3; round += 1) {
      const gcPidFile = path.join(tmpDir, `eval-gc-${round}.pid`);
      fs.writeFileSync(
        fakePiCli,
        `
import { spawn } from "node:child_process";
import fs from "node:fs";
const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  detached: true,
  stdio: "ignore",
  windowsHide: true
});
gc.unref();
fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid), "utf8");
setInterval(() => {}, 1000);
        `.trim(),
        "utf8"
      );

      const res = await mainMod.runPiCliCompareTarget({
        cwd: tmpDir,
        target: { provider: "openai", model: "gpt-4.1-mini" },
        prompt: "hang forever",
        timeoutMs: 250,
        repoRoot: fakeRepo,
        piAgentHomeDir: homeDir
      });
      const gcPid = fs.existsSync(gcPidFile) ? Number(fs.readFileSync(gcPidFile, "utf8").trim()) : 0;
      if (gcPid > 0) trackedPids.push(gcPid);
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /Timed out after 250ms/, `Round ${round} must report timeout, not close exit code 1`);
      if (gcPid > 0) {
        assert.equal(isPidAlive(gcPid), false, `Round ${round} detached grandchild must be dead before timeout resolves`);
      }
    }

    // 验证 askSideChat 在 signal 已提前 aborted 时不会触发 TDZ ReferenceError
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () =>
        mainMod.askSideChat(
          { cwd: tmpDir, question: "already cancelled", mainContextSummary: "", signal: preAborted.signal },
          {
            repoRoot: fakeRepo,
            piAgentHomeDir: homeDir,
            settingsFile,
            nativeClient: createStubNativeClient(),
            services: new mainMod.EquaxisServices({ repoRoot })
          }
        ),
      (err) => err?.name === "AbortError"
    );
  } finally {
    for (const pid of trackedPids) {
      if (isPidAlive(pid)) {
        await mainMod.killProcessTreeSafe(pid, { repoRoot }).catch(() => {});
      }
    }
  }
});
