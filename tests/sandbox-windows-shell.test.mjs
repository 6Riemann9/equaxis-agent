import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createSandboxSpec } from "#protocol/sandbox-spec";
import { describeWindowsSandboxShell } from "#sandbox/windows-shell-hints";
import {
  adaptCommandForWindowsPowerShell,
  analyzeEscalationFromResult,
  classifySandboxDenial,
  createSandboxSession,
  resolveDefaultBashShell,
  resolveDefaultPowerShell,
  wrapCommandForWindowsSandboxPowerShell
} from "#sandbox";

test("UTF-8 file guidance only applies to commands routed to Windows PowerShell 5.1", () => {
  const legacy = describeWindowsSandboxShell({ platform: "win32" });
  assert.match(legacy, /-Encoding UTF8/);
  assert.match(legacy, /read\/edit\/write/);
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
