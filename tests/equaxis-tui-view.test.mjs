import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { visibleLength } from "../src/cli-terminal.mjs";
import {
  EQUAXIS_WORKING_FRAMES,
  filterHumanExtensionStatuses,
  formatTuiDirectory,
  renderEquaxisFooterLines,
  renderEquaxisHeaderLines,
  renderEquaxisHelpOverlayLines,
  renderOnboardingWidgetLines,
  resolveCliThemeArgs
} from "../src/tui/equaxis-tui-view.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("equaxis-twilight and equaxis-celadon themes cover every color/export key from Pi 1.3.0 schema", () => {
  const darkRef = JSON.parse(
    fs.readFileSync(
      path.join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "modes", "interactive", "theme", "dark.json"),
      "utf8"
    )
  );
  const twilight = JSON.parse(fs.readFileSync(path.join(repoRoot, ".pi", "themes", "equaxis-twilight.json"), "utf8"));
  const celadon = JSON.parse(fs.readFileSync(path.join(repoRoot, ".pi", "themes", "equaxis-celadon.json"), "utf8"));

  assert.equal(twilight.appearance, "dark");
  assert.equal(celadon.appearance, "light");

  for (const theme of [twilight, celadon]) {
    assert.equal(theme.$schema, darkRef.$schema);
    for (const colorKey of Object.keys(darkRef.colors)) {
      assert.ok(colorKey in theme.colors, `${theme.name} missing colors.${colorKey}`);
    }
    for (const exportKey of Object.keys(darkRef.export)) {
      assert.ok(exportKey in theme.export, `${theme.name} missing export.${exportKey}`);
    }
  }
});

test("equaxis-tui-view renders responsive headers/footers within width bounds and strips protocol JSON", () => {
  assert.ok(EQUAXIS_WORKING_FRAMES.length >= 4);
  const fakeHome = process.platform === "win32" ? "C:\\Users\\DemoUser" : "/home/demouser";
  const nestedCwd = path.join(fakeHome, "项目", "equaxis-app");
  assert.equal(formatTuiDirectory(fakeHome, fakeHome), "~");
  assert.equal(formatTuiDirectory(nestedCwd, fakeHome), "~/项目/equaxis-app");

  const wide = renderEquaxisHeaderLines({
    width: 90,
    cwd: nestedCwd,
    homeDir: fakeHome,
    gitBranch: "feat/tui",
    modelLabel: "deepseek/deepseek-chat",
    thinkingLevel: "high",
    permissionMode: "enforce",
    profile: "standard",
    version: "1.0.0"
  });
  assert.equal(wide.length, 3);
  for (const line of wide) {
    assert.ok(visibleLength(line) <= 90, `wide header line overflow: ${line}`);
  }

  const narrow = renderEquaxisHeaderLines({
    width: 56,
    cwd: nestedCwd,
    homeDir: fakeHome,
    gitBranch: "main"
  });
  assert.equal(narrow.length, 2);
  for (const line of narrow) {
    assert.ok(visibleLength(line) <= 56, `narrow header line overflow: ${line}`);
  }

  const statuses = new Map([
    ["equaxis.event", 'equaxis.event:v1:{"type":"approval"}'],
    ["equaxis-raw-json", '{"internal":true}'],
    ["harness-flow", "harness ready"]
  ]);
  const clean = filterHumanExtensionStatuses(statuses);
  assert.deepEqual(clean, ["harness ready"]);

  const footer = renderEquaxisFooterLines({
    width: 84,
    cwd: nestedCwd,
    homeDir: fakeHome,
    gitBranch: "feat/tui",
    modelLabel: "openai/gpt-5",
    contextPercent: 18.4,
    contextWindow: 128000,
    costUsd: 0.012,
    statuses,
    permissionMode: "enforce"
  });
  assert.equal(footer.length, 2);
  assert.doesNotMatch(footer.join("\n"), /equaxis\.event:v1/);
  assert.doesNotMatch(footer.join("\n"), /internal/);
  assert.match(footer.join("\n"), /harness ready/);
  for (const line of footer) {
    assert.ok(visibleLength(line) <= 84);
  }

  assert.equal(renderOnboardingWidgetLines({ width: 80, hasCredentials: true }), undefined);
  const onboarding = renderOnboardingWidgetLines({ width: 70, hasCredentials: false });
  assert.ok(Array.isArray(onboarding) && onboarding.length === 2);
  assert.match(onboarding.join("\n"), /\/login/);

  const helpOverlay = renderEquaxisHelpOverlayLines({ width: 64 });
  assert.ok(helpOverlay.length > 5);
  for (const line of helpOverlay) {
    assert.ok(visibleLength(line) <= 64);
  }
});

