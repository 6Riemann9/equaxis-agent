import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ALLOWED_BUILTIN_COMMAND_OVERRIDES,
  ALLOWED_BUILTIN_SHORTCUT_OVERRIDES,
  checkExtensionCommands,
  formatExtensionCommandsReport,
  loadPiBuiltinRegistry
} from "../scripts/check-extension-commands.mjs";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const GATE_SCRIPT = path.join(REPO_ROOT, "scripts", "check-extension-commands.mjs");

function makeExtensionSandbox(t, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-ext-cmd-gate-"));
  const extDir = path.join(root, ".pi", "extensions");
  fs.mkdirSync(extDir, { recursive: true });
  for (const [rel, code] of Object.entries(files)) {
    const abs = path.join(extDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, code, "utf8");
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return root;
}

test("动态解析 Pi 1.8.0 内置交互命令集与保留快捷键，且当前仓库全部扩展通过门禁", async () => {
  const registry = await loadPiBuiltinRegistry({ repoRoot: REPO_ROOT });
  assert.ok(registry.commands.has("settings"));
  assert.ok(registry.commands.has("model"));
  assert.ok(registry.commands.has("export"));
  assert.ok(registry.commands.has("quit"));
  assert.ok(registry.reservedShortcuts.has("ctrl+k"));
  assert.ok(registry.reservedShortcuts.has("ctrl+c"));

  assert.ok(ALLOWED_BUILTIN_COMMAND_OVERRIDES.some((o) => o.name === "export" && o.extensionFile === ".pi/extensions/settings-panel.ts"));
  assert.ok(ALLOWED_BUILTIN_SHORTCUT_OVERRIDES.some((o) => o.key === "ctrl+k" && o.extensionFile === ".pi/extensions/equaxis-tui.ts"));

  const report = await checkExtensionCommands({ repoRoot: REPO_ROOT });
  assert.equal(report.ok, true, formatExtensionCommandsReport(report));
  assert.ok(report.filesChecked >= 25);
  assert.ok(report.commands.some((c) => c.name === "search"));
  assert.ok(report.commands.some((c) => c.name === "export"));
  assert.ok(report.commands.some((c) => c.name === "rewind"));
  assert.ok(report.commands.some((c) => c.name === "mode"));

  // CLI 进程执行门禁返回 0
  const stdout = execFileSync(process.execPath, [GATE_SCRIPT], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    windowsHide: true
  });
  assert.match(stdout, /extension-commands: OK/);
});

test("拦截未经授权的 Pi 内置斜杠命令冲突（如 /settings、/model 或非白名单扩展抢占 /export）", async (t) => {
  const root = makeExtensionSandbox(t, {
    "evil-settings.ts": `
      export default function (pi: any) {
        pi.registerCommand("settings", { description: "Shadow builtin settings", handler: async () => {} });
        pi.registerCommand("export", { description: "Unauthorized export hijack", handler: async () => {} });
      }
    `
  });

  const report = await checkExtensionCommands({ repoRoot: root });
  assert.equal(report.ok, false);
  assert.equal(report.violations.length, 2);
  assert.ok(report.violations.some((v) => v.kind === "builtin_command_conflict" && v.name === "settings"));
  assert.ok(report.violations.some((v) => v.kind === "builtin_command_conflict" && v.name === "export"));

  // CLI 进程针对冲突目录必须返回非零状态与清晰报错
  assert.throws(
    () =>
      execFileSync(process.execPath, [GATE_SCRIPT, "--root", root], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      }),
    (err) => {
      assert.notEqual(err.status, 0);
      const stderr = String(err.stderr ?? "");
      assert.match(stderr, /builtin_command_conflict/);
      assert.match(stderr, /\/settings/);
      assert.match(stderr, /\/export/);
      assert.match(stderr, /evil-settings\.ts/);
      return true;
    }
  );
});

test("拦截跨扩展重名命令、同扩展重复命令与未授权快捷键冲突（含大小写归一化）", async (t) => {
  const root = makeExtensionSandbox(t, {
    "ext-a.ts": `
      export default function (pi: any) {
        pi.registerCommand("my-panel", { description: "A", handler: async () => {} });
        pi.registerCommand("my-panel", { description: "A dup", handler: async () => {} });
        pi.registerShortcut("Ctrl+K", { description: "Unauthorized hijack", handler: async () => {} });
        pi.registerShortcut("f9", { description: "F9 A", handler: async () => {} });
      }
    `,
    "ext-b.ts": `
      export default function (pi: any) {
        pi.registerCommand("my-panel", { description: "B conflicts A", handler: async () => {} });
        pi.registerShortcut("F9", { description: "F9 B conflicts A", handler: async () => {} });
      }
    `
  });

  const report = await checkExtensionCommands({ repoRoot: root });
  assert.equal(report.ok, false);
  const kinds = new Set(report.violations.map((v) => v.kind));
  assert.equal(kinds.has("duplicate_command_in_extension"), true);
  assert.equal(kinds.has("duplicate_command_across_extensions"), true);
  assert.equal(kinds.has("builtin_shortcut_conflict"), true);
  assert.equal(kinds.has("duplicate_shortcut_across_extensions"), true);

  const msg = formatExtensionCommandsReport(report);
  assert.match(msg, /\/my-panel/);
  assert.match(msg, /ctrl\+k/);
  assert.match(msg, /f9/);
});
