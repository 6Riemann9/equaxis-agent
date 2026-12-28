import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { createSandboxSpec } from "#protocol/sandbox-spec";
import { getWorkspaceTelemetryHub, resetTelemetryHubs } from "../src/extension-runtime-services.mjs";
import { trustWorkspace } from "../src/workspace-trust.mjs";
import {
  POWERSHELL_PARSER_ERROR_RE,
  POWERSHELL_SYNTAX_DIAGNOSTIC_HINT,
  WINDOWS_POWERSHELL_SANDBOX_NOTE,
  buildWindowsSandboxBashToolMetadata,
  describeWindowsSandboxShell,
  resolveWindowsNativePosixShell,
  shouldEmitWindowsPowerShellHint,
  wrapCommandForWindowsBusyBox
} from "#sandbox/windows-shell-hints";
import {
  adaptCommandForWindowsPowerShell,
  analyzeEscalationFromResult,
  classifySandboxDenial,
  createSandboxSession,
  ensureWindowsNativePosixShell,
  extractZipEntryBuffer,
  resolveDefaultBashShell,
  resolveDefaultPowerShell,
  resolveNativeAccelerator,
  wrapCommandForWindowsSandboxPowerShell
} from "#sandbox";

test("UTF-8 file guidance only applies to commands routed to Windows PowerShell 5.1", () => {
  const legacy = describeWindowsSandboxShell({ platform: "win32" });
  assert.match(legacy, /-Encoding UTF8/);
  assert.match(legacy, /read\/edit\/write/);
  assert.match(legacy, /do not short-circuit/);
  assert.match(legacy, /\$LASTEXITCODE/);
  const modern = describeWindowsSandboxShell({ platform: "win32", shellKind: "pwsh" });
  assert.match(modern, /PowerShell 7/);
  assert.doesNotMatch(modern, /-Encoding|read\/edit\/write/);
  assert.equal(describeWindowsSandboxShell({ platform: "linux" }), null);
  assert.equal(describeWindowsSandboxShell({ platform: "win32", routedToPowerShell: false }), null);
});

/**
 * 构造临时目录树测试辅助函数，并在用例结束时自动清理。
 */
function createTempTree(t, prefix = "equaxis-win-shell-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return root;
}

/**
 * 在指定路径写入占位可执行文件（自动创建父目录）。
 */
function touchFile(filePath, content = "") {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
  return filePath;
}

test("adaptCommandForWindowsPowerShell 为引号可执行路径前置 & 并保留已有调用符与后续语句", () => {
  // a) 双引号路径与带参数场景
  assert.equal(
    adaptCommandForWindowsPowerShell('"C:/Program Files/nodejs/node.exe" "probe-net.cjs"'),
    '& "C:/Program Files/nodejs/node.exe" "probe-net.cjs"'
  );

  // 单引号路径与反斜杠路径
  assert.equal(
    adaptCommandForWindowsPowerShell("'D:\\a b\\c.exe' arg --flag"),
    "& 'D:\\a b\\c.exe' arg --flag"
  );

  // 已有 & 或 . 调用操作符时不重复前置
  assert.equal(
    adaptCommandForWindowsPowerShell('& "C:/Program Files/nodejs/node.exe" "probe-net.cjs"'),
    '& "C:/Program Files/nodejs/node.exe" "probe-net.cjs"'
  );
  assert.equal(
    adaptCommandForWindowsPowerShell("&'D:\\a b\\c.exe' arg"),
    "&'D:\\a b\\c.exe' arg"
  );
  assert.equal(
    adaptCommandForWindowsPowerShell('. "C:/scripts/init.ps1"'),
    '. "C:/scripts/init.ps1"'
  );

  // 前导空白/空行与分号、管道、多行命令保持其余内容不变
  assert.equal(
    adaptCommandForWindowsPowerShell('  \n  "C:/Program Files/nodejs/node.exe" "app.cjs"; echo ok\nWrite-Output 2'),
    '  \n  & "C:/Program Files/nodejs/node.exe" "app.cjs"; echo ok\nWrite-Output 2'
  );
  assert.equal(
    adaptCommandForWindowsPowerShell('"D:/tools/cli.exe" --json | Select-String ok'),
    '& "D:/tools/cli.exe" --json | Select-String ok'
  );

  // 环境变量前缀或纯 PowerShell 字符串表达式不得误加 &
  assert.equal(
    adaptCommandForWindowsPowerShell('$env:HTTP_PROXY="http://127.0.0.1:8080"; "C:/node.exe"'),
    '$env:HTTP_PROXY="http://127.0.0.1:8080"; "C:/node.exe"'
  );
  assert.equal(
    adaptCommandForWindowsPowerShell("FOO=bar 'D:\\tool.exe' --v"),
    "FOO=bar 'D:\\tool.exe' --v"
  );
  assert.equal(
    adaptCommandForWindowsPowerShell('"hello" | Select-String h'),
    '"hello" | Select-String h'
  );
  assert.equal(
    adaptCommandForWindowsPowerShell('"C:/dir/" + $file'),
    '"C:/dir/" + $file'
  );
  assert.equal(
    adaptCommandForWindowsPowerShell('"https://example.com"'),
    '"https://example.com"'
  );
  // 未闭合引号安全返回原串
  assert.equal(
    adaptCommandForWindowsPowerShell('"C:/Program Files/node.exe'),
    '"C:/Program Files/node.exe'
  );
});

test("wrapCommandForWindowsSandboxPowerShell 注入 UTF-8 无 BOM 编码与 $OutputEncoding 并适配引号命令", () => {
  const wrappedNode = wrapCommandForWindowsSandboxPowerShell('"C:/Program Files/nodejs/node.exe" "probe-net.cjs"');
  assert.match(wrappedNode, /\[Console\]::OutputEncoding = \[System\.Text\.UTF8Encoding\]::new\(\$false\)/);
  assert.match(wrappedNode, /\$OutputEncoding = \[System\.Text\.UTF8Encoding\]::new\(\$false\)/);
  assert.equal(
    wrappedNode.endsWith('\n& "C:/Program Files/nodejs/node.exe" "probe-net.cjs"'),
    true
  );

  // 确认真实执行的赋值语句中不包含无参数 Encoding::UTF8 赋值（仅注释兼容标记允许出现）
  const executableLines = wrappedNode
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n");
  assert.doesNotMatch(executableLines, /\[System\.Text\.Encoding\]::UTF8/);
});

