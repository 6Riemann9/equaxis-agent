import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { visibleLength } from "../src/cli-terminal.mjs";
import { CURSOR_MARKER } from "@earendil-works/pi-tui";
import { stripAnsi } from "../src/cli-terminal.mjs";
import {
  WORKBENCH_COMMAND_ENTRIES,
  buildCommandPaletteItems,
  executePaletteSelection,
  filterCommandPaletteItems,
  renderCommandPaletteLines
} from "../src/tui/command-palette.mjs";
import {
  EQUAXIS_WORKING_FRAMES,
  filterFooterAmbientStatuses,
  filterHumanExtensionStatuses,
  formatTuiDirectory,
  listThemeJsonFiles,
  renderEquaxisFooterLines,
  renderEquaxisHeaderLines,
  renderEquaxisHelpOverlayLines,
  renderOnboardingWidgetLines,
  resolveCliThemeArgs,
  visibleTuiWidth
} from "../src/tui/equaxis-tui-view.mjs";
import { EQUAXIS_BUILTIN_THEMES } from "../src/tui/equaxis-tui-themes.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("all six Equaxis TUI themes cover every color/export key from Pi 1.8.0 schema without unknown keys", () => {
  const darkRef = JSON.parse(
    fs.readFileSync(
      path.join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "modes", "interactive", "theme", "dark.json"),
      "utf8"
    )
  );
  const darkColorKeys = new Set(Object.keys(darkRef.colors));
  const darkExportKeys = new Set(Object.keys(darkRef.export));

  assert.equal(EQUAXIS_BUILTIN_THEMES.length, 6);
  for (const meta of EQUAXIS_BUILTIN_THEMES) {
    const themePath = path.join(repoRoot, ".pi", "themes", `${meta.id}.json`);
    assert.ok(fs.existsSync(themePath), `missing theme file ${themePath}`);
    const theme = JSON.parse(fs.readFileSync(themePath, "utf8"));
    assert.equal(theme.name, meta.id);
    assert.equal(theme.appearance, meta.appearance);
    assert.equal(theme.$schema, darkRef.$schema);

    for (const colorKey of darkColorKeys) {
      assert.ok(colorKey in theme.colors, `${theme.name} missing colors.${colorKey}`);
    }
    for (const key of Object.keys(theme.colors)) {
      assert.ok(darkColorKeys.has(key), `${theme.name} has unknown colors.${key}`);
    }
    for (const exportKey of darkExportKeys) {
      assert.ok(exportKey in theme.export, `${theme.name} missing export.${exportKey}`);
    }
    for (const key of Object.keys(theme.export)) {
      assert.ok(darkExportKeys.has(key), `${theme.name} has unknown export.${key}`);
    }

    // 确认已去除实心工具块脏背景（设为终端通透默认 ""）
    assert.equal(theme.colors.toolPendingBg, "");
    assert.equal(theme.colors.toolSuccessBg, "");
    assert.equal(theme.colors.toolErrorBg, "");
    assert.equal(theme.colors.customMessageBg, "");
  }
});

