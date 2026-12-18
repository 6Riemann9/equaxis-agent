import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { desktopRoot, loadMainModule, loadSharedModule, repoRoot } from "./load-main.mjs";

const {
  DEFAULT_WORKBENCH_SHORTCUTS,
  WORKBENCH_SHORTCUT_ACTIONS,
  buildShortcutCatalog,
  findAllShortcutConflicts,
  findShortcutConflicts,
  formatShortcutForDisplay,
  keyEventToShortcutCombo,
  matchSessionSlotShortcut,
  matchesShortcutEvent,
  normalizeShortcutCombo,
  shortcutConflictPeers
} = await loadSharedModule("shortcuts");

const {
  exportSettingsBundle,
  readDesktopSettings,
  updateDesktopSettings
} = await loadMainModule("desktop-settings");

const {
  checkDesktopUpdates,
  dispatchDesktopNotification,
  isNewerSemver,
  testDesktopNotification
} = await loadMainModule("notifications-service");

const { DesktopRuntime } = await loadMainModule("desktop-runtime");

test("shortcuts engine normalizes, matches, detects conflicts, and formats per platform", () => {
  assert.equal(normalizeShortcutCombo("ctrl+shift+k"), "Mod+Shift+K");
  assert.equal(normalizeShortcutCombo("CmdOrCtrl + ,"), "Mod+,");
  assert.equal(normalizeShortcutCombo("shift+tab"), "Shift+Tab");
  assert.equal(normalizeShortcutCombo("f5"), "F5");
  assert.equal(normalizeShortcutCombo(""), "");
  assert.equal(normalizeShortcutCombo("   "), "");

  // Reject bare printable characters and Shift+printable to protect typing
  assert.equal(normalizeShortcutCombo("a"), null);
  assert.equal(normalizeShortcutCombo("Shift+A"), null);
  assert.equal(normalizeShortcutCombo("Ctrl+"), null);
  assert.equal(normalizeShortcutCombo("Mod+A+B"), null);

  assert.equal(
    keyEventToShortcutCombo({
      key: "Escape",
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false
    }),
    "__CANCEL__"
  );
  assert.equal(
    keyEventToShortcutCombo({
      key: "Control",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false
    }),
    null
  );
  assert.equal(
    keyEventToShortcutCombo({
      key: "P",
      code: "KeyP",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: true
    }),
    "Mod+Shift+P"
  );
  assert.equal(
    keyEventToShortcutCombo({
      key: "`",
      code: "Backquote",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false
    }),
    "Mod+`"
  );
  assert.equal(
    keyEventToShortcutCombo({
      key: "n",
      code: "KeyN",
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false
    }),
    null
  );

  assert.equal(
    matchesShortcutEvent("Mod+K", {
      key: "k",
      code: "KeyK",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false
    }),
    true
  );
  assert.equal(
    matchesShortcutEvent("Mod+K", {
      key: "k",
      code: "KeyK",
      ctrlKey: false,
      metaKey: true,
      altKey: false,
      shiftKey: false
    }),
    true
  );
  assert.equal(
    matchesShortcutEvent("Mod+K", {
      key: "k",
      code: "KeyK",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: true
    }),
    false
  );
  assert.equal(
    matchesShortcutEvent("Shift+Tab", {
      key: "Tab",
      code: "Tab",
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: true
    }),
    true
  );
  assert.equal(
    matchesShortcutEvent("", {
      key: "k",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false
    }),
    false
  );

  assert.equal(formatShortcutForDisplay("Mod+Shift+N", "win32"), "Ctrl+Shift+N");
  assert.equal(formatShortcutForDisplay("Mod+Alt+Shift+N", "darwin"), "⌘+⌥+⇧+N");
  assert.equal(formatShortcutForDisplay("", "win32"), "");

  assert.equal(WORKBENCH_SHORTCUT_ACTIONS.length, 8);
  assert.deepEqual(findShortcutConflicts(DEFAULT_WORKBENCH_SHORTCUTS), {});
  assert.deepEqual(
    findShortcutConflicts({
      ...DEFAULT_WORKBENCH_SHORTCUTS,
      commandPalette: "Mod+N",
      toggleTerminal: "",
      toggleSideChat: ""
    }),
    { "Mod+N": ["commandPalette", "newSession"] }
  );

  // 全量冲突检测应涵盖 Quick Entry 与内置快捷键（Mod+S / Mod+U / Mod+Alt+1..9），并阻止 Process/Unidentified
  assert.deepEqual(
    findAllShortcutConflicts(
      {
        ...DEFAULT_WORKBENCH_SHORTCUTS,
        toggleTerminal: "Mod+S"
      },
      "Ctrl+K"
    ),
    {
      "Mod+K": ["commandPalette", "__quickEntry__"],
      "Mod+S": ["toggleTerminal", "builtin:saveFile"]
    }
  );
  assert.equal(
    keyEventToShortcutCombo({
      key: "Process",
      code: "KeyK",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false
    }),
    null
  );
  assert.equal(
    keyEventToShortcutCombo({
      key: "Dead",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false
    }),
    null
  );
});

