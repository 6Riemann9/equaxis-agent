import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import {
  EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
  parseStructuredApprovalStatus
} from "#protocol/approval-events";
import { createSandboxSpec } from "#protocol/sandbox-spec";
import {
  buildContainerInvocation,
  createContainerPathMapper,
  createContainerSession,
  createSandboxSession,
  resolveDefaultBashShell
} from "#sandbox";
import { resetTelemetryHubs } from "../src/extension-runtime-services.mjs";
import { trustWorkspace } from "../src/workspace-trust.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function makeTempDir(t, prefix, { autoCleanup = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (autoCleanup) {
    t.after(() => {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {
        // best-effort temp cleanup on Windows
      }
    });
  }
  return dir;
}

function writeProxyProbeScript(ws, filename, targetHost) {
  const scriptPath = path.join(ws, filename);
  fs.writeFileSync(
    scriptPath,
    [
      "const http = require('http');",
      "const u = new URL(process.env.HTTP_PROXY);",
      `const req = http.request({ host: u.hostname, port: u.port, path: 'http://${targetHost}/' }, (r) => {`,
      "  r.resume();",
      "  process.exit(r.statusCode === 200 ? 0 : 1);",
      "});",
      "req.on('error', () => process.exit(1));",
      "req.end();"
    ].join("\n"),
    "utf8"
  );
  const shellCfg = resolveDefaultBashShell();
  const exeToken = JSON.stringify(process.execPath.replace(/\\/g, "/"));
  return shellCfg.kind === "powershell" || shellCfg.kind === "pwsh"
    ? `& ${exeToken} ${JSON.stringify(filename)}`
    : `${exeToken} ${JSON.stringify(filename)}`;
}

async function loadSandboxExtensionForTest(t, ws, sandboxConfig, extraConfig = {}) {
  const prevCwd = process.cwd();
  const prevHome = process.env.EQUAXIS_HOME;
  const prevExecEnv = process.env.EQUAXIS_DESKTOP_EXECUTION_ENV;
  const prevPermMode = process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;

  process.env.EQUAXIS_HOME = path.join(ws, ".equaxis-home");
  delete process.env.EQUAXIS_DESKTOP_EXECUTION_ENV;
  delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
  trustWorkspace(ws);

  fs.mkdirSync(path.join(ws, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, ".pi", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, ...extraConfig, sandbox: sandboxConfig }),
    "utf8"
  );

  let sbxExt;
  t.after(async () => {
    process.chdir(prevCwd);
    for (const h of sbxExt?.handlers?.get("session_shutdown") ?? []) {
      await h({}, { cwd: ws, hasUI: false });
    }
    await resetTelemetryHubs();
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    if (prevExecEnv === undefined) delete process.env.EQUAXIS_DESKTOP_EXECUTION_ENV;
    else process.env.EQUAXIS_DESKTOP_EXECUTION_ENV = prevExecEnv;
    if (prevPermMode === undefined) delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
    else process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = prevPermMode;
    try {
      fs.rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // best-effort temp cleanup on Windows after chdir/shutdown
    }
  });

  process.chdir(ws);
  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "sandbox.ts")],
    ws,
    path.join(ws, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  sbxExt = loaded.extensions.find((e) => path.basename(e.path) === "sandbox.ts");
  assert.ok(sbxExt);
  return sbxExt;
}

