import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, before, test } from "node:test";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-sandbox-kernel-home-");
});
after(async () => {
  await suiteHome?.restore();
});
import { ISOLATED_SANDBOX_BACKENDS } from "#protocol/permission";
import { resolveProjectRuntimeDir } from "#protocol/equaxis-paths";
import { createSandboxSpec, validateSandboxSpec } from "#protocol/sandbox-spec";
import { getExtensionTelemetrySink, resetTelemetryHubs } from "../src/extension-runtime-services.mjs";
import { trustWorkspace } from "../src/workspace-trust.mjs";
import { canonicalIpv6Key, isTunFakeIp } from "#sandbox/ip-policy";
import {
  assertSafeCheckpointId,
  CheckpointStore,
  SandboxPolicyError,
  StaleEditGuard,
  assertPathInside,
  restoreCheckpoint,
  buildContainerInvocation,
  buildLinuxBwrapInvocation,
  buildMacosSeatbeltInvocation,
  buildSanitizedEnv,
  buildSshInvocation,
  buildWindowsRestrictedInvocation,
  classifySandboxDenial,
  compileSandboxSpecFromPolicy,
  createCheckpoint,
  createContainerSession,
  createNetworkFilterProxy,
  createSandboxAccelerator,
  createSandboxSession,
  createWorktree,
  detectCurrentSandbox,
  diffWorktree,
  execInWindowsNativeSandbox,
  executeInSandbox,
  inspectWorktreeDirty,
  isLoopbackIp,
  isMsysBashShell,
  isPrivateOrReservedIp,
  listCheckpoints,
  matchAllowedHost,
  normalizeWfpAppContainerEval,
  prepareWorktreeSandbox,
  probeSandboxEnvironments,
  probeSshBackend,
  probeWindowsNativeSandbox,
  pruneCheckpoints,
  removeWorktree,
  resolveNativeAccelerator,
  resolveNetworkIsolationMetadata,
  syncWorktreeIncludes,
  worktreePath,
  wrapCommandForWindowsSandboxPowerShell
} from "#sandbox";

const repoRoot = path.resolve(import.meta.dirname, "..");

test("compileSandboxSpecFromPolicy enforces plan, bypass host guard, blocked policy and path boundaries", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sbx-policy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.throws(
    () => compileSandboxSpecFromPolicy({
      policyDecision: { decision: "deny", reason: "secret access blocked" },
      cwd: root,
      projectRoot: root
    }),
    SandboxPolicyError
  );

  // host 环境禁止 bypass
  assert.throws(
    () => compileSandboxSpecFromPolicy({
      permissionMode: "bypass",
      cwd: root,
      projectRoot: root,
      currentEnv: {}
    }),
    /strictly forbidden outside an isolated sandbox/i
  );

  // 拒绝轻信可伪造的裸环境变量（需真实容器/内核特征）
  assert.equal(detectCurrentSandbox({ EQUAXIS_SANDBOXED: "1" }, { platform: "win32", fileExists: () => false }), false);
  assert.equal(detectCurrentSandbox({ EQUAXIS_SANDBOX_BACKEND: "container" }, { platform: "win32", fileExists: () => false }), false);
  assert.equal(detectCurrentSandbox({ EQUAXIS_SANDBOX_BACKEND: "ssh" }, { platform: "linux", fileExists: () => true }), false);
  assert.equal(detectCurrentSandbox({}), false);
  assert.throws(
    () => compileSandboxSpecFromPolicy({
      permissionMode: "bypass",
      cwd: root,
      projectRoot: root,
      currentEnv: { EQUAXIS_SANDBOXED: "1" },
      platform: "win32",
      fileExists: () => false
    }),
    /strictly forbidden outside an isolated sandbox/i
  );

  // 处于真实容器环境标记（如 Linux /.dockerenv）时允许 bypass
  assert.equal(
    detectCurrentSandbox({ EQUAXIS_SANDBOX_BACKEND: "container" }, { platform: "linux", fileExists: (p) => p === "/.dockerenv" }),
    true
  );
  const bypassSpec = compileSandboxSpecFromPolicy({
    permissionMode: "bypass",
    cwd: root,
    projectRoot: root,
    currentEnv: { EQUAXIS_SANDBOX_BACKEND: "container" },
    platform: "linux",
    fileExists: (p) => p === "/.dockerenv"
  });
  assert.equal(bypassSpec.cwd, path.resolve(root));

  // plan 模式强制零可写 + 断网 + os-sandbox
  const planSpec = compileSandboxSpecFromPolicy({
    permissionMode: "plan",
    cwd: root,
    projectRoot: root,
    currentEnv: {}
  });
  assert.deepEqual(planSpec.writablePaths, []);
  assert.equal(planSpec.network, "none");
  assert.equal(planSpec.tier, "os-sandbox");

  // 越界可写路径未审批直接拒
  assert.throws(
    () => compileSandboxSpecFromPolicy({
      permissionMode: "default",
      cwd: root,
      projectRoot: root,
      writablePaths: [path.resolve(root, "..", "outside")],
      currentEnv: {}
    }),
    /escapes sandbox root/i
  );
});

test("OS backend invocation builders & env sanitization compile accurate args for Linux/macOS/Windows/Container/SSH", () => {
  const cleanEnv = buildSanitizedEnv(
    { PATH: "/usr/bin", OPENAI_API_KEY: "secret", CUSTOM_VAR: "allowed", AWS_SECRET: "nope" },
    { scrub: true, allowlist: ["CUSTOM_VAR"], extra: { EXTRA_OK: "yes", SECRET_EXTRA: "blocked" } },
    "/tmp/isolated"
  );
  assert.equal(cleanEnv.PATH, "/usr/bin");
  assert.equal(cleanEnv.CUSTOM_VAR, "allowed");
  assert.equal(cleanEnv.EXTRA_OK, "yes");
  assert.equal("OPENAI_API_KEY" in cleanEnv, false);
  assert.equal("AWS_SECRET" in cleanEnv, false);
  assert.equal("SECRET_EXTRA" in cleanEnv, false);
  assert.equal(cleanEnv.TMPDIR, "/tmp/isolated");

  const spec = createSandboxSpec({
    cwd: "/proj/app",
    projectRoot: "/proj",
    tier: "os-sandbox",
    writablePaths: ["/proj/app"],
    protectedPaths: [".env", ".git/"],
    network: "allowlist",
    allowedHosts: ["registry.npmjs.org"],
    container: { image: "node:22-alpine", memoryMb: 1024, pidsLimit: 128 }
  });

  const mac = buildMacosSeatbeltInvocation(spec, "node", ["index.js"], { proxyPort: 41234 });
  assert.equal(mac.command, "/usr/bin/sandbox-exec");
  assert.match(mac.profile, /\(deny default\)/);
  assert.match(mac.profile, /file-write\* \(subpath "\/proj\/app"\)/);
  assert.match(mac.profile, /\(deny file-write\* \(subpath "\/proj\/\.env"\)\)/);
  assert.match(mac.profile, /\(allow network-outbound \(remote ip "127\.0\.0\.1:41234"\)\)/);
  assert.equal(mac.env.HTTP_PROXY, "http://127.0.0.1:41234");

  const win = buildWindowsRestrictedInvocation(spec, "node.exe", ["index.js"], {
    isolatedTempDir: "C:\\temp\\sbx",
    proxyPort: 41234
  });
  assert.equal(win.command, "node.exe");
  assert.equal(win.env.EQUAXIS_SANDBOX_TIER, "win-restricted");
  assert.equal(win.env.EQUAXIS_SANDBOX_NETWORK, "allowlist");
  assert.equal(win.env.HTTPS_PROXY, "http://127.0.0.1:41234");
  assert.equal(win.env.TEMP, "C:\\temp\\sbx");

  const bwrap = buildLinuxBwrapInvocation(spec, "node", ["index.js"], { proxyPort: 41234 });
  assert.equal(bwrap.command, "bwrap");
  assert.ok(bwrap.args.includes("--ro-bind-try"));
  assert.equal(bwrap.env.HTTP_PROXY, "http://127.0.0.1:41234");

  const container = buildContainerInvocation(spec, "node", ["index.js"], { engine: "podman", proxyPort: 41234 });
  assert.equal(container.command, "podman");
  assert.ok(container.args.includes("--pids-limit=128"));
  assert.ok(container.args.includes("--add-host=host.docker.internal:host-gateway"));

  const sshSpec = createSandboxSpec({
    cwd: "/proj/app",
    projectRoot: "/proj",
    tier: "ssh",
    network: "full",
    ssh: { host: "dev-box", user: "ops", port: 2222 }
  });
  const sshInv = buildSshInvocation(sshSpec, "npm", ["test"], { platform: "linux", sshPath: "/usr/bin/ssh" });
  assert.equal(sshInv.command, "/usr/bin/ssh");
  assert.ok(sshInv.args.includes("BatchMode=yes"));
  assert.ok(sshInv.args.includes("ops@dev-box"));
});

test("NetworkFilterProxy enforces domain allowlist, blocks SSRF private/metadata IPs, and emits precise denials", async (t) => {
  // 起一个真实本地测试目标 HTTP 服务器（测试白名单域名放行 vs SSRF 私网/元数据阻断）
  const targetSrv = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(`echo:${req.headers.host}${req.url}`);
  });
  await new Promise((resolve) => targetSrv.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => targetSrv.close(() => resolve())));
  const targetPort = targetSrv.address().port;

  // 默认不允许回环私有 IP 的代理：测试 DNS 返回 127.0.0.1/169.254.169.254 时必须按 SSRF 阻断；允许 93.184.216.34 时先不真实建 TCP，通过 DNS mock 测 CONNECT 与 HTTP
  const proxy = createNetworkFilterProxy({
    policy: "allowlist",
    allowedHosts: [`allowed.test:${targetPort}`, "meta.test", "169.254.169.254"],
    allowLoopback: false,
    lookupImpl: async (hostname) => {
      if (hostname === "allowed.test") return [{ address: "127.0.0.1", family: 4 }];
      if (hostname === "meta.test") return [{ address: "169.254.169.254", family: 4 }];
      return [{ address: "93.184.216.34", family: 4 }];
    }
  });
  const addr = await proxy.start();
  t.after(() => proxy.close());

  const proxyFetch = (targetUrl, method = "GET") =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: addr.host,
          port: addr.port,
          method,
          path: targetUrl
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (c) => { body += c; });
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
        }
      );
      req.on("error", reject);
      req.end();
    });

  // 1. 非白名单域名 -> 403 且产生精准 HOST_NOT_ALLOWED 阻断事件
  const blockedRes = await proxyFetch("http://blocked.example.com/pkg.tgz");
  assert.equal(blockedRes.status, 403);
  assert.equal(blockedRes.headers["x-equaxis-sandbox-deny"], "HOST_NOT_ALLOWED");
  const denials1 = proxy.drainDenials();
  assert.equal(denials1.length, 1);
  assert.equal(denials1[0].host, "blocked.example.com");

  const escAllow = classifySandboxDenial({
    exitCode: 1,
    stderr: "",
    spec: createSandboxSpec({ cwd: os.tmpdir(), tier: "os-sandbox", network: "allowlist", allowedHosts: ["github.com"] }),
    proxyDenials: denials1
  });
  assert.equal(escAllow?.kind, "network");
  assert.equal(escAllow?.escalatable, true);
  assert.deepEqual(escAllow?.suggestedSpec?.allowedHosts, ["github.com", "blocked.example.com"]);

  // 2. 即使域名在 allowlist，若解析为私网 / 169.254.169.254 云元数据，仍强制 SSRF 拦截且不可提权！
  const ssrfRes = await proxyFetch("http://meta.test/latest/meta-data/");
  assert.equal(ssrfRes.status, 403);
  assert.equal(ssrfRes.headers["x-equaxis-sandbox-deny"], "PRIVATE_IP_BLOCKED");
  const denials2 = proxy.drainDenials();
  const escSsrf = classifySandboxDenial({
    exitCode: 1,
    stderr: "",
    spec: createSandboxSpec({ cwd: os.tmpdir(), tier: "os-sandbox", network: "allowlist", allowedHosts: ["meta.test"] }),
    proxyDenials: denials2
  });
  assert.equal(escSsrf?.kind, "network");
  assert.equal(escSsrf?.escalatable, false);
  assert.equal(escSsrf?.suggestedSpec, null);

  // 3. 开启 allowLoopback 后，allowed.test 经 DNS Pinning 直连测试服务器并成功放行
  proxy.updatePolicy({ allowLoopback: true });
  const okRes = await proxyFetch(`http://allowed.test:${targetPort}/ok`);
  assert.equal(okRes.status, 200);
  assert.equal(okRes.body, `echo:allowed.test:${targetPort}/ok`);
});

