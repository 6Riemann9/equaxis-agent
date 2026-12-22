import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { createSandboxSpec } from "#protocol/sandbox-spec";
import { DEFAULT_EQUAXIS_CONFIG, loadEquaxisConfig } from "../src/equaxis-config.mjs";
import { createManagedStreamDecoder } from "../packages/sandbox/spawn-managed.mjs";
import {
  buildWindowsSandboxBashToolMetadata,
  classifySandboxDenial,
  createNetworkFilterProxy,
  createSandboxSession,
  describeWindowsSandboxShell,
  execInWindowsNativeSandbox,
  executeInSandbox,
  isPrivateOrReservedIp,
  isTunFakeIp,
  normalizeTunFakeIpMode,
  resolveAndValidateTarget,
  resolveNativeAccelerator,
  shouldEmitWindowsPowerShellHint
} from "../packages/sandbox/index.mjs";

const repoRoot = process.cwd();
const hasNativeSandboxBinary =
  process.platform === "win32" &&
  (Boolean(process.env.EQUAXIS_REQUIRE_NATIVE_SANDBOX) || resolveNativeAccelerator({ repoRoot }).available);

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

// PS 5.1 中文 ParserError（CP936/GBK 原生字节，含极易被误作 UTF-8 `λ` 0xCE 0xBB 的 `位` 字）
const PS51_GBK_PARSER_ERROR_BYTES = Buffer.from([
  0xcb, 0xf9, 0xd4, 0xda, 0xce, 0xbb, 0xd6, 0xc3, 0x20, 0xd0, 0xd0, 0x3a, 0x34, 0x20, 0xd7, 0xd6,
  0xb7, 0xfb, 0x3a, 0x20, 0x38, 0x0d, 0x0a, 0xb1, 0xea, 0xbc, 0xc7, 0xa1, 0xb0, 0x26, 0x26, 0xa1,
  0xb1, 0xb2, 0xbb, 0xca, 0xc7, 0xb4, 0xcb, 0xb0, 0xe6, 0xb1, 0xbe, 0xd6, 0xd0, 0xb5, 0xc4, 0xd3,
  0xd0, 0xd0, 0xa7, 0xd3, 0xef, 0xbe, 0xe4, 0xb7, 0xd6, 0xb8, 0xf4, 0xb7, 0xfb, 0xa1, 0xa3, 0x0d,
  0x0a
]);

