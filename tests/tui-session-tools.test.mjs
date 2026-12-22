import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-tui-sess-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import { pathToFileURL } from "node:url";
import { Theme } from "@earendil-works/pi-coding-agent";
import { getKeybindings } from "@earendil-works/pi-tui";
import { createTurnCheckpoint } from "../src/checkpoint-manager.mjs";
import { getLazyServiceByName } from "../src/lazy-lifecycle.mjs";
import { buildCommandPaletteItems, executePaletteSelection } from "../src/tui/command-palette.mjs";
import {
  CheckpointOverlayPanel,
  handleRewindCommand,
  loadRewindTimeline,
  previewCheckpointDiff,
  renderCheckpointPanelLines
} from "../src/tui/checkpoint-panel.mjs";
import { renderEquaxisHelpOverlayLines, visibleTuiWidth } from "../src/tui/equaxis-tui-view.mjs";
import {
  exportSession,
  handleExportCommand,
  renderExportOverlayLines
} from "../src/tui/session-export.mjs";
import {
  SessionSearchOverlayPanel,
  handleSearchCommand,
  renderSessionSearchPanelLines,
  searchSessions,
  syncJsonlSessionsToSqlite
} from "../src/tui/session-search-panel.mjs";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");

function makeSandbox(t, prefix = "equaxis-m15-tools-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cwd = path.join(root, "workspace");
  const sessionsDir = path.join(root, "sessions");
  const homeDir = path.join(root, "home");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".pi", "agent"), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return { root, cwd, sessionsDir, homeDir };
}