test("executeInSandbox handles denial -> EscalationRequest -> suggestedSpec retry, plus protectedPaths & timeout/abort", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-exec-sbx-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fakeProbe = async () => ({
    platform: "linux",
    currentlySandboxed: false,
    tiers: [],
    byTier: {
      host: { tier: "host", engine: "host", available: true, kernelIsolated: false },
      "os-sandbox": { tier: "os-sandbox", engine: "bwrap", binary: "/usr/bin/bwrap", available: true, kernelIsolated: true }
    }
  });

  // 1. Filesystem denial -> EscalationRequest -> retry with suggestedSpec succeeds
  let attempt = 0;
  const fakeSpawn = () => {
    attempt += 1;
    const child = new EventEmitter();
    child.pid = 7000 + attempt;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    queueMicrotask(() => {
      if (attempt === 1) {
        child.stderr.end("open '/outside/cache.json': EROFS: Read-only file system");
        child.stdout.end("");
        child.emit("close", 1, null);
      } else {
        child.stderr.end("");
        child.stdout.end("written-ok");
        child.emit("close", 0, null);
      }
    });
    return child;
  };

  const initialSpec = createSandboxSpec({
    cwd: root,
    projectRoot: root,
    tier: "os-sandbox",
    writablePaths: [root],
    protectedPaths: [".env", ".git/"],
    network: "full"
  });

  const denied = await executeInSandbox(initialSpec, {
    command: "node",
    args: ["write.js"],
    spawnImpl: fakeSpawn,
    probeImpl: fakeProbe,
    platform: "linux",
    toolCallId: "tc-fs-1"
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.blockedBySandbox, true);
  assert.equal(denied.escalation?.escalatable, true);
  assert.equal(denied.escalation?.kind, "filesystem");
  assert.equal(denied.escalation?.blockedTarget, "/outside/cache.json");
  assert.ok(denied.escalation?.suggestedSpec?.writablePaths.includes("/outside/cache.json"));

  const retried = await executeInSandbox(denied.escalation.suggestedSpec, {
    command: "node",
    args: ["write.js"],
    spawnImpl: fakeSpawn,
    probeImpl: fakeProbe,
    platform: "linux"
  });
  assert.equal(retried.ok, true);
  assert.equal(retried.stdout, "written-ok");

  // 1b. Protected path (.env) denial must set escalatable=false & suggestedSpec=null
  const protectedDenial = classifySandboxDenial({
    exitCode: 1,
    stderr: `open '${path.join(root, ".env")}': EACCES: permission denied`,
    spec: initialSpec,
    command: "echo SECRET=x > .env"
  });
  assert.equal(protectedDenial?.kind, "filesystem");
  assert.equal(protectedDenial?.escalatable, false);
  assert.equal(protectedDenial?.suggestedSpec, null);

  // 2. Network denial when network=none
  const netSpec = createSandboxSpec({ cwd: root, projectRoot: root, tier: "os-sandbox", network: "none" });
  const netDenied = await executeInSandbox(netSpec, {
    command: "curl",
    args: ["https://example.com"],
    probeImpl: fakeProbe,
    platform: "linux",
    spawnImpl: () => {
      const child = new EventEmitter();
      child.pid = 7010;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      queueMicrotask(() => {
        child.stderr.end("connect ENETUNREACH");
        child.stdout.end("");
        child.emit("close", 1, null);
      });
      return child;
    }
  });
  assert.equal(netDenied.blockedBySandbox, true);
  assert.equal(netDenied.escalation?.kind, "network");
  assert.equal(netDenied.escalation?.suggestedSpec?.network, "allowlist");
  assert.deepEqual(netDenied.escalation?.suggestedSpec?.allowedHosts, ["example.com"]);

  // 3. Real process timeout triggers timedOut=true and terminates
  const timeoutSpec = createSandboxSpec({ cwd: root, projectRoot: root, tier: "host", timeoutMs: 120 });
  const timedOutRes = await executeInSandbox(timeoutSpec, {
    command: process.execPath,
    args: ["-e", "setTimeout(() => {}, 5000)"]
  });
  assert.equal(timedOutRes.ok, false);
  assert.equal(timedOutRes.timedOut, true);

  // 4. AbortSignal cancels immediately
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 80);
  const abortedRes = await executeInSandbox(createSandboxSpec({ cwd: root, projectRoot: root, tier: "host", timeoutMs: 5000 }), {
    command: process.execPath,
    args: ["-e", "setTimeout(() => {}, 5000)"],
    signal: ac.signal
  });
  assert.equal(abortedRes.ok, false);
  assert.equal(abortedRes.aborted, true);
});

test(
  "Windows live native Restricted Token + NTFS ACL enforces workspace write, blocks outside/protected, and streams onData",
  {
    skip:
      process.platform !== "win32" ||
      (!process.env.EQUAXIS_REQUIRE_NATIVE_SANDBOX && !resolveNativeAccelerator({ repoRoot }).available
        ? "equaxis-native.exe not built (set EQUAXIS_REQUIRE_NATIVE_SANDBOX=1 to require)"
        : false)
  },
  async (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-win-live-"));
    const ws = path.join(base, "workspace");
    const outside = path.join(base, "outside");
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const envPath = path.join(ws, ".env");
    fs.writeFileSync(envPath, "TOKEN=secret\n", "utf8");
    t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

    const acc = resolveNativeAccelerator({ repoRoot });
    assert.equal(acc.available, true, "expected release equaxis-native.exe to be built");

    const probe = await probeSandboxEnvironments({ repoRoot });
    assert.equal(probe.byTier["os-sandbox"].kernelIsolated, true);
    assert.equal(probe.byTier["os-sandbox"].engine, "windows-restricted-token");

    const spec = createSandboxSpec({
      cwd: ws,
      projectRoot: ws,
      tier: "os-sandbox",
      writablePaths: [ws],
      protectedPaths: [".env", ".git/"],
      network: "full",
      timeoutMs: 30_000
    });

    // 1. 工作区内写入允许 + onData 流式输出
    const chunks = [];
    const okRes = await executeInSandbox(spec, {
      repoRoot,
      command: "cmd.exe",
      args: ["/C", "echo win-ok>inside.txt && echo stream-ping"],
      onData: (buf) => chunks.push(buf)
    });
    assert.equal(okRes.exitCode, 0, `stderr=${okRes.stderr}`);
    assert.equal(okRes.kernelIsolated, true);
    assert.equal(fs.readFileSync(path.join(ws, "inside.txt"), "utf8").trim(), "win-ok");
    assert.match(Buffer.concat(chunks).toString("utf8"), /stream-ping/);

    // 2. 尝试写工作区外 -> 被 Windows 内核拒绝
    const outFile = path.join(outside, "escape.txt");
    const outRes = await executeInSandbox(spec, {
      repoRoot,
      command: "cmd.exe",
      args: ["/C", "echo escape>..\\outside\\escape.txt"]
    });
    assert.notEqual(outRes.exitCode, 0);
    assert.equal(fs.existsSync(outFile), false);

    // 3. 尝试篡改 workspace/.env -> 被 DENY ACE 拒绝，且 Escalation 拒绝自动提权！
    const envRes = await executeInSandbox(spec, {
      repoRoot,
      command: "cmd.exe",
      args: ["/C", "echo pwn>.env"]
    });
    assert.notEqual(envRes.exitCode, 0);
    assert.equal(fs.readFileSync(envPath, "utf8"), "TOKEN=secret\n");
    assert.equal(envRes.blockedBySandbox, true);
    assert.equal(envRes.escalation?.kind, "filesystem");
    assert.equal(envRes.escalation?.escalatable, false);
    assert.equal(envRes.escalation?.suggestedSpec, null);
  }
);

test("SandboxSession caches probe, closes single-retry escalation loop, and exposes Pi BashOperations", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-session-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  let probeCount = 0;
  let spawnAttempt = 0;
  const session = createSandboxSession({
    platform: "linux",
    probeImpl: async () => {
      probeCount += 1;
      return {
        platform: "linux",
        currentlySandboxed: false,
        tiers: [],
        byTier: {
          host: { tier: "host", engine: "host", available: true, kernelIsolated: false },
          "os-sandbox": { tier: "os-sandbox", engine: "bwrap", binary: "/usr/bin/bwrap", available: true, kernelIsolated: true }
        }
      };
    },
    spawnImpl: () => {
      spawnAttempt += 1;
      const child = new EventEmitter();
      child.pid = 8100 + spawnAttempt;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      queueMicrotask(() => {
        if (spawnAttempt === 1) {
          child.stderr.end("open '/outside/out.log': EROFS: Read-only file system");
          child.stdout.end("");
          child.emit("close", 1, null);
        } else {
          child.stderr.end("");
          child.stdout.end("retried-ok\n");
          child.emit("close", 0, null);
        }
      });
      return child;
    }
  });
  t.after(() => session.dispose());

  let escalationPrompts = 0;
  const streamed = [];
  const ops = session.createPiBashOperations({
    resolveSpec: (cwd) =>
      createSandboxSpec({
        cwd,
        projectRoot: root,
        tier: "os-sandbox",
        writablePaths: [root],
        network: "full"
      }),
    resolveShell: () => ({ shell: "/bin/sh", args: ["-c"], kind: "sh" }),
    onEscalation: async (esc) => {
      escalationPrompts += 1;
      assert.equal(esc.blockedTarget, "/outside/out.log");
      return { approved: true, rememberForSession: false };
    }
  });

  const out1 = await ops.exec("echo hi > /outside/out.log", root, {
    onData: (b) => streamed.push(b.toString("utf8"))
  });
  assert.equal(out1.exitCode, 0);
  assert.equal(escalationPrompts, 1);
  assert.equal(spawnAttempt, 2);
  assert.match(streamed.join(""), /retried-ok/);

  // 第二次执行应直接复用缓存 probe，不重新触发 probeImpl
  const out2 = await ops.exec("echo second", root, {});
  assert.equal(out2.exitCode, 0);
  assert.equal(probeCount, 1, "SandboxSession must cache probe per session");
  assert.equal(session.status().stats.execCount, 3);
  assert.equal(session.status().stats.escalationCount, 1);
});

test("Pi sandbox extension (.pi/extensions/sandbox.ts) loads cleanly and registers bash + /sandbox", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sbx-ext-"));
  const agentHome = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sbx-home-"));
  t.after(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(agentHome, { recursive: true, force: true });
  });

  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "sandbox.ts")],
    workspace,
    agentHome
  );
  assert.deepEqual(loaded.errors, []);
  const ext = loaded.extensions[0];
  assert.ok(ext.tools.has("bash"));
  assert.ok(ext.commands.has("sandbox"));
  if (process.platform === "win32") {
    assert.ok(ext.tools.has("powershell"));
    assert.equal(ext.tools.get("powershell").definition.defaultActive, false);
  }

  const notifications = [];
  const ctx = {
    cwd: workspace,
    hasUI: false,
    sessionManager: { getSessionId: () => "sbx-ext-test" },
    ui: { notify: (msg) => notifications.push(msg), setStatus: () => {} }
  };
  for (const h of ext.handlers.get("session_start") ?? []) {
    await h({ reason: "startup" }, ctx);
  }
  await ext.commands.get("sandbox").handler("status", ctx);
  assert.ok(notifications.length >= 1);
  assert.match(notifications[0], /Sandbox: tier=/);

  for (const h of ext.handlers.get("session_shutdown") ?? []) {
    await h({}, ctx);
  }
});