test("resolveDefaultBashShell 从 Scoop/用户级 Git 目录树推导 Git Bash 并过滤 System32 stub，缺失时优先回退 pwsh", (t) => {
  const root = createTempTree(t, "equaxis-w4-shell-");

  // 1) 构造假 System32\bash.exe（WSL stub，必须被过滤）+ Scoop 风格 Git 目录树（.../cmd/git.exe + ../bin/bash.exe）
  const sysRoot = path.join(root, "Windows");
  touchFile(path.join(sysRoot, "System32", "bash.exe"), "wsl-stub");
  touchFile(path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), "ps5");

  const scoopCurrent = path.join(root, "scoop", "apps", "git", "current");
  const scoopCmdDir = path.join(scoopCurrent, "cmd");
  touchFile(path.join(scoopCmdDir, "git.exe"), "git");
  const expectedScoopBash = touchFile(path.join(scoopCurrent, "bin", "bash.exe"), "git-bash");

  const fromScoopPath = resolveDefaultBashShell({
    platform: "win32",
    env: {
      PATH: [path.join(sysRoot, "System32"), scoopCmdDir].join(";"),
      ProgramFiles: "",
      "ProgramFiles(x86)": "",
      SystemRoot: sysRoot
    }
  });
  assert.equal(fromScoopPath.kind, "bash");
  assert.equal(path.resolve(fromScoopPath.shell), path.resolve(expectedScoopBash));

  // 2) mingw64/bin/git.exe 通过 ../../usr/bin/bash.exe 推导
  const userGitRoot = path.join(root, "user-git");
  const mingwBinDir = path.join(userGitRoot, "mingw64", "bin");
  touchFile(path.join(mingwBinDir, "git.exe"), "git");
  const expectedUsrBash = touchFile(path.join(userGitRoot, "usr", "bin", "bash.exe"), "git-bash");

  const fromMingwPath = resolveDefaultBashShell({
    platform: "win32",
    env: {
      PATH: mingwBinDir,
      ProgramFiles: "",
      "ProgramFiles(x86)": "",
      SystemRoot: sysRoot
    }
  });
  assert.equal(fromMingwPath.kind, "bash");
  assert.equal(path.resolve(fromMingwPath.shell), path.resolve(expectedUsrBash));

  // 3) 未写入 PATH 的 LOCALAPPDATA\Programs\Git 也能被发现
  const localAppData = path.join(root, "LocalAppData");
  const localBash = touchFile(path.join(localAppData, "Programs", "Git", "bin", "bash.exe"), "git-bash");
  const fromLocalAppData = resolveDefaultBashShell({
    platform: "win32",
    env: {
      PATH: path.join(sysRoot, "System32"),
      LOCALAPPDATA: localAppData,
      ProgramFiles: "",
      "ProgramFiles(x86)": "",
      SystemRoot: sysRoot
    }
  });
  assert.equal(fromLocalAppData.kind, "bash");
  assert.equal(path.resolve(fromLocalAppData.shell), path.resolve(localBash));

  // 4) 无任何 Git Bash 时：若 PATH 有 pwsh.exe 则优先回退 pwsh，否则回退 PowerShell 5.1
  const pwshDir = path.join(root, "pwsh7");
  const pwshExe = touchFile(path.join(pwshDir, "pwsh.exe"), "pwsh7");
  const fallbackPwsh = resolveDefaultBashShell({
    platform: "win32",
    env: {
      PATH: [path.join(sysRoot, "System32"), pwshDir].join(";"),
      ProgramFiles: "",
      "ProgramFiles(x86)": "",
      SystemRoot: sysRoot
    }
  });
  assert.equal(fallbackPwsh.kind, "pwsh");
  assert.equal(path.resolve(fallbackPwsh.shell), path.resolve(pwshExe));

  const fallbackPs5 = resolveDefaultBashShell({
    platform: "win32",
    env: {
      PATH: path.join(sysRoot, "System32"),
      ProgramFiles: "",
      "ProgramFiles(x86)": "",
      SystemRoot: sysRoot
    }
  });
  assert.equal(fallbackPs5.kind, "powershell");
  assert.equal(
    path.resolve(fallbackPs5.shell),
    path.resolve(path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"))
  );

  // resolveDefaultPowerShell 独立校验
  assert.equal(resolveDefaultPowerShell({ env: { PATH: pwshDir, SystemRoot: sysRoot } }).kind, "pwsh");
  assert.equal(resolveDefaultPowerShell({ env: { PATH: "", SystemRoot: sysRoot } }).kind, "powershell");
});

test("Windows os-sandbox 路由至 PowerShell 触发 ParserError 时附带 bash 语法诊断提示", async (t) => {
  const root = createTempTree(t, "equaxis-win-parser-err-");
  const seenInvocations = [];
  const parserErrorFixtures = [
    {
      cmd: "echo a && echo b",
      stderr:
        "At line:1 char:8\n+ echo a && echo b\n+        ~~\nThe token '&&' is not a valid statement separator in this version.\n    + CategoryInfo          : ParserError: (:) [], ParentContainsErrorRecordException"
    },
    {
      cmd: "if [ -f a ]; then echo $(cat a); fi",
      stderr:
        "ParserError:\nLine |\n   1 |  if [ -f a ]; then echo $(cat a); fi\n     |    ~\n     | Unexpected token '[' in expression or statement."
    }
  ];

  let idx = 0;
  const session = createSandboxSession({
    platform: "win32",
    baseEnv: { PATH: "", SystemRoot: "C:\\Windows" },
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
    spawnImpl: (cmd, args) => {
      seenInvocations.push({ cmd, args });
      const fixture = parserErrorFixtures[idx] ?? parserErrorFixtures[0];
      idx += 1;
      const child = new EventEmitter();
      child.pid = 9500 + idx;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      queueMicrotask(() => {
        child.stdout.end("");
        child.stderr.end(fixture.stderr);
        child.emit("close", 1, null);
      });
      return child;
    }
  });
  t.after(() => session.dispose());

  const events = [];
  const ops = session.createPiBashOperations({
    resolveSpec: (cwd) =>
      createSandboxSpec({
        cwd,
        projectRoot: root,
        tier: "os-sandbox",
        writablePaths: [root],
        network: "full"
      }),
    resolveShell: () => ({ shell: "C:\\Program Files\\Git\\bin\\bash.exe", args: ["-c"], kind: "bash" }),
    onExecutionEvent: (ev) => events.push(ev)
  });

  for (const fixture of parserErrorFixtures) {
    const chunks = [];
    const out = await ops.exec(fixture.cmd, root, {
      onData: (buf) => chunks.push(buf.toString("utf8"))
    });
    const combinedOutput = chunks.join("");
    assert.equal(out.exitCode, 1);
    assert.match(
      combinedOutput,
      /\[Equaxis Sandbox\] 该命令疑似包含 bash 语法，当前 Windows 沙箱执行器为 PowerShell，请改用 PowerShell 语法或使用独立执行参数/
    );
    assert.match(
      String(out.diagnostic ?? ""),
      /\[Equaxis Sandbox\] 该命令疑似包含 bash 语法，当前 Windows 沙箱执行器为 PowerShell/
    );
  }

  assert.equal(seenInvocations.length, 2);
  assert.equal(events.length, 2);
  assert.match(events[0].result.stderr, /\[Equaxis Sandbox\] 该命令疑似包含 bash 语法/);
});

