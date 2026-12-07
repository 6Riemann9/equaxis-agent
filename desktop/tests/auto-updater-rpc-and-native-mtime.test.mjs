import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { build } from "esbuild";
import { resolveNativeAccelerator } from "../../packages/sandbox/native-accelerator.mjs";
import { desktopRoot, loadMainModule, repoRoot } from "./load-main.mjs";

const tmpBundleDir = fs.mkdtempSync(
  path.join(os.tmpdir(), `equaxis-m4-i7-i9-bundle-${process.pid}-`)
);
process.on("exit", () => {
  try {
    fs.rmSync(tmpBundleDir, { recursive: true, force: true });
  } catch {
    // ignore cleanup error
  }
});

async function loadTestHelpers() {
  const autoUpdaterOut = path.join(tmpBundleDir, "auto-updater.mjs");
  const registryOut = path.join(tmpBundleDir, "registry.mjs");
  await Promise.all([
    build({
      entryPoints: [path.join(desktopRoot, "src", "main", "auto-updater.ts")],
      outfile: autoUpdaterOut,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      external: ["electron"],
      logLevel: "silent"
    }),
    build({
      entryPoints: [path.join(desktopRoot, "src", "shared", "rpc", "registry.ts")],
      outfile: registryOut,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      logLevel: "silent"
    })
  ]);
  const [autoUpdaterMod, registryMod] = await Promise.all([
    import(pathToFileURL(autoUpdaterOut).href),
    import(pathToFileURL(registryOut).href)
  ]);
  return { autoUpdaterMod, registryMod };
}

const { DesktopRuntime } = await loadMainModule("desktop-runtime");
const { resolveNativeBinaryPath } = await loadMainModule("native-client");
const { autoUpdaterMod, registryMod: registry } = await loadTestHelpers();
const { computeBlockChecksum } = autoUpdaterMod;

function makeTempDir(t, prefix = "equaxis-m4-i7-i9-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return dir;
}

function createMockResponse({ status = 200, body = Buffer.alloc(0), headers = {} }) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
  const normalizedHeaders = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)])
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : status === 206 ? "Partial Content" : "Error",
    headers: {
      get(name) {
        return normalizedHeaders.get(String(name).toLowerCase()) ?? null;
      }
    },
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
    async text() {
      return buf.toString("utf8");
    }
  };
}

function buildUpdateYaml({ version, files, releaseDate = "2026-12-05T10:00:00.000Z" }) {
  const lines = [`version: ${version}`, "files:"];
  for (const file of files) {
    lines.push(`  - url: ${file.url}`);
    lines.push(`    sha512: ${file.sha512}`);
    if (file.size !== undefined) lines.push(`    size: ${file.size}`);
    if (file.blockMapSize !== undefined) lines.push(`    blockMapSize: ${file.blockMapSize}`);
  }
  lines.push(`path: ${files[0].url}`);
  lines.push(`sha512: ${files[0].sha512}`);
  lines.push(`releaseDate: '${releaseDate}'`);
  return `${lines.join("\n")}\n`;
}

function makeRuntimePaths(baseDir) {
  return {
    defaultCwd: baseDir,
    settingsFile: path.join(baseDir, "settings.json"),
    connectorPoliciesFile: path.join(baseDir, "policies.json"),
    schedulesFile: path.join(baseDir, "schedules.json"),
    scheduleRunsFile: path.join(baseDir, "schedule-runs.json"),
    uiStateFile: path.join(baseDir, "ui-state.json"),
    projectsFile: path.join(baseDir, "projects.json"),
    mcpServersFile: path.join(baseDir, "mcp.json"),
    userSkillsDir: path.join(baseDir, "skills"),
    scratchSessionsDir: path.join(baseDir, "scratch"),
    hooksGlobalFile: path.join(baseDir, "hooks.json"),
    autoStartScheduleRunner: false
  };
}

const publicDnsResolver = async () => [{ address: "140.82.114.4", family: 4 }];

