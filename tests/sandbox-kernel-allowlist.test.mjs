import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import {
  NETWORK_ISOLATION_MODES,
  createSandboxSpec,
  isValidNetworkIsolationMode,
  normalizeNetworkIsolationMetadata,
  validateSandboxSpec
} from "#protocol/sandbox-spec";
import {
  buildLinuxBwrapInvocation,
  buildProxyEnv,
  buildWindowsRestrictedInvocation,
  classifySandboxDenial,
  createNetworkFilterProxy,
  createSandboxSession,
  execInWindowsNativeSandbox,
  executeInSandbox,
  probeKernelNetworkAllowlist,
  probeSandboxEnvironments,
  probeWindowsNativeSandbox,
  resolveAndValidateTarget,
  resolveNativeAccelerator,
  resolveNetworkIsolationMetadata,
  startUnixSocketProxyBridge
} from "#sandbox";

const repoRoot = path.resolve(import.meta.dirname, "..");

function makeMockSpawn(exitCode = 0, stdoutText = "ok\n", stderrText = "") {
  const calls = [];
  const spawnImpl = (command, args, opts) => {
    calls.push({ command, args, opts });
    const child = new EventEmitter();
    child.pid = 9500 + calls.length;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    queueMicrotask(() => {
      if (stdoutText) child.stdout.write(stdoutText);
      child.stdout.end();
      if (stderrText) child.stderr.write(stderrText);
      child.stderr.end();
      child.emit("close", exitCode, null);
    });
    return child;
  };
  return { spawnImpl, calls };
}

test("protocol: NETWORK_ISOLATION_MODES supports 6 modes including kernel-wfp and optional networkIsolationReason with backward compatibility", () => {
  assert.deepEqual(NETWORK_ISOLATION_MODES, [
    "kernel-none",
    "kernel-allowlist",
    "kernel-loopback",
    "kernel-wfp",
    "proxy-env",
    "unrestricted"
  ]);
  for (const mode of NETWORK_ISOLATION_MODES) {
    assert.equal(isValidNetworkIsolationMode(mode), true);
  }
  assert.equal(isValidNetworkIsolationMode("bogus"), false);

  assert.deepEqual(
    normalizeNetworkIsolationMetadata({
      networkEnforcedByKernel: true,
      networkIsolationMode: "kernel-allowlist",
      networkIsolationReason: "  bwrap netns + uds  "
    }),
    {
      networkEnforcedByKernel: true,
      networkIsolationMode: "kernel-allowlist",
      networkIsolationReason: "bwrap netns + uds"
    }
  );
  assert.throws(
    () => normalizeNetworkIsolationMetadata({ networkIsolationMode: "invalid-mode" }),
    /Invalid networkIsolationMode/
  );

  // 向后兼容：未传入扩展字段时不改变既有 SandboxSpec 形状
  const legacySpec = createSandboxSpec({ cwd: "/proj", network: "allowlist" });
  assert.equal("networkIsolationMode" in legacySpec, false);
  assert.equal("networkIsolationReason" in legacySpec, false);
  assert.equal(validateSandboxSpec(legacySpec).ok, true);

  const extSpec = createSandboxSpec({
    cwd: "/proj",
    network: "allowlist",
    networkIsolationMode: "kernel-allowlist",
    networkIsolationReason: "Linux netns UDS bridge active"
  });
  assert.equal(extSpec.networkIsolationMode, "kernel-allowlist");
  assert.equal(extSpec.networkIsolationReason, "Linux netns UDS bridge active");
  assert.equal(validateSandboxSpec(extSpec).ok, true);

  assert.throws(
    () => createSandboxSpec({ cwd: "/proj", networkIsolationMode: "bad-mode" }),
    /Invalid SandboxSpec\.networkIsolationMode/
  );
  assert.equal(
    validateSandboxSpec({ ...extSpec, networkIsolationMode: "bad-mode" }).ok,
    false
  );
});