test("BUG-003: createManagedStreamDecoder 与 session/executor 正确处理跨 chunk 截断的 GBK/CP936 与 UTF-8 混合流", async (t) => {
  // 1. 逐字节与 3 字节切分 CP936/GBK：无 U+FFFD，不把 GBK `位`(0xCE 0xBB) 误译为 UTF-8 `λ`
  const byteDecoder = createManagedStreamDecoder({ platform: "win32", fallbackEncoding: "cp936" });
  let gbkText = "";
  for (let i = 0; i < PS51_GBK_PARSER_ERROR_BYTES.length; i += 1) {
    const piece = byteDecoder.write(PS51_GBK_PARSER_ERROR_BYTES.subarray(i, i + 1));
    assert.equal(piece.includes("\uFFFD"), false, `unexpected U+FFFD at byte ${i}: ${piece}`);
    gbkText += piece;
  }
  gbkText += byteDecoder.end();
  assert.match(gbkText, /所在位置 行:4 字符: 8/);
  assert.match(gbkText, /标记“&&”不是此版本中的有效语句分隔符。/);
  assert.equal(gbkText.includes("\uFFFD"), false);
  assert.equal(gbkText.includes("λ"), false);

  // 2. 先 OEM/GBK 行、紧接跨 chunk 切分的 3/4 字节 UTF-8 续行：按行界智能切回 UTF-8
  const mixedBuf = Buffer.concat([
    PS51_GBK_PARSER_ERROR_BYTES,
    Buffer.from("后续UTF8中文🚀边界成功\n", "utf8")
  ]);
  const mixedDecoder = createManagedStreamDecoder({ platform: "win32", locale: "zh-CN" });
  let mixedText = "";
  for (let i = 0; i < mixedBuf.length; i += 5) {
    mixedText += mixedDecoder.write(mixedBuf.subarray(i, i + 5));
  }
  mixedText += mixedDecoder.end();
  assert.match(mixedText, /所在位置 行:4 字符: 8/);
  assert.match(mixedText, /后续UTF8中文🚀边界成功/);
  assert.equal(mixedText.includes("\uFFFD"), false);
  assert.equal(mixedText.includes("λ"), false);

  // 3. executor.mjs 与 session.mjs 流式 onData / stderr 解码（win32 下注入分片 GBK + UTF-8）
  const ws = makeTempDir(t, "equaxis-bug003-stream-");
  const createGbkStreamSpawn = () => () => {
    const child = new EventEmitter();
    child.pid = 71001;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    queueMicrotask(() => {
      child.stdout.write(Buffer.from("正常UTF8✅", "utf8").subarray(0, 7));
      child.stdout.end(Buffer.from("正常UTF8✅", "utf8").subarray(7));
      child.stderr.write(PS51_GBK_PARSER_ERROR_BYTES.subarray(0, 5));
      child.stderr.write(PS51_GBK_PARSER_ERROR_BYTES.subarray(5, 18));
      child.stderr.end(PS51_GBK_PARSER_ERROR_BYTES.subarray(18));
      child.emit("close", 1, null);
    });
    return child;
  };

  const onDataExecutor = [];
  const execRes = await executeInSandbox(
    createSandboxSpec({ cwd: ws, projectRoot: ws, tier: "host", network: "full" }),
    {
      command: "echo",
      args: ["test"],
      platform: "win32",
      fallbackEncoding: "cp936",
      probeImpl: async () => ({
        platform: "win32",
        currentlySandboxed: false,
        tiers: [],
        byTier: { host: { tier: "host", engine: "host", available: true, kernelIsolated: false } }
      }),
      spawnImpl: createGbkStreamSpawn(),
      onData: (buf) => onDataExecutor.push(buf.toString("utf8"))
    }
  );
  assert.equal(execRes.stdout, "正常UTF8✅");
  assert.match(execRes.stderr, /所在位置 行:4 字符: 8/);
  assert.equal(execRes.stderr.includes("\uFFFD"), false);
  assert.equal(execRes.stderr.includes("λ"), false);
  assert.equal(onDataExecutor.join("").includes("\uFFFD"), false);

  // 4. 在 en-US 宿主机下显式传入 locale: "zh-CN" 时同样可穿透 executor 解码 GBK
  const execLocaleRes = await executeInSandbox(
    createSandboxSpec({ cwd: ws, projectRoot: ws, tier: "host", network: "full" }),
    {
      command: "echo",
      args: ["test"],
      platform: "win32",
      locale: "zh-CN",
      probeImpl: async () => ({
        platform: "win32",
        currentlySandboxed: false,
        tiers: [],
        byTier: { host: { tier: "host", engine: "host", available: true, kernelIsolated: false } }
      }),
      spawnImpl: createGbkStreamSpawn()
    }
  );
  assert.equal(execLocaleRes.stdout, "正常UTF8✅");
  assert.match(execLocaleRes.stderr, /所在位置 行:4 字符: 8/);
});

