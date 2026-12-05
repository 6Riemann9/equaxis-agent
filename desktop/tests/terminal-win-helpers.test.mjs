import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { desktopRoot, loadMainModule, loadRendererLibModule, repoRoot } from "./load-main.mjs";

const {
  DEFAULT_TERMINAL_PREFS,
  TERMINAL_PREFS_KEY,
  TERMINAL_SHELL_OPTIONS,
  classifyWindowsTerminalKey,
  normalizeTerminalShell,
  readTerminalPrefs,
  sanitizeTerminalReplayOutput,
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
