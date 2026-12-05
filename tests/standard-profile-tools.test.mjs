import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { collectIndexFiles } from "../src/code-index.mjs";
import { profileExtensionSelection, RUNTIME_PROFILES } from "../src/runtime-profiles.mjs";
import { defaultToolCatalog } from "../src/tool-catalog.mjs";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");

async function loadDesktopTsModule(t, relPath) {
  const esbuildEntry = path.join(REPO_ROOT, "desktop", "node_modules", "esbuild", "lib", "main.js");
  const { build } = await import(pathToFileURL(esbuildEntry).href);
  const { getProtocolEsbuildAlias } = await import(
    pathToFileURL(path.join(REPO_ROOT, "desktop", "scripts", "protocol-alias.mjs")).href
  );
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-desktop-mod-"));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const outfile = path.join(outDir, `${path.basename(relPath, ".ts")}.mjs`);
  await build({
    entryPoints: [path.join(REPO_ROOT, relPath)],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    alias: getProtocolEsbuildAlias(REPO_ROOT),
    external: ["electron", "ws", "@earendil-works/*", "fsevents"],
    logLevel: "silent"
  });
  return await import(pathToFileURL(outfile).href);
}

test("Pi 原生检索铁三角：scripts/equaxis.mjs 默认追加 --tools +grep,+find,+ls 且兼容显式覆盖", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-cli-tools-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const mockPi = path.join(tmpDir, "mock-pi.mjs");
  const argsLog = path.join(tmpDir, "argv.json");
  fs.writeFileSync(
    mockPi,
    `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)), "utf8");\n`,
    "utf8"
  );

  // 1) 未显式传 --tools 时自动附带 --tools +grep,+find,+ls
  execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts", "equaxis.mjs"), "--print"], {
    cwd: REPO_ROOT,
    env: { ...process.env, EQUAXIS_PI_ENTRY: mockPi, ELECTRON_RUN_AS_NODE: "1" },
    windowsHide: true
  });
  const defaultArgs = JSON.parse(fs.readFileSync(argsLog, "utf8"));
  const toolsFlagIdx = defaultArgs.indexOf("--tools");
  assert.notEqual(toolsFlagIdx, -1, "默认参数中必须包含 --tools");
  assert.equal(defaultArgs[toolsFlagIdx + 1], "+grep,+find,+ls");

  // 2) 用户显式传 --tools read,bash 时不覆盖也不重复追加
  execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, "scripts", "equaxis.mjs"), "--tools", "read,bash", "--print"],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, EQUAXIS_PI_ENTRY: mockPi, ELECTRON_RUN_AS_NODE: "1" },
      windowsHide: true
    }
  );
  const customArgs = JSON.parse(fs.readFileSync(argsLog, "utf8"));
  assert.equal(customArgs.filter((x) => x === "--tools").length, 1);
  assert.ok(!customArgs.includes("+grep,+find,+ls"), "显式 --tools 存在时不应注入默认 +grep,+find,+ls");

  // 3) 用户传 --no-tools 时同样尊重显式开关
  execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, "scripts", "equaxis.mjs"), "--no-tools", "--print"],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, EQUAXIS_PI_ENTRY: mockPi, ELECTRON_RUN_AS_NODE: "1" },
      windowsHide: true
    }
  );
  const noToolsArgs = JSON.parse(fs.readFileSync(argsLog, "utf8"));
  assert.ok(!noToolsArgs.includes("+grep,+find,+ls"));
});