test("BUG-009: NetworkFilterProxy 区分 TUN Fake-IP (198.18.0.0/15) 与私网 SSRF，且 classifySandboxDenial 不被旁路拒连劫持主错因", async () => {
  // 1. IP 判定与开关行为验证
  assert.equal(isTunFakeIp("198.18.0.1"), true);
  assert.equal(isTunFakeIp("198.19.255.254"), true);
  assert.equal(isTunFakeIp("::ffff:198.18.4.2"), true);
  assert.equal(isTunFakeIp("198.20.0.1"), false);
  assert.equal(isTunFakeIp("169.254.169.254"), false);

  assert.equal(isPrivateOrReservedIp("198.18.0.1"), true);
  assert.equal(isPrivateOrReservedIp("198.18.0.1", { allowTunFakeIp: true }), false);
  assert.equal(isPrivateOrReservedIp("169.254.169.254", { allowTunFakeIp: true }), true);
  assert.equal(isPrivateOrReservedIp("127.0.0.1", { allowTunFakeIp: true }), true);

  // 2. resolveAndValidateTarget 对 Fake-IP 输出独立错误码 TUN_FAKE_IP_BLOCKED，并支持 allowTunFakeIp="dns"|true
  const fakeIpLookup = async () => [{ address: "198.18.0.42", family: 4 }];
  const ssrfLookup = async () => [{ address: "169.254.169.254", family: 4 }];

  const defaultVerdict = await resolveAndValidateTarget("api.github.com", 443, {
    policy: "allowlist",
    allowedHosts: ["api.github.com"],
    lookupImpl: fakeIpLookup
  });
  assert.equal(defaultVerdict.allowed, false);
  assert.equal(defaultVerdict.code, "TUN_FAKE_IP_BLOCKED");
  assert.equal(defaultVerdict.fakeIp, true);
  assert.equal(defaultVerdict.resolvedIp, "198.18.0.42");

  const dnsFakeAllowed = await resolveAndValidateTarget("api.github.com", 443, {
    policy: "allowlist",
    allowedHosts: ["api.github.com"],
    allowTunFakeIp: "dns",
    lookupImpl: fakeIpLookup
  });
  assert.equal(dnsFakeAllowed.allowed, true);
  assert.equal(dnsFakeAllowed.pinnedIp, "198.18.0.42");

  // allowTunFakeIp="dns" 仍拒绝直接 IP 字面量访问 Fake-IP，防止字面 IP 探测本地 TUN 隧道
  const literalFakeBlocked = await resolveAndValidateTarget("198.18.0.42", 443, {
    policy: "allowlist",
    allowedHosts: ["198.18.0.42"],
    allowTunFakeIp: "dns"
  });
  assert.equal(literalFakeBlocked.allowed, false);
  assert.equal(literalFakeBlocked.code, "TUN_FAKE_IP_BLOCKED");

  // 开启 allowTunFakeIp=true 时仍绝对阻断真私网/云元数据 IP SSRF
  const ssrfStillBlocked = await resolveAndValidateTarget("metadata.internal", 80, {
    policy: "allowlist",
    allowedHosts: ["metadata.internal"],
    allowTunFakeIp: true,
    lookupImpl: ssrfLookup
  });
  assert.equal(ssrfStillBlocked.allowed, false);
  assert.equal(ssrfStillBlocked.code, "PRIVATE_IP_BLOCKED");

  // NetworkFilterProxy updatePolicy/snapshotPolicy 支持动态切换 allowTunFakeIp
  const proxy = createNetworkFilterProxy({
    policy: "allowlist",
    allowedHosts: ["api.github.com"],
    allowTunFakeIp: "dns",
    lookupImpl: fakeIpLookup
  });
  assert.equal(proxy.snapshotPolicy().allowTunFakeIp, "dns");
  proxy.updatePolicy({ allowTunFakeIp: false });
  assert.equal(proxy.snapshotPolicy().allowTunFakeIp, false);

  // 3. classifySandboxDenial 不因窗口期内无关的后台 proxyDenials 劫持核心非网络错因（如 spawn EPERM / 测试失败）
  const spec = createSandboxSpec({
    cwd: os.tmpdir(),
    projectRoot: os.tmpdir(),
    tier: "os-sandbox",
    network: "allowlist",
    allowedHosts: ["api.github.com"]
  });
  const backgroundDenials = [
    {
      id: 1,
      host: "registry.npmjs.org",
      target: "registry.npmjs.org:443",
      code: "HOST_NOT_ALLOWED",
      reason: "Host registry.npmjs.org:443 is not in sandbox allowedHosts"
    }
  ];

  const spawnEpermCase = classifySandboxDenial({
    exitCode: 1,
    stdout: "test result\nError: spawn EPERM\n  errno: -4048,\n  syscall: 'spawn'",
    stderr: "Error: spawn EPERM",
    spec,
    command: "node --test tests/math.test.mjs",
    proxyDenials: backgroundDenials
  });
  assert.equal(spawnEpermCase, null);

  const testFailureCase = classifySandboxDenial({
    exitCode: 1,
    stdout: "✖ failing tests:\nAssertionError [ERR_ASSERTION]: Expected values to be strictly equal",
    stderr: "",
    spec,
    command: "node --test tests/math.test.mjs",
    proxyDenials: backgroundDenials
  });
  assert.equal(testFailureCase, null);

  // 真实网络命令失败且存在明确网络错误信号时，仍正常生成网络提权建议（并正确区分 Fake-IP vs SSRF）
  const realNetworkFailure = classifySandboxDenial({
    exitCode: 1,
    stderr: "fetch failed: Error: tunneling socket could not be established, statusCode=403",
    spec,
    command: "curl https://registry.npmjs.org/vitest",
    proxyDenials: backgroundDenials
  });
  assert.equal(realNetworkFailure?.kind, "network");
  assert.equal(realNetworkFailure?.blockedTarget, "registry.npmjs.org:443");
  assert.equal(realNetworkFailure?.escalatable, true);

  const fakeIpFailure = classifySandboxDenial({
    exitCode: 1,
    stderr: "TUN_FAKE_IP_BLOCKED from local proxy",
    spec,
    command: "curl https://api.github.com",
    proxyDenials: [
      {
        id: 2,
        host: "api.github.com",
        target: "api.github.com:443",
        code: "TUN_FAKE_IP_BLOCKED",
        reason: "Blocked connection via local proxy TUN Fake-IP 198.18.0.42",
        fakeIp: true
      }
    ]
  });
  assert.equal(fakeIpFailure?.kind, "network");
  assert.equal(fakeIpFailure?.escalatable, false);
  assert.match(fakeIpFailure?.reason ?? "", /TUN Fake-IP|198\.18/);
});

