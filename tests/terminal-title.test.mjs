import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  applyInitialEquaxisTitle,
  formatEquaxisTerminalTitle,
  installEquaxisTerminalTitleGuard,
  installProcessTitleGuard,
  readSessionNameFromContext,
  rewriteTerminalTitleForEquaxis,
  sanitizeTerminalTitle
} from "../src/tui/equaxis-terminal-title.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("formatEquaxisTerminalTitle 与 rewriteTerminalTitleForEquaxis 完整规范化 Pi 标题并防控制字符注入", () => {
  const sampleCwd = path.join(repoRoot, "workspace-demo");

  assert.equal(sanitizeTerminalTitle("  hello\x1b]0;evil\x07\nworld "), "hello ]0;evil world");
  assert.equal(formatEquaxisTerminalTitle({ cwd: sampleCwd }), "Equaxis · workspace-demo");
  assert.equal(formatEquaxisTerminalTitle({ cwd: sampleCwd, sessionName: "重构设计" }), "Equaxis · 重构设计 · workspace-demo");
  assert.equal(formatEquaxisTerminalTitle({ cwd: "D:\\" }), "Equaxis · D:");
  assert.equal(formatEquaxisTerminalTitle({ cwd: "/" }), "Equaxis · /");
  assert.equal(formatEquaxisTerminalTitle({ cwd: "/home/runner/work/equaxis-agent" }), "Equaxis · equaxis-agent");

  // Pi 上游各类格式重写
  assert.equal(rewriteTerminalTitleForEquaxis("π - equaxis-agent", { cwd: repoRoot }), "Equaxis · equaxis-agent");
  assert.equal(rewriteTerminalTitleForEquaxis("π - 修复任务 - equaxis-agent", { cwd: repoRoot }), "Equaxis · 修复任务 · equaxis-agent");
  assert.equal(rewriteTerminalTitleForEquaxis("pi - demo", { cwd: repoRoot }), "Equaxis · demo");
  assert.equal(rewriteTerminalTitleForEquaxis("pi", { cwd: sampleCwd }), "Equaxis · workspace-demo");
  assert.equal(rewriteTerminalTitleForEquaxis("π", { cwd: sampleCwd, sessionName: "主会话" }), "Equaxis · 主会话 · workspace-demo");
  assert.equal(rewriteTerminalTitleForEquaxis("", { cwd: sampleCwd }), "Equaxis · workspace-demo");

  // Equaxis 大小写与分隔符规范化
  assert.equal(rewriteTerminalTitleForEquaxis("equaxis · demo", { cwd: sampleCwd }), "Equaxis · demo");
  assert.equal(rewriteTerminalTitleForEquaxis("equaxis - 子任务 - demo", { cwd: sampleCwd }), "Equaxis · 子任务 · demo");
  assert.equal(rewriteTerminalTitleForEquaxis("equaxis", { cwd: sampleCwd }), "Equaxis · workspace-demo");

  // 控制字符清洗与非 Pi 自定义标题保留
  assert.equal(rewriteTerminalTitleForEquaxis("\x1b]0;evil\x07\n", { cwd: sampleCwd }), "]0;evil");
  assert.equal(rewriteTerminalTitleForEquaxis("Build Running", { cwd: sampleCwd }), "Build Running");

  // readSessionNameFromContext 安全容错
  assert.equal(readSessionNameFromContext({ sessionManager: { getSessionName: () => "架构对齐\n" } }), "架构对齐");
  assert.equal(readSessionNameFromContext({ sessionManager: { getSessionName() { throw new Error("boom"); } } }), "");
});

