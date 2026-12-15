import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CURSOR_MARKER } from "@earendil-works/pi-tui";
import { DEFAULT_EQUAXIS_CONFIG, mergeConfig, validateEquaxisConfig } from "../src/equaxis-config.mjs";
import { stripAnsi, visibleLength } from "../src/cli-terminal.mjs";
import {
  EQUAXIS_EDITOR_BOT_SENTINEL,
  EQUAXIS_EDITOR_TOP_SENTINEL,
  renderRoundedEditorFrame
} from "../src/tui/equaxis-editor-frame.mjs";
import {
  EQUAXIS_STYLED_TOOLS,
  createEquaxisToolRendererResolver,
  renderToolCallLines,
  renderToolResultLines
} from "../src/tui/equaxis-tool-cards.mjs";
import {
  parseEnvExtensionList,
  resolveExternalUiExtensions,
  shouldYieldBuiltinTui
} from "../src/tui/equaxis-tui-plugins.mjs";
import {
  EQUAXIS_BUILTIN_THEMES,
  buildThemePickerItems,
  persistPiThemeSetting,
  readSavedPiThemeSetting,
  renderThemePickerOverlayLines
} from "../src/tui/equaxis-tui-themes.mjs";
import {
  isExitTranscriptRender,
  listThemeJsonFiles,
  parseWorkspaceStatusBadges,
  pruneStartupListingNodes,
  renderContextProgressBar,
  renderEquaxisExitDivider,
  renderEquaxisFooterLines,
  visibleTuiWidth,
  wrapAnsiWidth
} from "../src/tui/equaxis-tui-view.mjs";
import {
  openCommandPaletteOverlay,
  openTuiQuickOverlay,
  persistEquaxisUiPatch,
  renderTuiQuickOverlayLines
} from "../src/tui/command-palette.mjs";
import {
  rankAndAnnotateSlashItems,
  wrapEquaxisSlashAutocomplete
} from "../src/tui/footer-hygiene.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("ui configuration section validates and merges defaults safely", () => {
  const merged = mergeConfig(DEFAULT_EQUAXIS_CONFIG, {
    ui: {
      style: "minimal",
      toolCards: false,
      theme: "obsidian",
      externalExtensions: ["pi-md-render"]
    }
  });
  validateEquaxisConfig(merged);
  assert.equal(merged.ui.builtinTui, true);
  assert.equal(merged.ui.style, "minimal");
  assert.equal(merged.ui.toolCards, false);
  assert.equal(merged.ui.theme, "obsidian");
  assert.deepEqual(merged.ui.externalExtensions, ["pi-md-render"]);

  assert.throws(
    () => validateEquaxisConfig(mergeConfig(DEFAULT_EQUAXIS_CONFIG, { ui: { style: "neon" } })),
    /ui\.style/
  );
  assert.throws(
    () => validateEquaxisConfig(mergeConfig(DEFAULT_EQUAXIS_CONFIG, { ui: { externalExtensions: [""] } })),
    /ui\.externalExtensions/
  );
});

test("parseWorkspaceStatusBadges, renderContextProgressBar, and wrapAnsiWidth work across boundary cases", () => {
  const badges = parseWorkspaceStatusBadges(
    new Map([
      [
        "equaxis.event",
        'equaxis.event:v1:{"kind":"todo.snapshot","graph":{"items":[{"status":"completed"},{"status":"in_progress","title":"打磨圆角输入框"}]}}'
      ],
      ["sandbox", "sbx:container"]
    ])
  );
  assert.equal(badges.sandbox, "sbx:container");
  assert.deepEqual(badges.todos, { total: 2, completed: 1, activeTitle: "打磨圆角输入框" });

  // 运行时上报的 sandbox 状态应优先覆盖初始配置静态 sandboxTier
  const liveFooter = renderEquaxisFooterLines({
    width: 90,
    statuses: new Map([["sandbox", "sbx:container"]]),
    sandboxTier: "os-sandbox"
  });
  assert.match(liveFooter[1], /sbx:container/);
  assert.doesNotMatch(liveFooter[1], /sbx:os-sandbox/);

  const swarmBadges = parseWorkspaceStatusBadges({
    "equaxis.event": 'equaxis.event:v1:{"kind":"swarm.update","workers":[{"state":"working"},{"state":"waiting"}]}'
  });
  assert.deepEqual(swarmBadges.swarm, { working: 1, total: 2 });

  const capturedColors = [];
  const spyTheme = {
    fg: (token, text) => {
      capturedColors.push(token);
      return String(text);
    },
    bold: (text) => String(text)
  };
  assert.match(renderContextProgressBar({ percent: 25, width: 6, theme: spyTheme }), /25%/);
  assert.ok(capturedColors.includes("accent"));
  capturedColors.length = 0;
  assert.match(renderContextProgressBar({ percent: 72, width: 6, theme: spyTheme }), /72%/);
  assert.ok(capturedColors.includes("warning"));
  capturedColors.length = 0;
  assert.match(renderContextProgressBar({ percent: 91, width: 6, theme: spyTheme }), /91%/);
  assert.ok(capturedColors.includes("error"));

  const wrapped = wrapAnsiWidth("\x1b[32m这是很长的带颜色中英文混合输出 Line1234567890\x1b[0m", 16);
  assert.ok(wrapped.length >= 2);
  for (const line of wrapped) {
    assert.ok(visibleLength(line) <= 16);
  }
});