test("os-backends: resolveNetworkIsolationMetadata & buildLinuxBwrapInvocation handle UDS bridge and honest proxy-env fallback", () => {
  const allowSpec = createSandboxSpec({
    cwd: "/proj/app",
    projectRoot: "/proj",
    tier: "os-sandbox",
    writablePaths: ["/proj/app"],
    network: "allowlist",
    allowedHosts: ["registry.npmjs.org"]
  });
  const loopbackSpec = createSandboxSpec({
    cwd: "/proj/app",
    projectRoot: "/proj",
    tier: "os-sandbox",
    writablePaths: ["/proj/app"],
    network: "loopback"
  });

  // 1. Linux bwrap + kernelProxyBridge -> kernel-allowlist / kernel-loopback
  const metaAllowKernel = resolveNetworkIsolationMetadata({
    spec: allowSpec,
    backend: "bwrap",
    kernelProxyBridge: { hostSocketPath: "/tmp/eqx-netns-1/p.sock" }
  });
  assert.equal(metaAllowKernel.networkEnforcedByKernel, true);
  assert.equal(metaAllowKernel.networkIsolationMode, "kernel-allowlist");
  assert.match(metaAllowKernel.networkIsolationReason, /--unshare-net/);

  const metaLoopKernel = resolveNetworkIsolationMetadata({
    spec: loopbackSpec,
    backend: "bwrap",
    kernelProxyBridge: { hostSocketPath: "/tmp/eqx-netns-1/p.sock" }
  });
  assert.equal(metaLoopKernel.networkEnforcedByKernel, true);
  assert.equal(metaLoopKernel.networkIsolationMode, "kernel-loopback");
  assert.match(metaLoopKernel.networkIsolationReason, /kernel-loopback/);

  // 2. 降级无桥接（或 fallbackUsed=true）-> 诚实上报 proxy-env 与诊断原因
  const metaFallback = resolveNetworkIsolationMetadata({
    spec: allowSpec,
    backend: "bwrap",
    proxyPort: 45123,
    fallbackUsed: true,
    kernelProxyBridge: { hostSocketPath: "/tmp/eqx-netns-1/p.sock" }
  });
  assert.equal(metaFallback.networkEnforcedByKernel, false);
  assert.equal(metaFallback.networkIsolationMode, "proxy-env");
  assert.ok(metaFallback.networkIsolationReason);

  // 3. Windows 在 allowlist/loopback 下即使处于 AppContainer 也绝不虚标 kernel-allowlist
  const winAllowMeta = resolveNetworkIsolationMetadata({
    spec: allowSpec,
    backend: "windows-appcontainer",
    proxyPort: 45123,
    windowsNetworkIsolated: true,
    includeReason: true
  });
  assert.equal(winAllowMeta.networkEnforcedByKernel, false);
  assert.equal(winAllowMeta.networkIsolationMode, "proxy-env");
  assert.match(winAllowMeta.networkIsolationReason, /WFP/i);

  // 4. buildLinuxBwrapInvocation 传入 kernelProxyBridge 时注入 --unshare-net、--bind 与内联 node 转发桥
  const invKernel = buildLinuxBwrapInvocation(allowSpec, "curl", ["https://registry.npmjs.org"], {
    proxyPort: 45123,
    nodePath: "/usr/bin/node",
    kernelProxyBridge: {
      hostSocketPath: "/tmp/eqx-netns-abc/p.sock",
      guestSocketPath: "/tmp/.equaxis-proxy.sock"
    }
  });
  assert.equal(invKernel.networkEnforcedByKernel, true);
  assert.equal(invKernel.networkIsolationMode, "kernel-allowlist");
  assert.ok(invKernel.networkIsolationReason);
  assert.ok(invKernel.args.includes("--unshare-net"));
  const bindIdx = invKernel.args.findIndex(
    (a, i) =>
      a === "--bind" &&
      invKernel.args[i + 1] === "/tmp/eqx-netns-abc/p.sock" &&
      invKernel.args[i + 2] === "/tmp/.equaxis-proxy.sock"
  );
  assert.ok(bindIdx !== -1, "expected UDS --bind mount in bwrap args");
  const sepIdx = invKernel.args.indexOf("--");
  assert.ok(sepIdx !== -1);
  assert.equal(invKernel.args[sepIdx + 1], "/usr/bin/node");
  assert.equal(invKernel.args[sepIdx + 2], "-e");
  assert.equal(invKernel.args[sepIdx + 4], "/tmp/.equaxis-proxy.sock");
  assert.equal(invKernel.args[sepIdx + 5], "curl");
  assert.equal(invKernel.args[sepIdx + 6], "https://registry.npmjs.org");
  assert.equal(invKernel.env.EQUAXIS_SANDBOX_UDS_BRIDGE, "/tmp/.equaxis-proxy.sock");

  // 5. 未传 kernelProxyBridge 时保持兼容且诚实上报 proxy-env
  const invSoft = buildLinuxBwrapInvocation(allowSpec, "curl", ["https://registry.npmjs.org"], {
    proxyPort: 45123
  });
  assert.equal(invSoft.networkEnforcedByKernel, false);
  assert.equal(invSoft.networkIsolationMode, "proxy-env");
  assert.equal(invSoft.args.includes("--unshare-net"), false);
  assert.equal(invSoft.env.HTTP_PROXY, "http://127.0.0.1:45123");
});