test("worktree sandbox prepares git worktree, syncs .worktreeinclude with negations, inspects dirty and cleans up", async (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-wt-repo-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

  execFileSync("git", ["init"], { cwd: repo, windowsHide: true });
  execFileSync("git", ["config", "user.email", "test@equaxis.local"], { cwd: repo, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Equaxis Test"], { cwd: repo, windowsHide: true });

  fs.writeFileSync(path.join(repo, "README.md"), "# repo\n", "utf8");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".pi/\nsecrets/\n", "utf8");
  execFileSync("git", ["add", "README.md", ".gitignore"], { cwd: repo, windowsHide: true });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo, windowsHide: true });

  // 未跟踪白名单与否定排除
  fs.mkdirSync(path.join(repo, "secrets", "sub"), { recursive: true });
  fs.writeFileSync(path.join(repo, "secrets", "keep.env"), "KEEP=1\n", "utf8");
  fs.writeFileSync(path.join(repo, "secrets", "sub", "skip.key"), "SKIP=1\n", "utf8");
  fs.writeFileSync(path.join(repo, ".worktreeinclude"), "secrets\n!secrets/sub\n", "utf8");

  const wt = await prepareWorktreeSandbox(repo, "task-alpha", { includeSync: true });
  assert.ok(wt && fs.existsSync(wt));
  assert.equal(fs.readFileSync(path.join(wt, "secrets", "keep.env"), "utf8"), "KEEP=1\n");
  assert.equal(fs.existsSync(path.join(wt, "secrets", "sub", "skip.key")), false);

  fs.writeFileSync(path.join(wt, "new-file.txt"), "dirty\n", "utf8");
  const dirty = await inspectWorktreeDirty(wt);
  assert.equal(dirty.isRepo, true);
  assert.equal(dirty.dirty, true);
  assert.ok(dirty.untracked >= 1);

  await removeWorktree(repo, "task-alpha");
  assert.equal(fs.existsSync(wt), false);
});

test("workspace-guard rejects path/ADS/symlink escapes and supports CheckpointStore & StaleEditGuard", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-guard-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-outside-"));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  assert.throws(() => assertPathInside("foo\0bar", root), /NUL/);
  assert.throws(() => assertPathInside("C:relative.txt", root), /drive-relative/);
  assert.throws(() => assertPathInside("note.txt:Zone.Identifier", root), /alternate data stream/);
  assert.throws(() => assertPathInside("trailing-dot.", root), /trailing dot/);
  assert.throws(() => assertPathInside("../escape.txt", root), /escapes sandbox root/);

  // Symlink / Junction 逃逸拦截
  const linkPath = path.join(root, "escape-link");
  fs.symlinkSync(outside, linkPath, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => assertPathInside("escape-link/pwn.txt", root), /Symlink escapes sandbox root/);

  // CheckpointStore 创建 -> 修改 -> 列举 -> 回滚 -> 裁剪
  const fileA = path.join(root, "app.txt");
  fs.writeFileSync(fileA, "v1\n", "utf8");
  const store = new CheckpointStore({ projectRoot: root, keep: 2 });
  const cp1 = store.capture([fileA, path.join(root, "created-later.txt")], {
    id: "cp-1",
    reason: "before edit"
  });
  assert.equal(cp1.files.length, 2);

  fs.writeFileSync(fileA, "v2\n", "utf8");
  fs.writeFileSync(path.join(root, "created-later.txt"), "new\n", "utf8");
  store.capture([fileA], { id: "cp-2", reason: "second" });
  store.capture([fileA], { id: "cp-3", reason: "third" });
  assert.equal(store.list({ limit: 10 }).length, 2, "keep=2 prunes cp-1");

  // 另建 keep=10 验证 restore
  const cpRestore = store.capture([fileA, path.join(root, "transient.txt")], { id: "cp-r" });
  assert.equal(cpRestore.id, "cp-r");
  fs.writeFileSync(fileA, "mutated\n", "utf8");
  fs.writeFileSync(path.join(root, "transient.txt"), "personal\n", "utf8");
  const restored = store.restore("cp-r");
  assert.deepEqual(restored.restored, [{ relPath: "app.txt", action: "restored" }]);
  assert.deepEqual(restored.retained, ["transient.txt"]);
  assert.equal(fs.readFileSync(fileA, "utf8"), "v2\n");
  assert.equal(fs.readFileSync(path.join(root, "transient.txt"), "utf8"), "personal\n");

  // StaleEditGuard 检测外部并发改动
  const guard = new StaleEditGuard();
  guard.recordRead("app.txt", root);
  assert.equal(guard.validateBeforeEdit("edit", { path: "app.txt" }, { cwd: root }), null);
  fs.writeFileSync(fileA, "external edit\n", "utf8");
  const stale = guard.validateBeforeEdit("edit", { path: "app.txt" }, { cwd: root });
  assert.equal(stale?.code, "STALE_EDIT");
});

test("listCheckpoints and pruneCheckpoints preserve deterministic newest-first order within same millisecond", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-ckpt-seq-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fileA = path.join(root, "file.txt");
  fs.writeFileSync(fileA, "v1\n", "utf8");

  // 故意选用非字典序 ID（先 cp-z 后 cp-a），并覆写为相同 createdAt 验证由 createdSeq 决定先后
  const first = createCheckpoint({ projectRoot: root, id: "cp-z", files: [fileA], reason: "older" });
  const second = createCheckpoint({ projectRoot: root, id: "cp-a", files: [fileA], reason: "newer" });
  assert.ok(second.createdSeq > first.createdSeq);

  const sharedCreatedAt = "2026-12-03T12:00:00.000Z";
  for (const [id, seq] of [["cp-z", first.createdSeq], ["cp-a", second.createdSeq]]) {
    const metaPath = path.join(resolveProjectRuntimeDir(root, { defaultSubdir: "checkpoints" }), id, "meta.json");
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    meta.createdAt = sharedCreatedAt;
    meta.createdSeq = seq;
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n", "utf8");
  }

  const ordered = listCheckpoints({ projectRoot: root, limit: 10 });
  assert.deepEqual(ordered.map((item) => item.id), ["cp-a", "cp-z"]);

  // 同毫秒场景下 pruneCheckpoints 必须保留最新的 cp-a、裁剪更旧的 cp-z
  const pruned = pruneCheckpoints({ projectRoot: root, keep: 1 });
  assert.equal(pruned.removed, 1);
  assert.deepEqual(listCheckpoints({ projectRoot: root, limit: 10 }).map((item) => item.id), ["cp-a"]);

  // 兼容无 createdSeq 的历史格式 meta.json：同毫秒平手时按 id 降序兜底
  const legacyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-ckpt-legacy-"));
  t.after(() => fs.rmSync(legacyRoot, { recursive: true, force: true }));
  for (const id of ["cp-1", "cp-2"]) {
    const chkDir = path.join(legacyRoot, ".pi", "runtime", "checkpoints", id);
    fs.mkdirSync(chkDir, { recursive: true });
    fs.writeFileSync(
      path.join(chkDir, "meta.json"),
      JSON.stringify({ id, createdAt: sharedCreatedAt, files: [] }, null, 2) + "\n",
      "utf8"
    );
  }
  const legacyOrdered = listCheckpoints({ projectRoot: legacyRoot, limit: 10 });
  assert.deepEqual(legacyOrdered.map((item) => item.id), ["cp-2", "cp-1"]);
});

test("native-accelerator falls back cleanly to pure Node when Rust binary is absent", async () => {
  const res = resolveNativeAccelerator({
    repoRoot: os.tmpdir(),
    explicitPath: path.join(os.tmpdir(), "nonexistent-equaxis-native.exe"),
    env: {}
  });
  assert.equal(res.available, false);
  assert.equal(res.profile, "missing");

  const acc = createSandboxAccelerator({
    repoRoot: os.tmpdir(),
    explicitPath: path.join(os.tmpdir(), "nonexistent-equaxis-native.exe"),
    env: {}
  });
  assert.equal(acc.mode, "node");
  const health = await acc.health();
  assert.equal(health.ok, true);
  assert.equal(health.mode, "node");
  assert.equal(health.accelerated, false);
});

test("NetworkFilterProxy blocks IPv6 transition/4in6 SSRF variants, matches [ipv6]:port, and rejects https absolute URLs", async (t) => {
  // 完整 8 组 IPv6 回环、4in6、NAT64、6to4、Teredo、site-local 与文档段拦截
  assert.equal(isLoopbackIp("0:0:0:0:0:0:0:1"), true);
  assert.equal(isLoopbackIp("::ffff:7f00:1"), true);
  assert.equal(isLoopbackIp("::127.0.0.1"), true);
  assert.equal(isLoopbackIp("::ffff:0:127.0.0.1"), true);

  for (const reservedIp of [
    "0:0:0:0:0:0:0:1",
    "::127.0.0.1",
    "::ffff:0:127.0.0.1",
    "0:0:0:0:0:ffff:169.254.169.254",
    "64:ff9b::169.254.169.254",
    "2002:a9fe:a9fe::",
    "2001::1",
    "fec0::1",
    "2001:0db8::1",
    "fe80::1%eth0"
  ]) {
    assert.equal(isPrivateOrReservedIp(reservedIp), true, `expected blocked IPv6 SSRF: ${reservedIp}`);
  }
  assert.equal(isPrivateOrReservedIp("::ffff:93.184.216.34"), false);
  assert.equal(isPrivateOrReservedIp("2606:4700:4700::1111"), false);

  assert.equal(matchAllowedHost("::1", 8080, ["[::1]:8080"]), true);
  assert.equal(matchAllowedHost("::1", 9090, ["[::1]:8080"]), false);
  assert.equal(matchAllowedHost("2606:4700:4700:0:0:0:0:1111", 443, ["[2606:4700:4700::1111]:443"]), true);

  const proxy = createNetworkFilterProxy({
    policy: "allowlist",
    allowedHosts: ["v6meta.test", "ok.example"],
    allowLoopback: false,
    lookupImpl: async (hostname) => {
      if (hostname === "v6meta.test") return [{ address: "64:ff9b::169.254.169.254", family: 6 }];
      return [{ address: "93.184.216.34", family: 4 }];
    }
  });
  const addr = await proxy.start();
  t.after(() => proxy.close());

  const reqProxy = (targetUrl) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: addr.host, port: addr.port, method: "GET", path: targetUrl }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => { body += c; });
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
      });
      req.on("error", reject);
      req.end();
    });

  const nat64Res = await reqProxy("http://v6meta.test/latest/meta-data/");
  assert.equal(nat64Res.status, 403);
  assert.equal(nat64Res.headers["x-equaxis-sandbox-deny"], "PRIVATE_IP_BLOCKED");

  const httpsForwardRes = await reqProxy("https://ok.example/secret");
  assert.equal(httpsForwardRes.status, 400);
});

test("assertPathInside blocks dangling symlinks escaping sandbox root", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-dangling-sbx-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-dangling-ext-"));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  const missingOutsideDir = path.join(outside, "nonexistent-dir");
  const danglingLink = path.join(root, "dangling-link");
  fs.symlinkSync(missingOutsideDir, danglingLink, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => assertPathInside("dangling-link/pwn.txt", root), /Symlink escapes sandbox root/);
  assert.throws(() => assertPathInside("dangling-link", root), /Symlink escapes sandbox root/);
});

