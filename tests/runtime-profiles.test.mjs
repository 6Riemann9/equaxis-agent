import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  RUNTIME_PROFILES,
  SLIM_ENGINEERING_DISABLED_EXTENSIONS,
  isRuntimeProfile,
  isSlimExtensionsEnabled,
  profileExtensionSelection,
  resolveEffectiveExtensionSelection,
  resolveRequiredExtensionsFromEnv
} from "../src/runtime-profiles.mjs";
import { extensionPaths } from "../src/extension-compat.mjs";

test("profile extension sets keep only raw/minimal/full with full as default", () => {
  // minimal: governance core only (policy/approval/trace/budget live in reliability).
  const minimal = profileExtensionSelection("minimal");
  assert.ok(minimal.enabled.includes("harness-panel"));
  assert.ok(!minimal.enabled.includes("memory"));
  assert.ok(!minimal.enabled.includes("web-crawler"));

  const withCodeGraph = profileExtensionSelection("minimal", { enabled: ["ast-tools", "code-graph"] });
  assert.ok(withCodeGraph.enabled.includes("ast-tools"));
  assert.ok(withCodeGraph.enabled.includes("code-graph"));
  // full: empty enabled list means "every manifest contract".
  assert.deepEqual(profileExtensionSelection("full"), { enabled: [] });
  // raw: no Equaxis extensions at all.
  assert.equal(profileExtensionSelection("raw"), null);
  // standard was intentionally removed in favor of full + lazy tool activation.
  assert.throws(() => profileExtensionSelection("standard"), /unknown runtime profile/);
});

test("explicit extensions.enabled/disabled override the profile", () => {
  const withMemory = profileExtensionSelection("minimal", { enabled: ["memory", "skills"] });
  assert.ok(withMemory.enabled.includes("memory"));
  assert.ok(withMemory.enabled.includes("skills"));
  const withoutCatalog = profileExtensionSelection("minimal", { disabled: ["harness-panel"] });
  assert.ok(!withoutCatalog.enabled.includes("harness-panel"));
  const explicitWins = profileExtensionSelection("full", { enabled: ["memory"], disabled: ["memory"] });
  assert.ok(!explicitWins.enabled.includes("memory"));
});

test("unknown profiles are rejected and profile constants are stable", () => {
  assert.throws(() => profileExtensionSelection("turbo"), /unknown runtime profile/);
  assert.equal(isRuntimeProfile("standard"), false);
  assert.equal(isRuntimeProfile("minimal"), true);
  assert.equal(isRuntimeProfile("full"), true);
  assert.equal(isRuntimeProfile("raw"), true);
  assert.equal(isRuntimeProfile("other"), false);
  assert.equal(RUNTIME_PROFILES.raw.extensionIds.length, 0);
  assert.equal(RUNTIME_PROFILES.full.extensionIds, null);
  assert.equal("standard" in RUNTIME_PROFILES, false);
});

test("profile sets never include the fatal core extensions twice", () => {
  // provider/reliability are fatal and always loaded by extensionPaths;
  // profile sets must not depend on listing them.
  for (const profile of ["raw", "minimal"]) {
    const selection = profileExtensionSelection(profile);
    if (selection) {
      assert.equal(new Set(selection.enabled).size, selection.enabled.length, profile + " has no duplicate ids");
    }
  }
});

test("full profile ignores stale extensions.enabled allowlist while preserving disabled", () => {
  assert.deepEqual(profileExtensionSelection("full", { enabled: ["memory", "browser"] }), { enabled: [] });
  assert.deepEqual(
    profileExtensionSelection("full", { enabled: ["memory", "browser"], disabled: ["ast-tools", "memory"] }),
    { enabled: [], disabled: ["ast-tools", "memory"] }
  );
  assert.deepEqual(
    profileExtensionSelection("minimal", { enabled: ["memory"], disabled: ["harness-panel"] }),
    { enabled: ["dashboard-command", "memory"], disabled: ["harness-panel"] }
  );
});

test("resolveRequiredExtensionsFromEnv parses comma-separated list and forces swarm for Swarm workers", () => {
  assert.deepEqual(resolveRequiredExtensionsFromEnv({}), []);
  assert.deepEqual(resolveRequiredExtensionsFromEnv({ EQUAXIS_SWARM_AGENT: "   " }), []);
  assert.deepEqual(resolveRequiredExtensionsFromEnv({ EQUAXIS_SWARM_AGENT: "ext-swarm-core" }), ["swarm"]);
  assert.deepEqual(
    resolveRequiredExtensionsFromEnv({ EQUAXIS_REQUIRED_EXTENSIONS: "memory, , swarm, memory, ast-tools" }),
    ["memory", "swarm", "ast-tools"]
  );
  assert.deepEqual(
    resolveRequiredExtensionsFromEnv({
      EQUAXIS_REQUIRED_EXTENSIONS: "memory, code-graph",
      EQUAXIS_SWARM_AGENT: "worker-1"
    }),
    ["memory", "code-graph", "swarm"]
  );
});