test("Quick Entry resolves every conflicting action to a localized name without listing itself", () => {
  const shortcuts = {
    ...DEFAULT_WORKBENCH_SHORTCUTS,
    commandPalette: "Ctrl+S",
    newSession: "Mod+S",
    openSettings: "Mod+Alt+9",
    toggleTerminal: "Mod+Shift+=",
    toggleSidebar: "Mod+0",
    toggleVoiceDictation: "Shift+Enter",
    toggleSideChat: "Mod+-",
    cycleVerbosity: "Mod+U"
  };
  const conflicts = findAllShortcutConflicts(shortcuts, "CommandOrControl+S");
  assert.deepEqual(shortcutConflictPeers(conflicts, "__quickEntry__"), [
    "commandPalette", "newSession", "builtin:saveFile"
  ]);
  assert.deepEqual(shortcutConflictPeers(conflicts, "openSettings"), ["builtin:quickSwitch"]);
  assert.deepEqual(shortcutConflictPeers(conflicts, "toggleTerminal"), ["builtin:zoomIn"]);
  assert.deepEqual(shortcutConflictPeers(conflicts, "toggleVoiceDictation"), ["builtin:newline"]);
  const items = buildShortcutCatalog(shortcuts, "Ctrl+S").flatMap((group) => group.items);
  for (const id of new Set(Object.values(conflicts).flat())) {
    const labels = items.filter((item) => item.conflictId === id);
    assert.equal(labels.length, 1, id);
    assert.ok(labels[0].labelZh && labels[0].labelEn, id);
  }
  assert.deepEqual(findAllShortcutConflicts(DEFAULT_WORKBENCH_SHORTCUTS, "Ctrl+Alt+Space"), {});
  assert.equal(keyEventToShortcutCombo({ key: " ", ctrlKey: true, altKey: true }), "Mod+Alt+Space");
});

