import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { loadMainModule, repoRoot } from "./load-main.mjs";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-desktop-settings-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});

const {
  clearStorageTarget,
  deleteDesktopSkill,
  exportSettingsBundle,
  getPrivacyOverview,
  getStorageStats,
  getUsageSummary,
  importSettingsBundle,
  listDesktopSkills,
  listExtensionsAndProfile,
  readDesktopSettings,
  readMcpConfig,
  saveMcpServers,
  updateDesktopSettings,
  updateExtensionsOrProfile,
  upsertDesktopSkill
} = await loadMainModule("desktop-settings");
const { writeConnectorPolicies } = await loadMainModule("desktop-extras");
const { DesktopRuntime } = await loadMainModule("desktop-runtime");
const { EquaxisServices } = await loadMainModule("equaxis-services");

test("readDesktopSettings and updateDesktopSettings validate fields and persist atomically", (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-settings-rw-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const settingsFile = path.join(tempDir, "desktop-settings.json");
  const initial = readDesktopSettings(settingsFile);
  assert.equal(initial.appearance.theme, "dark");
  assert.equal(initial.appearance.brandTheme, "obsidian");
  assert.equal(initial.appearance.accentColor, "teal");
  assert.equal(initial.code.allowBypassInSandbox, false);
  assert.equal(initial.code.codeFontSize, 13);
  assert.equal(initial.code.midTurnSendMode, "queue");
  assert.equal(initial.code.defaultPermissionMode, "default");

  const updated = updateDesktopSettings(
    {
      profile: { displayName: "  Ada  ", avatar: "AE", workRole: "architecture" },
      appearance: { theme: "system", brandTheme: "celadon", accentColor: "cobalt", motion: "reduced" },
      code: { codeFontSize: 99, darkCodeTheme: "tokyo-night", allowBypassInSandbox: true, midTurnSendMode: "steer", defaultPermissionMode: "auto" },
      system: { quickEntryShortcut: "Ctrl+Shift+E", systemTray: false }
    },
    settingsFile
  );

  assert.equal(updated.profile.displayName, "Ada");
  assert.equal(updated.profile.avatar, "AE");
  assert.equal(updated.appearance.theme, "system");
  assert.equal(updated.appearance.brandTheme, "celadon");
  assert.equal(updated.appearance.accentColor, "cobalt");
  assert.equal(updated.appearance.motion, "reduced");
  assert.equal(updated.code.codeFontSize, 18); // 越界自动钳位到 18
  assert.equal(updated.code.darkCodeTheme, "tokyo-night");
  assert.equal(updated.code.allowBypassInSandbox, true);
  assert.equal(updated.code.midTurnSendMode, "steer");
  assert.equal(updated.code.defaultPermissionMode, "auto");
  assert.equal(updated.system.quickEntryShortcut, "Ctrl+Shift+E");
  assert.equal(updated.system.systemTray, false);

  // 非法值写回时保持原值不被污染
  const afterBad = updateDesktopSettings(
    {
      appearance: { theme: "bogus", brandTheme: "neon", accentColor: "neon-pink" },
      code: { midTurnSendMode: "bogus", defaultPermissionMode: "bogus" }
    },
    settingsFile
  );
  assert.equal(afterBad.appearance.theme, "system");
  assert.equal(afterBad.appearance.brandTheme, "celadon");
  assert.equal(afterBad.appearance.accentColor, "cobalt");
  assert.equal(afterBad.code.midTurnSendMode, "steer");
  assert.equal(afterBad.code.defaultPermissionMode, "auto");

  // zen 模式需单会话显式确认，禁止作为全局默认模式持久化（收敛为 default）
  const withZen = updateDesktopSettings({ code: { defaultPermissionMode: "zen" } }, settingsFile);
  assert.equal(withZen.code.defaultPermissionMode, "default");
  assert.equal(readDesktopSettings(settingsFile).code.defaultPermissionMode, "default");
});