test("analyzeEscalationFromResult 在 network=allowlist 下识别代理/网络拒绝并拦截私有地址提权", () => {
  const allowSpec = createSandboxSpec({
    cwd: os.tmpdir(),
    projectRoot: os.tmpdir(),
    tier: "os-sandbox",
    network: "allowlist",
    allowedHosts: ["registry.npmjs.org"]
  });

  // 1) allowlist 下无 proxyDenials 但 stderr 含 403 / 代理拒绝 -> 产出可审批 network 提权请求
  const escFrom403 = analyzeEscalationFromResult({
    exitCode: 1,
    stderr: "curl: (56) Received HTTP code 403 from proxy after CONNECT",
    spec: allowSpec,
    command: "curl https://blocked.example.com/pkg.tgz",
    proxyDenials: []
  });
  assert.equal(escFrom403?.kind, "network");
  assert.equal(escFrom403?.escalatable, true);
  assert.equal(escFrom403?.blockedTarget, "blocked.example.com");
  assert.equal(escFrom403?.suggestedSpec?.network, "allowlist");
  assert.deepEqual(escFrom403?.suggestedSpec?.allowedHosts, ["registry.npmjs.org", "blocked.example.com"]);

  // 2) allowlist 下 stderr 含 502 Bad Gateway 与目标主机信息 -> 同样识别并保留原白名单
  const escFrom502 = classifySandboxDenial({
    exitCode: 1,
    stderr: "HTTP/1.1 502 Bad Gateway from proxy for https://api.github.com/zen",
    spec: allowSpec,
    command: "node fetch.mjs",
    proxyDenials: []
  });
  assert.equal(escFrom502?.kind, "network");
  assert.equal(escFrom502?.escalatable, true);
  assert.equal(escFrom502?.blockedTarget, "api.github.com");
  assert.deepEqual(escFrom502?.suggestedSpec?.allowedHosts, ["registry.npmjs.org", "api.github.com"]);

  // 3) allowlist 下针对回环/内网/云元数据 IP 的拒绝强制 fail-closed（escalatable=false, suggestedSpec=null）
  for (const [privateTarget, stderrText] of [
    ["127.0.0.1", "connect ECONNREFUSED 127.0.0.1:8080"],
    ["169.254.169.254", "HTTP/1.1 403 Forbidden X-Equaxis-Sandbox-Deny: PRIVATE_IP_BLOCKED"]
  ]) {
    const blockedPrivate = analyzeEscalationFromResult({
      exitCode: 1,
      stderr: stderrText,
      spec: allowSpec,
      command: `curl http://${privateTarget}/latest/meta-data/`,
      proxyDenials: []
    });
    assert.equal(blockedPrivate?.kind, "network", `expected network escalation for ${privateTarget}`);
    assert.equal(blockedPrivate?.blockedTarget, privateTarget);
    assert.equal(blockedPrivate?.escalatable, false, `must fail-closed for ${privateTarget}`);
    assert.equal(blockedPrivate?.suggestedSpec, null);
  }
});

test("sandbox.ts 在 Zen / host 模式下不注入 Windows PowerShell 5.1 提示并标注 sbx:off(zen)", async (t) => {
  const root = createTempTree(t, "equaxis-sandbox-zen-meta-");
  fs.mkdirSync(path.join(root, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".pi", "equaxis.json"),
    JSON.stringify({
      schemaVersion: 1,
      sandbox: { enabled: true, defaultTier: "os-sandbox" }
    }),
    "utf8"
  );

  const prevDesktopMode = process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = path.join(root, ".equaxis-home");
  process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = "zen";
  t.after(() => {
    if (prevDesktopMode === undefined) delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
    else process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = prevDesktopMode;
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
  });

  const modUrl = pathToFileURL(path.resolve(".pi/extensions/sandbox.ts")).href;
  const { default: equaxisSandbox } = await import(`${modUrl}?v=zen-meta-check`);

  const tools = new Map();
  const handlers = new Map();
  const statuses = new Map();
  const mockPi = {
    registerTool: (def) => tools.set(def.name, def),
    registerCommand: () => {},
    on: (ev, fn) => {
      if (!handlers.has(ev)) handlers.set(ev, []);
      handlers.get(ev).push(fn);
    }
  };
  equaxisSandbox(mockPi);

  const bashDef = tools.get("bash");
  assert.ok(bashDef, "sandbox.ts must register bash tool");
  const joinedMeta = [
    bashDef.description ?? "",
    bashDef.promptSnippet ?? "",
    ...(Array.isArray(bashDef.promptGuidelines) ? bashDef.promptGuidelines : [])
  ].join("\n");
  assert.equal(/Windows PowerShell 5\.1/i.test(joinedMeta), false, "Zen 模式下的 bash 元数据不应误导为 Windows PowerShell 5.1");

  const ctx = {
    cwd: root,
    hasUI: true,
    ui: {
      setStatus: (key, val) => statuses.set(key, val),
      notify: () => {}
    }
  };
  for (const fn of handlers.get("session_start") ?? []) {
    await fn({ reason: "startup" }, ctx);
  }
  assert.equal(statuses.get("sandbox"), "sbx:off(zen)");
});

