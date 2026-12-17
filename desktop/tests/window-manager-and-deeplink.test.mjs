import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";
import esbuild from "../node_modules/esbuild/lib/main.js";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TESTS_DIR, "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "..");

const cacheBaseDir = path.join(DESKTOP_ROOT, "node_modules", ".cache");
const tempBundleDirs = [];

async function loadTsModule(relPathFromDesktop, extraExternal = []) {
  fs.mkdirSync(cacheBaseDir, { recursive: true });
  const outDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-m17-test-${process.pid}-`));
  tempBundleDirs.push(outDir);
  const outFile = path.join(outDir, `${path.basename(relPathFromDesktop, path.extname(relPathFromDesktop))}.mjs`);
  await esbuild.build({
    entryPoints: [path.resolve(DESKTOP_ROOT, relPathFromDesktop)],
    outfile: outFile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    alias: getProtocolEsbuildAlias(REPO_ROOT),
    external: ["electron", ...extraExternal],
    logLevel: "silent"
  });
  return await import(`${pathToFileURL(outFile).href}?v=${Date.now()}`);
}

function createFakeBrowserWindowFactory() {
  const created = [];
  class FakeWebContents {
    constructor(mainFrame) {
      this.mainFrame = mainFrame;
      this.sent = [];
      this.destroyed = false;
      this.loading = false;
      this.listeners = new Map();
    }
    setWindowOpenHandler() {}
    send(channel, payload) {
      this.sent.push({ channel, payload });
    }
    isDestroyed() {
      return this.destroyed;
    }
    isLoadingMainFrame() {
      return this.loading;
    }
    once(event, handler) {
      this.listeners.set(event, handler);
    }
  }

  class FakeWindow {
    constructor(options) {
      this.options = options;
      this.listeners = new Map();
      this.mainFrame = { url: "http://127.0.0.1:4173/index.html" };
      this.webContents = new FakeWebContents(this.mainFrame);
      this.destroyed = false;
      this.visible = Boolean(options?.show);
      this.focused = false;
      this.minimized = false;
      this.maximized = false;
      this.loadedUrls = [];
      this.focusCount = 0;
      this.maximizeCount = 0;
      this.bounds = {
        x: options?.x ?? 100,
        y: options?.y ?? 100,
        width: options?.width ?? 1440,
        height: options?.height ?? 920
      };
      created.push(this);
    }
    on(event, fn) {
      const list = this.listeners.get(event) ?? [];
      list.push(fn);
      this.listeners.set(event, list);
      return this;
    }
    once(event, fn) {
      const wrap = (...args) => {
        const list = (this.listeners.get(event) ?? []).filter((item) => item !== wrap);
        this.listeners.set(event, list);
        fn(...args);
      };
      return this.on(event, wrap);
    }
    emit(event, ...args) {
      for (const fn of [...(this.listeners.get(event) ?? [])]) {
        fn(...args);
      }
    }
    async loadURL(url) {
      this.loadedUrls.push(url);
      this.emit("ready-to-show");
    }
    async loadFile(filePath) {
      this.loadedUrls.push(filePath);
      this.emit("ready-to-show");
    }
    isDestroyed() {
      return this.destroyed;
    }
    isVisible() {
      return this.visible;
    }
    isFocused() {
      return this.focused;
    }
    isMinimized() {
      return this.minimized;
    }
    isMaximized() {
      return this.maximized;
    }
    show() {
      this.visible = true;
    }
    hide() {
      this.visible = false;
    }
    restore() {
      this.minimized = false;
    }
    moveTop() {}
    setAlwaysOnTop() {}
    focus() {
      this.focused = true;
      this.focusCount += 1;
    }
    maximize() {
      this.maximized = true;
      this.maximizeCount += 1;
    }
    unmaximize() {
      this.maximized = false;
    }
    flashFrame() {}
    setBackgroundColor() {}
    setTitleBarOverlay() {}
    getBounds() {
      return { ...this.bounds };
    }
    close() {
      let prevented = false;
      this.emit("close", {
        preventDefault: () => {
          prevented = true;
        }
      });
      if (!prevented) {
        this.destroyed = true;
        this.webContents.destroyed = true;
        this.emit("closed");
      }
      return !prevented;
    }
  }

  return { FakeWindow, created };
}

function readZipEntriesViaZlib(zipBuffer) {
  const entries = new Map();
  let offset = 0;
  while (offset + 30 <= zipBuffer.length) {
    const sig = zipBuffer.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const method = zipBuffer.readUInt16LE(offset + 8);
    const compressedSize = zipBuffer.readUInt32LE(offset + 18);
    const nameLen = zipBuffer.readUInt16LE(offset + 26);
    const extraLen = zipBuffer.readUInt16LE(offset + 28);
    const name = zipBuffer.subarray(offset + 30, offset + 30 + nameLen).toString("utf8");
    const dataStart = offset + 30 + nameLen + extraLen;
    const compressed = zipBuffer.subarray(dataStart, dataStart + compressedSize);
    assert.equal(method, 8, `${name} should use DEFLATE compression`);
    const content = zlib.inflateRawSync(compressed).toString("utf8");
    entries.set(name, content);
    offset = dataStart + compressedSize;
  }
  return entries;
}

test.after(() => {
  for (const dir of tempBundleDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure
    }
  }
});

test("WindowManager isolates scoped multi-window streams, uses per-window bounds, reuses sessions, and keeps primary alive when closing child", async () => {
  const { WindowManager, extractAgentEventScope, extractPtyEventScope, resolveBoundsFileForWindow } =
    await loadTsModule("src/main/window-manager.ts");

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-wm-"));
  tempBundleDirs.push(userDataDir);
  const { FakeWindow, created } = createFakeBrowserWindowFactory();
  let closeToTray = true;

  const manager = new WindowManager({
    getUserDataDir: () => userDataDir,
    isE2e: false,
    getScreenApi: () => null,
    shouldCloseToTray: () => closeToTray,
    buildWindowOptions: (bounds) => ({ ...bounds, show: false }),
    createBrowserWindow: (opts) => new FakeWindow(opts),
    getEntryTarget: () => ({ entryUrl: "http://127.0.0.1:4173/index.html" })
  });

  const primary = await manager.createPrimaryWindow({ startHidden: false });
  manager.setWindowScope({ windowId: "primary" }, { sessionId: "sess-a", projectRoot: "C:\\repos\\alpha" });

  const openB = await manager.openSessionWindow({
    sessionId: "sess-b",
    projectRoot: "C:\\repos\\beta",
    compact: true
  });
  assert.equal(openB.reused, false);
  const openBInfo = manager.listWindows().find((w) => w.windowId === openB.windowId);
  assert.equal(openBInfo?.compact, true);
  assert.equal(created.length, 2);

  const secondary = created[1];
  assert.match(secondary.loadedUrls[0], /session=sess-b/);
  assert.match(secondary.loadedUrls[0], /compact=1/);
  assert.equal(
    resolveBoundsFileForWindow(userDataDir, "primary", true),
    path.join(userDataDir, "window-bounds.json")
  );
  assert.equal(
    resolveBoundsFileForWindow(userDataDir, openB.windowId, false),
    path.join(userDataDir, `window-bounds-${openB.windowId}.json`)
  );

  // Focus reuse for same sessionId without opening a duplicate window
  const focusCountBefore = secondary.focusCount;
  const reusedB = await manager.openSessionWindow({ sessionId: "sess-b" });
  assert.equal(reusedB.reused, true);
  assert.equal(reusedB.windowId, openB.windowId);
  assert.equal(created.length, 2);
  assert.ok(secondary.focusCount > focusCountBefore);

  // Scoped agent & pty events must not cross-stream between window A and window B
  const evA = { sessionId: "sess-a", type: "text_delta", delta: "alpha" };
  const evB = { sessionId: "sess-b", type: "text_delta", delta: "beta" };
  const ptyA = { ptyId: "pty-1", sessionId: "sess-a", cwd: "C:\\repos\\alpha", data: "ok" };
  const ptyB = { ptyId: "pty-2", cwd: "C:\\repos\\beta", code: 0 };

  manager.emitToRenderer("equaxis:event:agent.event", evA, extractAgentEventScope(evA));
  manager.emitToRenderer("equaxis:event:agent.event", evB, extractAgentEventScope(evB));
  manager.emitToRenderer("equaxis:event:pty.data", ptyA, extractPtyEventScope(ptyA));
  manager.emitToRenderer("equaxis:event:pty.exit", ptyB, extractPtyEventScope(ptyB));

  assert.equal(primary.webContents.sent.length, 2);
  assert.equal(primary.webContents.sent[0].payload.sessionId, "sess-a");
  assert.equal(primary.webContents.sent[1].payload.ptyId, "pty-1");

  assert.equal(secondary.webContents.sent.length, 2);
  assert.equal(secondary.webContents.sent[0].payload.sessionId, "sess-b");
  assert.equal(secondary.webContents.sent[1].payload.ptyId, "pty-2");

  // Unscoped broadcast reaches all alive windows
  manager.emitToRenderer("equaxis:event:preview.event", { running: true });
  assert.equal(primary.webContents.sent.length, 3);
  assert.equal(secondary.webContents.sent.length, 3);

  // Closing secondary window destroys it even with closeToTray=true, while primary survives
  const childClosed = secondary.close();
  assert.equal(childClosed, true);
  assert.equal(secondary.isDestroyed(), true);
  assert.equal(manager.listWindows().length, 1);
  assert.equal(manager.getPrimaryWindow(), primary);

  // Primary still honours close-to-tray when closeToTray=true
  const primaryClosedToTray = primary.close();
  assert.equal(primaryClosedToTray, false);
  assert.equal(primary.isDestroyed(), false);
  await manager.dispatchAppAction({ type: "quick_entry" });
  assert.equal(primary.isVisible(), true);
  assert.deepEqual(primary.webContents.sent.at(-1), {
    channel: "equaxis:event:app.action", payload: { type: "quick_entry" }
  });

  closeToTray = false;
  manager.dispose();
});

test("Quick Entry canonicalizes native accelerators and distinguishes disabled from invalid", async () => {
  const { quickEntryAccelerator } = await loadTsModule("src/main/quick-entry.ts");
  for (const combo of ["Ctrl+Alt+Space", "Mod+Alt+Space", "Alt+CmdOrCtrl+Space"]) {
    assert.equal(quickEntryAccelerator(combo), "CommandOrControl+Alt+Space");
  }
  assert.equal(quickEntryAccelerator(" "), "");
  assert.equal(quickEntryAccelerator("Ctrl+"), null);
  assert.equal(quickEntryAccelerator("A"), null);
});

test("security-hardening allows all managed windows via getManagedWindows while blocking unknown/subframe senders", async () => {
  const { assertTrustedIpcSender } = await loadTsModule("src/main/security-hardening.ts");

  const frame1 = { url: "http://127.0.0.1:4173/index.html" };
  const frame2 = { url: "http://127.0.0.1:4173/index.html?session=s2&compact=1" };
  const subFrame = { url: "http://127.0.0.1:4173/iframe.html" };
  const win1 = { isDestroyed: () => false, webContents: { mainFrame: frame1 } };
  const win2 = { isDestroyed: () => false, webContents: { mainFrame: frame2 } };
  const evilWin = { isDestroyed: () => false, webContents: { mainFrame: frame1 } };

  const opts = {
    getMainWindow: () => win1,
    getManagedWindows: () => [win1, win2],
    isPackaged: false,
    env: { VITE_DEV_SERVER_URL: "http://127.0.0.1:4173" },
    appScheme: "equaxis"
  };

  assert.doesNotThrow(() =>
    assertTrustedIpcSender({ sender: win1.webContents, senderFrame: frame1 }, opts)
  );
  assert.doesNotThrow(() =>
    assertTrustedIpcSender({ sender: win2.webContents, senderFrame: frame2 }, opts)
  );
  assert.throws(
    () => assertTrustedIpcSender({ sender: evilWin.webContents, senderFrame: frame1 }, opts),
    /non-main WebContents/
  );
  assert.throws(
    () => assertTrustedIpcSender({ sender: win2.webContents, senderFrame: subFrame }, opts),
    /non-main frame/
  );
  assert.throws(
    () => assertTrustedIpcSender({ sender: win2.webContents, senderFrame: { url: "https://evil.example" } }, opts),
    /Untrusted IPC sender/
  );
});

test("deep-link parser validates whitelist URLs, rejects attacks, and extracts Windows second-instance argv", async () => {
  const { parseEquaxisDeepLink, extractDeepLinkFromArgv, parseDeepLinkFromArgv, deepLinkToAppAction } =
    await loadTsModule("src/main/deep-link.ts");

  const openParsed = parseEquaxisDeepLink(
    "equaxis://open?session=sess_42&project=C%3A%5Crepos%5Capp&compact=1"
  );
  assert.deepEqual(openParsed, {
    kind: "open",
    rawUrl: "equaxis://open?session=sess_42&project=C%3A%5Crepos%5Capp&compact=1",
    sessionId: "sess_42",
    projectRoot: "C:\\repos\\app",
    compact: true
  });
  assert.deepEqual(deepLinkToAppAction(openParsed), {
    type: "open-session",
    sessionId: "sess_42",
    projectRoot: "C:\\repos\\app",
    compact: true
  });

  const projectParsed = parseEquaxisDeepLink("equaxis://project?path=C%3A%5Cwork%5Cmy-proj");
  assert.equal(projectParsed?.kind, "project");
  assert.equal(projectParsed?.projectRoot, "C:\\work\\my-proj");

  const teleportParsed = parseEquaxisDeepLink("equaxis://teleport?session=tp-1&code=JOIN-77");
  assert.equal(teleportParsed?.kind, "teleport");
  assert.equal(teleportParsed?.code, "JOIN-77");

  const invalidCases = [
    "https://open?session=s1",
    "javascript:alert(1)",
    "equaxis://unknown?session=s1",
    "equaxis://open/extra?session=s1",
    "equaxis://open?session=../../etc/passwd",
    "equaxis://project?path=C%3A%5Crepo%5C..%5Csecret",
    "equaxis://open?session=s1&project=a%2f..%2fb",
    "equaxis://open?session=s1%00evil",
    "equaxis://open?session=s1\u0007",
    `equaxis://open?session=${"a".repeat(200)}`,
    `equaxis://project?path=${"x".repeat(1200)}`,
    "equaxis://user@open?session=s1"
  ];
  for (const bad of invalidCases) {
    assert.equal(parseEquaxisDeepLink(bad), null, `Expected invalid deep link rejected: ${bad}`);
  }

  const winArgv = ["C:\\Program Files\\Equaxis\\Equaxis.exe", "--flag", '"equaxis://teleport?session=s9&code=ABC"'];
  assert.equal(extractDeepLinkFromArgv(winArgv), "equaxis://teleport?session=s9&code=ABC");
  assert.equal(parseDeepLinkFromArgv(winArgv)?.sessionId, "s9");
  assert.equal(extractDeepLinkFromArgv(["Equaxis.exe", "--hidden"]), null);
});

