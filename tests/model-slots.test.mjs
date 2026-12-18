import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-model-slots-home-");
});
after(async () => {
  await suiteHome?.restore();
});
import { fileURLToPath } from "node:url";
import { loadEquaxisConfigLayers } from "../src/equaxis-config.mjs";
import {
  MODEL_SLOTS,
  applyModelSlot,
  describeProviderModels,
  getSlot,
  hasCredentials,
  listModelSlots,
  loadBuiltinCatalog,
  loadModelCatalog,
  loadUserCatalog,
  resolveDefaultMainModel,
  resolveUserPiSettingsPath,
  validateModelRef
} from "../src/model-slots.mjs";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "model-slots-"));
}

/** A fixture HOME with a custom provider catalog, like the real machine's
 * magpie gateway (loopback OpenAI-compatible endpoint). */
function fixtureHome() {
  const home = tmpDir();
  fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".pi", "agent", "models.json"),
    JSON.stringify({
      providers: {
        magpie: {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:3425/v1",
          models: [{ id: "upstream-a/DeepSeek-V4-Flash" }, { id: "upstream-a/Kimi-K3" }]
        }
      }
    }, null, 2),
    "utf8"
  );
  fs.writeFileSync(
    path.join(home, ".pi", "agent", "models-store.json"),
    JSON.stringify({
      "opencode-go": { models: [{ id: "beam-free" }] }
    }, null, 2),
    "utf8"
  );
  return home;
}

function fixtureProject(dream = { provider: "deepseek", model: "deepseek-flash" }) {
  const root = tmpDir();
  fs.mkdirSync(path.join(root, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".pi", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, memory: { dream } }, null, 2),
    "utf8"
  );
  return root;
}

// ---- catalogs ----

test("user catalog: merges models.json (providers wrapper) and models-store.json (direct)", () => {
  const catalog = loadUserCatalog(fixtureHome());
  assert.equal(catalog.size, 2);
  assert.deepEqual([...catalog.get("magpie").keys()], ["upstream-a/DeepSeek-V4-Flash", "upstream-a/Kimi-K3"]);
  assert.deepEqual([...catalog.get("opencode-go").keys()], ["beam-free"]);
  assert.equal(catalog.get("magpie").get("upstream-a/Kimi-K3").name, null);
});

test("user catalog: missing files yield an empty catalog, never a throw", () => {
  assert.equal(loadUserCatalog(tmpDir()).size, 0);
});

test("builtin catalog: pi-ai providers are loadable (deepseek/deepseek-flash is a real model)", () => {
  const catalog = loadBuiltinCatalog();
  assert.ok(catalog.size > 0, "bundled pi-ai catalog must not be empty");
  assert.ok(catalog.has("deepseek"), "deepseek is a bundled pi-ai provider");
  assert.ok(catalog.has("anthropic"), "anthropic is a bundled pi-ai provider");
  assert.ok(catalog.get("deepseek").has("deepseek-flash"));
});

test("full catalog: user providers overlay the bundled ones", () => {
  const catalog = loadModelCatalog(fixtureHome());
  assert.ok(catalog.has("magpie"), "custom provider present");
  if (loadBuiltinCatalog().size > 0) {
    assert.ok(catalog.has("deepseek"), "bundled provider still present");
    const pair = validateModelRef(catalog, "deepseek", "deepseek-flash");
    assert.equal(pair.ok, true);
    assert.equal(pair.known, true);
  }
});

// ---- validation ----

test("validateModelRef: known pair ok; wrong model under known provider rejected with the list", () => {
  const catalog = loadModelCatalog(fixtureHome());
  assert.deepEqual(validateModelRef(catalog, "magpie", "upstream-a/DeepSeek-V4-Flash"), { ok: true, known: true });

  const wrong = validateModelRef(catalog, "magpie", "deepseek-v4-flash");
  assert.equal(wrong.ok, false);
  assert.match(wrong.error, /provider "magpie" exists but has no model "deepseek-v4-flash"/);
  assert.match(wrong.error, /DeepSeek-V4-Flash/); // suggests what exists

  assert.equal(validateModelRef(catalog, "", "x").ok, false);
  assert.equal(validateModelRef(catalog, "magpie", "").ok, false);
});