test("BUG-010: 收紧 PowerShell 语法重试提示条件并准确声明 Windows PowerShell 5.1", async (t) => {
  // 1. shouldEmitWindowsPowerShellHint 精确识别无引号 bash 特征，排除普通非零退出与引号内文本
  assert.equal(shouldEmitWindowsPowerShellHint("node --test math.test.mjs", "✖ failing tests:\n1 !== 2"), false);
  assert.equal(shouldEmitWindowsPowerShellHint("npm test", "Error: spawn EPERM (-4048)"), false);
  assert.equal(shouldEmitWindowsPowerShellHint('node -e "console.log(\'a && b\')"', "AssertionError"), false);
  assert.equal(shouldEmitWindowsPowerShellHint("echo a && echo b", ""), true);
  assert.equal(shouldEmitWindowsPowerShellHint("cmd1 || cmd2", ""), true);
  assert.equal(shouldEmitWindowsPowerShellHint("ls /nonexistent 2>/dev/null", ""), true);
  assert.equal(shouldEmitWindowsPowerShellHint("export NODE_ENV=test; node app.mjs", ""), true);

  // 2. describeWindowsSandboxShell 准确说明 Windows PowerShell 5.1
  const ps5Desc = describeWindowsSandboxShell({ platform: "win32", shellKind: "powershell" });
  assert.match(String(ps5Desc), /Windows PowerShell 5\.1/);

  // 3. session.createPiBashOperations 对普通 node --test 非零退出不误输出 PowerShell 重试提示；对 2>/dev/null 正确输出 5.1 提示
  const root = makeTempDir(t, "equaxis-bug010-");
  const behaviors = [
    { exitCode: 1, stdout: "✖ failing tests:\nExpected 1 to equal 2\n", stderr: "" },
    { exitCode: 1, stdout: "", stderr: "Get-ChildItem : Cannot find path 'C:\\dev\\null'" }
  ];
  let callIdx = 0;

  const spawnedCommands = [];
  const session = createSandboxSession({
    platform: "win32",
    baseEnv: { PATH: "", SystemRoot: "C:\\Windows" },
    existsSyncImpl: () => false,
    probeImpl: async () => ({
      platform: "win32",
      currentlySandboxed: false,
      tiers: [],
      byTier: {
        host: { tier: "host", engine: "host", available: true, kernelIsolated: false },
        "os-sandbox": {
          tier: "os-sandbox",
          engine: "windows-restricted-token",
          binary: "C:\\mock\\equaxis-native.exe",
          available: true,
          kernelIsolated: true
        }
      }
    }),
    spawnImpl: (command) => {
      spawnedCommands.push(command);
      const fx = behaviors[callIdx] ?? behaviors[0];
      callIdx += 1;
      const child = new EventEmitter();
      child.pid = 72000 + callIdx;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      queueMicrotask(() => {
        if (fx.stdout) child.stdout.write(fx.stdout);
        child.stdout.end();
        if (fx.stderr) child.stderr.write(fx.stderr);
        child.stderr.end();
        child.emit("close", fx.exitCode, null);
      });
      return child;
    }
  });
  t.after(() => session.dispose());

  assert.match(String(session.status().windowsSandboxShell), /Windows PowerShell 5\.1/);

  const ops = session.createPiBashOperations({
    resolveSpec: (cwd) =>
      createSandboxSpec({ cwd, projectRoot: root, tier: "os-sandbox", writablePaths: [root], network: "full" })
  });

  const normalFailChunks = [];
  const normalFailRes = await ops.exec("node --test math.test.mjs", root, {
    onData: (buf) => normalFailChunks.push(buf.toString("utf8"))
  });
  assert.equal(normalFailRes.exitCode, 1);
  assert.equal(normalFailChunks.join("").includes("Windows PowerShell"), false);
  assert.equal(normalFailChunks.join("").includes("bash 语法"), false);

  const bashRedirChunks = [];
  const bashRedirRes = await ops.exec("ls /missing 2>/dev/null", root, {
    onData: (buf) => bashRedirChunks.push(buf.toString("utf8"))
  });
  assert.equal(bashRedirRes.exitCode, 1);
  assert.match(bashRedirChunks.join(""), /Windows PowerShell 5\.1/);

  // 4. 即便宿主 process.env.PATH 存在 pwsh.exe，createPiBashOperations 也必须继承外层 options.baseEnv 与 existsSyncImpl 不被遮蔽
  const prevPath = process.env.PATH;
  const prevPathCap = process.env.Path;
  process.env.PATH = "C:\\Program Files\\PowerShell\\7";
  process.env.Path = "C:\\Program Files\\PowerShell\\7";
  try {
    const isolatedSpawned = [];
    const isolatedSession = createSandboxSession({
      platform: "win32",
      baseEnv: { PATH: "", SystemRoot: "C:\\Windows" },
      existsSyncImpl: (targetPath) => {
        const norm = String(targetPath ?? "").toLowerCase();
        return (
          norm.endsWith("\\git\\bin\\bash.exe") ||
          norm.endsWith("\\pwsh.exe")
        );
      },
      probeImpl: async () => ({
        platform: "win32",
        currentlySandboxed: false,
        tiers: [],
        byTier: {
          host: { tier: "host", engine: "host", available: true, kernelIsolated: false },
          "os-sandbox": {
            tier: "os-sandbox",
            engine: "windows-restricted-token",
            binary: "C:\\mock\\equaxis-native.exe",
            available: true,
            kernelIsolated: true
          }
        }
      }),
      spawnImpl: (command) => {
        isolatedSpawned.push(command);
        const child = new EventEmitter();
        child.pid = 72099;
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        queueMicrotask(() => {
          child.stderr.end("Get-ChildItem : Cannot find path 'C:\\dev\\null'");
          child.emit("close", 1, null);
        });
        return child;
      }
    });
    t.after(() => isolatedSession.dispose());
    const isoOps = isolatedSession.createPiBashOperations({
      resolveSpec: (cwd) =>
        createSandboxSpec({ cwd, projectRoot: root, tier: "os-sandbox", writablePaths: [root], network: "full" })
    });
    const isoChunks = [];
    await isoOps.exec("ls /missing 2>/dev/null", root, {
      onData: (buf) => isoChunks.push(buf.toString("utf8"))
    });
    assert.match(isoChunks.join(""), /Windows PowerShell 5\.1/);
    assert.ok(
      isolatedSpawned.some((cmd) => /powershell\.exe$/i.test(String(cmd))),
      `expected powershell.exe invocation, got: ${JSON.stringify(isolatedSpawned)}`
    );
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevPathCap === undefined) delete process.env.Path;
    else process.env.Path = prevPathCap;
  }
});