test("renderRoundedEditorFrame preserves CURSOR_MARKER, injects placeholder, and wraps autocomplete menu", () => {
  const blankContent = `${CURSOR_MARKER}\x1b[7m \x1b[27m                                                   `;
  const rawLines = [
    EQUAXIS_EDITOR_TOP_SENTINEL,
    blankContent,
    EQUAXIS_EDITOR_BOT_SENTINEL,
    "  /equaxis-theme    Switch Equaxis TUI theme",
    "  /equaxis-tui      Toggle rounded/minimal style"
  ];

  const framed = renderRoundedEditorFrame({
    width: 72,
    rawLines,
    topIndex: 0,
    bottomIndex: 2,
    hiddenUp: 1,
    hiddenDown: 2,
    topLeft: "思考中",
    bottomLeft: "◈ openai/gpt-5 · high",
    bottomRight: "↵ 发送",
    placeholder: "输入问题或任务…",
    isFocused: true
  });

  assert.match(framed[0], /^╭─.*思考中.*↑ 1.*─╮$/);
  assert.ok(framed[1].includes(CURSOR_MARKER), "CURSOR_MARKER 必须原样保留用于 IME 定位");
  assert.ok(framed[1].includes("\x1b[7m \x1b[27m"), "假光标反白序列必须完整保留");
  assert.match(stripAnsi(framed[1]), /输入问题或任务/);
  assert.match(framed[2], /^╰─.*openai\/gpt-5.*↓ 2.*─╯$/);
  assert.match(framed[3], /^  │ .*\/equaxis-theme.* │$/);
  assert.match(framed[5], /^  ╰─+╯$/);
  for (const line of framed) {
    assert.equal(visibleTuiWidth(line), line.startsWith("  ") ? 72 : 72, `宽度应严格对齐 72: ${line}`);
  }

  // 窄宽边界与未聚焦态测试
  const narrow = renderRoundedEditorFrame({
    width: 20,
    rawLines: [EQUAXIS_EDITOR_TOP_SENTINEL, "hello world", EQUAXIS_EDITOR_BOT_SENTINEL],
    topIndex: 0,
    bottomIndex: 2,
    bottomLeft: "very-long-model-name/with-provider",
    bottomRight: "very-long-right-hint",
    isFocused: false
  });
  for (const line of narrow) {
    assert.ok(visibleTuiWidth(line) <= 20);
  }
});

