import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { desktopRoot, loadMainModule, loadRendererLibModule, repoRoot } from "./load-main.mjs";

const {
  DEFAULT_TERMINAL_PREFS,
  TERMINAL_PREFS_KEY,
  TERMINAL_SHELL_OPTIONS,
  bufferEarlyPtyEvent,
  classifyTerminalKey,
  classifyWindowsTerminalKey,
  clearSyncedPtySize,
  clearTerminalReplaySnapshot,
  discardEarlyPtyEvents,
  drainEarlyPtyEvents,
  extractTerminalBufferSnapshot,
  filterConptyReplayFrame,
  formatTerminalReplayForWrite,
  getTerminalShortcutLabels,
  getXtermSearchDecorations,
  hasMountedPtyConsumer,
  hasTerminalReplaySnapshot,
  isConptyReplayRedrawFrame,
  isXtermRendererAlive,
  normalizeTerminalShell,
  pruneEarlyPtyEvents,
  pruneTerminalReplaySnapshots,
  readTerminalPrefs,
  readTerminalReplaySnapshot,
  registerMountedPtyConsumer,
  resolveTerminalPlatform,
  sanitizeTerminalExternalUrl,
  sanitizeTerminalReplayOutput,
  saveTerminalReplaySnapshot,
  stripConptyReplayClear,
  syncPtySizeIfNeeded,
  writeTerminalPrefs
} = await loadRendererLibModule("terminal-helpers");

const { NativeClient } = await loadMainModule("native-client");