test("validateModelRef: unknown providers are rejected when the builtin catalog is available", () => {
  const catalog = loadModelCatalog(fixtureHome());
  if (loadBuiltinCatalog().size === 0) return; // degrade path: skip
  const result = validateModelRef(catalog, "dreamai", "pro-1");
  assert.equal(result.ok, false);
  assert.match(result.error, /unknown provider "dreamai"/);
});

test("validateModelRef: stripped installs accept unknown providers with an unverified flag", () => {
  const userOnly = loadUserCatalog(fixtureHome());
  const result = validateModelRef(userOnly, "anthropic", "claude-sonnet-4", { builtinAvailable: false });
  assert.deepEqual(result, { ok: true, known: false, unverified: true });
});

// ---- listing ----

test("listModelSlots: valid pair reports known; broken pair reports the error; fallback semantics per slot", () => {
  const home = fixtureHome();
  const root = fixtureProject(); // deepseek/deepseek-flash — a real bundled pair
  const layers = loadEquaxisConfigLayers(root);
  const slots = listModelSlots({ effective: layers.effective, piSettings: {}, catalog: loadModelCatalog(home) });

  const dream = slots.find((s) => s.slot === "dream");
  assert.equal(dream.configured, true);
  assert.equal(dream.error, null);
  assert.equal(dream.fallback, "main/session model");
  if (loadBuiltinCatalog().size > 0) assert.equal(dream.known, true);

  const main = slots.find((s) => s.slot === "main");
  assert.equal(main.configured, false);
  assert.equal(main.fallback, "none");

  const advisor = slots.find((s) => s.slot === "advisor");
  assert.equal(advisor.configured, false);
  assert.equal(advisor.fallback, "main/session model");

  // 新增 planner 与 worker 槽位默认零配置回退到主会话模型
  const planner = slots.find((s) => s.slot === "planner");
  assert.ok(planner, "planner slot must be listed");
  assert.equal(planner.configured, false);
  assert.equal(planner.fallback, "main/session model");

  const worker = slots.find((s) => s.slot === "worker");
  assert.ok(worker, "worker slot must be listed");
  assert.equal(worker.configured, false);
  assert.equal(worker.fallback, "main/session model");

  // A broken pair surfaces as an error, not a crash.
  const brokenRoot = fixtureProject({ provider: "ghost-provider", model: "nope" });
  const brokenLayers = loadEquaxisConfigLayers(brokenRoot);
  const brokenSlots = listModelSlots({ effective: brokenLayers.effective, piSettings: {}, catalog: loadModelCatalog(home) });
  const broken = brokenSlots.find((s) => s.slot === "dream");
  if (loadBuiltinCatalog().size > 0) {
    assert.equal(broken.error !== null, true);
    assert.match(broken.error, /unknown provider/);
  }
});

// ---- apply ----