test("P0-11: 并发提权各自使用专属 execCtx 并通过 approval.resolved 按 ID 精准释放，不互踩兄弟审批队列", async (t) => {
  const ws = makeTempDir(t, "equaxis-p0-11-conc-", { autoCleanup: false });
  const sbxExt = await loadSandboxExtensionForTest(
    t,
    ws,
    {
      enabled: true,
      defaultTier: "host",
      network: { policy: "allowlist", allowedHosts: ["allowed.example.com"] },
      escalation: { mode: "prompt", rememberApprovedHosts: false }
    },
    { reliability: { approval: { timeoutMs: 10_000 } } }
  );

  const cmdA = writeProxyProbeScript(ws, "probe-a.cjs", "blocked-a.example.com");
  const cmdB = writeProxyProbeScript(ws, "probe-b.cjs", "blocked-b.example.com");

  // 模拟 Desktop/Hub 共享的 stagedStructuredEvents 队列，验证并发结束不清空兄弟事件
  const stagedQueue = [];
  const resolvedEvents = [];
  let sawUnscopedClear = false;
  const handleStatus = (key, text) => {
    if (key !== EQUAXIS_PROTOCOL_EVENT_STATUS_KEY) return;
    if (text === undefined || text === null || String(text).trim() === "") {
      sawUnscopedClear = true;
      stagedQueue.length = 0;
      return;
    }
    const parsed = parseStructuredApprovalStatus(key, text);
    if (!parsed) return;
    if (parsed.kind === "sandbox.escalation" || parsed.kind === "approval.request") {
      stagedQueue.push(parsed);
    } else if (parsed.kind === "approval.resolved") {
      resolvedEvents.push(parsed);
      const idx = stagedQueue.findIndex((item) => item.approvalId === parsed.approvalId);
      if (idx !== -1) stagedQueue.splice(idx, 1);
    }
  };

  let releaseA;
  let releaseB;
  let enteredA;
  let enteredB;
  const bothInConfirm = Promise.all([
    new Promise((r) => { enteredA = r; }),
    new Promise((r) => { enteredB = r; })
  ]);

  const confirmCallsA = [];
  const confirmCallsB = [];

  const makeCtx = (label, calls, onEnter, holdPromise) => ({
    cwd: ws,
    hasUI: true,
    sessionManager: {
      getSessionId: () => `sess-${label}`,
      getBranch: () => [],
      getSessionFile: () => undefined
    },
    ui: {
      notify: () => {},
      setStatus: handleStatus,
      confirm: async (title, body, opts) => {
        calls.push({ title, body, opts });
        onEnter();
        return await holdPromise;
      }
    }
  });

  const holdA = new Promise((r) => { releaseA = r; });
  const holdB = new Promise((r) => { releaseB = r; });
  const ctxA = makeCtx("A", confirmCallsA, () => enteredA(), holdA);
  const ctxB = makeCtx("B", confirmCallsB, () => enteredB(), holdB);

  for (const h of sbxExt.handlers.get("session_start") ?? []) {
    await h({ reason: "startup" }, ctxA);
  }

  const bashTool = sbxExt.tools.get("bash");
  const runA = bashTool.definition.execute("tc-conc-A", { command: cmdA }, undefined, undefined, ctxA);
  const runB = bashTool.definition.execute("tc-conc-B", { command: cmdB }, undefined, undefined, ctxB);

  await bothInConfirm;
  assert.equal(confirmCallsA.length, 1, "ctxA must receive call A's escalation confirm");
  assert.equal(confirmCallsB.length, 1, "ctxB must receive call B's escalation confirm");
  assert.match(confirmCallsA[0].body, /blocked-a\.example\.com/);
  assert.match(confirmCallsB[0].body, /blocked-b\.example\.com/);
  assert.equal(stagedQueue.length, 2, "both concurrent escalations must be staged simultaneously");

  // 先结束 A，此时 B 的暂存提权事件必须完好保留
  releaseA(false);
  await runA;
  assert.equal(sawUnscopedClear, false, "must never emit unscoped setStatus(undefined)");
  assert.equal(stagedQueue.length, 1, "resolving A must preserve sibling B in staged queue");
  assert.match(stagedQueue[0].blockedTarget ?? "", /blocked-b\.example\.com/);

  // 再结束 B，队列干净归零，两条 approval.resolved 均按各自 approvalId 匹配
  releaseB(false);
  await runB;
  assert.equal(sawUnscopedClear, false);
  assert.equal(stagedQueue.length, 0);
  assert.equal(resolvedEvents.length, 2);
  assert.deepEqual(
    resolvedEvents.map((e) => e.toolCallId).sort(),
    ["tc-conc-A", "tc-conc-B"]
  );
  assert.ok(resolvedEvents.every((e) => e.outcome === "denied"));
});