test("I7: 单源 RPC 注册表包含 systemDownloadUpdate 且 DesktopRuntime 完整对接 EquaxisAutoUpdater", async (t) => {
  assert.ok(registry.DESKTOP_RPC_DOMAINS.system.includes("systemCheckUpdates"));
  assert.ok(registry.DESKTOP_RPC_DOMAINS.system.includes("systemDownloadUpdate"));
  assert.ok(registry.DESKTOP_RPC_METHODS.includes("systemDownloadUpdate"));

  const tempDir = makeTempDir(t, "equaxis-rt-updater-");
  const downloadDir = path.join(tempDir, "staged-updates");

  // 1) Stable 全量校验更新包
  const stableBytes = Buffer.from("equaxis-stable-1.0.0-installer-binary", "utf8");
  const stableSha512 = crypto.createHash("sha512").update(stableBytes).digest("base64");
  const stableSha256 = crypto.createHash("sha256").update(stableBytes).digest("hex");
  const stableArtifact = "Equaxis-Desktop-1.0.0-win-x64-setup.exe";
  const latestYml = buildUpdateYaml({
    version: "1.0.0",
    files: [
      {
        url: stableArtifact,
        sha512: stableSha512,
        size: stableBytes.byteLength,
        blockMapSize: 512
      }
    ]
  });
  const stableSums = `${stableSha256}  ${stableArtifact}\n`;

  // 2) Beta 块差分更新包（3 个 4KB 块，仅中间块变更）
  const blockSize = 4096;
  const blk0 = Buffer.alloc(blockSize, 0x11);
  const blk1Old = Buffer.alloc(blockSize, 0x22);
  const blk1New = Buffer.alloc(blockSize, 0x7a);
  const blk2 = Buffer.alloc(blockSize, 0x33);
  const oldBaseBytes = Buffer.concat([blk0, blk1Old, blk2]);
  const betaBytes = Buffer.concat([blk0, blk1New, blk2]);
  const baseFilePath = path.join(tempDir, "Equaxis-Desktop-0.6.0-win-x64-setup.exe");
  fs.writeFileSync(baseFilePath, oldBaseBytes);

  const betaArtifact = "Equaxis-Desktop-1.1.0-beta.2-win-x64-setup.exe";
  const blockmapJson = {
    version: "2",
    files: [
      {
        name: betaArtifact,
        offset: 0,
        sizes: [blockSize, blockSize, blockSize],
        checksums: [
          computeBlockChecksum(blk0),
          computeBlockChecksum(blk1New),
          computeBlockChecksum(blk2)
        ]
      }
    ]
  };
  const betaBlockmapGz = zlib.gzipSync(Buffer.from(JSON.stringify(blockmapJson), "utf8"));
  const betaSha512 = crypto.createHash("sha512").update(betaBytes).digest("base64");
  const betaSha256 = crypto.createHash("sha256").update(betaBytes).digest("hex");
  const betaYml = buildUpdateYaml({
    version: "1.1.0-beta.2",
    files: [
      {
        url: betaArtifact,
        sha512: betaSha512,
        size: betaBytes.byteLength,
        blockMapSize: betaBlockmapGz.byteLength
      }
    ]
  });
  const betaSums = `${betaSha256}  ${betaArtifact}\n`;

  let tamperArtifact = false;
  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    appVersion: "0.6.0",
    ...makeRuntimePaths(tempDir),
    autoUpdaterOptions: {
      platform: "win32",
      arch: "x64",
      downloadDir,
      resolveHostImpl: publicDnsResolver,
      fetchImpl: async (url, init) => {
        if (url.endsWith("/latest.yml")) return createMockResponse({ status: 200, body: latestYml });
        if (url.endsWith("/beta.yml")) return createMockResponse({ status: 200, body: betaYml });
        if (url.includes("/v1.0.0/SHA256SUMS.txt")) {
          return createMockResponse({ status: 200, body: stableSums });
        }
        if (url.includes("/v1.1.0-beta.2/SHA256SUMS.txt")) {
          return createMockResponse({ status: 200, body: betaSums });
        }
        if (url.endsWith(`/${stableArtifact}`)) {
          if (tamperArtifact) {
            const bad = Buffer.from(stableBytes);
            bad[0] ^= 0xff;
            return createMockResponse({ status: 200, body: bad });
          }
          return createMockResponse({ status: 200, body: stableBytes });
        }
        if (url.endsWith(`/${betaArtifact}.blockmap`)) {
          return createMockResponse({ status: 200, body: betaBlockmapGz });
        }
        if (url.endsWith(`/${betaArtifact}`)) {
          const range = init?.headers?.Range ?? init?.headers?.range;
          assert.equal(range, `bytes=${blockSize}-${blockSize * 2 - 1}`);
          return createMockResponse({ status: 206, body: blk1New });
        }
        return createMockResponse({ status: 404 });
      }
    }
  });
  t.after(async () => {
    await runtime.dispose();
  });

  // Stable 检查 -> 缓存命中 -> 下载并校验
  const stableCheck = await runtime.invokeRpc("systemCheckUpdates", { channel: "stable" });
  assert.equal(stableCheck.ok, true);
  assert.equal(stableCheck.hasUpdate, true);
  assert.equal(stableCheck.channel, "stable");
  assert.equal(stableCheck.latestVersion, "1.0.0");
  assert.equal(stableCheck.artifactName, stableArtifact);
  assert.equal(stableCheck.blockmapAvailable, true);
  assert.equal(stableCheck.expectedSha256Hex, stableSha256);
  assert.equal(stableCheck.expectedSha512Base64, stableSha512);

  const stableDl = await runtime.invokeRpc("systemDownloadUpdate", {
    channel: "stable",
    requireSha256: true
  });
  assert.equal(stableDl.ok, true);
  assert.equal(stableDl.version, "1.0.0");
  assert.equal(stableDl.channel, "stable");
  assert.equal(stableDl.sha256Hex, stableSha256);
  assert.equal(stableDl.sha512Base64, stableSha512);
  assert.equal(stableDl.differentialUsed, false);
  assert.equal(stableDl.byteLength, stableBytes.byteLength);
  assert.equal(fs.existsSync(stableDl.filePath), true);

  // Beta 检查 -> 块差分下载并重装校验
  const betaCheck = await runtime.invokeRpc("systemCheckUpdates", { channel: "beta" });
  assert.equal(betaCheck.ok, true);
  assert.equal(betaCheck.hasUpdate, true);
  assert.equal(betaCheck.channel, "beta");
  assert.equal(betaCheck.latestVersion, "1.1.0-beta.2");

  const betaDl = await runtime.invokeRpc("systemDownloadUpdate", {
    channel: "beta",
    baseFilePath,
    requireSha256: true
  });
  assert.equal(betaDl.ok, true);
  assert.equal(betaDl.version, "1.1.0-beta.2");
  assert.equal(betaDl.channel, "beta");
  assert.equal(betaDl.differentialUsed, true);
  assert.equal(betaDl.reusedBytes, blockSize * 2);
  assert.equal(betaDl.downloadedBytes, blockSize);
  assert.equal(betaDl.sha256Hex, betaSha256);
  assert.deepEqual(fs.readFileSync(betaDl.filePath), betaBytes);

  // 篡改下载内容时必须在摘要校验阶段拦截并返回 ok: false
  tamperArtifact = true;
  fs.rmSync(stableDl.filePath, { force: true });
  const badDl = await runtime.invokeRpc("systemDownloadUpdate", {
    channel: "stable",
    requireSha256: true
  });
  assert.equal(badDl.ok, false);
  assert.match(badDl.error ?? "", /ERR_CHECKSUM_MISMATCH|校验失败/);
  assert.equal(fs.existsSync(stableDl.filePath), false);
});