test("BUG-011: Node 侧准备阶段中途触发 AbortSignal 时在 spawn 前立即拦截且写入顺序不倒挂", async (t) => {
  const root = makeTempDir(t, "equaxis-bug011-");
  let spawnCalls = 0;

  const session = createSandboxSession({
    platform: "win32",
    probeImpl: async () => ({
      platform: "win32",
      currentlySandboxed: false,
      tiers: [],
      byTier: {
        host: { tier: "host", engine: "host", available: true, kernelIsolated: false }
      }
    }),
    spawnImpl: () => {
      spawnCalls += 1;
      throw new Error("spawnImpl must not be called after abort");
    }
  });
  t.after(() => session.dispose());

  // 1. resolveSpec 异步返回前中止 -> createPiBashOperations.exec 抛出 aborted 且 0 次 spawn
  const acResolve = new AbortController();
  const ops = session.createPiBashOperations({
    resolveSpec: async (cwd) => {
      acResolve.abort();
      return createSandboxSpec({ cwd, projectRoot: root, tier: "host", network: "full" });
    }
  });
  await assert.rejects(() => ops.exec("echo hi", root, { signal: acResolve.signal }), /aborted/i);
  assert.equal(spawnCalls, 0);

  // 2. executeInSandbox 在 probeImpl 完成前中止 -> 返回 aborted=true 且 0 次 spawn
  const acProbe = new AbortController();
  const execAborted = await executeInSandbox(
    createSandboxSpec({ cwd: root, projectRoot: root, tier: "host", network: "full" }),
    {
      command: "echo",
      args: ["hi"],
      platform: "win32",
      signal: acProbe.signal,
      probeImpl: async () => {
        acProbe.abort();
        return {
          platform: "win32",
          currentlySandboxed: false,
          tiers: [],
          byTier: { host: { tier: "host", engine: "host", available: true, kernelIsolated: false } }
        };
      },
      spawnImpl: () => {
        spawnCalls += 1;
        throw new Error("spawnImpl must not be called when aborted during probe");
      }
    }
  );
  assert.equal(execAborted.ok, false);
  assert.equal(execAborted.aborted, true);
  assert.equal(spawnCalls, 0);

  // 3. execInWindowsNativeSandbox 已中止 signal 不启动 equaxis-native.exe
  const acWin = new AbortController();
  acWin.abort();
  const winAborted = await execInWindowsNativeSandbox(
    createSandboxSpec({ cwd: root, projectRoot: root, tier: "os-sandbox", network: "none" }),
    "cmd.exe",
    ["/C", "echo", "hi"],
    {
      binaryPath: "C:\\mock\\equaxis-native.exe",
      signal: acWin.signal,
      spawnImpl: () => {
        spawnCalls += 1;
        throw new Error("equaxis-native.exe must not be spawned when already aborted");
      }
    }
  );
  assert.equal(winAborted.aborted, true);
  assert.equal(spawnCalls, 0);
});