test("P0-11: handleEscalation 与 session.execWithEscalation 响应 AbortSignal 立即解除挂起并支持 confirm 超时", async (t) => {
  const ws = makeTempDir(t, "equaxis-p0-11-abort-", { autoCleanup: false });
  const sbxExt = await loadSandboxExtensionForTest(
    t,
    ws,
    {
      enabled: true,
      defaultTier: "host",
      network: { policy: "allowlist", allowedHosts: ["allowed.example.com"] },
      escalation: { mode: "prompt", rememberApprovedHosts: false }
    },
    { reliability: { approval: { timeoutMs: 120 } } }
  );
  const cmd = writeProxyProbeScript(ws, "probe-hang.cjs", "blocked-hang.example.com");

  // 1) AbortSignal 立即中断挂起中的 confirm（即便 confirm 忽略 opts.signal 也能立即解除）
  const abortTimeline = [];
  let confirmEntered;
  const confirmReady = new Promise((r) => { confirmEntered = r; });
  let capturedConfirmOpts = null;
  const abortCtx = {
    cwd: ws,
    hasUI: true,
    sessionManager: { getSessionId: () => "sess-abort", getBranch: () => [], getSessionFile: () => undefined },
    ui: {
      notify: () => {},
      setStatus: (key, text) => {
        if (key === EQUAXIS_PROTOCOL_EVENT_STATUS_KEY) {
          abortTimeline.push(parseStructuredApprovalStatus(key, text));
        }
      },
      confirm: async (_title, _body, opts) => {
        capturedConfirmOpts = opts;
        confirmEntered();
        return await new Promise(() => {}); // 故意永不 resolve
      }
    }
  };
  for (const h of sbxExt.handlers.get("session_start") ?? []) {
    await h({ reason: "startup" }, abortCtx);
  }

  const bashTool = sbxExt.tools.get("bash");
  const abortCtrl = new AbortController();
  const abortRun = bashTool.definition.execute("tc-abort-esc", { command: cmd }, abortCtrl.signal, undefined, abortCtx);
  await confirmReady;
  assert.equal(capturedConfirmOpts?.timeout, 120);
  assert.ok(capturedConfirmOpts?.signal instanceof AbortSignal);

  const abortStart = Date.now();
  abortCtrl.abort();
  await assert.rejects(() => abortRun, /aborted/i);
  assert.ok(Date.now() - abortStart < 2000, "abort must release pending escalation immediately");
  assert.equal(capturedConfirmOpts.signal.aborted, true, "confirm dialog signal must be aborted on Stop");

  const abortResolved = abortTimeline.find((e) => e?.kind === "approval.resolved");
  assert.ok(abortResolved, "expected approval.resolved on abort");
  assert.equal(abortResolved.outcome, "cancelled");
  assert.equal(abortResolved.toolCallId, "tc-abort-esc");

  // 2) confirm 超时（timeoutMs: 120）自动解除并发送 outcome: "timeout"
  const timeoutTimeline = [];
  let timeoutOpts = null;
  const timeoutCtx = {
    cwd: ws,
    hasUI: true,
    sessionManager: { getSessionId: () => "sess-timeout", getBranch: () => [], getSessionFile: () => undefined },
    ui: {
      notify: () => {},
      setStatus: (key, text) => {
        if (key === EQUAXIS_PROTOCOL_EVENT_STATUS_KEY) {
          timeoutTimeline.push(parseStructuredApprovalStatus(key, text));
        }
      },
      confirm: async (_title, _body, opts) => {
        timeoutOpts = opts;
        return await new Promise(() => {}); // 故意挂起直至超时
      }
    }
  };
  const timeoutStart = Date.now();
  await bashTool.definition.execute("tc-timeout-esc", { command: cmd }, undefined, undefined, timeoutCtx);
  assert.ok(Date.now() - timeoutStart < 3000, "escalation timeout must unblock promptly");
  assert.equal(timeoutOpts?.signal?.aborted, true, "confirm dialog signal must be aborted on timeout");

  const timeoutResolved = timeoutTimeline.find((e) => e?.kind === "approval.resolved");
  assert.ok(timeoutResolved, "expected approval.resolved on timeout");
  assert.equal(timeoutResolved.outcome, "timeout");
  assert.equal(timeoutResolved.toolCallId, "tc-timeout-esc");

  // 3) session.execWithEscalation 直接验证：非协作 onEscalation 在 signal abort 后立刻返回 aborted=true
  let receivedSignal = null;
  const sbxSession = createSandboxSession({
    platform: "linux",
    probeImpl: async () => ({
      platform: "linux",
      currentlySandboxed: false,
      tiers: [],
      byTier: {
        host: { tier: "host", engine: "host", available: true, kernelIsolated: false },
        "os-sandbox": { tier: "os-sandbox", engine: "bwrap", binary: "/usr/bin/bwrap", available: true, kernelIsolated: true }
      }
    }),
    spawnImpl: () => {
      const child = new EventEmitter();
      child.pid = 81001;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      queueMicrotask(() => {
        child.stdout.end("");
        child.stderr.end("open '/outside/x.txt': EROFS: Read-only file system");
        child.emit("close", 1, null);
      });
      return child;
    }
  });
  t.after(() => sbxSession.dispose());

  const directAbort = new AbortController();
  const escProm = sbxSession.execWithEscalation(
    createSandboxSpec({ cwd: ws, projectRoot: ws, tier: "os-sandbox", writablePaths: [ws], network: "full" }),
    {
      command: "node",
      args: ["write.js"],
      signal: directAbort.signal,
      onEscalation: async (_esc, opts) => {
        receivedSignal = opts?.signal ?? null;
        return await new Promise(() => {});
      }
    }
  );
  setTimeout(() => directAbort.abort(), 30);
  const escRes = await escProm;
  assert.equal(receivedSignal, directAbort.signal);
  assert.equal(escRes.aborted, true);
  assert.equal(escRes.escalated, false);
});