test("installEquaxisTerminalTitleGuard 幂等拦截多次 Pi updateTerminalTitle 并同步 process.title 且可完全还原", () => {
  const receivedTitles = [];
  const origSetTitle = function (title) {
    receivedTitles.push(title);
  };
  const fakeTerminal = { setTitle: origSetTitle };
  const fakeTui = { terminal: fakeTerminal };
  const mockProcess = { title: "node" };
  let activeSessionName = "";

  const restore = installEquaxisTerminalTitleGuard({
    tui: fakeTui,
    cwd: "D:\\work\\equaxis-agent",
    getSessionName: () => activeSessionName,
    targetProcess: mockProcess
  });

  // 安装瞬间先设定一次 Equaxis 标题
  assert.equal(receivedTitles.at(-1), "Equaxis · equaxis-agent");
  assert.equal(mockProcess.title, "Equaxis · equaxis-agent");

  // 模拟 Pi rebindCurrentSession(L1783) / Windows 异步检查(L970) / 扩展重载(L2104) / 会话变更(L3003)
  fakeTerminal.setTitle("π - equaxis-agent");
  assert.equal(receivedTitles.at(-1), "Equaxis · equaxis-agent");
  assert.equal(mockProcess.title, "Equaxis · equaxis-agent");

  activeSessionName = "Swarm联调";
  fakeTerminal.setTitle("π - Swarm联调 - equaxis-agent");
  assert.equal(receivedTitles.at(-1), "Equaxis · Swarm联调 · equaxis-agent");
  assert.equal(mockProcess.title, "Equaxis · Swarm联调 · equaxis-agent");

  fakeTerminal.setTitle("pi");
  assert.equal(receivedTitles.at(-1), "Equaxis · Swarm联调 · equaxis-agent");

  // 重复安装应幂等复用同一层包装，而非套娃
  const wrappedRef = fakeTerminal.setTitle;
  const restore2 = installEquaxisTerminalTitleGuard({
    tui: fakeTui,
    cwd: "D:\\work\\next-proj",
    getSessionName: () => "次会话",
    targetProcess: mockProcess
  });
  assert.equal(fakeTerminal.setTitle, wrappedRef);
  assert.equal(receivedTitles.at(-1), "Equaxis · 次会话 · next-proj");

  // 关闭时完全恢复原方法
  restore2();
  assert.equal(fakeTerminal.setTitle, origSetTitle);
  fakeTerminal.setTitle("π - raw");
  assert.equal(receivedTitles.at(-1), "π - raw");
  // 调用旧 restore 不应异常
  restore();
});