test("sanitizeTerminalReplayOutput strips DSR queries and residual CPR sequences while keeping normal output", () => {
  assert.equal(sanitizeTerminalReplayOutput(""), "");

  const raw =
    "\x1b[6n\x1b[1;1RMicrosoft Windows [Version 10.0]\r\n\x1b[32mPS C:\\repo>\x1b[0m echo 中文\r\n\x1b[24;80R\x1b[?6n";
  const cleaned = sanitizeTerminalReplayOutput(raw);

  assert.equal(
    cleaned,
    "Microsoft Windows [Version 10.0]\r\n\x1b[32mPS C:\\repo>\x1b[0m echo 中文\r\n"
  );
  assert.equal(cleaned.includes("\x1b[6n"), false);
  assert.equal(cleaned.includes("\x1b[1;1R"), false);
  assert.equal(cleaned.includes("\x1b[24;80R"), false);

  const conptyRaw =
    "\x1b]0;PowerShell 7\x07\x1b]9;9;C:\\repo\x1b\\\x1b[?25l\x1b[2J\x1b[1;1H\x1b(B\x1b[36mPS>\x1b[0m ls\r\n\x1b[Kfile.ts\r\n\x1b[?25h\x1b[?1049l";
  const conptyClean = sanitizeTerminalReplayOutput(conptyRaw);
  assert.equal(conptyClean, "\x1b[36mPS>\x1b[0m ls\r\nfile.ts\r\n");

  const psReadLineAndBlankTail =
    "PS C:\\repo> \x1b[13;1Hecho BEFORE_MINIMIZE_LINE_1\x1b[13;28H\x1b[13;1Hecho BEFORE_MINIMIZE_LINE_1\r\nBEFORE_MINIMIZE_LINE_1\r\nPS C:\\repo>\r\n\r\n\r\n   \r\n";
  assert.equal(
    sanitizeTerminalReplayOutput(psReadLineAndBlankTail),
    "PS C:\\repo> echo BEFORE_MINIMIZE_LINE_1\r\nBEFORE_MINIMIZE_LINE_1\r\nPS C:\\repo>"
  );
  assert.equal(sanitizeTerminalReplayOutput("10%\r50%\r100%\r\n"), "100%\r\n");
  assert.equal(
    formatTerminalReplayForWrite("\x1b[36mPS>\x1b[0m \x1b[2Jecho hi\n\n"),
    "\x1b[36mPS>\x1b[0m \r\necho hi"
  );
  assert.equal(formatTerminalReplayForWrite("\x1b[36m\x1b[2J\x1b[1;1HPS> ls\n"), "\x1b[36mPS> ls");

  // extractTerminalBufferSnapshot：前导/尾空白剥离、24 个内部连续空行折叠为 <= 1 行、isWrapped 续行合并、maxLines 截断
  const mockRows = [
    { isWrapped: false, text: "" },
    { isWrapped: false, text: "   " },
    { isWrapped: false, text: "older line 0" },
    ...Array.from({ length: 24 }, () => ({ isWrapped: false, text: "  " })),
    { isWrapped: false, text: "echo BEFORE_MINIMIZE_LINE_" },
    { isWrapped: true, text: "1" },
    { isWrapped: false, text: "BEFORE_MINIMIZE_LINE_1" },
    { isWrapped: false, text: "PS C:\\repo> " },
    { isWrapped: false, text: "" },
    { isWrapped: false, text: "   " }
  ];
  const mockBuffer = {
    length: mockRows.length,
    getLine: (idx) => ({
      isWrapped: mockRows[idx].isWrapped,
      translateToString: (trimRight) => (trimRight ? mockRows[idx].text.replace(/\s+$/, "") : mockRows[idx].text)
    })
  };
  assert.equal(
    extractTerminalBufferSnapshot(mockBuffer),
    "older line 0\r\n\r\necho BEFORE_MINIMIZE_LINE_1\r\nBEFORE_MINIMIZE_LINE_1\r\nPS C:\\repo>"
  );
  assert.equal(
    extractTerminalBufferSnapshot(mockBuffer, 2),
    "BEFORE_MINIMIZE_LINE_1\r\nPS C:\\repo>"
  );
  assert.equal(
    extractTerminalBufferSnapshot(mockBuffer, 4),
    "echo BEFORE_MINIMIZE_LINE_1\r\nBEFORE_MINIMIZE_LINE_1\r\nPS C:\\repo>"
  );
  assert.equal(extractTerminalBufferSnapshot(null), "");

  // 快照缓存：save / has / read(无增量 & 含增量 & 忽略空白增量) / clear / prune
  saveTerminalReplaySnapshot("tab-keep", "line1\r\nPS>", 10);
  saveTerminalReplaySnapshot("tab-drop", "drop me", 7);
  assert.equal(hasTerminalReplaySnapshot("tab-keep"), true);
  assert.equal(readTerminalReplaySnapshot("tab-keep", "0123456789"), "line1\r\nPS>");
  assert.equal(readTerminalReplaySnapshot("tab-keep", "0123456789   \r\n\r\n"), "line1\r\nPS>");
  assert.equal(readTerminalReplaySnapshot("tab-keep", "0123456789echo hi\r\nhi\r\n\r\n"), "line1\r\nPS>\r\necho hi\r\nhi");
  pruneTerminalReplaySnapshots(new Set(["tab-keep"]));
  assert.equal(hasTerminalReplaySnapshot("tab-drop"), false);
  assert.equal(hasTerminalReplaySnapshot("tab-keep"), true);
  clearTerminalReplaySnapshot("tab-keep");
  assert.equal(hasTerminalReplaySnapshot("tab-keep"), false);
  assert.equal(readTerminalReplaySnapshot("tab-keep", "anything"), "");

  assert.equal(
    stripConptyReplayClear("\x1b[1;1H\x1b[J\x1b[0J\x1b[2J\x1b[3J\x1b[H\x1b[12;4f\x1b[36mPS>\x1b[0m ls\r\nfile.ts\r\n"),
    "\x1b[36mPS>\x1b[0m ls\r\nfile.ts\r\n"
  );
  assert.equal(stripConptyReplayClear("\x1b[1;1H\x1b[J"), "");

  assert.equal(isConptyReplayRedrawFrame("\x1b[2J"), true);
  assert.equal(isConptyReplayRedrawFrame("\x1b[J"), true);
  assert.equal(isConptyReplayRedrawFrame("\x1b[1;1HPS>"), true);
  assert.equal(isConptyReplayRedrawFrame("\x1b[38d"), true);
  assert.equal(isConptyReplayRedrawFrame("\x1b[5B"), true);
  assert.equal(isConptyReplayRedrawFrame("line\r\n\r\n\r\n\r\nPS>"), true);
  assert.equal(isConptyReplayRedrawFrame("normal output\r\n\r\nnext line\r\n"), false);
  assert.equal(isConptyReplayRedrawFrame("\x1b[32mINFO\x1b[0m ok\r\n"), false);

  const resizeCalls = [];
  const resizeStub = async (payload) => {
    resizeCalls.push(payload);
  };
  assert.equal(syncPtySizeIfNeeded("pty-sync-test", 80, 24, resizeStub), true);
  assert.equal(syncPtySizeIfNeeded("pty-sync-test", 80, 24, resizeStub), false);
  assert.equal(syncPtySizeIfNeeded("pty-sync-test", 82, 24, resizeStub), true);
  clearSyncedPtySize("pty-sync-test");
  assert.equal(syncPtySizeIfNeeded("pty-sync-test", 82, 24, resizeStub), true);
  clearSyncedPtySize("pty-sync-test");
  assert.equal(resizeCalls.length, 3);
});

test("classifyWindowsTerminalKey handles Windows Ctrl+C copy/SIGINT, Ctrl+V paste, and non-Windows passthrough", () => {
  const baseModifiers = { shiftKey: false, altKey: false, metaKey: false, type: "keydown" };

  // Windows 下有选区 Ctrl+C -> copy；无选区 Ctrl+C -> passthrough (SIGINT)
  assert.equal(
    classifyWindowsTerminalKey({ key: "c", ctrlKey: true, ...baseModifiers }, true, true),
    "copy"
  );
  assert.equal(
    classifyWindowsTerminalKey({ key: "C", ctrlKey: true, ...baseModifiers }, false, true),
    "passthrough"
  );
  assert.equal(
    classifyWindowsTerminalKey(
      { key: "C", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, type: "keydown" },
      true,
      true
    ),
    "copy"
  );

  // Windows 下 Ctrl+V / Ctrl+Shift+V -> paste，阻止原生 ^V
  assert.equal(
    classifyWindowsTerminalKey({ key: "v", ctrlKey: true, ...baseModifiers }, false, true),
    "paste"
  );
  assert.equal(
    classifyWindowsTerminalKey(
      { key: "V", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, type: "keydown" },
      true,
      true
    ),
    "paste"
  );

  // keyup 阶段与 Alt/Meta 组合必须 passthrough，防止重复粘贴或劫持 AltGr
  assert.equal(
    classifyWindowsTerminalKey(
      { key: "v", ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, type: "keyup" },
      false,
      true
    ),
    "passthrough"
  );
  assert.equal(
    classifyWindowsTerminalKey(
      { key: "v", ctrlKey: true, shiftKey: false, altKey: true, metaKey: false, type: "keydown" },
      false,
      true
    ),
    "passthrough"
  );

  // 非 Windows 平台统一 passthrough
  assert.equal(
    classifyWindowsTerminalKey({ key: "c", ctrlKey: true, ...baseModifiers }, true, false),
    "passthrough"
  );
  assert.equal(
    classifyWindowsTerminalKey({ key: "v", ctrlKey: true, ...baseModifiers }, false, false),
    "passthrough"
  );
});

