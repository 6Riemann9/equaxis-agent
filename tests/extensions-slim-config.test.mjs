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
  isSlimExtensionsEnabled,
  profileExtensionSelection,
  resolveEffectiveExtensionSelection,
  resolveSlimExtensionsState
} from "../src/runtime-profiles.mjs";
import { extensionPaths } from "../src/extension-compat.mjs";
import { runStartupPreflight } from "../src/startup-preflight.mjs";
import { loadPluginsState, togglePluginState, toggleSlimPresetState } from "../src/tui/customize-center.mjs";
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