test("network-proxy: startUnixSocketProxyBridge enforces 0o600 socket, forwards allowlist/loopback, blocks SSRF, and cleans up", async (t) => {
  const targetSrv = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(`uds-bridge-ok:${req.headers.host}${req.url}`);
  });
  await new Promise((resolve) => targetSrv.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => targetSrv.close(() => resolve())));
  const targetPort = targetSrv.address().port;

  const pipePath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\equaxis-uds-test-${process.pid}-${Date.now()}`
      : undefined;

  const bridge = await startUnixSocketProxyBridge({
    policy: "loopback",
    allowedHosts: [`allowed.test:${targetPort}`, "meta.test"],
    allowLoopback: true,
    socketPath: pipePath,
    lookupImpl: async (hostname) => {
      if (hostname === "allowed.test") return [{ address: "127.0.0.1", family: 4 }];
      if (hostname === "meta.test") return [{ address: "169.254.169.254", family: 4 }];
      return [{ address: "93.184.216.34", family: 4 }];
    }
  });
  t.after(() => bridge.close());

  assert.equal(bridge.running, true);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(bridge.socketDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(bridge.hostSocketPath).mode & 0o777, 0o600);
  }

  // 在进程内模拟沙箱 127.0.0.1:<guestPort> -> bridge.hostSocketPath 本地 TCP 转发桥
  const localForwarder = net.createServer((client) => {
    const upstream = net.connect(bridge.hostSocketPath);
    const drop = () => {
      if (!upstream.destroyed) upstream.destroy();
      if (!client.destroyed) client.destroy();
    };
    client.once("error", drop);
    upstream.once("error", drop);
    upstream.once("connect", () => {
      client.pipe(upstream);
      upstream.pipe(client);
    });
  });
  await new Promise((resolve) => localForwarder.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => localForwarder.close(() => resolve())));
  const guestPort = localForwarder.address().port;

  const viaGuestProxy = (targetUrl) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port: guestPort, method: "GET", path: targetUrl },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            body += chunk;
          });
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
        }
      );
      req.on("error", reject);
      req.end();
    });

  // 1. 白名单域名经 UDS 桥接与 DNS Pinning 成功放行
  const okRes = await viaGuestProxy(`http://allowed.test:${targetPort}/hello`);
  assert.equal(okRes.status, 200);
  assert.equal(okRes.body, `uds-bridge-ok:allowed.test:${targetPort}/hello`);

  // 2. 非白名单域名 -> 403 HOST_NOT_ALLOWED 并记入拒绝记录
  const blockedRes = await viaGuestProxy("http://evil.example.com/leak");
  assert.equal(blockedRes.status, 403);
  assert.equal(blockedRes.headers["x-equaxis-sandbox-deny"], "HOST_NOT_ALLOWED");

  // 3. 元数据 IP 169.254.169.254 -> 403 PRIVATE_IP_BLOCKED SSRF 拦截
  const ssrfRes = await viaGuestProxy("http://meta.test/latest/meta-data/");
  assert.equal(ssrfRes.status, 403);
  assert.equal(ssrfRes.headers["x-equaxis-sandbox-deny"], "PRIVATE_IP_BLOCKED");

  const denials = bridge.drainDenials();
  assert.equal(denials.length, 2);
  assert.equal(denials[0].code, "HOST_NOT_ALLOWED");
  assert.equal(denials[1].code, "PRIVATE_IP_BLOCKED");

  // 4. 真实执行 buildLinuxBwrapInvocation 生成的内联 node -e 转发桥脚本，端到端验证 HTTP_PROXY 注入与信号/退出码透传
  const sampleSpec = createSandboxSpec({
    cwd: os.tmpdir(),
    projectRoot: os.tmpdir(),
    tier: "os-sandbox",
    network: "loopback",
    allowedHosts: [`allowed.test:${targetPort}`]
  });
  const childClientScript = [
    'const http=require("node:http");',
    "const u=new URL(process.env.HTTP_PROXY);",
    "const req=(url)=>new Promise((res,rej)=>{",
    "  const r=http.request({host:u.hostname,port:Number(u.port),method:'GET',path:url},(resp)=>{",
    "    let b='';resp.setEncoding('utf8');resp.on('data',c=>b+=c);resp.on('end',()=>res({status:resp.statusCode,body:b}));",
    "  });r.on('error',rej);r.end();",
    "});",
    `Promise.all([req('http://allowed.test:${targetPort}/inline'),req('http://blocked.example.com/inline')]).then(([a,b])=>{`,
    "  console.log(JSON.stringify({a,b,flag:process.env.EQUAXIS_SANDBOX_PROXY}));",
    "  process.exit(0);",
    "}).catch((e)=>{console.error(e);process.exit(2);});"
  ].join("");
  const inlineInv = buildLinuxBwrapInvocation(
    sampleSpec,
    process.execPath,
    ["-e", childClientScript],
    {
      nodePath: process.execPath,
      kernelProxyBridge: {
        hostSocketPath: bridge.hostSocketPath,
        guestSocketPath: bridge.hostSocketPath
      }
    }
  );
  const tailIdx = inlineInv.args.indexOf("--");
  const inlineNodeArgs = inlineInv.args.slice(tailIdx + 2);
  const { execFile } = await import("node:child_process");
  const inlineStdout = await new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      inlineNodeArgs,
      { encoding: "utf8", timeout: 8000, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`${err.message}\nstderr=${stderr}\nstdout=${stdout}`));
          return;
        }
        resolve(stdout);
      }
    );
  });
  const inlineOut = JSON.parse(inlineStdout.trim());
  assert.equal(inlineOut.flag, "1");
  assert.equal(inlineOut.a.status, 200);
  assert.equal(inlineOut.a.body, `uds-bridge-ok:allowed.test:${targetPort}/inline`);
  assert.equal(inlineOut.b.status, 403);
  assert.equal(bridge.drainDenials().length, 1);

  await bridge.close();
  assert.equal(bridge.running, false);
  if (process.platform !== "win32") {
    assert.equal(fs.existsSync(bridge.hostSocketPath), false);
    assert.equal(fs.existsSync(bridge.socketDir), false);
  }
});