test(
  "BUG-008 + BUG-003 实机验证: Windows os-sandbox 支持 node --test 与嵌套子进程 spawn 且保留隔离边界，PS 5.1 中文报错无乱码",
  {
    skip: !hasNativeSandboxBinary
      ? "equaxis-native.exe not built (set EQUAXIS_REQUIRE_NATIVE_SANDBOX=1 to require)"
      : false
  },
  async (t) => {
    const base = makeTempDir(t, "equaxis-win-live-fixes-");
    const ws = path.join(base, "workspace");
    const outside = path.join(base, "outside");
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const envPath = path.join(ws, ".env");
    fs.writeFileSync(envPath, "SECRET=1\n", "utf8");

    const testFile = path.join(ws, "nested-spawn.test.mjs");
    fs.writeFileSync(
      testFile,
      [
        'import assert from "node:assert/strict";',
        'import { spawnSync } from "node:child_process";',
        'import { test } from "node:test";',
        'test("child spawn works inside restricted token", () => {',
        '  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(\'nested-child-ok\')"], {',
        '    encoding: "utf8",',
        "    windowsHide: true",
        "  });",
        '  assert.equal(child.status, 0, child.error ? child.error.message : child.stderr);',
        '  assert.equal(child.stdout, "nested-child-ok");',
        "});"
      ].join("\n"),
      "utf8"
    );

    const spec = createSandboxSpec({
      cwd: ws,
      projectRoot: ws,
      tier: "os-sandbox",
      writablePaths: [ws],
      protectedPaths: [".env", ".git/"],
      network: "none",
      windowsSandbox: { mode: "restricted-token" },
      timeoutMs: 30_000
    });

    // 1. node --test + 嵌套 spawnSync 正常退出 0（无 Error: spawn EPERM）
    const nodeTestRes = await executeInSandbox(spec, {
      repoRoot,
      command: process.execPath,
      args: ["--test", testFile]
    });
    assert.equal(nodeTestRes.exitCode, 0, `stdout=${nodeTestRes.stdout}\nstderr=${nodeTestRes.stderr}`);
    assert.equal(nodeTestRes.kernelIsolated, true);
    assert.equal(nodeTestRes.engine, "windows-restricted-token");
    assert.match(nodeTestRes.stdout, /pass 1/);
    assert.equal(/spawn EPERM|-4048/i.test(nodeTestRes.stdout + nodeTestRes.stderr), false);

    // 2. 同工作区写越界与 .env 保护依然拦截
    const outsideEscape = path.join(outside, "escape.txt");
    const escapeRes = await executeInSandbox(spec, {
      repoRoot,
      command: "cmd.exe",
      args: ["/C", `echo bad>"${outsideEscape}"`]
    });
    assert.notEqual(escapeRes.exitCode, 0);
    assert.equal(fs.existsSync(outsideEscape), false);

    const envRes = await executeInSandbox(spec, {
      repoRoot,
      command: "cmd.exe",
      args: ["/C", "echo pwn>.env"]
    });
    assert.notEqual(envRes.exitCode, 0);
    assert.equal(fs.readFileSync(envPath, "utf8"), "SECRET=1\n");

    // 3. 真实 Windows PowerShell 5.1 报错流式输出零 U+FFFD 与零 λ
    const session = createSandboxSession({ platform: "win32", repoRoot });
    t.after(() => session.dispose());
    const ops = session.createPiBashOperations({ resolveSpec: () => spec });
    const streamChunks = [];
    const psErr = await ops.exec("echo a; if (", ws, {
      onData: (buf) => streamChunks.push(buf.toString("utf8"))
    });
    assert.notEqual(psErr.exitCode, 0);
    const fullStream = streamChunks.join("");
    assert.equal(fullStream.includes("\uFFFD"), false, `got U+FFFD in stream: ${fullStream}`);
    assert.equal(fullStream.includes("λ"), false, `got λ in stream: ${fullStream}`);
  }
);