test("harness-panel defaults to hidden, dashboard-command invalidates on offset, and standard profile boots cleanly in RPC", async () => {
  const panelSrc = fs.readFileSync(path.join(repoRoot, ".pi", "extensions", "harness-panel.ts"), "utf8");
  assert.match(panelSrc, /let visible = false;/);

  const dashSrc = fs.readFileSync(path.join(repoRoot, ".pi", "extensions", "dashboard-command.ts"), "utf8");
  assert.match(dashSrc, /this\.cachedOffset === this\.offset/);

  const settingsSrc = fs.readFileSync(path.join(repoRoot, ".pi", "extensions", "settings-panel.ts"), "utf8");
  assert.doesNotMatch(settingsSrc, /spawnSync/);
  assert.match(settingsSrc, /overlay:\s*true/);

  // Verify standard profile (which loads equaxis-tui + settings-panel) produces pure JSON in RPC mode
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-tui-rpc-"));
  const home = path.join(sandbox, "home");
  fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
  try {
    const child = spawn(
      process.execPath,
      [path.join(repoRoot, "scripts", "equaxis.mjs"), "--mode", "rpc", "--profile", "standard", "--no-session"],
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

test("resolveCliThemeArgs injects equaxis-twilight at frame-0 only for interactive TUI launches and respects overrides", () => {
  const expectedThemesDir = path.join(repoRoot, ".pi", "themes");
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-cli-theme-args-"));

  try {
    // 1. 无 settings.json 或默认为 dark 时注入 equaxis-twilight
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
      ["--theme", expectedThemesDir, "--use-theme", "equaxis-twilight"]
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
      ["--theme", expectedThemesDir, "--use-theme", "equaxis-twilight"]
    );

    // 2. EQUAXIS_THEME=celadon / light 映射至 equaxis-celadon
    for (const alias of ["celadon", "equaxis-celadon", "light"]) {
      assert.deepEqual(
        resolveCliThemeArgs({
          runtimeRoot: repoRoot,
          cliArgs: [],
          loadsEquaxisTui: true,
          isStructuredLaunch: false,
          env: { EQUAXIS_THEME: alias },
          agentDir: darkAgentDir
        }),
        ["--theme", expectedThemesDir, "--use-theme", "equaxis-celadon"]
      );
    }

    // 3. 显式传入 --use-theme 或 --use-theme=... 时不重复注入
    assert.deepEqual(
      resolveCliThemeArgs({
        runtimeRoot: repoRoot,
        cliArgs: ["--use-theme", "custom"],
        loadsEquaxisTui: true,
        isStructuredLaunch: false,
        env: { EQUAXIS_THEME: "celadon" },
        agentDir: freshAgentDir
      }),
      ["--theme", expectedThemesDir]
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
      ["--theme", expectedThemesDir]
    );

    // 4. 用户在 settings.json 中已显式保存非默认主题时不覆盖
    const customAgentDir = path.join(sandbox, "custom-agent");
    fs.mkdirSync(customAgentDir, { recursive: true });
    fs.writeFileSync(path.join(customAgentDir, "settings.json"), JSON.stringify({ theme: "nord" }), "utf8");
    assert.deepEqual(
      resolveCliThemeArgs({
        runtimeRoot: repoRoot,
        cliArgs: [],
        loadsEquaxisTui: true,
        isStructuredLaunch: false,
        env: {},
        agentDir: customAgentDir
      }),
      ["--theme", expectedThemesDir]
    );

    // 5. 结构化启动、非 TUI profile、--no-themes 以及缺少 .pi/themes 目录均返回空数组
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