test("probeKernelNetworkAllowlist & Windows WFP evaluation report honest capabilities without overclaiming", async (t) => {
  // 1. Linux: bwrap 缺失 -> proxy-env
  const linuxNoBwrap = await probeKernelNetworkAllowlist({
    platform: "linux",
    execFileImpl: (_cmd, _args, _opts, cb) => cb(new Error("not found"), "", "")
  });
  assert.equal(linuxNoBwrap.supported, false);
  assert.equal(linuxNoBwrap.requiresElevation, false);
  assert.equal(linuxNoBwrap.mode, "proxy-env");

  // 2. Linux: bwrap --unshare-net + UDS 桥接探测成功 -> supported: true, mode: kernel-allowlist，且自动关闭临时桥接
  let probeBridgeClosed = false;
  const linuxProbeOk = await probeKernelNetworkAllowlist({
    platform: "linux",
    bwrapPath: "/usr/bin/bwrap",
    startUdsBridgeImpl: async () => ({
      hostSocketPath: "/tmp/eqx-probe/p.sock",
      async close() {
        probeBridgeClosed = true;
      }
    }),
    execFileImpl: (_cmd, args, _opts, cb) => {
      assert.ok(args.includes("--unshare-net"));
      assert.ok(args.includes("--bind"));
      cb(null, "UDS_BRIDGE_PROBE_OK", "");
    }
  });
  assert.equal(linuxProbeOk.supported, true);
  assert.equal(linuxProbeOk.requiresElevation, false);
  assert.equal(linuxProbeOk.mode, "kernel-allowlist");
  assert.equal(probeBridgeClosed, true);

  // 3. Linux: bwrap --unshare-net 运行期权限受限 -> 诚实返回 supported: false, mode: proxy-env
  let probeBridgeClosedOnFail = false;
  const linuxProbeDenied = await probeKernelNetworkAllowlist({
    platform: "linux",
    bwrapPath: "/usr/bin/bwrap",
    startUdsBridgeImpl: async () => ({
      hostSocketPath: "/tmp/eqx-probe/p.sock",
      async close() {
        probeBridgeClosedOnFail = true;
      }
    }),
    execFileImpl: (_cmd, _args, _opts, cb) => {
      cb(new Error("exit 1"), "", "bwrap: Creating new namespace failed: Operation not permitted");
    }
  });
  assert.equal(linuxProbeDenied.supported, false);
  assert.equal(linuxProbeDenied.mode, "proxy-env");
  assert.match(linuxProbeDenied.reason, /Operation not permitted/);
  assert.equal(probeBridgeClosedOnFail, true);

  // 4. Windows: 非管理员未提权 -> supported: false, requiresElevation: true, mode: proxy-env
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-win-wfp-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const makeMockNativeSpawn = (probeRes, execRes) => () => {
    const child = new EventEmitter();
    child.pid = 9801;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = {
      destroyed: false,
      write(chunk) {
        for (const line of String(chunk).split(/\r?\n/)) {
          if (!line.trim()) continue;
          const req = JSON.parse(line);
          if (req.method === "sandbox.kill") continue;
          const result = req.method === "sandbox.probe" ? probeRes : execRes(req);
          queueMicrotask(() => {
            child.stdout.write(JSON.stringify({ id: req.id, ok: true, result }) + "\n");
          });
        }
      },
      end() {}
    };
    return child;
  };

  const winUnprivileged = await probeKernelNetworkAllowlist({
    platform: "win32",
    nativeBinaryPath: path.join(root, "fake-equaxis-native.exe"),
    existsSyncImpl: () => true,
    spawnImpl: makeMockNativeSpawn({
      supported: true,
      kernelIsolated: true,
      appContainer: true,
      networkIsolation: true,
      engine: "windows-restricted-token",
      wfpAppContainerEval: {
        supported: false,
        prerequisitesMet: true,
        requiresElevation: true,
        tokenElevated: false,
        bfeServiceRunning: true,
        wfpApiAvailable: true,
        alePackageIdSupported: true,
        appContainerSupported: true,
        wfpRulesActive: false,
        conditionGuid: "71bc78fa-f17c-4997-a602-6abb261f351c",
        mode: "proxy-env",
        reason: "Process lacks Administrator elevation (TokenElevation=0)"
      }
    })
  });
  assert.equal(winUnprivileged.supported, false);
  assert.equal(winUnprivileged.requiresElevation, true);
  assert.equal(winUnprivileged.mode, "proxy-env");
  assert.equal(winUnprivileged.wfp.bfeServiceRunning, true);
  assert.equal(winUnprivileged.wfp.alePackageIdSupported, true);

  // 5. Windows: 即使已提权但无活跃 WFP 过滤规则，仍不得虚标 kernel-allowlist
  const winElevatedNoRules = await probeKernelNetworkAllowlist({
    platform: "win32",
    nativeBinaryPath: path.join(root, "fake-equaxis-native.exe"),
    existsSyncImpl: () => true,
    spawnImpl: makeMockNativeSpawn({
      supported: true,
      kernelIsolated: true,
      appContainer: true,
      networkIsolation: true,
      engine: "windows-restricted-token",
      wfpAppContainerEval: {
        supported: true, // 即使伪造或尝试上报 supported=true，只要 wfpRulesActive=false 也必须降级诚实上报
        prerequisitesMet: true,
        requiresElevation: false,
        tokenElevated: true,
        bfeServiceRunning: true,
        wfpApiAvailable: true,
        alePackageIdSupported: true,
        appContainerSupported: true,
        wfpRulesActive: false,
        conditionGuid: "71bc78fa-f17c-4997-a602-6abb261f351c",
        mode: "proxy-env",
        reason: "No active WFP rules"
      }
    })
  });
  assert.equal(winElevatedNoRules.supported, false);
  assert.equal(winElevatedNoRules.requiresElevation, false);
  assert.equal(winElevatedNoRules.mode, "proxy-env");

  // 6. Windows allowlist 执行层即使在无规则或模拟错误声称内核强制时，也必须严格诚实标记 proxy-env
  const allowSpec = createSandboxSpec({
    cwd: root,
    projectRoot: root,
    tier: "os-sandbox",
    network: "allowlist",
    allowedHosts: ["example.com"]
  });
  const winInv = buildWindowsRestrictedInvocation(allowSpec, "powershell.exe", ["-NoProfile"], {
    proxyPort: 45123,
    windowsNetworkIsolated: true
  });
  assert.equal(winInv.networkEnforcedByKernel, false);
  assert.equal(winInv.networkIsolationMode, "proxy-env");

  const execWinAllow = await execInWindowsNativeSandbox(allowSpec, "cmd.exe", ["/C", "echo ok"], {
    binaryPath: path.join(root, "fake-equaxis-native.exe"),
    env: { HTTP_PROXY: "http://127.0.0.1:45123", EQUAXIS_SANDBOX_PROXY: "1" },
    spawnImpl: makeMockNativeSpawn(null, (req) => ({
      runId: req.params.runId,
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      engine: "windows-restricted-token",
      kernelIsolated: true,
      networkEnforcedByKernel: true, // 模拟异常上报，必须被纠正为 false/proxy-env
      networkIsolationMode: "kernel-allowlist",
      aclCleaned: true
    }))
  });
  assert.equal(execWinAllow.networkEnforcedByKernel, false);
  assert.equal(execWinAllow.networkIsolationMode, "proxy-env");
});

