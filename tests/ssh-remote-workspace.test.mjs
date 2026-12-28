import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  buildSshInvocation,
  createSandboxSession,
  executeInSandbox
} from "#sandbox";
import {
  createSandboxSpec
} from "#protocol/sandbox-spec";
import {
  validateSshConfigPath
} from "#protocol/ssh-core";
import {
  DEFAULT_EQUAXIS_PACKAGE,
  DEFAULT_REMOTE_TUNNEL_SPECS,
  REMOTE_WORKSPACE_CHANNELS,
  bootstrapRemoteRuntime,
  buildRecommendedTunnelMappings,
  buildRemoteBootstrapScript,
  createSshTunnelManager,
  inspectRemoteWorkspaceConnection,
  parseBootstrapProbeOutput,
  validateNpmPackageSpec,
  validateRemoteWorkspacePath,
  validateSshHostAlias,
  validateTcpPort
} from "../src/ssh-remote-workspace.mjs";

function makeTempDir(t, prefix = "equaxis-ssh-ws-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function reserveFreeLoopbackPorts(count) {
  const servers = [];
  try {
    const ports = [];
    for (let i = 0; i < count; i += 1) {
      const server = net.createServer();
      server.unref();
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      servers.push(server);
      ports.push(server.address().port);
    }
    return ports;
  } finally {
    await Promise.all(
      servers.map(
        (server) =>
          new Promise((resolve) => {
            server.close(() => resolve());
          })
      )
    );
  }
}

function createFakeChild({ pid = 42000, emitExitOnKill = true, immediateExitCode = null, startupError = null, stderrText = "" } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.killed = false;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killCalls = [];

  child.kill = (signal = "SIGTERM") => {
    child.killCalls.push(signal);
    child.killed = true;
    if (emitExitOnKill && child.exitCode === null && child.signalCode === null) {
      child.signalCode = signal;
      queueMicrotask(() => {
        child.emit("exit", null, signal);
        child.emit("close", null, signal);
      });
    }
    return true;
  };

  if (stderrText) {
    queueMicrotask(() => {
      child.stderr.write(stderrText);
    });
  }
  if (startupError) {
    queueMicrotask(() => {
      child.emit("error", startupError);
    });
  } else if (immediateExitCode !== null) {
    queueMicrotask(() => {
      child.exitCode = immediateExitCode;
      child.emit("exit", immediateExitCode, null);
      child.emit("close", immediateExitCode, null);
    });
  }

  return child;
}

function makeProbeStdout({
  osName = "Linux",
  arch = "x86_64",
  remoteDir = "/srv/app",
  writable = "1",
  nodeBin = "/usr/local/bin/node",
  nodeVersion = "v22.19.0",
  nodeMajor = "22",
  nodeOk = "1",
  npmBin = "/usr/local/bin/npm",
  equaxisBin = "/usr/local/bin/equaxis",
  equaxisVersion = "0.6.0",
  equaxisOk = "1",
  equaxisAction = "present",
  nativeBin = "/srv/app/crates/equaxis-native/target/release/equaxis-native",
  nativeOk = "1",
  nativeAction = "present"
} = {}) {
  return [
    "__EQUAXIS_BOOTSTRAP_BEGIN__",
    `os=${osName}`,
    `arch=${arch}`,
    `remote_dir=${remoteDir}`,
    `remote_dir_writable=${writable}`,
    `node_bin=${nodeBin}`,
    `node_version=${nodeVersion}`,
    `node_major=${nodeMajor}`,
    `node_ok=${nodeOk}`,
    `npm_bin=${npmBin}`,
    `equaxis_bin=${equaxisBin}`,
    `equaxis_version=${equaxisVersion}`,
    `equaxis_ok=${equaxisOk}`,
    `equaxis_action=${equaxisAction}`,
    `native_bin=${nativeBin}`,
    `native_ok=${nativeOk}`,
    `native_action=${nativeAction}`,
    "__EQUAXIS_BOOTSTRAP_END__"
  ].join("\n");
}