test("desktop-settings validates Phase 3 fields, syncs flashTaskbar, and redacts export secrets", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-p3-settings-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const settingsFile = path.join(tempDir, "desktop-settings.json");
  const policiesFile = path.join(tempDir, "policies.json");

  const defaults = readDesktopSettings(settingsFile);
  assert.equal(defaults.system.closeBehavior, "tray");
  assert.equal(defaults.system.proxyMode, "system");
  assert.equal(defaults.notifications.enabled, true);
  assert.equal(defaults.notifications.soundPreset, "subtle");
  assert.equal(defaults.notifications.onlyWhenUnfocused, true);
  assert.deepEqual(defaults.shortcuts, DEFAULT_WORKBENCH_SHORTCUTS);

  // Strict validation failures
  assert.throws(
    () =>
      updateDesktopSettings(
        { system: { proxyMode: "custom", proxyUrl: "" } },
        settingsFile
      ),
    /proxyUrl is required/i
  );
  assert.throws(
    () =>
      updateDesktopSettings(
        { system: { proxyMode: "custom", proxyUrl: "ftp://proxy.local:21" } },
        settingsFile
      ),
    /unsupported protocol/i
  );
  assert.throws(
    () =>
      updateDesktopSettings(
        { notifications: { channels: { webhookUrl: "javascript:alert(1)" } } },
        settingsFile
      ),
    /unsupported protocol/i
  );
  assert.throws(
    () =>
      updateDesktopSettings(
        { notifications: { channels: { ntfyUrl: "https://ntfy.sh/bad topic" } } },
        settingsFile
      ),
    /cannot contain whitespace/i
  );
  assert.throws(
    () =>
      updateDesktopSettings(
        { notifications: { channels: { telegramBotToken: "123:bad token" } } },
        settingsFile
      ),
    /cannot contain whitespace/i
  );
  assert.throws(
    () => updateDesktopSettings({ shortcuts: { newSession: "n" } }, settingsFile),
    /Invalid shortcut binding/i
  );

  // Bidirectional sync flashTaskbar <-> code.notifyAttention
  const s1 = updateDesktopSettings({ notifications: { flashTaskbar: true } }, settingsFile);
  assert.equal(s1.notifications.flashTaskbar, true);
  assert.equal(s1.code.notifyAttention, true);

  const s2 = updateDesktopSettings({ code: { notifyAttention: false } }, settingsFile);
  assert.equal(s2.code.notifyAttention, false);
  assert.equal(s2.notifications.flashTaskbar, false);

  // Valid custom proxy + shortcuts + credentials, then verify export redaction
  const saved = updateDesktopSettings(
    {
      system: {
        closeBehavior: "quit",
        proxyMode: "custom",
        proxyUrl: "http://alice:s3cr3t@127.0.0.1:7890",
        proxyBypassRules: "localhost;*.internal"
      },
      notifications: {
        soundPreset: "bell",
        channels: {
          webhookUrl: "https://hooks.example.com/equaxis",
          ntfyUrl: "https://ntfy.sh/equaxis-test",
          telegramBotToken: "999999:SUPER_SECRET_BOT_TOKEN",
          telegramChatId: "-100123456"
        }
      },
      shortcuts: {
        newSession: "Ctrl+Shift+N",
        toggleSideChat: ""
      }
    },
    settingsFile
  );

  assert.equal(saved.system.closeBehavior, "quit");
  assert.equal(saved.shortcuts.newSession, "Mod+Shift+N");
  assert.equal(saved.shortcuts.toggleSideChat, "");

  const bundle = await exportSettingsBundle(tempDir, {
    settingsFile,
    connectorPoliciesFile: policiesFile
  });
  assert.equal(bundle.settings.notifications.channels.telegramBotToken, "");
  assert.equal(bundle.settings.notifications.channels.telegramChatId, "-100123456");
  assert.equal(bundle.settings.system.proxyUrl, "http://127.0.0.1:7890/");
  const serialized = JSON.stringify(bundle);
  assert.equal(serialized.includes("SUPER_SECRET_BOT_TOKEN"), false);
  assert.equal(serialized.includes("s3cr3t"), false);
});