test(
  "Windows live native WFP AppContainer SID evaluation and allowlist honest proxy-env reporting",
  {
    skip:
      process.platform !== "win32" ||
      (!process.env.EQUAXIS_REQUIRE_NATIVE_SANDBOX && !resolveNativeAccelerator({ repoRoot }).available
        ? "equaxis-native binary not built"
        : false)
  },
  async (t) => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-win-wfp-live-"));
    t.after(() => fs.rmSync(ws, { recursive: true, force: true }));

    const winProbe = await probeWindowsNativeSandbox({ repoRoot });
    assert.equal(winProbe.available, true);
    assert.ok(winProbe.wfpAppContainerEval);
    assert.equal(
      winProbe.wfpAppContainerEval.conditionGuid,
      "71bc78fa-f17c-4997-a602-6abb261f351c"
    );
    assert.equal(winProbe.wfpAppContainerEval.wfpRulesActive, false);
    assert.equal(winProbe.wfpAppContainerEval.supported, false);

    const fullProbe = await probeSandboxEnvironments({ repoRoot });
    assert.ok(fullProbe.byTier["os-sandbox"].wfpAppContainerEval);

    const kernelNet = await probeKernelNetworkAllowlist({ repoRoot });
    assert.equal(kernelNet.supported, false);
    assert.equal(kernelNet.mode, "proxy-env");
    assert.equal(typeof kernelNet.requiresElevation, "boolean");
    assert.ok(kernelNet.reason.length > 0);

    const allowSpec = createSandboxSpec({
      cwd: ws,
      projectRoot: ws,
      tier: "os-sandbox",
      writablePaths: [ws],
      network: "allowlist",
      allowedHosts: ["example.com"],
      timeoutMs: 20_000
    });
    const execRes = await executeInSandbox(allowSpec, {
      repoRoot,
      command: "cmd.exe",
      args: ["/C", "echo win-allowlist-ok"]
    });
    assert.equal(execRes.exitCode, 0, `stderr=${execRes.stderr}`);
    assert.equal(execRes.kernelIsolated, true);
    assert.equal(execRes.networkEnforcedByKernel, false);
    assert.equal(execRes.networkIsolationMode, "proxy-env");
  }
);

test("SandboxSession: Linux bwrap activates UDS kernel bridge with try/finally cleanup, or transparently degrades to proxy-env", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sess-uds-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fakeLinuxProbe = async () => ({
    platform: "linux",
    currentlySandboxed: false,
    tiers: [],
    byTier: {
      host: { tier: "host", engine: "host", available: true, kernelIsolated: false },
      "os-sandbox": {
        tier: "os-sandbox",
        engine: "bwrap",
        binary: "/usr/bin/bwrap",
        available: true,
        kernelIsolated: true
      }
    }
  });

  // 1. 内核桥接可用（allowlist 与 loopback），且进程非零退出时也在 finally 中关闭桥接
  let bridgeClosedCount = 0;
  const mock1 = makeMockSpawn(2, "", "command failed inside sandbox");
  const sessionOk = createSandboxSession({
    platform: "linux",
    probeImpl: fakeLinuxProbe,
    probeKernelNetworkAllowlistImpl: async () => ({
      supported: true,
      requiresElevation: false,
      mode: "kernel-allowlist",
      reason: "mock bwrap netns ready"
    }),
    startUnixSocketProxyBridgeImpl: async ({ proxy }) => ({
      hostSocketPath: "/tmp/eqx-sess-mock/p.sock",
      proxy,
      async close() {
        bridgeClosedCount += 1;
      }
    }),
    spawnImpl: mock1.spawnImpl
  });
  t.after(() => sessionOk.dispose());

  const resAllow = await sessionOk.exec(
    createSandboxSpec({
      cwd: root,
      projectRoot: root,
      tier: "os-sandbox",
      network: "allowlist",
      allowedHosts: ["registry.npmjs.org"]
    }),
    { command: "npm", args: ["ping"] }
  );
  assert.equal(resAllow.exitCode, 2);
  assert.equal(resAllow.networkEnforcedByKernel, true);
  assert.equal(resAllow.networkIsolationMode, "kernel-allowlist");
  assert.equal(bridgeClosedCount, 1);
  assert.ok(mock1.calls[0].args.includes("--unshare-net"));
  assert.ok(mock1.calls[0].args.includes("/tmp/eqx-sess-mock/p.sock"));

  const resLoop = await sessionOk.exec(
    createSandboxSpec({
      cwd: root,
      projectRoot: root,
      tier: "os-sandbox",
      network: "loopback"
    }),
    { command: "curl", args: ["http://127.0.0.1:3000"] }
  );
  assert.equal(resLoop.networkEnforcedByKernel, true);
  assert.equal(resLoop.networkIsolationMode, "kernel-loopback");
  assert.equal(bridgeClosedCount, 2);

  // 2. 探测不支持或 UDS 桥接启动异常 -> 透明降级 proxy-env
  const mock2 = makeMockSpawn(0, "soft-proxy-ok\n", "");
  const sessionFallback = createSandboxSession({
    platform: "linux",
    probeImpl: fakeLinuxProbe,
    probeKernelNetworkAllowlistImpl: async () => ({
      supported: false,
      requiresElevation: false,
      mode: "proxy-env",
      reason: "userns restricted by AppArmor"
    }),
    spawnImpl: mock2.spawnImpl
  });
  t.after(() => sessionFallback.dispose());

  const resFallback = await sessionFallback.exec(
    createSandboxSpec({
      cwd: root,
      projectRoot: root,
      tier: "os-sandbox",
      network: "allowlist",
      allowedHosts: ["example.com"]
    }),
    { command: "echo", args: ["hi"] }
  );
  assert.equal(resFallback.ok, true);
  assert.equal(resFallback.networkEnforcedByKernel, false);
  assert.equal(resFallback.networkIsolationMode, "proxy-env");
  assert.match(resFallback.networkIsolationReason, /AppArmor/);
  assert.equal(mock2.calls[0].args.includes("--unshare-net"), false);
});