test("validateSshHostAlias and validateRemoteWorkspacePath enforce strict injection guards", () => {
  assert.equal(validateSshHostAlias("prod-gpu"), "prod-gpu");
  assert.equal(validateSshHostAlias("dev_vm.internal"), "dev_vm.internal");
  assert.equal(validateSshHostAlias("deploy@10.0.1.42"), "deploy@10.0.1.42");
  assert.equal(validateSshHostAlias("[::1]"), "[::1]");
  assert.equal(validateSshHostAlias("ubuntu@[2001:db8::1]"), "ubuntu@[2001:db8::1]");

  const unsafeHosts = [
    "",
    "   ",
    null,
    undefined,
    123,
    "-oProxyCommand=calc",
    " -oPermitLocalCommand=yes",
    "user@-oProxyCommand=id",
    "@missing-user",
    "missing-host@",
    "a@b@c",
    "host\0evil",
    "host\nid",
    "host\r\nid",
    "host\tid",
    "host;id",
    "host|cat",
    "host&bg",
    "host$(id)",
    "host`id`",
    "host>out",
    "host<in",
    "host with space",
    "prod-*",
    "host?",
    "!bastion",
    ".",
    "..",
    "foo..bar",
    "host/path",
    "host\\path",
    "host[0]",
    "host{a,b}",
    "host'quote",
    'host"quote',
    "~root",
    "host#comment",
    "a".repeat(256)
  ];
  for (const badHost of unsafeHosts) {
    assert.throws(
      () => validateSshHostAlias(badHost),
      /Invalid|Unsafe/i,
      `Expected host rejection for ${JSON.stringify(badHost)}`
    );
  }

  assert.equal(validateRemoteWorkspacePath("/srv/app/"), "/srv/app");
  assert.equal(validateRemoteWorkspacePath("/srv//repos/equaxis-agent"), "/srv/repos/equaxis-agent");
  assert.equal(validateRemoteWorkspacePath("/"), "/");
  assert.equal(validateRemoteWorkspacePath("~"), "~");
  assert.equal(validateRemoteWorkspacePath("~/workspace/app/"), "~/workspace/app");
  assert.equal(validateRemoteWorkspacePath("projects/app..v2"), "projects/app..v2");
  assert.equal(validateRemoteWorkspacePath("/srv/my workspace"), "/srv/my workspace");

  const unsafePaths = [
    "",
    "   ",
    null,
    undefined,
    42,
    "-rf",
    " -oProxyCommand=id",
    "--no-preserve-root",
    "/srv/app\0",
    "/srv/app\nid",
    "/srv/app\rid",
    "/srv/app\tid",
    "/srv/app; rm -rf /",
    "/srv/app | cat",
    "/srv/app && id",
    "/srv/app $HOME",
    "/srv/app $(id)",
    "/srv/app `id`",
    "/srv/app > /tmp/pwn",
    "/srv/app < /etc/passwd",
    "/srv/app(1)",
    "/srv/app{a,b}",
    "/srv/app's",
    '/srv/app"q',
    "/srv\\bad",
    "../etc",
    "/srv/../etc",
    "/srv/app/..",
    "~/../etc",
    "..",
    "~root/.ssh",
    "/tmp/~user"
  ];
  for (const badPath of unsafePaths) {
    assert.throws(
      () => validateRemoteWorkspacePath(badPath),
      /Invalid|Unsafe/i,
      `Expected path rejection for ${JSON.stringify(badPath)}`
    );
  }

  assert.equal(validateNpmPackageSpec("equaxis-agent"), "equaxis-agent");
  assert.equal(validateNpmPackageSpec("@equaxis/agent@0.6.0"), "@equaxis/agent@0.6.0");
  assert.throws(() => validateNpmPackageSpec("equaxis-agent; id"), /Invalid|Unsafe/i);
  assert.throws(() => validateNpmPackageSpec("-g"), /Invalid|Unsafe/i);

  assert.equal(validateTcpPort(30241), 30241);
  assert.equal(validateTcpPort("5173"), 5173);
  for (const badPort of [0, -1, 65536, 80.5, "8080;id", "", null, undefined, false, NaN]) {
    assert.throws(() => validateTcpPort(badPort), /Invalid/i);
  }
});