test("applyInitialEquaxisTitle 与 installProcessTitleGuard 保护结构化模式并阻止子进程被改写为 pi", () => {
  const stdoutChunks = [];
  const mockStdout = { write: (chunk) => stdoutChunks.push(chunk) };
  const mockProcStructured = { title: "unchanged" };

  // 1) 结构化模式绝不写 stdout 也不改 process.title
  const structuredTitle = applyInitialEquaxisTitle({
    cwd: repoRoot,
    isTTY: true,
    isStructuredLaunch: true,
    stdout: mockStdout,
    targetProcess: mockProcStructured
  });
  assert.equal(structuredTitle, "");
  assert.equal(stdoutChunks.length, 0);
  assert.equal(mockProcStructured.title, "unchanged");

  // 2) 非 TTY 交互（管道）仅写 process.title 不写 OSC 到 stdout
  const mockProcPipe = { title: "initial" };
  applyInitialEquaxisTitle({
    cwd: repoRoot,
    isTTY: false,
    isStructuredLaunch: false,
    stdout: mockStdout,
    targetProcess: mockProcPipe
  });
  assert.equal(stdoutChunks.length, 0);
  assert.equal(mockProcPipe.title, `Equaxis · ${path.basename(repoRoot)}`);

  // 3) TTY 模式精准输出 OSC 0 控制序列
  applyInitialEquaxisTitle({
    cwd: repoRoot,
    isTTY: true,
    isStructuredLaunch: false,
    stdout: mockStdout,
    targetProcess: mockProcPipe
  });
  assert.equal(stdoutChunks.length, 1);
  assert.equal(stdoutChunks[0], `\x1b]0;Equaxis · ${path.basename(repoRoot)}\x07`);

  // 4) installProcessTitleGuard 拦截模拟进程赋值 "pi"，且不重复污染 stdout
  const fakeProcess = { title: "node" };
  const guardWrites = [];
  installProcessTitleGuard({
    cwd: "D:\\demo\\my-app",
    isTTY: false,
    stdout: { write: (s) => guardWrites.push(s) },
    targetProcess: fakeProcess
  });
  assert.equal(fakeProcess.title, "Equaxis · my-app");
  fakeProcess.title = "pi";
  assert.equal(fakeProcess.title, "Equaxis · my-app");
  fakeProcess.title = "π - 任务A - my-app";
  assert.equal(fakeProcess.title, "Equaxis · 任务A · my-app");
  assert.equal(guardWrites.length, 0);

  // 5) 真实子进程 --import preload 端到端验证：即使下游 setupCli() 赋值 process.title = "pi" 也保持 Equaxis
  const preloadUrl = pathToFileURL(path.join(repoRoot, "src", "tui", "equaxis-title-preload.mjs")).href;
  const subStdout = execFileSync(
    process.execPath,
    ["--import", preloadUrl, "-e", 'process.title = "pi"; process.stdout.write(process.title);'],
    { cwd: repoRoot, encoding: "utf8", windowsHide: true }
  );
  assert.equal(subStdout, `Equaxis · ${path.basename(repoRoot)}`);

  // 6) 通过 scripts/equaxis.mjs 完整串联非结构化 vs 结构化启动（mock EQUAXIS_PI_ENTRY 模拟 setupCli）
  const cliSandbox = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-cli-title-e2e-"));
  try {
    const mockPi = path.join(cliSandbox, "mock-pi-title.mjs");
    const outJson = path.join(cliSandbox, "title-result.json");
    fs.writeFileSync(
      mockPi,
      `import fs from "node:fs";\nprocess.title = "pi";\nfs.writeFileSync(${JSON.stringify(outJson)}, JSON.stringify({ title: process.title, execArgv: process.execArgv }), "utf8");\n`,
      "utf8"
    );
    const baseEnv = {
      ...process.env,
      HOME: cliSandbox,
      USERPROFILE: cliSandbox,
      EQUAXIS_HOME: path.join(cliSandbox, ".equaxis"),
      PI_CODING_AGENT_DIR: path.join(cliSandbox, "agent"),
      EQUAXIS_PI_ENTRY: mockPi,
      ELECTRON_RUN_AS_NODE: "1"
    };

    // 非结构化启动：挂载 preload，即使 mockPi 赋值 process.title = "pi" 仍保持 Equaxis · <dir>
    execFileSync(process.execPath, [path.join(repoRoot, "scripts", "equaxis.mjs"), "--continue"], {
      cwd: repoRoot,
      env: baseEnv,
      encoding: "utf8",
      windowsHide: true
    });
    const interactiveRes = JSON.parse(fs.readFileSync(outJson, "utf8"));
    assert.equal(interactiveRes.title, `Equaxis · ${path.basename(repoRoot)}`);
    assert.equal(interactiveRes.execArgv.some((arg) => arg.includes("equaxis-title-preload.mjs")), true);

    // 结构化启动 (--mode json)：零 preload 注入、零 stdout 污染、不覆写 process.title
    const jsonStdout = execFileSync(process.execPath, [path.join(repoRoot, "scripts", "equaxis.mjs"), "--mode", "json"], {
      cwd: repoRoot,
      env: baseEnv,
      encoding: "utf8",
      windowsHide: true
    });
    const structuredRes = JSON.parse(fs.readFileSync(outJson, "utf8"));
    assert.equal(jsonStdout, "");
    assert.equal(structuredRes.title, "pi");
    assert.equal(structuredRes.execArgv.some((arg) => arg.includes("equaxis-title-preload.mjs")), false);
  } finally {
    fs.rmSync(cliSandbox, { recursive: true, force: true });
  }
});