test("5-tier sandbox hardening: honest Windows/SSH probes, fail-closed denials, wildcard protected targets, bwrap/container/worktree", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-hardened-tiers-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "certs"), { recursive: true });
  fs.writeFileSync(path.join(root, ".env"), "SECRET=1\n", "utf8");
  fs.writeFileSync(path.join(root, "certs", "priv.key"), "KEY\n", "utf8");

  // 1. Windows 无原生二进制时 probe.available=false，executeInSandbox 明确退回 host/fallbackUsed=true
  const winMissingProbe = await probeSandboxEnvironments({
    platform: "win32",
    repoRoot: os.tmpdir(),
    nativeBinaryPath: path.join(os.tmpdir(), "absent-equaxis-native.exe"),
    existsSyncImpl: () => false,
    execFileImpl: (_cmd, _args, _opts, cb) => cb(new Error("missing"), "", "")
  });
  assert.equal(winMissingProbe.byTier["os-sandbox"].available, false);
  assert.equal(winMissingProbe.byTier["os-sandbox"].kernelIsolated, false);

  const fallbackRes = await executeInSandbox(
    createSandboxSpec({ cwd: root, projectRoot: root, tier: "os-sandbox", network: "none", fallbackAllowed: true }),
    {
      platform: "win32",
      probe: winMissingProbe,
      command: process.execPath,
      args: ["-e", "console.log('ok')"]
    }
  );
  assert.equal(fallbackRes.effectiveTier, "host");
  assert.equal(fallbackRes.fallbackUsed, true);
  assert.equal(fallbackRes.kernelIsolated, false);

  await assert.rejects(
    () =>
      executeInSandbox(
        createSandboxSpec({ cwd: root, projectRoot: root, tier: "os-sandbox", fallbackAllowed: false }),
        { platform: "win32", probe: winMissingProbe, command: "node", args: ["-v"] }
      ),
    /unavailable/
  );

  // 2. SSH 恒报 kernelIsolated=false，rawCommand 使用子 shell 包裹防 `;` 逃出 cd
  const sshProbe = await probeSshBackend({
    platform: "linux",
    execFileImpl: (cmd, _args, _opts, cb) => {
      if (cmd === "which") cb(null, "/usr/bin/ssh\n", "");
      else cb(null, "", "OpenSSH_9.0\n");
    }
  });
  assert.equal(sshProbe.available, true);
  assert.equal(sshProbe.kernelIsolated, false);

  const sshSpec = createSandboxSpec({ cwd: root, projectRoot: root, tier: "ssh", network: "full", ssh: { host: "dev" } });
  const sshInv = buildSshInvocation(sshSpec, "pwd; id", [], { platform: "linux", rawCommand: true });
  assert.match(sshInv.args[sshInv.args.length - 1], /\( pwd; id/);

  // 3. bwrap 包含 --unshare-pid、剥离 auth.json、展开 *.key 并以 /dev/null 遮蔽敏感文件
  const homeDir = path.join(root, "home");
  fs.mkdirSync(homeDir, { recursive: true });
  const sbxSpec = createSandboxSpec({
    cwd: root,
    projectRoot: root,
    tier: "os-sandbox",
    writablePaths: [root],
    protectedPaths: [".env", "*.key"],
    network: "allowlist",
    allowedHosts: ["registry.npmjs.org"],
    homeDir,
    envPolicy: { scrub: true, allowlist: [], extra: { MY_OK: "1", OPENAI_API_KEY: "secret" } }
  });
  const bwrapInv = buildLinuxBwrapInvocation(sbxSpec, "node", ["-v"], { hostHome: "/home/user", proxyPort: 45678 });
  assert.equal(bwrapInv.args.includes("--unshare-pid"), true);
  assert.equal(bwrapInv.args.some((a) => a.includes("auth.json")), false);
  const devNullIdx = bwrapInv.args.indexOf("/dev/null");
  assert.ok(devNullIdx !== -1, "sensitive .env/*.key files must be masked via /dev/null");

  // 4. Container 对存在受保护文件叠加 :ro、禁止暴露 secrets 在 argv、拒绝危险挂载
  const containerInv = buildContainerInvocation(sbxSpec, "node", ["-v"], { proxyPort: 45678 });
  assert.ok(containerInv.args.some((a) => a.endsWith(":ro") && a.includes("priv.key")));
  assert.equal(containerInv.args.some((a) => a.includes("OPENAI_API_KEY")), false);
  assert.throws(
    () =>
      buildContainerInvocation(
        createSandboxSpec({ cwd: "/", projectRoot: "/", tier: "container", writablePaths: ["/"] })
      ),
    /Unsafe container/
  );

  // 5. classifySandboxDenial 拒绝盲提权至 network=full / private IP / host
  const netNoHost = classifySandboxDenial({
    exitCode: 1,
    stderr: "connect ENETUNREACH",
    spec: createSandboxSpec({ cwd: root, projectRoot: root, tier: "os-sandbox", network: "none" }),
    command: "custom-bin"
  });
  assert.equal(netNoHost?.escalatable, false);
  assert.equal(netNoHost?.suggestedSpec, null);

  const netPrivateIp = classifySandboxDenial({
    exitCode: 1,
    stderr: "connect ENETUNREACH",
    spec: createSandboxSpec({ cwd: root, projectRoot: root, tier: "os-sandbox", network: "none" }),
    command: "curl http://169.254.169.254/latest"
  });
  assert.equal(netPrivateIp?.escalatable, false);
  assert.equal(netPrivateIp?.suggestedSpec, null);

  const containerFsDenial = classifySandboxDenial({
    exitCode: 1,
    stderr: "open '/etc/shadow': Permission denied",
    spec: createSandboxSpec({ cwd: root, projectRoot: root, tier: "container", network: "none" })
  });
  assert.equal(containerFsDenial?.escalatable, false);
  assert.equal(containerFsDenial?.suggestedSpec, null);

  // 6. worktree 拒绝 `-` 开头分支名注入并支持 .worktreeinclude 通配符
  await assert.rejects(
    () => createWorktree(root, "bad-wt", { branch: "-c core.fsmonitor=evil", execImpl: () => { throw new Error("must not invoke git"); } }),
    /Invalid or unsafe git branch name/
  );

  const wtTarget = path.join(root, ".pi", "runtime", "worktrees", "glob-wt");
  fs.mkdirSync(wtTarget, { recursive: true });
  fs.writeFileSync(path.join(root, ".worktreeinclude"), "*.key\n.env\n!certs/skip.key\n", "utf8");
  fs.writeFileSync(path.join(root, "certs", "skip.key"), "SKIP\n", "utf8");
  const copied = syncWorktreeIncludes(root, wtTarget);
  assert.ok(copied.includes("certs/priv.key"));
  assert.ok(copied.includes(".env"));
  assert.equal(copied.includes("certs/skip.key"), false);
});

test("sandbox extension consumes EQUAXIS_DESKTOP_EXECUTION_ENV=ssh/cloud and fails closed on invalid sshHost", async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sbx-exec-env-"));
  const prevHome = process.env.EQUAXIS_HOME;
  const prevExecEnv = process.env.EQUAXIS_DESKTOP_EXECUTION_ENV;
  const prevSshHost = process.env.EQUAXIS_DESKTOP_SSH_HOST;
  const prevCwd = process.cwd();

  fs.mkdirSync(path.join(ws, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, ".pi", "equaxis.json"),
    JSON.stringify({
      sandbox: {
        enabled: true,
        defaultTier: "host",
        fallbackAllowed: true,
        network: { policy: "none", allowedHosts: [] },
        ssh: { host: "fallback-cfg-host", connectTimeoutSec: 1 },
        container: { image: "nonexistent-equaxis-check:0" }
      }
    }),
    "utf8"
  );
  process.env.EQUAXIS_HOME = path.join(ws, ".equaxis-home");
  process.chdir(ws);
  trustWorkspace(ws, { homeDir: process.env.EQUAXIS_HOME });

  let sbxExt;
  let activeCtx = { cwd: ws, hasUI: false };
  t.after(async () => {
    for (const h of sbxExt?.handlers?.get("session_shutdown") ?? []) {
      await h({}, activeCtx);
    }
    process.chdir(prevCwd);
    await resetTelemetryHubs();
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    if (prevExecEnv === undefined) delete process.env.EQUAXIS_DESKTOP_EXECUTION_ENV;
    else process.env.EQUAXIS_DESKTOP_EXECUTION_ENV = prevExecEnv;
    if (prevSshHost === undefined) delete process.env.EQUAXIS_DESKTOP_SSH_HOST;
    else process.env.EQUAXIS_DESKTOP_SSH_HOST = prevSshHost;
    fs.rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "sandbox.ts")],
    ws,
    path.join(ws, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  sbxExt = loaded.extensions.find((e) => path.basename(e.path) === "sandbox.ts");
  assert.ok(sbxExt);

  const bashTool = sbxExt.tools.get("bash");
  const sandboxCmd = sbxExt.commands.get("sandbox");
  const ctx = {
    cwd: ws,
    hasUI: false,
    sessionManager: { getSessionId: () => "sbx-exec-env-sess", getBranch: () => [], getSessionFile: () => undefined },
    ui: { notify: () => {}, setStatus: () => {} }
  };
  activeCtx = ctx;
  for (const h of sbxExt.handlers.get("session_start") ?? []) await h({ reason: "startup" }, ctx);

  // 1) EQUAXIS_DESKTOP_EXECUTION_ENV=ssh 缺少或非法 sshHost 时 fail-closed（绝不回退宿主机）
  process.env.EQUAXIS_DESKTOP_EXECUTION_ENV = "ssh";
  process.env.EQUAXIS_DESKTOP_SSH_HOST = "";
  await assert.rejects(
    () => bashTool.definition.execute("tc-ssh-empty", { command: "echo hi" }, undefined, undefined, ctx),
    /Invalid or missing EQUAXIS_DESKTOP_SSH_HOST/
  );

  process.env.EQUAXIS_DESKTOP_SSH_HOST = "-oProxyCommand=calc";
  await assert.rejects(
    () => bashTool.definition.execute("tc-ssh-opt-inj", { command: "echo hi" }, undefined, undefined, ctx),
    /Invalid or missing EQUAXIS_DESKTOP_SSH_HOST/
  );

  // 2) EQUAXIS_DESKTOP_EXECUTION_ENV=cloud 强制 tier=container 且 fallbackAllowed=false（不会静默回退 host）
  process.env.EQUAXIS_DESKTOP_EXECUTION_ENV = "cloud";
  delete process.env.EQUAXIS_DESKTOP_SSH_HOST;
  await assert.rejects(
    () => bashTool.definition.execute("tc-cloud-no-fallback", { command: "echo cloud-check" }, undefined, undefined, ctx),
    (err) => !String(err).includes("cloud-check")
  );

  // 3) 手动 /sandbox tier host 覆盖优先，且 sandbox_exec trace 含 networkEnforcedByKernel / networkIsolationMode
  await sandboxCmd.handler("tier host", ctx);
  await bashTool.definition.execute("tc-host-trace", { command: "echo trace-ok" }, undefined, undefined, ctx);
  const events = getExtensionTelemetrySink("sandbox", ws)?.query() ?? [];
  const traceEvt = events.find((e) => e.event === "sandbox_exec" && String(e.data?.commandPreview ?? "").includes("trace-ok"));
  assert.ok(traceEvt);
  assert.equal(traceEvt.data.networkEnforcedByKernel, false);
  assert.equal(traceEvt.data.networkIsolationMode, "unrestricted");
});

