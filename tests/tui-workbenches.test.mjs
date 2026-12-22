import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-tui-wb-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import { Theme } from "@earendil-works/pi-coding-agent";
import { visibleTuiWidth } from "../src/tui/equaxis-tui-view.mjs";
import {
  THINKING_LEVELS,
  bindModelSlot,
  createModelsCenterComponent,
  loadModelsCenterState,
  maskApiKey,
  probeProviderConnection,
  setDefaultThinkingLevel,
  upsertProviderConfig
} from "../src/tui/models-center.mjs";
import {
  EQUAXIS_BUILTIN_CONNECTORS,
  createCustomizeCenterComponent,
  cycleConnectorPolicy,
  loadConnectorsState,
  loadHooksState,
  loadPluginsState,
  scanSkillsWorkspace,
  toggleHookRuleState,
  togglePluginState
} from "../src/tui/customize-center.mjs";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");

function createSandbox(t, prefix = "equaxis-wb-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const homeDir = path.join(root, "home");
  const agentDir = path.join(homeDir, ".pi", "agent");
  const cwd = path.join(root, "workspace");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    root, homeDir, agentDir, cwd,
    globalConfigPath: path.join(homeDir, ".equaxis", "config.json"),
    userSkillsDir: path.join(homeDir, ".equaxis", "skills"),
    projectSkillsDir: path.join(cwd, ".pi", "skills"),
    userMcpFile: path.join(homeDir, ".equaxis", "mcp-servers.json"),
    connectorPoliciesFile: path.join(homeDir, ".equaxis", "desktop-connector-policies.json"),
    globalHooksFile: path.join(homeDir, ".equaxis", "hooks.json"),
    projectHooksFile: path.join(cwd, ".pi", "hooks.json"),
    contractsPath: path.join(REPO_ROOT, ".pi", "extensions", "contracts.json")
  };
}

function loadStrictPiTheme(themeFile = "equaxis-obsidian.json") {
  const rawTheme = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, ".pi", "themes", themeFile), "utf8"));
  const resolveVar = (val, vars, seen = new Set()) => {
    if (typeof val === "number" || val === "" || val.startsWith("#") || /^ok(lch|hsl)\(/i.test(val)) return val;
    assert.ok(!seen.has(val));
    seen.add(val);
    return resolveVar(vars[val], vars, seen);
  };
  const fg = {}, bg = {};
  for (const [k, v] of Object.entries(rawTheme.colors)) {
    const resolved = resolveVar(v, rawTheme.vars ?? {});
    if (k.endsWith("Bg") || k === "selectedBg") bg[k] = resolved;
    else fg[k] = resolved;
  }
  return new Theme(fg, bg, "truecolor", { name: rawTheme.name, appearance: rawTheme.appearance });
}

function createFakeRegistry(models) {
  return {
    getAvailable: () => models.filter((m) => m.available !== false),
    getAll: () => models,
    find: (provider, id) => models.find((m) => m.provider === provider && m.id === id) ?? null,
    refresh: async () => {}
  };
}