test("真实 Pi InteractiveMode + equaxis-tui.ts 全流程与 mode.updateTerminalTitle() 均保持 Equaxis 标题", async (t) => {
  const {
    InteractiveMode,
    SettingsManager,
    SessionManager,
    createAgentSessionFromServices,
    createAgentSessionRuntime,
    createAgentSessionServices
  } = await import("@earendil-works/pi-coding-agent");
  const { listThemeJsonFiles } = await import("../src/tui/equaxis-tui-view.mjs");
  const { checkExtensionContracts, extensionPaths } = await import("../src/extension-compat.mjs");
  const { loadEquaxisConfig } = await import("../src/equaxis-config.mjs");
  const { profileExtensionSelection } = await import("../src/runtime-profiles.mjs");

  const agentSandbox = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-title-tui-"));
  const prevPiAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevPiOffline = process.env.PI_OFFLINE;
  const prevEquaxisHome = process.env.EQUAXIS_HOME;
  process.env.PI_CODING_AGENT_DIR = agentSandbox;
  process.env.PI_OFFLINE = "1";
  process.env.EQUAXIS_HOME = path.join(agentSandbox, ".equaxis-home");
  t.after(() => {
    if (prevPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiAgentDir;
    if (prevPiOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = prevPiOffline;
    if (prevEquaxisHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevEquaxisHome;
    fs.rmSync(agentSandbox, { recursive: true, force: true });
  });

  const cfg = loadEquaxisConfig(repoRoot, {
    globalConfigPath: path.join(agentSandbox, "global-config.json")
  });
  const contracts = checkExtensionContracts({
    projectRoot: repoRoot,
    manifestPath: path.resolve(repoRoot, cfg.extensions.manifest)
  });
  const sel = profileExtensionSelection(cfg.runtime.profile, cfg.extensions);
  const extPaths = extensionPaths(repoRoot, contracts.manifest, sel);
  const themeFiles = listThemeJsonFiles(path.join(repoRoot, ".pi", "themes"));

  class TitleSpyTerminal {
    constructor() {
      this.columns = 96;
      this.rows = 30;
      this.titles = [];
      this.writes = [];
      this.kittyProtocolActive = false;
    }
    start(onInput, onResize) {
      this.onInput = onInput;
      this.onResize = onResize;
    }
    stop() {}
    async drainInput() {}
    write(data) {
      this.writes.push(String(data));
    }
    moveBy() {}
    hideCursor() {}
    showCursor() {}
    clearLine() {}
    clearFromCursor() {}
    clearScreen() {}
    setTitle(title) {
      this.titles.push(String(title));
    }
    setProgramStatus() {}
    setProgress() {}
    restoreOnExit() {}
  }

  const term = new TitleSpyTerminal();
  const runtime = await createAgentSessionRuntime(
    async ({ cwd, agentDir, sessionManager }) => {
      const settingsManager = SettingsManager.inMemory(
        { tuiMode: "fullscreen", quietStartup: false, theme: "equaxis-twilight" },
        { projectTrusted: true }
      );
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        settingsManager,
        modelRuntimeSignal: AbortSignal.timeout(5000),
        resourceLoaderOptions: {
          noExtensions: true,
          additionalExtensionPaths: extPaths,
          additionalThemePaths: themeFiles
        }
      });
      const created = await createAgentSessionFromServices({ services, sessionManager });
      return { ...created, services, diagnostics: [] };
    },
    { cwd: repoRoot, agentDir: agentSandbox, sessionManager: SessionManager.inMemory(repoRoot) }
  );

  const prevTitle = process.title;
  const mode = new InteractiveMode(runtime, { terminal: term, tuiMode: "fullscreen" });
  try {
    await mode.init();
    await new Promise((resolve) => setTimeout(resolve, 120));

    // 显式触发一次 Pi 内部的 updateTerminalTitle()，模拟 rebindCurrentSession / Windows 更新检查 / session_info_changed
    mode.updateTerminalTitle();

    assert.ok(term.titles.length >= 1, "InteractiveMode 初始化后应至少设置 1 次终端标题");
    const lastTitle = term.titles.at(-1);
    assert.ok(lastTitle?.startsWith("Equaxis · "), `最终标题应以 Equaxis · 开头，实际为: ${lastTitle}`);
    assert.equal(term.titles.some((t) => /^(?:π|pi)\b/i.test(t)), false, `不应泄露 Pi 标题，实际记录: ${JSON.stringify(term.titles)}`);
  } finally {
    mode.stop();
    try {
      process.title = prevTitle;
    } catch {
      // catch-ok: 测试结束还原宿主进程标题失败时安全忽略。
    }
    await runtime.dispose?.();
  }
});
