import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const componentsDir = path.join(desktopRoot, "src", "renderer", "components");
const composerDir = path.join(componentsDir, "composer");
const composerBoxPath = path.join(componentsDir, "ComposerBox.tsx");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-composer-split-${process.pid}-`));

const EXPECTED_SUBCOMPONENTS = [
  "ComposerAttachments.tsx",
  "ComposerContextMenu.tsx",
  "ComposerEnvControls.tsx",
  "ComposerFileSearchMenu.tsx",
  "ComposerModelControls.tsx",
  "ComposerPermissionMenu.tsx",
  "ComposerPlusMenu.tsx",
  "ComposerSlashMenu.tsx",
  "ComposerVoiceControls.tsx"
];

function countLines(text) {
  if (!text) return 0;
  let newlines = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) newlines += 1;
  }
  return text.endsWith("\n") ? newlines : newlines + 1;
}

let compiledPromise = null;
async function loadCompiledComposerModules() {
  if (!compiledPromise) {
    compiledPromise = (async () => {
      const entryPoints = {
        ComposerBox: composerBoxPath,
        ChatModeView: path.join(componentsDir, "ChatModeView.tsx"),
        ChatThreadPane: path.join(componentsDir, "ChatThreadPane.tsx"),
        permissionDefaults: path.join(desktopRoot, "src", "renderer", "lib", "permission-defaults.ts"),
        governanceProtocol: path.join(desktopRoot, "src", "shared", "protocol", "governance.ts"),
        ...Object.fromEntries(
          EXPECTED_SUBCOMPONENTS.map((file) => [
            file.replace(/\.tsx$/, ""),
            path.join(composerDir, file)
          ])
        )
      };

      const result = await build({
        entryPoints,
        outdir: cacheDir,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        splitting: true,
        platform: "browser",
        format: "esm",
        target: "es2022",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        external: [
          "react",
          "react/*",
          "react-dom",
          "react-dom/*",
          "lucide-react",
          "zustand",
          "zustand/*",
          "react-markdown",
          "remark-gfm",
          "shiki",
          "@tanstack/react-virtual"
        ],
        logLevel: "silent"
      });
      assert.equal(result.errors.length, 0, "esbuild 编译应零错误");
      assert.equal(result.warnings.length, 0, "esbuild 编译应零告警");

      const [
        composerBoxMod,
        attachmentsMod,
        slashMod,
        permMod,
        contextMod,
        permDefaultsMod,
        governanceMod
      ] = await Promise.all([
        import(pathToFileURL(path.join(cacheDir, "ComposerBox.mjs")).href),
        import(pathToFileURL(path.join(cacheDir, "ComposerAttachments.mjs")).href),
        import(pathToFileURL(path.join(cacheDir, "ComposerSlashMenu.mjs")).href),
        import(pathToFileURL(path.join(cacheDir, "ComposerPermissionMenu.mjs")).href),
        import(pathToFileURL(path.join(cacheDir, "ComposerContextMenu.mjs")).href),
        import(pathToFileURL(path.join(cacheDir, "permissionDefaults.mjs")).href),
        import(pathToFileURL(path.join(cacheDir, "governanceProtocol.mjs")).href)
      ]);

      return {
        composerBoxMod,
        attachmentsMod,
        slashMod,
        permMod,
        contextMod,
        permDefaultsMod,
        governanceMod
      };
    })();
  }
  return await compiledPromise;
}

let mockedPermMenuPromise = null;
/** 使用注入的可控测试 Store 编译 ComposerPermissionMenu，绕过 Zustand SSR 固定读取初始状态的限制 */
async function loadPermissionMenuWithMockStore() {
  if (!mockedPermMenuPromise) {
    mockedPermMenuPromise = (async () => {
      const outfile = path.join(cacheDir, "ComposerPermissionMenuMocked.mjs");
      const result = await build({
        entryPoints: [path.join(composerDir, "ComposerPermissionMenu.tsx")],
        outfile,
        bundle: true,
        platform: "browser",
        format: "esm",
        target: "es2022",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        external: [
          "react",
          "react/*",
          "react-dom",
          "react-dom/*",
          "lucide-react",
          "zustand",
          "zustand/*"
        ],
        plugins: [
          {
            name: "mock-desktop-store",
            setup(pluginBuild) {
              pluginBuild.onResolve({ filter: /store\/useDesktopStore$/ }, (args) => ({
                path: args.path,
                namespace: "mock-store"
              }));
              pluginBuild.onLoad({ filter: /.*/, namespace: "mock-store" }, () => ({
                contents: `
                  export const useDesktopStore = (selector) => {
                    const state = globalThis.__EQUAXIS_PERM_TEST_STATE__;
                    return typeof selector === "function" ? selector(state) : state;
                  };
                `,
                loader: "js"
              }));
            }
          }
        ],
        logLevel: "silent"
      });
      assert.equal(result.errors.length, 0, "ComposerPermissionMenuMocked 编译应零错误");
      assert.equal(result.warnings.length, 0, "ComposerPermissionMenuMocked 编译应零告警");
      return await import(pathToFileURL(outfile).href);
    })();
  }
  return await mockedPermMenuPromise;
}

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  } catch {
    // 清理临时目录失败时忽略
  }
});

test("ComposerBox.tsx 与 composer/*.tsx 子组件全部保持在 800 行以内", () => {
  assert.equal(fs.existsSync(composerBoxPath), true, "ComposerBox.tsx 必须存在");
  assert.equal(fs.existsSync(composerDir), true, "composer/ 子组件目录必须存在");

  const composerLines = countLines(fs.readFileSync(composerBoxPath, "utf8"));
  assert.ok(
    composerLines > 0 && composerLines <= 800,
    `ComposerBox.tsx 行数 (${composerLines}) 必须 <= 800`
  );

  const actualFiles = fs
    .readdirSync(composerDir)
    .filter((name) => name.endsWith(".tsx") || name.endsWith(".ts"))
    .sort();

  for (const expected of EXPECTED_SUBCOMPONENTS) {
    assert.ok(actualFiles.includes(expected), `缺少拆分后的子组件 ${expected}`);
  }

  const tsxFiles = actualFiles.filter((name) => name.endsWith(".tsx"));
  assert.ok(tsxFiles.length >= EXPECTED_SUBCOMPONENTS.length);

  for (const fileName of actualFiles) {
    const fullPath = path.join(composerDir, fileName);
    const lines = countLines(fs.readFileSync(fullPath, "utf8"));
    assert.ok(
      lines > 0 && lines <= 800,
      `composer/${fileName} 行数 (${lines}) 必须 <= 800`
    );
  }
});

test("ComposerBox.tsx 保持 ComposerBoxProps、ComposerBox 与 MessageAttachmentsList 公开导出兼容", async () => {
  const composerSrc = fs.readFileSync(composerBoxPath, "utf8");
  assert.match(composerSrc, /export interface ComposerBoxProps\b/);
  assert.match(composerSrc, /export const ComposerBox\b/);
  assert.match(composerSrc, /export\s*\{\s*MessageAttachmentsList\s*\}/);

  // 下游消费端无需调整导入路径即可继续引用 ComposerBox 与 MessageAttachmentsList
  for (const consumerName of ["ChatModeView.tsx", "ChatThreadPane.tsx"]) {
    const consumerSrc = fs.readFileSync(path.join(componentsDir, consumerName), "utf8");
    assert.match(
      consumerSrc,
      /import\s*\{\s*ComposerBox,\s*MessageAttachmentsList\s*\}\s*from\s*"\.\/ComposerBox"/
    );
  }

  const { composerBoxMod, attachmentsMod } = await loadCompiledComposerModules();
  assert.equal(typeof composerBoxMod.ComposerBox, "function");
  assert.equal(typeof composerBoxMod.MessageAttachmentsList, "function");
  assert.equal(composerBoxMod.MessageAttachmentsList, attachmentsMod.MessageAttachmentsList);
});

test("拆分后的 ComposerBox、MessageAttachmentsList 与子组件辅助函数可正常渲染并输出预期行为", async () => {
  const { composerBoxMod, attachmentsMod, slashMod, permMod, contextMod, permDefaultsMod, governanceMod } =
    await loadCompiledComposerModules();

  const codeModeHtml = renderToStaticMarkup(React.createElement(composerBoxMod.ComposerBox, {}));
  for (const testId of [
    "composer-root",
    "composer-card",
    "composer-plus-btn",
    "composer-textarea",
    "composer-send-btn",
    "composer-model-btn",
    "composer-perm-btn",
    "composer-context-ring"
  ]) {
    assert.ok(
      codeModeHtml.includes(`data-testid="${testId}"`),
      `ComposerBox 渲染缺少 data-testid="${testId}"`
    );
  }

  const chatModeHtml = renderToStaticMarkup(
    React.createElement(composerBoxMod.ComposerBox, {
      mode: "chat",
      showEnvBar: false,
      placeholder: "Ask anything..."
    })
  );
  assert.ok(chatModeHtml.includes('placeholder="Ask anything..."'));
  assert.equal(chatModeHtml.includes("Non-Git"), false);

  const attachmentsHtml = renderToStaticMarkup(
    React.createElement(composerBoxMod.MessageAttachmentsList, {
      attachments: [
        {
          kind: "image",
          name: "shot.png",
          mimeType: "image/png",
          previewUrl: "data:image/png;base64,AQID"
        },
        {
          kind: "folder",
          name: "docs",
          path: "/repo/docs"
        },
        {
          kind: "file",
          name: "recording.wav",
          mimeType: "audio/wav",
          size: 4096,
          path: "/tmp/recording.wav",
          referenceOnly: true
        }
      ]
    })
  );
  assert.ok(attachmentsHtml.includes("shot.png"));
  assert.ok(attachmentsHtml.includes("docs"));
  assert.ok(attachmentsHtml.includes("recording.wav"));
  assert.ok(attachmentsHtml.includes("4.0 KB"));

  assert.equal(attachmentsMod.extractFolderDisplayName("D:\\workspace\\equaxis-agent\\"), "equaxis-agent");

  const builtins = slashMod.getBuiltinSlashCommands(true);
  assert.deepEqual(
    builtins.map((c) => c.name),
    ["code-review", "ultrareview", "compact", "plan", "btw", "learn", "grill-me", "swarm"]
  );
  const merged = slashMod.mergeSlashCommands(builtins, [
    { name: "compact", description: "duplicate ignored", source: "custom" },
    { name: "deploy", description: "Deploy app", source: "skill" }
  ]);
  assert.equal(merged.length, 9);
  assert.equal(slashMod.filterSlashCommands(merged, "dep")[0]?.name, "deploy");
  assert.equal(slashMod.filterSlashCommands(merged, "swa")[0]?.name, "swarm");

  assert.deepEqual(slashMod.parseSwarmSlashCommand("/swarm", true), {
    matched: true,
    openOnly: true,
    promptText: ""
  });
  const parsedTask = slashMod.parseSwarmSlashCommand("/swarm 实现贪吃蛇并行开发", true);
  assert.equal(parsedTask.matched, true);
  assert.equal(parsedTask.openOnly, false);
  assert.equal(parsedTask.promptText, "实现贪吃蛇并行开发");
  assert.match(parsedTask.promptPrefix || "", /swarm/);
  assert.equal(slashMod.parseSwarmSlashCommand("hello world", true).matched, false);

  const slashMenuHtml = renderToStaticMarkup(
    React.createElement(slashMod.ComposerSlashMenu, {
      open: true,
      commands: builtins,
      selectedIdx: 6,
      locale: "zh",
      onSelectCommand: () => {}
    })
  );
  assert.ok(slashMenuHtml.includes('data-selected="true"'));
  const selectedButtons = slashMenuHtml
    .split("</button>")
    .filter((chunk) => chunk.includes('data-selected="true"'));
  assert.equal(selectedButtons.length, 1);
  assert.ok(selectedButtons[0].includes(builtins[6].name));

  for (const menuFile of ["ComposerSlashMenu.tsx", "ComposerFileSearchMenu.tsx"]) {
    const src = fs.readFileSync(path.join(composerDir, menuFile), "utf8");
    assert.ok(
      src.includes('scrollIntoView({ block: "nearest" })'),
      `${menuFile} 缺少方向键自动滚动跟随 scrollIntoView({ block: "nearest" })`
    );
  }

  const manyCommands = Array.from({ length: 25 }, (_, i) => ({
    name: `cmd-${i + 1}`,
    description: i === 24 ? "alpha prefix match fallback" : `Command #${i + 1}`,
    source: "extension"
  }));
  manyCommands.push({ name: "alpha-first", description: "unrelated", source: "skill" });
  const allUnfiltered = slashMod.filterSlashCommands(manyCommands, "");
  assert.equal(allUnfiltered.length, 26, "空查询应完整返回全部斜杠命令，不得被硬截断为 10 条");

  const ranked = slashMod.filterSlashCommands(manyCommands, "alpha");
  assert.equal(ranked[0]?.name, "alpha-first", "名称前缀匹配应优先排在描述匹配之前");
  assert.equal(ranked[1]?.name, "cmd-25");
  const alias = { name: "skill:alpha", description: "", source: "skill" };
  const direct = { name: "alpha", description: "", source: "extension" };
  assert.equal(slashMod.filterSlashCommands([...manyCommands, alias], "alpha")[0], alias);
  assert.equal(slashMod.filterSlashCommands([alias, direct], "alpha")[0], direct);

  const filteredSlashHtml = renderToStaticMarkup(
    React.createElement(slashMod.ComposerSlashMenu, {
      open: true,
      commands: builtins,
      selectedIdx: 0,
      locale: "zh",
      query: "pl",
      totalCount: 52,
      onSelectCommand: () => {}
    })
  );
  assert.ok(filteredSlashHtml.includes("/pl"));
  assert.ok(filteredSlashHtml.includes("8 / 52 条命令"));

  const composerSrc = fs.readFileSync(composerBoxPath, "utf8");
  const triggerMatch = /const slashMatch = (\/.*?\/)\.exec\(before\);/.exec(composerSrc);
  assert.ok(triggerMatch, "ComposerBox 应包含斜杠触发正则");
  const slashTriggerRegex = new RegExp(triggerMatch[1].slice(1, -1));
  assert.equal(slashTriggerRegex.test("/skill:demo-test"), true, "斜杠触发正则应支持冒号触发 Skill 命令");

  assert.equal(permMod.getPermissionLabel("plan", "en"), "Plan mode");
  assert.equal(permMod.getPermissionLabel("default", "zh"), "询问权限");

  // 验证桌面权限分组、宿主机 Bypass 隐藏策略、Shift+Tab 3 档循环与 ComposerPermissionMenu 折叠/自动展开行为
  const allModes = governanceMod.PERMISSION_MODES;
  const hostPartitionDefault = permDefaultsMod.partitionDesktopPermissionModes({
    modes: allModes,
    sandboxed: false,
    currentMode: "default"
  });
  assert.deepEqual(
    hostPartitionDefault.primary.map((m) => m.id),
    ["default", "plan", "auto", "zen"]
  );
  assert.deepEqual(
    hostPartitionDefault.advanced.map((m) => m.id),
    ["acceptEdits", "dontAsk"],
    "宿主机默认应隐藏不可用的 bypass"
  );
  assert.equal(hostPartitionDefault.isCurrentAdvanced, false);

  const sandboxPartition = permDefaultsMod.partitionDesktopPermissionModes({
    modes: allModes,
    sandboxed: true,
    currentMode: "default"
  });
  assert.deepEqual(
    sandboxPartition.advanced.map((m) => m.id),
    ["acceptEdits", "dontAsk", "bypass"],
    "隔离沙箱环境下高级区应展示 3 项"
  );

  const hostBypassFallback = permDefaultsMod.partitionDesktopPermissionModes({
    modes: allModes,
    sandboxed: false,
    currentMode: "bypass"
  });
  assert.deepEqual(
    hostBypassFallback.advanced.map((m) => m.id),
    ["acceptEdits", "dontAsk", "bypass"],
    "宿主机当前态意外为 bypass 时应保底展示"
  );
  assert.equal(hostBypassFallback.isCurrentAdvanced, true);

  assert.equal(permDefaultsMod.resolveNextCyclePermissionMode("default"), "plan");
  assert.equal(permDefaultsMod.resolveNextCyclePermissionMode("plan"), "auto");
  assert.equal(permDefaultsMod.resolveNextCyclePermissionMode("auto"), "default");
  for (const nonCycleMode of ["zen", "acceptEdits", "dontAsk", "bypass"]) {
    assert.equal(
      permDefaultsMod.resolveNextCyclePermissionMode(nonCycleMode),
      "default",
      `${nonCycleMode} 按 Shift+Tab 应一键回到 default`
    );
  }

  const mockedPermMod = await loadPermissionMenuWithMockStore();
  const dontAskTextRe = /Don(?:&#x27;|&#39;|')t ask/;
  try {
    globalThis.__EQUAXIS_PERM_TEST_STATE__ = {
      locale: "zh",
      bootstrap: { sandboxed: false },
      permissionMode: "default",
      settings: { shortcuts: { cyclePermissionMode: "Shift+Tab" } },
      setPermissionMode: async () => {}
    };
    const defaultMenuHtml = renderToStaticMarkup(
      React.createElement(mockedPermMod.ComposerPermissionMenu, { open: true, onClose: () => {} })
    );
    for (const primaryLabel of ["询问权限", "Plan mode", "Auto", "Zen 模式"]) {
      assert.ok(defaultMenuHtml.includes(primaryLabel), `默认菜单应渲染主模式 ${primaryLabel}`);
    }
    assert.ok(defaultMenuHtml.includes('data-testid="composer-perm-advanced-toggle"'));
    assert.ok(defaultMenuHtml.includes("高级 / 自动化模式 (2)"));
    assert.equal(defaultMenuHtml.includes('data-testid="composer-perm-advanced-list"'), false);
    assert.equal(dontAskTextRe.test(defaultMenuHtml), false);
    assert.equal(defaultMenuHtml.includes(">Bypass<"), false);

    globalThis.__EQUAXIS_PERM_TEST_STATE__ = {
      ...globalThis.__EQUAXIS_PERM_TEST_STATE__,
      permissionMode: "dontAsk"
    };
    const dontAskMenuHtml = renderToStaticMarkup(
      React.createElement(mockedPermMod.ComposerPermissionMenu, { open: true, onClose: () => {} })
    );
    assert.ok(dontAskMenuHtml.includes('data-testid="composer-perm-advanced-list"'));
    assert.ok(dontAskTextRe.test(dontAskMenuHtml));
    assert.ok(dontAskMenuHtml.includes("静默拒批"));
    assert.equal(dontAskMenuHtml.includes(">Bypass<"), false);

    globalThis.__EQUAXIS_PERM_TEST_STATE__ = {
      ...globalThis.__EQUAXIS_PERM_TEST_STATE__,
      bootstrap: { sandboxed: true },
      permissionMode: "acceptEdits"
    };
    const sandboxAcceptHtml = renderToStaticMarkup(
      React.createElement(mockedPermMod.ComposerPermissionMenu, { open: true, onClose: () => {} })
    );
    assert.ok(sandboxAcceptHtml.includes('data-testid="composer-perm-advanced-list"'));
    assert.ok(sandboxAcceptHtml.includes("高级 / 自动化模式 (3)"));
    assert.ok(sandboxAcceptHtml.includes("接受编辑"));
    assert.ok(sandboxAcceptHtml.includes(">Bypass<"));
    assert.ok(sandboxAcceptHtml.includes("max-h-[min(24rem,calc(100vh-8rem))]"));
    assert.ok(sandboxAcceptHtml.includes("overflow-y-auto"));
  } finally {
    delete globalThis.__EQUAXIS_PERM_TEST_STATE__;
  }

  const ringWarn = contextMod.getContextRingMetrics({
    usedTokens: 80_000,
    contextWindow: 100_000,
    percent: 80,
    messageTokens: 70_000,
    systemTokens: 5_000,
    draftTokens: 5_000
  });
  assert.equal(ringWarn.ringColor, "var(--status-warn)");
  assert.equal(ringWarn.visibleArcPercent, 80);
});