test("models-center：5 槽位绑定/回退、思考深度同步及交互 `/` 检索绑定", async (t) => {
  const sb = createSandbox(t);
  const models = [
    { provider: "openai", id: "gpt-4.1", name: "GPT-4.1", reasoning: true },
    { provider: "deepseek", id: "deepseek-reasoner", name: "DeepSeek R1", reasoning: true },
    { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true }
  ];
  const setModelCalls = [];
  let liveThinking = "medium";
  const setThinkCalls = [];
  const ctx = { cwd: sb.cwd, modelRegistry: createFakeRegistry(models), model: models[0], ui: {} };
  const pi = {
    setModel: async (m) => { setModelCalls.push(`${m.provider}/${m.id}`); },
    getThinkingLevel: () => liveThinking,
    setThinkingLevel: (lv) => { liveThinking = lv; setThinkCalls.push(lv); },
    events: { emit() {} }
  };
  const baseOpts = { ...sb, env: {}, ctx, pi };

  // 1) 绑定全部 5 个槽位并验证 main 触发 pi.setModel
  await bindModelSlot({ ...baseOpts, slotId: "main", provider: "openai", model: "gpt-4.1" });
  await bindModelSlot({ ...baseOpts, slotId: "dream", provider: "deepseek", model: "deepseek-reasoner" });
  await bindModelSlot({ ...baseOpts, slotId: "advisor", provider: "anthropic", model: "claude-sonnet-4-5" });
  await bindModelSlot({ ...baseOpts, slotId: "planner", provider: "anthropic", model: "claude-sonnet-4-5" });
  await bindModelSlot({ ...baseOpts, slotId: "worker", provider: "deepseek", model: "deepseek-reasoner" });
  assert.deepEqual(setModelCalls, ["openai/gpt-4.1"]);

  let state = loadModelsCenterState(baseOpts);
  assert.equal(state.slots.find((s) => s.id === "main")?.resolved, "openai/gpt-4.1");
  assert.equal(state.slots.find((s) => s.id === "dream")?.resolved, "deepseek/deepseek-reasoner");
  assert.equal(state.slots.find((s) => s.id === "advisor")?.resolved, "anthropic/claude-sonnet-4-5");
  assert.equal(state.slots.find((s) => s.id === "planner")?.resolved, "anthropic/claude-sonnet-4-5");
  assert.equal(state.slots.find((s) => s.id === "worker")?.resolved, "deepseek/deepseek-reasoner");

  // 2) 清除 dream 槽位覆盖后回退主模型
  await bindModelSlot({ ...baseOpts, slotId: "dream", clear: true });
  state = loadModelsCenterState(baseOpts);
  assert.equal(state.slots.find((s) => s.id === "dream")?.resolved, null);
  assert.match(state.slots.find((s) => s.id === "dream")?.effectiveLabel ?? "", /openai\/gpt-4\.1/);

  // 3) 思考强度 off..max 持久化与运行时同步
  for (const lv of THINKING_LEVELS) {
    setDefaultThinkingLevel({ ...baseOpts, level: lv });
  }
  assert.deepEqual(setThinkCalls, THINKING_LEVELS);
  assert.equal(loadModelsCenterState(baseOpts).thinkingLevel, "max");

  // 4) 交互组件通过 `/` 模糊搜索并用 Enter 绑定到 main，再用 Backspace 清除 worker
  const comp = createModelsCenterComponent({ ctx, pi, tui: { requestRender() {} }, done() {}, options: baseOpts });
  comp.handleInput("/");
  for (const ch of "sonnet-4-5") comp.handleInput(ch);
  comp.handleInput("\r"); // 退出搜索聚焦右栏
  comp.handleInput("\r"); // 绑定匹配项 anthropic/claude-sonnet-4-5
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(setModelCalls.includes("anthropic/claude-sonnet-4-5"));

  // 切换到 worker 并按 Backspace 清除覆盖
  comp.handleInput("\x1b"); // 从 right 回到 left
  for (let i = 0; i < 4; i += 1) comp.handleInput("j");
  comp.handleInput("\x7f");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(loadModelsCenterState(baseOpts).slots.find((s) => s.id === "worker")?.resolved, null);
});