test("diagnostics-bundle produces valid PKZIP extractable by zlib and Expand-Archive with zero secret leaks", async () => {
  const { exportDiagnosticBundle } = await loadTsModule("src/main/diagnostics-bundle.ts");
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-diag-"));
  tempBundleDirs.push(tmpOut);

  const syntheticSecrets = [
    "sk-proj-abcdefghijklmnopqrstuvwxyz123456",
    "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890",
    "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.secretpayload.sig",
    "plain-secret-key-xyz",
    "super-secret-token-value",
    "my-raw-password-999"
  ];

  const result = await exportDiagnosticBundle({
    outputDir: tmpOut,
    appVersion: "1.5.0",
    piVersion: "0.9.1",
    settings: {
      system: { proxyMode: "direct" },
      apiKey: "plain-secret-key-xyz",
      providers: {
        openai: { apiKey: "sk-proj-abcdefghijklmnopqrstuvwxyz123456" },
        github: { token: "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890" },
        nested: { password: "my-raw-password-999", inputTokens: 1234 }
      }
    },
    startupTrace: {
      processStartedAt: "2026-12-07T00:00:00.000Z",
      totalElapsedMs: 120,
      suppressedWarnings: 0,
      stages: [
        { stage: "processStart", offsetMs: 0, deltaMs: 0, timestamp: "2026-12-07T00:00:00.000Z" },
        { stage: "windowReady", offsetMs: 120, deltaMs: 120, timestamp: "2026-12-07T00:00:00.120Z" }
      ]
    },
    doctorReport: {
      ok: true,
      authHeader: "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.secretpayload.sig",
      tokenCount: 42
    },
    recentLogs: [
      `2026-12-07 INFO Connecting with Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.secretpayload.sig`,
      `2026-12-07 WARN Fallback apiKey=super-secret-token-value rejected`,
      `2026-12-07 ERROR leaked sk-proj-abcdefghijklmnopqrstuvwxyz123456 and ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890`
    ]
  });

  assert.equal(result.ok, true);
  assert.ok(fs.existsSync(result.filePath));
  assert.ok(result.filePath.endsWith(".zip"));
  assert.equal(result.entryCount, 5);
  assert.deepEqual(result.entries, [
    "desktop-settings.json",
    "startup-trace.json",
    "version-info.json",
    "doctor-report.json",
    "recent-logs.txt"
  ]);
  assert.ok(result.redactedCount > 0);

  const zipBuf = fs.readFileSync(result.filePath);
  const inflatedEntries = readZipEntriesViaZlib(zipBuf);
  assert.equal(inflatedEntries.size, 5);

  const versionInfo = JSON.parse(inflatedEntries.get("version-info.json"));
  assert.equal(versionInfo.appVersion, "1.5.0");
  assert.equal(versionInfo.piVersion, "0.9.1");
  assert.equal(versionInfo.nodeVersion, process.version);

  const settingsJson = JSON.parse(inflatedEntries.get("desktop-settings.json"));
  assert.equal(settingsJson.apiKey, "[REDACTED]");
  assert.equal(settingsJson.providers.nested.inputTokens, 1234);

  for (const [name, content] of inflatedEntries.entries()) {
    for (const secret of syntheticSecrets) {
      assert.equal(content.includes(secret), false, `${name} leaked secret prefix: ${secret.slice(0, 10)}`);
    }
  }

  if (process.platform === "win32") {
    const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-unzip-"));
    tempBundleDirs.push(extractDir);
    let extractedOk = false;
    let lastExtractErr = null;
    const psScript = [
      "$ProgressPreference = 'SilentlyContinue'",
      "$ErrorActionPreference = 'Stop'",
      `Expand-Archive -LiteralPath '${result.filePath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`
    ].join("; ");
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        execFileSync("powershell.exe", ["-NoProfile", "-Command", psScript], {
          stdio: "pipe",
          encoding: "utf8"
        });
        if (result.entries.every((entryName) => fs.existsSync(path.join(extractDir, entryName)))) {
          extractedOk = true;
          break;
        }
        lastExtractErr = new Error(
          `Expand-Archive returned 0 but extractDir missing entries: ${JSON.stringify(fs.readdirSync(extractDir))}`
        );
      } catch (err) {
        lastExtractErr = err;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (!extractedOk) {
      const zipPsExtract = [
        "$ErrorActionPreference = 'Stop'",
        "Add-Type -AssemblyName System.IO.Compression.FileSystem",
        `[System.IO.Compression.ZipFile]::ExtractToDirectory('${result.filePath.replace(/'/g, "''")}', '${extractDir.replace(/'/g, "''")}')`
      ].join("; ");
      try {
        fs.rmSync(extractDir, { recursive: true, force: true });
        fs.mkdirSync(extractDir, { recursive: true });
        execFileSync("powershell.exe", ["-NoProfile", "-Command", zipPsExtract], {
          stdio: "pipe",
          encoding: "utf8"
        });
      } catch (fallbackErr) {
        throw new Error(
          `Windows ZIP extraction failed (Expand-Archive err=${lastExtractErr?.stderr || lastExtractErr?.message}; ZipFile err=${fallbackErr?.stderr || fallbackErr?.message})`
        );
      }
    }
    for (const entryName of result.entries) {
      const diskPath = path.join(extractDir, entryName);
      assert.ok(fs.existsSync(diskPath), `Expand-Archive missed ${entryName}`);
      const diskText = fs.readFileSync(diskPath, "utf8");
      for (const secret of syntheticSecrets) {
        assert.equal(diskText.includes(secret), false, `Expand-Archive ${entryName} leaked secret`);
      }
    }
  }
});