test(
  "Linux live bwrap --unshare-net + 0o600 UDS bridge blocks direct external IP via kernel ENETUNREACH while permitting allowlisted host via proxy",
  async (t) => {
    if (process.platform !== "linux") {
      t.skip(`Linux-only live bwrap netns test (current platform: ${process.platform})`);
      return;
    }
    const netProbe = await probeKernelNetworkAllowlist();
    if (!netProbe.supported) {
      t.skip(`bwrap --unshare-net UDS bridge unavailable on this host: ${netProbe.reason}`);
      return;
    }

    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-bwrap-netns-live-"));
    t.after(() => fs.rmSync(ws, { recursive: true, force: true }));

    const targetSrv = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(`LIVE_NETNS_OK:${req.headers.host}${req.url}`);
    });
    await new Promise((resolve) => targetSrv.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => targetSrv.close(() => resolve())));
    const targetPort = targetSrv.address().port;

    const session = createSandboxSession({
      platform: "linux",
      allowedHosts: [`allowed.test:${targetPort}`],
      lookupImpl: async (hostname) => {
        if (hostname === "allowed.test") return [{ address: "127.0.0.1", family: 4 }];
        return [{ address: "93.184.216.34", family: 4 }];
      }
    });
    t.after(() => session.dispose());

    const beforeDirs = new Set(
      fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("eqx-netns-"))
    );

    const guestProbeCode = [
      'const net=require("node:net"),http=require("node:http");',
      "(async()=>{",
      "  const directExt=await new Promise((res)=>{",
      "    const s=net.connect({host:'1.1.1.1',port:80});",
      "    s.setTimeout(1500,()=>s.destroy(Object.assign(new Error('TIMEOUT'),{code:'ETIMEDOUT'})));",
      "    s.once('connect',()=>{s.destroy();res('CONNECTED');});",
      "    s.once('error',(e)=>res('ERR:'+(e.code||e.message)));",
      "  });",
      "  const directHostLoop=await new Promise((res)=>{",
      `    const s=net.connect({host:'127.0.0.1',port:${targetPort}});`,
      "    s.setTimeout(1500,()=>s.destroy(Object.assign(new Error('TIMEOUT'),{code:'ETIMEDOUT'})));",
      "    s.once('connect',()=>{s.destroy();res('CONNECTED');});",
      "    s.once('error',(e)=>res('ERR:'+(e.code||e.message)));",
      "  });",
      "  const pUrl=new URL(process.env.HTTP_PROXY);",
      "  const reqProxy=(url)=>new Promise((res,rej)=>{",
      "    const r=http.request({host:pUrl.hostname,port:Number(pUrl.port),method:'GET',path:url},(resp)=>{",
      "      let b='';resp.setEncoding('utf8');resp.on('data',c=>b+=c);resp.on('end',()=>res({status:resp.statusCode,body:b}));",
      "    });r.on('error',rej);r.end();",
      "  });",
      `  const okResp=await reqProxy('http://allowed.test:${targetPort}/ping');`,
      "  const denyResp=await reqProxy('http://blocked.example.com/nope');",
      "  console.log(JSON.stringify({directExt,directHostLoop,okResp,denyResp}));",
      "})().catch((e)=>{console.error(e);process.exit(1);});"
    ].join("");

    // 1. loopback 策略下，允许白名单回环目标通过唯一代理通道，同时直连外网 IP 被 --unshare-net 拒绝
    const loopRes = await session.exec(
      createSandboxSpec({
        cwd: ws,
        projectRoot: ws,
        tier: "os-sandbox",
        writablePaths: [ws],
        network: "loopback",
        allowedHosts: [`allowed.test:${targetPort}`],
        timeoutMs: 15_000
      }),
      { command: process.execPath, args: ["-e", guestProbeCode] }
    );
    assert.equal(loopRes.ok, true, `stderr=${loopRes.stderr}`);
    assert.equal(loopRes.networkEnforcedByKernel, true);
    assert.equal(loopRes.networkIsolationMode, "kernel-loopback");
    const loopOut = JSON.parse(loopRes.stdout.trim());
    assert.match(loopOut.directExt, /^ERR:(ENETUNREACH|EHOSTUNREACH|EACCES)$/);
    assert.match(loopOut.directHostLoop, /^ERR:(ECONNREFUSED|ENETUNREACH|EACCES)$/);
    assert.equal(loopOut.okResp.status, 200);
    assert.equal(loopOut.okResp.body, `LIVE_NETNS_OK:allowed.test:${targetPort}/ping`);
    assert.equal(loopOut.denyResp.status, 403);
    assert.ok(loopRes.proxyDenials.some((d) => d.host === "blocked.example.com"));

    // 2. allowlist 策略下，直连外部 IP 同样被内核 --unshare-net 拒绝，且报告 kernel-allowlist
    const allowRes = await session.exec(
      createSandboxSpec({
        cwd: ws,
        projectRoot: ws,
        tier: "os-sandbox",
        writablePaths: [ws],
        network: "allowlist",
        allowedHosts: [`allowed.test:${targetPort}`],
        timeoutMs: 15_000
      }),
      { command: process.execPath, args: ["-e", guestProbeCode] }
    );
    assert.equal(allowRes.ok, true, `stderr=${allowRes.stderr}`);
    assert.equal(allowRes.networkEnforcedByKernel, true);
    assert.equal(allowRes.networkIsolationMode, "kernel-allowlist");
    const allowOut = JSON.parse(allowRes.stdout.trim());
    assert.match(allowOut.directExt, /^ERR:(ENETUNREACH|EHOSTUNREACH|EACCES)$/);
    assert.equal(allowOut.denyResp.status, 403);

    // 3. 确认临时 UDS 目录已在 try/finally 中清理干净，无泄漏
    const afterDirs = fs
      .readdirSync(os.tmpdir())
      .filter((name) => name.startsWith("eqx-netns-") && !beforeDirs.has(name));
    assert.deepEqual(afterDirs, []);
  }
);