test("I7: DesktopRuntime 阻断降级/跨通道投毒并保留旧式 GitHub releases/latest Mock 兼容", async (t) => {
  const tempDir = makeTempDir(t, "equaxis-rt-sec-");

  // 1) 防降级与通道策略门禁
  const downgradeBytes = Buffer.from("old-0.5.0-payload", "utf8");
  const downgradeSha512 = crypto.createHash("sha512").update(downgradeBytes).digest("base64");
  const downgradeYaml = buildUpdateYaml({
    version: "0.5.0",
    files: [
      {
        url: "Equaxis-Desktop-0.5.0-win-x64-setup.exe",
        sha512: downgradeSha512,
        size: downgradeBytes.byteLength
      }
    ]
  });
  const betaOnStableYaml = buildUpdateYaml({
    version: "1.2.0-beta.1",
    files: [
      {
        url: "Equaxis-Desktop-1.2.0-beta.1-win-x64-setup.exe",
        sha512: downgradeSha512,
        size: downgradeBytes.byteLength
      }
    ]
  });

  let serveBetaOnStable = false;
  const guardedRuntime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    appVersion: "1.0.0",
    ...makeRuntimePaths(tempDir),
    autoUpdaterOptions: {
      platform: "win32",
      arch: "x64",
      downloadDir: path.join(tempDir, "dl"),
      resolveHostImpl: publicDnsResolver,
      fetchImpl: async (url) => {
        if (url.endsWith("/latest.yml")) {
          return createMockResponse({
            status: 200,
            body: serveBetaOnStable ? betaOnStableYaml : downgradeYaml
          });
        }
        return createMockResponse({ status: 404 });
      }
    }
  });
  t.after(async () => {
    await guardedRuntime.dispose();
  });

  const downgradeRes = await guardedRuntime.invokeRpc("systemCheckUpdates", { channel: "stable" });
  assert.equal(downgradeRes.ok, false);
  assert.equal(downgradeRes.hasUpdate, false);
  assert.match(downgradeRes.error ?? "", /ERR_DOWNGRADE_BLOCKED|降级/);

  serveBetaOnStable = true;
  const mismatchRes = await guardedRuntime.invokeRpc("systemCheckUpdates", { channel: "stable" });
  assert.equal(mismatchRes.ok, false);
  assert.match(mismatchRes.error ?? "", /ERR_CHANNEL_MISMATCH|通道/);

  // 2) 未传 autoUpdaterOptions 且仅注入 notificationFetchImpl 时降级兼容 checkDesktopUpdates
  const legacyDir = makeTempDir(t, "equaxis-rt-legacy-");
  const legacyRuntime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    appVersion: "0.6.0",
    ...makeRuntimePaths(legacyDir),
    notificationFetchImpl: async (url) => {
      if (new URL(String(url)).hostname === "api.github.com") {
        return new Response(JSON.stringify({ tag_name: "v0.9.1" }), { status: 200 });
      }
      return new Response("ok", { status: 200 });
    }
  });
  t.after(async () => {
    await legacyRuntime.dispose();
  });

  const legacyCheck = await legacyRuntime.invokeRpc("systemCheckUpdates", {});
  assert.equal(legacyCheck.ok, true);
  assert.equal(legacyCheck.hasUpdate, true);
  assert.equal(legacyCheck.latestVersion, "0.9.1");
});

