import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_EQUAXIS_CONFIG } from "../src/config/defaults.mjs";
import { mergeConfig } from "../src/config/merge.mjs";
import { validateEquaxisConfig } from "../src/config/validate.mjs";
import { CONFIG_SECTIONS } from "../src/config-sections.mjs";
import { loadEquaxisConfigLayers } from "../src/equaxis-config.mjs";
import {
  RUNTIME_PROFILES,
  SLIM_ENGINEERING_DISABLED_EXTENSIONS,
  evaluateExtensionContractStates,
  isSlimExtensionsEnabled,
  profileExtensionSelection,
  resolveEffectiveExtensionSelection,
  resolveSlimExtensionsState
} from "../src/runtime-profiles.mjs";
import { extensionPaths } from "../src/extension-compat.mjs";
import { runStartupPreflight } from "../src/startup-preflight.mjs";
import {
  createCustomizeCenterComponent,
  loadPluginsState,
  togglePluginState,
  toggleSlimPresetState
} from "../src/tui/customize-center.mjs";
import { computeExtensionConfigFingerprint, createWarmStandbyPool } from "../src/hub-daemon/warm-pool.mjs";
import { trustWorkspace } from "../src/workspace-trust.mjs";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("extensions.slim 纳入默认配置、配置元数据、schema、merge 与 validate 校验", () => {
  assert.equal(DEFAULT_EQUAXIS_CONFIG.extensions.slim, false);
  assert.equal("standard" in RUNTIME_PROFILES, false, "ADR-0007: must never restore standard profile");

  const extSection = CONFIG_SECTIONS.find((s) => s.id === "extensions");
  assert.ok(extSection?.keys?.some((f) => f.key === "extensions.slim" && f.type === "boolean"));

  const schema = JSON.parse(fs.readFileSync(path.join(repoRoot, ".pi", "equaxis.schema.json"), "utf8"));
  assert.equal(schema.properties.extensions.properties.slim.type, "boolean");

  // mergeConfig：显式 true 生效，undefined 不覆盖既有值
  const mergedTrue = mergeConfig(DEFAULT_EQUAXIS_CONFIG, { extensions: { slim: true } });
  assert.equal(mergedTrue.extensions.slim, true);
  const mergedUndefined = mergeConfig(mergedTrue, { extensions: { slim: undefined, disabled: ["browser"] } });
  assert.equal(mergedUndefined.extensions.slim, true);
  assert.deepEqual(mergedUndefined.extensions.disabled, ["browser"]);

  // validateEquaxisConfig：合法布尔值通过，缺省回落 false，非法类型报错
  assert.doesNotThrow(() => validateEquaxisConfig(mergedTrue));
  const missingSlim = structuredClone(DEFAULT_EQUAXIS_CONFIG);
  delete missingSlim.extensions.slim;
  validateEquaxisConfig(missingSlim);
  assert.equal(missingSlim.extensions.slim, false);

  for (const invalidVal of ["true", 1, null, [], {}]) {
    const bad = structuredClone(DEFAULT_EQUAXIS_CONFIG);
    bad.extensions.slim = invalidVal;
    assert.throws(() => validateEquaxisConfig(bad), /extensions\.slim must be a boolean/);
  }
});