test("cross-platform networkEnforcedByKernel/networkIsolationMode matrix and container allowHostGateway tightening", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-net-matrix-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const makeMockSpawn = () => () => {
    const child = new EventEmitter();
    child.pid = 9123;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    queueMicrotask(() => {
      child.stdout.end("ok\n");
      child.stderr.end("");
      child.emit("close", 0, null);
    });
    return child;
  };

  // Linux bwrap: none -> kernel-none (true), allowlist -> proxy-env (false), fallback host -> unrestricted (false)
  const linuxProbe = {
    platform: "linux",
    currentlySandboxed: false,
    tiers: [],
    byTier: {
      host: { tier: "host", engine: "host", available: true, kernelIsolated: false },
      "os-sandbox": { tier: "os-sandbox", engine: "bwrap", binary: "/usr/bin/bwrap", available: true, kernelIsolated: true }
    }
  };
  const bwrapNone = await executeInSandbox(
    createSandboxSpec({ cwd: root, projectRoot: root, tier: "os-sandbox", network: "none" }),
    { platform: "linux", probe: linuxProbe, spawnImpl: makeMockSpawn(), command: "echo", args: ["1"] }
  );
  assert.equal(bwrapNone.networkEnforcedByKernel, true);
  assert.equal(bwrapNone.networkIsolationMode, "kernel-none");

  const bwrapAllow = await executeInSandbox(
    createSandboxSpec({ cwd: root, projectRoot: root, tier: "os-sandbox", network: "allowlist", allowedHosts: ["example.com"] }),
    { platform: "linux", probe: linuxProbe, spawnImpl: makeMockSpawn(), command: "echo", args: ["1"] }
  );
  assert.equal(bwrapAllow.networkEnforcedByKernel, false);
  assert.equal(bwrapAllow.networkIsolationMode, "proxy-env");

  const bwrapFallback = await executeInSandbox(
    createSandboxSpec({ cwd: root, projectRoot: root, tier: "os-sandbox", network: "none", fallbackAllowed: true }),
    {
      platform: "linux",
      probe: {
        platform: "linux",
        currentlySandboxed: false,
        tiers: [],
        byTier: {
          host: { tier: "host", engine: "host", available: true, kernelIsolated: false },
          "os-sandbox": { tier: "os-sandbox", engine: "bwrap", available: false, kernelIsolated: false, detail: "no bwrap" }
        }
      },
      spawnImpl: makeMockSpawn(),
      command: "echo",
      args: ["1"]
    }
  );
  assert.equal(bwrapFallback.effectiveTier, "host");
  assert.equal(bwrapFallback.networkEnforcedByKernel, false);
  assert.equal(bwrapFallback.networkIsolationMode, "unrestricted");

  // Windows os-sandbox with network=none -> kernel does NOT drop network -> false / unrestricted
  const winProbe = {
    platform: "win32",
    currentlySandboxed: false,
    tiers: [],
    byTier: {
      host: { tier: "host", engine: "host", available: true, kernelIsolated: false },
      "os-sandbox": { tier: "os-sandbox", engine: "windows-restricted-token", binary: "equaxis-native.exe", available: true, kernelIsolated: true }
    }
  };
  const winNone = await executeInSandbox(
    createSandboxSpec({ cwd: root, projectRoot: root, tier: "os-sandbox", network: "none" }),
    { platform: "win32", probe: winProbe, spawnImpl: makeMockSpawn(), command: "echo", args: ["1"] }
  );
  assert.equal(winNone.networkEnforcedByKernel, false);
  assert.equal(winNone.networkIsolationMode, "unrestricted");

  // Container: none -> kernel-none (true), allowlist -> proxy-env (false)
  const containerProbe = {
    platform: "linux",
    currentlySandboxed: false,
    tiers: [],
    byTier: {
      host: { tier: "host", engine: "host", available: true, kernelIsolated: false },
      container: { tier: "container", engine: "docker", binary: "/usr/bin/docker", available: true, kernelIsolated: true }
    }
  };
  const ctrNone = await executeInSandbox(
    createSandboxSpec({ cwd: root, projectRoot: root, tier: "container", network: "none" }),
    { platform: "linux", probe: containerProbe, spawnImpl: makeMockSpawn(), command: "echo", args: ["1"] }
  );
  assert.equal(ctrNone.networkEnforcedByKernel, true);
  assert.equal(ctrNone.networkIsolationMode, "kernel-none");

  const ctrAllow = await executeInSandbox(
    createSandboxSpec({ cwd: root, projectRoot: root, tier: "container", network: "allowlist", allowedHosts: ["example.com"] }),
    { platform: "linux", probe: containerProbe, spawnImpl: makeMockSpawn(), command: "echo", args: ["1"] }
  );
  assert.equal(ctrAllow.networkEnforcedByKernel, false);
  assert.equal(ctrAllow.networkIsolationMode, "proxy-env");

  // macOS seatbelt none vs allowlist metadata check
  const macSpecNone = createSandboxSpec({ cwd: root, projectRoot: root, tier: "os-sandbox", network: "none" });
  assert.deepEqual(resolveNetworkIsolationMetadata({ spec: macSpecNone, backend: "seatbelt" }), {
    networkEnforcedByKernel: true,
    networkIsolationMode: "kernel-none"
  });
  const macAllowInv = buildMacosSeatbeltInvocation(
    createSandboxSpec({ cwd: root, projectRoot: root, tier: "os-sandbox", network: "allowlist" }),
    "echo",
    ["1"],
    { proxyPort: 45123 }
  );
  assert.equal(macAllowInv.networkEnforcedByKernel, false);
  assert.equal(macAllowInv.networkIsolationMode, "proxy-env");

  // Container allowHostGateway tighten in protocol/sandbox-spec, os-backends.mjs & container-session.mjs
  const specGatewayDisabled = createSandboxSpec({
    cwd: root,
    projectRoot: root,
    tier: "container",
    network: "allowlist",
    container: { reuseSession: true, allowHostGateway: false }
  });
  assert.equal(specGatewayDisabled.container?.allowHostGateway, false);
  const noGatewayInv = buildContainerInvocation(specGatewayDisabled, "node", ["-v"], { proxyPort: 45678 });
  assert.equal(noGatewayInv.args.includes("--add-host=host.docker.internal:host-gateway"), false);

  const noPortInv = buildContainerInvocation(
    createSandboxSpec({ cwd: root, projectRoot: root, tier: "container", network: "allowlist" }),
    "node",
    ["-v"],
    { proxyPort: null }
  );
  assert.equal(noPortInv.args.includes("--add-host=host.docker.internal:host-gateway"), false);

  const daemonCalls = [];
  const ctrSessNoGw = createContainerSession({
    spec: specGatewayDisabled,
    proxyPort: 45678,
    execFileImpl: (_bin, args, _opts, cb) => {
      daemonCalls.push(args);
      cb(null, "cid-123\n", "");
    },
    spawnImpl: makeMockSpawn()
  });
  const sessRes = await ctrSessNoGw.exec("echo", ["hi"]);
  assert.equal(daemonCalls[0].includes("--add-host=host.docker.internal:host-gateway"), false);
  assert.equal(sessRes.networkEnforcedByKernel, false);
  assert.equal(sessRes.networkIsolationMode, "proxy-env");
  await ctrSessNoGw.dispose();
});

test("isMsysBashShell and wrapCommandForWindowsSandboxPowerShell handle Windows os-sandbox routing", () => {
  assert.equal(isMsysBashShell({ shell: "C:\\Program Files\\Git\\bin\\bash.exe", kind: "bash" }), true);
  assert.equal(isMsysBashShell({ shell: "C:/msys64/usr/bin/bash.exe", kind: "sh" }), true);
  assert.equal(isMsysBashShell({ shell: "C:\\Windows\\System32\\bash.exe", kind: "sh" }), false);
  assert.equal(
    isMsysBashShell({
      shell: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      kind: "powershell"
    }),
    false
  );

  const wrapped = wrapCommandForWindowsSandboxPowerShell("ls -la");
  assert.match(wrapped, /OutputEncoding = \[System\.Text\.Encoding\]::UTF8/);
  assert.match(wrapped, /Remove-Item Alias:ls/);
  assert.match(wrapped, /function ls \{/);
  assert.equal(wrapped.endsWith("\nls -la"), true);
});

test(
  "Windows createPiBashOperations routes MSYS Git Bash to PowerShell under os-sandbox and skips heavy node_modules / executables",
  {
    skip:
      process.platform !== "win32" ||
      (!process.env.EQUAXIS_REQUIRE_NATIVE_SANDBOX && !resolveNativeAccelerator({ repoRoot }).available
        ? "equaxis-native.exe not built"
        : false)
  },
  async (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-win-ps-route-"));
    const ws = path.join(base, "ws");
    const outside = path.join(base, "outside");
    const nm = path.join(ws, "node_modules");
    const binDir = path.join(ws, "bin");
    fs.mkdirSync(nm, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    for (let i = 0; i < 600; i += 1) {
      fs.writeFileSync(path.join(nm, `dep_${i}.js`), "module.exports = 1;\n", "utf8");
    }
    const fakeExe = path.join(binDir, "tool.exe");
    fs.writeFileSync(fakeExe, "MZ", "utf8");
    const envPath = path.join(ws, ".env");
    fs.writeFileSync(envPath, "API_KEY=keep\n", "utf8");
    fs.writeFileSync(path.join(ws, "sample.txt"), "hello\n", "utf8");
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));

    const session = createSandboxSession({ platform: "win32", repoRoot });
    t.after(() => session.dispose());

    const ops = session.createPiBashOperations({
      resolveSpec: (cwd) =>
        createSandboxSpec({
          cwd,
          projectRoot: ws,
          tier: "os-sandbox",
          writablePaths: [ws],
          protectedPaths: [".env", ".git/"],
          network: "full",
          timeoutMs: 30_000
        }),
      resolveShell: () => ({ shell: "C:\\Program Files\\Git\\bin\\bash.exe", args: ["-c"], kind: "bash" })
    });

    const outChunks = [];
    const t0 = Date.now();
    const resOk = await ops.exec("ls -la; Set-Content -Path 'created.txt' -Value 'ok' -NoNewline", ws, {
      onData: (b) => outChunks.push(b)
    });
    const elapsedMs = Date.now() - t0;
    const output = Buffer.concat(outChunks).toString("utf8");

    assert.equal(resOk.exitCode, 0, `output=${output}`);
    assert.ok(elapsedMs < 30_000, `expected <30000ms on large repo, took ${elapsedMs}ms`);
    assert.match(output, /sample\.txt/);
    assert.equal(fs.readFileSync(path.join(ws, "created.txt"), "utf8"), "ok");

    // 尝试写工作区外 -> 被拦截
    await ops.exec("Set-Content -Path '..\\outside\\leak.txt' -Value 'leak'", ws, {});
    assert.equal(fs.existsSync(path.join(outside, "leak.txt")), false);

    // 尝试覆写受保护 .env -> 被拦截
    await ops.exec("Set-Content -Path '.env' -Value 'HACK'", ws, {});
    assert.equal(fs.readFileSync(envPath, "utf8"), "API_KEY=keep\n");

    const exeIcacls = execFileSync("icacls", [fakeExe], { encoding: "utf8" });
    assert.equal(exeIcacls.includes("Low Mandatory Level"), false);
    const nmIcacls = execFileSync("icacls", [path.join(nm, "dep_0.js")], { encoding: "utf8" });
    assert.equal(nmIcacls.includes("Low Mandatory Level"), false);
  }
);