test("models-center：服务商 0o600 凭据原子写、全链路 Key 脱敏与连通性探测", async (t) => {
  const sb = createSandbox(t);
  const secretKey = "sk-equaxis-secret-token-xyz9876";
  assert.equal(maskApiKey(secretKey), "sk-e••••9876");
  assert.equal(maskApiKey("short"), "••••••••");

  const nextState = await upsertProviderConfig({
    ...sb,
    env: {},
    id: "custom-gw",
    name: "Custom Gateway",
    api: "openai-completions",
    baseUrl: "https://llm.example.test/v1",
    apiKey: secretKey,
    models: [{ id: "qwen-max", name: "Qwen Max", reasoning: true }]
  });

  const authFile = nextState.paths.authJsonPath;
  const modelsFile = nextState.paths.modelsJsonPath;
  const authJson = JSON.parse(fs.readFileSync(authFile, "utf8"));
  const modelsJson = JSON.parse(fs.readFileSync(modelsFile, "utf8"));
  assert.deepEqual(authJson["custom-gw"], { type: "api_key", key: secretKey });
  assert.equal(modelsJson.providers["custom-gw"].apiKey, undefined, "models.json 严禁出现明文 apiKey");
  assert.equal(modelsJson.providers["custom-gw"].baseUrl, "https://llm.example.test/v1");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(authFile).mode & 0o777, 0o600);
  }

  // UI 渲染与服务商状态对象不得包含明文完整 Key（包括内联输入状态）
  const prov = nextState.providers.find((p) => p.id === "custom-gw");
  assert.equal(prov?.apiKeyMask, "sk-e••••9876");
  assert.equal(prov?.apiKeySource, "auth.json");
  const comp = createModelsCenterComponent({ ctx: { cwd: sb.cwd, ui: {} }, pi: {}, tui: { requestRender() {} }, done() {}, options: { ...sb, env: {}, initialTab: "providers" } });
  const rendered = comp.render(88).join("\n");
  assert.ok(!rendered.includes(secretKey), "UI 渲染禁止回显完整 API Key");
  assert.ok(rendered.includes("sk-e••••9876"));

  // 内联输入 API Key 时同样禁止在渲染行中泄露明文
  comp.handleInput("a");
  for (const ch of "my-gw") comp.handleInput(ch);
  comp.handleInput("\r"); // step -> api
  comp.handleInput("\r"); // step -> baseUrl
  comp.handleInput("\r"); // step -> apiKey
  for (const ch of "sk-inline-secret-556677") comp.handleInput(ch);
  assert.ok(!comp.render(88).join("\n").includes("sk-inline-secret-556677"), "表单输入态也不应明文渲染 API Key");

  // 异步探测成功与失败均脱敏且传 AbortSignal
  let seenAuth = "", hasSignal = false;
  const okProbe = await probeProviderConnection({
    ...sb,
    env: {},
    providerId: "custom-gw",
    fetchImpl: async (url, init) => {
      seenAuth = init.headers.Authorization;
      hasSignal = init.signal instanceof AbortSignal;
      assert.equal(url, "https://llm.example.test/v1/models");
      return new Response(JSON.stringify({ data: [{ id: "qwen-max" }, { id: "qwen-plus" }] }), { status: 200 });
    }
  });
  assert.equal(seenAuth, `Bearer ${secretKey}`);
  assert.equal(hasSignal, true);
  assert.equal(okProbe.ok, true);
  assert.match(okProbe.message, /HTTP 200.*发现 2 个模型/);

  const errProbe = await probeProviderConnection({
    ...sb,
    env: {},
    providerId: "custom-gw",
    fetchImpl: async () => { throw new Error(`bad auth ${secretKey}`); }
  });
  assert.equal(errProbe.ok, false);
  assert.ok(!errProbe.message.includes(secretKey));
  assert.match(errProbe.message, /\[REDACTED\]/);
});