test("EQUAXIS_SLIM_EXTENSIONS 在保留三档契约前提下按需关闭低频扩展并尊重显式 enabled", () => {
  assert.equal(isSlimExtensionsEnabled({}), false);
  assert.equal(isSlimExtensionsEnabled({ EQUAXIS_SLIM_EXTENSIONS: "0" }), false);
  assert.equal(isSlimExtensionsEnabled({ EQUAXIS_SLIM_EXTENSIONS: "false" }), false);
  assert.equal(isSlimExtensionsEnabled({ EQUAXIS_SLIM_EXTENSIONS: "1" }), true);
  assert.equal(isSlimExtensionsEnabled({ EQUAXIS_SLIM_EXTENSIONS: " true " }), true);

  // 未启用时与 profileExtensionSelection 完全一致
  assert.deepEqual(
    resolveEffectiveExtensionSelection("full", { disabled: ["browser"] }, {}),
    { enabled: [], disabled: ["browser"] }
  );

  // 启用瘦身预设：full 合并 5 项低频禁用列表
  const slimFull = resolveEffectiveExtensionSelection(
    "full",
    { disabled: ["browser"] },
    { EQUAXIS_SLIM_EXTENSIONS: "1" }
  );
  assert.deepEqual(slimFull.enabled, []);
  assert.ok(slimFull.disabled.includes("browser"));
  for (const id of SLIM_ENGINEERING_DISABLED_EXTENSIONS) {
    assert.ok(slimFull.disabled.includes(id), `expected slim preset to disable ${id}`);
  }

  // 用户显式 enabled 的扩展优先保留，不被瘦身预设覆盖禁用
  const withExplicit = resolveEffectiveExtensionSelection(
    "full",
    { enabled: ["doc-wiki"], disabled: ["browser"] },
    { EQUAXIS_SLIM_EXTENSIONS: "1" }
  );
  assert.equal(withExplicit.disabled.includes("doc-wiki"), false);
  assert.equal(withExplicit.disabled.includes("companion"), true);

  // raw 与 minimal 边界安全
  assert.equal(resolveEffectiveExtensionSelection("raw", {}, { EQUAXIS_SLIM_EXTENSIONS: "1" }), null);
  const slimMinimal = resolveEffectiveExtensionSelection("minimal", {}, { EQUAXIS_SLIM_EXTENSIONS: "1" });
  assert.ok(slimMinimal.enabled.includes("harness-panel"));
  assert.ok(slimMinimal.enabled.includes("dashboard-command"));

  // 与真实 contracts.json 和 extensionPaths 联动：全部瘦身 ID 均存在于清单且非 fatal，且真实加载路径被过滤
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const manifest = JSON.parse(
    fs.readFileSync(path.join(repoRoot, ".pi", "extensions", "contracts.json"), "utf8")
  );
  const byId = new Map(manifest.extensions.map((ext) => [ext.id, ext]));
  for (const id of SLIM_ENGINEERING_DISABLED_EXTENSIONS) {
    const entry = byId.get(id);
    assert.ok(entry, `slim extension ${id} must exist in contracts.json`);
    assert.notEqual(entry.failureMode, "fatal", `slim extension ${id} must not be fatal`);
  }
  const fullPaths = extensionPaths(repoRoot, manifest, { enabled: [] });
  const slimPaths = extensionPaths(repoRoot, manifest, slimFull);
  assert.ok(slimPaths.length < fullPaths.length, "slim preset must load fewer extensions than full");
  for (const id of SLIM_ENGINEERING_DISABLED_EXTENSIONS) {
    const entry = byId.get(id);
    const expectedPath = path.join(repoRoot, ".pi", "extensions", entry.entry);
    assert.equal(slimPaths.includes(expectedPath), false, `slim preset must exclude ${entry.entry}`);
  }
});

test("startup-preflight respects EQUAXIS_PROFILE and adaptive-router honors explicit success:false", async () => {
  const { runStartupPreflight } = await import("../src/startup-preflight.mjs");
  const { compareBenchmarkDistributions } = await import("../src/adaptive-router.mjs");

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const preflightMin = runStartupPreflight({
    projectRoot: repoRoot,
    env: { ...process.env, EQUAXIS_PROFILE: "minimal" }
  });
  const profileCheck = preflightMin.checks.find((c) => c.id === "runtime-profile");
  assert.equal(profileCheck?.ok, true);
  assert.match(profileCheck?.detail ?? "", /^minimal\b/);

  const preflightBad = runStartupPreflight({
    projectRoot: repoRoot,
    env: { ...process.env, EQUAXIS_PROFILE: "bogus" }
  });
  const badCheck = preflightBad.checks.find((c) => c.id === "runtime-profile");
  assert.equal(badCheck?.ok, false);
  assert.match(badCheck?.detail ?? "", /unknown profile: bogus/);

  const report = compareBenchmarkDistributions({
    baselineRuns: [
      { success: false, status: "ok", tokens: 100, latencyMs: 10 },
      { status: "ok", tokens: 100, latencyMs: 10 }
    ],
    adaptiveRuns: [{ success: true, status: "error", tokens: 80, latencyMs: 8 }]
  });
  assert.equal(report.baseline.successCount, 1);
  assert.equal(report.adaptive.successCount, 1);
});