test("classifyTerminalKey supports cross-platform copy, paste, SIGINT passthrough, and noop guards", () => {
  const keydown = { shiftKey: false, altKey: false, metaKey: false, type: "keydown" };

  // Windows: Ctrl+C (选区 copy / 无选区 SIGINT passthrough), Ctrl+Shift+C (无选区 noop), Ctrl+V/Ctrl+Shift+V, Ctrl/Shift+Insert
  assert.equal(classifyTerminalKey({ key: "c", ctrlKey: true, ...keydown }, true, "win32"), "copy");
  assert.equal(classifyTerminalKey({ key: "c", ctrlKey: true, ...keydown }, false, "win32"), "passthrough");
  assert.equal(
    classifyTerminalKey({ key: "C", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, type: "keydown" }, true, "win32"),
    "copy"
  );
  assert.equal(
    classifyTerminalKey({ key: "C", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, type: "keydown" }, false, "win32"),
    "noop"
  );
  assert.equal(classifyTerminalKey({ key: "v", ctrlKey: true, ...keydown }, false, "win32"), "paste");
  assert.equal(
    classifyTerminalKey({ key: "V", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, type: "keydown" }, false, "win32"),
    "paste"
  );
  assert.equal(classifyTerminalKey({ key: "Insert", ctrlKey: true, ...keydown }, true, "win32"), "copy");
  assert.equal(classifyTerminalKey({ key: "Insert", ctrlKey: true, ...keydown }, false, "win32"), "noop");
  assert.equal(
    classifyTerminalKey({ key: "Insert", ctrlKey: false, shiftKey: true, altKey: false, metaKey: false, type: "keydown" }, false, "win32"),
    "paste"
  );
  // classifyWindowsTerminalKey 复用 Windows 新增强行为
  assert.equal(
    classifyWindowsTerminalKey({ key: "C", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, type: "keydown" }, false, true),
    "noop"
  );
  assert.equal(classifyWindowsTerminalKey({ key: "Insert", ctrlKey: true, ...keydown }, true, true), "copy");
  assert.equal(
    classifyWindowsTerminalKey({ key: "Insert", ctrlKey: false, shiftKey: true, altKey: false, metaKey: false, type: "keydown" }, false, true),
    "paste"
  );

  // macOS: Meta+C / Meta+V，同时保留 Ctrl+C 与 Ctrl+V 给终端
  assert.equal(
    classifyTerminalKey({ key: "c", ctrlKey: false, shiftKey: false, altKey: false, metaKey: true, type: "keydown" }, true, "darwin"),
    "copy"
  );
  assert.equal(
    classifyTerminalKey({ key: "c", ctrlKey: false, shiftKey: false, altKey: false, metaKey: true, type: "keydown" }, false, "darwin"),
    "noop"
  );
  assert.equal(
    classifyTerminalKey({ key: "v", ctrlKey: false, shiftKey: false, altKey: false, metaKey: true, type: "keydown" }, false, "darwin"),
    "paste"
  );
  assert.equal(classifyTerminalKey({ key: "c", ctrlKey: true, ...keydown }, true, "darwin"), "passthrough");
  assert.equal(classifyTerminalKey({ key: "v", ctrlKey: true, ...keydown }, false, "darwin"), "passthrough");

  // Linux: Ctrl+Shift+C / Ctrl+Shift+V / Ctrl+Insert / Shift+Insert，保留 Ctrl+C / Ctrl+V 给终端
  assert.equal(
    classifyTerminalKey({ key: "C", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, type: "keydown" }, true, "linux"),
    "copy"
  );
  assert.equal(
    classifyTerminalKey({ key: "C", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, type: "keydown" }, false, "linux"),
    "noop"
  );
  assert.equal(
    classifyTerminalKey({ key: "V", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, type: "keydown" }, false, "linux"),
    "paste"
  );
  assert.equal(classifyTerminalKey({ key: "Insert", ctrlKey: true, ...keydown }, true, "linux"), "copy");
  assert.equal(classifyTerminalKey({ key: "Insert", ctrlKey: true, ...keydown }, false, "linux"), "noop");
  assert.equal(
    classifyTerminalKey({ key: "Insert", ctrlKey: false, shiftKey: true, altKey: false, metaKey: false, type: "keydown" }, false, "linux"),
    "paste"
  );
  assert.equal(classifyTerminalKey({ key: "c", ctrlKey: true, ...keydown }, true, "linux"), "passthrough");
  assert.equal(classifyTerminalKey({ key: "v", ctrlKey: true, ...keydown }, false, "linux"), "passthrough");

  // 平台展示标签与解析辅助
  assert.deepEqual(getTerminalShortcutLabels("win32"), { copy: "Ctrl+C", paste: "Ctrl+V" });
  assert.deepEqual(getTerminalShortcutLabels("darwin"), { copy: "⌘+C", paste: "⌘+V" });
  assert.deepEqual(getTerminalShortcutLabels("linux"), { copy: "Ctrl+Shift+C", paste: "Ctrl+Shift+V" });
  assert.equal(resolveTerminalPlatform("win32"), "win32");
  assert.equal(resolveTerminalPlatform("darwin"), "darwin");
  assert.equal(resolveTerminalPlatform("linux"), "linux");
});