test("Bug 9: ComposerBox 次级分屏窗格透传 sessionId 与 permissionMode，commandsList 回调校验 cwd", async () => {
  const mockedPermMod = await loadPermissionMenuWithMockStore();
  globalThis.__EQUAXIS_PERM_TEST_STATE__ = {
    locale: "zh",
    bootstrap: { sandboxed: false },
    permissionMode: "default",
    settings: { shortcuts: { cyclePermissionMode: "Shift+Tab" } },
    setPermissionMode: async () => {}
  };
  try {
    const btnHtml = renderToStaticMarkup(
      React.createElement(mockedPermMod.ComposerPermissionButton, {
        permissionMode: "plan",
        onToggle: () => {}
      })
    );
    assert.match(btnHtml, /Plan mode/, "次级窗格权限按钮必须显示传入的 permissionMode 而非主会话 default");

    const menuHtml = renderToStaticMarkup(
      React.createElement(mockedPermMod.ComposerPermissionMenu, {
        open: true,
        sessionId: "split-sess-2",
        permissionMode: "auto",
        onClose: () => {}
      })
    );
    assert.match(menuHtml, /Auto/);
    assert.match(menuHtml, /border-\[var\(--accent-primary\)\]\/45 bg-\[var\(--bg-active\)\]/);
  } finally {
    delete globalThis.__EQUAXIS_PERM_TEST_STATE__;
  }

  const composerSrc = fs.readFileSync(composerBoxPath, "utf8");
  assert.match(composerSrc, /useDesktopStore\.getState\(\)\.cwd === effectiveCwd/);
  assert.match(composerSrc, /<ComposerModelMenu open=\{openMenu === "model"\} sessionId=\{targetDraftSessionArg\}/);
  assert.match(composerSrc, /<ComposerPermissionMenu open=\{openMenu === "perm"\} sessionId=\{targetDraftSessionArg\} permissionMode=\{activePermissionMode\}/);
  assert.match(composerSrc, /<ComposerModelButton sessionId=\{targetDraftSessionArg\}/);
  assert.match(composerSrc, /<ComposerPermissionButton permissionMode=\{activePermissionMode\}/);
});