test("buildWindowsSandboxBashToolMetadata 为 Windows os-sandbox 前置注入 PowerShell 语法提示并保持非受限场景不变", () => {
  const baseDef = {
    description: "Execute a bash command in the current working directory.",
    promptSnippet: "Execute bash commands (ls, grep, find, etc.)",
    promptGuidelines: ["Inspect PI_* env vars if needed."]
  };

  const winPs5 = buildWindowsSandboxBashToolMetadata(baseDef, {
    platform: "win32",
    sandboxEnabled: true,
    defaultTier: "os-sandbox",
    shellKind: "powershell"
  });
  assert.match(String(winPs5.description), /Windows PowerShell 5\.1/);
  assert.match(String(winPs5.description), /do not use '&&', '\|\|', or '\/dev\/null'/);
  assert.doesNotMatch(String(winPs5.description), /MSYS2 Git Bash cannot start/);
  assert.equal(winPs5.promptSnippet, "Execute shell commands (Windows PowerShell 5.1)");
  assert.ok(
    Array.isArray(winPs5.promptGuidelines) &&
      winPs5.promptGuidelines.length === 2 &&
      /Windows PowerShell 5\.1/.test(winPs5.promptGuidelines[1]) &&
      /do not use '&&'/.test(winPs5.promptGuidelines[1])
  );

  const winPwsh = buildWindowsSandboxBashToolMetadata(baseDef, {
    platform: "win32",
    sandboxEnabled: true,
    defaultTier: "os-sandbox",
    shellKind: "pwsh"
  });
  assert.match(String(winPwsh.description), /PowerShell 7 \(pwsh\)/);
  assert.match(String(winPwsh.description), /'&&' and '\|\|' are supported/);
  assert.doesNotMatch(String(winPwsh.description), /do not use/i);
  assert.doesNotMatch(String(winPwsh.description), /MSYS2 Git Bash cannot start/);
  assert.equal(winPwsh.promptSnippet, "Execute shell commands (PowerShell 7)");
  assert.ok(
    Array.isArray(winPwsh.promptGuidelines) &&
      winPwsh.promptGuidelines.length === 2 &&
      /'&&' and '\|\|' are supported/.test(winPwsh.promptGuidelines[1]) &&
      !/do not use/i.test(winPwsh.promptGuidelines[1])
  );

  for (const unchangedOpts of [
    { platform: "linux", sandboxEnabled: true, defaultTier: "os-sandbox" },
    { platform: "win32", sandboxEnabled: true, defaultTier: "host" },
    { platform: "win32", sandboxEnabled: false, defaultTier: "os-sandbox" }
  ]) {
    const unchanged = buildWindowsSandboxBashToolMetadata(baseDef, unchangedOpts);
    assert.equal(unchanged.description, baseDef.description);
    assert.equal(unchanged.promptSnippet, baseDef.promptSnippet);
    assert.deepEqual(unchanged.promptGuidelines, baseDef.promptGuidelines);
  }
});

test("sandbox.network.allowTunFakeIp 默认 dns 策略、单标签主机拦截与配置校验", async (t) => {
  assert.equal(normalizeTunFakeIpMode("dns"), "dns");
  assert.equal(normalizeTunFakeIpMode("all"), true);
  assert.equal(normalizeTunFakeIpMode("1"), true);
  assert.equal(normalizeTunFakeIpMode("off"), false);
  assert.equal(normalizeTunFakeIpMode("0"), false);
  assert.equal(normalizeTunFakeIpMode(undefined), false);

  // allowTunFakeIp="dns" 允许 FQDN 域名 Fake-IP，但严格拒绝无点号单标签主机（如 intranet）
  const fakeIpLookup = async () => [{ address: "198.18.0.80", family: 4 }];
  const singleLabelBlocked = await resolveAndValidateTarget("intranet", 443, {
    policy: "allowlist",
    allowedHosts: ["intranet"],
    allowTunFakeIp: "dns",
    lookupImpl: fakeIpLookup
  });
  assert.equal(singleLabelBlocked.allowed, false);
  assert.equal(singleLabelBlocked.code, "TUN_FAKE_IP_BLOCKED");

  const fqdnAllowed = await resolveAndValidateTarget("api.github.com", 443, {
    policy: "allowlist",
    allowedHosts: ["api.github.com"],
    allowTunFakeIp: "dns",
    lookupImpl: fakeIpLookup
  });
  assert.equal(fqdnAllowed.allowed, true);
  assert.equal(fqdnAllowed.pinnedIp, "198.18.0.80");

  // Equaxis 配置默认放行 dns Fake-IP，且对非法取值抛错
  const ws = makeTempDir(t, "equaxis-tun-cfg-");
  const defaults = loadEquaxisConfig(ws);
  assert.equal(defaults.sandbox.network.allowTunFakeIp, "dns");

  fs.mkdirSync(path.join(ws, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, ".pi", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, sandbox: { network: { allowTunFakeIp: "off" } } }),
    "utf8"
  );
  assert.equal(loadEquaxisConfig(ws, { trustProjectConfig: false }).sandbox.network.allowTunFakeIp, "dns");
  assert.equal(loadEquaxisConfig(ws, { trustProjectConfig: true }).sandbox.network.allowTunFakeIp, "off");

  fs.writeFileSync(
    path.join(ws, ".pi", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, sandbox: { network: { allowTunFakeIp: "invalid-mode" } } }),
    "utf8"
  );
  assert.throws(() => loadEquaxisConfig(ws, { trustProjectConfig: true }), /allowTunFakeIp/);
});