test("TERMINAL_SHELL_OPTIONS and TerminalPrefs persistence handle defaultShell safely", () => {
  const values = TERMINAL_SHELL_OPTIONS.map((item) => item.value);
  assert.deepEqual(values, ["", "pwsh", "powershell", "cmd", "git-bash"]);
  for (const item of TERMINAL_SHELL_OPTIONS) {
    assert.ok(item.label.length > 0);
    assert.ok(item.labelZh.length > 0);
  }

  assert.equal(normalizeTerminalShell("pwsh"), "pwsh");
  assert.equal(normalizeTerminalShell("  GIT-BASH "), "git-bash");
  assert.equal(normalizeTerminalShell("unknown-shell"), "");
  assert.equal(normalizeTerminalShell(null), "");

  const store = new Map();
  const mockStorage = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, val) => store.set(key, val)
  };

  assert.deepEqual(readTerminalPrefs(mockStorage), DEFAULT_TERMINAL_PREFS);

  writeTerminalPrefs(
    {
      cursorStyle: "bar",
      cursorBlink: false,
      copyOnSelect: true,
      scrollback: 10000,
      defaultShell: "git-bash"
    },
    mockStorage
  );
  assert.deepEqual(readTerminalPrefs(mockStorage), {
    cursorStyle: "bar",
    cursorBlink: false,
    copyOnSelect: true,
    scrollback: 10000,
    defaultShell: "git-bash"
  });

  // 损坏 JSON 或非法字段回退默认而不抛错
  store.set(TERMINAL_PREFS_KEY, "{broken json");
  assert.deepEqual(readTerminalPrefs(mockStorage), DEFAULT_TERMINAL_PREFS);

  store.set(
    TERMINAL_PREFS_KEY,
    JSON.stringify({ cursorStyle: "underline", defaultShell: "/bin/evil", scrollback: 999 })
  );
  assert.deepEqual(readTerminalPrefs(mockStorage), {
    cursorStyle: "underline",
    cursorBlink: true,
    copyOnSelect: false,
    scrollback: 4000,
    defaultShell: ""
  });
});