test("applyModelSlot: set + unset round-trip writes the project layer and validates", () => {
  const home = fixtureHome();
  const root = fixtureProject();
  const layers = loadEquaxisConfigLayers(root);

  // Setting the correct pair replaces the previous one.
  const projectConfigPath = path.join(root, ".equaxis", "equaxis.json");
  const set = applyModelSlot({ slotId: "dream", provider: "magpie", model: "upstream-a/DeepSeek-V4-Flash", cwd: root, layers, homeDir: home });
  assert.equal(path.resolve(set.file), projectConfigPath);
  const after = JSON.parse(fs.readFileSync(projectConfigPath, "utf8"));
  assert.equal(after.memory.dream.provider, "magpie");
  assert.equal(after.memory.dream.model, "upstream-a/DeepSeek-V4-Flash");

  // A typo'd model under a known provider is rejected before any write.
  assert.throws(
    () => applyModelSlot({ slotId: "dream", provider: "magpie", model: "nope", cwd: root, layers, homeDir: home }),
    /no model "nope"/
  );
  const unchanged = JSON.parse(fs.readFileSync(projectConfigPath, "utf8"));
  assert.equal(unchanged.memory.dream.model, "upstream-a/DeepSeek-V4-Flash");

  // Unset clears both keys (falls back to the session model at use time).
  applyModelSlot({ slotId: "dream", clear: true, cwd: root, layers, homeDir: home });
  const cleared = JSON.parse(fs.readFileSync(projectConfigPath, "utf8"));
  assert.equal(cleared.memory.dream.provider, undefined);
  assert.equal(cleared.memory.dream.model, undefined);

  // planner 与 worker 槽位支持写入与清空 plan.planner / swarm.worker 并通过配置校验
  for (const [slotId, section, sub] of [
    ["planner", "plan", "planner"],
    ["worker", "swarm", "worker"]
  ]) {
    const freshLayers = loadEquaxisConfigLayers(root);
    applyModelSlot({
      slotId,
      provider: "magpie",
      model: "upstream-a/Kimi-K3",
      cwd: root,
      layers: freshLayers,
      homeDir: home
    });
    const saved = JSON.parse(fs.readFileSync(projectConfigPath, "utf8"));
    assert.equal(saved[section][sub].provider, "magpie");
    assert.equal(saved[section][sub].model, "upstream-a/Kimi-K3");

    const loaded = loadEquaxisConfigLayers(root);
    const slotRow = listModelSlots({ effective: loaded.effective, piSettings: {}, catalog: loadModelCatalog(home) })
      .find((s) => s.slot === slotId);
    assert.equal(slotRow?.configured, true);
    assert.equal(slotRow?.resolved, "magpie/upstream-a/Kimi-K3");

    applyModelSlot({ slotId, clear: true, cwd: root, layers: loaded, homeDir: home });
    const afterClear = JSON.parse(fs.readFileSync(projectConfigPath, "utf8"));
    assert.equal(afterClear[section][sub].provider, undefined);
    assert.equal(afterClear[section][sub].model, undefined);
  }
});