test("P1-15: Windows Docker buildContainerInvocation 与 createContainerSession 生成合法 POSIX 容器挂载目标与 -w 映射", async (t) => {
  const realWs = makeTempDir(t, "equaxis-win-docker-");
  const subDir = path.join(realWs, "packages", "app");
  const certsDir = path.join(realWs, "certs");
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(certsDir, { recursive: true });
  fs.writeFileSync(path.join(realWs, ".env"), "SECRET=1\n", "utf8");
  fs.writeFileSync(path.join(certsDir, "priv.key"), "KEY\n", "utf8");

  // 1) 纯路径映射器跨平台单测（不依赖宿主机 OS）
  const winSpec = createSandboxSpec({
    cwd: "C:\\Users\\EDY\\my-repo\\packages\\app",
    projectRoot: "C:\\Users\\EDY\\my-repo",
    tier: "container",
    writablePaths: ["C:\\Users\\EDY\\my-repo", "D:\\shared-cache\\npm"],
    protectedPaths: [".env"],
    network: "none"
  });
  const mapper = createContainerPathMapper(winSpec, { platform: "win32" });
  assert.equal(mapper.rootContainer, "/workspace");
  assert.equal(mapper.toContainerPath("C:\\Users\\EDY\\my-repo"), "/workspace");
  assert.equal(mapper.toContainerPath("c:/users/edy/my-repo/packages/app"), "/workspace/packages/app");
  assert.equal(mapper.toContainerPath("D:\\shared-cache\\npm"), "/mnt/d/shared-cache/npm");
  assert.equal(mapper.toContainerPath("C:\\Users\\EDY\\my-repo-sibling\\x"), "/mnt/c/Users/EDY/my-repo-sibling/x");

  // 2) buildContainerInvocation：验证容器挂载目标绝不含盘符冒号，-w 映射至 /workspace/...
  const inv = buildContainerInvocation(winSpec, "node", ["--version"], { engine: "docker", platform: "win32" });
  const imageIdx = inv.args.indexOf("node:22-alpine");
  assert.notEqual(imageIdx, -1);
  const volumeSpecs = [];
  for (let i = 0; i < imageIdx; i += 1) {
    if (inv.args[i] === "-v") volumeSpecs.push(inv.args[i + 1]);
  }
  assert.ok(volumeSpecs.includes("C:/Users/EDY/my-repo:/workspace:rw"), `unexpected volumes: ${JSON.stringify(volumeSpecs)}`);
  assert.ok(volumeSpecs.includes("D:/shared-cache/npm:/mnt/d/shared-cache/npm:rw"), `unexpected volumes: ${JSON.stringify(volumeSpecs)}`);
  assert.equal(
    volumeSpecs.includes("C:/Users/EDY/my-repo:/workspace:ro"),
    false,
    "exact writable root must not emit duplicate :ro mount point for /workspace"
  );
  for (const vol of volumeSpecs) {
    // 提取容器目标段（去掉可选 Windows host 盘符前缀 C:/... 后按 `:` 切分）
    const withoutWinDrive = vol.replace(/^[A-Za-z]:/, "");
    const parts = withoutWinDrive.split(":");
    assert.equal(parts.length, 3, `Docker -v spec must have exactly 3 segments (host:container:mode), got: ${vol}`);
    assert.ok(parts[1].startsWith("/"), `container mount destination must be POSIX absolute path, got: ${vol}`);
    assert.equal(parts[1].includes(":"), false, `container destination must not contain colon: ${vol}`);
  }
  const wIdx = inv.args.indexOf("-w");
  assert.notEqual(wIdx, -1);
  assert.equal(inv.args[wIdx + 1], "/workspace/packages/app");

  // 3) 只读模式（writablePaths 为空）与子目录可写模式正确生成 :ro 根挂载 + :rw 子挂载
  const roSpec = createSandboxSpec({
    cwd: "C:\\Users\\EDY\\my-repo\\packages\\app",
    projectRoot: "C:\\Users\\EDY\\my-repo",
    tier: "container",
    writablePaths: ["C:\\Users\\EDY\\my-repo\\out"],
    network: "none"
  });
  const roInv = buildContainerInvocation(roSpec, "node", ["-v"], { engine: "docker", platform: "win32" });
  assert.ok(roInv.args.includes("C:/Users/EDY/my-repo:/workspace:ro"));
  assert.ok(roInv.args.includes("C:/Users/EDY/my-repo/out:/workspace/out:rw"));

  // 4) 拒绝挂载整块 Windows 盘符根目录（C:\）
  assert.throws(
    () =>
      buildContainerInvocation(
        createSandboxSpec({ cwd: "C:\\", projectRoot: "C:\\", tier: "container", writablePaths: ["C:\\"] }),
        "sh",
        [],
        { platform: "win32" }
      ),
    /Unsafe container/
  );

  // 5) 真实磁盘受保护路径在 win32 下正确覆盖挂载到 /workspace/.env 与 /workspace/certs/priv.key
  if (process.platform === "win32") {
    const liveSpec = createSandboxSpec({
      cwd: subDir,
      projectRoot: realWs,
      tier: "container",
      writablePaths: [realWs],
      protectedPaths: [".env", "*.key"],
      network: "none"
    });
    const liveInv = buildContainerInvocation(liveSpec, "node", ["--version"], { engine: "docker", platform: "win32" });
    const liveImageIdx = liveInv.args.indexOf("node:22-alpine");
    const liveVols = [];
    for (let i = 0; i < liveImageIdx; i += 1) {
      if (liveInv.args[i] === "-v") liveVols.push(liveInv.args[i + 1]);
    }
    assert.ok(liveVols.some((v) => v.endsWith(":/workspace/.env:ro")), `expected /workspace/.env:ro in ${JSON.stringify(liveVols)}`);
    assert.ok(liveVols.some((v) => v.endsWith(":/workspace/certs/priv.key:ro")), `expected /workspace/certs/priv.key:ro in ${JSON.stringify(liveVols)}`);
    const liveWIdx = liveInv.args.indexOf("-w");
    assert.equal(liveInv.args[liveWIdx + 1], "/workspace/packages/app");
  }

  // 6) createContainerSession：run -d 与 docker exec 的 -v 和 -w 全部映射到容器内 POSIX 路径
  const daemonArgsList = [];
  const execArgsList = [];
  const ctrSession = createContainerSession({
    spec: winSpec,
    engine: "docker",
    platform: "win32",
    execFileImpl: (_bin, args, _opts, cb) => {
      daemonArgsList.push(args);
      if (args[0] === "run") return cb(null, "cid-win-docker-01\n", "");
      return cb(null, "", "");
    },
    spawnImpl: (_cmd, args) => {
      execArgsList.push(args);
      const child = new EventEmitter();
      child.pid = 82001;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      queueMicrotask(() => {
        child.stdout.end("ok\n");
        child.stderr.end("");
        child.emit("close", 0, null);
      });
      return child;
    }
  });
  t.after(() => ctrSession.dispose());

  await ctrSession.exec("node", ["-v"], { cwd: "C:\\Users\\EDY\\my-repo\\packages\\sub" });
  await ctrSession.exec("ls", [], { cwd: "D:\\shared-cache\\npm" });

  assert.equal(daemonArgsList.length, 1);
  const runWIdx = daemonArgsList[0].indexOf("-w");
  assert.equal(daemonArgsList[0][runWIdx + 1], "/workspace/packages/app");
  assert.ok(daemonArgsList[0].includes("C:/Users/EDY/my-repo:/workspace:rw"));
  assert.ok(daemonArgsList[0].includes("D:/shared-cache/npm:/mnt/d/shared-cache/npm:rw"));

  assert.equal(execArgsList.length, 2);
  assert.equal(execArgsList[0][execArgsList[0].indexOf("-w") + 1], "/workspace/packages/sub");
  assert.equal(execArgsList[1][execArgsList[1].indexOf("-w") + 1], "/mnt/d/shared-cache/npm");
});