test("buildProxyEnv defaults NO_PROXY to empty and only exempts loopback when allowLoopback=true", () => {
  const strictEnv = buildProxyEnv("http://127.0.0.1:9001");
  assert.equal(strictEnv.NO_PROXY, "");
  assert.equal(strictEnv.no_proxy, "");

  const loopEnv = buildProxyEnv("http://127.0.0.1:9001", { allowLoopback: true });
  assert.equal(loopEnv.NO_PROXY, "localhost,127.0.0.1,::1");
  assert.equal(loopEnv.no_proxy, "localhost,127.0.0.1,::1");

  const allowSpec = createSandboxSpec({
    cwd: os.tmpdir(),
    projectRoot: os.tmpdir(),
    tier: "os-sandbox",
    network: "allowlist",
    allowedHosts: ["api.github.com"]
  });
  const winAllow = buildWindowsRestrictedInvocation(allowSpec, "node", ["-v"], { proxyPort: 8899 });
  assert.equal(winAllow.env.NO_PROXY, "");

  const loopSpec = createSandboxSpec({
    cwd: os.tmpdir(),
    projectRoot: os.tmpdir(),
    tier: "os-sandbox",
    network: "loopback"
  });
  const winLoop = buildWindowsRestrictedInvocation(loopSpec, "node", ["-v"], { proxyPort: 8899 });
  assert.equal(winLoop.env.NO_PROXY, "localhost,127.0.0.1,::1");
});