test("applyModelSlot: main 默认写入用户级 settings.json（不污染项目仓库），并支持显式 project 覆盖与私有服务商校验", (t) => {
  const home = fixtureHome();
  const root = fixtureProject();
  const layers = loadEquaxisConfigLayers(root);
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 预置仅含 defaultThinkingLevel 的项目 .equaxis/settings.json，验证默认 user 作用域绝不改写它
  const projectSettingsPath = path.join(root, ".equaxis", "settings.json");
  fs.mkdirSync(path.dirname(projectSettingsPath), { recursive: true });
  fs.writeFileSync(projectSettingsPath, JSON.stringify({ defaultThinkingLevel: "off" }, null, 2), "utf8");

  const userRes = applyModelSlot({
    slotId: "main",
    provider: "magpie",
    model: "upstream-a/Kimi-K3",
    cwd: root,
    layers,
    homeDir: home,
    env: {}
  });
  assert.equal(userRes.scope, "user");
  const userSettingsPath = path.join(home, ".equaxis", "agent", "settings.json");
  assert.equal(path.resolve(userRes.file), path.resolve(userSettingsPath));
  const userSettings = JSON.parse(fs.readFileSync(userSettingsPath, "utf8"));
  assert.equal(userSettings.defaultProvider, "magpie");
  assert.equal(userSettings.defaultModel, "upstream-a/Kimi-K3");

  // 项目 .pi/settings.json 必须保持原样干净
  const untouchedProject = JSON.parse(fs.readFileSync(projectSettingsPath, "utf8"));
  assert.equal(untouchedProject.defaultProvider, undefined);
  assert.equal(untouchedProject.defaultModel, undefined);
  assert.equal(untouchedProject.defaultThinkingLevel, "off");

  // clear 同样默认清理用户级，不触碰项目 .pi/settings.json
  const clearedUser = applyModelSlot({
    slotId: "main",
    clear: true,
    cwd: root,
    layers,
    homeDir: home,
    env: {}
  });
  assert.equal(clearedUser.scope, "user");
  const cleared = JSON.parse(fs.readFileSync(userSettingsPath, "utf8"));
  assert.equal(cleared.defaultProvider, undefined);
  assert.equal(cleared.defaultModel, undefined);

  // 显式 scope: "project" 时写入 <cwd>/.pi/settings.json，并保留既有字段
  const projRes = applyModelSlot({
    slotId: "main",
    provider: "magpie",
    model: "upstream-a/Kimi-K3",
    cwd: root,
    layers,
    homeDir: home,
    env: {},
    scope: "project"
  });
  assert.equal(projRes.scope, "project");
  assert.equal(path.resolve(projRes.file), path.resolve(projectSettingsPath));
  const projSettings = JSON.parse(fs.readFileSync(projectSettingsPath, "utf8"));
  assert.equal(projSettings.defaultProvider, "magpie");
  assert.equal(projSettings.defaultModel, "upstream-a/Kimi-K3");
  assert.equal(projSettings.defaultThinkingLevel, "off");

  // scope: "project" 缺少 cwd 时抛错
  assert.throws(
    () => applyModelSlot({ slotId: "main", provider: "magpie", model: "upstream-a/Kimi-K3", homeDir: home, env: {}, scope: "project" }),
    /cwd is required/i
  );

  // scope: "project" 禁止写入不可解析的私有/未知 provider
  assert.throws(
    () =>
      applyModelSlot({
        slotId: "main",
        provider: "unresolvable-private",
        model: "secret-model",
        cwd: root,
        layers,
        homeDir: home,
        env: {},
        scope: "project"
      }),
    /unresolvable private provider|unknown provider/i
  );
  const stillProjSettings = JSON.parse(fs.readFileSync(projectSettingsPath, "utf8"));
  assert.equal(stillProjSettings.defaultProvider, "magpie");
});