test("Appearance persists local font families independently and rejects malformed CSS names", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-fonts-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "settings.json");
  const fonts = { interfaceFont: "local:MiSans", responseFont: "local:Source Han Serif SC" };
  updateDesktopSettings({ appearance: fonts }, file);
  const saved = readDesktopSettings(file).appearance;
  assert.equal(saved.interfaceFont, fonts.interfaceFont);
  assert.equal(saved.responseFont, fonts.responseFont);
  for (const invalid of ["local:", "Bogus", "local:  ", "local:@SimSun", "local:bad\nname",
    'local:foo", "bar', "local:url; color: red", "local:" + "x".repeat(121), null, 42]) {
    const after = updateDesktopSettings({ appearance: { interfaceFont: invalid, responseFont: invalid } }, file);
    assert.equal(after.appearance.interfaceFont, fonts.interfaceFont);
    assert.equal(after.appearance.responseFont, fonts.responseFont);
  }
  for (const preset of ["serif", "system", "mono", "sans"]) {
    updateDesktopSettings({ appearance: { interfaceFont: preset, responseFont: preset } }, file);
    assert.equal(readDesktopSettings(file).appearance.interfaceFont, preset);
    assert.equal(readDesktopSettings(file).appearance.responseFont, preset);
  }

  // codeFont 校验复用 isFontFamily：非法 CSS 注入被拦截，磁盘损坏回退 ""，有效字体与清空 "" 正常落盘
  const corruptCodeFile = path.join(dir, "corrupt-code-font.json");
  fs.writeFileSync(
    corruptCodeFile,
    JSON.stringify({ code: { codeFont: 'JetBrains";color:red' } }),
    "utf8"
  );
  assert.equal(readDesktopSettings(corruptCodeFile).code.codeFont, "");

  updateDesktopSettings({ code: { codeFont: "  JetBrains Mono  " } }, file);
  assert.equal(readDesktopSettings(file).code.codeFont, "JetBrains Mono");
  for (const badCodeFont of [
    "@SimSun",
    "bad\nname",
    'foo", "bar',
    "url; color: red",
    "x".repeat(121)
  ]) {
    const afterBadCode = updateDesktopSettings({ code: { codeFont: badCodeFont } }, file);
    assert.equal(afterBadCode.code.codeFont, "JetBrains Mono");
  }
  const resetCode = updateDesktopSettings({ code: { codeFont: "   " } }, file);
  assert.equal(resetCode.code.codeFont, "");
});

test("getPrivacyOverview strips credentials from endpoint URL and never exposes API keys", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-privacy-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const globalCfg = path.join(tempDir, "global-config.json");
  fs.mkdirSync(path.join(tempDir, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(tempDir, ".pi", "equaxis.json"),
    JSON.stringify({
      schemaVersion: 1,
      providers: {
        default: "openai",
        openai: {
          apiKey: "sk-super-secret-value-must-not-appear"
        }
      }
    }),
    "utf8"
  );

  const services = new EquaxisServices({ repoRoot });
  const overview = await getPrivacyOverview(tempDir, services, {
    repoRoot,
    globalConfigPath: globalCfg,
    env: { EQUAXIS_HOME: tempDir, OPENAI_BASE_URL: "http://user:pass@127.0.0.1:3425/v1" }
  });

  assert.equal(overview.defaultProvider, "openai");
  assert.equal(overview.endpointHost, "127.0.0.1:3425");
  assert.equal(overview.endpointUrl, "http://127.0.0.1:3425/v1");
  assert.equal(overview.isLocalEndpoint, true);
  assert.equal(JSON.stringify(overview).includes("sk-super-secret"), false);
  assert.equal(JSON.stringify(overview).includes("pass@"), false);
});

test("getUsageSummary aggregates telemetry and session JSONL logs without double counting", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-usage-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const services = new EquaxisServices({ repoRoot });
  const now = new Date("2026-12-03T12:00:00.000Z");

  // 空数据应诚实返回 0
  const emptySessionsDir = path.join(tempDir, "empty-sessions");
  const emptyRes = await getUsageSummary(tempDir, 7, services, {
    repoRoot,
    piSessionsDir: emptySessionsDir,
    now
  });
  assert.equal(emptyRes.days, 7);
  assert.equal(emptyRes.daily.length, 7);
  assert.equal(emptyRes.totalTokens, 0);

  // 注入遥测和本地会话
  fs.mkdirSync(path.join(tempDir, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(tempDir, ".pi", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, observability: { storage: "workspace" } }),
    "utf8"
  );
  const { createRotatingJsonlStore } = await import(
    pathToFileURL(path.join(repoRoot, "packages", "observability", "index.mjs")).href
  );
  const store = createRotatingJsonlStore({
    dir: path.join(tempDir, ".pi", "runtime", "telemetry"),
    fileName: "events.jsonl"
  });
  store.append({
    timestamp: "2026-12-03T10:00:00.000Z",
    source: "reliability",
    event: "turn_end",
    sessionId: "sess-telemetry-1",
    data: {
      mode: "cowork",
      costUsd: 0.02,
      sessionUsage: {
        inputTokens: 1000,
        outputTokens: 250,
        cacheReadTokens: 400,
        cacheCreationTokens: 0,
        totalTokens: 1650
      }
    }
  });
  store.append({
    timestamp: "2026-12-03T10:01:00.000Z",
    source: "reliability",
    event: "tool_result",
    sessionId: "sess-telemetry-1",
    data: { mode: "cowork", toolName: "web_crawl" }
  });

  fs.mkdirSync(emptySessionsDir, { recursive: true });
  // 该文件与遥测重名 sessionId，应当不重复计数；另一个独有会话应计入 code
  fs.writeFileSync(
    path.join(emptySessionsDir, "dup.jsonl"),
    [
      JSON.stringify({ type: "session", id: "sess-telemetry-1" }),
      JSON.stringify({
        type: "message",
        timestamp: "2026-12-03T10:00:00.000Z",
        message: { role: "assistant", usage: { input: 999, output: 999, totalTokens: 1998 } }
      })
    ].join("\n") + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(emptySessionsDir, "unique.jsonl"),
    [
      JSON.stringify({ type: "session", id: "sess-local-only" }),
      JSON.stringify({
        type: "message",
        timestamp: "2026-12-02T15:00:00.000Z",
        message: {
          role: "assistant",
          usage: { input: 500, output: 100, cacheRead: 200, cacheWrite: 50, totalTokens: 850 }
        }
      })
    ].join("\n") + "\n",
    "utf8"
  );

  const populated = await getUsageSummary(tempDir, 7, services, {
    repoRoot,
    piSessionsDir: emptySessionsDir,
    now
  });
  assert.equal(populated.byMode.cowork.totalTokens, 1650);
  assert.equal(populated.byMode.cowork.webSearches, 1);
  assert.equal(populated.byMode.code.totalTokens, 850);
  assert.equal(populated.totalTokens, 2500);
});