test("buildRemoteBootstrapScript generates idempotent POSIX shell script and rejects bashisms or unsafe inputs", () => {
  const script = buildRemoteBootstrapScript({
    remoteDir: "~/projects/equaxis app",
    installNative: true,
    equaxisPackage: "@equaxis/agent"
  });

  assert.match(script, /^#!\/bin\/sh\nset -eu\b/);
  assert.ok(!script.includes("set -euo pipefail"), "must remain POSIX /bin/sh compatible without pipefail");
  assert.ok(!script.includes("[["), "must avoid bash-only [[ ]]");
  assert.ok(script.includes('mkdir -p "$EQX_TARGET_DIR"'));
  assert.ok(script.includes('"${HOME:-$(pwd)}/"\'projects/equaxis app\''));
  assert.ok(script.includes("uname -s"));
  assert.ok(script.includes("uname -m"));
  assert.ok(script.includes('if [ "$EQX_NODE_MAJOR" -ge 22 ]; then'));
  assert.ok(script.includes("command -v equaxis"));
  assert.ok(script.includes("command -v equaxis-native"));
  assert.ok(script.includes("'@equaxis/agent'"));
  // 幂等前提：仅当二进制缺失（-z）时才执行安装或 cargo 编译
  assert.ok(script.includes('if [ -z "$EQX_CLI_BIN" ]; then'));
  assert.ok(script.includes('if [ -z "$EQX_NATIVE_BIN" ]; then'));
  assert.ok(script.includes("__EQUAXIS_BOOTSTRAP_BEGIN__"));
  assert.ok(script.includes("__EQUAXIS_BOOTSTRAP_END__"));

  const probeOnlyScript = buildRemoteBootstrapScript({
    remoteDir: "/srv/app",
    installNative: false,
    installEquaxis: false
  });
  assert.ok(probeOnlyScript.includes("if [ 0 -eq 1 ] && [ \"$EQX_NODE_OK\" -eq 1 ]"));
  assert.ok(probeOnlyScript.includes("if [ 0 -eq 1 ]; then"));

  assert.throws(
    () => buildRemoteBootstrapScript({ remoteDir: "/srv/../etc" }),
    /traversal|Unsafe/i
  );
  assert.throws(
    () => buildRemoteBootstrapScript({ remoteDir: "/srv/app", equaxisPackage: "equaxis; id" }),
    /Invalid|Unsafe/i
  );
});

test("bootstrapRemoteRuntime supports dryRun and multi-arch offline execImpl probe parsing", async () => {
  let execCalls = 0;
  const dryRes = await bootstrapRemoteRuntime({
    host: "prod-gpu",
    remoteDir: "/srv/app",
    platform: "linux",
    sshPath: "/usr/bin/ssh",
    dryRun: true,
    execImpl: async () => {
      execCalls += 1;
      return { stdout: "", stderr: "" };
    }
  });

  assert.equal(execCalls, 0, "dryRun must never invoke execImpl");
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.executed, false);
  assert.equal(dryRes.command, "/usr/bin/ssh");
  assert.ok(dryRes.args.includes("BatchMode=yes"));
  assert.ok(dryRes.args.includes("--"));
  assert.equal(dryRes.args[dryRes.args.indexOf("--") + 1], "prod-gpu");
  assert.match(dryRes.commandLine, /BatchMode=yes/);
  assert.ok(Array.isArray(dryRes.plan.steps) && dryRes.plan.steps.length >= 4);
  assert.equal(dryRes.probe, null);

  // 非法 host / path 在 dryRun 模式下仍必须 fail-closed 拦截
  await assert.rejects(
    () => bootstrapRemoteRuntime({ host: "-oProxyCommand=calc", remoteDir: "/srv/app", dryRun: true }),
    /Unsafe|Invalid/i
  );
  await assert.rejects(
    () => bootstrapRemoteRuntime({ host: "prod-gpu", remoteDir: "/srv/app;id", dryRun: true }),
    /Unsafe|Invalid/i
  );

  // 多架构（Linux aarch64 + macOS arm64 + Node 20 不满足 + 回调式 execImpl）
  const linuxArmRes = await bootstrapRemoteRuntime({
    host: "deploy@arm-node",
    remoteDir: "/opt/work",
    platform: "win32",
    execImpl: (_cmd, _args, _opts, cb) => {
      cb(
        null,
        `Welcome MOTD\n${makeProbeStdout({
          osName: "Linux",
          arch: "aarch64",
          remoteDir: "/opt/work",
          nodeVersion: "v22.20.1",
          nodeMajor: "22",
          equaxisAction: "installed_user",
          nativeAction: "built_release"
        })}\n`,
        ""
      );
    }
  });
  assert.equal(linuxArmRes.ok, true);
  assert.equal(linuxArmRes.ready, true);
  assert.equal(linuxArmRes.os, "linux");
  assert.equal(linuxArmRes.arch, "arm64");
  assert.equal(linuxArmRes.node.supported, true);
  assert.equal(linuxArmRes.node.major, 22);
  assert.equal(linuxArmRes.equaxis.available, true);
  assert.equal(linuxArmRes.equaxis.action, "installed_user");
  assert.equal(linuxArmRes.equaxisNative.executable, true);
  assert.equal(linuxArmRes.equaxisNative.action, "built_release");
  assert.deepEqual(linuxArmRes.missingRequirements, []);

  // Node 20 + 缺失 equaxis-native
  const macOldNode = await bootstrapRemoteRuntime({
    host: "mac-mini",
    remoteDir: "~/repo",
    execImpl: async () => ({
      stdout: makeProbeStdout({
        osName: "Darwin",
        arch: "arm64",
        remoteDir: "/Users/dev/repo",
        nodeVersion: "v20.18.0",
        nodeMajor: "20",
        nodeOk: "0",
        equaxisBin: "",
        equaxisVersion: "",
        equaxisOk: "0",
        equaxisAction: "missing_prereq",
        nativeBin: "",
        nativeOk: "0",
        nativeAction: "unavailable_source_or_cargo"
      }),
      stderr: ""
    })
  });
  assert.equal(macOldNode.ok, true);
  assert.equal(macOldNode.ready, false);
  assert.equal(macOldNode.os, "darwin");
  assert.equal(macOldNode.arch, "arm64");
  assert.equal(macOldNode.node.supported, false);
  assert.deepEqual(macOldNode.missingRequirements, ["node>=22", "equaxis", "equaxis-native"]);

  // JSON 输出与密钥脱敏检查
  const parsedJson = parseBootstrapProbeOutput(
    JSON.stringify({
      os: "Linux",
      arch: "amd64",
      nodeVersion: "v24.0.0",
      equaxis: { available: true, version: "0.6.0" },
      equaxisNative: { executable: true }
    })
  );
  assert.equal(parsedJson.os, "linux");
  assert.equal(parsedJson.arch, "x64");
  assert.equal(parsedJson.ready, true);

  // 执行异常应安全返回 ok=false 且脱敏凭据
  const failRes = await bootstrapRemoteRuntime({
    host: "prod-gpu",
    remoteDir: "/srv/app",
    execImpl: async () => {
      throw new Error("ssh failed: password=my-secret-pass sk-ant-secret1234567890");
    }
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.ready, false);
  assert.ok(!failRes.error.includes("my-secret-pass"));
  assert.ok(!failRes.error.includes("sk-ant-secret1234567890"));
});

test("createSshTunnelManager enforces 127.0.0.1 binding, rejects non-loopback, detects port conflicts, and cleans up via stopAll", async (t) => {
  const spawned = [];
  let nextPid = 51000;
  const mockSpawn = (cmd, args, opts) => {
    const child = createFakeChild({ pid: nextPid++ });
    spawned.push({ cmd, args, opts, child });
    return child;
  };

  let probeHealthy = true;
  const manager = createSshTunnelManager({
    spawnImpl: mockSpawn,
    probeImpl: async ({ localPort }) => ({
      ok: probeHealthy,
      latencyMs: 3,
      detail: `checked 127.0.0.1:${localPort}`
    }),
    sshPath: "/usr/bin/ssh"
  });
  t.after(async () => {
    await manager.stopAll();
  });

  // 1. 为 File / Diff / PTY / Preview 建立多条严格绑定 127.0.0.1 的隧道
  const [filePort, diffPort, ptyPort, previewPort, racePort] = await reserveFreeLoopbackPorts(5);
  const tFile = await manager.openTunnel({
    channel: "file",
    host: "prod-gpu",
    user: "deploy",
    localPort: filePort,
    remotePort: 30241,
    bindHost: "localhost"
  });
  const tDiff = await manager.openTunnel({
    channel: "diff",
    host: "prod-gpu",
    localPort: diffPort,
    remotePort: 30242
  });
  const tPty = await manager.openTunnel({
    channel: "pty",
    host: "prod-gpu",
    localPort: ptyPort,
    remotePort: 30243
  });
  const tPreview = await manager.openTunnel({
    channel: "preview",
    host: "prod-gpu",
    localPort: previewPort,
    remotePort: 5173
  });

  assert.equal(manager.listTunnels().length, 4);
  for (const tunnel of [tFile, tDiff, tPty, tPreview]) {
    assert.equal(tunnel.localHost, "127.0.0.1");
    assert.equal(tunnel.remoteHost, "127.0.0.1");
    assert.ok(tunnel.args.includes("-N"));
    assert.ok(tunnel.args.includes("BatchMode=yes"));
    assert.ok(tunnel.args.includes("ExitOnForwardFailure=yes"));
    const lIdx = tunnel.args.indexOf("-L");
    assert.ok(lIdx !== -1);
    assert.equal(tunnel.args[lIdx + 1], `127.0.0.1:${tunnel.localPort}:127.0.0.1:${tunnel.remotePort}`);
    assert.ok(!tunnel.args.some((a) => a.includes("0.0.0.0")));
  }

  // 2. 拒绝任何非 loopback 本地或远端绑定地址
  for (const badBind of ["0.0.0.0", "::", "*", "192.168.1.10", "10.0.0.5", "169.254.169.254", "evil.com", "::1", "127.0.0.2"]) {
    await assert.rejects(
      () =>
        manager.openTunnel({
          channel: "preview",
          host: "prod-gpu",
          localPort: 41209,
          remotePort: 5173,
          bindAddress: badBind
        }),
      /non-loopback/i,
      `Expected non-loopback rejection for bindAddress=${badBind}`
    );
    await assert.rejects(
      () =>
        manager.openTunnel({
          channel: "preview",
          host: "prod-gpu",
          localPort: 41209,
          remotePort: 5173,
          remoteHost: badBind
        }),
      /non-loopback/i,
      `Expected non-loopback rejection for remoteHost=${badBind}`
    );
  }

  // 3. 拒绝非法 host / 非法端口
  await assert.rejects(
    () => manager.openTunnel({ host: "-oProxyCommand=calc", localPort: 41210, remotePort: 8000 }),
    /Unsafe|Invalid/i
  );
  await assert.rejects(
    () => manager.openTunnel({ host: "prod-gpu", localPort: 0, remotePort: 8000 }),
    /Invalid/i
  );
  await assert.rejects(
    () => manager.openTunnel({ host: "prod-gpu", localPort: 41210, remotePort: 70000 }),
    /Invalid/i
  );

  // 4. 同端口冲突检测（管理器内已占用的端口 + 并发竞争 + OS 真实 EADDRINUSE 端口占用）
  await assert.rejects(
    () =>
      manager.openTunnel({
        channel: "preview",
        host: "prod-gpu",
        localPort: filePort,
        remotePort: 9999
      }),
    /conflicts|in use/i
  );

  const concurrent = await Promise.allSettled([
    manager.openTunnel({ channel: "file", host: "prod-gpu", localPort: racePort, remotePort: 8001 }),
    manager.openTunnel({ channel: "diff", host: "prod-gpu", localPort: racePort, remotePort: 8002 })
  ]);
  assert.equal(concurrent.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(concurrent.filter((r) => r.status === "rejected").length, 1);

  const occupiedServer = net.createServer();
  await new Promise((resolve) => occupiedServer.listen(0, "127.0.0.1", resolve));
  const occupiedPort = occupiedServer.address().port;
  try {
    await assert.rejects(
      () =>
        manager.openTunnel({
          channel: "pty",
          host: "prod-gpu",
          localPort: occupiedPort,
          remotePort: 30243
        }),
      /already in use|EADDRINUSE/i
    );
  } finally {
    await new Promise((resolve) => occupiedServer.close(resolve));
  }

  // 5. 健康检查（单隧道 + 全部 + 异常状态）
  const healthOne = await manager.checkTunnelHealth(tFile.id);
  assert.equal(healthOne.ok, true);
  assert.equal(healthOne.alive, true);
  assert.equal(healthOne.reachable, true);

  probeHealthy = false;
  const healthAllUnhealthy = await manager.checkTunnelHealth();
  assert.equal(healthAllUnhealthy.ok, false);
  assert.equal(healthAllUnhealthy.total, 5);
  assert.equal(healthAllUnhealthy.unhealthy, 5);

  const missingHealth = await manager.checkTunnelHealth("nonexistent-tunnel");
  assert.equal(missingHealth.ok, false);
  assert.equal(missingHealth.status, "not_found");

  // 6. 单隧道关闭后释放本地端口可重新绑定
  const closeRes = await manager.closeTunnel(tPty.id);
  assert.equal(closeRes.closed, true);
  assert.equal(manager.listTunnels().length, 4);
  const reopenedPty = await manager.openTunnel({
    channel: "pty",
    host: "prod-gpu",
    localPort: ptyPort,
    remotePort: 30243
  });
  assert.equal(reopenedPty.localPort, ptyPort);
  assert.equal(manager.listTunnels().length, 5);

  // 7. stopAll 统一终止全部子进程并支持幂等重复调用
  const stopSummary = await manager.stopAll();
  assert.equal(stopSummary.stopped, 5);
  assert.equal(manager.listTunnels().length, 0);
  for (const item of spawned) {
    assert.deepEqual(item.child.killCalls, ["SIGTERM"]);
  }

  const secondStop = await manager.stopAll();
  assert.equal(secondStop.stopped, 0);
});

test("createSshTunnelManager handles startup failure, default loopback TCP probe, and non-emitting mock kill", async (t) => {
  const [failPort] = await reserveFreeLoopbackPorts(1);
  const failingManager = createSshTunnelManager({
    spawnImpl: () =>
      createFakeChild({
        pid: 52001,
        immediateExitCode: 255,
        stderrText: `bind [127.0.0.1]:${failPort}: Address already in use`
      })
  });

  await assert.rejects(
    () =>
      failingManager.openTunnel({
        channel: "preview",
        host: "prod-gpu",
        localPort: failPort,
        remotePort: 5173
      }),
    /failed to start/i
  );
  assert.equal(failingManager.listTunnels().length, 0);

  // 启动后模拟远端隧道监听 127.0.0.1，检验默认 TCP probe 与无 exit 事件的 mock kill 清理
  const localEchoServer = net.createServer((sock) => sock.end());
  await new Promise((resolve) => localEchoServer.listen(0, "127.0.0.1", resolve));
  const targetPort = localEchoServer.address().port;
  t.after(async () => {
    await new Promise((resolve) => localEchoServer.close(resolve));
  });

  const nonEmittingChild = createFakeChild({ pid: 52002, emitExitOnKill: false });
  const tcpProbeManager = createSshTunnelManager({
    spawnImpl: () => nonEmittingChild
  });
  t.after(async () => {
    await tcpProbeManager.stopAll();
  });

  const tunnel = await tcpProbeManager.openTunnel({
    channel: "file",
    host: "prod-gpu",
    localPort: targetPort,
    remotePort: 30241,
    checkLocalPortConflict: false
  });
  const tcpHealth = await tcpProbeManager.checkTunnelHealth(tunnel.id);
  assert.equal(tcpHealth.ok, true);
  assert.equal(tcpHealth.reachable, true);

  const stopped = await tcpProbeManager.stopAll({ graceMs: 15 });
  assert.equal(stopped.stopped, 1);
  assert.equal(tcpProbeManager.listTunnels().length, 0);
  assert.deepEqual(nonEmittingChild.killCalls, ["SIGTERM"]);
});

test("inspectRemoteWorkspaceConnection composes #sandbox/ssh-backend config, preflight check, recommended tunnels, and never leaks secrets", async (t) => {
  const dir = makeTempDir(t);
  const sshConfigPath = path.join(dir, "config");
  fs.writeFileSync(
    sshConfigPath,
    [
      "Host *",
      "  ServerAliveInterval 60",
      "Host -evil-host",
      "  HostName 192.0.2.1",
      "Host prod-gpu staging-gpu",
      "  HostName 10.0.1.42",
      "  User deploy",
      "  Port 2222",
      "  IdentityFile ~/.ssh/id_ed25519_super_secret"
    ].join("\n"),
    "utf8"
  );

  const fakePem = "-----BEGIN OPENSSH PRIVATE KEY-----\nabc123secretkeymaterial\n-----END OPENSSH PRIVATE KEY-----";
  let capturedArgs = null;
  const inspection = await inspectRemoteWorkspaceConnection({
    host: "prod-gpu",
    remoteDir: "/srv/equaxis-work",
    sshConfigPath,
    execImpl: async (_cmd, args) => {
      capturedArgs = args;
      return {
        stdout: makeProbeStdout({
          osName: "Linux",
          arch: "x86_64",
          remoteDir: "/srv/equaxis-work",
          nodeVersion: "v22.19.0",
          nodeMajor: "22"
        }),
        stderr: `debug password=hunter2-secret Bearer secret-bearer-token-12345 ${fakePem}`
      };
    }
  });

  assert.equal(inspection.ok, true);
  assert.equal(inspection.ready, true);
  assert.equal(inspection.host, "prod-gpu");
  assert.equal(inspection.remoteDir, "/srv/equaxis-work");

  assert.equal(inspection.sshConfig.alias, "prod-gpu");
  assert.equal(inspection.sshConfig.configured, true);
  assert.equal(inspection.sshConfig.configuredHostsCount, 2);
  assert.equal(inspection.sshConfig.hostName, "10.0.1.42");
  assert.equal(inspection.sshConfig.user, "deploy");
  assert.equal(inspection.sshConfig.port, 2222);
  assert.equal(inspection.sshConfig.identityConfigured, true);
  assert.equal("identityFile" in inspection.sshConfig, false);

  // 确认调用参数继承了配置中的 user/port，并通过 -F 转发自定义 sshConfigPath，同时未把 identityFile 路径泄露进返回或 args
  assert.ok(capturedArgs.includes("-p"));
  assert.ok(capturedArgs.includes("2222"));
  const fIdx = capturedArgs.indexOf("-F");
  assert.notEqual(fIdx, -1, "inspectRemoteWorkspaceConnection must forward custom sshConfigPath via -F");
  assert.equal(capturedArgs[fIdx + 1], sshConfigPath);
  assert.ok(capturedArgs.includes("deploy@prod-gpu"));
  assert.ok(!capturedArgs.some((a) => String(a).includes("id_ed25519_super_secret")));

  // 验证推荐隧道覆盖 4 个标准通道且全量绑定 127.0.0.1
  assert.deepEqual(
    inspection.recommendedTunnels.map((item) => item.channel),
    REMOTE_WORKSPACE_CHANNELS
  );
  assert.equal(inspection.recommendedTunnels.length, DEFAULT_REMOTE_TUNNEL_SPECS.length);
  for (const tunnelSpec of inspection.recommendedTunnels) {
    assert.equal(tunnelSpec.localHost, "127.0.0.1");
    assert.equal(tunnelSpec.remoteHost, "127.0.0.1");
    assert.equal(
      tunnelSpec.forwardSpec,
      `127.0.0.1:${tunnelSpec.localPort}:127.0.0.1:${tunnelSpec.remotePort}`
    );
    assert.ok(tunnelSpec.sshArgs.includes("-N"));
    assert.ok(tunnelSpec.sshArgs.includes("BatchMode=yes"));
    assert.ok(tunnelSpec.sshArgs.includes("ExitOnForwardFailure=yes"));
    assert.ok(tunnelSpec.sshArgs.includes("-L"));
    assert.ok(tunnelSpec.sshArgs.includes(tunnelSpec.forwardSpec));
    const tfIdx = tunnelSpec.sshArgs.indexOf("-F");
    assert.notEqual(tfIdx, -1, "recommendedTunnels must include -F <sshConfigPath>");
    assert.equal(tunnelSpec.sshArgs[tfIdx + 1], sshConfigPath);
    assert.ok(tfIdx < tunnelSpec.sshArgs.indexOf("--"));
    assert.ok(tunnelSpec.sshArgs.includes("deploy@prod-gpu"));
    assert.ok(!tunnelSpec.sshArgs.some((a) => a.includes("0.0.0.0")));
  }

  // 严禁私钥路径、私钥内容或明文口令/Bearer Token 出现在任何返回字段中
  const serialized = JSON.stringify(inspection);
  assert.ok(!serialized.includes("id_ed25519_super_secret"));
  assert.ok(!serialized.includes("abc123secretkeymaterial"));
  assert.ok(!serialized.includes("hunter2-secret"));
  assert.ok(!serialized.includes("secret-bearer-token-12345"));
  assert.ok(!serialized.includes("BEGIN OPENSSH PRIVATE KEY"));

  // 验证推荐隧道端口覆盖不允许非 loopback 地址或重复端口
  assert.throws(
    () =>
      buildRecommendedTunnelMappings({
        host: "prod-gpu",
        ports: { preview: { localHost: "0.0.0.0", localPort: 40000, remotePort: 5173 } }
      }),
    /non-loopback/i
  );
  assert.throws(
    () =>
      buildRecommendedTunnelMappings({
        host: "prod-gpu",
        ports: { file: { localPort: 30242 } }
      }),
    /Duplicate/i
  );

  // 未在 ~/.ssh/config 定义的主机别名仍可安全校验并运行预检
  const unconfigured = await inspectRemoteWorkspaceConnection({
    host: "ad-hoc.example.internal",
    remoteDir: "/tmp/ws",
    sshConfigPath,
    dryRun: true
  });
  assert.equal(unconfigured.sshConfig.configured, false);
  assert.equal(unconfigured.sshConfig.hostName, null);
  assert.equal(unconfigured.sshConfig.port, 22);
  assert.equal(unconfigured.runtime.dryRun, true);
  assert.equal(DEFAULT_EQUAXIS_PACKAGE, "equaxis-agent");
});

test("parseBootstrapProbeOutput respects explicit equaxis_ok=0 and native_ok=0 even when bin paths are present", () => {
  const output = [
    "__EQUAXIS_BOOTSTRAP_BEGIN__",
    "os=Linux",
    "arch=x86_64",
    "node_version=v22.14.0",
    "node_major=22",
    "node_ok=1",
    "equaxis_bin=/usr/local/bin/equaxis",
    "equaxis_ok=0",
    "native_bin=/usr/local/bin/equaxis-native",
    "native_ok=0",
    "__EQUAXIS_BOOTSTRAP_END__"
  ].join("\n");
  const parsed = parseBootstrapProbeOutput(output);
  assert.equal(parsed.parsed, true);
  assert.equal(parsed.equaxis.available, false);
  assert.equal(parsed.equaxisNative.executable, false);
  assert.equal(parsed.ready, false);
  assert.deepEqual(parsed.missingRequirements, ["equaxis", "equaxis-native"]);

  const fallback = parseBootstrapProbeOutput([
    "__EQUAXIS_BOOTSTRAP_BEGIN__",
    "os=Linux",
    "arch=x86_64",
    "node_version=v22.14.0",
    "node_major=22",
    "equaxis_bin=/usr/local/bin/equaxis",
    "native_bin=/usr/local/bin/equaxis-native",
    "__EQUAXIS_BOOTSTRAP_END__"
  ].join("\n"));
  assert.equal(fallback.equaxis.available, true);
  assert.equal(fallback.equaxisNative.executable, true);
  assert.equal(fallback.ready, true);
});

test("AT-OPS-05: validateSshConfigPath blocks injection and all SSH entrypoints forward custom sshConfigPath via -F", async (t) => {
  const dir = makeTempDir(t, "equaxis-ssh-cfg-f-");
  const customConfig = path.join(dir, "custom ssh config");
  const [closedPort] = await reserveFreeLoopbackPorts(1);
  fs.writeFileSync(
    customConfig,
    [
      "Host equaxis-ssh-lab",
      "  HostName 127.0.0.1",
      `  Port ${closedPort}`,
      "  User labuser"
    ].join("\n"),
    "utf8"
  );

  // 1) validateSshConfigPath 校验：拒绝选项注入/控制字符/空白，允许含空格的正常路径
  assert.equal(validateSshConfigPath(undefined), undefined);
  assert.equal(validateSshConfigPath(""), undefined);
  assert.equal(validateSshConfigPath(customConfig), customConfig);
  for (const badPath of [
    "-oProxyCommand=calc",
    " -F/etc/passwd",
    "--config=/tmp/x",
    "/tmp/cfg\nid",
    "/tmp/cfg\r\nid",
    "/tmp/cfg\0evil",
    "   ",
    123,
    `/${"a".repeat(4097)}`
  ]) {
    assert.throws(
      () => validateSshConfigPath(badPath),
      /Invalid|Unsafe/i,
      `Expected sshConfigPath rejection for ${JSON.stringify(badPath)}`
    );
  }

  // 2) buildSshInvocation 与 executeInSandbox 转发 -F <customConfig> 且置于 -- 之前
  const spec = createSandboxSpec({
    cwd: dir,
    projectRoot: dir,
    tier: "ssh",
    ssh: { host: "equaxis-ssh-lab", remoteCwd: "/srv/lab" }
  });
  const inv = buildSshInvocation(spec, "echo", ["ok"], {
    platform: "win32",
    sshPath: "ssh.exe",
    sshConfigPath: customConfig
  });
  const invFIdx = inv.args.indexOf("-F");
  assert.notEqual(invFIdx, -1);
  assert.equal(inv.args[invFIdx + 1], customConfig);
  assert.ok(invFIdx < inv.args.indexOf("--"));
  assert.throws(
    () => buildSshInvocation(spec, "echo", ["ok"], { sshConfigPath: "-oProxyCommand=calc" }),
    /Invalid|Unsafe/i
  );

  let spawnedSshArgs = null;
  await executeInSandbox(spec, {
    command: "echo",
    args: ["ok"],
    sshConfigPath: customConfig,
    probe: {
      platform: "win32",
      currentlySandboxed: false,
      tiers: [],
      byTier: { ssh: { tier: "ssh", engine: "openssh", binary: "ssh.exe", available: true, kernelIsolated: false } }
    },
    spawnImpl: (_cmd, args) => {
      spawnedSshArgs = args;
      const child = new EventEmitter();
      child.pid = 71001;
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
  assert.equal(spawnedSshArgs?.[spawnedSshArgs.indexOf("-F") + 1], customConfig);

  // 3) createSshTunnelManager 支持构造级与单隧道级 sshConfigPath 透传 -F，并拦截危险路径
  const tunnelSpawnArgs = [];
  const tunnelMgr = createSshTunnelManager({
    sshConfigPath: customConfig,
    spawnImpl: (_cmd, args) => {
      tunnelSpawnArgs.push(args);
      return createFakeChild({ pid: 72000 + tunnelSpawnArgs.length });
    },
    probeImpl: async () => ({ ok: true, latencyMs: 1 })
  });
  t.after(() => tunnelMgr.stopAll());

  const [tPort1, tPort2] = await reserveFreeLoopbackPorts(2);
  const t1 = await tunnelMgr.openTunnel({
    channel: "file",
    host: "equaxis-ssh-lab",
    localPort: tPort1,
    remotePort: 30241
  });
  const t1FIdx = t1.args.indexOf("-F");
  assert.notEqual(t1FIdx, -1);
  assert.equal(t1.args[t1FIdx + 1], customConfig);
  assert.ok(t1FIdx < t1.args.indexOf("--"));

  const altConfig = path.join(dir, "alt-config");
  const t2 = await tunnelMgr.openTunnel({
    channel: "diff",
    host: "equaxis-ssh-lab",
    localPort: tPort2,
    remotePort: 30242,
    sshConfigPath: altConfig
  });
  assert.equal(t2.args[t2.args.indexOf("-F") + 1], altConfig);
  // 空字符串 sshConfigPath 不得覆盖/清空构造级 defaultSshConfigPath
  const [tPort3] = await reserveFreeLoopbackPorts(1);
  const t3 = await tunnelMgr.openTunnel({
    channel: "pty",
    host: "equaxis-ssh-lab",
    localPort: tPort3,
    remotePort: 30243,
    sshConfigPath: ""
  });
  assert.equal(t3.args[t3.args.indexOf("-F") + 1], customConfig);
  assert.throws(() => createSshTunnelManager({ sshConfigPath: "-oProxyCommand=calc" }), /Invalid|Unsafe/i);

  // 3b) createSandboxSession({ sshConfigPath }) 必须将 -F 透传至 executeInSandbox（并支持单次覆盖）
  const sessionSpawnArgs = [];
  const sbxSession = createSandboxSession({
    platform: "win32",
    sshConfigPath: customConfig,
    probeImpl: async () => ({
      platform: "win32",
      currentlySandboxed: false,
      tiers: [],
      byTier: { ssh: { tier: "ssh", engine: "openssh", binary: "ssh.exe", available: true, kernelIsolated: false } }
    }),
    spawnImpl: (_cmd, args) => {
      sessionSpawnArgs.push(args);
      const child = new EventEmitter();
      child.pid = 73000 + sessionSpawnArgs.length;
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
  t.after(() => sbxSession.dispose());
  await sbxSession.exec(spec, { command: "echo", args: ["ok"] });
  await sbxSession.exec(spec, { command: "echo", args: ["ok"], sshConfigPath: altConfig });
  assert.equal(sessionSpawnArgs[0]?.[sessionSpawnArgs[0].indexOf("-F") + 1], customConfig);
  assert.equal(sessionSpawnArgs[1]?.[sessionSpawnArgs[1].indexOf("-F") + 1], altConfig);

  // 4) inspectRemoteWorkspaceConnection 在 dryRun 下也拦截危险 sshConfigPath
  await assert.rejects(
    () => inspectRemoteWorkspaceConnection({ host: "equaxis-ssh-lab", sshConfigPath: "-oProxyCommand=calc", dryRun: true }),
    /Invalid|Unsafe/i
  );

  // 5) 真实 OpenSSH 运行态验证：Windows ssh.exe 必须真实读取 -F customConfig 并解析到 127.0.0.1:<closedPort>
  const realInspect = await inspectRemoteWorkspaceConnection({
    host: "equaxis-ssh-lab",
    sshConfigPath: customConfig,
    timeoutMs: 8000
  });
  assert.equal(realInspect.sshConfig.configured, true);
  assert.equal(realInspect.sshConfig.hostName, "127.0.0.1");
  assert.equal(realInspect.sshConfig.port, closedPort);
  const combinedErr = `${realInspect.error ?? ""}\n${realInspect.runtime?.error ?? ""}\n${realInspect.runtime?.stderr ?? ""}`;
  if (!/not recognized|ENOENT|not found/i.test(combinedErr)) {
    assert.equal(
      /Could not resolve hostname equaxis-ssh-lab/i.test(combinedErr),
      false,
      `real ssh must read -F customConfig instead of failing hostname resolution: ${combinedErr}`
    );
    assert.match(
      combinedErr,
      new RegExp(`127\\.0\\.0\\.1|port ${closedPort}|Connection refused|timed out`, "i"),
      `expected ssh to attempt connecting via customConfig HostName/Port, got: ${combinedErr}`
    );
  }
});