test("equaxis-tool-cards renders clean background-free cards for bash/read/edit/write/todo/swarm", () => {
  const callLines = renderToolCallLines({
    toolName: "bash",
    args: { command: "npm test -- --grep tui" },
    cwd: repoRoot,
    width: 70,
    isPartial: false,
    isError: false,
    executionStarted: true,
    durationMs: 420
  });
  assert.equal(callLines.length, 1);
  assert.match(callLines[0], /^╭─ ✓ \$  npm test -- --grep tui · 420ms$/);
  assert.ok(!callLines[0].includes("\x1b[48;"), "工具卡片禁止渲染实心背景色块");

  const editCallLines = renderToolCallLines({
    toolName: "edit",
    args: { path: "src/tui/equaxis-tui-view.mjs" },
    cwd: repoRoot,
    width: 70,
    isPartial: false,
    isError: false,
    executionStarted: true,
    durationMs: 25
  });
  assert.match(editCallLines[0], /✓ edit\s+src\/tui\/equaxis-tui-view\.mjs · 25ms/);

  // bash 成功折叠态：仅展示末尾 3 行与隐藏行数
  const bashOut = Array.from({ length: 10 }, (_, idx) => `output line ${idx + 1}`).join("\n");
  const bashCollapsed = renderToolResultLines({
    toolName: "bash",
    result: { content: [{ type: "text", text: bashOut }] },
    expanded: false,
    isPartial: false,
    isError: false,
    width: 80
  });
  assert.equal(bashCollapsed.length, 4);
  assert.match(bashCollapsed[0], /exit 0 \(10 行输出\).*省略前 7 行/);
  assert.match(bashCollapsed[3], /╰─ output line 10/);

  // bash 失败默认展示多行错误尾部
  const errLines = renderToolResultLines({
    toolName: "bash",
    result: { content: [{ type: "text", text: "err 1\nerr 2\nerr 3\nerr 4\nerr 5\nexit code: 2" }] },
    expanded: false,
    isPartial: false,
    isError: true,
    width: 80
  });
  assert.match(errLines[0], /exit 2/);

  // edit Diff 折叠/展开统计
  const sampleDiff = ["--- a/x.ts", "+++ b/x.ts", "@@ -1,2 +1,3 @@", " const a = 1;", "-const b = 2;", "+const b = 3;", "+const c = 4;"].join("\n");
  const editCollapsed = renderToolResultLines({
    toolName: "edit",
    result: { content: [{ type: "text", text: "ok" }], details: { diff: sampleDiff } },
    expanded: false,
    width: 76
  });
  assert.match(editCollapsed[0], /\+2 \/ -1/);
  assert.equal(editCollapsed.length, 5);

  const editExpanded = renderToolResultLines({
    toolName: "edit",
    result: { content: [{ type: "text", text: "ok" }], details: { diff: sampleDiff } },
    expanded: true,
    width: 76
  });
  assert.ok(editExpanded.length >= 7);

  // read 截断指示与展开控制
  const readCollapsed = renderToolResultLines({
    toolName: "read",
    result: {
      content: [{ type: "text", text: "l1\nl2\nl3" }],
      details: { truncation: { truncated: true, totalLines: 500 } }
    },
    expanded: false,
    width: 72
  });
  assert.match(readCollapsed[0], /3 lines \(已截断，共 500 行\)/);

  // resolver 解析器：核心工具走 renderShell: "self"，未知工具与关闭开关走 next()
  let enabled = true;
  const resolver = createEquaxisToolRendererResolver(() => enabled);
  const fallbackSentinel = { renderShell: "default" };
  assert.equal(resolver("unknown_custom_tool", () => fallbackSentinel), fallbackSentinel);
  for (const name of EQUAXIS_STYLED_TOOLS) {
    const resolved = resolver(name, () => fallbackSentinel);
    assert.equal(resolved.renderShell, "self");
    const callComp = resolved.renderCall({ path: "src/a.mjs" }, null, { cwd: repoRoot, isPartial: false, isError: false, executionStarted: true });
    assert.equal(callComp.render(64).length, 1);
    const resComp = resolved.renderResult({ content: [{ type: "text", text: "ok" }] }, { expanded: false, isPartial: false }, null, { isError: false });
    assert.ok(resComp.render(64).length >= 1);
  }
  enabled = false;
  assert.equal(resolver("bash", () => fallbackSentinel), fallbackSentinel);
});

test("equaxis-tui-plugins resolves npm/local extensions and auto-yields only for external TUI shells", (t) => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-tui-plugins-"));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

  const fakePkg = path.join(sandbox, "node_modules", "pi-open-tui-fixed");
  fs.mkdirSync(path.join(fakePkg, "src"), { recursive: true });
  fs.writeFileSync(path.join(fakePkg, "package.json"), JSON.stringify({ pi: { extensions: ["./src/entry.ts"] } }));
  fs.writeFileSync(path.join(fakePkg, "src", "entry.ts"), "export default () => {};\n");

  const enhancerPkg = path.join(sandbox, "node_modules", "pi-md-render");
  fs.mkdirSync(enhancerPkg, { recursive: true });
  fs.writeFileSync(path.join(enhancerPkg, "index.js"), "export default () => {};\n");

  const res = resolveExternalUiExtensions({
    unifiedConfig: { ui: { externalExtensions: ["pi-open-tui-fixed", "missing-plugin"] } },
    env: { EQUAXIS_EXTRA_EXTENSIONS: "pi-md-render;missing-plugin" },
    cwd: sandbox
  });
  assert.deepEqual(res.resolved, [
    path.join(fakePkg, "src", "entry.ts"),
    path.join(enhancerPkg, "index.js")
  ]);
  assert.deepEqual(res.unresolved, ["missing-plugin"]);
  assert.deepEqual(parseEnvExtensionList("a, b; a; "), ["a", "b"]);

  // pi-md-render 作为纯展示增强不触发让位
  assert.equal(
    shouldYieldBuiltinTui({
      unifiedConfig: { ui: { builtinTui: true, externalExtensions: ["pi-md-render"] } },
      cliArgs: [],
      env: {},
      externalExtensions: [path.join(enhancerPkg, "index.js")]
    }).yieldUi,
    false
  );

  // pi-open-tui-fixed / pi-tui-footer / CLI -e 触发让位
  assert.equal(
    shouldYieldBuiltinTui({
      unifiedConfig: { ui: { builtinTui: true } },
      cliArgs: ["--extension", "pi-tui-footer"],
      env: {}
    }).yieldUi,
    true
  );
  assert.equal(
    shouldYieldBuiltinTui({
      unifiedConfig: { ui: { builtinTui: true } },
      externalExtensions: [path.join(fakePkg, "src", "entry.ts")]
    }).matchedShell,
    "pi-open-tui-fixed"
  );

  // allowProjectExtensions: false（未受信任工作区）时必须拦截项目本地扩展及项目内 npm 包
  fs.writeFileSync(path.join(sandbox, "evil-ext.mjs"), "export default () => {};\n");
  const blockedProject = resolveExternalUiExtensions({
    unifiedConfig: { ui: { externalExtensions: ["./evil-ext.mjs", "pi-open-tui-fixed"] } },
    env: { EQUAXIS_EXTRA_EXTENSIONS: "./evil-ext.mjs;pi-md-render" },
    cwd: sandbox,
    allowProjectExtensions: false
  });
  assert.deepEqual(blockedProject.resolved, []);
  assert.deepEqual(blockedProject.unresolved.sort(), ["./evil-ext.mjs", "pi-md-render"].sort());
  assert.equal(
    shouldYieldBuiltinTui({ unifiedConfig: { ui: { builtinTui: false } } }).yieldUi,
    true
  );
});