test("P0-9: PowerShell 5.1 heredoc 中英文报错匹配、替代方案提示与 #Requires / param( 免破坏 preamble", async (t) => {
  // 1) 中英文 heredoc 报错与 RedirectionNotSupported 全部命中
  const heredocErrors = [
    "所在位置 行:1 字符: 10\n+ python - <<'PY'\n+          ~\n为将来使用保留了“<”运算符。\n    + FullyQualifiedErrorId : RedirectionNotSupported",
    "“<”运算符是为将来使用而保留的。",
    "At line:1 char:10\nThe '<' operator is reserved for future use.\n    + FullyQualifiedErrorId : RedirectionNotSupported"
  ];
  for (const errText of heredocErrors) {
    assert.equal(POWERSHELL_PARSER_ERROR_RE.test(errText), true, `POWERSHELL_PARSER_ERROR_RE must match: ${errText}`);
    assert.equal(shouldEmitWindowsPowerShellHint("python - <<'PY'\nprint(1)\nPY", errText), true);
  }

  // 2) shouldEmitWindowsPowerShellHint 识别未加引号的 << / <<< heredoc 且不误伤引号内 <<
  assert.equal(shouldEmitWindowsPowerShellHint("python - <<'PY'\nprint(1)\nPY", ""), true);
  assert.equal(shouldEmitWindowsPowerShellHint("cat <<EOF\nhello\nEOF", ""), true);
  assert.equal(shouldEmitWindowsPowerShellHint('grep foo <<< "foo"', ""), true);
  assert.equal(shouldEmitWindowsPowerShellHint('node -e "console.log(1 << 2)"', "AssertionError"), false);

  // 3) 诊断提示包含明确的 PowerShell here-string / 脚本文件替代方案
  assert.match(POWERSHELL_SYNTAX_DIAGNOSTIC_HINT, /@'\s*\.\.\.\s*'@|脚本文件/);
  assert.match(WINDOWS_POWERSHELL_SANDBOX_NOTE, /@'\s*\.\.\.\s*'@|script file/i);

  // 4) wrapCommandForWindowsSandboxPowerShell 跳过 #Requires 与 param( 脚本的 preamble 注入
  const reqScript = "#Requires -Version 5.1\nWrite-Output ok";
  assert.equal(wrapCommandForWindowsSandboxPowerShell(reqScript), reqScript);

  const paramScript = 'param([string]$Name = "equaxis")\nWrite-Output $Name';
  assert.equal(wrapCommandForWindowsSandboxPowerShell(paramScript), paramScript);

  const attrParamScript = "# header comment\n<# block #>\n[CmdletBinding()]\nparam([int]$N = 1)\nWrite-Output $N";
  assert.equal(wrapCommandForWindowsSandboxPowerShell(attrParamScript), attrParamScript);

  // 普通命令依然注入 preamble
  assert.match(wrapCommandForWindowsSandboxPowerShell("Write-Output ok"), /UTF8Encoding/);

  // 5) session.createPiBashOperations 透传真实 effectiveShell / routedToPowerShell，并在 heredoc 中文错时输出替代提示
  const root = createTempTree(t, "equaxis-p0-9-heredoc-");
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
    spawnImpl: () => {
      const child = new EventEmitter();
      child.pid = 9601;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      queueMicrotask(() => {
        child.stdout.end("");
        child.stderr.end("为将来使用保留了“<”运算符。\nFullyQualifiedErrorId : RedirectionNotSupported");
        child.emit("close", 1, null);
      });
      return child;
    }
  });
  t.after(() => session.dispose());

  const events = [];
  const ops = session.createPiBashOperations({
    resolveSpec: (cwd) =>
      createSandboxSpec({ cwd, projectRoot: root, tier: "os-sandbox", writablePaths: [root], network: "full" }),
    resolveShell: () => ({ shell: "C:\\Program Files\\Git\\bin\\bash.exe", args: ["-c"], kind: "bash" }),
    onExecutionEvent: (ev) => events.push(ev)
  });

  const chunks = [];
  const out = await ops.exec("python - <<'PY'\nprint(1)\nPY", root, {
    onData: (buf) => chunks.push(buf.toString("utf8"))
  });
  assert.equal(out.exitCode, 1);
  assert.equal(out.effectiveShell, "powershell");
  assert.equal(out.routedToPowerShell, true);
  assert.match(String(out.diagnostic ?? ""), /@'\s*\.\.\.\s*'@/);
  assert.match(chunks.join(""), /@'\s*\.\.\.\s*'@/);
  assert.equal(events.length, 1);
  assert.equal(events[0].effectiveShell, "powershell");
  assert.equal(events[0].routedToPowerShell, true);
  assert.equal(events[0].result.effectiveShell, "powershell");
  assert.equal(events[0].result.routedToPowerShell, true);

  // host 模式下直接跑 Git Bash 时透传 effectiveShell: "bash", routedToPowerShell: false
  const hostEvents = [];
  const hostOps = session.createPiBashOperations({
    resolveSpec: (cwd) =>
      createSandboxSpec({ cwd, projectRoot: root, tier: "host", writablePaths: [root], network: "full" }),
    resolveShell: () => ({ shell: "C:\\Program Files\\Git\\bin\\bash.exe", args: ["-c"], kind: "bash" }),
    onExecutionEvent: (ev) => hostEvents.push(ev)
  });
  const hostOut = await hostOps.exec("echo ok", root, {});
  assert.equal(hostOut.effectiveShell, "bash");
  assert.equal(hostOut.routedToPowerShell, false);
  assert.equal(hostEvents[0].effectiveShell, "bash");
  assert.equal(hostEvents[0].routedToPowerShell, false);
});