test("useWindowBootstrap helpers and tray bilingual export menu integrate cleanly", async () => {
  const { parseWindowLaunchParams, handleWindowAppAction } = await loadTsModule(
    "src/renderer/hooks/useWindowBootstrap.ts"
  );
  const { createDesktopTrayMenuHandlers, buildTrayMenuTemplate } = await loadTsModule(
    "src/main/tray-controller.ts"
  );

  const parsed = parseWindowLaunchParams("?session=s-7&project=C%3A%5Ccode%5Cws&compact=1");
  assert.deepEqual(parsed, { sessionId: "s-7", projectRoot: "C:\\code\\ws", compact: true });

  const calls = [];
  let currentCwd = "C:\\code\\other";
  const fakeSession = { id: "s-7", title: "S7", updatedAt: 1, cwd: "C:\\code\\ws" };
  const fakeStore = {
    get cwd() {
      return currentCwd;
    },
    sessions: [fakeSession],
    requestQuickEntry: () => calls.push(["quickEntry"]),
    setSidebarView: (v) => calls.push(["sidebar", v]),
    setSidebarOpen: (o) => calls.push(["sidebarOpen", o]),
    setTopMode: (m) => calls.push(["topMode", m]),
    setCommandPaletteOpen: (o) => calls.push(["cmdPalette", o]),
    openSettingsAt: (tab) => calls.push(["settings", tab]),
    switchWorkspace: async (next) => {
      currentCwd = next;
      calls.push(["switchWorkspace", next]);
    },
    refreshSessions: async () => calls.push(["refresh"]),
    selectSession: async (s) => calls.push(["selectSession", s.id]),
    createSession: async () => calls.push(["createSession"]),
    checkUpdates: async () => calls.push(["checkUpdates"])
  };

  await handleWindowAppAction(
    { type: "open-session", sessionId: "s-7", projectRoot: "C:\\code\\ws", compact: true },
    () => fakeStore,
    { windowSetScope: async (scope) => calls.push(["setScope", scope]) }
  );
  assert.deepEqual(calls, [
    ["sidebar", "sessions"],
    ["sidebarOpen", false],
    ["switchWorkspace", "C:\\code\\ws"],
    ["selectSession", "s-7"],
    ["setScope", { sessionId: "s-7", projectRoot: "C:\\code\\ws", compact: true }]
  ]);

  calls.length = 0;
  await handleWindowAppAction({ type: "quick_entry" }, () => fakeStore);
  assert.deepEqual(calls, [["quickEntry"]]);

  let exported = 0;
  const handlers = createDesktopTrayMenuHandlers({
    showWindow: () => {},
    hideWindow: () => {},
    quit: () => {},
    dispatchAppAction: () => {},
    exportDiagnostics: () => {
      exported += 1;
    },
    approve: () => {},
    deny: () => {},
    refreshTasks: () => {},
    getSettings: () => ({ system: { keepComputerAwake: false, runOnStartup: false, closeBehavior: "exit" } }),
    updateSettings: async () => {}
  });
  const zhTpl = buildTrayMenuTemplate(null, handlers, { locale: "zh" });
  const enTpl = buildTrayMenuTemplate(null, handlers, { locale: "en" });
  const findDiagItem = (tpl) =>
    tpl.flatMap((i) => i.submenu ?? []).find((sub) => String(sub.label).includes("诊断") || String(sub.label).includes("Diagnostic"));
  const zhDiag = findDiagItem(zhTpl);
  const enDiag = findDiagItem(enTpl);
  assert.equal(zhDiag?.label, "导出诊断包…");
  assert.equal(enDiag?.label, "Export Diagnostic Bundle…");
  zhDiag?.click?.();
  assert.equal(exported, 1);
});

