import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSyncManaged } from "#sandbox/spawn-managed";
import {
  BASELINE_DIRECT_RPC_METHODS,
  BASELINE_HUB_BACKEND_METHODS,
  DESKTOP_TRANSPORT_MODES,
  DESKTOP_TRANSPORT_REASON_CODES,
  auditDesktopBypassDrift,
  resolvePreferredDesktopTransport
} from "../src/runtime-transport-policy.mjs";
import {
  checkReleaseReadiness,
  checkThemeBaselineSync,
  checkVersionAlignment,
  extractThemeAccentsFromDesktopCss,
  extractThemeAccentsFromPwaStyles,
  isPathIncludedByPackageFiles,
  parseReleaseReadinessArgs
} from "../scripts/check-release-readiness.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function writeFixtureFile(root, relPath, content) {
  const abs = path.join(root, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

function createAlignedReleaseFixture(t, overrides = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-release-ready-"));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const version = overrides.version ?? "2.0.0";
  const desktopVersion = overrides.desktopVersion ?? version;
  const cargoVersion = overrides.cargoVersion ?? version;
  const changelogVersion = overrides.changelogVersion ?? version;
  const desktopAccents = overrides.desktopAccents ?? {
    obsidian: "#7BD1BE",
    celadon: "#286383",
    atelier: "#9D4219"
  };
  const pwaAccents = overrides.pwaAccents ?? { ...desktopAccents };
  const filesField = Object.hasOwn(overrides, "filesField")
    ? overrides.filesField
    : [
        "scripts/",
        "src/",
        "packages/",
        "docs/",
        "!docs/history",
        "!docs/history/**",
        "README.md",
        "CHANGELOG.md"
      ];
  const npmIgnore = Object.hasOwn(overrides, "npmIgnore")
    ? overrides.npmIgnore
    : [
        "snake/",
        "scratch/",
        "docs/history/",
        "docs/history/**",
        ".pi/runtime/",
        "**/*.log",
        "*.tgz"
      ].join("\n");

  const readmeText = Object.hasOwn(overrides, "readmeText")
    ? overrides.readmeText
    : [
      `[![Version](https://img.shields.io/badge/version-${version}-22C55E?style=flat-square)](CHANGELOG.md)`,
      "",
      "| Channel | Current Version | Notes |",
      "|---|---|---|",
      `| **Source Repository (\`main\`)** | **\`${version}\`** | Full source |`,
      `| **Published npm (\`equaxis-agent\`)** | **\`${overrides.npmPublishedVersion ?? version}\`** | CLI |`,
      `| **GitHub Public Pre-release** | **\`v${overrides.githubReleaseVersion ?? version}\`** | Desktop |`
    ].join("\n");

  writeFixtureFile(
    tmpRoot,
    "package.json",
    JSON.stringify(
      {
        name: "equaxis-agent",
        version,
        ...(filesField !== null ? { files: filesField } : {})
      },
      null,
      2
    )
  );
  writeFixtureFile(
    tmpRoot,
    "desktop/package.json",
    JSON.stringify({ name: "@equaxis/desktop", version: desktopVersion }, null, 2)
  );
  writeFixtureFile(
    tmpRoot,
    "crates/equaxis-native/Cargo.toml",
    [
      "[package]",
      'name = "equaxis-native"',
      `version = "${cargoVersion}"`,
      'edition = "2021"',
      "",
      "[dependencies]",
      // 干扰项：确保解析器仅读取 [package] 节而非依赖节的 version
      `serde = { version = "9.9.9", features = ["derive"] }`
    ].join("\n")
  );
  writeFixtureFile(
    tmpRoot,
    "CHANGELOG.md",
    [
      "# Changelog",
      "",
      `## [${changelogVersion}] - 2026-12-24 — Release`,
      "- Aligned release entry",
      "",
      "## [1.0.0] - 2026-01-01",
      "- Older entry"
    ].join("\n")
  );

  writeFixtureFile(
    tmpRoot,
    "desktop/src/renderer/styles/globals.css",
    [
      `:root,`,
      `html.dark,`,
      `html[data-brand="obsidian"] {`,
      `  /* --accent-primary: #000000; */`,
      ...(desktopAccents.obsidian ? [`  --accent-primary: ${desktopAccents.obsidian};`] : []),
      `}`,
      `html.light,`,
      `html[data-brand="celadon"] {`,
      ...(desktopAccents.celadon ? [`  --accent-primary: ${desktopAccents.celadon};`] : []),
      `}`,
      `html[data-brand="atelier"] {`,
      ...(desktopAccents.atelier ? [`  --accent-primary: ${desktopAccents.atelier};`] : []),
      `}`,
      `/* 干扰项：自定义强调色覆盖不应污染基础主题色提取 */`,
      `html.dark[data-accent="cobalt"] {`,
      `  --accent-primary: #89BEFF;`,
      `}`
    ].join("\n")
  );

  writeFixtureFile(
    tmpRoot,
    "src/pa-relay/pwa-styles.mjs",
    [
      `export function buildPaPwaStyles() {`,
      `  const css = \``,
      `:root,[data-theme="dark"],[data-theme="obsidian"]{`,
      ...(pwaAccents.obsidian ? [`  --accent-primary:${pwaAccents.obsidian};`] : []),
      `}`,
      `[data-theme="light"],[data-theme="celadon"]{`,
      ...(pwaAccents.celadon ? [`  --accent-primary:${pwaAccents.celadon};`] : []),
      `}`,
      `[data-theme="atelier"]{`,
      ...(pwaAccents.atelier ? [`  --accent-primary:${pwaAccents.atelier};`] : []),
      `}`,
      `/* 干扰项：后代选择器不应覆盖主题根声明 */`,
      `[data-theme="atelier"] .si.act{--accent-primary:#111111;}`,
      `\`;`,
      `  return css;`,
      `}`
    ].join("\n")
  );

  if (npmIgnore !== null) {
    writeFixtureFile(tmpRoot, ".npmignore", npmIgnore);
  }
  if (readmeText !== null) {
    writeFixtureFile(tmpRoot, "README.md", readmeText);
  }

  return tmpRoot;
}

test("resolvePreferredDesktopTransport: 全场景决策矩阵与异常输入 Fail-Closed", () => {
  assert.deepEqual(DESKTOP_TRANSPORT_MODES, {
    HUB: "hub",
    DIRECT: "direct",
    SSH: "ssh"
  });

  // 1. 策略默认（未显式关闭 hubDaemonManaged）：推荐单实例受管 Hub 并保留受审计 direct 故障回退
  const policyDefault = resolvePreferredDesktopTransport({});
  assert.equal(policyDefault.preferred, "hub");
  assert.equal(policyDefault.fallback, "direct");
  assert.equal(policyDefault.reason, DESKTOP_TRANSPORT_REASON_CODES.HUB_DAEMON_POLICY_DEFAULT);
  assert.equal(policyDefault.isLegacyBypass, false);
  assert.match(policyDefault.consolidationHint, /Hub Daemon/);

  // 2. 显式启用受管 Hub（含 Windows 打包态提示）
  const managedWinPackaged = resolvePreferredDesktopTransport({
    executionEnv: "local",
    hubDaemonManaged: true,
    forceDirectRpc: false,
    isPackaged: true,
    platform: "win32"
  });
  assert.equal(managedWinPackaged.preferred, "hub");
  assert.equal(managedWinPackaged.fallback, "direct");
  assert.equal(managedWinPackaged.reason, DESKTOP_TRANSPORT_REASON_CODES.HUB_DAEMON_MANAGED_ENABLED);
  assert.equal(managedWinPackaged.isLegacyBypass, false);
  assert.match(managedWinPackaged.consolidationHint, /ELECTRON_RUN_AS_NODE=1/);

  // 3. 显式关闭受管 Hub（历史默认设置）：记录 Direct 降级原因并输出迁移建议
  const disabledLocal = resolvePreferredDesktopTransport({
    executionEnv: "local",
    hubDaemonManaged: false,
    forceDirectRpc: false,
    isPackaged: false,
    platform: "linux"
  });
  assert.equal(disabledLocal.preferred, "direct");
  assert.equal(disabledLocal.fallback, null);
  assert.equal(disabledLocal.reason, DESKTOP_TRANSPORT_REASON_CODES.HUB_DAEMON_MANAGED_DISABLED);
  assert.equal(disabledLocal.isLegacyBypass, true);
  assert.match(disabledLocal.consolidationHint, /hubDaemonManaged=true/);

  // 4. 云端执行环境联动 Hub 与 Direct 降级原因区分
  const cloudHub = resolvePreferredDesktopTransport({
    executionEnv: "cloud",
    hubDaemonManaged: true
  });
  assert.equal(cloudHub.preferred, "hub");
  assert.equal(cloudHub.fallback, "direct");
  assert.equal(cloudHub.reason, DESKTOP_TRANSPORT_REASON_CODES.HUB_DAEMON_MANAGED_CLOUD);

  const cloudDisabled = resolvePreferredDesktopTransport({
    executionEnv: "cloud",
    hubDaemonManaged: false
  });
  assert.equal(cloudDisabled.preferred, "direct");
  assert.equal(cloudDisabled.fallback, null);
  assert.equal(
    cloudDisabled.reason,
    DESKTOP_TRANSPORT_REASON_CODES.HUB_DAEMON_MANAGED_DISABLED_CLOUD
  );

  // 5. 强制 Direct RPC 覆盖优先于 hubDaemonManaged=true，显式记录遥测降级原因
  const forcedDirect = resolvePreferredDesktopTransport({
    executionEnv: "local",
    hubDaemonManaged: true,
    forceDirectRpc: true,
    isPackaged: true,
    platform: "darwin"
  });
  assert.equal(forcedDirect.preferred, "direct");
  assert.equal(forcedDirect.fallback, null);
  assert.equal(forcedDirect.reason, DESKTOP_TRANSPORT_REASON_CODES.FORCE_DIRECT_RPC_OVERRIDE);
  assert.equal(forcedDirect.isLegacyBypass, true);
  assert.match(forcedDirect.consolidationHint, /forceDirectRpc/);

  // 6. SSH 远端工作区严禁回退本地 Direct，即使传入 forceDirectRpc=true 也锁定 ssh 且 fallback=null
  const sshNormal = resolvePreferredDesktopTransport({
    executionEnv: "ssh",
    hubDaemonManaged: true,
    forceDirectRpc: false
  });
  assert.equal(sshNormal.preferred, "ssh");
  assert.equal(sshNormal.fallback, null);
  assert.equal(sshNormal.reason, DESKTOP_TRANSPORT_REASON_CODES.SSH_REMOTE_EXECUTION_ENV);
  assert.equal(sshNormal.isLegacyBypass, false);

  const sshWithForceDirect = resolvePreferredDesktopTransport({
    executionEnv: "SSH",
    hubDaemonManaged: false,
    forceDirectRpc: true
  });
  assert.equal(sshWithForceDirect.preferred, "ssh");
  assert.equal(sshWithForceDirect.fallback, null);
  assert.equal(
    sshWithForceDirect.reason,
    DESKTOP_TRANSPORT_REASON_CODES.SSH_REMOTE_OVERRIDES_FORCE_DIRECT
  );

  // 7. 异常输入 Fail-Closed
  assert.throws(
    () => resolvePreferredDesktopTransport({ executionEnv: "container" }),
    RangeError
  );
  assert.throws(
    () => resolvePreferredDesktopTransport({ executionEnv: /** @type {any} */ (42) }),
    RangeError
  );
  assert.throws(
    () => resolvePreferredDesktopTransport({ hubDaemonManaged: /** @type {any} */ ("yes") }),
    TypeError
  );
  assert.throws(
    () => resolvePreferredDesktopTransport(/** @type {any} */ ([])),
    TypeError
  );
});

test("auditDesktopBypassDrift: 精确检出 directOnly 退役阻断项、hubOnly 增量项与非法输入", () => {
  const aligned = auditDesktopBypassDrift({
    directMethods: ["prompt", "abort", "setModel", " prompt "],
    hubMethods: new Set(["setModel", "abort", "prompt"])
  });
  assert.equal(aligned.ok, true);
  assert.equal(aligned.hasDrift, false);
  assert.equal(aligned.blockingDirectRetirement, false);
  assert.equal(aligned.canRetireDirectBypass, true);
  assert.equal(aligned.parityRatio, 1);
  assert.equal(aligned.hubCoverageOfDirect, 1);
  assert.deepEqual(aligned.shared, ["abort", "prompt", "setModel"]);
  assert.deepEqual(aligned.directOnly, []);
  assert.deepEqual(aligned.hubOnly, []);

  // Hub 已全覆盖 Direct 且独有 detach/getLastCursor：可安全退役 Direct 旁路
  const hubSuperset = auditDesktopBypassDrift({
    directMethods: ["start", "stop", "prompt"],
    hubMethods: ["start", "stop", "prompt", "detach", "getLastCursor"]
  });
  assert.equal(hubSuperset.ok, false);
  assert.equal(hubSuperset.hasDrift, true);
  assert.equal(hubSuperset.blockingDirectRetirement, false);
  assert.equal(hubSuperset.canRetireDirectBypass, true);
  assert.equal(hubSuperset.hubCoverageOfDirect, 1);
  assert.deepEqual(hubSuperset.directOnly, []);
  assert.deepEqual(hubSuperset.hubOnly, ["detach", "getLastCursor"]);

  // Direct 存在 Hub 尚未覆盖的方法：阻断 Direct 退役
  const baselineAudit = auditDesktopBypassDrift({
    directMethods: BASELINE_DIRECT_RPC_METHODS,
    hubMethods: BASELINE_HUB_BACKEND_METHODS
  });
  assert.equal(baselineAudit.ok, false);
  assert.equal(baselineAudit.hasDrift, true);
  assert.equal(baselineAudit.blockingDirectRetirement, true);
  assert.equal(baselineAudit.canRetireDirectBypass, false);
  assert.deepEqual(baselineAudit.directOnly, ["getAvailableModels", "getCommands"]);
  assert.deepEqual(baselineAudit.hubOnly, ["detach", "getLastCursor"]);
  assert.ok(baselineAudit.hubCoverageOfDirect < 1);

  // 非字符串/空串条目必须可见并标为 ok=false；非可迭代输入抛出 TypeError
  const dirty = auditDesktopBypassDrift({
    directMethods: ["prompt", "", /** @type {any} */ (null)],
    hubMethods: ["prompt"]
  });
  assert.equal(dirty.ok, false);
  assert.equal(dirty.invalidEntryCount, 2);
  assert.throws(
    () => auditDesktopBypassDrift({ directMethods: /** @type {any} */ ("prompt") }),
    TypeError
  );
});

test("config-signature.ts: 编译运行态校验 transportDiagnostic 与 runtime-transport-policy 严格同源且不破坏签名哈希", async (t) => {
  const esbuildEntry = path.join(REPO_ROOT, "desktop", "node_modules", "esbuild", "lib", "main.js");
  assert.ok(fs.existsSync(esbuildEntry), "desktop/node_modules/esbuild 必须存在以运行真实编译校验");

  const { default: esbuild } = await import(pathToFileURL(esbuildEntry).href);
  const { withProtocolEsbuildOptions } = await import(
    pathToFileURL(path.join(REPO_ROOT, "desktop", "scripts", "protocol-alias.mjs")).href
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-cfg-sig-transport-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const outFile = path.join(tmpDir, "config-signature.mjs");
  await esbuild.build(
    withProtocolEsbuildOptions(
      {
        entryPoints: [
          path.join(REPO_ROOT, "desktop", "src", "main", "agent-bridge", "config-signature.ts")
        ],
        bundle: true,
        platform: "node",
        format: "esm",
        outfile: outFile,
        external: ["electron", "ws"]
      },
      REPO_ROOT
    )
  );

  const configSig = await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`);
  const matrix = [
    { executionEnv: "local", hubDaemonManaged: false, forceDirectRpc: false, isPackaged: false, platform: "win32" },
    { executionEnv: "local", hubDaemonManaged: true, forceDirectRpc: false, isPackaged: true, platform: "win32" },
    { executionEnv: "local", hubDaemonManaged: true, forceDirectRpc: true, isPackaged: false, platform: "darwin" },
    { executionEnv: "cloud", hubDaemonManaged: true, forceDirectRpc: false, isPackaged: true, platform: "linux" },
    { executionEnv: "cloud", hubDaemonManaged: false, forceDirectRpc: false, isPackaged: false, platform: "linux" },
    { executionEnv: "ssh", hubDaemonManaged: true, forceDirectRpc: false, isPackaged: false, platform: "win32" },
    { executionEnv: "ssh", hubDaemonManaged: false, forceDirectRpc: true, isPackaged: true, platform: "win32" }
  ];

  for (const scenario of matrix) {
    const expected = resolvePreferredDesktopTransport(scenario);
    const actual = configSig.buildTransportDiagnosticSnapshot(
      { system: { hubDaemonManaged: scenario.hubDaemonManaged } },
      {
        executionEnv: scenario.executionEnv,
        forceDirectRpc: scenario.forceDirectRpc,
        isPackaged: scenario.isPackaged,
        platform: scenario.platform,
        env: {}
      }
    );
    assert.equal(actual.preferred, expected.preferred);
    assert.equal(actual.fallback, expected.fallback);
    assert.equal(actual.reason, expected.reason);
    assert.equal(actual.consolidationHint, expected.consolidationHint);
    assert.equal(actual.isLegacyBypass, expected.isLegacyBypass);
    assert.equal(actual.targetTransport, expected.targetTransport);
  }

  // 验证 buildRuntimeSnapshotForCwd 接入 transportDiagnostic 且不改变 runtimeConfigSignature 哈希契约
  const wsDir = path.join(tmpDir, "ws");
  const settingsFile = path.join(tmpDir, ".equaxis", "settings.json");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify({ system: { hubDaemonManaged: true } }), "utf8");

  const common = {
    cwd: wsDir,
    connectorPoliciesFile: path.join(tmpDir, "policies.json"),
    settingsFile,
    mcpServersFile: path.join(tmpDir, "mcp.json"),
    hooksGlobalFile: path.join(tmpDir, "hooks.json"),
    userSkillsDir: path.join(tmpDir, "skills")
  };

  const snapHub = configSig.buildRuntimeSnapshotForCwd({ ...common, env: {} });
  const snapForcedDirect = configSig.buildRuntimeSnapshotForCwd({
    ...common,
    env: { EQUAXIS_DESKTOP_FORCE_DIRECT_RPC: "1" }
  });
  const snapSsh = configSig.buildRuntimeSnapshotForCwd({
    ...common,
    executionEnv: "ssh",
    env: {}
  });

  assert.equal(snapHub.transportDiagnostic.preferred, "hub");
  assert.equal(snapHub.transportDiagnostic.fallback, "direct");
  assert.equal(snapForcedDirect.transportDiagnostic.preferred, "direct");
  assert.equal(snapForcedDirect.transportDiagnostic.reason, "force_direct_rpc_override");
  assert.equal(snapSsh.transportDiagnostic.preferred, "ssh");
  assert.equal(snapSsh.transportDiagnostic.fallback, null);

  // 既有签名哈希对传输诊断参数保持 100% 不变
  assert.equal(snapHub.runtimeConfigSignature, snapForcedDirect.runtimeConfigSignature);
  assert.equal(snapHub.runtimeConfigSignature, snapSsh.runtimeConfigSignature);
});

test("checkReleaseReadiness: 真实当前仓库全量实测（版本对齐、如实检出跨端色板漂移、CLI --json 与 --strict 行为）", () => {
  const defaultReport = checkReleaseReadiness({ repoRoot: REPO_ROOT });
  assert.equal(defaultReport.ok, true, "默认开发态不应被历史跨端色板或公开渠道滞后误阻断");
  assert.equal(defaultReport.versionAlignment.ok, true);
  assert.equal(defaultReport.versionAlignment.aligned, true);
  assert.equal(defaultReport.versionAlignment.expectedVersion, "1.5.0");
  assert.equal(defaultReport.versionAlignment.sources.rootPackage.version, "1.5.0");
  assert.equal(defaultReport.versionAlignment.sources.desktopPackage.version, "1.5.0");
  assert.equal(defaultReport.versionAlignment.sources.nativeCargo.version, "1.5.0");
  assert.equal(defaultReport.versionAlignment.sources.changelogTop.version, "1.5.0");

  // 实证当前仓库真实存在的 globals.css (PR #259 OKLCH) vs pwa-styles.mjs 色板漂移
  assert.equal(defaultReport.themeSync.ok, false);
  assert.deepEqual(defaultReport.themeSync.desktopAccents, {
    obsidian: "#7BD1BE",
    celadon: "#286383",
    atelier: "#9D4219"
  });
  assert.deepEqual(defaultReport.themeSync.pwaAccents, {
    obsidian: "#7DCFB6",
    celadon: "#2E6485",
    atelier: "#A8411D"
  });
  assert.equal(defaultReport.themeSync.drifts.length, 3);
  assert.ok(
    defaultReport.warnings.filter((w) => w.code === "THEME_ACCENT_DRIFT").length === 3
  );

  // 分发白名单卫生与 README 公开渠道版本滞后清单
  assert.equal(defaultReport.distributionHygiene.ok, true);
  assert.equal(defaultReport.distributionHygiene.hasFilesAllowlist, true);
  assert.deepEqual(defaultReport.distributionHygiene.leakedFromPackageFiles, []);
  assert.equal(defaultReport.distributionHygiene.publicChannels.npmPublishedVersion, "0.3.6");
  assert.equal(defaultReport.distributionHygiene.publicChannels.githubReleaseTag, "v1.0.0-rc.1");
  assert.equal(defaultReport.distributionHygiene.publicChannels.hasPublicChannelLag, true);
  assert.ok(defaultReport.releaseChecklist.length >= 2);

  // 严格模式下，真实跨端主题色漂移必须硬阻断
  const strictReport = checkReleaseReadiness({ repoRoot: REPO_ROOT, strict: true });
  assert.equal(strictReport.ok, false);
  assert.equal(
    strictReport.blockers.filter((b) => b.code === "THEME_ACCENT_DRIFT").length,
    3
  );

  // 实跑 CLI（走 #sandbox/spawn-managed）验证默认 --json 退出 0 与 --strict 退出 1
  const cliDefault = spawnSyncManaged(
    process.execPath,
    [path.join(REPO_ROOT, "scripts", "check-release-readiness.mjs"), "--json"],
    { cwd: REPO_ROOT, encoding: "utf8" }
  );
  assert.equal(cliDefault.status, 0, cliDefault.stderr);
  const parsedDefault = JSON.parse(cliDefault.stdout);
  assert.equal(parsedDefault.ok, true);
  assert.equal(parsedDefault.versionAlignment.expectedVersion, "1.5.0");
  assert.equal(parsedDefault.themeSync.ok, false);

  const cliStrict = spawnSyncManaged(
    process.execPath,
    [path.join(REPO_ROOT, "scripts", "check-release-readiness.mjs"), "--strict", "--json"],
    { cwd: REPO_ROOT, encoding: "utf8" }
  );
  assert.equal(cliStrict.status, 1);
  const parsedStrict = JSON.parse(cliStrict.stdout);
  assert.equal(parsedStrict.ok, false);
  assert.equal(parsedStrict.blockers.length, 3);
});

test("checkReleaseReadiness: 临时对齐夹具通过严格模式，版本/主题色/分发漂移夹具必检出失败", (t) => {
  // 1. 完全对齐夹具：默认与严格模式均零阻断零告警通过
  const cleanRoot = createAlignedReleaseFixture(t);
  const cleanStrict = checkReleaseReadiness({ repoRoot: cleanRoot, strict: true });
  assert.equal(cleanStrict.ok, true);
  assert.equal(cleanStrict.versionAlignment.ok, true);
  assert.equal(cleanStrict.themeSync.ok, true);
  assert.equal(cleanStrict.distributionHygiene.ok, true);
  assert.deepEqual(cleanStrict.blockers, []);
  assert.deepEqual(cleanStrict.warnings, []);

  // 2. 四处版本漂移夹具（desktop / Cargo.toml / CHANGELOG 任一漂移必失败）
  const desktopDriftRoot = createAlignedReleaseFixture(t, { desktopVersion: "1.9.0" });
  const desktopDrift = checkReleaseReadiness({ repoRoot: desktopDriftRoot });
  assert.equal(desktopDrift.ok, false);
  assert.equal(desktopDrift.versionAlignment.ok, false);
  assert.ok(desktopDrift.blockers.some((b) => b.code === "VERSION_DRIFT" && b.file === "desktop/package.json"));

  const cargoDriftRoot = createAlignedReleaseFixture(t, { cargoVersion: "1.8.0" });
  const cargoDrift = checkReleaseReadiness({ repoRoot: cargoDriftRoot });
  assert.equal(cargoDrift.ok, false);
  assert.ok(cargoDrift.blockers.some((b) => b.code === "VERSION_DRIFT" && b.file === "crates/equaxis-native/Cargo.toml"));

  const changelogDriftRoot = createAlignedReleaseFixture(t, { changelogVersion: "1.4.0" });
  const changelogDrift = checkReleaseReadiness({ repoRoot: changelogDriftRoot });
  assert.equal(changelogDrift.ok, false);
  assert.ok(changelogDrift.blockers.some((b) => b.code === "VERSION_DRIFT" && b.file === "CHANGELOG.md"));

  // 3. 主题强调色漂移夹具：检出精确漂移并在 --strict / strictThemeSync 模式下必失败
  const themeDriftRoot = createAlignedReleaseFixture(t, {
    pwaAccents: { obsidian: "#7BD1BE", celadon: "#286383", atelier: "#A8411D" }
  });
  const themeDriftDefault = checkReleaseReadiness({ repoRoot: themeDriftRoot });
  assert.equal(themeDriftDefault.themeSync.ok, false);
  assert.equal(themeDriftDefault.themeSync.drifts.length, 1);
  assert.equal(themeDriftDefault.themeSync.drifts[0].theme, "atelier");
  assert.equal(themeDriftDefault.themeSync.drifts[0].desktop, "#9D4219");
  assert.equal(themeDriftDefault.themeSync.drifts[0].pwa, "#A8411D");

  const themeDriftStrict = checkReleaseReadiness({ repoRoot: themeDriftRoot, strictThemeSync: true });
  assert.equal(themeDriftStrict.ok, false);
  assert.ok(themeDriftStrict.blockers.some((b) => b.code === "THEME_ACCENT_DRIFT" && b.theme === "atelier"));

  // 4. 主题令牌缺失夹具：即使默认模式也必硬阻断
  const missingTokenRoot = createAlignedReleaseFixture(t, {
    desktopAccents: { obsidian: "#7BD1BE", celadon: null, atelier: "#9D4219" }
  });
  const missingTokenRes = checkReleaseReadiness({ repoRoot: missingTokenRoot });
  assert.equal(missingTokenRes.ok, false);
  assert.ok(missingTokenRes.blockers.some((b) => b.code === "THEME_TOKEN_MISSING"));

  // 5. 分发白名单泄漏夹具（snake/、未排除 docs/history、scratch/、缺失 files 或 "." 全量放行）均必硬阻断
  const snakeLeakRoot = createAlignedReleaseFixture(t, {
    filesField: ["scripts/", "src/", "snake/", "docs/", "!docs/history", "!docs/history/**"]
  });
  const snakeLeak = checkReleaseReadiness({ repoRoot: snakeLeakRoot });
  assert.equal(snakeLeak.ok, false);
  assert.ok(snakeLeak.blockers.some((b) => b.code === "PACKAGE_FILES_LEAK" && b.samplePath === "snake/index.html"));

  const historyLeakRoot = createAlignedReleaseFixture(t, {
    filesField: ["scripts/", "src/", "docs/"]
  });
  const historyLeak = checkReleaseReadiness({ repoRoot: historyLeakRoot });
  assert.equal(historyLeak.ok, false);
  assert.ok(historyLeak.blockers.some((b) => b.code === "PACKAGE_FILES_LEAK" && b.samplePath === "docs/history/legacy-note.md"));

  const scratchLeakRoot = createAlignedReleaseFixture(t, {
    filesField: ["scripts/", "scratch/", "docs/", "!docs/history/**"]
  });
  const scratchLeak = checkReleaseReadiness({ repoRoot: scratchLeakRoot });
  assert.equal(scratchLeak.ok, false);
  assert.ok(scratchLeak.blockers.some((b) => b.code === "PACKAGE_FILES_LEAK" && b.samplePath === "scratch/temp-output.txt"));

  const wildcardDotRoot = createAlignedReleaseFixture(t, { filesField: ["."] });
  const wildcardDot = checkReleaseReadiness({ repoRoot: wildcardDotRoot });
  assert.equal(wildcardDot.ok, false);
  assert.ok(wildcardDot.blockers.some((b) => b.code === "PACKAGE_FILES_LEAK"));

  const noFilesFieldRoot = createAlignedReleaseFixture(t, { filesField: null });
  const noFilesField = checkReleaseReadiness({ repoRoot: noFilesFieldRoot });
  assert.equal(noFilesField.ok, false);
  assert.ok(noFilesField.blockers.some((b) => b.code === "PACKAGE_FILES_ALLOWLIST_MISSING"));
});

test("check-release-readiness 辅助解析边界：参数解析、规则匹配与 CSS 提取抗干扰", () => {
  assert.deepEqual(
    parseReleaseReadinessArgs(["--json", "--strict", "--root", REPO_ROOT]),
    { repoRoot: REPO_ROOT, json: true, strict: true, strictThemeSync: false }
  );
  assert.throws(() => parseReleaseReadinessArgs(["--unknown-flag"]), /未知参数/);
  assert.throws(() => parseReleaseReadinessArgs(["--root"]), /缺少取值/);

  assert.equal(isPathIncludedByPackageFiles(["docs/", "!docs/history/**"], "docs/history/a.md"), false);
  assert.equal(isPathIncludedByPackageFiles(["docs/", "!docs/history/**"], "docs/README.md"), true);
  assert.equal(isPathIncludedByPackageFiles(["."], "snake/index.html"), true);

  const extractedDesktop = extractThemeAccentsFromDesktopCss(`
    :root, html[data-brand="obsidian"] { --accent-primary: #7bd1be !important; }
    html[data-brand="celadon"] { --accent-primary: #286383; }
    html[data-brand="atelier"] { --accent-primary: #9d4219; }
    html.light[data-accent="amber"] { --accent-primary: #F59E0B; }
  `);
  assert.deepEqual(extractedDesktop, {
    obsidian: "#7BD1BE",
    celadon: "#286383",
    atelier: "#9D4219"
  });

  const extractedPwa = extractThemeAccentsFromPwaStyles(`
    export function buildPaPwaStyles() {
      return \`
        [data-theme="obsidian"]{--accent-primary:#7dcfb6;}
        [data-theme="celadon"]{--accent-primary:#2e6485;}
        [data-theme="atelier"]{--accent-primary:#a8411d;}
        [data-theme="atelier"] .si.act{--accent-primary:#000000;}
      \`;
    }
  `);
  assert.deepEqual(extractedPwa, {
    obsidian: "#7DCFB6",
    celadon: "#2E6485",
    atelier: "#A8411D"
  });

  // 确认导出的细粒度函数可直接单独调用
  const ver = checkVersionAlignment(REPO_ROOT);
  assert.equal(ver.aligned, true);
  const theme = checkThemeBaselineSync(REPO_ROOT);
  assert.equal(theme.drifts.length, 3);
});