test("getStorageStats and clearStorageTarget clean only clearable logs/cache without touching settings", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-storage-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const eqHome = path.join(tempDir, ".equaxis");
  const settingsFile = path.join(eqHome, "desktop-settings.json");
  const skillsDir = path.join(eqHome, "skills");
  const sessionsDir = path.join(tempDir, "sessions");
  const wsDir = path.join(tempDir, "workspace");

  fs.mkdirSync(path.join(wsDir, ".pi", "runtime", "telemetry"), { recursive: true });
  fs.mkdirSync(path.join(wsDir, ".pi", "runtime", "cache"), { recursive: true });
  fs.mkdirSync(path.join(wsDir, ".pi", "runtime", "approvals"), { recursive: true });
  fs.mkdirSync(path.join(wsDir, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(wsDir, ".pi", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, observability: { storage: "workspace" } }),
    "utf8"
  );

  updateDesktopSettings({ profile: { displayName: "KeepMe" } }, settingsFile);
  fs.writeFileSync(path.join(wsDir, ".pi", "runtime", "telemetry", "events.jsonl"), "log-line\n", "utf8");
  fs.writeFileSync(path.join(wsDir, ".pi", "runtime", "cache", "tmp.bin"), "cache-bytes", "utf8");
  fs.writeFileSync(path.join(wsDir, ".pi", "runtime", "approvals", "keep.json"), "{}", "utf8");

  const services = new EquaxisServices({ repoRoot });
  const before = await getStorageStats(wsDir, services, {
    equaxisHomeDir: eqHome,
    settingsFile,
    piSessionsDir: sessionsDir,
    userSkillsDir: skillsDir
  });
  assert.ok(before.totalBytes > 0);
  const logsBucket = before.buckets.find((b) => b.id === "telemetry-logs");
  assert.ok(logsBucket && logsBucket.bytes > 0);

  await clearStorageTarget(wsDir, "logs", services, {
    equaxisHomeDir: eqHome,
    settingsFile,
    piSessionsDir: sessionsDir,
    userSkillsDir: skillsDir
  });
  await clearStorageTarget(wsDir, "cache", services, {
    equaxisHomeDir: eqHome,
    settingsFile,
    piSessionsDir: sessionsDir,
    userSkillsDir: skillsDir
  });

  assert.equal(fs.existsSync(settingsFile), true);
  assert.equal(fs.existsSync(path.join(wsDir, ".pi", "runtime", "approvals", "keep.json")), true);
  assert.equal(fs.existsSync(path.join(wsDir, ".pi", "runtime", "cache")), false);
});