test("UI-03: ComposerPermissionMenu / ComposerPermissionButton 具备完整键盘导航、role=menu 与 Esc 焦点归还契约", async () => {
  const mockedPermMod = await loadPermissionMenuWithMockStore();
  globalThis.__EQUAXIS_PERM_TEST_STATE__ = {
    locale: "zh",
    bootstrap: { sandboxed: false },
    permissionMode: "plan",
    settings: { shortcuts: { cyclePermissionMode: "Shift+Tab" } },
    setPermissionMode: async () => {}
  };
  try {
    const closedBtnHtml = renderToStaticMarkup(
      React.createElement(mockedPermMod.ComposerPermissionButton, {
        permissionMode: "plan",
        isOpen: false,
        onToggle: () => {}
      })
    );
    assert.ok(closedBtnHtml.includes('aria-haspopup="menu"'), "权限按钮必须声明 aria-haspopup=menu");
    assert.ok(closedBtnHtml.includes('aria-expanded="false"'), "关闭态必须声明 aria-expanded=false");

    const openBtnHtml = renderToStaticMarkup(
      React.createElement(mockedPermMod.ComposerPermissionButton, {
        permissionMode: "plan",
        isOpen: true,
        onToggle: () => {}
      })
    );
    assert.ok(openBtnHtml.includes('aria-expanded="true"'), "展开态必须声明 aria-expanded=true");

    const menuHtml = renderToStaticMarkup(
      React.createElement(mockedPermMod.ComposerPermissionMenu, {
        open: true,
        permissionMode: "plan",
        onClose: () => {}
      })
    );
    assert.ok(menuHtml.includes('role="menu"'), "权限弹层必须声明 role=menu");
    assert.ok(menuHtml.includes('role="menuitemradio"'), "权限选项必须声明 role=menuitemradio");
    assert.ok(menuHtml.includes('aria-checked="true"'), "当前选中权限必须声明 aria-checked=true");
  } finally {
    delete globalThis.__EQUAXIS_PERM_TEST_STATE__;
  }

  const permMenuSrc = fs.readFileSync(path.join(composerDir, "ComposerPermissionMenu.tsx"), "utf8");
  assert.match(permMenuSrc, /useMenuNavigation\s*\(\s*menuRef\s*,\s*open\s*,/, "ComposerPermissionMenu 必须接入 useMenuNavigation 管理焦点/方向键/Esc 归还");
  const composerSrc = fs.readFileSync(composerBoxPath, "utf8");
  assert.match(composerSrc, /<ComposerPermissionButton permissionMode=\{activePermissionMode\} isOpen=\{openMenu === "perm"\}/);
  assert.match(composerSrc, /<ComposerModelButton sessionId=\{targetDraftSessionArg\} isOpen=\{openMenu === "model"\}/);
});