test("resolveUserPiSettingsPath 与 resolveDefaultMainModel 按项目→用户优先级解析且不回退 runtimeRoot", (t) => {
  const home = fixtureHome();
  const root = fixtureProject();
  const customAgentDir = path.join(tmpDir(), "custom-agent");
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(path.dirname(customAgentDir), { recursive: true, force: true });
  });

  // 1. resolveUserPiSettingsPath 优先 PI_CODING_AGENT_DIR，否则回落 homeDir/.equaxis/agent/settings.json
  assert.equal(
    path.resolve(resolveUserPiSettingsPath(home, {})),
    path.resolve(path.join(home, ".equaxis", "agent", "settings.json"))
  );
  assert.equal(
    path.resolve(resolveUserPiSettingsPath(home, { PI_CODING_AGENT_DIR: `  ${customAgentDir}  ` })),
    path.resolve(path.join(customAgentDir, "settings.json"))
  );

  // 2. 项目与用户都未设置主模型（即便项目存在 defaultThinkingLevel 且外部工作区之外有 runtimeRoot）应返回 null
  const projectSettingsPath = path.join(root, ".equaxis", "settings.json");
  fs.mkdirSync(path.dirname(projectSettingsPath), { recursive: true });
  fs.writeFileSync(projectSettingsPath, JSON.stringify({ defaultThinkingLevel: "off" }), "utf8");
  assert.equal(resolveDefaultMainModel({ cwd: root, homeDir: home, env: {} }), null);

  // 2.5 验证仅有遗留 .pi/agent/settings.json 时兼容读取；写入 .equaxis/agent/settings.json 后以新目录优先
  const legacyUserSettingsPath = path.join(home, ".pi", "agent", "settings.json");
  fs.writeFileSync(
    legacyUserSettingsPath,
    JSON.stringify({ defaultProvider: "magpie", defaultModel: "upstream-a/Kimi-K3", defaultThinkingLevel: "low" }),
    "utf8"
  );
  assert.equal(resolveDefaultMainModel({ cwd: root, homeDir: home, env: {} })?.model, "upstream-a/Kimi-K3");

  // 3. 用户级 ~/.equaxis/agent/settings.json 优先于遗留 ~/.pi/agent/settings.json
  const userSettingsPath = path.join(home, ".equaxis", "agent", "settings.json");
  fs.mkdirSync(path.dirname(userSettingsPath), { recursive: true });
  fs.writeFileSync(
    userSettingsPath,
    JSON.stringify({ defaultProvider: "magpie", defaultModel: "upstream-a/DeepSeek-V4-Flash", defaultThinkingLevel: "medium" }),
    "utf8"
  );
  const userResolved = resolveDefaultMainModel({ cwd: root, homeDir: home, env: {} });
  assert.deepEqual(userResolved, {
    provider: "magpie",
    model: "upstream-a/DeepSeek-V4-Flash",
    thinkingLevel: "medium",
    scope: "user",
    file: path.resolve(userSettingsPath)
  });

  // 4. listModelSlots 传入 cwd/homeDir/env 时自动合并用户级主模型
  const layers = loadEquaxisConfigLayers(root);
  const mergedSlots = listModelSlots({
    effective: layers.effective,
    piSettings: {},
    cwd: root,
    homeDir: home,
    env: {},
    catalog: loadModelCatalog(home)
  });
  assert.equal(mergedSlots.find((s) => s.slot === "main")?.resolved, "magpie/upstream-a/DeepSeek-V4-Flash");

  // 5. 项目显式覆盖时命中 project 作用域并高于用户级
  fs.writeFileSync(
    projectSettingsPath,
    JSON.stringify({ defaultProvider: "opencode-go", defaultModel: "beam-free", defaultThinkingLevel: "high" }),
    "utf8"
  );
  const projectResolved = resolveDefaultMainModel({ cwd: root, homeDir: home, env: {} });
  assert.deepEqual(projectResolved, {
    provider: "opencode-go",
    model: "beam-free",
    thinkingLevel: "high",
    scope: "project",
    file: path.resolve(projectSettingsPath)
  });

  // 6. PI_CODING_AGENT_DIR 可覆盖用户级 settings.json 来源
  fs.mkdirSync(customAgentDir, { recursive: true });
  fs.writeFileSync(
    path.join(customAgentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "magpie", defaultModel: "upstream-a/Kimi-K3" }),
    "utf8"
  );
  const freshProject = tmpDir();
  t.after(() => fs.rmSync(freshProject, { recursive: true, force: true }));
  const envResolved = resolveDefaultMainModel({
    cwd: freshProject,
    homeDir: home,
    env: { PI_CODING_AGENT_DIR: customAgentDir }
  });
  assert.equal(envResolved?.scope, "user");
  assert.equal(envResolved?.model, "upstream-a/Kimi-K3");
  assert.equal(path.resolve(envResolved?.file ?? ""), path.resolve(path.join(customAgentDir, "settings.json")));
});

test("applyModelSlot: unknown slots are refused; every declared slot is resolvable", () => {
  const home = fixtureHome();
  const root = fixtureProject();
  const layers = loadEquaxisConfigLayers(root);
  assert.throws(() => applyModelSlot({ slotId: "ghost", provider: "a", model: "b", cwd: root, layers, homeDir: home }), /unknown model slot "ghost"/);
  assert.ok(MODEL_SLOTS.every((slot) => typeof getSlot(slot.id)?.id === "string"));
  assert.equal(getSlot("nope"), null);
});

// ---- catalog browsing (the "show me what I can pick" surface) ----