test("I9: resolveNativeBinaryPath 与 resolveNativeAccelerator 按 mtime 降序选取最新二进制（平手时 release 优先）", (t) => {
  const workDir = makeTempDir(t, "equaxis-native-mtime-");
  const fakeDesktop = path.join(workDir, "desktop");
  const exeName = process.platform === "win32" ? "equaxis-native.exe" : "equaxis-native";

  const releaseBin = path.join(workDir, "crates", "equaxis-native", "target", "release", exeName);
  const debugBin = path.join(workDir, "crates", "equaxis-native", "target", "debug", exeName);
  const packagedBin = path.join(workDir, "resources", "native", exeName);
  const overrideBin = path.join(workDir, "custom", exeName);

  for (const p of [releaseBin, debugBin, packagedBin, overrideBin]) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, "binary", "utf8");
  }

  // 1) debug 更新时间晚于 release -> 必须优先选中 debug，消除加载陈旧 release 问题
  const older = new Date(1_700_000_000_000);
  const newer = new Date(1_700_000_120_000);
  fs.utimesSync(releaseBin, older, older);
  fs.utimesSync(debugBin, newer, newer);

  const clientResDebugNewer = resolveNativeBinaryPath(fakeDesktop, undefined, workDir, {
    env: {}
  });
  assert.equal(clientResDebugNewer.path, path.resolve(debugBin));
  assert.equal(clientResDebugNewer.profile, "debug");

  const accResDebugNewer = resolveNativeAccelerator({
    repoRoot: workDir,
    env: {}
  });
  assert.equal(accResDebugNewer.available, true);
  assert.equal(accResDebugNewer.binaryPath, path.resolve(debugBin));
  assert.equal(accResDebugNewer.profile, "debug");

  // 2) 重新编译 release 使之更新 -> 选回 release
  const newest = new Date(1_700_000_240_000);
  fs.utimesSync(releaseBin, newest, newest);

  const clientResReleaseNewer = resolveNativeBinaryPath(fakeDesktop, undefined, workDir, {
    env: {}
  });
  assert.equal(clientResReleaseNewer.path, path.resolve(releaseBin));
  assert.equal(clientResReleaseNewer.profile, "release");

  const accResReleaseNewer = resolveNativeAccelerator({
    repoRoot: workDir,
    env: {}
  });
  assert.equal(accResReleaseNewer.binaryPath, path.resolve(releaseBin));
  assert.equal(accResReleaseNewer.profile, "release");

  // 3) mtime 相等时保持 release 优先
  fs.utimesSync(releaseBin, newer, newer);
  fs.utimesSync(debugBin, newer, newer);

  const clientResTie = resolveNativeBinaryPath(fakeDesktop, undefined, workDir, { env: {} });
  assert.equal(clientResTie.path, path.resolve(releaseBin));
  assert.equal(clientResTie.profile, "release");

  const accResTie = resolveNativeAccelerator({ repoRoot: workDir, env: {} });
  assert.equal(accResTie.binaryPath, path.resolve(releaseBin));
  assert.equal(accResTie.profile, "release");

  // 4) explicitPath 与 EQUAXIS_NATIVE_BIN 保持最高优先级
  const clientExplicit = resolveNativeBinaryPath(fakeDesktop, overrideBin, workDir, { env: {} });
  assert.equal(clientExplicit.path, path.resolve(overrideBin));

  const clientEnv = resolveNativeBinaryPath(fakeDesktop, undefined, workDir, {
    env: { EQUAXIS_NATIVE_BIN: overrideBin }
  });
  assert.equal(clientEnv.path, path.resolve(overrideBin));

  const accEnv = resolveNativeAccelerator({
    repoRoot: workDir,
    env: { EQUAXIS_NATIVE_BIN: overrideBin }
  });
  assert.equal(accEnv.available, true);
  assert.equal(accEnv.binaryPath, path.resolve(overrideBin));
  assert.equal(accEnv.profile, "override");

  // 5) 打包态 resources/native 照常兼容
  fs.rmSync(releaseBin, { force: true });
  fs.rmSync(debugBin, { force: true });
  const packagedOnly = resolveNativeBinaryPath(fakeDesktop, undefined, workDir, {
    env: {},
    resourcesPath: path.join(workDir, "resources")
  });
  assert.equal(packagedOnly.path, path.resolve(packagedBin));
  assert.equal(packagedOnly.profile, "packaged");

  const accPackagedOnly = resolveNativeAccelerator({
    repoRoot: workDir,
    env: {},
    resourcesPath: path.join(workDir, "resources")
  });
  assert.equal(accPackagedOnly.available, true);
  assert.equal(accPackagedOnly.binaryPath, path.resolve(packagedBin));
  assert.equal(accPackagedOnly.profile, "packaged");
});