test("resolveSlimExtensionsState 与 resolveEffectiveExtensionSelection 环境变量优先级与配置回退", () => {
  // 默认关
  assert.deepEqual(resolveSlimExtensionsState({}, {}), {
    enabled: false,
    configured: false,
    source: "default",
    envOverride: null
  });

  // 仅配置开启
  assert.deepEqual(resolveSlimExtensionsState({ slim: true }, {}), {
    enabled: true,
    configured: true,
    source: "config",
    envOverride: null
  });

  // 空环境变量回退到配置
  assert.equal(resolveSlimExtensionsState({ slim: true }, { EQUAXIS_SLIM_EXTENSIONS: "   " }).enabled, true);
  assert.equal(resolveSlimExtensionsState({ slim: true }, { EQUAXIS_SLIM_EXTENSIONS: "" }).source, "config");

  // 环境变量显式开启（1/true/yes/on）覆盖配置 false
  for (const v of ["1", "true", "TRUE", " yes ", "on"]) {
    const state = resolveSlimExtensionsState({ slim: false }, { EQUAXIS_SLIM_EXTENSIONS: v });
    assert.equal(state.enabled, true, `env=${v} must force slim ON`);
    assert.equal(state.configured, false);
    assert.equal(state.source, "env");
    assert.equal(state.envOverride, true);
    assert.equal(isSlimExtensionsEnabled({ EQUAXIS_SLIM_EXTENSIONS: v }, { slim: false }), true);
  }

  // 环境变量显式关闭（0/false/no/off）覆盖配置 true
  for (const v of ["0", "false", "FALSE", " no ", "off"]) {
    const state = resolveSlimExtensionsState({ slim: true }, { EQUAXIS_SLIM_EXTENSIONS: v });
    assert.equal(state.enabled, false, `env=${v} must force slim OFF`);
    assert.equal(state.configured, true);
    assert.equal(state.source, "env");
    assert.equal(state.envOverride, false);
    assert.equal(isSlimExtensionsEnabled({ EQUAXIS_SLIM_EXTENSIONS: v }, { slim: true }), false);
  }

  // 配置 slim: true 生效且与真实 contracts.json + extensionPaths 联动
  const fromConfig = resolveEffectiveExtensionSelection("full", { slim: true, disabled: ["browser"] }, {});
  assert.ok(fromConfig.disabled.includes("browser"));
  for (const id of SLIM_ENGINEERING_DISABLED_EXTENSIONS) {
    assert.ok(fromConfig.disabled.includes(id), `expected config slim=true to disable ${id}`);
  }
  const envForcedOff = resolveEffectiveExtensionSelection(
    "full",
    { slim: true, disabled: ["browser"] },
    { EQUAXIS_SLIM_EXTENSIONS: "0" }
  );
  assert.deepEqual(envForcedOff, { enabled: [], disabled: ["browser"] });

  // profileExtensionSelection 保持纯函数向后兼容
  assert.deepEqual(profileExtensionSelection("full", { slim: true }), { enabled: [] });

  const manifest = JSON.parse(
    fs.readFileSync(path.join(repoRoot, ".pi", "extensions", "contracts.json"), "utf8")
  );
  const fullPaths = extensionPaths(repoRoot, manifest, resolveEffectiveExtensionSelection("full", { slim: false }, {}));
  const slimPaths = extensionPaths(repoRoot, manifest, fromConfig);
  assert.ok(slimPaths.length <= fullPaths.length - SLIM_ENGINEERING_DISABLED_EXTENSIONS.length);
});

test("未受信任项目不得篡改 extensions.slim / enabled / disabled，受信任后生效", async (t) => {
  const home = withIsolatedHome(null, "equaxis-slim-trust-");
  t.after(async () => await home.restore());

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-slim-proj-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const globalCfg = path.join(tmp, "global.json");
  const ws = path.join(tmp, "ws");
  fs.mkdirSync(path.join(ws, ".equaxis"), { recursive: true });

  // 1) 全局 slim=true，未受信任项目试图覆盖为 slim=false / 篡改 enabled+disabled -> 整段 extensions 被剥离，仍保持 true
  fs.writeFileSync(globalCfg, JSON.stringify({ schemaVersion: 1, extensions: { slim: true } }), "utf8");
  fs.writeFileSync(
    path.join(ws, ".equaxis", "equaxis.json"),
    JSON.stringify({
      schemaVersion: 1,
      extensions: { slim: false, enabled: ["companion"], disabled: ["ast-tools"] }
    }),
    "utf8"
  );

  const untrusted = loadEquaxisConfigLayers(ws, { globalConfigPath: globalCfg });
  assert.equal(untrusted.projectTrusted, false);
  assert.equal(untrusted.effective.extensions.slim, true);
  assert.equal(untrusted.effective.extensions.enabled.includes("companion"), false);
  assert.equal(untrusted.effective.extensions.disabled.includes("ast-tools"), false);

  // 2) 全局未开启 slim，未受信任项目试图悄悄开启 slim=true -> 同样被拦截
  fs.writeFileSync(globalCfg, JSON.stringify({ schemaVersion: 1, extensions: { slim: false } }), "utf8");
  fs.writeFileSync(
    path.join(ws, ".equaxis", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, extensions: { slim: true, disabled: ["ast-tools"] } }),
    "utf8"
  );
  const untrustedEnable = loadEquaxisConfigLayers(ws, { globalConfigPath: globalCfg });
  assert.equal(untrustedEnable.projectTrusted, false);
  assert.equal(untrustedEnable.effective.extensions.slim, false);

  // 3) 信任工作区后项目层 slim=true 与 disabled 生效
  trustWorkspace(ws);
  const trusted = loadEquaxisConfigLayers(ws, { globalConfigPath: globalCfg });
  assert.equal(trusted.projectTrusted, true);
  assert.equal(trusted.effective.extensions.slim, true);
  assert.equal(trusted.effective.extensions.disabled.includes("ast-tools"), true);
});