test("hasCredentials: auth.json entry, inline apiKey, and absence", () => {
  const home = tmpDir();
  fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".pi", "agent", "auth.json"),
    JSON.stringify({ "opencode-go": { type: "api_key", key: "x" } }, null, 2),
    "utf8"
  );
  fs.writeFileSync(
    path.join(home, ".pi", "agent", "models.json"),
    JSON.stringify({ providers: { magpie: { api: "openai-completions", apiKey: "inline", models: [] } } }, null, 2),
    "utf8"
  );
  assert.deepEqual(hasCredentials("opencode-go", home), { ok: true, source: "auth.json" });
  assert.deepEqual(hasCredentials("magpie", home), { ok: true, source: "models.json" });
  assert.deepEqual(hasCredentials("deepseek", home), { ok: false, source: null });
  // No files at all → clean negative, never a throw.
  assert.deepEqual(hasCredentials("anything", tmpDir()), { ok: false, source: null });
});

test("describeProviderModels: rows sorted by id with names; unknown provider is null", () => {
  const catalog = loadUserCatalog(fixtureHome());
  const rows = describeProviderModels(catalog, "magpie");
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.id), ["upstream-a/DeepSeek-V4-Flash", "upstream-a/Kimi-K3"]);
  assert.ok(rows.every((r) => r.name === null));
  assert.equal(describeProviderModels(catalog, "nope"), null);

  // Builtin entries carry display names.
  const builtin = loadBuiltinCatalog();
  if (builtin.size > 0) {
    const deepseek = describeProviderModels(builtin, "deepseek");
    const flash = deepseek.find((m) => m.id === "deepseek-flash");
    assert.equal(flash.name, "DeepSeek V4.1 Flash");
  }
});

test("scripts/equaxis.mjs CLI model 命令默认写用户级 settings.json 且移除 runtimeRoot/.pi/settings.json 回退", (t) => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const cliPath = path.join(repoRoot, "scripts", "equaxis.mjs");
  const cliSrc = fs.readFileSync(cliPath, "utf8");
  assert.equal(cliSrc.includes('path.join(runtimeRoot, ".pi", "settings.json")'), false);
  assert.match(cliSrc, /\bresolveDefaultMainModel\b/);

  const sandbox = tmpDir();
  const home = path.join(sandbox, "home");
  const agentDir = path.join(sandbox, "agent");
  const workspace = path.join(sandbox, "workspace");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(path.join(workspace, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(workspace, ".pi", "equaxis.json"), JSON.stringify({ schemaVersion: 1 }), "utf8");
  fs.writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        magpie: {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:3425/v1",
          models: [{ id: "upstream-a/Kimi-K3" }]
        }
      }
    }),
    "utf8"
  );
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PI_CODING_AGENT_DIR: agentDir,
    NO_COLOR: "1"
  };

  const setStdout = execFileSync(
    process.execPath,
    [cliPath, "model", "main", "magpie", "upstream-a/Kimi-K3", "--json"],
    { cwd: workspace, env, encoding: "utf8", windowsHide: true }
  );
  const setResult = JSON.parse(setStdout);
  assert.equal(setResult.scope, "user");
  assert.equal(path.resolve(setResult.file), path.resolve(path.join(agentDir, "settings.json")));
  assert.equal(fs.existsSync(path.join(workspace, ".pi", "settings.json")), false);

  const listStdout = execFileSync(
    process.execPath,
    [cliPath, "model", "list", "--json"],
    { cwd: workspace, env, encoding: "utf8", windowsHide: true }
  );
  const slots = JSON.parse(listStdout);
  const mainSlot = slots.find((s) => s.slot === "main");
  assert.equal(mainSlot?.configured, true);
  assert.equal(mainSlot?.resolved, "magpie/upstream-a/Kimi-K3");
});