function loadStrictPiTheme(themeFile = "equaxis-obsidian.json") {
  const rawTheme = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, ".pi", "themes", themeFile), "utf8"));
  const resolveVar = (val, vars, seen = new Set()) => {
    if (typeof val === "number" || val === "" || val.startsWith("#") || /^ok(lch|hsl)\(/i.test(val)) return val;
    if (seen.has(val)) return val;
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
  return new Theme(fg, bg, "truecolor", { name: rawTheme.name, appearance: rawTheme.appearance });
}

test("/rewind：检查点时间线、脱敏 Diff 预览、dryRun 确认回滚、窄终端适配与非 TUI 回退", async (t) => {
  const { cwd } = makeSandbox(t);
  const targetFile = path.join(cwd, "app.mjs");
  fs.writeFileSync(targetFile, "export const version = 1;\n", "utf8");

  const fallbackOpts = { forceFallback: true };
  const snap = await createTurnCheckpoint({ cwd, label: "修改 app.mjs 前快照" }, fallbackOpts);
  assert.ok(snap.id);

  // 修改文件并注入敏感凭据，验证 Diff 预览也会脱敏
  fs.writeFileSync(targetFile, 'export const version = 2;\nexport const k = "sk-proj-secret1234567890abcdef";\n', "utf8");

  const timeline = await loadRewindTimeline({ cwd, runtimeOpts: fallbackOpts });
  assert.equal(timeline.checkpoints.length, 1);
  assert.equal(timeline.checkpoints[0].id, snap.id);

  const diff = await previewCheckpointDiff({ cwd, id: snap.id, backend: timeline.checkpoints[0].backend, runtimeOpts: fallbackOpts });
  assert.equal(diff.files.length, 1);
  assert.equal(diff.files[0].path, "app.mjs");
  assert.ok(!diff.unifiedDiff.includes("sk-proj-secret1234567890abcdef"), "Diff 预览必须脱敏密钥");
  assert.match(diff.unifiedDiff, /\[REDACTED\]/);

  // 真实 Pi 1.8.0 Theme 下验证 68 / 72 / 80 / 96 列零越界渲染
  const theme = loadStrictPiTheme("equaxis-obsidian.json");
  for (const width of [68, 72, 80, 96]) {
    const { lines } = renderCheckpointPanelLines({
      checkpoints: timeline.checkpoints,
      selectedIndex: 0,
      diffState: { loading: false, data: diff },
      confirmState: { id: snap.id, restoredFiles: ["app.mjs"], deletedFiles: [] },
      width,
      theme
    });
    assert.ok(lines.length >= 8);
    for (const line of lines) {
      assert.ok(visibleTuiWidth(line) <= width, `checkpoint-panel width=${width} 超宽: ${line}`);
    }
  }

  // 交互面板：Enter 触发 dryRun 确认态 -> n 取消不改盘 -> Enter + y 确认执行恢复
  let closed = false;
  const panel = new CheckpointOverlayPanel({
    cwd,
    checkpoints: timeline.checkpoints,
    diffsById: { [snap.id]: diff },
    runtimeOpts: fallbackOpts,
    theme,
    done: () => { closed = true; },
    requestRender: () => {}
  });
  panel.handleInput("\r");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(panel.confirmState?.id, snap.id);
  assert.match(fs.readFileSync(targetFile, "utf8"), /version = 2/);

  panel.handleInput("n");
  assert.equal(panel.confirmState, null);
  assert.match(fs.readFileSync(targetFile, "utf8"), /version = 2/);

  await panel.beginRewindConfirm();
  fs.writeFileSync(targetFile, "version = 2.1");
  await panel.confirmRewind();
  assert.equal(panel.feedback.tone, "error");
  assert.match(panel.feedback.text, /重新预览/);
  assert.equal(fs.readFileSync(targetFile, "utf8"), "version = 2.1");

  panel.handleInput("\r");
  await new Promise((r) => setTimeout(r, 30));
  panel.handleInput("y");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(fs.readFileSync(targetFile, "utf8"), "export const version = 1;\n");
  panel.handleInput("q");
  assert.equal(closed, true);

  // 非 TUI 回退：list / diff / --dry-run / 无 --yes 拦截 / --yes 恢复
  fs.writeFileSync(targetFile, "export const version = 3;\n", "utf8");
  const notes = [];
  const printCtx = { cwd, mode: "print", hasUI: false, ui: { notify: (msg, level) => notes.push({ msg, level }) } };
  await handleRewindCommand("list", printCtx, { runtimeOpts: fallbackOpts });
  assert.match(notes.at(-1).msg, /检查点时间线/);

  await handleRewindCommand(`diff ${snap.id}`, printCtx, { runtimeOpts: fallbackOpts });
  assert.match(notes.at(-1).msg, /app\.mjs/);

  await handleRewindCommand(`${snap.id} --dry-run`, printCtx, { runtimeOpts: fallbackOpts });
  assert.match(notes.at(-1).msg, /Dry-Run/);
  assert.match(fs.readFileSync(targetFile, "utf8"), /version = 3/);

  await handleRewindCommand(`${snap.id}`, printCtx, { runtimeOpts: fallbackOpts });
  assert.match(notes.at(-1).msg, /--yes/);
  assert.match(fs.readFileSync(targetFile, "utf8"), /version = 3/);

  await handleRewindCommand(`${snap.id} --yes`, printCtx, { runtimeOpts: fallbackOpts });
  assert.match(notes.at(-1).msg, /已完成回滚/);
  assert.equal(fs.readFileSync(targetFile, "utf8"), "export const version = 1;\n");
});

test("/search：SQLite FTS5 与 JSONL 安全扫描检索、防 symlink 越界、片段脱敏与窄终端适配", async (t) => {
  const { root, cwd, sessionsDir } = makeSandbox(t);
  const otherDir = path.join(root, "other-repo");
  fs.mkdirSync(otherDir, { recursive: true });

  const s1Path = path.join(sessionsDir, "s1.jsonl");
  const s2Path = path.join(sessionsDir, "s2.jsonl");
  const secretToken = "sk-search-leak-001122334455";
  fs.writeFileSync(
    s1Path,
    [
      JSON.stringify({ type: "session", version: 3, id: "sess-alpha-001", timestamp: "2026-12-01T10:00:00.000Z", cwd }),
      JSON.stringify({ type: "session_info", name: "修复认证中间件" }),
      JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "排查 gateway 超时并脱敏凭据", timestamp: 1764583200000 } }),
      "{corrupt json line should be skipped safely",
      JSON.stringify({ type: "message", id: "m2", message: { role: "assistant", content: `已定位 gateway 超时原因，示例 key ${secretToken}`, timestamp: 1764583260000 } })
    ].join("\n") + "\n",
    "utf8"
  );
  fs.writeFileSync(
    s2Path,
    [
      JSON.stringify({ type: "session", version: 3, id: "sess-beta-002", timestamp: "2026-12-02T10:00:00.000Z", cwd: otherDir }),
      JSON.stringify({ type: "message", id: "m3", message: { role: "user", content: "优化桌面端渲染性能", timestamp: 1764669600000 } })
    ].join("\n") + "\n",
    "utf8"
  );

  // 构造越界符号链接目录，验证检索绝不穿透读取
  const outsideDir = path.join(root, "outside-sessions");
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(
    path.join(outsideDir, "evil.jsonl"),
    [
      JSON.stringify({ type: "session", version: 3, id: "sess-evil", timestamp: "2026-12-03T10:00:00.000Z", cwd }),
      JSON.stringify({ type: "message", id: "m4", message: { role: "user", content: "forbidden_symlink_payload_gateway", timestamp: 1764756000000 } })
    ].join("\n") + "\n",
    "utf8"
  );
  fs.symlinkSync(outsideDir, path.join(sessionsDir, "escape-link"), process.platform === "win32" ? "junction" : "dir");

  // 1) JSONL 安全扫描降级路径
  const jsonlRes = searchSessions({ query: "gateway", cwd, sessionsRootDir: sessionsDir, forceJsonlFallback: true });
  assert.equal(jsonlRes.backend, "jsonl-scan");
  assert.equal(jsonlRes.results.length, 1);
  assert.equal(jsonlRes.results[0].id, "sess-alpha-001");
  assert.ok(!jsonlRes.results[0].snippet.includes(secretToken), "检索摘要严禁明文泄露 sk- 密钥");
  assert.ok(!jsonlRes.results.some((r) => r.id === "sess-evil"), "越界符号链接目录会话绝不能被扫描");

  // 2) SQLite FTS5 trigram 同步与检索路径
  const dbPath = path.join(root, "session-index.sqlite");
  const syncRes = syncJsonlSessionsToSqlite({ dbPath, sessionsRootDir: sessionsDir });
  if (syncRes.ok) {
    assert.equal(syncRes.synced, 2);
    const ftsRes = searchSessions({ query: "gateway", cwd, dbPath, sessionsRootDir: sessionsDir });
    assert.equal(ftsRes.backend, "sqlite-fts5");
    assert.equal(ftsRes.results.length, 1);
    assert.equal(ftsRes.results[0].id, "sess-alpha-001");
    assert.ok(!ftsRes.results[0].snippet.includes(secretToken));

    // 按当前项目过滤应排除 otherDir 的 sess-beta-002
    const localOnly = searchSessions({ query: "", cwd, onlyCurrentCwd: true, dbPath, sessionsRootDir: sessionsDir });
    assert.equal(localOnly.results.length, 1);
    assert.equal(localOnly.results[0].id, "sess-alpha-001");
  }

  // 3) 真实 Pi 1.8.0 Theme 下 68 / 74 / 80 / 96 列渲染不超宽
  const theme = loadStrictPiTheme("equaxis-celadon.json");
  for (const width of [68, 74, 80, 96]) {
    const { lines } = renderSessionSearchPanelLines({
      results: jsonlRes.results,
      query: "gateway",
      selectedIndex: 0,
      backend: "sqlite-fts5",
      width,
      theme
    });
    assert.ok(lines.length >= 6);
    for (const line of lines) {
      assert.ok(visibleTuiWidth(line) <= width, `search-panel width=${width} 超宽: ${line}`);
    }
  }

  // 4) TUI 交互组件检索与非 TUI 回退
  let donePayload = null;
  const searchPanel = new SessionSearchOverlayPanel({
    cwd,
    searchOpts: { sessionsRootDir: sessionsDir, forceJsonlFallback: true },
    theme,
    done: (v) => { donePayload = v; },
    requestRender: () => {}
  });
  for (const ch of "gateway") searchPanel.handleInput(ch);
  assert.equal(searchPanel.results.length, 1);
  searchPanel.handleInput("\r");
  assert.equal(donePayload?.action, "open");
  assert.equal(donePayload?.session?.id, "sess-alpha-001");

  const notes = [];
  await handleSearchCommand("gateway --cwd", {
    cwd,
    mode: "print",
    hasUI: false,
    ui: { notify: (msg) => notes.push(msg) }
  }, { sessionsRootDir: sessionsDir, forceJsonlFallback: true });
  assert.match(notes[0], /修复认证中间件/);
  assert.ok(!notes[0].includes(secretToken));
});