test("equaxis-tui-view renders official quad emblem + 3D shadow headers and minimal/narrow fallbacks within width bounds", () => {
  assert.ok(EQUAXIS_WORKING_FRAMES.length >= 4);
  const fakeHome = process.platform === "win32" ? "C:\\Users\\DemoUser" : "/home/demouser";
  const nestedCwd = path.join(fakeHome, "项目", "equaxis-app");
  assert.equal(formatTuiDirectory(fakeHome, fakeHome), "~");
  assert.equal(formatTuiDirectory(nestedCwd, fakeHome), "~/项目/equaxis-app");

  // 宽屏默认方案 3 旗舰官方图标 + 3D 阴影大字（9 行）
  const wide = renderEquaxisHeaderLines({
    width: 96,
    cwd: nestedCwd,
    homeDir: fakeHome,
    gitBranch: "feat/tui",
    gitStats: { staged: 2, modified: 1, untracked: 3 },
    modelLabel: "deepseek/deepseek-chat",
    thinkingLevel: "high",
    permissionMode: "enforce",
    sandboxTier: "os-sandbox",
    profile: "standard",
    version: "1.0.0",
    style: "rounded"
  });
  assert.equal(wide.length, 9);
  assert.match(wide.join("\n"), /▗▄███▙▄▖/);
  assert.match(wide.join("\n"), /███████╗/);
  assert.match(wide.join("\n"), /E Q U A X I S/);
  assert.doesNotMatch(wide.join("\n"), /◇─◈─◇/);
  assert.doesNotMatch(wide[0], /^╭─/);
  for (const line of wide) {
    assert.ok(visibleLength(line) <= 96, `wide header line overflow: ${line}`);
  }

  // 80 列渲染方案 2 均衡齐高组合（8 行）
  const mid = renderEquaxisHeaderLines({
    width: 80,
    cwd: nestedCwd,
    homeDir: fakeHome,
    gitBranch: "feat/tui",
    modelLabel: "openai/gpt-5",
    style: "rounded"
  });
  assert.equal(mid.length, 8);
  assert.match(mid.join("\n"), /▗▄███▙▄/);
  assert.match(mid.join("\n"), /███████╗/);
  for (const line of mid) {
    assert.ok(visibleLength(line) <= 80, `mid header line overflow: ${line}`);
  }

  // 64 列中窄终端渲染纯 3D 阴影大字 + 元数据条（8 行）
  const mediumNarrow = renderEquaxisHeaderLines({
    width: 64,
    cwd: nestedCwd,
    homeDir: fakeHome,
    gitBranch: "feat/tui",
    modelLabel: "openai/gpt-5",
    style: "rounded"
  });
  assert.equal(mediumNarrow.length, 8);
  assert.match(mediumNarrow.join("\n"), /███████╗/);
  for (const line of mediumNarrow) {
    assert.ok(visibleLength(line) <= 64, `medium narrow header line overflow: ${line}`);
  }

  // minimal 无框横线模式（3 行，无 ◇─◈─◇）
  const minimal = renderEquaxisHeaderLines({
    width: 90,
    cwd: nestedCwd,
    homeDir: fakeHome,
    gitBranch: "feat/tui",
    style: "minimal"
  });
  assert.equal(minimal.length, 3);
  assert.doesNotMatch(minimal.join("\n"), /◇─◈─◇/);
  for (const line of minimal) {
    assert.ok(visibleLength(line) <= 90);
  }

  // 极窄屏（<56 列）回退 2 行
  const narrow = renderEquaxisHeaderLines({
    width: 50,
    cwd: nestedCwd,
    homeDir: fakeHome,
    gitBranch: "main"
  });
  assert.equal(narrow.length, 2);
  for (const line of narrow) {
    assert.ok(visibleLength(line) <= 50, `narrow header line overflow: ${line}`);
  }

  const statuses = new Map([
    ["equaxis.event", 'equaxis.event:v1:{"kind":"todo.snapshot","graph":{"items":[{"status":"completed"},{"status":"in_progress","title":"升级编辑器"}]}}'],
    ["equaxis-raw-json", '{"internal":true}'],
    ["harness-flow", "harness ready"]
  ]);
  const clean = filterHumanExtensionStatuses(statuses);
  assert.deepEqual(clean, ["harness ready"]);

  const footer = renderEquaxisFooterLines({
    width: 112,
    cwd: nestedCwd,
    homeDir: fakeHome,
    gitBranch: "feat/tui",
    gitStats: { staged: 1, modified: 2, untracked: 0 },
    modelLabel: "openai/gpt-5",
    contextPercent: 38.4,
    contextWindow: 128000,
    costUsd: 0.012,
    tokensPerSecond: 46,
    statuses,
    permissionMode: "enforce",
    sandboxTier: "os-sandbox",
    showModelInFooter: false
  });
  assert.equal(footer.length, 2);
  assert.doesNotMatch(footer.join("\n"), /equaxis\.event:v1/);
  assert.doesNotMatch(footer.join("\n"), /internal/);
  assert.match(footer.join("\n"), /harness ready/);
  assert.match(footer.join("\n"), /1\/2/);
  assert.match(footer.join("\n"), /38%/);
  assert.match(footer[1], /\^K 命令面板 · F2 设置 · \/theme · \/help/);
  for (const line of footer) {
    assert.ok(visibleLength(line) <= 112);
  }

  assert.equal(renderOnboardingWidgetLines({ width: 80, hasCredentials: true }), undefined);
  const onboarding = renderOnboardingWidgetLines({ width: 70, hasCredentials: false });
  assert.ok(Array.isArray(onboarding) && onboarding.length === 2);
  assert.match(onboarding.join("\n"), /\/login/);

  const helpOverlay = renderEquaxisHelpOverlayLines({ width: 76 });
  assert.ok(helpOverlay.length > 5);
  assert.match(helpOverlay.join("\n"), /\/equaxis-theme/);
  assert.match(helpOverlay.join("\n"), /\/equaxis-tui/);
  for (const line of helpOverlay) {
    assert.ok(visibleLength(line) <= 76);
  }
});