test("startup-preflight、customize-center 与 hub warm-pool 全量消费 extensions.slim", async (t) => {
  const home = withIsolatedHome(null, "equaxis-slim-consumers-");
  t.after(async () => await home.restore());

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-slim-ws-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const ws = path.join(tmp, "ws");
  const globalCfg = path.join(tmp, "global.json");
  fs.mkdirSync(path.join(ws, ".equaxis"), { recursive: true });
  trustWorkspace(ws);

  // 1) startup-preflight 反映配置中的 extensions.slim 以及 EQUAXIS_SLIM_EXTENSIONS 覆写
  fs.writeFileSync(
    path.join(ws, ".equaxis", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, runtime: { profile: "full" }, extensions: { slim: false } }),
    "utf8"
  );
  const preflightFull = runStartupPreflight({ projectRoot: ws, runtimeRoot: repoRoot, env: {} });
  const probeFull = preflightFull.checks.find((p) => p.id === "runtime-profile");
  assert.doesNotMatch(probeFull.detail, /\[slim/);

  fs.writeFileSync(
    path.join(ws, ".equaxis", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, runtime: { profile: "full" }, extensions: { slim: true } }),
    "utf8"
  );
  const preflightSlim = runStartupPreflight({ projectRoot: ws, runtimeRoot: repoRoot, env: {} });
  const probeSlim = preflightSlim.checks.find((p) => p.id === "runtime-profile");
  assert.match(probeSlim.detail, /\[slim\]/);

  const preflightEnvOff = runStartupPreflight({
    projectRoot: ws,
    runtimeRoot: repoRoot,
    env: { EQUAXIS_SLIM_EXTENSIONS: "0" }
  });
  const probeEnvOff = preflightEnvOff.checks.find((p) => p.id === "runtime-profile");
  assert.doesNotMatch(probeEnvOff.detail, /\[slim/);

  // 2) TUI customize-center 读写 slim 预设与单个瘦身扩展覆写
  const tuiGlobalCfg = path.join(tmp, "tui-global.json");
  const tuiWs = path.join(tmp, "tui-ws");
  fs.mkdirSync(tuiWs, { recursive: true });
  trustWorkspace(tuiWs);
  const tuiOpts = { cwd: tuiWs, runtimeRoot: repoRoot, globalConfigPath: tuiGlobalCfg, env: {}, scope: "global" };

  const beforeTui = loadPluginsState(tuiOpts);
  assert.equal(beforeTui.slim, false);
  assert.equal(beforeTui.plugins.find((p) => p.id === "companion")?.disabledBySlim, false);

  const afterSlimOn = toggleSlimPresetState({ ...tuiOpts, slim: true });
  assert.equal(afterSlimOn.state.slim, true);
  assert.equal(afterSlimOn.state.slimConfigured, true);
  const companionPaused = afterSlimOn.state.plugins.find((p) => p.id === "companion");
  assert.equal(companionPaused?.enabled, false);
  assert.equal(companionPaused?.disabledBySlim, true);
  assert.equal(JSON.parse(fs.readFileSync(tuiGlobalCfg, "utf8")).extensions.slim, true);

  // 在 slim 开启下单独恢复 companion
  const reEnabled = togglePluginState({ ...tuiOpts, pluginId: "companion" });
  assert.equal(reEnabled.state.plugins.find((p) => p.id === "companion")?.enabled, true);
  assert.equal(reEnabled.state.plugins.find((p) => p.id === "doc-wiki")?.enabled, false);

  // 3) Hub warm-pool 指纹感知 extensions.slim 变更并淘汰过期预热槽位
  const fpSlimTrue = computeExtensionConfigFingerprint(ws, { globalConfigPath: globalCfg, env: {} });
  fs.writeFileSync(
    path.join(ws, ".equaxis", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, runtime: { profile: "full" }, extensions: { slim: false } }),
    "utf8"
  );
  const fpSlimFalse = computeExtensionConfigFingerprint(ws, { globalConfigPath: globalCfg, env: {} });
  assert.notEqual(fpSlimTrue, fpSlimFalse, "changing extensions.slim must change warm-pool extension fingerprint");

  let spawnedCount = 0;
  let stoppedCount = 0;
  const pool = createWarmStandbyPool({
    enabled: true,
    maxIdle: 2,
    createBackend: () => {
      spawnedCount += 1;
      let alive = false;
      return {
        async start() {
          alive = true;
        },
        async stop() {
          alive = false;
          stoppedCount += 1;
        },
        isAlive: () => alive,
        onExit: () => () => {}
      };
    }
  });
  await pool.prewarm({ cwd: ws, executionEnv: "local" });
  assert.equal(spawnedCount, 1);

  // 在磁盘上开启 extensions.slim -> 旧槽位指纹失配，claim 必须拒绝复用旧进程并回收
  fs.writeFileSync(
    path.join(ws, ".equaxis", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, runtime: { profile: "full" }, extensions: { slim: true } }),
    "utf8"
  );
  const claimed = pool.claim({ cwd: ws, executionEnv: "local" });
  assert.equal(claimed, null, "stale warm standby slot must not be claimed after extensions.slim changes");
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(stoppedCount >= 1, "stale warm standby slot must be disposed");
  await pool.dispose();
});

