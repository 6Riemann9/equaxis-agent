import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import { loadMainModule, repoRoot } from "./load-main.mjs";
import { trustWorkspace } from "../../src/workspace-trust.mjs";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-std-profile-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});

async function loadDesktopTsModule(t, relPath) {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-desktop-mod-"));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const outfile = path.join(outDir, `${path.basename(relPath, ".ts")}.mjs`);
  await build({
    entryPoints: [path.join(repoRoot, relPath)],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    alias: getProtocolEsbuildAlias(repoRoot),
    external: ["electron", "ws", "@earendil-works/*", "fsevents"],
    logLevel: "silent"
  });
  return await import(pathToFileURL(outfile).href);
}

test("desktop extensions scope & config-signature & UI 去档位化", async (t) => {
  // 1) buildPiRpcCliArgs 默认附加 --tools +grep,+find,+ls 与 --no-skills，显式覆盖尊重参数
  const { buildPiRpcCliArgs } = await loadDesktopTsModule(t, "desktop/src/main/pi-cli-args.ts");
  const argsDefault = buildPiRpcCliArgs({ sessionId: "s1", cwd: repoRoot });
  const defIdx = argsDefault.indexOf("--tools");
  assert.notEqual(defIdx, -1);
  assert.equal(argsDefault[defIdx + 1], "+grep,+find,+ls");
  assert.ok(argsDefault.includes("--no-skills"));

  const argsCustom = buildPiRpcCliArgs({
    sessionId: "s2",
    cwd: repoRoot,
    args: ["--tools", "read,grep", "--skill", "/tmp/my-skill"]
  });
  assert.equal(argsCustom.filter((x) => x === "--tools").length, 1);
  assert.equal(argsCustom.includes("--no-skills"), false);

  const argsCustomPlural = buildPiRpcCliArgs({
    sessionId: "s2b",
    cwd: repoRoot,
    args: ["--skills", "/tmp/skills"]
  });
  assert.equal(argsCustomPlural.includes("--no-skills"), false);

  const argsAfterDash = buildPiRpcCliArgs({
    sessionId: "s3",
    cwd: repoRoot,
    args: ["--", "--tools", "bash", "--skills", "ignored"]
  });
  assert.ok(argsAfterDash.slice(0, argsAfterDash.indexOf("--")).includes("+grep,+find,+ls"));
  assert.ok(argsAfterDash.slice(0, argsAfterDash.indexOf("--")).includes("--no-skills"));

  // 2) updateExtensionsOrProfile 修复 .pi/equaxis.json 静默覆盖全局设置
  const [svcMod, settingsMod, sigMod] = await Promise.all([
    loadMainModule("equaxis-services"),
    loadMainModule("desktop-settings"),
    loadDesktopTsModule(t, "desktop/src/main/agent-bridge/config-signature.ts")
  ]);
  const {
    EquaxisServices,
    listExtensionsAndProfile,
    updateExtensionsOrProfile,
    computeRuntimeConfigSignature,
    buildRuntimeSnapshotForCwd
  } = { ...svcMod, ...settingsMod, ...sigMod };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-ext-scope-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const wsDir = path.join(tmpDir, "workspace");
  const prevEqxHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = path.join(tmpDir, "home");
  t.after(() => {
    if (prevEqxHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevEqxHome;
  });
  const globalCfg = path.join(tmpDir, ".equaxis", "config.json");
  const legacyProjectCfg = path.join(wsDir, ".pi", "equaxis.json");
  const projectCfg = path.join(wsDir, ".equaxis", "equaxis.json");
  fs.mkdirSync(path.dirname(legacyProjectCfg), { recursive: true });
  trustWorkspace(wsDir);
  fs.writeFileSync(
    legacyProjectCfg,
    JSON.stringify({
      schemaVersion: 1,
      runtime: { profile: "standard" },
      extensions: { manifest: ".pi/extensions/contracts.json", enabled: [], disabled: [] }
    }),
    "utf8"
  );

  const services = new EquaxisServices({ repoRoot });
  const before = await listExtensionsAndProfile(wsDir, services, { repoRoot, globalConfigPath: globalCfg });
  assert.equal(before.profile, "full");

  // 默认 scope="auto"：检测到项目 equaxis.json 覆盖时，升级写入 .equaxis/equaxis.json 并保留 legacy 只读兼容
  const afterAuto = await updateExtensionsOrProfile(
    wsDir,
    { profile: "full", extensionId: "ast-tools", enabled: false },
    services,
    { repoRoot, globalConfigPath: globalCfg }
  );
  assert.equal(afterAuto.profile, "full");
  assert.equal(afterAuto.extensions.find((e) => e.id === "ast-tools")?.active, false);
  const projectSaved = JSON.parse(fs.readFileSync(projectCfg, "utf8"));
  assert.equal(projectSaved.runtime.profile, "full");
  assert.ok(projectSaved.extensions.disabled.includes("ast-tools"));

  // 显式 scope="global" 只写全局层而不修改项目 .pi/equaxis.json
  await updateExtensionsOrProfile(
    wsDir,
    { profile: "minimal", scope: "global" },
    services,
    { repoRoot, globalConfigPath: globalCfg }
  );
  assert.equal(JSON.parse(fs.readFileSync(globalCfg, "utf8")).runtime.profile, "minimal");
  assert.equal(JSON.parse(fs.readFileSync(projectCfg, "utf8")).runtime.profile, "full");

  // 3) computeRuntimeConfigSignature & buildRuntimeSnapshotForCwd 同时追踪 ~/.equaxis/config.json 与 .pi/equaxis.json
  const sigBase = computeRuntimeConfigSignature({
    cwd: wsDir,
    globalEquaxisConfigFile: globalCfg
  });
  fs.writeFileSync(globalCfg, JSON.stringify({ schemaVersion: 1, runtime: { profile: "full" } }), "utf8");
  const sigAfterGlobal = computeRuntimeConfigSignature({
    cwd: wsDir,
    globalEquaxisConfigFile: globalCfg
  });
  assert.notEqual(sigAfterGlobal, sigBase, "全局 ~/.equaxis/config.json 变更必须使运行时签名失效");

  fs.writeFileSync(projectCfg, JSON.stringify({ schemaVersion: 1, runtime: { profile: "minimal" } }), "utf8");
  const sigAfterProject = computeRuntimeConfigSignature({
    cwd: wsDir,
    globalEquaxisConfigFile: globalCfg
  });
  assert.notEqual(sigAfterProject, sigAfterGlobal, "工作区 .pi/equaxis.json 变更必须使运行时签名失效");

  const settingsFile = path.join(tmpDir, ".equaxis", "settings.json");
  const snapA = buildRuntimeSnapshotForCwd({
    cwd: wsDir,
    connectorPoliciesFile: path.join(tmpDir, "policies.json"),
    settingsFile,
    mcpServersFile: path.join(tmpDir, "mcp.json"),
    hooksGlobalFile: path.join(tmpDir, "hooks.json"),
    userSkillsDir: path.join(tmpDir, "skills")
  });
  fs.writeFileSync(globalCfg, JSON.stringify({ schemaVersion: 1, runtime: { profile: "minimal" } }), "utf8");
  const snapB = buildRuntimeSnapshotForCwd({
    cwd: wsDir,
    connectorPoliciesFile: path.join(tmpDir, "policies.json"),
    settingsFile,
    mcpServersFile: path.join(tmpDir, "mcp.json"),
    hooksGlobalFile: path.join(tmpDir, "hooks.json"),
    userSkillsDir: path.join(tmpDir, "skills")
  });
  assert.notEqual(snapB.runtimeConfigSignature, snapA.runtimeConfigSignature);

  // 4) ProjectsAndSessionsTabs.tsx 行数 <= 1430 且包含去档位化折叠配置
  const uiPath = path.join(repoRoot, "desktop", "src", "renderer", "components", "settings", "ProjectsAndSessionsTabs.tsx");
  const uiSource = fs.readFileSync(uiPath, "utf8");
  const lineCount = uiSource.split(/\r?\n/).length;
  assert.ok(lineCount <= 1430, `ProjectsAndSessionsTabs.tsx 行数 ${lineCount} 不得超过基线 1430`);
  const projectsZhLocale = fs.readFileSync(
    path.join(repoRoot, "desktop", "src", "renderer", "lib", "locales", "zh", "projects.ts"),
    "utf8"
  );
  assert.ok(uiSource.includes("projects.advancedDebugOptions"));
  assert.ok(uiSource.includes("projects.capabilitiesActiveHint"));
  assert.ok(projectsZhLocale.includes("高级调试选项"));
  assert.ok(projectsZhLocale.includes("开箱已全量智能按需启用"));

  // 5) full 模式下即使配置残留非空 extensions.enabled，仍激活除 disabled 外全部扩展，且开启扩展不写入 enabled
  const fullCleanDir = path.join(tmpDir, "full-clean-ws");
  const fullGlobalCfg = path.join(tmpDir, "full-global.json");
  fs.mkdirSync(path.join(fullCleanDir, ".equaxis"), { recursive: true });
  trustWorkspace(fullCleanDir);
  fs.writeFileSync(
    fullGlobalCfg,
    JSON.stringify({
      schemaVersion: 1,
      runtime: { profile: "full" },
      extensions: { manifest: ".pi/extensions/contracts.json", enabled: ["memory", "web-crawler"], disabled: ["ast-tools"] }
    }),
    "utf8"
  );
  const fullBefore = await listExtensionsAndProfile(fullCleanDir, services, { repoRoot, globalConfigPath: fullGlobalCfg });
  assert.equal(fullBefore.profile, "full");
  assert.equal(fullBefore.extensions.find((e) => e.id === "swarm")?.active, true, "full 模式下 swarm 必须保持 active");
  assert.equal(fullBefore.extensions.find((e) => e.id === "ast-tools")?.active, false, "disabled 扩展应保持未激活");
  assert.equal(
    fullBefore.extensions.filter((e) => e.active).length,
    fullBefore.extensions.length - 1,
    "full 模式激活数应为全部契约扩展减去非 fatal disabled 项"
  );

  // EquaxisServices.harnessSnapshot 计数应与 listExtensionsAndProfile 一致（先测试 global 层开关，再用项目层测 harnessSnapshot）
  const reEnabled = await updateExtensionsOrProfile(
    fullCleanDir,
    { extensionId: "ast-tools", enabled: true, scope: "global" },
    services,
    { repoRoot, globalConfigPath: fullGlobalCfg }
  );
  assert.equal(reEnabled.extensions.find((e) => e.id === "ast-tools")?.active, true);
  const savedGlobal = JSON.parse(fs.readFileSync(fullGlobalCfg, "utf8"));
  assert.equal(savedGlobal.extensions.disabled.includes("ast-tools"), false);
  assert.equal(savedGlobal.extensions.enabled.includes("ast-tools"), false, "full 模式下开启扩展不得写入 enabled 白名单");

  fs.writeFileSync(
    path.join(fullCleanDir, ".equaxis", "equaxis.json"),
    JSON.stringify({
      schemaVersion: 1,
      runtime: { profile: "full" },
      extensions: { manifest: ".pi/extensions/contracts.json", enabled: ["memory"], disabled: ["ast-tools"] }
    }),
    "utf8"
  );
  const fullSnap = await services.harnessSnapshot(fullCleanDir);
  assert.equal(fullSnap.runtime.activeExtensions, fullBefore.extensions.length - 1);
});