test("harness-panel defaults to hidden, dashboard-command invalidates on offset, and full profile boots cleanly in RPC", async () => {
  const panelSrc = fs.readFileSync(path.join(repoRoot, ".pi", "extensions", "harness-panel.ts"), "utf8");
  assert.match(panelSrc, /let visible = false;/);

  const dashSrc = fs.readFileSync(path.join(repoRoot, ".pi", "extensions", "dashboard-command.ts"), "utf8");
  assert.match(dashSrc, /this\.cachedOffset === this\.offset/);

  const settingsSrc = fs.readFileSync(path.join(repoRoot, ".pi", "extensions", "settings-panel.ts"), "utf8");
  assert.doesNotMatch(settingsSrc, /spawnSync/);
  assert.match(settingsSrc, /overlay:\s*true/);

  const tuiSrc = fs.readFileSync(path.join(repoRoot, ".pi", "extensions", "equaxis-tui.ts"), "utf8");
  assert.doesNotMatch(tuiSrc, /spawnSync/);

  // Verify full profile (which loads equaxis-tui 2.0 + settings-panel) produces pure JSON in RPC mode
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-tui-rpc-"));
  const home = path.join(sandbox, "home");
  fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
  try {
    const child = spawn(
      process.execPath,
      [path.join(repoRoot, "scripts", "equaxis.mjs"), "--mode", "rpc", "--profile", "full", "--no-session"],
      {
        cwd: repoRoot,
        env: { ...process.env, HOME: home, USERPROFILE: home, EQUAXIS_HOME: home, NO_COLOR: "1", OPENAI_API_KEY: "test-key" },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
      }
    );
    const lines = [];
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (l) => {
      if (l.trim()) lines.push(l);
    });
    child.stdin.write(`${JSON.stringify({ id: "std-rpc-1", type: "get_state" })}\n`);
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !lines.some((l) => l.includes('"std-rpc-1"')) && child.exitCode === null) {
      await new Promise((r) => setTimeout(r, 25));
    }
    child.stdin.end();
    await new Promise((resolve) => child.once("close", resolve));
    rl.close();

    assert.ok(lines.length > 0, "expected RPC JSON lines");
    for (const line of lines) {
      assert.doesNotThrow(() => JSON.parse(line), `non-JSON stdout line in RPC mode: ${line}`);
    }
    assert.ok(lines.some((l) => l.includes('"id":"std-rpc-1"') && l.includes('"success":true')));
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("resolveCliThemeArgs injects themes at frame-0, supports 6 theme aliases, and respects system/custom settings", () => {
  const expectedThemesDir = path.join(repoRoot, ".pi", "themes");
  const expectedThemeFiles = listThemeJsonFiles(expectedThemesDir);
  assert.equal(expectedThemeFiles.length, 6);
  const expectedThemeFlags = expectedThemeFiles.flatMap((filePath) => ["--theme", filePath]);
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-cli-theme-args-"));

  try {
    // 1. 无 settings.json 或默认为 dark 时注入 equaxis-twilight（或 configTheme）
    const freshAgentDir = path.join(sandbox, "fresh-agent");
    assert.deepEqual(
      resolveCliThemeArgs({
        runtimeRoot: repoRoot,
        cliArgs: [],
        loadsEquaxisTui: true,
        isStructuredLaunch: false,
        env: {},
        agentDir: freshAgentDir
      }),
      [...expectedThemeFlags, "--use-theme", "equaxis-twilight"]
    );
    assert.deepEqual(
      resolveCliThemeArgs({
        runtimeRoot: repoRoot,
        cliArgs: [],
        loadsEquaxisTui: true,
        isStructuredLaunch: false,
        env: {},
        agentDir: freshAgentDir,
        configTheme: "obsidian"
      }),
      [...expectedThemeFlags, "--use-theme", "equaxis-obsidian"]
    );

    const darkAgentDir = path.join(sandbox, "dark-agent");
    fs.mkdirSync(darkAgentDir, { recursive: true });
    fs.writeFileSync(path.join(darkAgentDir, "settings.json"), JSON.stringify({ theme: "dark" }), "utf8");
    assert.deepEqual(
      resolveCliThemeArgs({
        runtimeRoot: repoRoot,
        cliArgs: [],
        loadsEquaxisTui: true,
        isStructuredLaunch: false,
        env: {},
        agentDir: darkAgentDir
      }),
      [...expectedThemeFlags, "--use-theme", "equaxis-twilight"]
    );

    // 2. 尊重用户显式配置的 "system" 终端跟随主题，不强行覆盖
    const systemAgentDir = path.join(sandbox, "system-agent");
    fs.mkdirSync(systemAgentDir, { recursive: true });
    fs.writeFileSync(path.join(systemAgentDir, "settings.json"), JSON.stringify({ theme: "system" }), "utf8");
    assert.deepEqual(
      resolveCliThemeArgs({
        runtimeRoot: repoRoot,
        cliArgs: [],
        loadsEquaxisTui: true,
        isStructuredLaunch: false,
        env: {},
        agentDir: systemAgentDir
      }),
      expectedThemeFlags
    );

    // 3. EQUAXIS_THEME 别名映射（涵盖 6 套内置皮肤）
    const aliasExpectations = [
      ["celadon", "equaxis-celadon"],
      ["equaxis-celadon", "equaxis-celadon"],
      ["light", "equaxis-celadon"],
      ["obsidian", "equaxis-obsidian"],
      ["tokyo", "equaxis-tokyo"],
      ["nord", "equaxis-nord"],
      ["paper", "equaxis-paper"]
    ];
    for (const [alias, expectedTheme] of aliasExpectations) {
      assert.deepEqual(
        resolveCliThemeArgs({
          runtimeRoot: repoRoot,
          cliArgs: [],
          loadsEquaxisTui: true,
          isStructuredLaunch: false,
          env: { EQUAXIS_THEME: alias },
          agentDir: darkAgentDir
        }),
        [...expectedThemeFlags, "--use-theme", expectedTheme]
      );
    }

    // 4. 显式传入 --use-theme 或 --use-theme=... 时不重复注入
    assert.deepEqual(
      resolveCliThemeArgs({
        runtimeRoot: repoRoot,
        cliArgs: ["--use-theme", "custom"],
        loadsEquaxisTui: true,
        isStructuredLaunch: false,
        env: { EQUAXIS_THEME: "celadon" },
        agentDir: freshAgentDir
      }),
      expectedThemeFlags
    );
    assert.deepEqual(
      resolveCliThemeArgs({
        runtimeRoot: repoRoot,
        cliArgs: ["--use-theme=custom"],
        loadsEquaxisTui: true,
        isStructuredLaunch: false,
        env: {},
        agentDir: freshAgentDir
      }),
      expectedThemeFlags
    );

    // 5. 用户在 settings.json 中已显式保存其他非默认主题时不覆盖
    const customAgentDir = path.join(sandbox, "custom-agent");
    fs.mkdirSync(customAgentDir, { recursive: true });
    fs.writeFileSync(path.join(customAgentDir, "settings.json"), JSON.stringify({ theme: "equaxis-nord" }), "utf8");
    assert.deepEqual(
      resolveCliThemeArgs({
        runtimeRoot: repoRoot,
        cliArgs: [],
        loadsEquaxisTui: true,
        isStructuredLaunch: false,
        env: {},
        agentDir: customAgentDir
      }),
      expectedThemeFlags
    );

    // 6. 结构化启动、非 TUI profile、--no-themes 以及缺少 .pi/themes 目录均返回空数组
    assert.deepEqual(
      resolveCliThemeArgs({
        runtimeRoot: repoRoot,
        cliArgs: [],
        loadsEquaxisTui: true,
        isStructuredLaunch: true,
        env: {},
        agentDir: freshAgentDir
      }),
      []
    );
    assert.deepEqual(
      resolveCliThemeArgs({
        runtimeRoot: repoRoot,
        cliArgs: [],
        loadsEquaxisTui: false,
        isStructuredLaunch: false,
        env: {},
        agentDir: freshAgentDir
      }),
      []
    );
    assert.deepEqual(
      resolveCliThemeArgs({
        runtimeRoot: repoRoot,
        cliArgs: ["--no-themes"],
        loadsEquaxisTui: true,
        isStructuredLaunch: false,
        env: {},
        agentDir: freshAgentDir
      }),
      []
    );
    assert.deepEqual(
      resolveCliThemeArgs({
        runtimeRoot: sandbox,
        cliArgs: [],
        loadsEquaxisTui: true,
        isStructuredLaunch: false,
        env: {},
        agentDir: freshAgentDir
      }),
      []
    );
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("footer hygiene silences routine service statuses while retaining alerts, swarm accent token, and narrow hint fallbacks", () => {
  const ambientStatuses = new Map([
    ["equaxis", "Equaxis enforce · complete · blocked 0"],
    ["equaxis-codeintel", "CodeIntel ready"],
    ["equaxis-hygiene", "Hygiene active"],
    ["equaxis-memory", "6 notes · 0 wiki"],
    ["equaxis-skills", "0 skills"],
    ["equaxis-ast", "AST ready"],
    ["equaxis-prefix", "Prefix 100% stable (1200/1200 chars)"],
    ["harness-flow", "harness ready"],
    ["equaxis.event", 'equaxis.event:v1:{"kind":"todo.snapshot","graph":{"items":[{"status":"completed"},{"status":"in_progress","title":"任务"}]}}']
  ]);

  assert.deepEqual(filterFooterAmbientStatuses(ambientStatuses), ["harness ready"]);

  const quietFooter = renderEquaxisFooterLines({
    width: 112,
    cwd: repoRoot,
    contextPercent: 38,
    contextWindow: 128000,
    statuses: ambientStatuses,
    permissionMode: "enforce",
    sandboxTier: "os-sandbox"
  });
  const quietText = quietFooter.join("\n");
  assert.doesNotMatch(quietText, /CodeIntel ready|Hygiene active|0 skills|6 notes|AST ready|Prefix 100%|blocked 0/);
  assert.match(quietText, /harness ready/);
  assert.match(quietText, /1\/2/);
  assert.match(quietText, /38%/);
  assert.match(quietFooter[1], /\^K 命令面板 · F2 设置 · \/theme · \/help/);

  // 明确异常或阻塞 > 0 时必须保留露出，且 Swarm working 不传非法 "info" token
  const seenTokens = [];
  const spyTheme = {
    fg: (tok, text) => {
      seenTokens.push(tok);
      return String(text);
    },
    bold: (text) => String(text)
  };
  const alertStatuses = new Map([
    ["equaxis", "Equaxis enforce · complete · blocked 2"],
    ["equaxis-codeintel", "CodeIntel error: lsp exited"],
    ["equaxis-hygiene", "Hygiene paused (warn)"],
    ["equaxis-skills", "0 skills"],
    ["equaxis.event", 'equaxis.event:v1:{"kind":"swarm.update","workers":[{"state":"working"}]}']
  ]);
  const alertFiltered = filterFooterAmbientStatuses(alertStatuses, { theme: spyTheme });
  assert.equal(alertFiltered.length, 3);
  assert.match(alertFiltered.join(" | "), /blocked 2/);
  assert.match(alertFiltered.join(" | "), /CodeIntel error/);
  assert.match(alertFiltered.join(" | "), /Hygiene paused/);

  const alertFooter = renderEquaxisFooterLines({
    width: 110,
    cwd: repoRoot,
    statuses: alertStatuses,
    permissionMode: "enforce",
    theme: spyTheme
  });
  assert.match(alertFooter[1], /blocked 2/);
  assert.match(alertFooter[1], /swarm:1/);
  assert.equal(seenTokens.includes("info"), false, "renderEquaxisFooterLines 不得向 theme.fg 传入非法 info 令牌");
  assert.ok(seenTokens.includes("accent"));

  // 窄屏候选项降级且绝不越界
  for (const w of [74, 52, 34]) {
    const narrow = renderEquaxisFooterLines({
      width: w,
      cwd: repoRoot,
      statuses: ambientStatuses,
      permissionMode: "enforce",
      sandboxTier: "os-sandbox"
    });
    for (const line of narrow) {
      assert.ok(visibleLength(line) <= w, `width=${w} footer overflow: ${line}`);
    }
  }
});

test("command palette aggregates workbench entries, deduplicates aliases, filters safely, and renders within width on Pi Theme", async () => {
  assert.equal(WORKBENCH_COMMAND_ENTRIES.length, 11);
  const dynamicCmds = [
    { name: "config", description: "Equaxis settings", source: "extension" },
    { name: "equaxis-settings", description: "Old settings", source: "extension" },
    { name: "equaxis-theme", description: "Old theme", source: "extension" },
    { name: "theme", description: "Theme", source: "extension" },
    { name: "tui", description: "TUI", source: "extension" },
    { name: "swarm", description: "Swarm", source: "extension" },
    { name: "memory", description: "Memory", source: "extension" },
    { name: "memory-search", description: "Search", source: "extension" },
    { name: "tasks", description: "Tasks", source: "extension" },
    { name: "dashboard", description: "Dashboard", source: "extension" },
    { name: "mode", description: "Mode", source: "extension" },
    { name: "skills", description: "Skills", source: "extension" },
    { name: "equaxis-trace", description: "Legacy trace", source: "extension" },
    { name: "skill:tdd-workflow", description: "TDD skill", source: "skill" }
  ];

  const items = buildCommandPaletteItems(dynamicCmds);
  const cmdNames = items.map((i) => i.command);
  for (const expected of ["/config", "/models", "/theme", "/tui", "/customize", "/mode", "/swarm", "/memory", "/tasks", "/dashboard", "/hotkeys"]) {
    assert.ok(cmdNames.includes(expected), `命令面板缺少核心入口 ${expected}`);
  }
  assert.equal(cmdNames.includes("/equaxis-theme"), false);
  assert.equal(cmdNames.includes("/equaxis-settings"), false);
  assert.ok(cmdNames.indexOf("/equaxis-trace") > cmdNames.indexOf("/hotkeys"));
  assert.ok(cmdNames.indexOf("/skill:tdd-workflow") > cmdNames.indexOf("/hotkeys"));

  assert.equal(filterCommandPaletteItems(items, "蜂巢")[0]?.command, "/swarm");
  assert.equal(filterCommandPaletteItems(items, "theme")[0]?.command, "/theme");

  const { Theme } = await import("@earendil-works/pi-coding-agent");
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

  const rendered = renderCommandPaletteLines({
    items,
    selectedIndex: 0,
    query: "",
    inputLines: [`⌕ ${CURSOR_MARKER}\x1b[7m \x1b[27m 输入检索…`],
    width: 76,
    theme: realTheme
  });
  assert.ok(rendered.join("\n").includes(CURSOR_MARKER));
  assert.match(stripAnsi(rendered.join("\n")), /▎.*设置中心/);
  for (const line of rendered) {
    assert.ok(visibleTuiWidth(line) <= 76, `command palette line overflow: ${line}`);
  }

  const calls = [];
  const mockCtx = { ui: { setEditorText: (txt) => calls.push(["editor", txt]), notify: (msg, level) => calls.push(["notify", level, msg]) } };
  const mockPi = {
    getCommands: () => [{ name: "equaxis-settings", source: "extension" }, { name: "memory-search", source: "extension" }],
    sendUserMessage: (msg) => calls.push(["send", msg])
  };
  await executePaletteSelection({ action: "run", item: items.find((i) => i.id === "config"), ctx: mockCtx, pi: mockPi, activeEditor: { onSubmit: async (txt) => calls.push(["submit", txt]) } });
  assert.deepEqual(calls[0], ["submit", "/equaxis-settings"]);

  calls.length = 0;
  await executePaletteSelection({ action: "run", item: items.find((i) => i.id === "swarm"), ctx: mockCtx, pi: mockPi });
  assert.equal(calls[0]?.[0], "notify");
  assert.equal(calls.some((c) => c[0] === "send"), false);

  calls.length = 0;
  await executePaletteSelection({ action: "run", item: items.find((i) => i.primaryName === "memory-search"), ctx: mockCtx, pi: mockPi });
  assert.deepEqual(calls[0], ["editor", "/memory-search "]);
});

test("TUI 2.0 Batch 2: OKLCH 3-brand theme parity, narrow terminal (28-40 cols) zero overflow, and 7-mode/7-slot copy", async () => {
  const { renderThemePickerOverlayLines } = await import("../src/tui/equaxis-tui-themes.mjs");
  const { renderTuiQuickOverlayLines } = await import("../src/tui/command-palette.mjs");
  const { renderCheckpointPanelLines } = await import("../src/tui/checkpoint-panel.mjs");
  const { renderMemoryPanelLines } = await import("../src/tui/memory-panel.mjs");
  const { renderSwarmPanelLines } = await import("../src/tui/swarm-panel.mjs");
  const { renderSessionSearchPanelLines } = await import("../src/tui/session-search-panel.mjs");
  const { renderExportOverlayLines, renderSessionHtml } = await import("../src/tui/session-export.mjs");
  const { createSettingsCenter, loadSettingsCenterState } = await import("../src/tui/settings-center.mjs");
  const { createModelsCenterComponent } = await import("../src/tui/models-center.mjs");
  const { createCustomizeCenterComponent } = await import("../src/tui/customize-center.mjs");
  const { SLASH_ZH_DESC_MAP } = await import("../src/tui/footer-hygiene.mjs");

  // 1) OKLCH 三品牌色盘严格对齐 Desktop (#7BD1BE / #286383 / #9D4219)
  const expectedAccents = {
    "equaxis-obsidian": { bg: "#181C1C", accent: "#7BD1BE" },
    "equaxis-celadon": { bg: "#F2F7F9", accent: "#286383" },
    "equaxis-paper": { bg: "#F7F5EF", accent: "#9D4219" }
  };
  for (const [id, exp] of Object.entries(expectedAccents)) {
    const meta = EQUAXIS_BUILTIN_THEMES.find((t) => t.id === id);
    assert.ok(meta, `missing theme meta ${id}`);
    assert.equal(meta.swatches[0].toUpperCase(), exp.bg, `${id} swatch[0] bg drift`);
    assert.equal(meta.swatches[1].toUpperCase(), exp.accent, `${id} swatch[1] accent drift`);
    const rawTheme = JSON.parse(fs.readFileSync(path.join(repoRoot, ".pi", "themes", `${id}.json`), "utf8"));
    assert.equal(rawTheme.vars.accent.toUpperCase(), exp.accent, `.pi/themes/${id}.json accent drift`);
  }
  const htmlExport = renderSessionHtml({ session: { id: "s1", name: "Demo", cwd: repoRoot }, messages: [], redactionCount: 0 });
  assert.match(htmlExport, /--accent:#7bd1be/i);
  assert.doesNotMatch(htmlExport, /#7dcfb6/i);

  // 2) 窄终端（28 / 34 / 40 列）下全部 TUI 浮层严格不超宽（visibleTuiWidth <= width）
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-tui-narrow-"));
  const prevEqxHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = path.join(sandbox, "home");
  try {
    const settingsState = loadSettingsCenterState(sandbox, {
      globalConfigPath: path.join(sandbox, "home", ".equaxis", "config.json"),
      agentDir: path.join(sandbox, "home", ".equaxis", "agent")
    });
    const settingsComp = createSettingsCenter({
      cwd: sandbox,
      equaxisLayers: settingsState.equaxisLayers,
      piSettingsLayers: settingsState.piSettingsLayers,
      done() {},
      requestRender() {}
    });
    const modelsComp = createModelsCenterComponent({
      ctx: { cwd: sandbox, ui: {} },
      pi: {},
      tui: { requestRender() {} },
      done() {},
      options: { cwd: sandbox, homeDir: path.join(sandbox, "home"), agentDir: path.join(sandbox, "home", ".equaxis", "agent"), env: {} }
    });
    const custComp = createCustomizeCenterComponent({
      ctx: { cwd: sandbox, ui: {} },
      pi: {},
      tui: { requestRender() {} },
      done() {},
      options: { cwd: sandbox, homeDir: path.join(sandbox, "home") }
    });
    const paletteItems = buildCommandPaletteItems([]);

    for (const w of [28, 34, 40, 76]) {
      const ansiTheme = {
        fg: (_token, text) => `\x1b[36m${text}\x1b[0m`,
        bold: (text) => `\x1b[1m${text}\x1b[22m`
      };
      for (const [variant, lines] of [
        ["plain", renderThemePickerOverlayLines({ width: w })],
        ["ansi", renderThemePickerOverlayLines({ width: w, theme: ansiTheme })]
      ]) {
        const top = stripAnsi(lines[0]);
        const bottom = stripAnsi(lines[lines.length - 1]);
        assert.equal(visibleTuiWidth(top), w, `theme-picker(${variant}) top width mismatch at ${w}: ${JSON.stringify(top)}`);
        assert.ok(top.endsWith("╮") && !top.endsWith("╮ "), `theme-picker(${variant}) top border misaligned at ${w}: ${JSON.stringify(top)}`);
        assert.equal(visibleTuiWidth(bottom), w, `theme-picker(${variant}) bottom width mismatch at ${w}`);
        assert.ok(bottom.endsWith("╯"), `theme-picker(${variant}) bottom border misaligned at ${w}: ${JSON.stringify(bottom)}`);
      }
    }

    for (const w of [28, 34, 40]) {
      const checks = [
        ["help", renderEquaxisHelpOverlayLines({ width: w })],
        ["theme-picker", renderThemePickerOverlayLines({ width: w })],
        ["command-palette", renderCommandPaletteLines({ items: paletteItems, width: w })],
        ["tui-quick", renderTuiQuickOverlayLines({ width: w })],
        ["checkpoint", renderCheckpointPanelLines({ width: w }).lines],
        ["memory", renderMemoryPanelLines({ width: w }).lines],
        ["swarm", renderSwarmPanelLines({ width: w }).lines],
        ["session-search", renderSessionSearchPanelLines({ width: w }).lines],
        ["export", renderExportOverlayLines({ width: w })],
        ["settings-center", settingsComp.render(w)],
        ["models-center", modelsComp.render(w)],
        ["customize-center", custComp.render(w)]
      ];
      for (const [name, lines] of checks) {
        assert.ok(lines.length >= 3, `${name} at width=${w} rendered too few lines`);
        for (const line of lines) {
          assert.ok(
            visibleTuiWidth(line) <= w,
            `${name} overflow at width=${w} (actual=${visibleTuiWidth(line)}): ${stripAnsi(line)}`
          );
        }
      }
    }
  } finally {
    if (prevEqxHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevEqxHome;
    fs.rmSync(sandbox, { recursive: true, force: true });
  }

  // 3) 域术语文案与 7 档权限 / 7 大模型槽位一致
  assert.match(SLASH_ZH_DESC_MAP.models, /7 大功能槽位/);
  assert.match(SLASH_ZH_DESC_MAP.mode, /7 档/);
  assert.match(WORKBENCH_COMMAND_ENTRIES.find((e) => e.id === "mode")?.descriptionZh ?? "", /7 档/);
  const helpText = stripAnsi(renderEquaxisHelpOverlayLines({ width: 78 }).join("\n"));
  assert.match(helpText, /7 槽位/);
  assert.match(helpText, /7 档权限/);
});