test("/export [md|json|html]：三格式导出、全量敏感凭据强脱敏、HTML 转义与窄终端渲染", async (t) => {
  const { cwd } = makeSandbox(t);
  const secrets = [
    "sk-ant-api03-abcdef1234567890",
    "sk-proj-xyz9876543210abc",
    "sk-short99",
    "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sig123456",
    "AKIAIOSFODNN7EXAMPLE",
    "my-super-secret-token-value"
  ];
  const fakeSessionManager = {
    getSessionId: () => "sess-export-001",
    getCwd: () => cwd,
    getSessionName: () => "安全导出验证会话",
    getHeader: () => ({ type: "session", id: "sess-export-001", timestamp: "2026-12-06T08:00:00.000Z", cwd }),
    getBranch: () => [
      {
        type: "message",
        id: "e1",
        timestamp: "2026-12-06T08:01:00.000Z",
        message: {
          role: "user",
          content: `请检查 <script>alert(1)</script> 和凭据 ${secrets[0]} 与 ${secrets[2]}`,
          usage: { inputTokens: 123, outputTokens: 45, totalTokens: 168 }
        }
      },
      {
        type: "message",
        id: "e2",
        timestamp: "2026-12-06T08:02:00.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: `调用接口 Authorization: ${secrets[3]}，AWS=${secrets[4]}` },
            { type: "toolCall", id: "tc1", name: "http_probe", arguments: { apiKey: secrets[1], token: secrets[5], url: "https://bot:pass1234@api.example.com" } }
          ]
        }
      }
    ],
    getEntries: function () { return this.getBranch(); }
  };

  for (const fmt of ["md", "json", "html"]) {
    const outPath = path.join(cwd, "exports", `out.${fmt}`);
    const notes = [];
    const res = await handleExportCommand(`${fmt} ${outPath}`, {
      cwd,
      mode: "print",
      hasUI: false,
      sessionManager: fakeSessionManager,
      ui: { notify: (msg) => notes.push(msg) }
    });
    assert.equal(res.ok, true);
    assert.equal(res.format, fmt);
    assert.ok(res.redactionCount >= 5, `${fmt} 应累计多处脱敏计数`);
    assert.equal(fs.existsSync(outPath), true);

    const written = fs.readFileSync(outPath, "utf8");
    for (const sec of secrets) {
      assert.equal(written.includes(sec), false, `${fmt} 导出文件中不得出现明文凭据: ${sec}`);
    }
    assert.equal(written.includes("pass1234"), false, `${fmt} 不得泄露 URI 明文密码`);
    assert.match(written, /\[REDACTED\]/);

    if (fmt === "json") {
      const parsed = JSON.parse(written);
      assert.equal(parsed.redacted, true);
      assert.equal(parsed.entries[0].message.usage.inputTokens, 123, "inputTokens 用量计数不得被误脱敏");
    }
    if (fmt === "html") {
      assert.equal(written.includes("<script>alert(1)</script>"), false, "HTML 导出必须转义防 XSS");
      assert.match(written, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    }
    assert.match(notes[0], /已脱敏导出/);
  }

  // 验证无参 TUI 导出浮层交互与 68–80 列不超宽
  const theme = loadStrictPiTheme("equaxis-paper.json");
  for (const width of [68, 72, 80]) {
    const lines = renderExportOverlayLines({ selectedIndex: 1, messageCount: 2, redactionCount: 6, width, theme });
    assert.ok(lines.length >= 6);
    for (const line of lines) {
      assert.ok(visibleTuiWidth(line) <= width, `export-overlay width=${width} 超宽: ${line}`);
    }
  }

  const tuiNotes = [];
  const tuiRes = await handleExportCommand("", {
    cwd,
    mode: "tui",
    hasUI: true,
    sessionManager: fakeSessionManager,
    ui: {
      theme,
      notify: (msg) => tuiNotes.push(msg),
      custom: async (factory) => {
        let out;
        const comp = factory({ requestRender() {} }, theme, getKeybindings(), (val) => { out = val; });
        comp.handleInput("j"); // 选到 json
        comp.handleInput("\r");
        return out;
      }
    }
  });
  assert.equal(tuiRes.format, "json");
  assert.equal(fs.existsSync(tuiRes.filePath), true);
  assert.match(tuiNotes[0], /JSON/);
  assert.equal(exportSession({ sessionManager: fakeSessionManager, cwd, format: "md" }).redacted !== false, true);
});