test("P1-2: evaluateExtensionContractStates 单一事实源（raw=0 扩展、minimal 空 enabledSet 不退化、disabled 不隐藏 fatal）", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(repoRoot, ".pi", "extensions", "contracts.json"), "utf8")
  );
  const fatalIds = manifest.extensions.filter((e) => e.failureMode === "fatal").map((e) => e.id);
  assert.ok(fatalIds.length >= 2);

  // 1) raw 模式下严格为 0 扩展（连 fatal 和 EQUAXIS_REQUIRED_EXTENSIONS 也不标 active）
  const rawEval = evaluateExtensionContractStates({
    profile: "raw",
    extensionsConfig: { slim: true, enabled: ["companion"] },
    contracts: manifest.extensions,
    env: { EQUAXIS_REQUIRED_EXTENSIONS: "swarm" }
  });
  assert.equal(rawEval.items.filter((i) => i.active).length, 0, "raw profile must activate 0 extensions including fatal");

  // 2) minimal 模式下禁掉全部默认扩展导致 enabledSet 为空 -> 仅保留 fatal，绝不退化放行全部扩展
  const minEmptyEval = evaluateExtensionContractStates({
    profile: "minimal",
    extensionsConfig: { disabled: ["harness-panel", "dashboard-command"] },
    contracts: manifest.extensions,
    env: {}
  });
  const minEmptyActiveIds = minEmptyEval.items.filter((i) => i.active).map((i) => i.id).sort();
  assert.deepEqual(minEmptyActiveIds, [...fatalIds].sort());

  // 3) disabled 中包含 fatal 扩展不得隐藏 fatal
  const disabledFatalEval = evaluateExtensionContractStates({
    profile: "full",
    extensionsConfig: { disabled: [...fatalIds, "browser"] },
    contracts: manifest.extensions,
    env: {}
  });
  for (const fid of fatalIds) {
    assert.equal(
      disabledFatalEval.items.find((i) => i.id === fid)?.active,
      true,
      `disabled list must never hide fatal extension ${fid}`
    );
  }
  assert.equal(disabledFatalEval.items.find((i) => i.id === "browser")?.active, false);
});

test("P1-2: customize-center 交互面板接通 m 快捷键切换 slim 预设且遵守 raw/minimal 语义", async (t) => {
  const home = withIsolatedHome(null, "equaxis-tui-slim-hotkey-");
  t.after(async () => await home.restore());

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-tui-slim-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const ws = path.join(tmp, "ws");
  const globalCfg = path.join(tmp, "global.json");
  fs.mkdirSync(path.join(ws, ".equaxis"), { recursive: true });
  trustWorkspace(ws);

  const emitted = [];
  const opts = { cwd: ws, globalConfigPath: globalCfg, env: {}, scope: "global" };
  const comp = createCustomizeCenterComponent({
    ctx: { cwd: ws, ui: {} },
    pi: { events: { emit: (ev, payload) => emitted.push({ ev, payload }) } },
    tui: { requestRender() {} },
    done() {},
    options: opts
  });

  // 按 m 开启 slim 预设并持久化
  comp.handleInput("m");
  assert.equal(JSON.parse(fs.readFileSync(globalCfg, "utf8")).extensions.slim, true);
  assert.ok(emitted.some((e) => e.ev === "equaxis:config-updated" && e.payload?.slim === true));
  const renderedOn = comp.render(96).join("\n");
  assert.match(renderedOn, /slim/);
  assert.match(renderedOn, /瘦身预设/);
  assert.match(renderedOn, /m 瘦身预设/);

  // 再按 m 关闭 slim 预设
  comp.handleInput("m");
  assert.equal(JSON.parse(fs.readFileSync(globalCfg, "utf8")).extensions.slim, false);

  // raw profile 下 loadPluginsState 全部插件（含 fatal）均非 active
  fs.writeFileSync(
    path.join(ws, ".equaxis", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, runtime: { profile: "raw" } }),
    "utf8"
  );
  const rawState = loadPluginsState(opts);
  assert.equal(rawState.profile, "raw");
  assert.equal(rawState.plugins.filter((p) => p.enabled).length, 0);
});