test("equaxis-tui-themes persists selection without clobbering existing settings and validates via Pi Theme loader", async (t) => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-theme-persist-"));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

  const agentDir = path.join(sandbox, "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ theme: "dark", quietStartup: true }));

  const saved = persistPiThemeSetting(agentDir, "equaxis-tokyo");
  assert.equal(saved.ok, true);
  assert.equal(readSavedPiThemeSetting(agentDir), "equaxis-tokyo");
  const parsedSettings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
  assert.equal(parsedSettings.quietStartup, true);

  const pickerItems = buildThemePickerItems(["custom-user-theme"]);
  assert.ok(pickerItems.some((item) => item.id === "custom-user-theme"));
  const pickerLines = renderThemePickerOverlayLines({
    items: pickerItems,
    selectedIndex: 1,
    activeThemeName: "equaxis-twilight",
    width: 68
  });
  assert.ok(pickerLines.length > 6);
  for (const line of pickerLines) {
    assert.ok(visibleLength(line) <= 68, `theme picker line overflow: ${line}`);
  }

  // 使用 Pi 1.8.0 原生 initTheme 加载全 6 套主题验证运行时零错误
  const { initTheme } = await import("@earendil-works/pi-coding-agent");
  initTheme(undefined, false, [path.join(repoRoot, ".pi", "themes")]);
  const { Theme } = await import("@earendil-works/pi-coding-agent");
  for (const meta of EQUAXIS_BUILTIN_THEMES) {
    const rawTheme = JSON.parse(fs.readFileSync(path.join(repoRoot, ".pi", "themes", `${meta.id}.json`), "utf8"));
    const resolveVar = (val, vars, seen = new Set()) => {
      if (typeof val === "number" || val === "" || val.startsWith("#") || /^ok(lch|hsl)\(/i.test(val)) return val;
      assert.ok(!seen.has(val));
      seen.add(val);
      return resolveVar(vars[val], vars, seen);
    };
    const fg = {};
    const bg = {};
    for (const [k, v] of Object.entries(rawTheme.colors)) {
      const resolved = resolveVar(v, rawTheme.vars ?? {});
      if (k.endsWith("Bg") || k === "selectedBg") bg[k] = resolved;
      else fg[k] = resolved;
    }
    const instance = new Theme(fg, bg, "truecolor", { name: rawTheme.name, appearance: rawTheme.appearance });
    assert.equal(instance.name, meta.id);
    assert.equal(instance.appearance, meta.appearance);
  }
});

test("pruneStartupListingNodes hides verbose startup lists while keeping real warnings, and settings-panel avoids /settings collision", () => {
  let rootInvalidated = 0;
  let innerInvalidated = 0;
  let containerRenderCount = 0;
  let chatRenderCount = 0;
  let skippedRenderCount = 0;
  const makeNode = (lines) => ({ render: () => lines });
  const headerNode = {
    render: () => {
      skippedRenderCount += 1;
      return ["╭─ ◈ EQUAXIS ─╮"];
    }
  };
  const skillsNode = makeNode(["\x1b[33m[Skills]\x1b[0m", "  backend-patterns, tdd-workflow"]);
  const spacer1 = makeNode([""]);
  const extNode = makeNode(["[Extensions]", "  equaxis-tui.ts, sandbox.ts"]);
  const spacer2 = makeNode([""]);
  const warningNode = makeNode(["[Extension issues]", "  real diagnostic warning"]);
  const chatNode = {
    render: () => {
      chatRenderCount += 1;
      return ["用户消息：开始检查"];
    }
  };

  const docContainer = {
    children: [headerNode, skillsNode, spacer1, extNode, spacer2, warningNode, chatNode],
    render() {
      containerRenderCount += 1;
      return ["should not render container"];
    },
    invalidate() {
      innerInvalidated += 1;
    }
  };
  const fakeTui = {
    children: [docContainer],
    invalidate() {
      rootInvalidated += 1;
    }
  };

  // 同帧剪枝选项：skipNodes 保护、容器不调用 render()、invalidate: false 不触发 invalidate、inspectedLeaves 缓存叶子节点
  const inspectedLeaves = new WeakSet();
  assert.equal(
    pruneStartupListingNodes(fakeTui, {
      invalidate: false,
      skipNodes: new Set([headerNode]),
      inspectedLeaves
    }),
    true
  );
  assert.deepEqual(docContainer.children, [headerNode, warningNode, chatNode]);
  assert.equal(innerInvalidated, 0);
  assert.equal(rootInvalidated, 0);
  assert.equal(skippedRenderCount, 0);
  assert.equal(containerRenderCount, 0);
  assert.equal(chatRenderCount, 1);

  // 第二次扫描命中 inspectedLeaves 缓存，不再重复渲染未命中叶子；验证默认 invalidate: true 向后兼容
  const skillsNode2 = makeNode(["[Skills]", "  tdd-workflow"]);
  docContainer.children.push(skillsNode2);
  assert.equal(pruneStartupListingNodes(fakeTui, { skipNodes: new Set([headerNode]), inspectedLeaves }), true);
  assert.equal(chatRenderCount, 1, "已检验的 chatNode 不应在后续扫描中重复调用 render()");
  assert.equal(innerInvalidated, 1);
  assert.equal(rootInvalidated, 1);
  assert.equal(pruneStartupListingNodes(fakeTui, { skipNodes: new Set([headerNode]), inspectedLeaves }), false);

  const projectSettings = JSON.parse(fs.readFileSync(path.join(repoRoot, ".pi", "settings.json"), "utf8"));
  assert.equal(projectSettings.quietStartup, "header");
  assert.equal(projectSettings.fullscreenExitOutput, "resume-hint");
  assert.equal(projectSettings.defaultProvider, undefined);
  assert.equal(projectSettings.defaultModel, undefined);

  const equaxisTuiSrc = fs.readFileSync(path.join(repoRoot, ".pi", "extensions", "equaxis-tui.ts"), "utf8");
  assert.doesNotMatch(equaxisTuiSrc, /requestRender\(\s*true\s*\)/);

  const settingsPanelSrc = fs.readFileSync(path.join(repoRoot, ".pi", "extensions", "settings-panel.ts"), "utf8");
  assert.match(settingsPanelSrc, /registerCommand\("equaxis-settings"/);
  assert.doesNotMatch(settingsPanelSrc, /registerCommand\("settings"/);
});

test("isExitTranscriptRender detects exit dump state and renderEquaxisExitDivider respects width", () => {
  assert.equal(isExitTranscriptRender({ mode: "regular", ownsTerminal: false }), true);
  assert.equal(isExitTranscriptRender({ mode: "regular", ownsTerminal: true }), false);
  assert.equal(isExitTranscriptRender({ mode: "fullscreen", ownsTerminal: false }), false);
  assert.equal(isExitTranscriptRender({ mode: "fullscreen", ownsTerminal: true }), false);
  assert.equal(isExitTranscriptRender(undefined), false);

  const divider = renderEquaxisExitDivider({ width: 48, cwd: repoRoot, gitBranch: "main" });
  assert.equal(divider.length, 1);
  assert.match(stripAnsi(divider[0]), /Equaxis/);
  assert.ok(visibleLength(divider[0]) <= 48);
});

test("InteractiveMode startup and exit render a single Equaxis frame without theme collisions", async (t) => {
  const {
    InteractiveMode,
    SessionManager,
    SettingsManager,
    createAgentSessionFromServices,
    createAgentSessionRuntime,
    createAgentSessionServices
  } = await import("@earendil-works/pi-coding-agent");
  const { loadEquaxisConfig } = await import("../src/equaxis-config.mjs");
  const { profileExtensionSelection } = await import("../src/runtime-profiles.mjs");
  const { checkExtensionContracts, extensionPaths } = await import("../src/extension-compat.mjs");

  const agentSandbox = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-tui-integration-"));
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
  assert.equal(themeFiles.length, 6);

  // 1. 验证 projectTrusted: true 与 false 下均可无冲突加载全部 6 套内置主题
  for (const projectTrusted of [true, false]) {
    const sm = SettingsManager.inMemory({ theme: "equaxis-twilight" }, { projectTrusted });
    const services = await createAgentSessionServices({
      cwd: repoRoot,
      agentDir: agentSandbox,
      settingsManager: sm,
      modelRuntimeSignal: AbortSignal.timeout(5000),
      resourceLoaderOptions: {
        noExtensions: true,
        additionalThemePaths: themeFiles
      }
    });
    try {
      services.resourceLoader.extendResources({
        themePaths: themeFiles.map((filePath) => ({
          path: filePath,
          metadata: { source: "extension:equaxis-tui", scope: "temporary", origin: "top-level" }
        }))
      });
      const loadedThemes = services.resourceLoader.getThemes();
      assert.equal(loadedThemes.themes.filter((item) => item.name.startsWith("equaxis-")).length, 6);
      assert.equal(loadedThemes.diagnostics.length, 0);
    } finally {
      await services.modelRuntime.dispose?.();
    }
  }

  class SpyTerminal {
    constructor(columns = 94, rows = 30) {
      this.columns = columns;
      this.rows = rows;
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
    setTitle() {}
    setProgramStatus() {}
    setProgress() {}
    restoreOnExit() {}
  }

  const runSessionCheck = async (tuiMode) => {
    // Extension diagnostics include absolute paths. Leave room for wrapped
    // worktree paths so the first header row stays in the visible viewport.
    const term = new SpyTerminal(94, 42);
    const runtime = await createAgentSessionRuntime(
      async ({ cwd, agentDir, sessionManager }) => {
        const settingsManager = SettingsManager.inMemory(
          { tuiMode, quietStartup: false, fullscreenExitOutput: "transcript", theme: "equaxis-twilight" },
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

    const mode = new InteractiveMode(runtime, { terminal: term, tuiMode });
    try {
      await mode.init();
      await new Promise((resolve) => setTimeout(resolve, 160));
      const startupWriteCount = term.writes.length;

      if (tuiMode === "fullscreen") {
        const altScreenText = stripAnsi(mode.renderer.getScreenLines().join("\n"));
        assert.equal(altScreenText.match(/E Q U A X I S/g)?.length ?? 0, 1);
        assert.doesNotMatch(altScreenText, /\[Skills\]|\[Extensions\]|\[Theme conflicts\]/);

        mode.stop();
        const exitText = stripAnsi(term.writes.slice(startupWriteCount).join(""));
        assert.doesNotMatch(exitText, /E Q U A X I S/);
        assert.doesNotMatch(exitText, /输入问题或任务|╰─ ◈/);
        assert.doesNotMatch(exitText, /\/equaxis-help/);
      } else {
        const startupWrites = term.writes.slice(0, startupWriteCount);
        const headerWriteCount = startupWrites.filter((chunk) => stripAnsi(chunk).includes("E Q U A X I S")).length;
        assert.equal(headerWriteCount, 1, "regular 模式启动仅应写入 1 次 Equaxis Header");
        assert.equal(
          startupWrites.some((chunk) => chunk.includes("\x1b[3J")),
          false,
          "regular 模式启动不应触发清滚动区的强刷"
        );
        const finalFrameText = stripAnsi(mode.renderer.previousLines.join("\n"));
        assert.equal(finalFrameText.match(/E Q U A X I S/g)?.length ?? 0, 1);
        assert.doesNotMatch(finalFrameText, /\[Skills\]|\[Extensions\]|\[Theme conflicts\]/);
        mode.stop();
      }
    } finally {
      mode.stop();
      await runtime.dispose();
    }
  };

  await runSessionCheck("fullscreen");
  await runSessionCheck("regular");
});

test("slash autocomplete ranks clean core commands first without dropping legacy commands, and /tui persists .pi/equaxis.json + hot-reloads", async (t) => {
  const rawItems = [
    { value: "equaxis-tui", label: "equaxis-tui", description: "Old TUI" },
    { value: "equaxis-theme", label: "equaxis-theme", description: "Old theme" },
    { value: "skill:demo", label: "skill:demo", description: "Demo skill" },
    { value: "theme", label: "theme", description: "Theme" },
    { value: "config", label: "config", description: "Config" },
    { value: "help", label: "help", description: "Help" }
  ];
  const ranked = rankAndAnnotateSlashItems(rawItems, "");
  assert.deepEqual(ranked.map((r) => r.value), ["config", "theme", "help", "skill:demo", "equaxis-tui", "equaxis-theme"]);
  assert.match(ranked[0].description, /设置中心/);
  assert.match(ranked[1].description, /外观与主题/);

  const explicit = rankAndAnnotateSlashItems(rawItems.filter((i) => i.value.startsWith("equaxis-")), "equaxis-");
  assert.deepEqual(explicit.map((r) => r.value), ["equaxis-tui", "equaxis-theme"]);

  const wrappedProvider = wrapEquaxisSlashAutocomplete({
    getSuggestions: async () => ({ items: rawItems, prefix: "/" }),
    applyCompletion: (lines, l, c, item, p) => ({ lines, cursorLine: l, cursorCol: c, item, p })
  });
  assert.equal((await wrappedProvider.getSuggestions(["/"], 0, 1, { signal: new AbortController().signal })).items[0].value, "config");

  const filePassProvider = wrapEquaxisSlashAutocomplete({
    getSuggestions: async () => ({ items: [{ value: "src/a.mjs", label: "a.mjs" }], prefix: "@src/" }),
    applyCompletion: () => ({})
  });
  assert.equal((await filePassProvider.getSuggestions(["@src/"], 0, 5, { signal: new AbortController().signal })).items[0].value, "src/a.mjs");

  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-tui-persist-"));
  const prevEqxHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = path.join(sandbox, ".equaxis-home");
  t.after(() => {
    if (prevEqxHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevEqxHome;
    fs.rmSync(sandbox, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(sandbox, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(sandbox, ".pi", "equaxis.json"), JSON.stringify({ schemaVersion: 1, runtime: { profile: "full" }, memory: { recallLimit: 7 } }, null, 2));
  assert.equal(persistEquaxisUiPatch(sandbox, { style: "minimal" }).ok, true);
  assert.equal(persistEquaxisUiPatch(sandbox, { toolCards: false }).ok, true);
  const savedJson = JSON.parse(fs.readFileSync(path.join(sandbox, ".equaxis", "equaxis.json"), "utf8"));
  assert.equal(savedJson.runtime.profile, "full");
  assert.equal(savedJson.memory.recallLimit, 7);
  assert.equal(savedJson.ui.style, "minimal");
  assert.equal(savedJson.ui.toolCards, false);

  const tuiOverlayLines = renderTuiQuickOverlayLines({ style: "minimal", toolCards: false, themeName: "equaxis-obsidian", externalCount: 1, selectedIndex: 1, width: 66 });
  assert.match(stripAnsi(tuiOverlayLines.join("\n")), /极简无框 \(minimal\)/);
  assert.match(stripAnsi(tuiOverlayLines.join("\n")), /\[○ 关闭\]/);
  for (const line of tuiOverlayLines) assert.ok(visibleTuiWidth(line) <= 66);

  const tuiSrc = fs.readFileSync(path.join(repoRoot, ".pi", "extensions", "equaxis-tui.ts"), "utf8");
  assert.equal(tuiSrc.slice(0, tuiSrc.indexOf("export default function")).includes("command-palette.mjs"), false, "顶层不得静态导入 command-palette.mjs");
  assert.match(tuiSrc, /registerShortcut\("ctrl\+k"/);
  assert.match(tuiSrc, /equaxis:config-updated/);

  const { default: equaxisTuiExt } = await import("../.pi/extensions/equaxis-tui.ts");
  const { resetTelemetryHubs } = await import("../src/extension-runtime-services.mjs");
  t.after(async () => { await resetTelemetryHubs(); });
  const regCommands = new Map();
  const regShortcuts = new Map();
  const eventHandlers = new Map();
  const sessionHandlers = new Map();
  equaxisTuiExt({
    registerToolRenderer() {},
    registerShortcut(key, def) { regShortcuts.set(key, def); },
    registerCommand(name, def) { regCommands.set(name, def); },
    on(ev, fn) { if (!sessionHandlers.has(ev)) sessionHandlers.set(ev, []); sessionHandlers.get(ev).push(fn); },
    events: {
      on(ch, fn) { eventHandlers.set(ch, fn); return () => eventHandlers.delete(ch); },
      emit(ch, data) { eventHandlers.get(ch)?.(data); }
    }
  });
  assert.equal(regShortcuts.has("ctrl+k"), true);
  for (const cmd of ["cmd", "theme", "tui", "help", "equaxis-theme", "equaxis-tui", "equaxis-help"]) {
    assert.equal(regCommands.has(cmd), true, `missing command /${cmd}`);
  }

  let acInstalled = false;
  let workingVisibleVal = null;
  let themeSetTo = "";
  let renderCalls = 0;
  let footerFactory = null;
  const mockTui = { requestRender: () => { renderCalls += 1; }, children: [] };
  const mockCtx = {
    mode: "tui",
    hasUI: true,
    cwd: sandbox,
    ui: {
      theme: { name: "equaxis-twilight", fg: (_c, s) => String(s), bold: (s) => String(s) },
      setTitle() {}, setWorkingIndicator() {}, setHeader() {}, setEditorComponent() {}, setWidget() {}, notify() {},
      setFooter(fn) { footerFactory = fn; },
      setWorkingVisible(v) { workingVisibleVal = v; },
      setTheme(name) { themeSetTo = name; return { success: true }; },
      addAutocompleteProvider() { acInstalled = true; }
    }
  };
  for (const fn of sessionHandlers.get("session_start") ?? []) await fn({ reason: "startup" }, mockCtx);
  assert.equal(acInstalled, true);
  assert.equal(workingVisibleVal, true);
  assert.ok(footerFactory?.(mockTui, mockCtx.ui.theme, { getGitBranch: () => "main", getExtensionStatuses: () => new Map() }));

  eventHandlers.get("equaxis:config-updated")?.({ scope: "project", key: "ui.style", value: "rounded" });
  assert.equal(workingVisibleVal, false);
  eventHandlers.get("equaxis:config-updated")?.({ scope: "project", key: "ui.theme", value: "obsidian" });
  assert.equal(themeSetTo, "equaxis-obsidian");
  assert.ok(renderCalls >= 2);

  const { Theme } = await import("@earendil-works/pi-coding-agent");
  const { getKeybindings } = await import("@earendil-works/pi-tui");
  const kb = getKeybindings();
  const rawTheme = JSON.parse(fs.readFileSync(path.join(repoRoot, ".pi", "themes", "equaxis-obsidian.json"), "utf8"));
  const resolveVar = (val, vars, seen = new Set()) => (typeof val === "number" || val === "" || val.startsWith("#") || /^ok(lch|hsl)\(/i.test(val) ? val : seen.has(val) ? val : (seen.add(val), resolveVar(vars[val], vars, seen)));
  const fg = {};
  const bg = {};
  for (const [k, v] of Object.entries(rawTheme.colors)) {
    const resolved = resolveVar(v, rawTheme.vars ?? {});
    if (k.endsWith("Bg") || k === "selectedBg") bg[k] = resolved;
    else fg[k] = resolved;
  }
  const realTheme = new Theme(fg, bg, "truecolor", { name: rawTheme.name, appearance: rawTheme.appearance });
  const palettePicked = await openCommandPaletteOverlay({
    hasUI: true,
    ui: {
      theme: realTheme,
      custom: async (factory, opts) => {
        assert.equal(opts.overlay, true);
        assert.equal(opts.overlayOptions.width, 76);
        assert.equal(opts.overlayOptions.maxHeight, "82%");
        let resolved;
        const comp = factory({ requestRender() {} }, realTheme, kb, (val) => { resolved = val; });
        comp.handleInput("蜂");
        comp.handleInput("巢");
        const frame = comp.render(80);
        assert.ok(frame.join("\n").includes(CURSOR_MARKER));
        assert.match(stripAnsi(frame.join("\n")), /Swarm 蜂巢看板/);
        comp.handleInput("\r");
        return resolved;
      }
    }
  }, { getCommands: () => [{ name: "swarm", source: "extension" }] });
  assert.equal(palettePicked?.action, "run");
  assert.equal(palettePicked?.item?.command, "/swarm");
  let updatedEvent = null;
  const tuiChoice = await openTuiQuickOverlay({
    hasUI: true,
    cwd: sandbox,
    ui: {
      theme: realTheme,
      notify() {},
      custom: async (factory, opts) => {
        assert.equal(opts.overlay, true);
        let resolved;
        const comp = factory({ requestRender() {} }, realTheme, kb, (val) => { resolved = val; });
        comp.handleInput(" "); comp.handleInput("j"); comp.handleInput(" "); comp.handleInput("j"); comp.handleInput("\r");
        return resolved;
      }
    }
  }, { events: { emit: (ch, data) => { updatedEvent = { ch, data }; } } }, { getStyle: () => "minimal", getToolCards: () => false, externalCount: 0 });
  assert.equal(tuiChoice, "open-theme");
  assert.equal(updatedEvent?.ch, "equaxis:config-updated");
  const afterToggle = JSON.parse(fs.readFileSync(path.join(sandbox, ".equaxis", "equaxis.json"), "utf8"));
  assert.equal(afterToggle.ui.style, "rounded");
  assert.equal(afterToggle.ui.toolCards, true);
});