test("customize-center：Plugins fatal 锁定、Skills 扫描与防符号链接越界、连接器同构及 Hooks 开关", async (t) => {
  const sb = createSandbox(t);

  // 1) Plugins: fatal 核心扩展禁止禁用，非 fatal 支持持久化到 .equaxis/equaxis.json 与全局
  const pluginSnap = loadPluginsState(sb);
  const providerExt = pluginSnap.plugins.find((p) => p.id === "provider");
  const reliabilityExt = pluginSnap.plugins.find((p) => p.id === "reliability");
  assert.equal(providerExt?.fatal, true);
  assert.equal(reliabilityExt?.fatal, true);
  assert.throws(() => togglePluginState({ ...sb, pluginId: "provider", enabled: false }), /核心锁定/);

  const toggled = togglePluginState({ ...sb, pluginId: "browser", enabled: false, scope: "project" });
  assert.equal(toggled.enabled, false);
  const projCfg = JSON.parse(fs.readFileSync(path.join(sb.cwd, ".equaxis", "equaxis.json"), "utf8"));
  assert.ok(projCfg.extensions.disabled.includes("browser"));
  const compPlugins = createCustomizeCenterComponent({ ctx: { cwd: sb.cwd, ui: {} }, pi: {}, tui: { requestRender() {} }, done() {}, options: sb });
  assert.match(compPlugins.render(92).join("\n"), /\[核心锁定\]/);

  // 2) Skills: 扫描 global + project，拦截越界目录符号链接（Windows junction / POSIX dir symlink），Enter 插入 /skill:<name>
  fs.mkdirSync(path.join(sb.userSkillsDir, "global-alpha"), { recursive: true });
  fs.writeFileSync(path.join(sb.userSkillsDir, "global-alpha", "SKILL.md"), "---\nname: global-alpha\ndescription: Global skill alpha\n---\nStep 1\n", "utf8");
  fs.mkdirSync(path.join(sb.projectSkillsDir, "proj-beta"), { recursive: true });
  fs.writeFileSync(path.join(sb.projectSkillsDir, "proj-beta", "SKILL.md"), "---\nname: proj-beta\ndescription: Project skill beta\ncategory: test\n---\nRun checklist\n", "utf8");

  const outsideDir = path.join(sb.root, "outside-secret-skill");
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, "SKILL.md"), "---\nname: evil-escape\ndescription: Should never load\n---\nLeak!\n", "utf8");
  const escapeLink = path.join(sb.projectSkillsDir, "escape-link");
  fs.symlinkSync(outsideDir, escapeLink, process.platform === "win32" ? "junction" : "dir");

  const scanned = scanSkillsWorkspace(sb);
  assert.ok(scanned.skills.some((s) => s.name === "global-alpha" && s.source === "global"));
  assert.ok(scanned.skills.some((s) => s.name === "proj-beta" && s.source === "project"));
  assert.ok(!scanned.skills.some((s) => s.name === "evil-escape"), "越界符号链接中的 SKILL.md 绝不能被加载");
  assert.ok(scanned.rejectedEscapes.length >= 1, "应记录被拦截的越界符号链接");

  let editorVal = "";
  let donePayload;
  const compSkills = createCustomizeCenterComponent({
    ctx: { cwd: sb.cwd, ui: { getEditorText: () => "", setEditorText: (v) => { editorVal = v; } } },
    pi: {}, tui: { requestRender() {} }, done: (v) => { donePayload = v; },
    options: { ...sb, initialTab: "skills" }
  });
  compSkills.handleInput("a"); // 切换 skills.autoInject -> false
  assert.equal(scanSkillsWorkspace(sb).settings.autoInject, false);
  compSkills.handleInput("j"); // 移动到 proj-beta
  compSkills.handleInput("\r"); // Enter 插入 /skill:proj-beta
  assert.match(editorVal, /^\/skill:proj-beta\s*$/);
  assert.deepEqual(donePayload, { insertedSkill: "proj-beta" });

  // 3) Connectors: 8 大内置 + 项目 .pi/mcp.json + 桌面同构 desktop-connector-policies.json
  fs.writeFileSync(path.join(sb.cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { docs: { command: "npx", args: ["-y", "docs-mcp"] } } }), "utf8");
  const connInit = loadConnectorsState(sb);
  assert.equal(connInit.connectors.filter((c) => c.kind === "builtin").length, EQUAXIS_BUILTIN_CONNECTORS.length);
  assert.ok(connInit.connectors.some((c) => c.id === "mcp:docs"));

  const c1 = cycleConnectorPolicy({ ...sb, connectorId: "browser" }); // ask -> block
  const c2 = cycleConnectorPolicy({ ...sb, connectorId: "browser" }); // block -> allow
  assert.equal(c1.decision, "block");
  assert.equal(c2.decision, "allow");
  const persistedPolicy = JSON.parse(fs.readFileSync(sb.connectorPoliciesFile, "utf8"));
  assert.deepEqual(persistedPolicy, { version: 1, policies: { browser: "allow" } });

  // 4) Hooks: 全局 + 项目 hooks.json 读取与开关切换持久化
  fs.mkdirSync(path.dirname(sb.globalHooksFile), { recursive: true });
  fs.writeFileSync(sb.globalHooksFile, JSON.stringify({ version: 1, hooks: [{ id: "audit-start", event: "SessionStart", matcher: "*", command: "echo hi", onFailure: "warn", enabled: true }] }), "utf8");
  fs.writeFileSync(sb.projectHooksFile, JSON.stringify({ version: 1, hooks: [{ id: "guard-bash", event: "PreToolUse", matcher: "bash", command: "node check.mjs", onFailure: "block", enabled: true }] }), "utf8");
  const hooksBefore = loadHooksState(sb);
  assert.equal(hooksBefore.hooks.length, 2);
  const hToggle = toggleHookRuleState({ ...sb, scope: "project", id: "guard-bash" });
  assert.equal(hToggle.enabled, false);
  const projectHooksSaved = JSON.parse(fs.readFileSync(sb.projectHooksFile, "utf8"));
  assert.equal(projectHooksSaved.hooks[0].enabled, false);

  // 通过 UI 组件按 Space/Enter 交互切换 Hooks 与 Connectors 并持久化
  const compCust = createCustomizeCenterComponent({ ctx: { cwd: sb.cwd, ui: {} }, pi: {}, tui: { requestRender() {} }, done() {}, options: { ...sb, initialTab: "hooks" } });
  compCust.handleInput("j"); // 选到 guard-bash (project)
  compCust.handleInput(" "); // 重新开启
  assert.equal(JSON.parse(fs.readFileSync(sb.projectHooksFile, "utf8")).hooks[0].enabled, true);
  compCust.handleInput("3"); // 切换到连接器 Tab
  compCust.handleInput("\r"); // 循环 mcp-bridge 策略 (ask -> block)
  assert.equal(JSON.parse(fs.readFileSync(sb.connectorPoliciesFile, "utf8")).policies["mcp-bridge"], "block");
});

