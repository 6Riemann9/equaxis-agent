import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createSandboxSpec } from "#protocol/sandbox-spec";
import { registeredChildren, unregisterChild } from "#sandbox/process-tree";
import {
  createManagedStreamDecoder,
  escapeWindowsCmdArg,
  resolveNodeInvocation,
  resolveWindowsCmdInvocation,
  spawnManaged,
  spawnSyncManaged
} from "#sandbox/spawn-managed";
import { executeInSandbox } from "#sandbox/executor";
import { createSandboxSession } from "#sandbox/session";
import { renameAst } from "../src/ast-tools.mjs";
import { createHooksEngine } from "../src/hooks-engine.mjs";
import { runProductizationCommand } from "../src/productization.mjs";
import { checkSpawnHygiene, scanFileForSpawnHygiene } from "../scripts/check-spawn-hygiene.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");

function makeTempDir(t, prefix = "equaxis-spawn-managed-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }));
  return dir;
}

test("resolveNodeInvocation 始终使用 process.execPath 并注入 ELECTRON_RUN_AS_NODE=1", () => {
  const callerEnv = { CUSTOM_VAR: "ok" };
  const inv = resolveNodeInvocation(["script.mjs", "--flag"], callerEnv);
  assert.equal(inv.command, process.execPath);
  assert.deepEqual(inv.args, ["script.mjs", "--flag"]);
  assert.equal(inv.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(inv.env.CUSTOM_VAR, "ok");
  assert.equal(callerEnv.ELECTRON_RUN_AS_NODE, undefined);

  assert.throws(() => resolveNodeInvocation(["bad\0arg"]), /NUL byte/i);
});

test("escapeWindowsCmdArg 与 resolveWindowsCmdInvocation 正确处理 npm/npx/.cmd/.bat 规范化", () => {
  assert.equal(escapeWindowsCmdArg(""), '""');
  assert.equal(escapeWindowsCmdArg("install"), "install");
  assert.equal(escapeWindowsCmdArg("hello world"), '"hello world"');
  assert.equal(escapeWindowsCmdArg("a&b|c"), '"a&b|c"');
  assert.equal(escapeWindowsCmdArg('say "hi"'), '"say \\"hi\\""');
  assert.throws(() => escapeWindowsCmdArg("x\0y"), /NUL byte/i);

  // 1. 优先使用 env.npm_execpath 解析 npm，并在 npx 时自动推导出同级 npx-cli.js
  const fromEnvNpm = resolveWindowsCmdInvocation("npm.cmd", ["run", "test"], {
    platform: "win32",
    nodeExecPath: "C:\\Equaxis\\EquaxisDesktop.exe",
    env: { npm_execpath: "C:\\Node\\node_modules\\npm\\bin\\npm-cli.js" },
    existsSyncImpl: (p) => p.endsWith("npm-cli.js") || p.endsWith("npx-cli.js")
  });
  assert.equal(fromEnvNpm.kind, "node-cli");
  assert.equal(fromEnvNpm.command, "C:\\Equaxis\\EquaxisDesktop.exe");
  assert.deepEqual(fromEnvNpm.args, [
    "C:\\Node\\node_modules\\npm\\bin\\npm-cli.js",
    "run",
    "test"
  ]);
  assert.equal(fromEnvNpm.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(fromEnvNpm.windowsHide, true);

  const fromEnvNpx = resolveWindowsCmdInvocation("npx", ["tsc", "--noEmit"], {
    platform: "win32",
    nodeExecPath: "C:\\Equaxis\\EquaxisDesktop.exe",
    env: { npm_execpath: "C:\\Node\\node_modules\\npm\\bin\\npm-cli.js" },
    existsSyncImpl: (p) => p.endsWith("npx-cli.js")
  });
  assert.equal(fromEnvNpx.kind, "node-cli");
  assert.equal(fromEnvNpx.command, "C:\\Equaxis\\EquaxisDesktop.exe");
  assert.deepEqual(fromEnvNpx.args, [
    "C:\\Node\\node_modules\\npm\\bin\\npx-cli.js",
    "tsc",
    "--noEmit"
  ]);
  assert.equal(fromEnvNpx.env.ELECTRON_RUN_AS_NODE, "1");

  // 2. 命中 process.execPath 同级 node_modules/npm/bin/{npm,npx}-cli.js
  const adjacentNpx = resolveWindowsCmdInvocation("npx.cmd", ["vitest", "run"], {
    platform: "win32",
    nodeExecPath: "D:\\Program Files\\nodejs\\node.exe",
    env: {},
    existsSyncImpl: (p) =>
      path.win32.normalize(p) === "D:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js"
  });
  assert.equal(adjacentNpx.kind, "node-cli");
  assert.equal(adjacentNpx.command, "D:\\Program Files\\nodejs\\node.exe");
  assert.deepEqual(adjacentNpx.args, [
    "D:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js",
    "vitest",
    "run"
  ]);
  assert.equal(adjacentNpx.env.ELECTRON_RUN_AS_NODE, "1");

  // 3. 未找到 npm/npx CLI 脚本或一般 .cmd/.bat 时强制走 cmd.exe /d /s /c + windowsHide: true
  const fallbackNpm = resolveWindowsCmdInvocation("npm.cmd", ["pack", "--json"], {
    platform: "win32",
    nodeExecPath: "C:\\Equaxis\\EquaxisDesktop.exe",
    env: { COMSPEC: "C:\\Windows\\System32\\cmd.exe" },
    existsSyncImpl: () => false
  });
  assert.equal(fallbackNpm.kind, "cmd");
  assert.equal(fallbackNpm.command, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(fallbackNpm.windowsHide, true);
  assert.equal(fallbackNpm.windowsVerbatimArguments, true);
  assert.equal(fallbackNpm.shell, false);
  assert.deepEqual(fallbackNpm.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.match(fallbackNpm.args[3], /^"npm\.cmd pack --json"$/);

  const customBat = resolveWindowsCmdInvocation("C:\\My Tools\\run-step.bat", ["hello world", "a&b"], {
    platform: "win32",
    env: { COMSPEC: "cmd.exe" }
  });
  assert.equal(customBat.kind, "cmd");
  assert.equal(customBat.command, "cmd.exe");
  assert.equal(customBat.windowsHide, true);
  assert.equal(customBat.args[3], '""C:\\My Tools\\run-step.bat" "hello world" "a&b""');

  // POSIX Node 目录布局（<prefix>/bin/node -> <prefix>/lib/node_modules/npm/bin/npm-cli.js）
  const posixPrefixLayout = resolveWindowsCmdInvocation("npm.cmd", ["install"], {
    platform: "win32",
    nodeExecPath: "/opt/node/bin/node",
    env: {},
    existsSyncImpl: (p) => p === "/opt/node/lib/node_modules/npm/bin/npm-cli.js"
  });
  assert.equal(posixPrefixLayout.kind, "node-cli");
  assert.equal(posixPrefixLayout.command, "/opt/node/bin/node");
  assert.deepEqual(posixPrefixLayout.args, [
    "/opt/node/lib/node_modules/npm/bin/npm-cli.js",
    "install"
  ]);

  // 4. POSIX 平台直通原命令并仍保持 windowsHide: true
  const posix = resolveWindowsCmdInvocation("npm", ["test"], { platform: "linux", env: {} });
  assert.equal(posix.kind, "direct");
  assert.equal(posix.command, "npm");
  assert.deepEqual(posix.args, ["test"]);
  assert.equal(posix.windowsHide, true);
});

test("spawnManaged 与 spawnSyncManaged 强制 windowsHide、解析 node/cmd、支持进程树追踪与真实执行", (t) => {
  // 1. 异步 mock spawn + trackProcessTree 登记与退出清理
  const seenAsync = [];
  const fakeChild = new EventEmitter();
  fakeChild.pid = 424242;
  const returned = spawnManaged("node", ["worker.mjs", "--ok"], {
    env: { TEST_KEY: "v" },
    trackProcessTree: true,
    processLabel: "managed-worker",
    spawnImpl: (cmd, args, opts) => {
      seenAsync.push({ cmd, args, opts });
      return fakeChild;
    }
  });
  assert.equal(returned, fakeChild);
  assert.equal(seenAsync.length, 1);
  assert.equal(seenAsync[0].cmd, process.execPath);
  assert.deepEqual(seenAsync[0].args, ["worker.mjs", "--ok"]);
  assert.equal(seenAsync[0].opts.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(seenAsync[0].opts.windowsHide, true);
  assert.equal(seenAsync[0].opts.shell, false);
  assert.equal("trackProcessTree" in seenAsync[0].opts, false);
  assert.equal("spawnImpl" in seenAsync[0].opts, false);

  assert.equal(registeredChildren().some((c) => c.pid === 424242), true);
  fakeChild.emit("exit", 0);
  assert.equal(registeredChildren().some((c) => c.pid === 424242), false);
  unregisterChild(424242);

  // 2. 真实运行 node 子进程验证 ELECTRON_RUN_AS_NODE 注入与 UTF-8 输出
  const realNode = spawnSyncManaged(
    "node",
    ["-e", "process.stdout.write(process.env.ELECTRON_RUN_AS_NODE + ':中文OK')"],
    { encoding: "utf8" }
  );
  assert.equal(realNode.status, 0);
  assert.equal(realNode.stdout, "1:中文OK");

  // 3. Windows 真实带空格目录 .bat 执行（仅 win32）
  if (process.platform === "win32") {
    const dir = makeTempDir(t, "equaxis-bat space-");
    const batPath = path.join(dir, "echo tool.cmd");
    fs.writeFileSync(
      batPath,
      `@echo off\r\n"${process.execPath}" -e "process.stdout.write(JSON.stringify(process.argv.slice(1)))" %*\r\n`,
      "utf8"
    );
    const batRes = spawnSyncManaged(batPath, ["plain", "with space", "a&b"], {
      encoding: "utf8"
    });
    assert.equal(batRes.status, 0, batRes.stderr);
    assert.deepEqual(JSON.parse(batRes.stdout.trim()), ["plain", "with space", "a&b"]);
  }
});

test("createManagedStreamDecoder 与 session.mjs / executor.mjs 对跨 chunk 多字节 UTF-8 零 U+FFFD 乱码", async (t) => {
  const sample = "你好世界🎉跨chunk中文输出验证";
  const rawBuf = Buffer.from(sample, "utf8");

  // 1. 纯解码器逐字节切分验证
  const decoder = createManagedStreamDecoder();
  let reconstructed = "";
  for (let i = 0; i < rawBuf.length; i += 1) {
    reconstructed += decoder.write(rawBuf.subarray(i, i + 1));
  }
  reconstructed += decoder.end();
  assert.equal(reconstructed, sample);
  assert.equal(reconstructed.includes("\uFFFD"), false);

  const errBuf = Buffer.from("错误边界🚀测试", "utf8");
  const createChunkedSpawn = () => () => {
    const child = new EventEmitter();
    child.pid = 77777;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    queueMicrotask(() => {
      // 刻意在第 2、5 字节处切开 3 字节中文与 4 字节 emoji
      child.stdout.write(rawBuf.subarray(0, 2));
      child.stdout.write(rawBuf.subarray(2, 7));
      child.stdout.end(rawBuf.subarray(7));
      child.stderr.write(errBuf.subarray(0, 2));
      child.stderr.end(errBuf.subarray(2));
      child.emit("close", 0, null);
    });
    return child;
  };

  const ws = makeTempDir(t, "equaxis-w3-utf8-");

  // 2. packages/sandbox/session.mjs (runSpawnInvocation Linux bwrap UDS 通道直接走 lines 528-560)
  const session = createSandboxSession({
    platform: "linux",
    probeImpl: async () => ({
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
    }),
    spawnImpl: createChunkedSpawn()
  });
  t.after(() => session.dispose());

  const sessionEvents = [];
  const ops = session.createPiBashOperations({
    resolveSpec: (cwd) =>
      createSandboxSpec({
        cwd,
        projectRoot: ws,
        tier: "os-sandbox",
        network: "allowlist",
        allowedHosts: ["example.com"]
      }),
    onExecutionEvent: (ev) => sessionEvents.push(ev)
  });
  const opsOut = await ops.exec("echo test", ws, {
    kernelNetworkAllowlistProbe: { supported: true, reason: "ok" },
    startUnixSocketProxyBridgeImpl: async () => ({
      hostSocketPath: path.join(ws, "mock-proxy.sock"),
      close: async () => {}
    })
  });
  assert.equal(opsOut.exitCode, 0);
  assert.equal(sessionEvents.length, 1);
  assert.equal(sessionEvents[0].result.stdout, sample);
  assert.equal(sessionEvents[0].result.stderr, "错误边界🚀测试");
  assert.equal(sessionEvents[0].result.stdout.includes("\uFFFD"), false);
  assert.equal(sessionEvents[0].result.stderr.includes("\uFFFD"), false);

  // 3. packages/sandbox/executor.mjs
  const execRes = await executeInSandbox(
    createSandboxSpec({ cwd: ws, projectRoot: ws, tier: "host", network: "full" }),
    {
      command: "echo",
      args: ["test"],
      platform: "win32",
      probeImpl: async () => ({
        platform: "win32",
        currentlySandboxed: false,
        tiers: [],
        byTier: { host: { tier: "host", engine: "host", available: true, kernelIsolated: false } }
      }),
      spawnImpl: createChunkedSpawn()
    }
  );
  assert.equal(execRes.stdout, sample);
  assert.equal(execRes.stderr, "错误边界🚀测试");
  assert.equal(execRes.stdout.includes("\uFFFD"), false);
  assert.equal(execRes.stderr.includes("\uFFFD"), false);
});

test("ast-tools / hooks-engine / productization 危险启动点改造保持测试兼容并走受控封装", async (t) => {
  // 1. ast-tools: 存在局部 node_modules/typescript/bin/tsc 时优先使用 node + tscBin
  const astWs = makeTempDir(t, "equaxis-ast-tsc-");
  const tscBin = path.join(astWs, "node_modules", "typescript", "bin", "tsc");
  fs.mkdirSync(path.dirname(tscBin), { recursive: true });
  fs.writeFileSync(tscBin, "// mock tsc\n", "utf8");
  fs.writeFileSync(path.join(astWs, "a.ts"), "export const oldName = 1;\nconst y = oldName;\n", "utf8");

  const astCalls = [];
  const res = renameAst(
    { path: "a.ts", line: 0, character: 14, newName: "newName" },
    { cwd: astWs }
  );
  const applied = renameAst(
    {
      path: "a.ts",
      line: 0,
      character: 14,
      newName: "newName",
      apply: true,
      expectedHashes: res.expectedHashes,
      verify: "tsc"
    },
    {
      cwd: astWs,
      spawnSyncImpl: (cmd, args, opts) => {
        astCalls.push({ cmd, args, opts });
        return { status: 0, stdout: "", stderr: "" };
      }
    }
  );
  assert.equal(applied.verify.ok, true);
  assert.equal(astCalls.length, 1);
  assert.equal(astCalls[0].cmd, process.execPath);
  assert.deepEqual(astCalls[0].args, [tscBin, "--noEmit"]);
  assert.equal(astCalls[0].opts.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(astCalls[0].opts.windowsHide, true);

  // 2. hooks-engine: Windows 下 .cmd 钩子在进 spawnImpl 前自动转为 cmd.exe /d /s /c + windowsHide: true
  const hookCalls = [];
  const engine = createHooksEngine({
    cwd: astWs,
    platform: "win32",
    spawnImpl: (cmd, args, opts) => {
      hookCalls.push({ cmd, args, opts });
      const proc = new EventEmitter();
      proc.pid = 88811;
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      queueMicrotask(() => {
        proc.stdout.end("ok");
        proc.stderr.end();
        proc.emit("close", 0, null);
      });
      return proc;
    },
    config: {
      version: 1,
      hooks: [
        {
          id: "cmd-hook",
          name: "Win Cmd Hook",
          event: "SessionStart",
          matcher: "*",
          command: "C:\\tools\\lint.cmd",
          args: ["--fix"],
          timeoutMs: 1000,
          onFailure: "warn"
        }
      ]
    }
  });
  await engine.runEvent("SessionStart", {});
  assert.equal(hookCalls.length, 1);
  assert.match(path.win32.basename(hookCalls[0].cmd).toLowerCase(), /^cmd(\.exe)?$/);
  assert.equal(hookCalls[0].opts.windowsHide, true);
  assert.equal(hookCalls[0].opts.shell, false);
  assert.deepEqual(hookCalls[0].args.slice(0, 3), ["/d", "/s", "/c"]);

  // 3. productization: win32 且无 npmCommand 时不会裸传 npm.cmd 给 shell:false
  const prodWs = makeTempDir(t, "equaxis-prod-win-");
  fs.mkdirSync(path.join(prodWs, ".pi", "extensions"), { recursive: true });
  for (const name of [
    "provider.ts",
    "reliability-harness.ts",
    "memory.ts",
    "skills.ts",
    "subagent-engine.ts",
    "web-crawler.ts",
    "tool-catalog.ts",
    "tool-scheduler.ts",
    "protocol-tools.ts",
    "ast-tools.ts"
  ]) {
    fs.writeFileSync(path.join(prodWs, ".pi", "extensions", name), "export default () => {};\n");
  }
  fs.mkdirSync(path.join(prodWs, "node_modules", "@earendil-works", "pi-coding-agent", "dist"), {
    recursive: true
  });
  fs.writeFileSync(
    path.join(prodWs, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js"),
    "#!/usr/bin/env node\n"
  );
  fs.writeFileSync(
    path.join(prodWs, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"),
    JSON.stringify({ version: "0.83.0" })
  );
  fs.writeFileSync(
    path.join(prodWs, "package.json"),
    JSON.stringify({
      name: "equaxis-agent",
      version: "1.0.0",
      private: true,
      type: "module",
      engines: { node: ">=22.19.0" },
      dependencies: { "@earendil-works/pi-coding-agent": "0.83.0" }
    })
  );
  fs.writeFileSync(
    path.join(prodWs, ".pi", "equaxis.json"),
    JSON.stringify({
      schemaVersion: 1,
      runtime: {
        profile: "full",
        services: { config: true, diagnostics: true, trace: true, status: true },
        gates: {
          enabled: true,
          minBenchmarkPassRate: 0.8,
          maxReliabilityRegression: 0.02,
          maxUnitCostUsd: 0.05,
          maxLatencyMs: 30000,
          minImprovementDelta: 0.01
        }
      },
      extensions: { manifest: ".pi/extensions/contracts.json", enabled: [], disabled: [] },
      reliability: {
        mode: "enforce",
        traceDir: ".pi/runtime",
        trace: { maxFileBytes: 5242880, maxFiles: 3 },
        protectPaths: [".env", ".git/", "node_modules/", "*.pem", "*.key"],
        approval: {
          highRiskBash: true,
          writesOutsideWorkspace: true,
          externalEditPolicy: "prompt",
          externalEditRoots: [],
          sessionFork: false
        },
        limits: { maxToolCallsPerTurn: 30, maxHighRiskCallsPerTurn: 3, maxRepairAttemptsPerError: 2 },
        toolRouting: { enabled: true, maxCandidates: 5 }
      },
      memory: {
        enabled: false,
        pythonCommand: "python",
        rootDir: ".equaxis/memory",
        autoRecall: true,
        defaultWing: "equaxis",
        defaultRoom: "general",
        recallLimit: 5,
        maxContextChars: 8000,
        maxStoredMessageChars: 24000,
        requestTimeoutMs: 60000,
        governance: {
          enabled: true,
          auditPath: ".pi/runtime/memory-governance/memories.jsonl",
          retentionDays: { hot: 3650, warm: 365, cold: 180 }
        }
      },
      evaluation: {
        enabled: true,
        rootDir: ".pi/runtime/eval-loop",
        minSamples: 5,
        minSuccessRateDelta: 0.02,
        maxLatencyRegression: 0.1,
        maxCostRegression: 0.15,
        confidenceZ: 1.96
      }
    })
  );
  fs.writeFileSync(
    path.join(prodWs, ".pi", "extensions", "contracts.json"),
    JSON.stringify({
      schemaVersion: 1,
      manifestVersion: 1,
      piRange: ">=0.83.0 <0.84.0",
      extensions: [
        { id: "provider", entry: "provider.ts", contractVersion: 1, piRange: ">=0.83.0 <0.84.0", failureMode: "fatal", requires: [], provides: ["provider:test"] },
        { id: "reliability", entry: "reliability-harness.ts", contractVersion: 1, piRange: ">=0.83.0 <0.84.0", failureMode: "fatal", requires: [], provides: ["core:policy"] },
        { id: "protocol-tools", entry: "protocol-tools.ts", contractVersion: 1, piRange: ">=0.83.0 <0.84.0", failureMode: "degrade", requires: ["core:policy"], provides: ["tool:advisor_consult", "tool:lsp_probe", "tool:dap_probe"] },
        { id: "ast-tools", entry: "ast-tools.ts", contractVersion: 1, piRange: ">=0.83.0 <0.84.0", failureMode: "degrade", requires: ["core:policy"], provides: ["tool:ast_inspect", "tool:ast_rename"] }
      ]
    })
  );

  const prodCalls = [];
  const prodRes = runProductizationCommand("install", {
    projectRoot: prodWs,
    cwd: prodWs,
    env: { OPENAI_API_KEY: "test-key" },
    nodeVersion: "22.19.0",
    platform: "win32",
    nodeCommand: "C:\\Equaxis\\EquaxisDesktop.exe",
    spawnSyncImpl: (cmd, args, opts) => {
      prodCalls.push({ cmd, args, opts });
      return { status: 0, stdout: "ok\n", stderr: "" };
    }
  });
  assert.equal(prodRes.ok, true);
  assert.notEqual(prodCalls[0].cmd, "npm.cmd");
  assert.equal(prodCalls[0].opts.windowsHide, true);
});

test("check-spawn-hygiene 扫描真实仓库通过，并精确拦截裸 node/npx 与缺失 windowsHide", () => {
  const realReport = checkSpawnHygiene({ repoRoot });
  assert.equal(realReport.ok, true, JSON.stringify(realReport.violations));
  assert.ok(realReport.filesChecked > 50);

  const badCode = [
    'import { spawn, spawnSync } from "node:child_process";',
    'spawn("node", ["a.js"], { windowsHide: true });',
    "spawn('npx', ['tsc'], { windowsHide: true });",
    'spawnSync("npx", ["vitest"]);',
    'spawn("git", ["status"], { stdio: "pipe" });',
    '// spawn("node", ["comment-should-be-ignored.js"]);',
    'const s = "spawn(\\"node\\", [\\"string-ignored.js\\"])";'
  ].join("\n");

  const findings = scanFileForSpawnHygiene(badCode, "src/bad-sample.mjs");
  assert.deepEqual(
    findings.map((f) => [f.line, f.kind]),
    [
      [2, "bare-command"],
      [3, "bare-command"],
      [4, "bare-command"],
      [5, "missing-windows-hide"]
    ]
  );

  const exemptCall = [
    'import { spawn } from "node:child_process";',
    "/* equaxis-spawn-exempt */",
    'spawn("node", ["exempt.js"]);'
  ].join("\n");
  assert.deepEqual(scanFileForSpawnHygiene(exemptCall, "src/exempt.mjs"), []);
});

test("escapeWindowsCmdArg 与 resolveWindowsCmdInvocation 阻断 CR/LF、% 环境变量展开及引号逃逸", () => {
  // 合法安全参数继续通过
  assert.equal(escapeWindowsCmdArg('say "hi"'), '"say \\"hi\\""');
  assert.equal(escapeWindowsCmdArg("a&b|c"), '"a&b|c"');

  // 换行与 NUL 拒绝
  assert.throws(() => escapeWindowsCmdArg("x\0y"), /NUL byte/i);
  assert.throws(() => escapeWindowsCmdArg("a\rb"), /CR\/LF/i);
  assert.throws(() => escapeWindowsCmdArg("a\nb"), /CR\/LF/i);

  // % 环境变量展开拒绝（含单个 % 以防跨参数拼接）
  assert.throws(() => escapeWindowsCmdArg("%COMSPEC%"), /%/);
  assert.throws(() => escapeWindowsCmdArg("prefix%"), /%/);

  // 引号逃逸与奇偶引号失衡拒绝（cmd.exe 不把 \\" 当转义）
  assert.throws(() => escapeWindowsCmdArg('a\\"&calc'), /metacharacter/i);
  assert.throws(() => escapeWindowsCmdArg('a"&calc'), /metacharacter/i);
  assert.throws(() => escapeWindowsCmdArg('say "a&b"'), /metacharacter/i);
  assert.throws(() => escapeWindowsCmdArg('a"b'), /unbalanced double quote/i);
  assert.throws(() => escapeWindowsCmdArg('a"!DELAYED!'), /metacharacter/i);

  // resolveWindowsCmdInvocation 在 cmd 包装分支同样 fail-closed
  assert.throws(
    () =>
      resolveWindowsCmdInvocation("C:\\tools\\run.cmd", ['a\\"&calc'], {
        platform: "win32",
        env: { COMSPEC: "cmd.exe" }
      }),
    /metacharacter/i
  );
  assert.throws(
    () =>
      resolveWindowsCmdInvocation("C:\\tools\\run.cmd", ["%COMSPEC%"], {
        platform: "win32",
        env: { COMSPEC: "cmd.exe" }
      }),
    /%/
  );
  assert.throws(
    () =>
      resolveWindowsCmdInvocation("C:\\tools\\run.cmd", ["line1\r\nline2"], {
        platform: "win32",
        env: { COMSPEC: "cmd.exe" }
      }),
    /CR\/LF/i
  );
});