test("EQUAXIS_AGENT_DIR 优先于 PI_CODING_AGENT_DIR、展开前导 ~，且仅设 EQUAXIS_HOME 时可读取 sibling magpie.json", (t) => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const cliPath = path.join(repoRoot, "scripts", "equaxis.mjs");
  const sandbox = tmpDir();
  const eqHome = path.join(sandbox, "eq-home");
  const hostHome = path.join(sandbox, "host-home");
  const eqAgentDir = path.join(sandbox, "eq-agent");
  const piAgentDir = path.join(sandbox, "pi-agent");
  const workspace = path.join(sandbox, "ws");
  const mockPi = path.join(sandbox, "mock-pi.mjs");
  const capturedArgsFile = path.join(sandbox, "captured-args.json");

  fs.mkdirSync(path.join(eqHome, ".equaxis", "agent"), { recursive: true });
  fs.mkdirSync(path.join(hostHome, ".equaxis", "agent"), { recursive: true });
  fs.mkdirSync(eqAgentDir, { recursive: true });
  fs.mkdirSync(piAgentDir, { recursive: true });
  fs.mkdirSync(path.join(workspace, ".equaxis"), { recursive: true });
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

  fs.writeFileSync(path.join(workspace, ".equaxis", "equaxis.json"), JSON.stringify({ schemaVersion: 1 }), "utf8");
  fs.writeFileSync(
    path.join(eqHome, ".equaxis", "magpie.json"),
    JSON.stringify({
      defaultProvider: "magpie",
      defaultModel: "auto/eq-home-model",
      baseUrl: "http://127.0.0.1:4123/v1",
      apiKey: "sk-eq-home-magpie-test",
      models: [{ id: "auto/eq-home-model" }]
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(eqAgentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "eq-prov", defaultModel: "eq-model-1" }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(eqAgentDir, "models.json"),
    JSON.stringify({
      providers: {
        "eq-only-gw": { api: "openai-completions", baseUrl: "http://127.0.0.1:4124/v1", models: [{ id: "m-eq" }] }
      }
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(piAgentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "pi-prov", defaultModel: "pi-model-9" }),
    "utf8"
  );

  // 1) EQUAXIS_AGENT_DIR 优先于 PI_CODING_AGENT_DIR，且支持前导 ~ 与 env.HOME 回退
  assert.equal(
    path.resolve(resolveUserPiSettingsPath(undefined, { EQUAXIS_AGENT_DIR: eqAgentDir, PI_CODING_AGENT_DIR: piAgentDir })),
    path.resolve(path.join(eqAgentDir, "settings.json"))
  );
  assert.equal(
    path.resolve(resolveUserPiSettingsPath(undefined, { EQUAXIS_AGENT_DIR: "~/tilde-agent", PI_CODING_AGENT_DIR: piAgentDir, HOME: eqHome, USERPROFILE: eqHome })),
    path.resolve(path.join(eqHome, "tilde-agent", "settings.json"))
  );
  assert.equal(
    path.resolve(resolveUserPiSettingsPath(undefined, { HOME: hostHome, USERPROFILE: "" })),
    path.resolve(path.join(hostHome, ".equaxis", "agent", "settings.json"))
  );

  // 2) resolveDefaultMainModel 在双 env 并存时命中 EQUAXIS_AGENT_DIR
  const resolvedDual = resolveDefaultMainModel({
    cwd: workspace,
    env: { EQUAXIS_AGENT_DIR: eqAgentDir, PI_CODING_AGENT_DIR: piAgentDir }
  });
  assert.equal(resolvedDual?.provider, "eq-prov");
  assert.equal(resolvedDual?.model, "eq-model-1");

  // 3) applyModelSlot 在双 env 并存时合并 EQUAXIS_AGENT_DIR 自定义服务商目录
  const layers = loadEquaxisConfigLayers(workspace);
  const applied = applyModelSlot({
    slotId: "main",
    provider: "eq-only-gw",
    model: "m-eq",
    cwd: workspace,
    layers,
    homeDir: hostHome,
    env: { EQUAXIS_AGENT_DIR: eqAgentDir, PI_CODING_AGENT_DIR: piAgentDir }
  });
  assert.equal(applied.provider, "eq-only-gw");
  assert.equal(path.resolve(applied.file), path.resolve(path.join(eqAgentDir, "settings.json")));

  // 4) 仅设 EQUAXIS_HOME（不设 HOME/USERPROFILE 与 PI_CODING_AGENT_DIR）时，resolveDefaultMainModel 与 scripts/equaxis.mjs L696 均能读取 <EQUAXIS_HOME>/.equaxis/magpie.json
  const eqOnlyDefault = resolveDefaultMainModel({
    cwd: workspace,
    env: { EQUAXIS_HOME: eqHome }
  });
  assert.equal(eqOnlyDefault?.provider, "magpie");
  assert.equal(eqOnlyDefault?.model, "auto/eq-home-model");
  assert.equal(eqOnlyDefault?.scope, "magpie");

  fs.writeFileSync(
    mockPi,
    `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(capturedArgsFile)}, JSON.stringify({ argv: process.argv.slice(2), piDir: process.env.PI_CODING_AGENT_DIR }), "utf8");\n`,
    "utf8"
  );
  const cleanEnv = { ...process.env, EQUAXIS_HOME: eqHome, EQUAXIS_PI_ENTRY: mockPi, ELECTRON_RUN_AS_NODE: "1", NO_COLOR: "1" };
  delete cleanEnv.EQUAXIS_AGENT_DIR;
  delete cleanEnv.PI_CODING_AGENT_DIR;
  delete cleanEnv.EQUAXIS_E2E_HOME;
  execFileSync(process.execPath, [cliPath, "--mode", "json"], {
    cwd: workspace,
    env: cleanEnv,
    encoding: "utf8",
    windowsHide: true
  });
  const captured = JSON.parse(fs.readFileSync(capturedArgsFile, "utf8"));
  assert.equal(path.resolve(captured.piDir), path.resolve(path.join(eqHome, ".equaxis", "agent")));
  const provIdx = captured.argv.indexOf("--provider");
  const modIdx = captured.argv.indexOf("--model");
  assert.equal(provIdx !== -1 ? captured.argv[provIdx + 1] : null, "magpie");
  assert.equal(modIdx !== -1 ? captured.argv[modIdx + 1] : null, "auto/eq-home-model");
});

test("hasCredentials: 识别 equaxis-safe-storage 锁定占位符并支持注入环境变量解锁与 models.json 回退", () => {
  const home = tmpDir();
  const agentDir = path.join(home, ".equaxis", "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentDir, "auth.json"),
    JSON.stringify({
      deepseek: {
        type: "api_key",
        key: "${EQUAXIS_VAULT_KEY_DEEPSEEK_AABBCCDD}",
        storage: "equaxis-safe-storage",
        encryptedKey: "AQAAencrypted"
      }
    }),
    "utf8"
  );

  // 未解锁环境变量时不能误报 ok: true
  assert.deepEqual(hasCredentials("deepseek", home, {}), {
    ok: false,
    source: null,
    locked: true,
    reason: "desktop-vault-locked",
    envVar: "EQUAXIS_VAULT_KEY_DEEPSEEK_AABBCCDD"
  });

  // Electron 主进程解密注入对应占位环境变量后恢复可用
  assert.deepEqual(
    hasCredentials("deepseek", home, { EQUAXIS_VAULT_KEY_DEEPSEEK_AABBCCDD: "sk-unlocked-vault-value" }),
    { ok: true, source: "auth.json" }
  );

  // auth.json 锁定同时若 models.json 配有内联 key，仍可回退为可用
  fs.writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({ providers: { deepseek: { api: "openai-completions", apiKey: "sk-inline-fallback", models: [] } } }),
    "utf8"
  );
  assert.deepEqual(hasCredentials("deepseek", home, {}), { ok: true, source: "models.json" });
});