test("[P0-06] diagnosticsExportBundle rejects unauthorized outputDir and reads @earendil-works/pi-coding-agent piVersion", async (t) => {
  const { exportDiagnosticBundle } = await loadTsModule("src/main/diagnostics-bundle.ts");
  const { DesktopRuntime } = await loadTsModule("src/main/desktop-runtime.ts", ["better-sqlite3", "ws", "@earendil-works/*"]);

  const diagOnlyOut = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-diag-piv-"));
  tempBundleDirs.push(diagOnlyOut);
  const directBundle = await exportDiagnosticBundle({
    outputDir: diagOnlyOut,
    repoRoot: REPO_ROOT,
    desktopRoot: DESKTOP_ROOT,
    settings: { system: { proxyMode: "direct" } },
    recentLogs: "ok"
  });
  const directEntries = readZipEntriesViaZlib(fs.readFileSync(directBundle.filePath));
  const versionInfo = JSON.parse(directEntries.get("version-info.json"));
  const expectedPiPkg = JSON.parse(
    fs.readFileSync(
      path.join(REPO_ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"),
      "utf8"
    )
  );
  assert.equal(versionInfo.piVersion, expectedPiPkg.version, "piVersion must match @earendil-works/pi-coding-agent");

  const sandboxTmp = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-diag-auth-"));
  tempBundleDirs.push(sandboxTmp);
  const authorizedWs = path.join(sandboxTmp, "workspace");
  const unauthorizedOutside = path.join(sandboxTmp, "outside-secret-dir");
  const stateDir = path.join(sandboxTmp, "state");
  fs.mkdirSync(authorizedWs, { recursive: true });
  fs.mkdirSync(unauthorizedOutside, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const runtime = new DesktopRuntime({
    desktopRoot: DESKTOP_ROOT,
    repoRoot: REPO_ROOT,
    defaultCwd: authorizedWs,
    settingsFile: path.join(stateDir, "settings.json"),
    projectsFile: path.join(stateDir, "projects.json"),
    autoStartScheduleRunner: false
  });
  t.after(async () => {
    await runtime.dispose();
  });

  await assert.rejects(
    () => runtime.diagnosticsExportBundle({ outputDir: unauthorizedOutside }),
    /Unauthorized diagnostic export directory/
  );
  assert.equal(fs.readdirSync(unauthorizedOutside).length, 0);

  // 工作区内逃逸到工作区外的符号链接目录也必须被拒绝
  const escapeLink = path.join(authorizedWs, "escape-link");
  let linkCreated = false;
  try {
    fs.symlinkSync(unauthorizedOutside, escapeLink, process.platform === "win32" ? "junction" : "dir");
    linkCreated = true;
  } catch {
    linkCreated = false;
  }
  if (linkCreated) {
    await assert.rejects(
      () => runtime.diagnosticsExportBundle({ outputDir: path.join(escapeLink, "sub") }),
      /Unauthorized diagnostic export directory/
    );
    assert.equal(fs.readdirSync(unauthorizedOutside).length, 0);
  }

  // 默认安全目录与工作区内子目录允许导出
  const allowedSubdir = path.join(authorizedWs, "diag-export");
  const okRes = await runtime.diagnosticsExportBundle({ outputDir: allowedSubdir });
  assert.equal(okRes.ok, true);
  assert.ok(fs.existsSync(okRes.filePath));
  const okZip = readZipEntriesViaZlib(fs.readFileSync(okRes.filePath));
  assert.equal(JSON.parse(okZip.get("version-info.json")).piVersion, expectedPiPkg.version);
});

test("EQUAXIS_E2E_BACKGROUND=1 uses showInactive without stealing foreground focus while preserving focusable DOM", async (t) => {
  const { WindowManager, bringManagedWindowToFront, isE2eBackgroundMode } =
    await loadTsModule("src/main/window-manager.ts");

  const prevBg = process.env.EQUAXIS_E2E_BACKGROUND;
  process.env.EQUAXIS_E2E_BACKGROUND = "1";
  t.after(() => {
    if (prevBg === undefined) delete process.env.EQUAXIS_E2E_BACKGROUND;
    else process.env.EQUAXIS_E2E_BACKGROUND = prevBg;
  });

  // 生产环境 (isE2e=false) 绝不启用后台无焦点模式
  assert.equal(isE2eBackgroundMode(false), false);
  assert.equal(isE2eBackgroundMode(true), true);

  const makeSpyWin = () => ({
    destroyed: false,
    visible: false,
    minimized: false,
    showCalls: 0,
    showInactiveCalls: 0,
    moveTopCalls: 0,
    focusCalls: 0,
    alwaysOnTopCalls: 0,
    restoreCalls: 0,
    isDestroyed() { return this.destroyed; },
    isVisible() { return this.visible; },
    isMinimized() { return this.minimized; },
    isFocused() { return false; },
    show() { this.visible = true; this.showCalls += 1; },
    showInactive() { this.visible = true; this.showInactiveCalls += 1; },
    moveTop() { this.moveTopCalls += 1; },
    focus() { this.focusCalls += 1; },
    setAlwaysOnTop() { this.alwaysOnTopCalls += 1; },
    restore() { this.minimized = false; this.restoreCalls += 1; }
  });

  const bgWin = makeSpyWin();
  bringManagedWindowToFront(bgWin, true);
  assert.equal(bgWin.visible, true);
  assert.equal(bgWin.showInactiveCalls, 1);
  assert.equal(bgWin.showCalls, 0);
  assert.equal(bgWin.moveTopCalls, 0);
  assert.equal(bgWin.focusCalls, 0);
  assert.equal(bgWin.alwaysOnTopCalls, 0);

  const prodWin = makeSpyWin();
  bringManagedWindowToFront(prodWin, false);
  assert.equal(prodWin.showInactiveCalls, 0);
  assert.equal(prodWin.showCalls, 1);
  assert.equal(prodWin.moveTopCalls, 1);
  assert.equal(prodWin.focusCalls, 1);

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-wm-bg-"));
  tempBundleDirs.push(ud);
  const { FakeWindow, created } = createFakeBrowserWindowFactory();
  class BgFakeWindow extends FakeWindow {
    constructor(opts) {
      super(opts);
      this.showCalls = 0;
      this.showInactiveCalls = 0;
      this.moveTopCalls = 0;
      this.alwaysOnTopCalls = 0;
    }
    show() {
      this.showCalls += 1;
      super.show();
    }
    showInactive() {
      this.showInactiveCalls += 1;
      this.visible = true;
    }
    moveTop() {
      this.moveTopCalls += 1;
    }
    setAlwaysOnTop() {
      this.alwaysOnTopCalls += 1;
    }
  }

  const wmBg = new WindowManager({
    getUserDataDir: () => ud,
    isE2e: true,
    getScreenApi: () => null,
    shouldCloseToTray: () => false,
    // 刻意传入 show: true 测试 createManagedWindow 在后台模式下强行压制激活创建
    buildWindowOptions: (bounds) => ({ ...bounds, show: true }),
    createBrowserWindow: (opts) => new BgFakeWindow(opts),
    getEntryTarget: () => ({ entryUrl: "http://127.0.0.1:4173/index.html" })
  });

  await wmBg.createPrimaryWindow({ startHidden: false });
  await wmBg.showOrCreatePrimaryWindow();
  await wmBg.openSessionWindow({ sessionId: "sess-bg-1" });

  assert.equal(created.length, 2);
  for (const w of created) {
    assert.equal(w.options.show, false, "后台 E2E 创建 BrowserWindow 时必须强制 show: false");
    assert.notEqual(w.options.focusable, false, "不能禁用 focusable，以免破坏 Playwright 页面内焦点与键盘事件");
    assert.ok(w.showInactiveCalls >= 1);
    assert.equal(w.showCalls, 0);
    assert.equal(w.moveTopCalls, 0);
    assert.equal(w.focusCount, 0);
    assert.equal(w.alwaysOnTopCalls, 0);
  }
  wmBg.dispose();
});