test("P0-9: sandbox.ts 在 session_start / 模式切换 / /sandbox tier 变更时动态刷新 bash 元数据", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows os-sandbox bash tool metadata refresh test");
    return;
  }

  const root = createTempTree(t, "equaxis-p0-9-meta-refresh-");
  fs.mkdirSync(path.join(root, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".pi", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, sandbox: { enabled: true, defaultTier: "os-sandbox" } }),
    "utf8"
  );

  const prevDesktopMode = process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = path.join(root, ".equaxis-home");
  delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
  t.after(() => {
    if (prevDesktopMode === undefined) delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
    else process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = prevDesktopMode;
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
  });

  const modUrl = pathToFileURL(path.resolve(".pi/extensions/sandbox.ts")).href;
  const { default: equaxisSandbox } = await import(`${modUrl}?v=p0-9-refresh`);

  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  const statuses = new Map();
  const mockPi = {
    registerTool: (def) => tools.set(def.name, def),
    registerCommand: (name, def) => commands.set(name, def),
    on: (ev, fn) => {
      if (!handlers.has(ev)) handlers.set(ev, []);
      handlers.get(ev).push(fn);
    }
  };
  equaxisSandbox(mockPi);

  const metaText = () => {
    const def = tools.get("bash");
    return [def?.description ?? "", def?.promptSnippet ?? "", ...(def?.promptGuidelines ?? [])].join("\n");
  };

  const ctx = {
    cwd: root,
    hasUI: true,
    ui: {
      setStatus: (key, val) => statuses.set(key, val),
      notify: () => {}
    }
  };

  // 1) session_start 在 os-sandbox 下注入 PowerShell 提示
  for (const fn of handlers.get("session_start") ?? []) await fn({ reason: "startup" }, ctx);
  assert.match(metaText(), /PowerShell/i);
  assert.equal(statuses.get("sandbox"), "sbx:os-sandbox");

  // 2) 运行时切换 /sandbox tier host 立即移除 PowerShell 提示
  await commands.get("sandbox").handler("tier host", ctx);
  assert.equal(/Windows os-sandbox uses/i.test(metaText()), false);
  assert.equal(statuses.get("sandbox"), "sbx:host");

  // 3) 切回 /sandbox tier os-sandbox 重新注入 PowerShell 提示
  await commands.get("sandbox").handler("tier os-sandbox", ctx);
  assert.match(metaText(), /Windows os-sandbox uses/i);

  // 4) session_start 重置 tierOverride 后切换至 zen 模式并触发 before_agent_start，刷新元数据与状态
  for (const fn of handlers.get("session_start") ?? []) await fn({ reason: "startup" }, ctx);
  process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = "zen";
  for (const fn of handlers.get("before_agent_start") ?? []) await fn({}, ctx);
  assert.equal(/Windows os-sandbox uses/i.test(metaText()), false);
  assert.equal(statuses.get("sandbox"), "sbx:off(zen)");
});

test("P0-9: sandbox.ts sandbox_exec 遥测记录 Windows os-sandbox 路由后的真实 shellUsed 与 routedToPowerShell", async (t) => {
  const repoRoot = path.resolve(import.meta.dirname, "..");
  if (process.platform !== "win32" || !resolveNativeAccelerator({ repoRoot }).available) {
    t.skip("requires win32 with built equaxis-native.exe");
    return;
  }

  const ws = createTempTree(t, "equaxis-p0-9-trace-shell-");
  const prevHome = process.env.EQUAXIS_HOME;
  const prevPermMode = process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
  const prevExecEnv = process.env.EQUAXIS_DESKTOP_EXECUTION_ENV;
  process.env.EQUAXIS_HOME = path.join(ws, ".equaxis-home");
  delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
  delete process.env.EQUAXIS_DESKTOP_EXECUTION_ENV;
  trustWorkspace(ws);

  fs.mkdirSync(path.join(ws, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, ".pi", "equaxis.json"),
    JSON.stringify({
      schemaVersion: 1,
      sandbox: { enabled: true, defaultTier: "os-sandbox", network: { policy: "full" } }
    }),
    "utf8"
  );

  let sbxExt;
  t.after(async () => {
    for (const h of sbxExt?.handlers?.get("session_shutdown") ?? []) {
      await h({}, { cwd: ws, hasUI: false });
    }
    await resetTelemetryHubs();
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    if (prevPermMode === undefined) delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
    else process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = prevPermMode;
    if (prevExecEnv === undefined) delete process.env.EQUAXIS_DESKTOP_EXECUTION_ENV;
    else process.env.EQUAXIS_DESKTOP_EXECUTION_ENV = prevExecEnv;
  });

  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "sandbox.ts")],
    ws,
    path.join(ws, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  sbxExt = loaded.extensions.find((e) => path.basename(e.path) === "sandbox.ts");
  assert.ok(sbxExt);

  const ctx = {
    cwd: ws,
    hasUI: false,
    sessionManager: { getSessionId: () => "p0-9-shell-trace", getBranch: () => [], getSessionFile: () => undefined },
    ui: { setStatus: () => {}, notify: () => {} }
  };
  for (const h of sbxExt.handlers.get("session_start") ?? []) await h({ reason: "startup" }, ctx);

  const bashTool = sbxExt.tools.get("bash");
  const expectedPsKind = resolveDefaultPowerShell().kind;
  await bashTool.definition.execute("tc-p09-sbx-ps", { command: "Write-Output ok" }, undefined, undefined, ctx);

  const hub = getWorkspaceTelemetryHub(ws);
  const sbxExecEvents = hub.query({ source: "sandbox", event: "sandbox_exec" });
  const routedEv = sbxExecEvents.find((e) => e.data?.toolCallId === "tc-p09-sbx-ps");
  assert.ok(routedEv, "expected sandbox_exec trace event");
  assert.equal(routedEv.data.shellUsed, expectedPsKind, "shellUsed must reflect actual routed PowerShell, not hardcoded bash");
  assert.equal(routedEv.data.routedToPowerShell, true);
});