test("notifications-service gates focus/events, sends local & remote channels, redacts tokens, and checks updates", async () => {
  const baseSettings = readDesktopSettings(
    path.join(os.tmpdir(), `equaxis-nonexistent-${Date.now()}.json`)
  );
  const fullSettings = {
    ...baseSettings,
    notifications: {
      ...baseSettings.notifications,
      enabled: true,
      nativeBanner: true,
      onlyWhenUnfocused: true,
      flashTaskbar: true,
      events: {
        agentCompleted: true,
        approvalRequested: true,
        agentError: false,
        scheduleCompleted: true
      },
      channels: {
        webhookUrl: "https://hooks.example.com/notify",
        ntfyUrl: "https://ntfy.sh/equaxis-room",
        telegramBotToken: "123456:SECRET_TG_TOKEN",
        telegramChatId: "42"
      }
    }
  };

  // Focus gating & disabled gates
  const disabledRes = await dispatchDesktopNotification(
    { event: "agentCompleted", title: "T", body: "B" },
    { ...fullSettings, notifications: { ...fullSettings.notifications, enabled: false } }
  );
  assert.equal(disabledRes.delivered, false);
  assert.equal(disabledRes.skippedReason, "disabled");

  const eventOffRes = await dispatchDesktopNotification(
    { event: "agentError", title: "T", body: "B" },
    fullSettings
  );
  assert.equal(eventOffRes.delivered, false);
  assert.equal(eventOffRes.skippedReason, "event_disabled");

  const focusedRes = await dispatchDesktopNotification(
    { event: "agentCompleted", title: "T", body: "B" },
    fullSettings,
    { isWindowFocused: () => true }
  );
  assert.equal(focusedRes.delivered, false);
  assert.equal(focusedRes.skippedReason, "window_focused");

  // Active delivery across native + flash + webhook + ntfy + telegram
  const nativeCalls = [];
  let flashCalls = 0;
  const fetchCalls = [];
  const mockFetch = async (url, init) => {
    fetchCalls.push({ url: String(url), init });
    return new Response("ok", { status: 200 });
  };

  const sentRes = await dispatchDesktopNotification(
    { event: "approvalRequested", title: "Approve Tool", body: "Run shell check", sessionId: "s1" },
    fullSettings,
    {
      isWindowFocused: () => false,
      showNativeNotification: (payload) => {
        nativeCalls.push(payload);
        return true;
      },
      flashAttention: () => {
        flashCalls += 1;
      },
      fetchImpl: mockFetch
    }
  );
  assert.equal(sentRes.delivered, true);
  assert.equal(sentRes.channels.native, true);
  assert.equal(sentRes.channels.flash, true);
  assert.equal(sentRes.channels.webhook, true);
  assert.equal(sentRes.channels.ntfy, true);
  assert.equal(sentRes.channels.telegram, true);
  assert.equal(sentRes.errors.length, 0);
  assert.equal(nativeCalls.length, 1);
  assert.equal(flashCalls, 1);
  assert.equal(fetchCalls.length, 3);

  // Token redaction on Telegram network error + testDesktopNotification force bypass
  const errFetch = async (url) => {
    const reqHost = new URL(String(url)).hostname;
    if (reqHost === "telegram.org" || reqHost.endsWith(".telegram.org")) {
      throw new Error(`connect failed at https://api.telegram.org/bot123456:SECRET_TG_TOKEN/sendMessage`);
    }
    return new Response("ok", { status: 200 });
  };
  const tgTest = await testDesktopNotification("telegram", fullSettings, {
    isWindowFocused: () => true,
    fetchImpl: errFetch
  });
  assert.equal(tgTest.channels.telegram, false);
  assert.equal(tgTest.errors.length, 1);
  assert.equal(tgTest.errors[0].includes("SECRET_TG_TOKEN"), false);
  assert.match(tgTest.errors[0], /\[REDACTED\]/);

  // Force bypass focus check on testDesktopNotification("all")
  const forceAll = await testDesktopNotification("all", fullSettings, {
    isWindowFocused: () => true,
    showNativeNotification: () => true,
    flashAttention: () => {},
    fetchImpl: mockFetch
  });
  assert.equal(forceAll.delivered, true);
  assert.equal(forceAll.channels.native, true);

  // Semver & GitHub release checks
  assert.equal(isNewerSemver("0.7.0", "0.6.0"), true);
  assert.equal(isNewerSemver("v0.6.1", "0.6.0"), true);
  assert.equal(isNewerSemver(" V1.5.1 ", "1.5.0"), true);
  assert.equal(isNewerSemver("0.6.0", "0.6.0"), false);
  assert.equal(isNewerSemver("0.5.9", "0.6.0"), false);
  // Prerelease、build metadata 与非法后缀严格按 SemVer 2.0.0 判定
  assert.equal(isNewerSemver("1.5.0", "1.5.0-beta.1"), true);
  assert.equal(isNewerSemver("1.5.0-rc.2", "1.5.0-rc.1"), true);
  assert.equal(isNewerSemver("1.5.0-rc.1", "1.5.0-beta.9"), true);
  assert.equal(isNewerSemver("1.5.0-beta.1", "1.5.0"), false);
  assert.equal(isNewerSemver("1.5.0+build.2", "1.5.0+build.1"), false);
  assert.equal(isNewerSemver("1.5.0abc", "1.4.9"), false);
  assert.equal(isNewerSemver("01.5.0", "1.4.9"), false);
  assert.equal(isNewerSemver("1.5.0-01", "1.4.9"), false);
  assert.equal(isNewerSemver("", "1.4.9"), false);

  const hasUpdateRes = await checkDesktopUpdates({
    currentVersion: "0.6.0",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          tag_name: "v0.7.0",
          html_url: "https://github.com/6Riemann9/equaxis-agent/releases/tag/v0.7.0",
          published_at: "2026-12-01T00:00:00Z",
          body: "Phase 3 release"
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
  });
  assert.equal(hasUpdateRes.ok, true);
  assert.equal(hasUpdateRes.hasUpdate, true);
  assert.equal(hasUpdateRes.latestVersion, "0.7.0");

  const notFoundRes = await checkDesktopUpdates({
    currentVersion: "0.6.0",
    fetchImpl: async () => new Response("Not Found", { status: 404 })
  });
  assert.equal(notFoundRes.ok, true);
  assert.equal(notFoundRes.hasUpdate, false);

  const serverErrRes = await checkDesktopUpdates({
    currentVersion: "0.6.0",
    fetchImpl: async () => new Response("Bad Gateway", { status: 502 })
  });
  assert.equal(serverErrRes.ok, false);
  assert.match(serverErrRes.error ?? "", /502/);
});