test("扩展接线：settings-panel 懒加载保持 idle、equaxis-tui 拦截 /export、命令面板与帮助速查完整", async (t) => {
  const { cwd } = makeSandbox(t);
  const theme = loadStrictPiTheme("equaxis-obsidian.json");

  // 1) settings-panel 注册 /search /export /rewind 且保持 lazyDeps idle
  const { default: settingsPanelExt } = await import(pathToFileURL(path.join(REPO_ROOT, ".pi", "extensions", "settings-panel.ts")).href);
  const commands = new Map();
  const mockPi = {
    registerCommand: (name, def) => commands.set(name, def),
    registerShortcut: () => {},
    registerTool: () => {},
    on: () => {},
    events: { emit() {}, on() {} }
  };
  settingsPanelExt(mockPi);
  assert.equal(commands.has("search"), true);
  assert.equal(commands.has("export"), true);
  assert.equal(commands.has("rewind"), true);
  assert.equal(getLazyServiceByName("settings-panel", mockPi)?.snapshot().status, "idle");

  // 2) 命令面板聚合这 3 个新命令且具备中文说明
  const paletteItems = buildCommandPaletteItems(
    [...commands.entries()].map(([name, def]) => ({ name, description: def.description, source: "extension" }))
  );
  for (const cmdName of ["/search", "/export", "/rewind"]) {
    const found = paletteItems.find((item) => item.command === cmdName);
    assert.ok(found, `命令面板缺少 ${cmdName}`);
    assert.equal(found.requiresArg, false, `${cmdName} 应支持在命令面板无参直接启动`);
  }

  // 验证帮助速查卡在 68–80 列包含 /search /export /rewind 且不超宽
  for (const width of [68, 76, 80]) {
    const helpLines = renderEquaxisHelpOverlayLines({ width, theme });
    const text = helpLines.join("\n");
    assert.match(text, /\/search/);
    assert.match(text, /\/export/);
    assert.match(text, /\/rewind/);
    for (const line of helpLines) {
      assert.ok(visibleTuiWidth(line) <= width, `help overlay width=${width} 超宽: ${line}`);
    }
  }

  // 3) executePaletteSelection 优先触发 localHandlers.export，不泄露到原生默认 submit
  const called = [];
  await executePaletteSelection({
    action: "run",
    item: paletteItems.find((i) => i.command === "/export"),
    ctx: { cwd, ui: { notify() {}, setEditorText() {} } },
    pi: { getCommands: () => [{ name: "export", source: "extension" }] },
    activeEditor: { onSubmit: () => { called.push("default-submit"); } },
    localHandlers: { export: () => { called.push("equaxis-export"); } }
  });
  assert.deepEqual(called, ["equaxis-export"]);

  // 4) equaxis-tui.ts 的 EquaxisRoundedEditor 在提交 /export 时绕过原生 defaultEditor.onSubmit
  const { default: equaxisTuiExt } = await import(pathToFileURL(path.join(REPO_ROOT, ".pi", "extensions", "equaxis-tui.ts")).href);
  const tuiSessionHandlers = new Map();
  let installedEditorFactory = null;
  equaxisTuiExt({
    registerToolRenderer() {},
    registerShortcut() {},
    registerCommand() {},
    on: (ev, fn) => {
      if (!tuiSessionHandlers.has(ev)) tuiSessionHandlers.set(ev, []);
      tuiSessionHandlers.get(ev).push(fn);
    },
    events: { on() {}, emit() {} }
  });
  const tuiNotes = [];
  const fakeSm = {
    getSessionId: () => "ed-s1",
    getCwd: () => cwd,
    getEntries: () => [{ type: "message", id: "m1", message: { role: "user", content: "token sk-editor-secret-998877" } }],
    getBranch: function () { return this.getEntries(); }
  };
  const fakeTuiCtx = {
    mode: "tui",
    hasUI: true,
    cwd,
    sessionManager: fakeSm,
    ui: {
      theme,
      setTitle() {},
      setWorkingIndicator() {},
      setHeader() {},
      setFooter() {},
      setWidget() {},
      setWorkingVisible() {},
      setTheme: () => ({ success: true }),
      addAutocompleteProvider() {},
      setEditorComponent(factory) { installedEditorFactory = factory; },
      notify: (msg) => tuiNotes.push(msg)
    }
  };
  for (const fn of tuiSessionHandlers.get("session_start") ?? []) await fn({ reason: "startup" }, fakeTuiCtx);
  assert.ok(installedEditorFactory, "EquaxisRoundedEditor 应已安装");

  const editor = installedEditorFactory(
    { terminal: { rows: 28, columns: 80 }, requestRender() {} },
    { borderColor: (s) => s, selectList: {} },
    getKeybindings()
  );
  let piDefaultCalled = false;
  editor.onSubmit = () => { piDefaultCalled = true; };
  editor.render(80);
  const exportTarget = path.join(cwd, "intercepted.md");
  editor.onSubmit(`/export md ${exportTarget}`);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(piDefaultCalled, false, "EquaxisRoundedEditor 必须拦截 /export，禁止落入 Pi 原生未脱敏导出");
  assert.equal(fs.existsSync(exportTarget), true);
  assert.equal(fs.readFileSync(exportTarget, "utf8").includes("sk-editor-secret-998877"), false);
  assert.match(tuiNotes[0], /已脱敏导出/);
});

test("syncJsonlSessionsToSqlite respects options.env.EQUAXIS_HOME for default session-index DB path", async (t) => {
  const { syncJsonlSessionsToSqlite } = await import("../src/tui/session-search-store.mjs");
  const { cwd } = makeSandbox(t);
  const customHome = path.join(cwd, "custom-home");
  const sessionsDir = path.join(customHome, ".equaxis", "agent", "sessions");
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.writeFileSync(
    path.join(sessionsDir, "demo.jsonl"),
    [
      JSON.stringify({ type: "session", id: "env-s1", timestamp: "2026-12-01T00:00:00.000Z", cwd }),
      JSON.stringify({ type: "message", message: { role: "user", content: "needle-env-home-test" } })
    ].join("\n") + "\n",
    "utf8"
  );
  const env = { EQUAXIS_HOME: customHome };
  const synced = syncJsonlSessionsToSqlite({ env });
  const expectedDb = path.join(customHome, ".equaxis", "session-index.sqlite");
  assert.equal(synced.ok, true);
  assert.equal(synced.dbPath, expectedDb);
  assert.equal(fs.existsSync(expectedDb), true);
  assert.equal(synced.synced, 1);
});