test("MCP config, Skills CRUD with path guard, Extensions fatal protection, and Import/Export", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-meta-ops-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const wsDir = path.join(tempDir, "ws");
  const mcpFile = path.join(tempDir, "mcp-servers.json");
  const skillsDir = path.join(tempDir, "user-skills");
  const globalCfgFile = path.join(tempDir, "global-config.json");
  const settingsFile = path.join(tempDir, "settings.json");
  const policiesFile = path.join(tempDir, "policies.json");

  fs.mkdirSync(path.join(wsDir, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(wsDir, ".pi", "mcp.json"),
    JSON.stringify({ mcpServers: { "proj-docs": { url: "https://docs.example.com/mcp" } } }),
    "utf8"
  );

  // 1. MCP 读写与校验
  const savedMcp = saveMcpServers(
    wsDir,
    {
      servers: [
        {
          name: "github-local",
          transport: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-github"],
          enabled: true,
          scope: "user"
        }
      ]
    },
    mcpFile
  );
  assert.equal(savedMcp.servers.length, 2);
  assert.throws(
    () => saveMcpServers(wsDir, { rawJson: "{ invalid-json" }, mcpFile),
    /Invalid MCP JSON/i
  );

  // 2. Skills CRUD 与路径安全守卫
  const listedAfterUpsert = await upsertDesktopSkill(
    wsDir,
    {
      name: "api-reviewer",
      description: "Check REST endpoints",
      triggers: ["review", "api"],
      category: "engineering",
      body: "Always verify auth and pagination.",
      scope: "user"
    },
    repoRoot,
    skillsDir
  );
  assert.equal(listedAfterUpsert.length, 1);
  assert.equal(listedAfterUpsert[0].name, "api-reviewer");

  await assert.rejects(
    () =>
      upsertDesktopSkill(
        wsDir,
        { name: "../escape", body: "bad" },
        repoRoot,
        skillsDir
      ),
    /Invalid skill name/i
  );

  const strayFile = path.join(tempDir, "SKILL.md");
  fs.writeFileSync(strayFile, "do not touch", "utf8");
  await assert.rejects(
    () => deleteDesktopSkill(wsDir, strayFile, repoRoot, skillsDir),
    /outside allowed skill directories/i
  );

  const afterDel = await deleteDesktopSkill(
    wsDir,
    listedAfterUpsert[0].filePath,
    repoRoot,
    skillsDir
  );
  assert.equal(afterDel.length, 0);

  // 3. Extensions & Profile + fatal 保护
  const services = new EquaxisServices({ repoRoot });
  const extData = await listExtensionsAndProfile(wsDir, services, {
    repoRoot,
    globalConfigPath: globalCfgFile
  });
  assert.ok(extData.extensions.some((e) => e.id === "reliability" && e.failureMode === "fatal"));

  await assert.rejects(
    () =>
      updateExtensionsOrProfile(
        wsDir,
        { extensionId: "reliability", enabled: false },
        services,
        { repoRoot, globalConfigPath: globalCfgFile }
      ),
    /Cannot disable fatal core extension/i
  );

  const updatedExt = await updateExtensionsOrProfile(
    wsDir,
    { profile: "minimal", extensionId: "tool-catalog", enabled: true },
    services,
    { repoRoot, globalConfigPath: globalCfgFile }
  );
  assert.equal(updatedExt.profile, "minimal");
  assert.equal(
    updatedExt.extensions.find((e) => e.id === "tool-catalog")?.active,
    true
  );

  // 4. Import / Export 往返
  updateDesktopSettings({ profile: { displayName: "ExportedUser" } }, settingsFile);
  writeConnectorPolicies({ "web-crawler": "block" }, policiesFile);

  const bundle = await exportSettingsBundle(wsDir, {
    settingsFile,
    connectorPoliciesFile: policiesFile
  });
  assert.equal(bundle.schemaVersion, 1);
  assert.equal(bundle.settings.profile.displayName, "ExportedUser");

  const importedSettingsFile = path.join(tempDir, "imported-settings.json");
  const importedPoliciesFile = path.join(tempDir, "imported-policies.json");
  const importRes = importSettingsBundle(bundle, {
    settingsFile: importedSettingsFile,
    connectorPoliciesFile: importedPoliciesFile
  });
  assert.equal(importRes.ok, true);
  assert.equal(importRes.importedSettings.profile.displayName, "ExportedUser");
  assert.equal(importRes.importedPolicies["web-crawler"], "block");

  // 校验读回 MCP
  const mcpReloaded = readMcpConfig(wsDir, mcpFile);
  assert.ok(mcpReloaded.servers.some((s) => s.name === "github-local"));
});