test("DesktopRuntime dispatches notifications, checks updates, and restarts AgentBridge when proxy changes", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-p3-rt-"));
  const settingsFile = path.join(tempDir, "settings.json");
  const policiesFile = path.join(tempDir, "policies.json");
  const schedulesFile = path.join(tempDir, "schedules.json");
  const uiStateFile = path.join(tempDir, "ui-state.json");
  const projectsFile = path.join(tempDir, "projects.json");
  const mockCliPath = path.join(tempDir, "mock-cli.mjs");
  const envLogPath = path.join(tempDir, "rpc-env.jsonl");

  fs.writeFileSync(
    mockCliPath,
    `
import fs from "node:fs";
import readline from "node:readline";
const logPath = ${JSON.stringify(envLogPath)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    fs.appendFileSync(logPath, JSON.stringify({
      pid: process.pid,
      HTTP_PROXY: process.env.HTTP_PROXY ?? null,
      HTTPS_PROXY: process.env.HTTPS_PROXY ?? null,
      ALL_PROXY: process.env.ALL_PROXY ?? null,
      NO_PROXY: process.env.NO_PROXY ?? null
    }) + "\\n", "utf8");
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} }) + "\\n");
  }
});
    `.trim(),
    "utf8"
  );

  const dispatchedNative = [];
  const dispatchedFetchUrls = [];
  const prevHttpProxy = process.env.HTTP_PROXY;
  process.env.HTTP_PROXY = "http://inherited-env-proxy:3128";

  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: tempDir,
    settingsFile,
    connectorPoliciesFile: policiesFile,
    schedulesFile,
    uiStateFile,
    projectsFile,
    agentCliPath: mockCliPath,
    appVersion: "0.6.0",
    autoStartScheduleRunner: false,
    isWindowFocused: () => false,
    showNativeNotification: (payload) => {
      dispatchedNative.push(payload);
      return true;
    },
    notificationFetchImpl: async (url) => {
      const target = String(url);
      dispatchedFetchUrls.push(target);
      if (new URL(target).hostname === "api.github.com") {
        return new Response(JSON.stringify({ tag_name: "v0.8.0" }), { status: 200 });
      }
      return new Response("ok", { status: 200 });
    },
    scheduleRunnerExecutor: async () => {}
  });

  t.after(async () => {
    if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevHttpProxy;
    await runtime.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  await runtime.invokeRpc("settingsUpdate", {
    patch: {
      system: {
        proxyMode: "custom",
        proxyUrl: "http://127.0.0.1:7890",
        proxyBypassRules: "localhost;*.corp"
      },
      notifications: {
        enabled: true,
        nativeBanner: true,
        onlyWhenUnfocused: true,
        channels: { webhookUrl: "https://hooks.example.com/rt" }
      }
    }
  });

  const testRes = await runtime.invokeRpc("notificationsTest", { channel: "all" });
  assert.equal(testRes.delivered, true);
  assert.equal(testRes.channels.native, true);
  assert.equal(testRes.channels.webhook, true);

  const updRes = await runtime.invokeRpc("systemCheckUpdates", {});
  assert.equal(updRes.ok, true);
  assert.equal(updRes.hasUpdate, true);
  assert.equal(updRes.latestVersion, "0.8.0");

  // Schedule completion triggers scheduleCompleted notification
  await runtime.scheduledUpsert({
    cwd: tempDir,
    task: {
      id: "nightly-check",
      name: "nightly-check",
      prompt: "status",
      schedule: "0 * * * *",
      cwd: tempDir,
      isolatedWorktree: false,
      enabled: true
    }
  });
  await runtime.schedulesRunNow({ cwd: tempDir, id: "nightly-check" });
  assert.ok(dispatchedNative.some((n) => n.event === "scheduleCompleted"));

  // AgentBridge injects custom proxy env & agent_end triggers agentCompleted notification
  const session = await runtime.sessionsCreate({ cwd: tempDir, permissionMode: "default" });
  await runtime.agentSend({
    sessionId: session.session.id,
    cwd: tempDir,
    sessionFile: session.session.path,
    message: "first",
    permissionMode: "default"
  });

  // Switch to direct mode -> proxySignature mismatch restarts RPC process and strips inherited HTTP_PROXY
  await runtime.invokeRpc("settingsUpdate", {
    patch: { system: { proxyMode: "direct" } }
  });
  await runtime.agentSend({
    sessionId: session.session.id,
    cwd: tempDir,
    sessionFile: session.session.path,
    message: "second",
    permissionMode: "default"
  });

  await new Promise((r) => setTimeout(r, 80));

  const lines = fs
    .readFileSync(envLogPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].HTTP_PROXY, "http://127.0.0.1:7890");
  assert.equal(lines[0].HTTPS_PROXY, "http://127.0.0.1:7890");
  assert.equal(lines[0].ALL_PROXY, "http://127.0.0.1:7890");
  assert.equal(lines[0].NO_PROXY, "localhost,*.corp");

  assert.notEqual(lines[1].pid, lines[0].pid);
  assert.equal(lines[1].HTTP_PROXY, null);
  assert.equal(lines[1].HTTPS_PROXY, null);
  assert.equal(lines[1].ALL_PROXY, null);
  assert.ok(dispatchedNative.some((n) => n.event === "agentCompleted"));
  assert.ok(dispatchedFetchUrls.some((u) => u.includes("hooks.example.com/rt")));
});