test("B-P1-3 & B-P1-8: 容器 isolatedProxyPort 独立透传隔离且 CONNECT 提前断连不崩宿主", async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-ctr-iso-"));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));

  const capturedProxyPorts = [];
  const fakeContainerProbe = {
    platform: "linux",
    currentlySandboxed: false,
    tiers: [{ tier: "container", label: "container", engine: "docker", available: true, kernelIsolated: true, detail: "ok" }],
    byTier: {
      host: { tier: "host", engine: "host", available: false, kernelIsolated: false },
      "os-sandbox": { tier: "os-sandbox", engine: null, available: false, kernelIsolated: false },
      container: { tier: "container", engine: "docker", available: true, kernelIsolated: true }
    }
  };

  const session = createSandboxSession({
    platform: "linux",
    probeImpl: async () => fakeContainerProbe,
    containerFactory: (cfg) => {
      capturedProxyPorts.push(cfg.proxyPort);
      return {
        async exec(cmd, args) {
          return {
            ok: true,
            exitCode: 0,
            signal: null,
            timedOut: false,
            aborted: false,
            durationMs: 1,
            stdout: `${cmd}:${args.join(" ")}:${cfg.proxyPort}`,
            stderr: "",
            requestedTier: cfg.spec.tier,
            effectiveTier: "container",
            fallbackUsed: false,
            kernelIsolated: true,
            networkEnforcedByKernel: false,
            networkIsolationMode: "proxy-env",
            engine: "docker",
            tierRank: 2,
            proxyDenials: [],
            blockedBySandbox: false,
            escalation: null
          };
        },
        async dispose() {}
      };
    }
  });
  t.after(() => session.dispose());

  const [r1, r2] = await Promise.all([
    session.exec(
      createSandboxSpec({ cwd: ws, projectRoot: ws, tier: "container", network: "allowlist", allowedHosts: ["a.example.com"] }),
      { command: "echo", args: ["a"], isolatedProxy: true }
    ),
    session.exec(
      createSandboxSpec({ cwd: ws, projectRoot: ws, tier: "container", network: "allowlist", allowedHosts: ["b.example.com"] }),
      { command: "echo", args: ["b"], isolatedProxy: true }
    )
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(capturedProxyPorts.length, 2);
  assert.ok(capturedProxyPorts[0] > 0 && capturedProxyPorts[1] > 0);
  assert.notEqual(capturedProxyPorts[0], capturedProxyPorts[1], "并发隔离请求应分派独立过滤代理端口");

  // B-P1-8: CONNECT 等待异步 DNS 窗口期客户端立即 resetAndDestroy 不得引发未捕获 socket error
  let resolvedCount = 0;
  const proxy = createNetworkFilterProxy({
    policy: "allowlist",
    allowedHosts: ["slow.example.test"],
    lookupImpl: async () =>
      await new Promise((resolve) => {
        setTimeout(() => {
          resolvedCount += 1;
          resolve([{ address: "93.184.216.34", family: 4 }]);
        }, 35);
      })
  });
  await proxy.start();
  t.after(() => proxy.close());

  await new Promise((resolve) => {
    const client = net.connect({ host: "127.0.0.1", port: proxy.port }, () => {
      client.write("CONNECT slow.example.test:443 HTTP/1.1\r\nHost: slow.example.test:443\r\n\r\n");
      setTimeout(() => {
        client.resetAndDestroy();
        resolve();
      }, 8);
    });
    client.on("error", () => {
      // catch-ok: 测试端主动 RST 后忽略本地客户端关闭事件
      resolve();
    });
  });

  await new Promise((r) => setTimeout(r, 60));
  assert.equal(resolvedCount, 1);
  assert.equal(proxy.running, true);
});

test("sandbox allowlist regression: loopback non-loopback IP block, HTTP proxy teardown/errors, denial-classifier non-escalatables, bwrap bridge ELECTRON_RUN_AS_NODE, and session idle timeout", async (t) => {
  // 1) loopback policy rejects *.localhost resolving to non-loopback IP unless explicitly allowlisted
  const blockedLoop = await resolveAndValidateTarget("evil.localhost", 8080, {
    policy: "loopback",
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  assert.equal(blockedLoop.allowed, false);
  assert.equal(blockedLoop.code, "HOST_NOT_ALLOWED");
  assert.equal(blockedLoop.resolvedIp, "93.184.216.34");

  const okLoop = await resolveAndValidateTarget("app.localhost", 8080, {
    policy: "loopback",
    lookupImpl: async () => [{ address: "127.0.0.1", family: 4 }]
  });
  assert.equal(okLoop.allowed, true);

  const allowlistedLoop = await resolveAndValidateTarget("api.example.com", 443, {
    policy: "loopback",
    allowedHosts: ["api.example.com"],
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  assert.equal(allowlistedLoop.allowed, true);

  // 2) HTTP proxy tracks sockets, handles client abort during async DNS, and handles abrupt upstream response drop
  let releaseDns;
  let dnsStarted;
  const dnsStartedPromise = new Promise((r) => { dnsStarted = r; });
  const badUpstream = net.createServer((sock) => {
    sock.write("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial");
    setTimeout(() => sock.resetAndDestroy(), 15);
  });
  await new Promise((r) => badUpstream.listen(0, "127.0.0.1", r));
  const badPort = badUpstream.address().port;
  t.after(() => new Promise((r) => badUpstream.close(r)));

  const httpProxy = createNetworkFilterProxy({
    policy: "allowlist",
    allowedHosts: ["slow-http.test", "drop-http.test"],
    allowLoopback: true,
    lookupImpl: async (host) => {
      if (host === "slow-http.test") {
        dnsStarted();
        return await new Promise((r) => { releaseDns = () => r([{ address: "93.184.216.34", family: 4 }]); });
      }
      return [{ address: "127.0.0.1", family: 4 }];
    }
  });
  await httpProxy.start();
  t.after(() => httpProxy.close());

  const reqAbort = http.request({ host: "127.0.0.1", port: httpProxy.port, path: "http://slow-http.test/x" });
  reqAbort.on("error", () => {
    // catch-ok: 客户端主动中断等待中的 HTTP 请求
  });
  reqAbort.end();
  await dnsStartedPromise;
  reqAbort.destroy();
  releaseDns();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(httpProxy.running, true);

  await new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port: httpProxy.port, path: `http://drop-http.test:${badPort}/` }, (res) => {
      res.resume();
      res.on("end", resolve);
      res.on("error", resolve);
      res.on("close", resolve);
    });
    req.on("error", resolve);
    req.end();
  });
  assert.equal(httpProxy.running, true);

  // 3) classifySandboxDenial marks Fake-IP, private/loopback, resolvedIp, and DNS_FAILED as non-escalatable
  const baseSpec = createSandboxSpec({ cwd: repoRoot, projectRoot: repoRoot, tier: "host", network: "allowlist", allowedHosts: [] });
  for (const denial of [
    { code: "HOST_NOT_ALLOWED", host: "198.18.0.5", target: "198.18.0.5:443", reason: "fake" },
    { code: "HOST_NOT_ALLOWED", host: "127.0.0.1", target: "127.0.0.1:80", reason: "loop" },
    { code: "HOST_NOT_ALLOWED", host: "169.254.169.254", target: "169.254.169.254:80", reason: "meta" },
    { code: "HOST_NOT_ALLOWED", host: "evil.localhost", target: "evil.localhost:80", resolvedIp: "10.0.0.1", reason: "rebind" },
    { code: "DNS_FAILED", host: "nxdomain.example", target: "nxdomain.example:443", reason: "dns failed" }
  ]) {
    const esc = classifySandboxDenial({ exitCode: 1, stderr: "", spec: baseSpec, command: "curl x", proxyDenials: [denial] });
    assert.ok(esc, `expected escalation object for ${JSON.stringify(denial)}`);
    assert.equal(esc.escalatable, false, `expected escalatable=false for ${JSON.stringify(denial)}`);
    assert.equal(esc.suggestedSpec, null, `expected suggestedSpec=null for ${JSON.stringify(denial)}`);
  }

  // 4) bwrap UDS bridge injects ELECTRON_RUN_AS_NODE=1 for process.execPath and deletes it for non-execPath child cmd
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-bwrap-electron-"));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  const bwrapInv = buildLinuxBwrapInvocation(
    createSandboxSpec({ cwd: ws, projectRoot: ws, tier: "os-sandbox", network: "allowlist", allowedHosts: ["api.example.com"] }),
    "echo",
    ["ok"],
    {
      bwrapPath: "/usr/bin/bwrap",
      nodePath: process.execPath,
      kernelProxyBridge: { hostSocketPath: path.join(ws, "p.sock"), guestSocketPath: "/tmp/.eqx.sock" },
      baseEnv: {}
    }
  );
  assert.equal(bwrapInv.env.ELECTRON_RUN_AS_NODE, "1");
  const scriptIdx = bwrapInv.args.indexOf("-e");
  assert.ok(scriptIdx >= 0);
  const bridgeScript = bwrapInv.args[scriptIdx + 1];
  assert.match(bridgeScript, /if\(cmd!==process\.execPath\)delete env\.ELECTRON_RUN_AS_NODE/);

  // 5) Real runtime check of SandboxSession.runSpawnInvocation enforcing outputIdleTimeoutMs
  const { spawn } = await import("node:child_process");
  const idleSession = createSandboxSession({
    platform: process.platform,
    enableNetworkProxy: false,
    probeImpl: async () => ({
      platform: process.platform,
      currentlySandboxed: false,
      tiers: [],
      byTier: {
        host: { tier: "host", engine: "host", available: true, kernelIsolated: false },
        "os-sandbox": { tier: "os-sandbox", engine: "bwrap", binary: "/usr/bin/bwrap", available: true, kernelIsolated: true }
      }
    }),
    spawnImpl: () =>
      spawn(process.execPath, ["-e", "process.stdout.write('tick\\n'); setTimeout(() => {}, 5000);"], {
        stdio: ["ignore", "pipe", "pipe"]
      })
  });
  t.after(() => idleSession.dispose());
  const idleSpec = createSandboxSpec({
    cwd: ws,
    projectRoot: ws,
    tier: "os-sandbox",
    network: "none",
    timeoutMs: 4000,
    outputIdleTimeoutMs: 150
  });
  const idleRes = await idleSession.exec(idleSpec, { command: "echo", args: ["silent"] });
  assert.equal(idleRes.timedOut, true);
  assert.equal(idleRes.idleTimedOut, true);
  assert.ok(idleRes.durationMs < 2500, `idle watchdog should terminate promptly (got ${idleRes.durationMs}ms)`);
});