test("DesktopRuntime routes settings RPCs, rejects root trustedFolders, and AgentBridge injects custom instructions", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-rt-settings-"));
  const settingsFile = path.join(tempDir, "settings.json");
  const policiesFile = path.join(tempDir, "policies.json");
  const mcpFile = path.join(tempDir, "mcp.json");
  const skillsDir = path.join(tempDir, "skills");
  const mockCliPath = path.join(tempDir, "mock-cli.mjs");
  const promptLogPath = path.join(tempDir, "prompts.jsonl");
  const trustedSub = path.join(tempDir, "trusted-proj");
  const piAgentHomeDir = path.join(tempDir, "pi-home");
  fs.mkdirSync(trustedSub, { recursive: true });
  fs.mkdirSync(piAgentHomeDir, { recursive: true });

  fs.writeFileSync(
    mockCliPath,
    `
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
const logPath = ${JSON.stringify(promptLogPath)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    fs.appendFileSync(logPath, JSON.stringify({ message: cmd.message }) + "\\n", "utf8");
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

  let callbackHits = 0;
  const runtime = new DesktopRuntime({
    desktopRoot: path.resolve(repoRoot, "desktop"),
    repoRoot,
    defaultCwd: tempDir,
    connectorPoliciesFile: policiesFile,
    settingsFile,
    mcpServersFile: mcpFile,
    userSkillsDir: skillsDir,
    agentCliPath: mockCliPath,
    piAgentHomeDir,
    autoStartScheduleRunner: false,
    onSettingsChanged: () => {
      callbackHits += 1;
    }
  });

  t.after(async () => {
    await runtime.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const got = await runtime.invokeRpc("settingsGet", {});
  assert.equal(got.appearance.accentColor, "teal");

  const fsRoot = path.parse(tempDir).root;
  await assert.rejects(
    () => runtime.invokeRpc("settingsUpdate", { patch: { cowork: { trustedFolders: [fsRoot] } } }),
    /Refusing to trust filesystem root/i
  );

  const created = await runtime.sessionsCreate({ cwd: tempDir, permissionMode: "default" });
  assert.ok(
    path.resolve(created.session.path).startsWith(path.resolve(path.join(piAgentHomeDir, ".equaxis", "agent", "sessions"))),
    `新建会话必须落在隔离 piAgentHomeDir/.equaxis/agent/sessions 内，不得回落宿主 ~/.pi: ${created.session.path}`
  );
  // 默认未配置自定义偏好时不注入额外内容
  await runtime.agentSend({
    sessionId: created.session.id,
    cwd: tempDir,
    sessionFile: created.session.path,
    message: "raw prompt",
    permissionMode: "default"
  });

  // 配置全局指令与输出风格并授权 trustedSub
  await runtime.invokeRpc("settingsUpdate", {
    patch: {
      profile: { globalInstructions: "Prefer brief diffs" },
      code: { outputStyle: "concise" },
      cowork: { trustedFolders: [trustedSub] }
    }
  });
  assert.equal(callbackHits, 1);
  assert.equal(runtime.assertAuthorizedWorkspace(trustedSub), path.resolve(trustedSub));

  await runtime.agentSend({
    sessionId: created.session.id,
    cwd: tempDir,
    sessionFile: created.session.path,
    message: "styled prompt",
    permissionMode: "default"
  });

  // 偏好未变化时，同一会话下一轮不再重复拼入 <equaxis_user_preferences>
  await runtime.agentSend({
    sessionId: created.session.id,
    cwd: tempDir,
    sessionFile: created.session.path,
    message: "repeat same settings",
    permissionMode: "default"
  });

  // 修改偏好后，仅当轮重新注入更新后的偏好
  await runtime.invokeRpc("settingsUpdate", {
    patch: {
      profile: { globalInstructions: "Prefer thorough tests" }
    }
  });
  await runtime.agentSend({
    sessionId: created.session.id,
    cwd: tempDir,
    sessionFile: created.session.path,
    message: "changed settings",
    permissionMode: "default"
  });

  const recorded = fs
    .readFileSync(promptLogPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(recorded.length, 4);
  assert.equal(recorded[0].message, "raw prompt");
  assert.match(recorded[1].message, /<equaxis_user_preferences>/);
  assert.match(recorded[1].message, /Prefer brief diffs/);
  assert.match(recorded[1].message, /Preferred output style \(concise\)/);
  assert.equal(recorded[2].message, "repeat same settings");
  assert.match(recorded[3].message, /<equaxis_user_preferences>/);
  assert.match(recorded[3].message, /Prefer thorough tests/);

  // 模拟恢复已有 JSONL 会话：同一偏好在已持久化历史出现后，新运行态也不再重复拼入
  fs.mkdirSync(path.dirname(created.session.path), { recursive: true });
  fs.writeFileSync(
    created.session.path,
    `${JSON.stringify({ type: "session", version: 3, id: created.session.id, timestamp: new Date().toISOString(), cwd: tempDir })}\n` +
      `${JSON.stringify({ type: "message", id: "m-pref", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: [{ type: "text", text: recorded[3].message }] } })}\n`,
    "utf8"
  );
  const resumedRuntime = new DesktopRuntime({
    desktopRoot: path.resolve(repoRoot, "desktop"),
    repoRoot,
    defaultCwd: tempDir,
    connectorPoliciesFile: policiesFile,
    settingsFile,
    mcpServersFile: mcpFile,
    userSkillsDir: skillsDir,
    agentCliPath: mockCliPath,
    piAgentHomeDir,
    autoStartScheduleRunner: false
  });
  try {
    await resumedRuntime.agentSend({
      sessionId: created.session.id,
      cwd: tempDir,
      sessionFile: created.session.path,
      message: "resumed turn",
      permissionMode: "default"
    });
    const afterResume = fs
      .readFileSync(promptLogPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.equal(afterResume.length, 5);
    assert.equal(afterResume[4].message, "resumed turn");
  } finally {
    await resumedRuntime.dispose();
  }

  const priv = await runtime.invokeRpc("privacyOverview", { cwd: tempDir });
  // 隔离目录尚未选定服务商，隐私页不能凭空显示默认端点。
  assert.equal(priv.defaultProvider, "");
  const activeModel = { provider: "magpie", id: "auto/deepseek-v4.1-flash" };
  const active = await runtime.invokeRpc("privacyOverview", { cwd: tempDir, activeModel });
  assert.equal(active.defaultProvider, activeModel.provider);
  assert.equal(active.modelId, activeModel.id);
});

test("updateDesktopSettings 支持安全图片 Data URL 头像并拦截 SVG 或超长载荷", (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-avatar-sanitize-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const settingsFile = path.join(tempDir, "desktop-settings.json");
  const pngAvatar = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const webpAvatar = "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";

  const afterPng = updateDesktopSettings({ profile: { avatar: pngAvatar } }, settingsFile);
  assert.equal(afterPng.profile.avatar, pngAvatar);

  const afterWebp = updateDesktopSettings({ profile: { avatar: webpAvatar } }, settingsFile);
  assert.equal(afterWebp.profile.avatar, webpAvatar);

  // 禁止 SVG（防脚本注入）以及超过 128 KB 的超长 Data URL，保留原合法头像
  const svgAvatar = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciPjwvc3ZnPg==";
  const afterSvg = updateDesktopSettings({ profile: { avatar: svgAvatar } }, settingsFile);
  assert.equal(afterSvg.profile.avatar, webpAvatar);

  const oversizedAvatar = `data:image/png;base64,${"A".repeat(132_000)}`;
  const afterOversize = updateDesktopSettings({ profile: { avatar: oversizedAvatar } }, settingsFile);
  assert.equal(afterOversize.profile.avatar, webpAvatar);

  // 允许通过传空串清空或切回短文字头像
  const afterClear = updateDesktopSettings({ profile: { avatar: "" } }, settingsFile);
  assert.equal(afterClear.profile.avatar, "");
});

test("getUsageSummary 尊崇隔离 piAgentHomeDir、按 mtime 降序扫描超 120 文件，并按天分摊跨天会话用量", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-usage-isolation-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const piHome = path.join(tempDir, "isolated-home");
  const sessionsDir = path.join(piHome, ".pi", "agent", "sessions", "proj-1");
  fs.mkdirSync(sessionsDir, { recursive: true });
  const wsDir = path.join(tempDir, "workspace");
  fs.mkdirSync(path.join(wsDir, ".pi", "runtime", "telemetry"), { recursive: true });
  fs.writeFileSync(
    path.join(wsDir, ".pi", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, observability: { storage: "workspace" } }),
    "utf8"
  );

  // 1) 写入 125 个旧 session 文件与 1 个最新 mtime 的 session 文件（测试不因 >120 上限漏扫最新）
  const baseDate = new Date(2026, 11, 2, 0);
  for (let i = 0; i < 125; i += 1) {
    const f = path.join(sessionsDir, `000-old-${String(i).padStart(3, "0")}.jsonl`);
    fs.writeFileSync(
      f,
      JSON.stringify({ type: "session", id: `old-${i}` }) + "\n",
      "utf8"
    );
    const oldTime = new Date(baseDate.getTime() - (200 - i) * 1000);
    fs.utimesSync(f, oldTime, oldTime);
  }
  const newestFile = path.join(sessionsDir, "zzz-newest.jsonl");
  fs.writeFileSync(
    newestFile,
    [
      JSON.stringify({ type: "session", id: "sess-newest-only" }),
      JSON.stringify({
        type: "message",
        timestamp: new Date(2026, 11, 3, 8).toISOString(),
        message: { role: "assistant", usage: { input: 200, output: 50, totalTokens: 250 } }
      })
    ].join("\n") + "\n",
    "utf8"
  );
  const newestTime = new Date(2026, 11, 3, 9);
  fs.utimesSync(newestFile, newestTime, newestTime);

  // 2) 注入按本地时间跨天的累计 telemetry 事件：Day1 (2026-12-02) 累计 1000/$0.01，Day2 (2026-12-03) 累计 3000/$0.03
  const { createRotatingJsonlStore } = await import(
    pathToFileURL(path.join(repoRoot, "packages", "observability", "index.mjs")).href
  );
  const store = createRotatingJsonlStore({
    dir: path.join(wsDir, ".pi", "runtime", "telemetry"),
    fileName: "events.jsonl"
  });
  store.append({
    timestamp: new Date(2026, 11, 2, 22).toISOString(),
    source: "reliability",
    event: "turn_end",
    sessionId: "sess-multiday",
    data: { mode: "code", costUsd: 0.01, sessionUsage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 } }
  });
  store.append({
    timestamp: new Date(2026, 11, 3, 2).toISOString(),
    source: "reliability",
    event: "turn_end",
    sessionId: "sess-multiday",
    data: { mode: "code", costUsd: 0.03, sessionUsage: { inputTokens: 2300, outputTokens: 700, totalTokens: 3000 } }
  });

  const services = new EquaxisServices({ repoRoot });
  const summary = await getUsageSummary(wsDir, 7, services, {
    repoRoot,
    piAgentHomeDir: piHome,
    now: new Date(2026, 11, 3, 12)
  });

  const day1 = summary.daily.find((d) => d.date === "2026-12-02");
  const day2 = summary.daily.find((d) => d.date === "2026-12-03");
  assert.equal(day1?.code, 1000);
  assert.equal(day2?.code, 2250); // 2000 增量 + 250 zzz-newest
  assert.equal(summary.byMode.code.totalTokens, 3250);
  assert.ok(Math.abs(summary.byMode.code.costUsd - 0.03) < 1e-9);
});

test("updateDesktopSettings 支持 browser.profileDir 传空串重置默认值及无 cwd 时查看/保存全局模型配置", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-browser-models-"));
  const settingsFile = path.join(tempDir, "settings.json");
  const wsDir = path.join(tempDir, "ws");
  const customProfile = path.join(tempDir, "custom-browser-profile");
  fs.mkdirSync(wsDir, { recursive: true });
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const defaultSettings = readDesktopSettings(settingsFile);
  const withCustom = updateDesktopSettings(
    { browser: { profileDir: customProfile } },
    settingsFile
  );
  assert.equal(withCustom.browser.profileDir, path.resolve(customProfile));

  const cleared = updateDesktopSettings({ browser: { profileDir: "" } }, settingsFile);
  assert.equal(cleared.browser.profileDir, defaultSettings.browser.profileDir);

  const homeDir = path.join(tempDir, "home");
  const userSkillsDir = path.join(tempDir, "user-skills");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(userSkillsDir, { recursive: true });
  const rt = new DesktopRuntime({
    repoRoot,
    defaultCwd: wsDir,
    piAgentHomeDir: homeDir,
    userSkillsDir,
    settingsFile,
    autoStartScheduleRunner: false
  });
  t.after(async () => {
    await rt.dispose();
  });

  const snap = await rt.invokeRpc("modelsConfigGet", { cwd: "" });
  assert.ok(Array.isArray(snap.providers) && snap.providers.length > 0);
  await assert.rejects(
    () => rt.invokeRpc("modelsSlotUpdate", { cwd: "", slotId: "dream", clear: true }),
    /Missing workspace cwd for project-scoped slot/i
  );

  // 无工作区时应允许用户级 skillsList / skillsUpsert / skillsDelete，并拦截项目级写入
  const initialSkills = await rt.invokeRpc("skillsList", { cwd: "" });
  assert.deepEqual(initialSkills, []);
  const afterAddSkill = await rt.invokeRpc("skillsUpsert", {
    cwd: "",
    skill: {
      name: "global-helper",
      scope: "user",
      description: "Global skill without workspace",
      category: "general",
      triggers: [],
      body: "# Global Helper\n"
    }
  });
  assert.equal(afterAddSkill.length, 1);
  assert.equal(afterAddSkill[0].scope, "user");
  await assert.rejects(
    () =>
      rt.invokeRpc("skillsUpsert", {
        cwd: "",
        skill: {
          name: "proj-only",
          scope: "project",
          description: "Project skill",
          category: "",
          triggers: [],
          body: "# Fail"
        }
      }),
    /Missing workspace cwd/i
  );
  const afterDeleteSkill = await rt.invokeRpc("skillsDelete", {
    cwd: "",
    filePath: afterAddSkill[0].filePath
  });
  assert.deepEqual(afterDeleteSkill, []);
});

test("full 模式下开关扩展仅维护 disabled 列表，不污染 enabled 为排他白名单", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-full-ext-toggle-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const wsDir = path.join(tempDir, "ws");
  const globalCfg = path.join(tempDir, "global-config.json");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(
    globalCfg,
    JSON.stringify({
      schemaVersion: 1,
      runtime: { profile: "full" },
      extensions: { enabled: ["memory"], disabled: [] }
    }),
    "utf8"
  );

  const services = new EquaxisServices({ repoRoot });
  const initial = await listExtensionsAndProfile(wsDir, services, { repoRoot, globalConfigPath: globalCfg });
  assert.equal(initial.profile, "full");
  assert.equal(initial.extensions.find((e) => e.id === "swarm")?.active, true);

  const afterDisable = await updateExtensionsOrProfile(
    wsDir,
    { extensionId: "browser", enabled: false, scope: "global" },
    services,
    { repoRoot, globalConfigPath: globalCfg }
  );
  assert.equal(afterDisable.extensions.find((e) => e.id === "browser")?.active, false);
  assert.equal(afterDisable.extensions.find((e) => e.id === "swarm")?.active, true);

  const afterEnable = await updateExtensionsOrProfile(
    wsDir,
    { extensionId: "browser", enabled: true, scope: "global" },
    services,
    { repoRoot, globalConfigPath: globalCfg }
  );
  assert.equal(afterEnable.extensions.find((e) => e.id === "browser")?.active, true);
  const persisted = JSON.parse(fs.readFileSync(globalCfg, "utf8"));
  assert.deepEqual(persisted.extensions.disabled, []);
  assert.equal(persisted.extensions.enabled.includes("browser"), false);
});

test("readDesktopSettings 与 updateDesktopSettings 对损坏 desktop-settings.json 输出含路径脱敏警告并先备份原文件防覆盖丢失", (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-corrupt-settings-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const settingsFile = path.join(tempDir, "desktop-settings.json");
  const secretToken = "sk-proj-corrupt_settings_secret_55667788";
  const corruptRaw = `{"appearance":{"theme":"light"},"leak":"${secretToken}"`;
  fs.writeFileSync(settingsFile, corruptRaw, "utf8");

  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.map((a) => String(a)).join(" "));
  try {
    const fallback = readDesktopSettings(settingsFile);
    assert.equal(fallback.appearance.theme, "dark");
    assert.equal(fs.readFileSync(settingsFile, "utf8"), corruptRaw, "只读读取不得覆写原损坏文件");
    assert.ok(
      warnings.some((w) => w.includes(settingsFile)),
      `expected read warning containing ${settingsFile}, got: ${JSON.stringify(warnings)}`
    );
    assert.equal(warnings.join("\n").includes(secretToken), false, "警告不得泄露任何密钥片段");

    warnings.length = 0;
    const updated = updateDesktopSettings({ appearance: { theme: "light" } }, settingsFile);
    assert.equal(updated.appearance.theme, "light");
    const backups = fs.readdirSync(tempDir).filter((name) => name.startsWith("desktop-settings.json.corrupt-"));
    assert.equal(backups.length, 1, "updateDesktopSettings 写入前必须备份原损坏文件");
    assert.equal(fs.readFileSync(path.join(tempDir, backups[0]), "utf8"), corruptRaw, "备份必须完整保留原损坏文件内容");
    assert.ok(
      warnings.some((w) => w.includes(settingsFile) && w.includes(backups[0])),
      `expected backup warning with both paths, got: ${JSON.stringify(warnings)}`
    );
  } finally {
    console.warn = origWarn;
  }
});

test("DATA-07: updateDesktopSettings 与 updateExtensionsOrProfile 对短暂/持续文件锁重试或抛错，绝不静默清空或误备份 .corrupt-*", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-settings-ebusy-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const settingsFile = path.join(tempDir, "desktop-settings.json");
  updateDesktopSettings(
    { profile: { displayName: "PRESERVE_ME" }, code: { codeFontSize: 18 } },
    settingsFile
  );
  const origReadFileSync = fs.readFileSync;

  // 1) 短暂单次 EBUSY：有界重试成功后保留已有字段并合入补丁，且零 .corrupt-* 误备份
  let transientHits = 0;
  fs.readFileSync = function patchedTransient(target, opts) {
    if (String(target) === settingsFile && transientHits === 0) {
      transientHits += 1;
      const err = new Error(`EBUSY: resource busy or locked, open '${target}'`);
      err.code = "EBUSY";
      throw err;
    }
    return origReadFileSync.call(fs, target, opts);
  };
  try {
    const updated = updateDesktopSettings({ appearance: { accentColor: "emerald" } }, settingsFile);
    assert.equal(updated.profile.displayName, "PRESERVE_ME", "短暂锁后必须保留原 displayName");
    assert.equal(updated.code.codeFontSize, 18, "短暂锁后必须保留原 codeFontSize");
    assert.equal(updated.appearance.accentColor, "emerald");
  } finally {
    fs.readFileSync = origReadFileSync;
  }
  const corruptAfterTransient = fs
    .readdirSync(tempDir)
    .filter((f) => f.startsWith("desktop-settings.json.corrupt-"));
  assert.deepEqual(corruptAfterTransient, [], "短暂文件锁不得误生成 .corrupt-* 备份");

  // 2) 持续 EBUSY/EACCES：超过重试上限时必须显式抛错，绝不覆盖原文件或误生成 .corrupt-*
  const beforeLockedRaw = fs.readFileSync(settingsFile, "utf8");
  for (const code of ["EBUSY", "EACCES", "EPERM"]) {
    fs.readFileSync = function patchedPersistent(target, opts) {
      if (String(target) === settingsFile) {
        const err = new Error(`${code}: locked '${target}'`);
        err.code = code;
        throw err;
      }
      return origReadFileSync.call(fs, target, opts);
    };
    try {
      assert.throws(
        () => updateDesktopSettings({ appearance: { accentColor: "cobalt" } }, settingsFile),
        (err) => err?.code === code,
        `持续 ${code} 必须显式抛出原 OS 锁错误`
      );
    } finally {
      fs.readFileSync = origReadFileSync;
    }
    assert.equal(fs.readFileSync(settingsFile, "utf8"), beforeLockedRaw, `${code} 锁期间不得覆写原文件`);
  }
  const corruptAfterPersistent = fs
    .readdirSync(tempDir)
    .filter((f) => f.startsWith("desktop-settings.json.corrupt-"));
  assert.deepEqual(corruptAfterPersistent, [], "持续 OS 锁不得误生成 .corrupt-* 备份");

  // 3) 同类路径 updateExtensionsOrProfile：持续 EBUSY 时拒绝以空对象覆盖已有 global-config.json
  const wsDir = path.join(tempDir, "ws");
  fs.mkdirSync(wsDir, { recursive: true });
  const globalCfg = path.join(tempDir, "global-equaxis.json");
  fs.writeFileSync(
    globalCfg,
    JSON.stringify({ schemaVersion: 1, runtime: { profile: "full" }, extensions: { disabled: ["browser"] } }),
    "utf8"
  );
  const beforeGlobalRaw = fs.readFileSync(globalCfg, "utf8");
  const services = new EquaxisServices({ repoRoot });
  // 跳过 loadEquaxisConfigLayers 的首读，精准命中 updateExtensionsOrProfile 写前二次读取时的持续 EBUSY
  let globalReadCount = 0;
  fs.readFileSync = function patchedGlobalLock(target, opts) {
    if (String(target) === globalCfg) {
      globalReadCount += 1;
      if (globalReadCount >= 2) {
        const err = new Error(`EBUSY: locked '${target}'`);
        err.code = "EBUSY";
        throw err;
      }
    }
    return origReadFileSync.call(fs, target, opts);
  };
  try {
    await assert.rejects(
      () => updateExtensionsOrProfile(wsDir, { profile: "minimal", scope: "global" }, services, { repoRoot, globalConfigPath: globalCfg }),
      (err) => err?.code === "EBUSY"
    );
  } finally {
    fs.readFileSync = origReadFileSync;
  }
  assert.equal(fs.readFileSync(globalCfg, "utf8"), beforeGlobalRaw);
});