test("runtime-profiles & tool-catalog: 去档位化开箱满血核心集合与内置工具目录完整", () => {
  const standard = RUNTIME_PROFILES.standard;
  assert.deepEqual(standard.extensionIds, [
    "sandbox",
    "harness-panel",
    "dashboard-command",
    "ast-tools",
    "tool-catalog",
    "memory",
    "skills",
    "code-graph",
    "task-todos",
    "code-intelligence",
    "context-hygiene",
    "swarm"
  ]);
  assert.equal(standard.extensionIds.includes("tool-scheduler"), false);
  assert.equal(standard.extensionIds.includes("protocol-tools"), false);

  assert.deepEqual(RUNTIME_PROFILES.raw.extensionIds, []);
  assert.deepEqual(RUNTIME_PROFILES.minimal.extensionIds, ["harness-panel", "dashboard-command"]);
  assert.ok(profileExtensionSelection("standard")?.enabled.includes("code-intelligence"));

  const catalogNames = new Set(defaultToolCatalog.list().map((t) => t.name));
  for (const requiredName of ["grep", "find", "ls", "multi_edit", "lsp_query", "todo_write", "task_update", "task_list", "swarm"]) {
    assert.equal(catalogNames.has(requiredName), true, `defaultToolCatalog 缺少内置工具 ${requiredName}`);
  }
  const preview = defaultToolCatalog.contextPreview();
  const commonNames = new Set(preview.common.map((t) => t.name));
  const tailNames = new Set(preview.tail);
  assert.equal(commonNames.has("multi_edit"), true);
  assert.equal(commonNames.has("grep"), true);
  assert.equal(commonNames.has("find"), true);
  assert.equal(commonNames.has("ls"), true);
  assert.equal(commonNames.has("todo_write"), true);
  assert.equal(commonNames.has("task_update"), true);
  assert.equal(commonNames.has("task_list"), true);
  assert.equal(commonNames.has("lsp_query") || tailNames.has("lsp_query"), true);
  assert.equal(commonNames.has("swarm") || tailNames.has("swarm"), true);
  assert.ok(defaultToolCatalog.search("lsp_query", { limit: 5 }).some((t) => t.name === "lsp_query"));
  assert.ok(defaultToolCatalog.search("multi_edit", { limit: 5 }).some((t) => t.name === "multi_edit"));
});

test("code-index: 移除 desktop 硬编码排除并将默认扫描扩展到 src/packages/desktop/src/.pi/extensions", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-code-index-dirs-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  for (const rel of [
    "src/core.mjs",
    "packages/protocol/item.mjs",
    "desktop/src/main/demo.ts",
    ".pi/extensions/sample.ts"
  ]) {
    const full = path.join(cwd, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "export const ok = 1;\n", "utf8");
  }

  const defaultFiles = collectIndexFiles(cwd).map((f) => path.relative(cwd, f).replaceAll("\\", "/"));
  assert.ok(defaultFiles.includes("src/core.mjs"));
  assert.ok(defaultFiles.includes("packages/protocol/item.mjs"));
  assert.ok(defaultFiles.includes("desktop/src/main/demo.ts"));
  assert.ok(defaultFiles.includes(".pi/extensions/sample.ts"));

  // 从根目录显式扫描时，也不应再忽略 desktop 目录
  const rootFiles = collectIndexFiles(cwd, { includeDirs: ["."] }).map((f) =>
    path.relative(cwd, f).replaceAll("\\", "/")
  );
  assert.ok(rootFiles.includes("desktop/src/main/demo.ts"));
});