test(".pi/extensions/skills.ts：TUI 无参 /skills 启动生态工作台，非 TUI 或带参保留 notify，tool defaultActive: false 不变", async (t) => {
  const sb = createSandbox(t);
  fs.writeFileSync(path.join(sb.cwd, ".pi", "equaxis.json"), JSON.stringify({ schemaVersion: 1, skills: { rootDir: ".pi/skills" } }), "utf8");
  fs.mkdirSync(path.join(sb.projectSkillsDir, "demo-skill"), { recursive: true });
  fs.writeFileSync(path.join(sb.projectSkillsDir, "demo-skill", "SKILL.md"), "---\nname: demo-skill\ndescription: Demo\n---\nBody\n", "utf8");

  const { default: skillsExtension } = await import("../.pi/extensions/skills.ts");
  const tools = [];
  const commands = new Map();
  const mockPi = {
    registerTool(def) { tools.push(def); },
    registerCommand(name, def) { commands.set(name, def); },
    on() {}
  };
  skillsExtension(mockPi);

  assert.ok(tools.length >= 4);
  assert.ok(tools.every((tool) => tool.defaultActive === false), "skills 工具注册必须保留 defaultActive: false");

  const cmd = commands.get("skills");
  assert.ok(cmd);

  // 1) TUI 无参触发 ctx.ui.custom 打开工作台
  let customOpened = false, renderedOut = "", notifyCalls = 0;
  await cmd.handler("", {
    cwd: sb.cwd,
    mode: "tui",
    hasUI: true,
    ui: {
      theme: loadStrictPiTheme(),
      notify() { notifyCalls += 1; },
      setStatus() {},
      custom: async (factory) => {
        customOpened = true;
        const comp = factory({ requestRender() {} }, loadStrictPiTheme(), undefined, () => {});
        renderedOut = comp.render(92).join("\n");
        return undefined;
      }
    }
  });
  assert.equal(customOpened, true);
  assert.equal(notifyCalls, 0);
  assert.match(renderedOut, /Equaxis 扩展与生态工作台/);
  assert.match(renderedOut, /demo-skill/);

  // 2) TUI 带参数保留原 notify 输出
  let lastNotify = "";
  await cmd.handler("status", {
    cwd: sb.cwd, mode: "tui", hasUI: true,
    ui: {
      notify(msg) { lastNotify = msg; }, setStatus() {},
      custom: async () => { throw new Error("带参不应打开 overlay"); }
    }
  });
  assert.match(lastNotify, /demo-skill: Demo/);

  // 3) 非 TUI 无参保留原 notify 输出
  lastNotify = "";
  await cmd.handler("", {
    cwd: sb.cwd, mode: "print", hasUI: false,
    ui: {
      notify(msg) { lastNotify = msg; }, setStatus() {},
      custom: async () => { throw new Error("非 TUI 不应打开 overlay"); }
    }
  });
  assert.match(lastNotify, /Skills enabled/);
});