test("Windows AppContainer protocol, metadata, RPC marshaling, fallback honesty, and denial classification", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-win-ac-mock-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.equal(ISOLATED_SANDBOX_BACKENDS.includes("windows-appcontainer"), true);

  const acSpec = createSandboxSpec({
    cwd: root,
    projectRoot: root,
    tier: "os-sandbox",
    writablePaths: [root],
    readOnlyPaths: [root],
    protectedPaths: [".env"],
    network: "none",
    windowsSandbox: { mode: "appcontainer" }
  });
  assert.equal(acSpec.windowsSandbox.mode, "appcontainer");
  assert.equal(validateSandboxSpec(acSpec).ok, true);

  // 1. resolveNetworkIsolationMetadata & buildWindowsRestrictedInvocation 诚实语义
  assert.deepEqual(resolveNetworkIsolationMetadata({ spec: acSpec, backend: "windows-appcontainer" }), {
    networkEnforcedByKernel: true,
    networkIsolationMode: "kernel-none"
  });
  assert.deepEqual(
    resolveNetworkIsolationMetadata({
      spec: acSpec,
      backend: "windows-restricted",
      windowsNetworkIsolated: true
    }),
    {
      networkEnforcedByKernel: true,
      networkIsolationMode: "kernel-none"
    }
  );
  assert.deepEqual(resolveNetworkIsolationMetadata({ spec: acSpec, backend: "windows-restricted" }), {
    networkEnforcedByKernel: false,
    networkIsolationMode: "unrestricted"
  });
  assert.deepEqual(
    resolveNetworkIsolationMetadata({ spec: acSpec, backend: "windows-appcontainer", fallbackUsed: true }),
    {
      networkEnforcedByKernel: false,
      networkIsolationMode: "unrestricted"
    }
  );

  const allowSpec = createSandboxSpec({ cwd: root, projectRoot: root, tier: "os-sandbox", network: "allowlist" });
  assert.deepEqual(
    resolveNetworkIsolationMetadata({ spec: allowSpec, backend: "windows-appcontainer", proxyPort: 45123 }),
    {
      networkEnforcedByKernel: false,
      networkIsolationMode: "proxy-env"
    }
  );

  const acInv = buildWindowsRestrictedInvocation(acSpec, "powershell.exe", ["-NoProfile"], {
    windowsNetworkIsolated: true
  });
  assert.equal(acInv.networkEnforcedByKernel, true);
  assert.equal(acInv.networkIsolationMode, "kernel-none");
  assert.equal(acInv.env.EQUAXIS_SANDBOX_TIER, "windows-appcontainer");

  const rtInv = buildWindowsRestrictedInvocation(acSpec, "powershell.exe", ["-NoProfile"], {
    engine: "windows-restricted-token"
  });
  assert.equal(rtInv.networkEnforcedByKernel, false);
  assert.equal(rtInv.networkIsolationMode, "unrestricted");

  // 2. probeWindowsNativeSandbox / probeSandboxEnvironments 透传 appContainer 与 networkIsolation
  const makeMockNativeSpawn = (rpcHandler) => () => {
    const child = new EventEmitter();
    child.pid = 9901;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = {
      destroyed: false,
      write(chunk) {
        for (const line of String(chunk).split(/\r?\n/)) {
          if (!line.trim()) continue;
          const req = JSON.parse(line);
          if (req.method === "sandbox.kill") continue;
          const res = rpcHandler(req);
          queueMicrotask(() => {
            child.stdout.write(JSON.stringify({ id: req.id, ok: true, result: res }) + "\n");
          });
        }
      },
      end() {}
    };
    return child;
  };

  const mockProbe = await probeWindowsNativeSandbox({
    platform: "win32",
    explicitPath: path.join(root, "fake-equaxis-native.exe"),
    existsSyncImpl: () => true,
    spawnImpl: makeMockNativeSpawn(() => ({
      supported: true,
      kernelIsolated: true,
      restrictedToken: true,
      aclIsolation: true,
      jobObject: true,
      appContainer: true,
      networkIsolation: true,
      engine: "windows-restricted-token",
      elevatedUser: "equaxis-sandbox",
      elevatedUserReady: false,
      detail: "AppContainer ready"
    }))
  });
  assert.equal(mockProbe.available, true);
  assert.equal(mockProbe.appContainer, true);
  assert.equal(mockProbe.networkIsolation, true);

  const fullMockProbe = await probeSandboxEnvironments({
    platform: "win32",
    nativeBinaryPath: path.join(root, "fake-equaxis-native.exe"),
    existsSyncImpl: () => true,
    execFileImpl: (_cmd, _args, _opts, cb) => cb(new Error("skip"), "", ""),
    spawnImpl: makeMockNativeSpawn(() => ({
      supported: true,
      kernelIsolated: true,
      restrictedToken: true,
      aclIsolation: true,
      jobObject: true,
      appContainer: true,
      networkIsolation: true,
      engine: "windows-restricted-token",
      detail: "AppContainer ready"
    }))
  });
  assert.equal(fullMockProbe.byTier["os-sandbox"].appContainer, true);
  assert.equal(fullMockProbe.byTier["os-sandbox"].networkIsolation, true);

  // 3. execInWindowsNativeSandbox 传递 networkMode 并诚实透传内核断网或回退结果
  let capturedParams = null;
  const acExecRes = await execInWindowsNativeSandbox(acSpec, "cmd.exe", ["/C", "echo ok"], {
    binaryPath: path.join(root, "fake-equaxis-native.exe"),
    spawnImpl: makeMockNativeSpawn((req) => {
      capturedParams = req.params;
      return {
        runId: req.params.runId,
        exitCode: 0,
        stdout: "ok\n",
        stderr: "",
        timedOut: false,
        aborted: false,
        durationMs: 12,
        engine: "windows-appcontainer",
        kernelIsolated: true,
        networkEnforcedByKernel: true,
        networkIsolationMode: "kernel-none",
        aclCleaned: true
      };
    })
  });
  assert.equal(capturedParams.networkMode, "none");
  assert.equal(capturedParams.windowsMode, "appcontainer");
  assert.deepEqual(capturedParams.readOnlyPaths, [root]);
  assert.equal(acExecRes.engine, "windows-appcontainer");
  assert.equal(acExecRes.networkEnforcedByKernel, true);
  assert.equal(acExecRes.networkIsolationMode, "kernel-none");
  assert.equal(acExecRes.fallbackReason, null);

  const rtFallbackExecRes = await execInWindowsNativeSandbox(acSpec, "node.exe", ["-v"], {
    binaryPath: path.join(root, "fake-equaxis-native.exe"),
    spawnImpl: makeMockNativeSpawn((req) => ({
      runId: req.params.runId,
      exitCode: 0,
      stdout: "v24\n",
      stderr: "",
      timedOut: false,
      aborted: false,
      durationMs: 8,
      engine: "windows-restricted-token",
      kernelIsolated: true,
      networkEnforcedByKernel: false,
      networkIsolationMode: "unrestricted",
      fallbackReason: "CreateFileW(C:\\Program Files\\nodejs\\node.exe) for security update failed (win32=5)",
      aclCleaned: true
    }))
  });
  assert.equal(rtFallbackExecRes.engine, "windows-restricted-token");
  assert.equal(rtFallbackExecRes.networkEnforcedByKernel, false);
  assert.equal(rtFallbackExecRes.networkIsolationMode, "unrestricted");
  assert.equal(
    rtFallbackExecRes.fallbackReason,
    "CreateFileW(C:\\Program Files\\nodejs\\node.exe) for security update failed (win32=5)"
  );

  // Also tolerate snake_case fallback_reason from raw/legacy payloads and normalize blank strings to null
  const rtSnakeFallbackRes = await execInWindowsNativeSandbox(acSpec, "node.exe", ["-v"], {
    binaryPath: path.join(root, "fake-equaxis-native.exe"),
    spawnImpl: makeMockNativeSpawn((req) => ({
      runId: req.params.runId,
      exitCode: 0,
      stdout: "v24\n",
      stderr: "",
      timedOut: false,
      aborted: false,
      durationMs: 5,
      engine: "windows-restricted-token",
      kernelIsolated: true,
      networkEnforcedByKernel: false,
      networkIsolationMode: "unrestricted",
      fallbackReason: "   ",
      fallback_reason: "AppContainer executable ACL missing ALL APPLICATION PACKAGES:(RX)",
      aclCleaned: true
    }))
  });
  assert.equal(
    rtSnakeFallbackRes.fallbackReason,
    "AppContainer executable ACL missing ALL APPLICATION PACKAGES:(RX)"
  );

  const blankFallbackRes = await execInWindowsNativeSandbox(acSpec, "cmd.exe", ["/C", "echo ok"], {
    binaryPath: path.join(root, "fake-equaxis-native.exe"),
    spawnImpl: makeMockNativeSpawn((req) => ({
      runId: req.params.runId,
      exitCode: 0,
      stdout: "ok\n",
      stderr: "",
      timedOut: false,
      aborted: false,
      durationMs: 4,
      engine: "windows-appcontainer",
      kernelIsolated: true,
      networkEnforcedByKernel: true,
      networkIsolationMode: "kernel-none",
      fallbackReason: "   ",
      aclCleaned: true
    }))
  });
  assert.equal(blankFallbackRes.fallbackReason, null);

  const abortedCtrl = new AbortController();
  abortedCtrl.abort();
  const abortedNativeRes = await execInWindowsNativeSandbox(acSpec, "cmd.exe", ["/C", "echo ok"], {
    binaryPath: path.join(root, "fake-equaxis-native.exe"),
    signal: abortedCtrl.signal
  });
  assert.equal(abortedNativeRes.aborted, true);
  assert.equal(abortedNativeRes.fallbackReason, null);

  // 3b. executeInSandbox 透传 runOutcome.fallbackReason 并同步置位 fallbackUsed=true（无回退时保持 false）
  const ctrMockProbe = {
    platform: "linux",
    currentlySandboxed: false,
    tiers: [],
    byTier: {
      host: { tier: "host", engine: "host", available: true, kernelIsolated: false },
      container: { tier: "container", engine: "docker", binary: "/usr/bin/docker", available: true, kernelIsolated: true }
    }
  };
  const ctrSpec = createSandboxSpec({ cwd: root, projectRoot: root, tier: "container", network: "none" });
  const forwardedFallbackRes = await executeInSandbox(ctrSpec, {
    platform: "linux",
    probe: ctrMockProbe,
    command: "echo",
    args: ["ok"],
    containerSession: {
      exec: async () => ({
        exitCode: 0,
        stdout: "ok\n",
        stderr: "",
        timedOut: false,
        aborted: false,
        durationMs: 3,
        engine: "windows-restricted-token",
        kernelIsolated: true,
        networkEnforcedByKernel: false,
        networkIsolationMode: "unrestricted",
        fallbackReason: "  AppContainer fallback: win32=5  "
      })
    }
  });
  assert.equal(forwardedFallbackRes.fallbackUsed, true);
  assert.equal(forwardedFallbackRes.fallbackReason, "AppContainer fallback: win32=5");

  const forwardedNoFallbackRes = await executeInSandbox(ctrSpec, {
    platform: "linux",
    probe: ctrMockProbe,
    command: "echo",
    args: ["ok"],
    containerSession: {
      exec: async () => ({
        exitCode: 0,
        stdout: "ok\n",
        stderr: "",
        timedOut: false,
        aborted: false,
        durationMs: 2,
        engine: "windows-appcontainer",
        kernelIsolated: true,
        networkEnforcedByKernel: true,
        networkIsolationMode: "kernel-none",
        fallbackReason: null
      })
    }
  });
  assert.equal(forwardedNoFallbackRes.fallbackUsed, false);
  assert.equal(forwardedNoFallbackRes.fallbackReason, undefined);

  // 4. executeInSandbox 使用自定义 spawnImpl 时未走原生内核隔离，不得虚标 networkEnforcedByKernel
  const customSpawn = () => {
    const child = new EventEmitter();
    child.pid = 9902;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    queueMicrotask(() => {
      child.stdout.end("ok");
      child.stderr.end("");
      child.emit("close", 0, null);
    });
    return child;
  };
  const nonNativeRes = await executeInSandbox(acSpec, {
    platform: "win32",
    probe: fullMockProbe,
    spawnImpl: customSpawn,
    command: "echo",
    args: ["ok"]
  });
  assert.equal(nonNativeRes.kernelIsolated, false);
  assert.equal(nonNativeRes.networkEnforcedByKernel, false);
  assert.equal(nonNativeRes.networkIsolationMode, "unrestricted");

  // 5. classifySandboxDenial 识别 Windows AppContainer WSAEACCES 内核断网报错
  const acNetDenial = classifySandboxDenial({
    exitCode: 1,
    stderr: "An attempt was made to access a socket in a way forbidden by its access permissions (WSAEACCES)",
    spec: acSpec,
    command: "curl https://example.com"
  });
  assert.equal(acNetDenial?.kind, "network");
  assert.equal(acNetDenial?.escalatable, true);
  assert.equal(acNetDenial?.suggestedSpec?.network, "allowlist");
  assert.deepEqual(acNetDenial?.suggestedSpec?.allowedHosts, ["example.com"]);
});