test("matchSessionSlotShortcut & orderQuickSwitchSessions handle Mod+Alt+1..9 across OS keymaps and sort modes", async (t) => {
  // macOS Cmd+Option+1 会触发死键字符 `¡`，需通过 physical code Digit1 正确识别为槽位 0
  assert.equal(
    matchSessionSlotShortcut({
      key: "¡",
      code: "Digit1",
      ctrlKey: false,
      metaKey: true,
      altKey: true,
      shiftKey: false
    }),
    0
  );
  // Windows/Linux Ctrl+Alt+9 -> 槽位 8
  assert.equal(
    matchSessionSlotShortcut({
      key: "9",
      ctrlKey: true,
      metaKey: false,
      altKey: true,
      shiftKey: false
    }),
    8
  );
  // 含 Shift、缺 Alt 或按 0 均应拒绝
  assert.equal(
    matchSessionSlotShortcut({
      key: "1",
      code: "Digit1",
      ctrlKey: true,
      metaKey: false,
      altKey: true,
      shiftKey: true
    }),
    null
  );
  assert.equal(
    matchSessionSlotShortcut({
      key: "1",
      code: "Digit1",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false
    }),
    null
  );
  assert.equal(
    matchSessionSlotShortcut({
      key: "0",
      code: "Digit0",
      ctrlKey: true,
      metaKey: false,
      altKey: true,
      shiftKey: false
    }),
    null
  );

  // 加载纯函数 session-order.ts 校验活跃过滤、置顶优先与三种排序模式
  const cacheDir = path.join(desktopRoot, "node_modules", ".cache", `session-order-${process.pid}`);
  fs.mkdirSync(cacheDir, { recursive: true });
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  await build({
    entryPoints: [path.join(desktopRoot, "src", "renderer", "lib", "session-order.ts")],
    outdir: cacheDir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    splitting: false,
    platform: "neutral",
    format: "esm",
    target: "node22",
    logLevel: "silent"
  });
  const { orderQuickSwitchSessions } = await import(
    pathToFileURL(path.join(cacheDir, "session-order.mjs")).href
  );

  const sessions = [
    {
      id: "s-archived",
      path: "/a",
      cwd: "/w",
      name: "Archived Zeta",
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-04T12:00:00Z",
      messageCount: 1,
      isRunning: false
    },
    {
      id: "s-older-pinned",
      path: "/b",
      cwd: "/w",
      name: "Charlie",
      createdAt: "2026-12-02T00:00:00Z",
      updatedAt: "2026-12-04T08:00:00Z",
      messageCount: 1,
      isRunning: false
    },
    {
      id: "s-newest",
      path: "/c",
      cwd: "/w",
      name: "Bravo",
      createdAt: "2026-12-03T00:00:00Z",
      updatedAt: "2026-12-04T11:00:00Z",
      messageCount: 1,
      isRunning: false
    },
    {
      id: "s-alpha",
      path: "/d",
      cwd: "/w",
      name: "Alpha",
      createdAt: "2026-12-04T00:00:00Z",
      updatedAt: "2026-12-04T09:00:00Z",
      messageCount: 1,
      isRunning: false
    }
  ];
  const meta = {
    "s-archived": { archived: true, pinned: true },
    "s-older-pinned": { pinned: true },
    "s-newest": {},
    "s-alpha": {}
  };

  assert.deepEqual(
    orderQuickSwitchSessions(sessions, meta, "updated").map((s) => s.id),
    ["s-older-pinned", "s-newest", "s-alpha"]
  );
  assert.deepEqual(
    orderQuickSwitchSessions(sessions, meta, "created").map((s) => s.id),
    ["s-older-pinned", "s-alpha", "s-newest"]
  );
  assert.deepEqual(
    orderQuickSwitchSessions(sessions, meta, "name").map((s) => s.id),
    ["s-older-pinned", "s-alpha", "s-newest"]
  );
});
