import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkArchitectureDeps } from "../../scripts/check-arch-deps.mjs";
import { countFileLines } from "../../scripts/check-file-size.mjs";
import { desktopRoot, loadMainModule, repoRoot } from "./load-main.mjs";

const EXPECTED_PUBLIC_EXPORTS = [
  "defaultEquaxisHomeDir",
  "defaultSettingsPath",
  "defaultHooksConfigPath",
  "defaultMcpServersPath",
  "defaultUserSkillsDir",
  "defaultCoworkArtifactsDir",
  "defaultBrowserProfileDir",
  "createDefaultDesktopSettings",
  "readDesktopSettings",
  "updateDesktopSettings",
  "exportSettingsBundle",
  "importSettingsBundle",
  "getPrivacyOverview",
  "getUsageSummary",
  "getStorageStats",
  "clearStorageTarget",
  "readMcpConfig",
  "saveMcpServers",
  "listDesktopSkills",
  "upsertDesktopSkill",
  "deleteDesktopSkill",
  "listExtensionsAndProfile",
  "updateExtensionsOrProfile",
  "preloadHooksSchemaProtocol",
  "isHooksSchemaProtocolLoaded",
  "getHooksSchemaProtocolSource",
  "getHooksSchemaProtocolDiagnostics",
  "validateHooksConfigDocument",
  "readDesktopHooksConfig",
  "saveDesktopHooksConfig"
];

const EXPECTED_SUBMODULES = [
  "browser.ts",
  "extensions.ts",
  "hooks.ts",
  "layout-presets.ts",
  "mcp.ts",
  "privacy.ts",
  "settings.ts",
  "shared.ts",
  "skills.ts",
  "storage.ts",
  "usage.ts",
  "voice.ts"
];

test("desktop-settings.ts 已瘦身为 <= 200 行的 Barrel 入口，且 settings/*.ts 全部 <= 800 行", () => {
  const entryFile = path.join(desktopRoot, "src", "main", "desktop-settings.ts");
  assert.equal(fs.existsSync(entryFile), true, "desktop-settings.ts 必须存在");
  const entryLines = countFileLines(fs.readFileSync(entryFile, "utf8"));
  assert.ok(
    entryLines > 0 && entryLines <= 200,
    `desktop-settings.ts 行数应 <= 200 行，实际为 ${entryLines} 行`
  );

  const settingsDir = path.join(desktopRoot, "src", "main", "settings");
  assert.equal(fs.existsSync(settingsDir), true, "desktop/src/main/settings 目录必须存在");

  const actualSubmodules = fs
    .readdirSync(settingsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => entry.name)
    .sort();

  assert.ok(actualSubmodules.length >= 6, "settings 目录下应按领域拆分多个子模块");
  for (const expectedName of EXPECTED_SUBMODULES) {
    assert.ok(
      actualSubmodules.includes(expectedName),
      `settings 子模块缺少 ${expectedName}`
    );
  }

  for (const fileName of actualSubmodules) {
    const absPath = path.join(settingsDir, fileName);
    const lines = countFileLines(fs.readFileSync(absPath, "utf8"));
    assert.ok(
      lines > 0 && lines <= 800,
      `desktop/src/main/settings/${fileName} 行数应 <= 800 行，实际为 ${lines} 行`
    );
  }
});

test("scripts/check-file-size.mjs --json 中 desktop-settings.ts 与 settings/* 均未超限且无跨层违规", () => {
  const scriptPath = path.join(repoRoot, "scripts", "check-file-size.mjs");
  const stdout = execFileSync(process.execPath, [scriptPath, "--json"], {
    cwd: repoRoot,
    encoding: "utf8"
  });
  const report = JSON.parse(stdout);
  assert.equal(report.maxLines, 1500);
  const oversizedFiles = new Set((report.oversized ?? []).map((item) => item.file));

  assert.equal(
    oversizedFiles.has("desktop/src/main/desktop-settings.ts"),
    false,
    "desktop/src/main/desktop-settings.ts 不应再出现在 check-file-size 超限列表中"
  );
  for (const file of oversizedFiles) {
    assert.equal(
      file.startsWith("desktop/src/main/settings/"),
      false,
      `子模块 ${file} 不应出现在 check-file-size 超限列表中`
    );
  }

  const archReport = checkArchitectureDeps({ repoRoot });
  assert.equal(archReport.ok, true, JSON.stringify(archReport));
  assert.equal(archReport.violations.length, 0);
});

test("desktop-settings Barrel 100% 保留全部原有公开导出符号并保持核心行为兼容", async (t) => {
  const settingsMod = await loadMainModule("desktop-settings");

  for (const exportName of EXPECTED_PUBLIC_EXPORTS) {
    assert.equal(
      typeof settingsMod[exportName],
      "function",
      `desktop-settings 必须保留导出函数 ${exportName}`
    );
  }

  const defaults = settingsMod.createDefaultDesktopSettings();
  assert.equal(defaults.version, 1);
  assert.equal(defaults.appearance.theme, "dark");
  assert.equal(defaults.voice?.provider, "browser-speech");
  assert.deepEqual(defaults.layoutPresets?.customPresets, []);

  assert.ok(settingsMod.defaultSettingsPath().endsWith("desktop-settings.json"));
  assert.ok(settingsMod.defaultHooksConfigPath().endsWith("hooks.json"));
  assert.ok(settingsMod.defaultMcpServersPath().endsWith("mcp-servers.json"));
  assert.ok(settingsMod.defaultUserSkillsDir().endsWith("skills"));
  assert.ok(settingsMod.defaultCoworkArtifactsDir().endsWith("cowork"));
  assert.ok(settingsMod.defaultBrowserProfileDir().endsWith("browser-profile"));

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-settings-split-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const settingsFile = path.join(tempDir, "desktop-settings.json");

  const updated = settingsMod.updateDesktopSettings(
    {
      appearance: { theme: "light", brandTheme: "atelier" },
      voice: { enabled: false, provider: "local-whisper", localBinary: "whisper" }
    },
    settingsFile
  );
  assert.equal(updated.appearance.theme, "light");
  assert.equal(updated.appearance.brandTheme, "atelier");
  assert.equal(updated.voice?.enabled, false);
  assert.equal(updated.voice?.provider, "local-whisper");

  const reloaded = settingsMod.readDesktopSettings(settingsFile);
  assert.deepEqual(reloaded, updated);
});