test("真实 Pi 1.8.0 严格 Theme 下双工作台跨宽度（68 / 98 列）零异常渲染且严格不超宽", async (t) => {
  const sb = createSandbox(t);
  const strictTheme = loadStrictPiTheme("equaxis-obsidian.json");
  await upsertProviderConfig({ ...sb, env: {}, id: "deepseek", apiKey: "sk-strict-theme-secret-001122" });

  const modelsComp = createModelsCenterComponent({
    ctx: { cwd: sb.cwd, modelRegistry: createFakeRegistry([{ provider: "deepseek", id: "deepseek-chat", name: "DeepSeek Chat" }]), ui: { theme: strictTheme } },
    pi: {}, tui: { requestRender() {} }, theme: strictTheme, done() {}, options: { ...sb, env: {} }
  });
  const custComp = createCustomizeCenterComponent({
    ctx: { cwd: sb.cwd, ui: { theme: strictTheme } },
    pi: {}, tui: { requestRender() {} }, theme: strictTheme, done() {}, options: sb
  });

  for (const w of [68, 98]) {
    for (const tabKey of ["1", "2"]) {
      modelsComp.handleInput(tabKey);
      const lines = modelsComp.render(w);
      assert.ok(lines.length > 5);
      for (const l of lines) assert.ok(visibleTuiWidth(l) <= w, `models-center width=${w} 超宽: ${l}`);
      assert.ok(!lines.join("\n").includes("sk-strict-theme-secret-001122"));
    }
    for (const tabKey of ["1", "2", "3", "4"]) {
      custComp.handleInput(tabKey);
      const lines = custComp.render(w);
      assert.ok(lines.length > 5);
      for (const l of lines) assert.ok(visibleTuiWidth(l) <= w, `customize-center width=${w} 超宽: ${l}`);
    }
  }
});

test("Wave2 customize-center regressions: seeds from legacy .pi/equaxis.json and toggleHookRuleState writes to target.scope", async (t) => {
  const { updateSkillsSettings } = await import("../src/tui/customize-center.mjs");
  const sb = createSandbox(t);
  fs.mkdirSync(path.join(sb.cwd, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(sb.cwd, ".pi", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, skills: { enabled: true, autoInject: false } }, null, 2),
    "utf8"
  );
  assert.equal(fs.existsSync(path.join(sb.cwd, ".equaxis", "equaxis.json")), false);

  updateSkillsSettings({ ...sb, scope: "project", enabled: true });
  const writtenCfg = JSON.parse(fs.readFileSync(path.join(sb.cwd, ".equaxis", "equaxis.json"), "utf8"));
  assert.equal(writtenCfg.skills.autoInject, false, "must preserve legacy .pi/equaxis.json fields when seeding .equaxis/equaxis.json");
  assert.equal(writtenCfg.skills.enabled, true);

  // Global hook toggled when caller passes default scope="project" must write to globalHooksFile, not projectHooksWriteFile
  fs.mkdirSync(path.dirname(sb.globalHooksFile), { recursive: true });
  fs.writeFileSync(
    sb.globalHooksFile,
    JSON.stringify({ version: 1, hooks: [{ id: "global-only", event: "PreToolUse", matcher: "*", command: "echo ok", enabled: true }] }, null, 2),
    "utf8"
  );
  const res = toggleHookRuleState({ ...sb, scope: "project", id: "global-only" });
  assert.equal(res.ok, true);
  assert.equal(res.file, sb.globalHooksFile);
  assert.equal(JSON.parse(fs.readFileSync(sb.globalHooksFile, "utf8")).hooks[0].enabled, false);
  assert.equal(fs.existsSync(sb.projectHooksFile), false);
});