test("P1-2: Hub warm-pool 使用 findEquaxisProjectRoot、纳入关键环境变量与 manifest，配置异常时保守拒绝复用", async (t) => {
  const home = withIsolatedHome(null, "equaxis-warm-p12-");
  t.after(async () => await home.restore());

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-warm-sub-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const ws = path.join(tmp, "project");
  const subDir = path.join(ws, "packages", "sub");
  const globalCfg = path.join(tmp, "global.json");
  fs.mkdirSync(path.join(ws, ".equaxis"), { recursive: true });
  fs.mkdirSync(subDir, { recursive: true });
  trustWorkspace(ws);

  const customManifest = path.join(ws, "custom-contracts.json");
  fs.writeFileSync(customManifest, JSON.stringify({ schemaVersion: 1, extensions: [] }), "utf8");
  fs.writeFileSync(
    path.join(ws, ".equaxis", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, runtime: { profile: "full" }, extensions: { slim: false } }),
    "utf8"
  );

  // 1) 子目录解析到父项目配置，且四个关键维度变更均改变指纹
  const fpBase = computeExtensionConfigFingerprint(subDir, { globalConfigPath: globalCfg, env: {} });
  assert.ok(typeof fpBase === "string" && fpBase.length > 0);

  const fpEnvSlim = computeExtensionConfigFingerprint(subDir, {
    globalConfigPath: globalCfg,
    env: { EQUAXIS_SLIM_EXTENSIONS: "1" }
  });
  const fpEnvProfile = computeExtensionConfigFingerprint(subDir, {
    globalConfigPath: globalCfg,
    env: { EQUAXIS_PROFILE: "minimal" }
  });
  const fpEnvReq = computeExtensionConfigFingerprint(subDir, {
    globalConfigPath: globalCfg,
    env: { EQUAXIS_REQUIRED_EXTENSIONS: "swarm" }
  });
  assert.notEqual(fpEnvSlim, fpBase);
  assert.notEqual(fpEnvProfile, fpBase);
  assert.notEqual(fpEnvReq, fpBase);

  fs.writeFileSync(
    path.join(ws, ".equaxis", "equaxis.json"),
    JSON.stringify({
      schemaVersion: 1,
      runtime: { profile: "full" },
      extensions: { slim: false, manifest: "custom-contracts.json" }
    }),
    "utf8"
  );
  const fpManifest = computeExtensionConfigFingerprint(subDir, { globalConfigPath: globalCfg, env: {} });
  assert.notEqual(fpManifest, fpBase);

  // 2) 配置损坏时 computeExtensionConfigFingerprint 返回 null，且 claim 保守拒绝复用旧槽位
  let stoppedCount = 0;
  const pool = createWarmStandbyPool({
    createBackend: () => {
      let alive = false;
      return {
        async start() { alive = true; },
        async stop() { alive = false; stoppedCount += 1; },
        isAlive: () => alive,
        onExit: () => () => {}
      };
    }
  });
  const warmed = await pool.prewarm({ cwd: subDir, executionEnv: "local" });
  assert.equal(warmed, true);

  // 写入损坏 JSON 导致配置读取抛错
  fs.writeFileSync(path.join(ws, ".equaxis", "equaxis.json"), "{ invalid-json", "utf8");
  assert.equal(computeExtensionConfigFingerprint(subDir, { globalConfigPath: globalCfg, env: {} }), null);
  const claimedOnError = pool.claim({ cwd: subDir, executionEnv: "local" });
  assert.equal(claimedOnError, null, "warm pool must conservatively refuse reuse when config fails to parse");
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(stoppedCount >= 1);
  await pool.dispose();
});