test("NativeClient logs bounded throttled warnings on malformed stdout lines and keeps serving RPC", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-native-malformed-"));
  const mockScript = path.join(tempDir, "mock-malformed.mjs");
  fs.writeFileSync(
    mockScript,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "health.ping") {
    process.stdout.write("not-json-banner-" + "x".repeat(240) + "\\n");
    process.stdout.write("second-bad-line\\n");
    process.stdout.write("third-bad-line\\n");
    process.stdout.write("12345\\n");
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { version: "0.1.0-malformed" } }) + "\\n");
  }
});
    `.trim(),
    "utf8"
  );

  const dummyBin = path.join(tempDir, "mock-malformed.bin");
  fs.writeFileSync(dummyBin, "mock", "utf8");

  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => {
    warnings.push(args.map((a) => String(a)).join(" "));
  };

  const client = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: dummyBin,
    spawnImpl: (_cmd, _args, opts) => spawn(process.execPath, [mockScript], opts)
  });

  t.after(async () => {
    console.warn = originalWarn;
    await client.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const health = await client.health();
  assert.equal(health.ok, true);
  assert.equal(health.engine, "rust");
  assert.equal(health.version, "0.1.0-malformed");

  // 4 条连续畸形 stdout 行应被节流为 1 条带截断预览的诊断警告
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /\[NativeClient\] Ignoring malformed stdout line/);
  assert.ok(warnings[0].includes("..."));
  assert.ok(warnings[0].length < 300);
});

test("TerminalPane dual-path clipboard helpers prioritize Electron IPC and fall back to navigator.clipboard", async (t) => {
  const cacheBase = path.join(desktopRoot, "node_modules", ".cache");
  fs.mkdirSync(cacheBase, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(cacheBase, `equaxis-term-clipboard-${process.pid}-`));
  const outFile = path.join(tempDir, "terminal-pane.mjs");
  const xtermStubPlugin = {
    name: "stub-xterm",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^@xterm\// }, (args) => ({
        path: args.path,
        namespace: "stub-xterm"
      }));
      pluginBuild.onLoad({ filter: /.*/, namespace: "stub-xterm" }, () => ({
        contents: `
          export class Terminal {}
          export class FitAddon {}
          export class WebglAddon {}
          export class SearchAddon {}
          export class WebLinksAddon {}
        `,
        loader: "js"
      }));
    }
  };
  await build({
    entryPoints: [path.join(desktopRoot, "src", "renderer", "components", "TerminalPane.tsx")],
    outfile: outFile,
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2022",
    tsconfig: path.join(desktopRoot, "tsconfig.json"),
    plugins: [xtermStubPlugin],
    external: ["react", "react/*", "react-dom", "react-dom/*", "lucide-react", "zustand", "zustand/*"],
    logLevel: "silent"
  });
  const { TerminalPane, readTerminalClipboardText, writeTerminalClipboardText } = await import(
    pathToFileURL(outFile).href
  );

  const prevNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  t.after(() => {
    if (prevNavigatorDesc) Object.defineProperty(globalThis, "navigator", prevNavigatorDesc);
    else delete globalThis.navigator;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const setMockClipboard = (clip) => {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: clip ? { clipboard: clip } : {}
    });
  };

  // 1. 优先使用受信任 IPC clipboardReadText / clipboardWriteText
  let webReadCalled = 0;
  let webWriteCalled = 0;
  setMockClipboard({
    readText: async () => {
      webReadCalled += 1;
      return "from-web";
    },
    writeText: async () => {
      webWriteCalled += 1;
    }
  });
  const ipcWritten = [];
  const ipcApi = {
    clipboardReadText: async () => "from-ipc",
    clipboardWriteText: async (text) => {
      ipcWritten.push(text);
    }
  };
  assert.equal(await readTerminalClipboardText(ipcApi), "from-ipc");
  assert.equal(await writeTerminalClipboardText("hello-ipc", ipcApi), true);
  assert.deepEqual(ipcWritten, ["hello-ipc"]);
  assert.equal(webReadCalled, 0);
  assert.equal(webWriteCalled, 0);

  // 2. IPC 不可用或抛错时回退 navigator.clipboard
  const webWritten = [];
  setMockClipboard({
    readText: async () => "from-web-fallback",
    writeText: async (text) => {
      webWritten.push(text);
    }
  });
  const failingApi = {
    clipboardReadText: async () => {
      throw new Error("ipc read failed");
    },
    clipboardWriteText: async () => {
      throw new Error("ipc write failed");
    }
  };
  assert.equal(await readTerminalClipboardText(failingApi), "from-web-fallback");
  assert.equal(await readTerminalClipboardText({}), "from-web-fallback");
  assert.equal(await writeTerminalClipboardText("hello-web", failingApi), true);
  assert.equal(await writeTerminalClipboardText("hello-web-2", {}), true);
  assert.deepEqual(webWritten, ["hello-web", "hello-web-2"]);

  // 3. 空文本写入与双路均不可用时安全降级不抛错
  assert.equal(await writeTerminalClipboardText("", ipcApi), false);
  setMockClipboard({
    readText: async () => {
      throw new Error("denied");
    },
    writeText: async () => {
      throw new Error("denied");
    }
  });
  assert.equal(await readTerminalClipboardText(failingApi), "");
  assert.equal(await writeTerminalClipboardText("fail-both", failingApi), false);
  setMockClipboard(null);
  assert.equal(await readTerminalClipboardText({}), "");
  assert.equal(await writeTerminalClipboardText("no-api", {}), false);

  // 4. 运行期快捷键分类与平台提示文案契约校验（替代静态源码字符串扫描）
  assert.equal(typeof TerminalPane, "function");
  assert.deepEqual(getTerminalShortcutLabels("win32"), { copy: "Ctrl+C", paste: "Ctrl+V" });
  assert.deepEqual(getTerminalShortcutLabels("darwin"), { copy: "⌘+C", paste: "⌘+V" });
  assert.deepEqual(getTerminalShortcutLabels("linux"), { copy: "Ctrl+Shift+C", paste: "Ctrl+Shift+V" });
  assert.equal(resolveTerminalPlatform("win32"), "win32");
  assert.equal(resolveTerminalPlatform("darwin"), "darwin");
  assert.equal(resolveTerminalPlatform("linux"), "linux");
  assert.equal(
    classifyTerminalKey({ key: "c", ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, type: "keydown" }, true, "win32"),
    "copy"
  );
  assert.equal(
    classifyTerminalKey({ key: "c", ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, type: "keydown" }, false, "win32"),
    "passthrough"
  );
  assert.equal(
    classifyTerminalKey({ key: "v", ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, type: "keydown" }, false, "win32"),
    "paste"
  );
  assert.equal(
    classifyTerminalKey({ key: "v", ctrlKey: false, shiftKey: false, altKey: false, metaKey: true, type: "keydown" }, false, "darwin"),
    "paste"
  );
  assert.equal(
    classifyTerminalKey({ key: "C", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, type: "keydown" }, true, "linux"),
    "copy"
  );
  assert.equal(
    classifyTerminalKey({ key: "C", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, type: "keydown" }, false, "win32"),
    "noop"
  );
  assert.equal(
    classifyTerminalKey({ key: "c", ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, type: "keyup" }, true, "win32"),
    "passthrough"
  );
});

test("P1-3: 终端单调游标在缓冲满容后完整追回增量，且 ConPTY 保护窗口保留混合错误帧、丢弃纯清屏帧", () => {
  // 1) 复现 4,500 与 12,000 上限满缓冲场景：使用单调递增 outputCursor 绝不因长度封顶而丢失或截断新增输出
  const tailWin = 12_000;
  for (const capCase of [4495, 4500, 12_000]) {
    const initialBuf = "X".repeat(capCase);
    const delta = "\r\nBACKGROUND_DONE";
    const combined = `${initialBuf}${delta}`;
    const trimmedRecent = combined.length > tailWin ? combined.slice(combined.length - tailWin) : combined;
    const nextCursor = capCase + delta.length;

    saveTerminalReplaySnapshot(`tab-cap-${capCase}`, "SCREEN_BEFORE", capCase);
    const recovered = readTerminalReplaySnapshot(`tab-cap-${capCase}`, trimmedRecent, nextCursor);
    assert.equal(
      recovered,
      "SCREEN_BEFORE\r\nBACKGROUND_DONE",
      `缓冲达到 ${capCase} 时单调游标必须完整恢复 BACKGROUND_DONE`
    );
    clearTerminalReplaySnapshot(`tab-cap-${capCase}`);
  }

  // 2) filterConptyReplayFrame：纯清屏+空行帧与单独 DSR/CPR 帧丢弃；同 row 重复重绘消重；跨行重绘保留所有真实报错
  assert.equal(filterConptyReplayFrame("\x1b[2J\x1b[1;1H\r\n\r\n\r\n\r\n"), "");
  assert.equal(filterConptyReplayFrame("\x1b[6n"), "");
  assert.equal(filterConptyReplayFrame("\x1b[?6n"), "");
  assert.equal(filterConptyReplayFrame("\x1b[1;1R"), "");
  assert.equal(filterConptyReplayFrame("\x1b[24;80R"), "");
  assert.equal(
    filterConptyReplayFrame("\x1b[13;1HPS C:\\repo> \x1b[13;1HPS C:\\repo> echo ok\r\n"),
    "PS C:\\repo> echo ok\r\n"
  );
  assert.equal(
    filterConptyReplayFrame("\x1b[2J\x1b[1;1H\x1b[31mError: EACCES\x1b[0m\r\n"),
    "\x1b[31mError: EACCES\x1b[0m\r\n"
  );
  assert.equal(filterConptyReplayFrame("\x1b[32mnormal line\x1b[0m\r\n"), "\x1b[32mnormal line\x1b[0m\r\n");

  // 3) R7 反例：第1行 -> 第2行报错 -> 回到第1行重绘，不得跨第2行把 Error: EACCES 误删
  const crossRowRaw = "\x1b[1;1HA \x1b[2;1HError: EACCES \x1b[1;1HB";
  const crossRowSanitized = sanitizeTerminalReplayOutput(crossRowRaw);
  assert.ok(crossRowSanitized.includes("Error: EACCES"), `实际输出丢失报错: ${crossRowSanitized}`);
  assert.ok(crossRowSanitized.includes("B"), `实际输出丢失重绘B: ${crossRowSanitized}`);
  const crossRowFiltered = filterConptyReplayFrame(crossRowRaw);
  assert.ok(crossRowFiltered.includes("Error: EACCES"), `实时过滤丢失报错: ${crossRowFiltered}`);
});

test("Step5 P1-F: 跨行 H/f 物理行边界防止孤立 \\r 跨行擦错、不粘连，且完整兼容 C1 \\x9b 与行内 DSR/CPR", () => {
  // 1) \r 只能覆盖当前物理行，禁止跨越 \x1b[2;1H 把 Line1 擦掉
  assert.equal(sanitizeTerminalReplayOutput("\x1b[1;1HLine1\x1b[2;1HLine2\rOverwrite"), "Line1\r\nOverwrite");

  // 2) 第2行报错 -> 回到第1行 + \r 重绘提示符，或者 2J + \r：必须保留 Error: EACCES 且分行不粘连
  const sanitizedPrompt = sanitizeTerminalReplayOutput("\x1b[2;1HError: EACCES\x1b[1;1H\rPrompt");
  assert.equal(sanitizedPrompt, "Error: EACCES\r\nPrompt");
  const filteredPrompt = filterConptyReplayFrame("\x1b[2;1HError: EACCES\x1b[1;1H\rPrompt");
  assert.equal(filteredPrompt, "Error: EACCES\r\nPrompt");
  assert.equal(sanitizeTerminalReplayOutput("\x1b[2;1HError: EACCES\x1b[2J\rPrompt"), "Error: EACCES\r\nPrompt");
  assert.equal(stripConptyReplayClear("\x1b[1;1HA\x1b[2;1HError: EACCES\x1b[1;1H\rB"), "A\r\nError: EACCES\r\nB");

  // 3) C1 控制码 (\u009b) 兼容：跨行保留报错不误吞、同 row 消重、DSR/CPR 纯帧丢弃
  assert.equal(
    sanitizeTerminalReplayOutput("\u009b1;1HA\u009b2;1HError: C1\u009b1;1H\rB"),
    "A\r\nError: C1\r\nB"
  );
  assert.equal(
    filterConptyReplayFrame("\u009b13;1HPS> \u009b13;1HPS> ok\r\n"),
    "PS> ok\r\n"
  );
  assert.equal(filterConptyReplayFrame("\u009b6n"), "");
  assert.equal(filterConptyReplayFrame("\u009b24;80R"), "");

  // 4) 同 row 重绘内部夹杂 DSR/CPR 探测序列时仍能准确消重
  assert.equal(
    sanitizeTerminalReplayOutput("\x1b[13;1HPS> \x1b[6n\x1b[13;5R\x1b[13;1HPS> echo ok\r\n"),
    "PS> echo ok\r\n"
  );

  // 5) Step5 R7 新反例：真换行后定位不清空物理行跟踪、无参 E/F 默认 1、相对垂直移动 A/B、VPA d 与定位前孤立 \r 隔离
  const cases = [
    ["\u009b2;1HHeader\r\nError: C1\u009b1;1H\rPrompt", "Header\r\nError: C1\r\nPrompt"],
    ["\u009b2;1HError: C1\u009bE\rPrompt", "Error: C1\r\nPrompt"],
    ["\u009b2;1HError: C1\u009bF\rPrompt", "Error: C1\r\nPrompt"],
    ["\u009b2;1HError: C1\u009b1B\rPrompt", "Error: C1\r\nPrompt"],
    ["\u009b2;1HError: C1\u009b1A\rPrompt", "Error: C1\r\nPrompt"],
    ["\u009b2;1HError: C1\u009b1d\rPrompt", "Error: C1\r\nPrompt"],
    ["\u009b1;1HLine1\r\u009b2;1HLine2", "Line1\r\nLine2"]
  ];
  for (const [rawInput, expected] of cases) {
    assert.equal(sanitizeTerminalReplayOutput(rawInput), expected, `sanitize 失败: ${JSON.stringify(rawInput)}`);
    assert.equal(stripConptyReplayClear(rawInput), expected, `stripClear 失败: ${JSON.stringify(rawInput)}`);
    assert.equal(filterConptyReplayFrame(rawInput), expected, `filterFrame 失败: ${JSON.stringify(rawInput)}`);
  }
});

test("Step6 F09: ConPTY \\r 后紧跟纯 SGR 控制码与前导 \\n 后绝对定位均完整保留 Error 文本", () => {
  // 反例 1：\r 后紧跟纯 SGR \x1b[0m 后跨行回跳，不得抹除前序 Error: EACCES
  const sgrCounterexample = "\x1b[2;1HError: EACCES\r\x1b[0m\x1b[1;1H\rPrompt";
  const sanitizedSgr = sanitizeTerminalReplayOutput(sgrCounterexample);
  const filteredSgr = filterConptyReplayFrame(sgrCounterexample);
  const strippedSgr = stripConptyReplayClear(sgrCounterexample);
  assert.equal(sanitizedSgr, "Error: EACCES\x1b[0m\r\nPrompt");
  assert.equal(filteredSgr, "Error: EACCES\x1b[0m\r\nPrompt");
  assert.equal(strippedSgr, "Error: EACCES\x1b[0m\r\nPrompt");
  assert.ok(sanitizedSgr.includes("Error: EACCES") && sanitizedSgr.includes("Prompt"));
  assert.ok(filteredSgr.includes("Error: EACCES") && filteredSgr.includes("Prompt"));

  // 反例 2：前导 \n 后紧接 Error 再回到第 1 行重绘，不得吞掉 Error
  const leadingNewlineCounterexample = "\nError\x1b[1;1H\rPrompt";
  const sanitizedLeadingNl = sanitizeTerminalReplayOutput(leadingNewlineCounterexample);
  const filteredLeadingNl = filterConptyReplayFrame(leadingNewlineCounterexample);
  const strippedLeadingNl = stripConptyReplayClear(leadingNewlineCounterexample);
  assert.equal(sanitizedLeadingNl, "\nError\r\nPrompt");
  assert.equal(filteredLeadingNl, "\nError\r\nPrompt");
  assert.equal(strippedLeadingNl, "\nError\r\nPrompt");
  assert.ok(sanitizedLeadingNl.includes("Error") && sanitizedLeadingNl.includes("Prompt"));
  assert.ok(filteredLeadingNl.includes("Error") && filteredLeadingNl.includes("Prompt"));

  // 同行可见文本覆写 vs 纯 SGR 样式保留、行首纯 SGR 不插空行
  assert.equal(
    sanitizeTerminalReplayOutput("\x1b[2;1H\x1b[31mold\r\x1b[32mnew\r\x1b[0m\x1b[1;1H\rPrompt"),
    "\x1b[32mnew\x1b[0m\r\nPrompt"
  );
  assert.equal(
    filterConptyReplayFrame("\x1b[2;1H\x1b[31mold\r\x1b[32mnew\r\x1b[0m\x1b[1;1H\rPrompt"),
    "\x1b[32mnew\x1b[0m\r\nPrompt"
  );
  assert.equal(
    sanitizeTerminalReplayOutput("\x1b[31mold\r\x1b[32mnew\r\x1b[0m\r\nPrompt"),
    "\x1b[32mnew\x1b[0m\r\nPrompt"
  );
  assert.equal(sanitizeTerminalReplayOutput("Error\r\x1b[0m\r\nNext"), "Error\x1b[0m\r\nNext");
  assert.equal(sanitizeTerminalReplayOutput("\n\x1b[31mError\x1b[1;1H\rPrompt"), "\n\x1b[31mError\r\nPrompt");
  assert.equal(sanitizeTerminalReplayOutput("\x1b[2;1H\r\x1b[0m\x1b[1;1H\rPrompt"), "\x1b[0mPrompt");
});

test("terminal search shortcut, URL sanitizer, early PTY event buffer and mounted consumer refcount", () => {
  // 搜索快捷键：macOS Cmd+F、Win/Linux Ctrl+Shift+F；普通 Ctrl+F 透传给 shell/vim
  assert.equal(
    classifyTerminalKey({ key: "f", ctrlKey: false, shiftKey: false, altKey: false, metaKey: true, type: "keydown" }, false, "darwin"),
    "search"
  );
  assert.equal(
    classifyTerminalKey({ key: "F", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, type: "keydown" }, false, "win32"),
    "search"
  );
  assert.equal(
    classifyTerminalKey({ key: "f", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, type: "keydown" }, false, "linux"),
    "search"
  );
  assert.equal(
    classifyTerminalKey({ key: "f", ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, type: "keydown" }, false, "win32"),
    "passthrough"
  );
  assert.equal(
    classifyTerminalKey({ key: "f", ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, type: "keydown" }, false, "linux"),
    "passthrough"
  );

  // 搜索高亮配色必须为 #RRGGBB
  for (const theme of ["obsidian", "celadon", "atelier"]) {
    const deco = getXtermSearchDecorations(theme);
    assert.match(deco.matchBackground, /^#[0-9A-Fa-f]{6}$/);
    assert.match(deco.activeMatchBackground, /^#[0-9A-Fa-f]{6}$/);
  }
  assert.equal(getXtermSearchDecorations("atelier").activeMatchBackground, "#9D4219");

  // 终端外链校验仅放行无内嵌凭据的 http/https
  assert.equal(sanitizeTerminalExternalUrl("https://example.com/a?b=1"), "https://example.com/a?b=1");
  assert.equal(sanitizeTerminalExternalUrl("http://localhost:3000/"), "http://localhost:3000/");
  assert.equal(sanitizeTerminalExternalUrl("javascript:alert(1)"), null);
  assert.equal(sanitizeTerminalExternalUrl("file:///C:/Windows/win.ini"), null);
  assert.equal(sanitizeTerminalExternalUrl("https://user:pass@example.com/"), null);
  assert.equal(sanitizeTerminalExternalUrl("not a url"), null);

  // 早到 PTY 事件缓冲：保序、exit 去重、上限与 TTL 清理
  bufferEarlyPtyEvent("pty-early-1", { kind: "data", dataBase64: "G1s2bg==" }, 1000);
  bufferEarlyPtyEvent("pty-early-1", { kind: "exit", code: 0 }, 1001);
  bufferEarlyPtyEvent("pty-early-1", { kind: "exit", code: 1 }, 1002);
  assert.deepEqual(drainEarlyPtyEvents("pty-early-1"), [
    { kind: "data", dataBase64: "G1s2bg==" },
    { kind: "exit", code: 0 }
  ]);
  assert.deepEqual(drainEarlyPtyEvents("pty-early-1"), []);

  bufferEarlyPtyEvent("pty-early-ttl", { kind: "data", dataBase64: "AA==" }, 1000);
  pruneEarlyPtyEvents(7000);
  assert.deepEqual(drainEarlyPtyEvents("pty-early-ttl"), []);

  bufferEarlyPtyEvent("pty-early-drop", { kind: "data", dataBase64: "AA==" }, 1000);
  discardEarlyPtyEvents("pty-early-drop");
  assert.deepEqual(drainEarlyPtyEvents("pty-early-drop"), []);

  for (let i = 0; i < 80; i += 1) {
    bufferEarlyPtyEvent("pty-early-cap", { kind: "data", dataBase64: "AA==" }, 1000);
  }
  assert.equal(drainEarlyPtyEvents("pty-early-cap").length, 64);

  // 挂载消费者引用计数：多次释放幂等、重叠挂载不误清
  assert.equal(hasMountedPtyConsumer("pty-c1"), false);
  const rel1 = registerMountedPtyConsumer("pty-c1");
  const rel2 = registerMountedPtyConsumer("pty-c1");
  assert.equal(hasMountedPtyConsumer("pty-c1"), true);
  rel1();
  rel1();
  assert.equal(hasMountedPtyConsumer("pty-c1"), true);
  rel2();
  assert.equal(hasMountedPtyConsumer("pty-c1"), false);
});

test("isXtermRendererAlive 拦截已销毁或无渲染器实例，且非 SGR CSI 拆分清洗保持完整语义", () => {
  assert.equal(isXtermRendererAlive(null), false);
  assert.equal(isXtermRendererAlive({ element: null }), false);
  assert.equal(isXtermRendererAlive({ element: {}, _core: { _renderService: { hasRenderer: () => true } } }, true), false);
  assert.equal(isXtermRendererAlive({ element: {}, _core: { _renderService: { hasRenderer: () => false } } }, false), false);
  assert.equal(isXtermRendererAlive({ element: {}, _core: { _renderService: { hasRenderer: () => true } } }, false), true);
  assert.equal(isXtermRendererAlive({ element: {} }, false), true);

  // 非 SGR CSI（擦行/隐藏光标/定位）均被清洗，普通文本与 SGR 颜色码完整保留
  const mixed = "\u001b[?25l\u001b[2K\u001b[32mPASS\u001b[0m\u001b[1;1H done";
  assert.equal(sanitizeTerminalReplayOutput(mixed), "\u001b[32mPASS\u001b[0m done");
});