test("desktop extensions scope & config-signature & UI 去档位化", async (t) => {
  // 1) buildPiRpcCliArgs 默认附加 --tools +grep,+find,+ls，显式覆盖尊重参数
  const { buildPiRpcCliArgs } = await loadDesktopTsModule(t, "desktop/src/main/pi-cli-args.ts");
  const argsDefault = buildPiRpcCliArgs({ sessionId: "s1", cwd: REPO_ROOT });
  const defIdx = argsDefault.indexOf("--tools");
  assert.notEqual(defIdx, -1);
  assert.equal(argsDefault[defIdx + 1], "+grep,+find,+ls");

  const argsCustom = buildPiRpcCliArgs({
    sessionId: "s2",
    cwd: REPO_ROOT,
    args: ["--tools", "read,grep"]
  });
  assert.equal(argsCustom.filter((x) => x === "--tools").length, 1);

  const argsAfterDash = buildPiRpcCliArgs({
    sessionId: "s3",
    cwd: REPO_ROOT,
    args: ["--", "--tools", "bash"]
  });
  assert.ok(argsAfterDash.slice(0, argsAfterDash.indexOf("--")).includes("+grep,+find,+ls"));

  // 2) updateExtensionsOrProfile 修复 .pi/equaxis.json 静默覆盖全局设置
  const { loadMainModule } = await import(
    pathToFileURL(path.join(REPO_ROOT, "desktop", "tests", "load-main.mjs")).href
  );
  const {
    EquaxisServices,
    listExtensionsAndProfile,
    updateExtensionsOrProfile,
    computeRuntimeConfigSignature,
    buildRuntimeSnapshotForCwd
  } = await Promise.all([
    loadMainModule("equaxis-services"),
    loadMainModule("desktop-settings"),
    loadDesktopTsModule(t, "desktop/src/main/agent-bridge/config-signature.ts")
  ]).then(([svcMod, settingsMod, sigMod]) => ({
    ...svcMod,
    ...settingsMod,
    ...sigMod
  }));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-ext-scope-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const wsDir = path.join(tmpDir, "workspace");
  const globalCfg = path.join(tmpDir, ".equaxis", "config.json");
  const projectCfg = path.join(wsDir, ".pi", "equaxis.json");
  fs.mkdirSync(path.dirname(projectCfg), { recursive: true });
  fs.writeFileSync(
    projectCfg,
    JSON.stringify({
      schemaVersion: 1,
      runtime: { profile: "standard" },
      extensions: { manifest: ".pi/extensions/contracts.json", enabled: [], disabled: [] }
    }),
    "utf8"
  );

  const services = new EquaxisServices({ repoRoot: REPO_ROOT });
  const before = await listExtensionsAndProfile(wsDir, services, { repoRoot: REPO_ROOT, globalConfigPath: globalCfg });
  assert.equal(before.profile, "standard");

  // 默认 scope="auto"：检测到 .pi/equaxis.json 覆盖 runtime.profile 和 extensions 时写入项目层立即生效
  const afterAuto = await updateExtensionsOrProfile(
    wsDir,
    { profile: "full", extensionId: "ast-tools", enabled: false },
    services,
    { repoRoot: REPO_ROOT, globalConfigPath: globalCfg }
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
    { repoRoot: REPO_ROOT, globalConfigPath: globalCfg }
  );
  assert.equal(JSON.parse(fs.readFileSync(globalCfg, "utf8")).runtime.profile, "minimal");
  assert.equal(JSON.parse(fs.readFileSync(projectCfg, "utf8")).runtime.profile, "full");

  // 3) computeRuntimeConfigSignature & buildRuntimeSnapshotForCwd 同时追踪 ~/.equaxis/config.json 与 .pi/equaxis.json
  const sigBase = computeRuntimeConfigSignature({
    cwd: wsDir,
    globalEquaxisConfigFile: globalCfg
  });
  fs.writeFileSync(globalCfg, JSON.stringify({ schemaVersion: 1, runtime: { profile: "standard" } }), "utf8");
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
  fs.writeFileSync(globalCfg, JSON.stringify({ schemaVersion: 1, runtime: { profile: "full" } }), "utf8");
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
  const uiPath = path.join(REPO_ROOT, "desktop", "src", "renderer", "components", "settings", "ProjectsAndSessionsTabs.tsx");
  const uiSource = fs.readFileSync(uiPath, "utf8");
  const lineCount = uiSource.split(/\r?\n/).length;
  assert.ok(lineCount <= 1430, `ProjectsAndSessionsTabs.tsx 行数 ${lineCount} 不得超过基线 1430`);
  assert.ok(uiSource.includes("高级调试选项"));
  assert.ok(uiSource.includes("开箱已全量智能按需启用"));
});