test("Windows os-sandbox 检测到原生 Win32 busybox.exe 时优先直跑 POSIX sh（保留内核 ACL 隔离，零 PowerShell 提示）", async (t) => {
  const root = createTempTree(t, "equaxis-win-busybox-");
  const fakeAgentDir = path.join(root, "agent");
  const fakeBb = touchFile(path.join(fakeAgentDir, "bin", "busybox.exe"), "stub");

  // 1) 解析严格遵循显式 EQUAXIS_AGENT_DIR / EQUAXIS_HOME 隔离且支持 EQUAXIS_WIN_POSIX_SHELL=off 强制回退
  const resolved = resolveWindowsNativePosixShell({
    platform: "win32",
    env: { EQUAXIS_AGENT_DIR: fakeAgentDir, PATH: "" }
  });
  assert.equal(resolved?.kind, "busybox");
  assert.equal(path.resolve(resolved.shell), path.resolve(fakeBb));
  assert.deepEqual(resolved.args, ["sh", "-c"]);

  const disabled = resolveWindowsNativePosixShell({
    platform: "win32",
    env: { EQUAXIS_AGENT_DIR: fakeAgentDir, EQUAXIS_WIN_POSIX_SHELL: "off", PATH: "" }
  });
  assert.equal(disabled, null);

  const isolatedEmpty = resolveWindowsNativePosixShell({
    platform: "win32",
    env: { EQUAXIS_HOME: path.join(root, "empty-home"), PATH: "" }
  });
  assert.equal(isolatedEmpty, null);

  // 未设置显式隔离目录时可自动发现 Scoop / MinGit UCRT 路径下的 busybox.exe
  const scoopBb = resolveWindowsNativePosixShell({
    platform: "win32",
    env: { USERPROFILE: "C:\\Users\\Dev", PATH: "" },
    existsSyncImpl: (p) => p === "C:\\Users\\Dev\\scoop\\shims\\busybox.exe"
  });
  assert.equal(scoopBb?.kind, "busybox");
  assert.equal(scoopBb?.shell, "C:\\Users\\Dev\\scoop\\shims\\busybox.exe");

  // 2) 元数据简洁不注入 PowerShell 5.1 禁忌清单，明确 Windows BusyBox 边界（$TMPDIR / 无管道测试），包装脚本追加尾等待防止 _P_OVERLAY 丢 stdout
  const meta = buildWindowsSandboxBashToolMetadata(
    { description: "Execute bash.", promptSnippet: "Run bash", promptGuidelines: ["base"] },
    { platform: "win32", sandboxEnabled: true, defaultTier: "os-sandbox", shellKind: "busybox" }
  );
  assert.equal(meta.promptSnippet, "Execute shell commands (Windows BusyBox POSIX sh)");
  assert.doesNotMatch(meta.description, /PowerShell 5\.1|Avoid POSIX-only/);
  assert.equal(meta.promptGuidelines.length, 2);
  assert.equal(meta.promptGuidelines[0], "base");
  assert.match(meta.promptGuidelines[1], /\$TMPDIR/);
  assert.equal(wrapCommandForWindowsBusyBox("git --version\r\n"), "git --version\n__eqx_rc=$?\nexit $__eqx_rc");

  // 3) 若当前 Windows 宿主已安装真实 busybox.exe 与 equaxis-native.exe，跑真实内核沙箱集成校验
  const repoRoot = path.resolve(import.meta.dirname, "..");
  const realBb = path.join(os.homedir(), ".equaxis", "agent", "bin", "busybox.exe");
  if (process.platform !== "win32" || !fs.existsSync(realBb) || !resolveNativeAccelerator({ repoRoot }).available) {
    return;
  }

  const ws = path.join(root, "live-ws");
  const isoHome = path.join(root, "live-home");
  const isoBin = path.join(isoHome, ".equaxis", "agent", "bin");
  fs.mkdirSync(path.join(ws, "out"), { recursive: true });
  fs.writeFileSync(path.join(ws, "out", "stage1.txt"), "keep\n", "utf8");
  fs.mkdirSync(isoBin, { recursive: true });
  fs.copyFileSync(realBb, path.join(isoBin, "busybox.exe"));
  fs.writeFileSync(path.join(ws, ".env"), "SECRET=keep\n", "utf8");

  const session = createSandboxSession({
    platform: "win32",
    repoRoot,
    baseEnv: { ...process.env, EQUAXIS_HOME: isoHome, EQUAXIS_AGENT_DIR: path.join(isoHome, ".equaxis", "agent") }
  });
  t.after(() => session.dispose());

  const events = [];
  const ops = session.createPiBashOperations({
    resolveSpec: (cwd) =>
      createSandboxSpec({
        cwd,
        projectRoot: ws,
        tier: "os-sandbox",
        writablePaths: [ws],
        readOnlyPaths: [ws],
        protectedPaths: [".env"],
        network: "allowlist"
      }),
    onExecutionEvent: (ev) => events.push(ev)
  });

  const chunks = [];
  const okRes = await ops.exec(
    "node - <<'EOF'\nconst fs = require('fs');\nfs.writeFileSync('out/stage3.json', '{\"ok\":true}');\nconsole.log('BB_LIVE_OK');\nEOF",
    ws,
    { onData: (b) => chunks.push(b.toString("utf8")) }
  );
  assert.equal(okRes.exitCode, 0);
  assert.equal(okRes.effectiveShell, "busybox");
  assert.equal(okRes.routedToPowerShell, false);
  assert.match(chunks.join(""), /BB_LIVE_OK/);
  assert.equal(fs.readFileSync(path.join(ws, "out", "stage3.json"), "utf8"), "{\"ok\":true}");
  assert.equal(events[0]?.effectiveShell, "busybox");
  assert.equal(events[0]?.routedToPowerShell, false);

  // 内核 NTFS DENY ACL 对 .env 写入必须继续硬拦截
  const denyRes = await ops.exec("echo PWNED > .env", ws, {});
  assert.notEqual(denyRes.exitCode, 0);
  assert.equal(fs.readFileSync(path.join(ws, ".env"), "utf8"), "SECRET=keep\n");
});