test("sandbox.network.policy=full 注入 SSRF 过滤代理、放行公网/回环且阻断私网/云元数据", async (t) => {
  // 1. 默认 allowedHosts 补齐常用代码/包源下载域且不违反 M13-8 裸内容域基线
  const defaultAllowedHosts = new Set(DEFAULT_EQUAXIS_CONFIG.sandbox.network.allowedHosts);
  for (const host of ["codeload.github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com", "index.crates.io", "registry.yarnpkg.com"]) {
    assert.ok(defaultAllowedHosts.has(host), `expected ${host} in defaults`);
  }
  assert.equal(defaultAllowedHosts.has("raw.githubusercontent.com"), false);

  // 2. policy=full 的代理放行任意公网域与 loopback，但依然拦截 169.254.169.254 / 10.0.0.1 等私网 SSRF
  const publicOk = await resolveAndValidateTarget("example.org", 443, {
    policy: "full",
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  assert.equal(publicOk.allowed, true);
  const loopOk = await resolveAndValidateTarget("127.0.0.1", 8080, { policy: "full" });
  assert.equal(loopOk.allowed, true);
  const metaBlocked = await resolveAndValidateTarget("169.254.169.254", 80, { policy: "full" });
  assert.equal(metaBlocked.allowed, false);
  assert.equal(metaBlocked.code, "PRIVATE_IP_BLOCKED");
  const rfc1918Blocked = await resolveAndValidateTarget("10.0.0.5", 443, { policy: "full" });
  assert.equal(rfc1918Blocked.allowed, false);
  assert.equal(rfc1918Blocked.code, "PRIVATE_IP_BLOCKED");

  // 3. executeInSandbox 与 createSandboxSession 在 network=full 下自动挂载 SSRF 代理并置 NO_PROXY=localhost,127.0.0.1,::1
  const ws = makeTempDir(t, "equaxis-full-ssrf-");
  const fullSpec = createSandboxSpec({ cwd: ws, projectRoot: ws, tier: "host", network: "full", timeoutMs: 10_000 });
  const execRes = await executeInSandbox(fullSpec, {
    command: process.execPath,
    args: [
      "-e",
      [
        "const http = require('node:http');",
        "if (!process.env.HTTP_PROXY) process.exit(11);",
        "if (process.env.NO_PROXY !== 'localhost,127.0.0.1,::1') process.exit(12);",
        "const u = new URL(process.env.HTTP_PROXY);",
        "const req = http.request({ host: u.hostname, port: u.port, method: 'GET', path: 'http://169.254.169.254/latest/meta-data' }, (res) => {",
        "  process.exit(res.statusCode === 403 ? 9 : 13);",
        "});",
        "req.on('error', () => process.exit(14));",
        "req.end();"
      ].join(" ")
    ]
  });
  assert.equal(execRes.exitCode, 9, `stdout=${execRes.stdout} stderr=${execRes.stderr}`);
  assert.equal(execRes.blockedBySandbox, true);
  assert.equal(execRes.escalation?.escalatable, false);
  assert.ok(execRes.proxyDenials.some((d) => d.code === "PRIVATE_IP_BLOCKED"));

  const session = createSandboxSession({ cwd: ws, projectRoot: ws, repoRoot });
  t.after(() => session.dispose());
  const sessRes = await session.exec(fullSpec, {
    command: process.execPath,
    args: [
      "-e",
      [
        "const http = require('node:http');",
        "const u = new URL(process.env.HTTP_PROXY);",
        "const req = http.request({ host: u.hostname, port: u.port, method: 'GET', path: 'http://10.0.0.1/admin' }, (res) => {",
        "  process.exit(res.statusCode === 403 ? 0 : 2);",
        "});",
        "req.on('error', () => process.exit(3));",
        "req.end();"
      ].join(" ")
    ]
  });
  assert.equal(sessRes.ok, true, `stderr=${sessRes.stderr}`);
  assert.equal(http.METHODS.includes("CONNECT"), true);
});