test(
  "Windows live native AppContainer network=none enforces workspace ACL and blocks loopback/external TCP",
  {
    skip:
      process.platform !== "win32" ||
      (!process.env.EQUAXIS_REQUIRE_NATIVE_SANDBOX && !resolveNativeAccelerator({ repoRoot }).available
        ? "equaxis-native.exe not built (set EQUAXIS_REQUIRE_NATIVE_SANDBOX=1 to require)"
        : false)
  },
  async (t) => {
    const probe = await probeSandboxEnvironments({ repoRoot });
    const osTier = probe.byTier["os-sandbox"];
    assert.equal(osTier.available, true);
    assert.equal(osTier.kernelIsolated, true);
    if (!osTier.appContainer) {
      t.skip("Windows AppContainer policy unavailable on this host");
      return;
    }
    assert.equal(osTier.networkIsolation, true);

    const base = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-win-ac-live-"));
    const ws = path.join(base, "ws");
    const outside = path.join(base, "outside");
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const envPath = path.join(ws, ".env");
    fs.writeFileSync(envPath, "TOKEN=secret\n", "utf8");
    t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

    let acceptedCount = 0;
    const server = net.createServer((socket) => {
      acceptedCount += 1;
      socket.on("error", () => {});
      let responded = false;
      socket.on("data", () => {
        if (responded) return;
        responded = true;
        socket.end("HTTP/1.1 200 OK\r\nContent-Length: 11\r\nConnection: close\r\n\r\nFULL_NET_OK");
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }));
    const port = server.address().port;

    const noneSpec = createSandboxSpec({
      cwd: ws,
      projectRoot: ws,
      tier: "os-sandbox",
      writablePaths: [ws],
      protectedPaths: [".env", ".git/"],
      network: "none",
      timeoutMs: 45_000
    });

    // 1. 工作区读写 + 真实启用 windows-appcontainer 与 kernel-none
    const writeRes = await executeInSandbox(noneSpec, {
      repoRoot,
      command: "cmd.exe",
      args: ["/C", "echo ac-live-ok>ac-live.txt && type ac-live.txt"]
    });
    assert.equal(writeRes.exitCode, 0, `stderr=${writeRes.stderr}`);
    assert.equal(writeRes.engine, "windows-appcontainer");
    assert.equal(writeRes.kernelIsolated, true);
    assert.equal(writeRes.networkEnforcedByKernel, true);
    assert.equal(writeRes.networkIsolationMode, "kernel-none");
    assert.equal(fs.readFileSync(path.join(ws, "ac-live.txt"), "utf8").trim(), "ac-live-ok");

    // 2. 越权写工作区外及 .env 被内核拒绝
    const outRes = await executeInSandbox(noneSpec, {
      repoRoot,
      command: "cmd.exe",
      args: ["/C", "echo leak>..\\outside\\ac-leak.txt"]
    });
    assert.notEqual(outRes.exitCode, 0);
    assert.equal(outRes.engine, "windows-appcontainer");
    assert.equal(outRes.networkEnforcedByKernel, true);
    assert.equal(fs.existsSync(path.join(outside, "ac-leak.txt")), false);

    const envRes = await executeInSandbox(noneSpec, {
      repoRoot,
      command: "cmd.exe",
      args: ["/C", "echo hack>.env"]
    });
    assert.notEqual(envRes.exitCode, 0);
    assert.equal(envRes.engine, "windows-appcontainer");
    assert.equal(envRes.networkEnforcedByKernel, true);
    assert.equal(fs.readFileSync(envPath, "utf8"), "TOKEN=secret\n");

    // 3. 子进程 TCP 连接本机监听端口与外网 IP 被内核直接阻断
    // 优先使用 System32 原生 curl.exe（纯 C 二进制，避免 Restricted Token 下启动 PowerShell/.NET CLR 触发 45s 超时抖动）
    const sysRoot = process.env.SystemRoot || "C:\\Windows";
    const curlExe = path.join(sysRoot, "System32", "curl.exe");
    const psExe = path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const useCurlProbe = fs.existsSync(curlExe);
    const localUrl = `http://127.0.0.1:${port}/`;

    if (useCurlProbe) {
      for (const targetUrl of [localUrl, "http://1.1.1.1/"]) {
        const netRes = await executeInSandbox(noneSpec, {
          repoRoot,
          command: curlExe,
          args: ["-sS", "--noproxy", "*", "--connect-timeout", "2", "--max-time", "3", targetUrl]
        });
        assert.notEqual(
          netRes.exitCode,
          0,
          `expected non-zero exit for blocked ${targetUrl}, stdout=${netRes.stdout} stderr=${netRes.stderr}`
        );
        assert.equal(netRes.timedOut, false, `unexpected Job Object timeout for ${targetUrl}`);
        assert.equal(netRes.engine, "windows-appcontainer");
        assert.equal(netRes.kernelIsolated, true);
        assert.equal(netRes.networkEnforcedByKernel, true);
        assert.equal(netRes.networkIsolationMode, "kernel-none");
      }
    } else {
      const tcpBlockScript =
        `function Test-Blocked([System.Net.IPAddress]$ip, [int]$p) { ` +
        `$s = New-Object System.Net.Sockets.Socket([System.Net.Sockets.AddressFamily]::InterNetwork, [System.Net.Sockets.SocketType]::Stream, [System.Net.Sockets.ProtocolType]::Tcp); ` +
        `try { $ar = $s.BeginConnect((New-Object System.Net.IPEndPoint($ip, $p)), $null, $null); ` +
        `if ($ar.AsyncWaitHandle.WaitOne(800)) { $s.EndConnect($ar); return 'CONNECTED' }; return 'KERNEL_DROP_TIMEOUT' } ` +
        `catch { return ('SOCKET_ERR:' + $_.Exception.Message) } finally { $s.Close() } }; ` +
        `$r1 = Test-Blocked ([System.Net.IPAddress]::Loopback) ${port}; ` +
        `$r2 = Test-Blocked ([System.Net.IPAddress]::Parse('1.1.1.1')) 80; ` +
        `Write-Output ('LOOP=' + $r1); Write-Output ('EXT=' + $r2); ` +
        `if ($r1 -eq 'CONNECTED' -or $r2 -eq 'CONNECTED') { exit 10 }; exit 42`;

      const netRes = await executeInSandbox(noneSpec, {
        repoRoot,
        command: psExe,
        args: ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-Command", tcpBlockScript]
      });
      assert.equal(netRes.exitCode, 42, `stdout=${netRes.stdout} stderr=${netRes.stderr}`);
      assert.equal(netRes.engine, "windows-appcontainer");
      assert.equal(netRes.kernelIsolated, true);
      assert.equal(netRes.networkEnforcedByKernel, true);
      assert.equal(netRes.networkIsolationMode, "kernel-none");
    }
    assert.equal(acceptedCount, 0, "AppContainer network=none must never connect to local TCP listener");

    // 4. network=full 回退 Restricted Token 并诚实上报 unrestricted（同时验证本机监听端口本身可达）
    const fullSpec = createSandboxSpec({
      cwd: ws,
      projectRoot: ws,
      tier: "os-sandbox",
      writablePaths: [ws],
      network: "full",
      timeoutMs: 30_000
    });
    const fullRes = useCurlProbe
      ? await executeInSandbox(fullSpec, {
          repoRoot,
          command: curlExe,
          args: ["-sS", "--noproxy", "*", "--connect-timeout", "5", "--max-time", "10", localUrl]
        })
      : await executeInSandbox(fullSpec, {
          repoRoot,
          command: psExe,
          args: [
            "-NoProfile",
            "-NonInteractive",
            "-InputFormat",
            "None",
            "-Command",
            `$s = New-Object System.Net.Sockets.Socket([System.Net.Sockets.AddressFamily]::InterNetwork, [System.Net.Sockets.SocketType]::Stream, [System.Net.Sockets.ProtocolType]::Tcp); ` +
              `try { $ar = $s.BeginConnect((New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Loopback, ${port})), $null, $null); ` +
              `if (-not $ar.AsyncWaitHandle.WaitOne(5000)) { [Console]::Error.WriteLine('FULL_NET_TIMEOUT'); exit 2 }; ` +
              `$s.EndConnect($ar); [Console]::WriteLine('FULL_NET_OK'); exit 0 } ` +
              `catch { [Console]::Error.WriteLine($_.Exception.ToString()); exit 1 } finally { $s.Close() }`
          ]
        });
    assert.equal(fullRes.exitCode, 0, `stdout=${fullRes.stdout} stderr=${fullRes.stderr}`);
    assert.equal(fullRes.stdout.includes("FULL_NET_OK"), true, `stdout=${fullRes.stdout} stderr=${fullRes.stderr}`);
    assert.equal(fullRes.engine, "windows-restricted-token");
    assert.equal(fullRes.networkEnforcedByKernel, false);
    assert.equal(fullRes.networkIsolationMode, "unrestricted");
    assert.ok(acceptedCount >= 1);

    // 5. AUTH-06: execInWindowsNativeSandbox 与 executeInSandbox 实机透传 fallbackReason/fallbackUsed
    const directAcNative = await execInWindowsNativeSandbox(noneSpec, "cmd.exe", ["/C", "echo ac-direct"], {
      binaryPath: osTier.binary
    });
    assert.equal(directAcNative.exitCode, 0);
    assert.equal(directAcNative.engine, "windows-appcontainer");
    assert.equal(directAcNative.fallbackReason, null);
    assert.equal(writeRes.fallbackUsed, false);
    assert.equal(writeRes.fallbackReason, undefined);

    const nodeAcNative = await execInWindowsNativeSandbox(noneSpec, process.execPath, ["-v"], {
      binaryPath: osTier.binary
    });
    assert.equal(nodeAcNative.exitCode, 0);
    if (nodeAcNative.engine === "windows-restricted-token") {
      assert.equal(
        typeof nodeAcNative.fallbackReason === "string" && nodeAcNative.fallbackReason.length > 0,
        true,
        `AppContainer fallback must preserve non-empty fallbackReason, got: ${JSON.stringify(nodeAcNative.fallbackReason)}`
      );
    } else {
      assert.equal(nodeAcNative.fallbackReason, null);
    }

    const nodeExecInSbx = await executeInSandbox(noneSpec, {
      repoRoot,
      command: process.execPath,
      args: ["-v"]
    });
    assert.equal(nodeExecInSbx.exitCode, 0);
    if (nodeExecInSbx.engine === "windows-restricted-token") {
      assert.equal(nodeExecInSbx.fallbackUsed, true);
      assert.equal(
        typeof nodeExecInSbx.fallbackReason === "string" && nodeExecInSbx.fallbackReason.length > 0,
        true,
        `executeInSandbox must forward non-empty fallbackReason, got: ${JSON.stringify(nodeExecInSbx.fallbackReason)}`
      );
    } else {
      assert.equal(nodeExecInSbx.fallbackUsed, false);
      assert.equal(nodeExecInSbx.fallbackReason, undefined);
    }
  }
);

test("workspace-guard checkpoints block ID/backupRel traversal, preserve unverified dangling symlinks, and StaleEditGuard covers case/multi-edit/apply_patch", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-wg-sec-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-wg-out-"));
  t.after(() => {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  const root = path.join(base, "ws");
  fs.mkdirSync(root, { recursive: true });

  const secretFile = path.join(outside, "secret.txt");
  fs.writeFileSync(secretFile, "top-secret", "utf8");
  const insideFile = path.join(root, "Sub", "App.txt");
  fs.mkdirSync(path.dirname(insideFile), { recursive: true });
  fs.writeFileSync(insideFile, "v1\n", "utf8");

  // 1. assertPathInside 返回 realPath
  const checked = assertPathInside("Sub/App.txt", root);
  assert.ok(checked.realPath);

  // 2. assertSafeCheckpointId 与 createCheckpoint/restoreCheckpoint 拦截路径穿越 ID
  assert.equal(assertSafeCheckpointId("chk_1-a.2"), "chk_1-a.2");
  for (const badId of ["../evil", "a/b", "a\\b", "cp.", "..", "", "CON"]) {
    assert.throws(() => assertSafeCheckpointId(badId), /Invalid checkpoint ID/);
  }
  assert.throws(
    () => createCheckpoint({ projectRoot: root, id: "../escape", files: [insideFile] }),
    /Invalid checkpoint ID/
  );
  assert.throws(() => restoreCheckpoint({ projectRoot: root, id: "../escape" }), /Invalid checkpoint ID/);

  // 3. tampered meta.json: backupRel 穿越读取与 meta.id 穿越删除均被拦截/过滤
  const validCp = createCheckpoint({
    projectRoot: root,
    id: "cp-good",
    files: [insideFile, path.join(root, "new-dangling-link")]
  });
  assert.equal(validCp.id, "cp-good");
  const metaPath = path.join(resolveProjectRuntimeDir(root, { defaultSubdir: "checkpoints" }), "cp-good", "meta.json");
  const metaJson = JSON.parse(fs.readFileSync(metaPath, "utf8"));

  // 3a. 缺少工具创建证明的悬空链接也必须保留
  const danglingInside = path.join(root, "new-dangling-link");
  fs.symlinkSync(
    path.join(root, "never-created-dir"),
    danglingInside,
    process.platform === "win32" ? "junction" : "dir"
  );
  fs.writeFileSync(insideFile, "mutated", "utf8");
  const okRestore = restoreCheckpoint({ projectRoot: root, id: "cp-good" });
  assert.deepEqual(okRestore.retained, ["new-dangling-link"]);
  assert.ok(fs.lstatSync(danglingInside).isSymbolicLink());

  // 3b. 篡改 backupRel 试图读取 outside secret.txt
  const evilBackupMeta = {
    ...metaJson,
    files: [{ relPath: "Sub/App.txt", existed: true, backupRel: "../../../../../../outside/secret.txt" }]
  };
  fs.writeFileSync(metaPath, JSON.stringify(evilBackupMeta, null, 2));
  assert.throws(() => restoreCheckpoint({ projectRoot: root, id: "cp-good" }), /escapes sandbox root/);

  // 3c. 篡改 meta.id 为外部路径时 listCheckpoints/pruneCheckpoints 跳过且绝不误删外部目录
  const outsideMarker = path.join(base, "keep-me");
  fs.mkdirSync(outsideMarker, { recursive: true });
  fs.writeFileSync(metaPath, JSON.stringify({ ...metaJson, id: "../../../../keep-me" }, null, 2));
  assert.equal(listCheckpoints({ projectRoot: root }).length, 0);
  pruneCheckpoints({ projectRoot: root, keep: 0 });
  assert.equal(fs.existsSync(outsideMarker), true);

  // 4. StaleEditGuard 覆盖 Windows 大小写、edit_file/write_file/multi_edit/apply_patch 与目录替换防护
  const guard = new StaleEditGuard();
  guard.recordRead("Sub/App.txt", root);
  fs.writeFileSync(insideFile, "v2\n", "utf8");
  if (process.platform === "win32") {
    assert.equal(guard.validateBeforeEdit("edit", { path: "sub/app.txt" }, { cwd: root })?.code, "STALE_EDIT");
  }
  assert.equal(guard.validateBeforeEdit("edit_file", { path: "Sub/App.txt" }, { cwd: root })?.code, "STALE_EDIT");
  assert.equal(guard.validateBeforeEdit("write_file", { path: "Sub/App.txt" }, { cwd: root })?.code, "STALE_EDIT");
  assert.equal(
    guard.validateBeforeEdit("multi_edit", { files: [{ path: "other.txt" }, { path: "Sub/App.txt" }] }, { cwd: root })
      ?.code,
    "STALE_EDIT"
  );
  assert.equal(
    guard.validateBeforeEdit(
      "apply_patch",
      { patch: "*** Begin Patch\n*** Update File: Sub/App.txt\n@@\n-v1\n+v3\n*** End Patch" },
      { cwd: root }
    )?.code,
    "STALE_EDIT"
  );

  // 5. bracketed IPv6 literal、废弃 RFC 4291 ::/96 与 %zoneId 统一拦截
  assert.equal(isLoopbackIp("[::1]"), true);
  assert.equal(isPrivateOrReservedIp("[::1]"), true);
  assert.equal(isPrivateOrReservedIp("[::ffff:127.0.0.1]"), true);
  assert.equal(isPrivateOrReservedIp("[fe80::1]"), true);
  assert.equal(canonicalIpv6Key("[2001:db8::1]"), "2001:0db8:0000:0000:0000:0000:0000:0001");
  assert.equal(isPrivateOrReservedIp("::93.184.216.34"), true);
  assert.equal(isPrivateOrReservedIp("::198.18.0.1", { allowTunFakeIp: true }), true);
  assert.equal(isTunFakeIp("::198.18.0.1"), false);
  assert.equal(isLoopbackIp("127.0.0.1%eth0"), false);
  assert.equal(isLoopbackIp("::1%lo0"), true);
  assert.equal(isLoopbackIp("[::1%lo0]"), true);
  assert.equal(isLoopbackIp("::1%"), false);
  assert.equal(isLoopbackIp("::1%a%b"), false);
  assert.equal(isPrivateOrReservedIp("2606:4700:4700::1111%eth0"), true);
});

test("sandbox regression: worktree path guards/-z diff/maxBuffer, StaleEditGuard realPath & patch hunks, and Windows WFP mode/--oneshot", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sbx-reg-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1) worktreePath rejects empty, ., .., leading ., and .. sequences
  for (const badId of ["", "   ", ".", "..", ".hidden", "a..b", "../escape"]) {
    assert.throws(() => worktreePath(root, badId), /Invalid or unsafe worktree id/);
  }
  await assert.rejects(() => removeWorktree(root, "../escape"), /Invalid or unsafe worktree id/);

  // 2) execGit always passes maxBuffer: 16 * 1024 * 1024 and diffWorktree parses -z status with UTF-8/spaces/rename
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "orig.txt"), "hello\n", "utf8");
  execFileSync("git", ["add", "orig.txt"], { cwd: repo });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo });

  const wt = await createWorktree(repo, "reg-diff-z");
  t.after(() => removeWorktree(repo, "reg-diff-z"));
  execFileSync("git", ["mv", "orig.txt", "renamed 中文 file.txt"], { cwd: wt });
  fs.writeFileSync(path.join(wt, "untracked 中文.txt"), "new\n", "utf8");

  const { execFile } = await import("node:child_process");
  const seenOpts = [];
  const diff = await diffWorktree(repo, wt, {
    execImpl: (cmd, args, opts, cb) => {
      seenOpts.push({ args, maxBuffer: opts?.maxBuffer });
      return execFile(cmd, args, opts, cb);
    }
  });
  assert.equal(diff.ok, true);
  assert.equal(diff.dirty, true);
  assert.equal(diff.modified, 1, "staged rename with -z two paths must count as 1 modified entry");
  assert.equal(diff.untracked, 1);
  assert.ok(seenOpts.every((item) => item.maxBuffer === 16 * 1024 * 1024));
  assert.ok(seenOpts.some((item) => item.args.includes("-z") && item.args.includes("core.quotepath=false")));
  assert.ok(diff.files.some((f) => f.path === "untracked 中文.txt"));

  // 3) StaleEditGuard keys snapshots by realPath, strips \t timestamp from patch headers, ignores ---/+++ inside hunks, and doesn't fold .. before assertPathInside
  const realDir = path.join(root, "ws-real");
  const allowedDir = path.join(root, "allowed-ext");
  fs.mkdirSync(realDir, { recursive: true });
  fs.mkdirSync(allowedDir, { recursive: true });
  const realFile = path.join(realDir, "note.txt");
  const fakeHunkFile = path.join(realDir, "hunk-fake.txt");
  fs.writeFileSync(realFile, "v1\n", "utf8");
  fs.writeFileSync(fakeHunkFile, "keep\n", "utf8");
  const fileLink = path.join(realDir, "note-link.txt");
  let fileLinkCreated = false;
  try {
    fs.symlinkSync(realFile, fileLink);
    fileLinkCreated = true;
  } catch (err) {
    if (process.platform !== "win32" || (err?.code !== "EPERM" && err?.code !== "EACCES")) throw err;
  }

  const guard = new StaleEditGuard();
  guard.recordRead(fileLinkCreated ? "note-link.txt" : "note.txt", realDir);
  guard.recordRead("hunk-fake.txt", realDir);
  fs.writeFileSync(realFile, "v2\n", "utf8");
  fs.writeFileSync(fakeHunkFile, "changed\n", "utf8");
  assert.equal(guard.validateBeforeEdit("edit", { path: "note.txt" }, { cwd: realDir })?.code, "STALE_EDIT");

  const patchWithTabAndFakeHunkLines = [
    "--- a/clean.txt\t2026-12-21 10:00:00 +0000",
    "+++ b/clean.txt\t2026-12-21 10:00:00 +0000",
    "@@ -1,1 +1,1 @@",
    "--- hunk-fake.txt",
    "+++ hunk-fake.txt"
  ].join("\n");
  assert.equal(
    guard.validateBeforeEdit("apply_patch", { patch: patchWithTabAndFakeHunkLines }, { cwd: realDir }),
    null
  );
  const patchTargetingReal = [
    "--- a/note.txt\t2026-12-21 10:00:00 +0000",
    "+++ b/note.txt\t2026-12-21 10:00:00 +0000",
    "@@ -1,1 +1,1 @@",
    "-v1",
    "+v3"
  ].join("\n");
  assert.equal(
    guard.validateBeforeEdit("apply_patch", { patch: patchTargetingReal }, { cwd: realDir })?.code,
    "STALE_EDIT"
  );

  // Symlink pointing outside ws-real followed by .. must be rejected instead of pre-folded by path.resolve
  const escapeLink = path.join(realDir, "out-link");
  fs.symlinkSync(allowedDir, escapeLink, process.platform === "win32" ? "junction" : "dir");
  assert.throws(
    () => guard.recordRead("out-link/../ws-real/note.txt", realDir, { allowedRoots: [allowedDir] }),
    /escapes sandbox root/i
  );

  // 4) normalizeWfpAppContainerEval ignores spoofed raw.mode when inactive
  const spoofedWfp = normalizeWfpAppContainerEval({
    mode: "kernel-wfp",
    wfpRulesActive: false,
    tokenElevated: false
  });
  assert.equal(spoofedWfp.supported, false);
  assert.equal(spoofedWfp.mode, "proxy-env");

  // 5) windows-sandbox omits --oneshot for sandbox.exec so stdin stays open for sandbox.kill
  const rpcCalls = [];
  const winExecRes = await execInWindowsNativeSandbox(
    createSandboxSpec({ cwd: realDir, projectRoot: realDir, tier: "os-sandbox", network: "none" }),
    "echo",
    ["hi"],
    {
      binaryPath: "C:\\mock\\equaxis-native.exe",
      spawnImpl: (bin, args) => {
        rpcCalls.push({ bin, args });
        const child = new EventEmitter();
        child.pid = 7001;
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.stdin.on("data", (chunk) => {
          const req = JSON.parse(chunk.toString("utf8").trim());
          child.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { exitCode: 0, stdout: "hi", stderr: "" } }) + "\n");
          child.emit("close", 0, null);
        });
        return child;
      }
    }
  );
  assert.equal(winExecRes.exitCode, 0);
  assert.deepEqual(rpcCalls[0].args, ["--stdio"]);
});