test("D3 & I7 UI: 设置页包含通道切换、下载校验/安装重启按钮与下一条消息生效提示", () => {
  const sysDevPath = path.join(
    desktopRoot,
    "src",
    "renderer",
    "components",
    "settings",
    "SystemAndDevTabs.tsx"
  );
  const sysTabPath = path.join(
    desktopRoot,
    "src",
    "renderer",
    "components",
    "settings",
    "system",
    "SystemTab.tsx"
  );
  const devTabPath = path.join(
    desktopRoot,
    "src",
    "renderer",
    "components",
    "settings",
    "system",
    "DeveloperTab.tsx"
  );
  const sysUpdatePath = path.join(
    desktopRoot,
    "src",
    "renderer",
    "components",
    "settings",
    "SystemUpdateSection.tsx"
  );
  const customizePath = path.join(
    desktopRoot,
    "src",
    "renderer",
    "components",
    "settings",
    "CustomizeTabs.tsx"
  );
  const customizeNoticePath = path.join(
    desktopRoot,
    "src",
    "renderer",
    "components",
    "settings",
    "customize",
    "SavedNoticeBanner.tsx"
  );
  const hooksPanelPath = path.join(
    desktopRoot,
    "src",
    "renderer",
    "components",
    "settings",
    "HooksOrchestratorPanel.tsx"
  );

  const sysDevBarrelSrc = fs.readFileSync(sysDevPath, "utf8");
  const sysTabSrc = fs.readFileSync(sysTabPath, "utf8");
  const devTabSrc = fs.readFileSync(devTabPath, "utf8");
  const sysDevSrc = `${sysDevBarrelSrc}\n${sysTabSrc}\n${devTabSrc}`;
  const sysUpdateSrc = fs.readFileSync(sysUpdatePath, "utf8");
  const combinedSysSrc = `${sysDevSrc}\n${sysUpdateSrc}`;
  const customizeSrc = `${fs.readFileSync(customizePath, "utf8")}\n${fs.readFileSync(customizeNoticePath, "utf8")}`;
  const hooksSrc = fs.readFileSync(hooksPanelPath, "utf8");

  assert.match(sysDevSrc, /systemCheckUpdates\(\{\s*channel:\s*updateChannel\s*\}\)/);
  assert.match(sysDevSrc, /systemDownloadUpdate\(\{\s*channel:\s*targetChannel\s*\}\)/);
  assert.match(sysDevSrc, /systemInstallUpdate\(\{\s*channel:\s*targetChannel\s*\}\)/);
  assert.match(combinedSysSrc, /system-download-update-btn/);
  assert.match(combinedSysSrc, /system-install-update-btn/);
  assert.match(combinedSysSrc, /system-update-download-result/);
  assert.match(combinedSysSrc, /system-update-install-result/);

  const settingsZhLocale = fs.readFileSync(
    path.join(repoRoot, "desktop", "src", "renderer", "lib", "locales", "zh", "settings.ts"),
    "utf8"
  );
  const settingsEnLocale = fs.readFileSync(
    path.join(repoRoot, "desktop", "src", "renderer", "lib", "locales", "en", "settings.ts"),
    "utf8"
  );
  const hooksZhLocale = fs.readFileSync(
    path.join(repoRoot, "desktop", "src", "renderer", "lib", "locales", "zh", "hooks.ts"),
    "utf8"
  );
  const hooksEnLocale = fs.readFileSync(
    path.join(repoRoot, "desktop", "src", "renderer", "lib", "locales", "en", "hooks.ts"),
    "utf8"
  );

  const zhNotice = "配置已保存，运行中会话将在下一条消息自动应用新配置";
  const enNotice = "Saved. Active sessions will apply the new config on the next message.";
  assert.ok(customizeSrc.includes(zhNotice), "缺少中文下一条消息生效提示");
  assert.ok(customizeSrc.includes(enNotice), "缺少英文下一条消息生效提示");
  assert.ok(
    sysDevSrc.includes("dev.nextMessageNotice") &&
      settingsZhLocale.includes(zhNotice) &&
      settingsEnLocale.includes(enNotice),
    "DeveloperTab 与 settings 双语词库缺少下一条消息生效提示"
  );
  assert.ok(
    hooksSrc.includes("hooks.rpcSavedNotice") &&
      hooksSrc.includes("hooks.importAppliedNotice") &&
      hooksZhLocale.includes(zhNotice) &&
      hooksEnLocale.includes(enNotice),
    "HooksOrchestratorPanel 与 hooks 双语词库缺少下一条消息生效提示"
  );
});