test("container-session regression: omits host PATH/COMSPEC/SYSTEMROOT from docker exec and cleans up on dispose-during-startup race", async (t) => {
  const ws = makeTempDir(t, "equaxis-ctr-reg-");
  const { executeInSandbox } = await import("#sandbox");
  const execArgsSeen = [];
  const baseEnv = {
    PATH: "C:\\Windows\\System32;/host/bin",
    Path: "C:\\Windows\\System32",
    COMSPEC: "C:\\Windows\\System32\\cmd.exe",
    ComSpec: "C:\\Windows\\System32\\cmd.exe",
    SYSTEMROOT: "C:\\Windows",
    SystemRoot: "C:\\Windows",
    CUSTOM_KEEP: "yes"
  };

  const spec = createSandboxSpec({
    cwd: ws,
    projectRoot: ws,
    tier: "container",
    network: "none",
    envPolicy: { scrub: false, allowlist: [], extra: { EXTRA_ONLY: "1" } }
  });
  const session = createContainerSession({
    spec,
    engine: "docker",
    execFileImpl: (_bin, args, _opts, cb) => {
      if (args[0] === "run") return cb(null, "cid-env-check-01\n", "");
      return cb(null, "", "");
    },
    spawnImpl: (_cmd, args) => {
      execArgsSeen.push(args);
      const child = new EventEmitter();
      child.pid = 83001;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      queueMicrotask(() => {
        child.stdout.end("ok\n");
        child.stderr.end("");
        child.emit("close", 0, null);
      });
      return child;
    }
  });
  t.after(() => session.dispose());

  const res = await executeInSandbox(spec, {
    command: "env",
    args: [],
    containerSession: session,
    baseEnv,
    probe: {
      platform: "linux",
      currentlySandboxed: false,
      tiers: [],
      byTier: { container: { tier: "container", engine: "docker", available: true, kernelIsolated: true } }
    }
  });
  assert.equal(res.ok, true);
  assert.equal(execArgsSeen.length, 1);
  const forwardedKeys = [];
  for (let i = 0; i < execArgsSeen[0].length; i += 1) {
    if (execArgsSeen[0][i] === "-e") forwardedKeys.push(execArgsSeen[0][i + 1]);
  }
  for (const hostKey of ["PATH", "Path", "COMSPEC", "ComSpec", "SYSTEMROOT", "SystemRoot"]) {
    assert.equal(forwardedKeys.includes(hostKey), false, `host key ${hostKey} must not be forwarded to docker exec`);
  }
  assert.equal(forwardedKeys.includes("EXTRA_ONLY"), true);

  // Explicit envPolicy.extra PATH should be allowed
  const explicitSpec = createSandboxSpec({
    cwd: ws,
    projectRoot: ws,
    tier: "container",
    network: "none",
    envPolicy: { extra: { PATH: "/custom/container/bin" } }
  });
  const explicitExecArgs = [];
  const explicitSession = createContainerSession({
    spec: explicitSpec,
    engine: "docker",
    execFileImpl: (_bin, args, _opts, cb) => cb(null, args[0] === "run" ? "cid-env-explicit\n" : "", ""),
    spawnImpl: (_cmd, args) => {
      explicitExecArgs.push(args);
      const child = new EventEmitter();
      child.pid = 83002;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      queueMicrotask(() => { child.stdout.end(); child.stderr.end(); child.emit("close", 0, null); });
      return child;
    }
  });
  t.after(() => explicitSession.dispose());
  await executeInSandbox(explicitSpec, {
    command: "env",
    containerSession: explicitSession,
    baseEnv,
    probe: { platform: "linux", currentlySandboxed: false, tiers: [], byTier: { container: { tier: "container", engine: "docker", available: true, kernelIsolated: true } } }
  });
  assert.ok(explicitExecArgs[0].includes("PATH"));

  // dispose() during pending run -d awaits startup and removes the leaked container
  const cliCalls = [];
  let finishRun;
  const racingSession = createContainerSession({
    spec,
    engine: "docker",
    execFileImpl: (_bin, args, _opts, cb) => {
      cliCalls.push(args);
      if (args[0] === "run") {
        finishRun = () => cb(null, "cid-race-leaked-99\n", "");
        return;
      }
      cb(null, "", "");
    }
  });
  const startPromise = racingSession.ensureStarted();
  const disposePromise = racingSession.dispose();
  finishRun();
  await assert.rejects(() => startPromise, /disposed/i);
  await disposePromise;
  assert.equal(racingSession.containerId, null);
  assert.ok(
    cliCalls.some((args) => args[0] === "rm" && args[1] === "-f" && args[2] === "cid-race-leaked-99"),
    `expected docker rm -f cid-race-leaked-99 in ${JSON.stringify(cliCalls)}`
  );
});