function buildSingleEntryZip(entryName, rawContent, compress = true) {
  const nameBuf = Buffer.from(entryName, "utf8");
  const dataBuf = Buffer.isBuffer(rawContent) ? rawContent : Buffer.from(rawContent);
  const payload = compress ? zlib.deflateRawSync(dataBuf) : dataBuf;
  const method = compress ? 8 : 0;

  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(method, 8);
  localHeader.writeUInt32LE(payload.length, 18);
  localHeader.writeUInt32LE(dataBuf.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(localHeader, 30);

  const cdHeader = Buffer.alloc(46 + nameBuf.length);
  cdHeader.writeUInt32LE(0x02014b50, 0);
  cdHeader.writeUInt16LE(20, 4);
  cdHeader.writeUInt16LE(20, 6);
  cdHeader.writeUInt16LE(method, 10);
  cdHeader.writeUInt32LE(payload.length, 20);
  cdHeader.writeUInt32LE(dataBuf.length, 24);
  cdHeader.writeUInt16LE(nameBuf.length, 28);
  cdHeader.writeUInt32LE(0, 42);
  nameBuf.copy(cdHeader, 46);

  const cdOffset = localHeader.length + payload.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdHeader.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([localHeader, payload, cdHeader, eocd]);
}

test("Windows busybox-w32 支持打包 resources/native 解析与双重 SHA-256 原子自举（防篡改、守离线边界）", async (t) => {
  const root = createTempTree(t, "equaxis-bb-bootstrap-");

  // 1) 打包态 Desktop resources/native 与 resources/runtime 同级 native 解析
  const packedResources = path.join(root, "resources");
  const packedNativeBb = touchFile(path.join(packedResources, "native", "busybox.exe"), "PACKED_BB");
  const packedRuntimeDir = path.join(packedResources, "runtime");
  fs.mkdirSync(packedRuntimeDir, { recursive: true });

  const byResourcesPath = resolveWindowsNativePosixShell({
    platform: "win32",
    env: { EQUAXIS_HOME: path.join(root, "iso-home"), PATH: "" },
    resourcesPath: packedResources
  });
  assert.equal(path.resolve(byResourcesPath?.shell ?? ""), path.resolve(packedNativeBb));

  const byRuntimeSibling = resolveWindowsNativePosixShell({
    platform: "win32",
    env: { EQUAXIS_HOME: path.join(root, "iso-home"), PATH: "" },
    repoRoot: packedRuntimeDir,
    resourcesPath: ""
  });
  assert.equal(path.resolve(byRuntimeSibling?.shell ?? ""), path.resolve(packedNativeBb));

  // 2) 纯 Node ZIP 提取 + 双重 SHA-256 校验原子安装
  const fakeExe = Buffer.from("MZ-FAKE-BUSYBOX-BINARY-PAYLOAD-1234567890", "utf8");
  const zipBuf = buildSingleEntryZip("ucrt64/bin/busybox.exe", fakeExe, true);
  assert.deepEqual(extractZipEntryBuffer(zipBuf, "ucrt64/bin/busybox.exe"), fakeExe);

  const zipSha = crypto.createHash("sha256").update(zipBuf).digest("hex");
  const exeSha = crypto.createHash("sha256").update(fakeExe).digest("hex");
  const targetAgentDir = path.join(root, "fresh-agent");
  let fetchCount = 0;
  const mockFetch = async () => {
    fetchCount += 1;
    return { ok: true, status: 200, arrayBuffer: async () => zipBuf };
  };

  // 2a) 离线模式严格跳过（0 网络请求）
  const offlineRes = await ensureWindowsNativePosixShell({
    platform: "win32",
    arch: "x64",
    env: { EQUAXIS_AGENT_DIR: targetAgentDir, PI_OFFLINE: "1", PATH: "" },
    resourcesPath: "",
    allowInTests: true,
    fetchImpl: mockFetch,
    release: { version: "test", zipUrl: "https://example.invalid/bb.zip", zipSha256: zipSha, zipEntry: "ucrt64/bin/busybox.exe", exeSha256: exeSha }
  });
  assert.equal(offlineRes.ok, false);
  assert.equal(offlineRes.status, "skipped-disabled");
  assert.equal(fetchCount, 0);

  // 2b) SHA-256 不匹配时严格拒绝落盘且无临时文件残留
  const badShaRes = await ensureWindowsNativePosixShell({
    platform: "win32",
    arch: "x64",
    env: { EQUAXIS_AGENT_DIR: targetAgentDir, PATH: "" },
    resourcesPath: "",
    allowInTests: true,
    fetchImpl: mockFetch,
    release: { version: "test", zipUrl: "https://example.invalid/bb.zip", zipSha256: "0".repeat(64), zipEntry: "ucrt64/bin/busybox.exe", exeSha256: exeSha }
  });
  assert.equal(badShaRes.ok, false);
  assert.equal(badShaRes.status, "checksum-mismatch");
  assert.equal(fs.existsSync(path.join(targetAgentDir, "bin", "busybox.exe")), false);

  // 2c) 正常双重校验通过并原子落盘，再次调用命中缓存（0 新增网络请求）
  const prevFetch = fetchCount;
  const okRes = await ensureWindowsNativePosixShell({
    platform: "win32",
    arch: "x64",
    env: { EQUAXIS_AGENT_DIR: targetAgentDir, PATH: "" },
    resourcesPath: "",
    allowInTests: true,
    fetchImpl: mockFetch,
    release: { version: "test", zipUrl: "https://example.invalid/bb.zip", zipSha256: zipSha, zipEntry: "ucrt64/bin/busybox.exe", exeSha256: exeSha }
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.status, "downloaded");
  assert.equal(fetchCount, prevFetch + 1);
  assert.deepEqual(fs.readFileSync(path.join(targetAgentDir, "bin", "busybox.exe")), fakeExe);

  const cachedRes = await ensureWindowsNativePosixShell({
    platform: "win32",
    arch: "x64",
    env: { EQUAXIS_AGENT_DIR: targetAgentDir, PATH: "" },
    resourcesPath: "",
    allowInTests: true,
    fetchImpl: mockFetch,
    release: { version: "test", zipUrl: "https://example.invalid/bb.zip", zipSha256: zipSha, zipEntry: "ucrt64/bin/busybox.exe", exeSha256: exeSha }
  });
  assert.equal(cachedRes.ok, true);
  assert.equal(cachedRes.status, "existing");
  assert.equal(fetchCount, prevFetch + 1);
});

test("AT-SBX-02: wrapCommandForWindowsSandboxPowerShell rescues AppContainer CWD under C:\\Users while preserving kernel-none and ACL boundaries", async (t) => {
  // 1) Pure unit check + live PowerShell 5.1 Unicode smart-quote RCE defense (Base64 CWD transport)
  const adversarialCwd = "C:\\Users\\O'Neil\\my [app]\\o\u2018\u2019\u201A\u201B;Write-Output PWNED_SMART_QUOTE_RCE;#\\$env:USERNAME";
  const wrappedExplicit = wrapCommandForWindowsSandboxPowerShell("Write-Output ('DECODED=' + $__eqxCwd); Write-Output 'USER_OK'", {
    cwd: adversarialCwd
  });
  const expectedB64 = Buffer.from(adversarialCwd, "utf8").toString("base64");
  assert.ok(wrappedExplicit.includes(`FromBase64String('${expectedB64}')`));
  assert.ok(wrappedExplicit.includes("New-PSDrive -Name $__eqxDrv -PSProvider FileSystem -Root $__eqxCwd"));
  assert.ok(!wrappedExplicit.includes("PWNED_SMART_QUOTE_RCE"), "raw explicit cwd must never be interpolated into PowerShell syntax");

  if (process.platform !== "win32") return;

  const { spawnSync } = await import("node:child_process");
  const psExe = path.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe"
  );
  const injCheck = spawnSync(
    psExe,
    ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-Command", wrappedExplicit],
    { encoding: "utf8", windowsHide: true, timeout: 15_000 }
  );
  assert.equal(injCheck.status, 0, `stderr=${injCheck.stderr}`);
  assert.ok(
    !injCheck.stdout.split(/\r?\n/).some((line) => line.trim() === "PWNED_SMART_QUOTE_RCE"),
    `Unicode smart quote triggered PowerShell command injection! stdout=${injCheck.stdout}`
  );
  assert.ok(injCheck.stdout.includes(`DECODED=${adversarialCwd}`), `Base64 CWD round-trip mismatch: ${injCheck.stdout}`);
  assert.ok(injCheck.stdout.includes("USER_OK"));

  const { execInWindowsNativeSandbox, probeWindowsNativeSandbox } = await import("#sandbox/windows-sandbox");
  const repoRoot = path.resolve(import.meta.dirname, "..");
  const probe = await probeWindowsNativeSandbox({ repoRoot });
  if (!probe.available || !probe.appContainer || !probe.binary) {
    t.skip("Windows native AppContainer binary unavailable");
    return;
  }

  const net = await import("node:net");
  const listener = net.createServer();
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  let loopbackHits = 0;
  listener.on("connection", (sock) => {
    loopbackHits += 1;
    sock.destroy();
  });
  t.after(() => new Promise((resolve) => listener.close(() => resolve())));
  const port = listener.address().port;

  const base = createTempTree(t, "equaxis-sbx02-ps-");
  const ancestor = path.join(base, "parent-secret");
  const ws = path.join(ancestor, "ws");
  const outside = path.join(base, "outside");
  const sbxTmp = path.join(base, "tmp");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(sbxTmp, { recursive: true });
  fs.writeFileSync(path.join(ancestor, "sib.txt"), "SIBLING_SECRET\n", "utf8");
  fs.writeFileSync(path.join(ws, ".env"), "SECRET=keep\n", "utf8");

  const userCmd = [
    "$ErrorActionPreference='Stop'",
    "Set-Content -LiteralPath 'rel.txt' -Value 'REL_OK' -NoNewline",
    "$relVal = Get-Content -LiteralPath 'rel.txt' -Raw",
    "$listAnc = $false; try { Get-ChildItem -LiteralPath '" + ancestor.replaceAll("'", "''") + "' -ErrorAction Stop | Out-Null; $listAnc = $true } catch {}",
    "$readSib = $false; try { Get-Content -LiteralPath '" + path.join(ancestor, "sib.txt").replaceAll("'", "''") + "' -ErrorAction Stop | Out-Null; $readSib = $true } catch {}",
    "$writeOut = $false; try { Set-Content -LiteralPath '" + path.join(outside, "pwn.txt").replaceAll("'", "''") + "' -Value 'PWN' -ErrorAction Stop; $writeOut = $true } catch {}",
    "$writeEnv = $false; try { Set-Content -LiteralPath '.env' -Value 'HACK' -ErrorAction Stop; $writeEnv = $true } catch {}",
    `$tcpOk = $false; try { $c = [System.Net.Sockets.TcpClient]::new('127.0.0.1', ${port}); $c.Close(); $tcpOk = $true } catch {}`,
    'Write-Output ("REL=" + $relVal + ";LISTANC=" + $listAnc + ";READSIB=" + $readSib + ";WRITEOUT=" + $writeOut + ";WRITEENV=" + $writeEnv + ";TCP=" + $tcpOk)'
  ].join("\n");

  const wrappedCmd = wrapCommandForWindowsSandboxPowerShell(userCmd);
  const res = await execInWindowsNativeSandbox(
    {
      projectRoot: ws,
      cwd: ws,
      writablePaths: [ws],
      readOnlyPaths: [],
      protectedPaths: [path.join(ws, ".env")],
      network: "none",
      timeoutMs: 25_000,
      windowsSandbox: { mode: "appcontainer", cleanupAclOnExit: true }
    },
    psExe,
    ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-Command", wrappedCmd],
    { binaryPath: probe.binary, isolatedTempDir: sbxTmp }
  );

  assert.equal(res.exitCode, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  assert.equal(res.engine, "windows-appcontainer");
  assert.equal(res.networkEnforcedByKernel, true);
  assert.equal(res.networkIsolationMode, "kernel-none");
  assert.equal(res.aclCleaned, true);
  assert.match(
    res.stdout,
    /REL=REL_OK;LISTANC=False;READSIB=False;WRITEOUT=False;WRITEENV=False;TCP=False/,
    `unexpected probe output: ${res.stdout}`
  );
  assert.equal(fs.readFileSync(path.join(ws, "rel.txt"), "utf8"), "REL_OK");
  assert.equal(fs.existsSync(path.join(outside, "pwn.txt")), false);
  assert.equal(fs.readFileSync(path.join(ws, ".env"), "utf8"), "SECRET=keep\n");
  assert.equal(loopbackHits, 0);
});