test("M12-9: systemInstallUpdate 拒绝未下载或已篡改的暂存包，完好校验后拉起安装器并触发应用退出", async (t) => {
  assert.ok(registry.DESKTOP_RPC_DOMAINS.system.includes("systemInstallUpdate"));
  assert.ok(registry.DESKTOP_RPC_METHODS.includes("systemInstallUpdate"));

  const tempDir = makeTempDir(t, "equaxis-rt-install-");
  const downloadDir = path.join(tempDir, "staged-updates");
  const installerBytes = Buffer.from("equaxis-1.5.0-signed-installer-payload", "utf8");
  const sha512 = crypto.createHash("sha512").update(installerBytes).digest("base64");
  const sha256 = crypto.createHash("sha256").update(installerBytes).digest("hex");
  const artifact = "Equaxis-Desktop-1.5.0-win-x64-setup.exe";
  const latestYml = buildUpdateYaml({
    version: "1.5.0",
    files: [{ url: artifact, sha512, size: installerBytes.byteLength }]
  });
  const sums = `${sha256}  ${artifact}\n`;

  const spawnedCalls = [];
  let quitCalled = 0;

  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    appVersion: "1.5.0-rc.2",
    ...makeRuntimePaths(tempDir),
    autoUpdaterOptions: {
      platform: "win32",
      arch: "x64",
      downloadDir,
      resolveHostImpl: publicDnsResolver,
      fetchImpl: async (url) => {
        if (url.endsWith("/latest.yml")) return createMockResponse({ status: 200, body: latestYml });
        if (url.includes("/v1.5.0/SHA256SUMS.txt")) return createMockResponse({ status: 200, body: sums });
        if (url.endsWith(`/${artifact}`)) return createMockResponse({ status: 200, body: installerBytes });
        return createMockResponse({ status: 404 });
      }
    },
    updaterInstallDeps: {
      platform: "win32",
      spawnImpl: (command, args, options) => {
        spawnedCalls.push({ command, args: [...args], options });
        return { unref: () => {} };
      },
      onQuitApp: () => {
        quitCalled += 1;
      }
    }
  });
  t.after(async () => {
    await runtime.dispose();
  });

  // 1) 未下载前调用 systemInstallUpdate 必须拒绝
  const beforeDl = await runtime.invokeRpc("systemInstallUpdate", { channel: "stable" });
  assert.equal(beforeDl.ok, false);
  assert.match(beforeDl.error ?? "", /ERR_STAGED_UPDATE_MISSING/);
  assert.equal(spawnedCalls.length, 0);
  assert.equal(quitCalled, 0);

  // 2) 下载完好文件但落盘后被篡改 1 字节 -> 安装前二次摘要复检拦截
  const checkRes = await runtime.invokeRpc("systemCheckUpdates", { channel: "stable" });
  assert.equal(checkRes.ok, true);
  assert.equal(checkRes.hasUpdate, true);
  const dlRes = await runtime.invokeRpc("systemDownloadUpdate", { channel: "stable", requireSha256: true });
  assert.equal(dlRes.ok, true);

  const tampered = Buffer.from(installerBytes);
  tampered[0] ^= 0xff;
  fs.writeFileSync(dlRes.filePath, tampered);

  const tamperedInstall = await runtime.invokeRpc("systemInstallUpdate", { channel: "stable" });
  assert.equal(tamperedInstall.ok, false);
  assert.match(tamperedInstall.error ?? "", /ERR_CHECKSUM_MISMATCH|校验失败/);
  assert.equal(spawnedCalls.length, 0);
  assert.equal(quitCalled, 0);

  // 3) 恢复完好文件 -> 通过复检、拉起安装器并触发退出重启
  fs.writeFileSync(dlRes.filePath, installerBytes);
  const okInstall = await runtime.invokeRpc("systemInstallUpdate", { channel: "stable" });
  assert.equal(okInstall.ok, true);
  assert.equal(okInstall.version, "1.5.0");
  assert.equal(okInstall.launched, true);
  assert.equal(okInstall.willQuit, true);
  assert.equal(spawnedCalls.length, 1);
  assert.equal(spawnedCalls[0].command, fs.realpathSync(dlRes.filePath));
  assert.deepEqual(spawnedCalls[0].args, ["/S", "--updated"]);
  assert.equal(spawnedCalls[0].options.detached, true);
  assert.equal(quitCalled, 1);
});
