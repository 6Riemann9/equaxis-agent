import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { build } from "esbuild";
import {
  buildSingleArchElectronConfig,
  parsePackageArchArgs
} from "../scripts/package-arch.mjs";
import {
  inspectNativeBinaryArch,
  parseArgs as parseStageArgs,
  resolveNativeSource
} from "../scripts/stage-package.mjs";
import {
  evaluateSigningGate,
  isStableReleaseTag,
  parseCliArgs as parseSigningCliArgs,
  parseLatestUpdateYaml,
  parseReleaseTag,
  parseSha256SumsText,
  runReleaseSigningVerification,
  verifyDesktopBuildConfig,
  verifyReleaseArtifactsDirectory,
  verifyReleaseWorkflowConfig,
  verifySha256SumsDirectory
} from "../scripts/verify-release-signing.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const RETRY_FS_CODES = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]);

function removeDirWithRetrySync(targetDir) {
  if (!targetDir || !fs.existsSync(targetDir)) return;
  try {
    fs.rmSync(targetDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  } catch (err) {
    if (!RETRY_FS_CODES.has(err?.code)) throw err;
  }
}

const tmpBuildDir = fs.mkdtempSync(
  path.join(os.tmpdir(), `equaxis-auto-updater-test-${process.pid}-`)
);
process.on("exit", () => {
  removeDirWithRetrySync(tmpBuildDir);
});

async function compileAutoUpdater() {
  const outfile = path.join(tmpBuildDir, "auto-updater.mjs");
  await build({
    entryPoints: [path.join(desktopRoot, "src", "main", "auto-updater.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["electron"],
    logLevel: "silent"
  });
  return await import(pathToFileURL(outfile).href);
}

const updaterMod = await compileAutoUpdater();
const {
  AutoUpdaterError,
  EquaxisAutoUpdater,
  applyDifferentialUpdate,
  assertNoDowngrade,
  assertPublicDnsResolution,
  compareSemVer,
  computeBlockChecksum,
  fetchTrustedResource,
  isPrivateOrReservedIp,
  isVersionAllowedForChannel,
  normalizeUpdateChannel,
  parseBlockmap,
  parseStrictSemVer,
  parseUpdateManifestYaml,
  planDifferentialBlocks,
  resolveDefaultUpdaterSignaturePolicy,
  resolveMetadataFilename,
  selectUpdateArtifact,
  validateTrustedUpdateUrl,
  verifyArtifactDigest
} = updaterMod;

function makeTempDir(t, prefix = "equaxis-updater-work-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    removeDirWithRetrySync(dir);
  });
  return dir;
}

function makeFakePeHeader(machine) {
  const buf = Buffer.alloc(256, 0);
  buf[0] = 0x4d; // M
  buf[1] = 0x5a; // Z
  buf.writeUInt32LE(0x80, 0x3c); // e_lfanew
  buf.writeUInt32LE(0x00004550, 0x80); // PE\0\0
  buf.writeUInt16LE(machine, 0x84);
  return buf;
}

function makeFakeMachoFatHeader(cputypes) {
  const buf = Buffer.alloc(256, 0);
  buf.writeUInt32BE(0xcafebabe, 0);
  buf.writeUInt32BE(cputypes.length, 4);
  cputypes.forEach((cpu, idx) => {
    buf.writeUInt32BE(cpu, 8 + idx * 20);
  });
  return buf;
}

function buildUpdateYaml({ version, files, releaseDate = "2026-12-04T12:00:00.000Z" }) {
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

const publicDnsResolver = async () => [{ address: "140.82.114.4", family: 4 }];

test("严格 SemVer 解析、优先级比较、通道隔离与防降级拦截", () => {
  assert.equal(compareSemVer("0.6.0", "1.0.0"), -1);
  assert.equal(compareSemVer("1.0.0", "1.0.0-beta.1"), 1);
  assert.equal(compareSemVer("1.0.0-beta.2", "1.0.0-beta.10"), -1);
  assert.equal(compareSemVer("1.0.0-beta.1", "1.0.0-rc.1"), -1);
  assert.equal(compareSemVer("v1.2.3", "1.2.3"), 0);

  for (const invalid of ["", "01.0.0", "1.0.0/../evil", "1.0\n", "1.0.0-01"]) {
    assert.throws(
      () => parseStrictSemVer(invalid),
      (err) => err instanceof AutoUpdaterError && err.code === "ERR_INVALID_SEMVER"
    );
  }

  assert.equal(normalizeUpdateChannel(undefined), "stable");
  assert.equal(normalizeUpdateChannel("BETA"), "beta");
  assert.throws(
    () => normalizeUpdateChannel("nightly"),
    (err) => err instanceof AutoUpdaterError && err.code === "ERR_INVALID_CHANNEL"
  );

  assert.equal(resolveMetadataFilename("win32", "stable"), "latest.yml");
  assert.equal(resolveMetadataFilename("win32", "beta"), "beta.yml");
  assert.equal(resolveMetadataFilename("darwin", "stable"), "latest-mac.yml");
  assert.equal(resolveMetadataFilename("darwin", "beta"), "beta-mac.yml");
  assert.equal(resolveMetadataFilename("linux", "stable"), "latest-linux.yml");

  assert.equal(isVersionAllowedForChannel("1.0.0", "stable"), true);
  assert.equal(isVersionAllowedForChannel("1.0.0-beta.1", "stable"), false);
  assert.equal(isVersionAllowedForChannel("1.0.0-beta.1", "beta"), true);
  assert.equal(isVersionAllowedForChannel("1.0.0-rc.1", "beta"), true);
  assert.equal(isVersionAllowedForChannel("1.0.0-alpha.1", "beta"), false);

  // 防降级阻断
  assert.throws(
    () => assertNoDowngrade("1.0.0", "0.6.0"),
    (err) => err instanceof AutoUpdaterError && err.code === "ERR_DOWNGRADE_BLOCKED"
  );
  assert.throws(
    () => assertNoDowngrade("1.0.0", "1.0.0-beta.9", { channel: "beta" }),
    (err) => err instanceof AutoUpdaterError && err.code === "ERR_DOWNGRADE_BLOCKED"
  );
  assert.throws(
    () => assertNoDowngrade("0.6.0", "1.0.0-beta.1", { channel: "stable" }),
    (err) => err instanceof AutoUpdaterError && err.code === "ERR_CHANNEL_MISMATCH"
  );

  const up = assertNoDowngrade("0.6.0", "1.0.0", { channel: "stable" });
  assert.equal(up.isNewer, true);
  assert.equal(up.comparison, 1);
});

test("HTTPS + GitHub Releases 可信源校验与防 SSRF（含重定向链与 DNS Rebinding 阻断）", async () => {
  const validUrl = validateTrustedUpdateUrl(
    "https://github.com/6Riemann9/equaxis-agent/releases/download/v1.0.0/latest.yml"
  );
  assert.equal(validUrl.hostname, "github.com");

  const cdnUrl = validateTrustedUpdateUrl(
    "https://objects.githubusercontent.com/github-production-release-asset/12345/setup.exe"
  );
  assert.equal(cdnUrl.hostname, "objects.githubusercontent.com");

  const untrustedCases = [
    "http://github.com/6Riemann9/equaxis-agent/releases/download/v1.0.0/latest.yml",
    "file:///etc/passwd",
    "https://user:pass@github.com/6Riemann9/equaxis-agent/releases/latest",
    "https://github.com:8443/6Riemann9/equaxis-agent/releases/latest",
    "https://github.com/attacker/evil-fork/releases/download/v9.9.9/latest.yml",
    "https://evil.example.com/latest.yml"
  ];
  for (const url of untrustedCases) {
    assert.throws(
      () => validateTrustedUpdateUrl(url),
      (err) => err instanceof AutoUpdaterError && err.code === "ERR_UNTRUSTED_ORIGIN",
      `Should reject untrusted URL: ${url}`
    );
  }

  for (const ssrfUrl of [
    "https://127.0.0.1/latest.yml",
    "https://169.254.169.254/latest/meta-data/",
    "https://localhost/latest.yml",
    "https://metadata.internal/latest.yml"
  ]) {
    assert.throws(
      () => validateTrustedUpdateUrl(ssrfUrl),
      (err) => err instanceof AutoUpdaterError && err.code === "ERR_SSRF_BLOCKED"
    );
  }

  for (const privateIp of [
    "127.0.0.1",
    "10.0.0.1",
    "172.16.5.4",
    "192.168.1.1",
    "169.254.169.254",
    "100.100.100.200",
    "0x7f000001",
    "2130706433",
    "::1",
    "fe80::1",
    "fd00:ec2::254",
    "::ffff:127.0.0.1"
  ]) {
    assert.equal(isPrivateOrReservedIp(privateIp), true, `Must block private IP: ${privateIp}`);
  }
  assert.equal(isPrivateOrReservedIp("140.82.114.4"), false);

  // DNS 解析返回内网 IP 时拦截 SSRF
  await assert.rejects(
    () =>
      assertPublicDnsResolution("objects.githubusercontent.com", async () => [
        { address: "169.254.169.254", family: 4 }
      ]),
    (err) => err instanceof AutoUpdaterError && err.code === "ERR_SSRF_BLOCKED"
  );

  // 恶意 302 重定向到内网/HTTP 必须被拦截
  await assert.rejects(
    () =>
      fetchTrustedResource(
        "https://github.com/6Riemann9/equaxis-agent/releases/download/v1.0.0/latest.yml",
        {
          resolveHostImpl: publicDnsResolver,
          fetchImpl: async () =>
            createMockResponse({
              status: 302,
              headers: { location: "http://169.254.169.254/latest/meta-data" }
            })
        }
      ),
    (err) => err instanceof AutoUpdaterError && err.code === "ERR_UNTRUSTED_ORIGIN"
  );
});

test("元数据解析、多平台产物匹配与 SHA-256 / SHA-512 篡改拦截", async (t) => {
  const downloadDir = makeTempDir(t);
  const winX64Bytes = Buffer.from("equaxis-win-x64-installer-v1.0.0-payload", "utf8");
  const winArm64Bytes = Buffer.from("equaxis-win-arm64-installer-v1.0.0-payload", "utf8");

  const winX64Sha512 = crypto.createHash("sha512").update(winX64Bytes).digest("base64");
  const winArm64Sha512 = crypto.createHash("sha512").update(winArm64Bytes).digest("base64");
  const winArm64Sha256 = crypto.createHash("sha256").update(winArm64Bytes).digest("hex");

  const latestYml = buildUpdateYaml({
    version: "1.0.0",
    files: [
      {
        url: "Equaxis-Desktop-1.0.0-win-x64-setup.exe",
        sha512: winX64Sha512,
        size: winX64Bytes.byteLength,
        blockMapSize: 1024
      },
      {
        url: "Equaxis-Desktop-1.0.0-win-arm64-setup.exe",
        sha512: winArm64Sha512,
        size: winArm64Bytes.byteLength,
        blockMapSize: 1024
      }
    ]
  });

  const manifest = parseUpdateManifestYaml(latestYml);
  assert.equal(manifest.version, "1.0.0");
  assert.equal(
    selectUpdateArtifact(manifest, { platform: "win32", arch: "arm64" }).url,
    "Equaxis-Desktop-1.0.0-win-arm64-setup.exe"
  );
  assert.equal(
    selectUpdateArtifact(manifest, { platform: "win32", arch: "x64" }).url,
    "Equaxis-Desktop-1.0.0-win-x64-setup.exe"
  );

  // 路径穿越文件名拒绝
  assert.throws(
    () =>
      parseUpdateManifestYaml(
        buildUpdateYaml({
          version: "1.0.0",
          files: [{ url: "../evil.exe", sha512: winX64Sha512, size: 100 }]
        })
      ),
    (err) => err instanceof AutoUpdaterError && err.code === "ERR_INVALID_MANIFEST"
  );

  const shaSumsText = [
    `${crypto.createHash("sha256").update(winX64Bytes).digest("hex")}  Equaxis-Desktop-1.0.0-win-x64-setup.exe`,
    `${winArm64Sha256}  Equaxis-Desktop-1.0.0-win-arm64-setup.exe`
  ].join("\n");

  // 正常校验与下载落盘
  const updater = new EquaxisAutoUpdater({
    currentVersion: "0.6.0",
    channel: "stable",
    platform: "win32",
    arch: "arm64",
    downloadDir,
    resolveHostImpl: publicDnsResolver,
    fetchImpl: async (url) => {
      if (url.endsWith("/latest.yml")) {
        return createMockResponse({ status: 200, body: latestYml });
      }
      if (url.endsWith("/SHA256SUMS.txt")) {
        return createMockResponse({ status: 200, body: shaSumsText });
      }
      if (url.endsWith("/Equaxis-Desktop-1.0.0-win-arm64-setup.exe")) {
        return createMockResponse({ status: 200, body: winArm64Bytes });
      }
      return createMockResponse({ status: 404 });
    }
  });

  const checkRes = await updater.checkForUpdates();
  assert.equal(checkRes.updateAvailable, true);
  assert.equal(checkRes.expectedSha256Hex, winArm64Sha256);

  const downloaded = await updater.downloadAndVerifyUpdate(checkRes, { requireSha256: true });
  assert.equal(downloaded.sha256Hex, winArm64Sha256);
  assert.equal(fs.existsSync(downloaded.filePath), true);
  assert.equal(updater.getState().status, "verified");

  // 篡改单字节：必须触发 ERR_CHECKSUM_MISMATCH 且不得写入被篡改的安装包
  const tamperedBytes = Buffer.from(winArm64Bytes);
  tamperedBytes[0] ^= 0xff;
  assert.throws(
    () =>
      verifyArtifactDigest(tamperedBytes, {
        expectedSha256Hex: winArm64Sha256,
        expectedSha512Base64: winArm64Sha512,
        expectedSize: winArm64Bytes.byteLength
      }),
    (err) => err instanceof AutoUpdaterError && err.code === "ERR_CHECKSUM_MISMATCH"
  );

  const tamperedDownloadDir = makeTempDir(t);
  const tamperedUpdater = new EquaxisAutoUpdater({
    currentVersion: "0.6.0",
    channel: "stable",
    platform: "win32",
    arch: "arm64",
    downloadDir: tamperedDownloadDir,
    resolveHostImpl: publicDnsResolver,
    fetchImpl: async (url) => {
      if (url.endsWith("/latest.yml")) return createMockResponse({ status: 200, body: latestYml });
      if (url.endsWith("/SHA256SUMS.txt")) return createMockResponse({ status: 200, body: shaSumsText });
      if (url.endsWith("/Equaxis-Desktop-1.0.0-win-arm64-setup.exe")) {
        return createMockResponse({ status: 200, body: tamperedBytes });
      }
      return createMockResponse({ status: 404 });
    }
  });
  const checkRes2 = await tamperedUpdater.checkForUpdates();
  await assert.rejects(
    () => tamperedUpdater.downloadAndVerifyUpdate(checkRes2, { requireSha256: true }),
    (err) => err instanceof AutoUpdaterError && err.code === "ERR_CHECKSUM_MISMATCH"
  );
  assert.equal(fs.readdirSync(tamperedDownloadDir).length, 0);
});

test("分块增量 diff 下载复用未变更块并拦截篡改块", async (t) => {
  const workDir = makeTempDir(t);
  const blockSize = 4096;
  const block0 = Buffer.alloc(blockSize, 0x41);
  const block1Old = Buffer.alloc(blockSize, 0x42);
  const block1New = Buffer.alloc(blockSize, 0x58); // 仅第 2 块发生变化
  const block2 = Buffer.alloc(blockSize, 0x43);

  const oldBytes = Buffer.concat([block0, block1Old, block2]);
  const newBytes = Buffer.concat([block0, block1New, block2]);
  const baseFilePath = path.join(workDir, "Equaxis-Desktop-0.6.0-win-x64-setup.exe");
  fs.writeFileSync(baseFilePath, oldBytes);

  const blockmapJson = {
    version: "2",
    files: [
      {
        name: "Equaxis-Desktop-1.0.0-win-x64-setup.exe",
        offset: 0,
        sizes: [blockSize, blockSize, blockSize],
        checksums: [
          computeBlockChecksum(block0),
          computeBlockChecksum(block1New),
          computeBlockChecksum(block2)
        ]
      }
    ]
  };
  const gzippedBlockmap = zlib.gzipSync(Buffer.from(JSON.stringify(blockmapJson), "utf8"));
  const parsedBlockmap = parseBlockmap(gzippedBlockmap);
  const plan = planDifferentialBlocks(oldBytes, parsedBlockmap.files[0]);
  assert.equal(plan.reusedBlocks, 2);
  assert.equal(plan.downloadBlocks, 1);
  assert.deepEqual(plan.downloadRanges, [{ start: blockSize, end: blockSize * 2 - 1, blockIndices: [1] }]);

  const newSha512 = crypto.createHash("sha512").update(newBytes).digest("base64");
  const newSha256 = crypto.createHash("sha256").update(newBytes).digest("hex");
  const latestYml = buildUpdateYaml({
    version: "1.0.0",
    files: [
      {
        url: "Equaxis-Desktop-1.0.0-win-x64-setup.exe",
        sha512: newSha512,
        size: newBytes.byteLength,
        blockMapSize: gzippedBlockmap.byteLength
      }
    ]
  });
  const sumsText = `${newSha256}  Equaxis-Desktop-1.0.0-win-x64-setup.exe\n`;

  const rangeRequests = [];
  const updater = new EquaxisAutoUpdater({
    currentVersion: "0.6.0",
    channel: "stable",
    platform: "win32",
    arch: "x64",
    downloadDir: path.join(workDir, "downloads"),
    resolveHostImpl: publicDnsResolver,
    fetchImpl: async (url, init) => {
      if (url.endsWith("/latest.yml")) return createMockResponse({ status: 200, body: latestYml });
      if (url.endsWith("/SHA256SUMS.txt")) return createMockResponse({ status: 200, body: sumsText });
      if (url.endsWith(".blockmap")) return createMockResponse({ status: 200, body: gzippedBlockmap });
      if (url.endsWith("/Equaxis-Desktop-1.0.0-win-x64-setup.exe")) {
        const rangeHeader = init?.headers?.Range ?? init?.headers?.range;
        rangeRequests.push(rangeHeader);
        assert.equal(rangeHeader, `bytes=${blockSize}-${blockSize * 2 - 1}`);
        return createMockResponse({ status: 206, body: block1New });
      }
      return createMockResponse({ status: 404 });
    }
  });

  const checkRes = await updater.checkForUpdates();
  const dlRes = await updater.downloadAndVerifyUpdate(checkRes, { baseFilePath, requireSha256: true });
  assert.equal(dlRes.differentialUsed, true);
  assert.equal(dlRes.reusedBytes, blockSize * 2);
  assert.equal(dlRes.downloadedBytes, blockSize);
  assert.equal(rangeRequests.length, 1);
  assert.deepEqual(fs.readFileSync(dlRes.filePath), newBytes);

  // 增量分块返回恶意篡改字节时必须在分块校验阶段直接拦截
  const badDeltaUpdater = new EquaxisAutoUpdater({
    currentVersion: "0.6.0",
    channel: "stable",
    platform: "win32",
    arch: "x64",
    downloadDir: path.join(workDir, "downloads-bad"),
    resolveHostImpl: publicDnsResolver,
    fetchImpl: async (url) => {
      if (url.endsWith("/latest.yml")) return createMockResponse({ status: 200, body: latestYml });
      if (url.endsWith("/SHA256SUMS.txt")) return createMockResponse({ status: 200, body: sumsText });
      if (url.endsWith(".blockmap")) return createMockResponse({ status: 200, body: gzippedBlockmap });
      if (url.endsWith("/Equaxis-Desktop-1.0.0-win-x64-setup.exe")) {
        return createMockResponse({ status: 206, body: Buffer.alloc(blockSize, 0x99) });
      }
      return createMockResponse({ status: 404 });
    }
  });
  const checkResBad = await badDeltaUpdater.checkForUpdates();
  await assert.rejects(
    () => badDeltaUpdater.downloadAndVerifyUpdate(checkResBad, { baseFilePath }),
    (err) => err instanceof AutoUpdaterError && err.code === "ERR_DELTA_BLOCK_MISMATCH"
  );
});

test("stage-package.mjs 支持跨架构 native 暂存与架构头错配防护", (t) => {
  const tempRepo = makeTempDir(t, "equaxis-stage-arch-");
  const targetDir = path.join(tempRepo, "crates", "equaxis-native", "target");
  const arm64Path = path.join(targetDir, "aarch64-pc-windows-msvc", "release", "equaxis-native.exe");
  const x64Path = path.join(targetDir, "x86_64-pc-windows-msvc", "release", "equaxis-native.exe");
  const universalMacPath = path.join(targetDir, "release", "equaxis-native-macos-universal");

  fs.mkdirSync(path.dirname(arm64Path), { recursive: true });
  fs.mkdirSync(path.dirname(x64Path), { recursive: true });
  fs.mkdirSync(path.dirname(universalMacPath), { recursive: true });
  fs.writeFileSync(arm64Path, makeFakePeHeader(0xaa64));
  fs.writeFileSync(x64Path, makeFakePeHeader(0x8664));
  fs.writeFileSync(universalMacPath, makeFakeMachoFatHeader([0x01000007, 0x0100000c]));

  assert.deepEqual(inspectNativeBinaryArch(arm64Path), { format: "pe", archs: ["arm64"] });
  assert.deepEqual(inspectNativeBinaryArch(x64Path), { format: "pe", archs: ["x64"] });
  assert.deepEqual(inspectNativeBinaryArch(universalMacPath), {
    format: "macho-fat",
    archs: ["x64", "arm64"]
  });

  const parsed = parseStageArgs(["--target-arch", "aarch64", "--native-bin", arm64Path]);
  assert.equal(parsed.targetArch, "arm64");
  assert.equal(parsed.nativeBin, arm64Path);

  const armRes = resolveNativeSource({
    targetArch: "arm64",
    targetPlatform: "win32",
    baseRepoRoot: tempRepo
  });
  assert.equal(armRes.nativeSrc, arm64Path);

  const macRes = resolveNativeSource({
    targetArch: "universal",
    targetPlatform: "darwin",
    baseRepoRoot: tempRepo
  });
  assert.equal(macRes.nativeSrc, universalMacPath);

  // 禁止把 x64 native 二进制误打进 arm64 安装包
  assert.throws(
    () =>
      resolveNativeSource({
        targetArch: "arm64",
        nativeBin: x64Path,
        targetPlatform: "win32",
        baseRepoRoot: tempRepo
      }),
    /architecture mismatch/i
  );
});

test("verify-release-signing.mjs 静态配置门禁与发布产物/SHA256SUMS 完整性核验", (t) => {
  // 1. 实时仓库静态校验通过
  const staticReport = runReleaseSigningVerification({ repoRoot, mode: "static" });
  assert.equal(staticReport.ok, true);
  assert.equal(staticReport.build.macArch, "universal");
  assert.deepEqual(staticReport.build.winArches, ["x64", "arm64"]);

  // 2. 不安全配置必须被静态门禁拦截
  const desktopPkg = JSON.parse(fs.readFileSync(path.join(desktopRoot, "package.json"), "utf8"));
  const badMacPkg = structuredClone(desktopPkg);
  badMacPkg.build.mac.hardenedRuntime = false;
  assert.throws(() => verifyDesktopBuildConfig(badMacPkg), /hardenedRuntime/);

  const badWinPkg = structuredClone(desktopPkg);
  badWinPkg.build.win.verifyUpdateCodeSignature = false;
  assert.throws(() => verifyDesktopBuildConfig(badWinPkg), /verifyUpdateCodeSignature/);

  const badExecPkg = structuredClone(desktopPkg);
  badExecPkg.build.executableName = "@equaxisdesktop";
  assert.throws(() => verifyDesktopBuildConfig(badExecPkg), /executableName/);

  const badMacArchPkg = structuredClone(desktopPkg);
  delete badMacArchPkg.build.mac.x64ArchFiles;
  assert.throws(() => verifyDesktopBuildConfig(badMacArchPkg), /x64ArchFiles/);

  const badLinuxArtifactPkg = structuredClone(desktopPkg);
  badLinuxArtifactPkg.build.linux.artifactName = "Equaxis-Desktop-${version}-linux-x64.${ext}";
  assert.throws(() => verifyDesktopBuildConfig(badLinuxArtifactPkg), /\$\{arch\}/);

  const badWinScriptPkg = structuredClone(desktopPkg);
  badWinScriptPkg.scripts["dist:win:x64"] = "electron-builder --win --x64 --publish never";
  assert.throws(() => verifyDesktopBuildConfig(badWinScriptPkg), /package-arch\.mjs/);

  const badAuthorEmailPkg = structuredClone(desktopPkg);
  badAuthorEmailPkg.author = "Equaxis Contributors";
  if (badAuthorEmailPkg.build.linux) {
    delete badAuthorEmailPkg.build.linux.maintainer;
  }
  assert.throws(() => verifyDesktopBuildConfig(badAuthorEmailPkg), /author|maintainer/);

  const missingDebPkgName = structuredClone(desktopPkg);
  if (missingDebPkgName.build.deb) {
    delete missingDebPkgName.build.deb.packageName;
  }
  assert.throws(() => verifyDesktopBuildConfig(missingDebPkgName), /deb\.packageName/);

  const badRpmPkgName = structuredClone(desktopPkg);
  badRpmPkgName.build.rpm = { ...(badRpmPkgName.build.rpm || {}), packageName: "Equaxis Desktop" };
  assert.throws(() => verifyDesktopBuildConfig(badRpmPkgName), /rpm\.packageName/);

  // 2.5 package-arch.mjs 单架构裁剪校验（互不污染且只包含对应架构）
  const winX64Config = buildSingleArchElectronConfig(desktopPkg, { platform: "win", arch: "x64" });
  const winArm64Config = buildSingleArchElectronConfig(desktopPkg, { platform: "win", arch: "arm64" });
  const linuxArm64Config = buildSingleArchElectronConfig(desktopPkg, { platform: "linux", arch: "arm64" });
  assert.deepEqual(winX64Config.win.target, [
    { target: "nsis", arch: ["x64"] },
    { target: "zip", arch: ["x64"] }
  ]);
  assert.deepEqual(winArm64Config.win.target, [
    { target: "nsis", arch: ["arm64"] },
    { target: "zip", arch: ["arm64"] }
  ]);
  assert.deepEqual(linuxArm64Config.linux.target, [
    { target: "AppImage", arch: ["arm64"] },
    { target: "deb", arch: ["arm64"] },
    { target: "rpm", arch: ["arm64"] }
  ]);
  assert.deepEqual(desktopPkg.build.win.target[0].arch, ["x64", "arm64"]);
  assert.deepEqual(parsePackageArchArgs(["--platform", "win", "--arch", "arm64", "--dry-run"]), {
    platform: "win",
    arch: "arm64",
    dryRun: true
  });
  assert.deepEqual(parsePackageArchArgs(["--platform", "linux", "--arch", "arm64", "--dry-run"]), {
    platform: "linux",
    arch: "arm64",
    dryRun: true
  });

  const workflowText = fs.readFileSync(path.join(repoRoot, ".github", "workflows", "release.yml"), "utf8");
  verifyReleaseWorkflowConfig(workflowText);
  assert.throws(
    () => verifyReleaseWorkflowConfig(workflowText.replace("lipo -create", "cp")),
    /lipo -create/
  );

  // 3. 模拟完整 1.0 release-assets 目录（含 latest*.yml、blockmap、SHA256SUMS.txt）
  const releaseDir = makeTempDir(t, "equaxis-release-dir-");
  const version = desktopPkg.version;
  const payloads = {
    [`Equaxis-Desktop-${version}-win-x64-setup.exe`]: Buffer.from("win-x64-setup"),
    [`Equaxis-Desktop-${version}-win-x64-setup.exe.blockmap`]: Buffer.from("win-x64-blockmap"),
    [`Equaxis-Desktop-${version}-win-x64.zip`]: Buffer.from("win-x64-zip"),
    [`Equaxis-Desktop-${version}-win-arm64-setup.exe`]: Buffer.from("win-arm64-setup"),
    [`Equaxis-Desktop-${version}-win-arm64-setup.exe.blockmap`]: Buffer.from("win-arm64-blockmap"),
    [`Equaxis-Desktop-${version}-win-arm64.zip`]: Buffer.from("win-arm64-zip"),
    [`Equaxis-Desktop-${version}-mac-universal.dmg`]: Buffer.from("mac-universal-dmg"),
    [`Equaxis-Desktop-${version}-mac-universal.zip`]: Buffer.from("mac-universal-zip"),
    [`Equaxis-Desktop-${version}-mac-universal.zip.blockmap`]: Buffer.from("mac-universal-blockmap"),
    [`Equaxis-Desktop-${version}-linux-x86_64.AppImage`]: Buffer.from("linux-appimage-x64"),
    [`Equaxis-Desktop-${version}-linux-amd64.deb`]: Buffer.from("linux-deb-x64"),
    [`Equaxis-Desktop-${version}-linux-x86_64.rpm`]: Buffer.from("linux-rpm-x64"),
    [`Equaxis-Desktop-${version}-linux-arm64.AppImage`]: Buffer.from("linux-appimage-arm64"),
    [`Equaxis-Desktop-${version}-linux-arm64.deb`]: Buffer.from("linux-deb-arm64"),
    [`Equaxis-Desktop-${version}-linux-aarch64.rpm`]: Buffer.from("linux-rpm-arm64"),
    "equaxis-native-linux-x64": Buffer.from("native-linux"),
    "equaxis-native-linux-arm64": Buffer.from("native-linux-arm64"),
    "equaxis-native-windows-x64.exe": Buffer.from("native-win-x64"),
    "equaxis-native-windows-arm64.exe": Buffer.from("native-win-arm64"),
    "equaxis-native-macos-universal": Buffer.from("native-mac-universal"),
    [`equaxis-agent-${version}.tgz`]: Buffer.from("npm-tarball")
  };

  for (const [name, buf] of Object.entries(payloads)) {
    fs.writeFileSync(path.join(releaseDir, name), buf);
  }

  const sha512Of = (name) => crypto.createHash("sha512").update(payloads[name]).digest("base64");
  fs.writeFileSync(
    path.join(releaseDir, "latest.yml"),
    buildUpdateYaml({
      version,
      files: [
        {
          url: `Equaxis-Desktop-${version}-win-x64-setup.exe`,
          sha512: sha512Of(`Equaxis-Desktop-${version}-win-x64-setup.exe`),
          size: payloads[`Equaxis-Desktop-${version}-win-x64-setup.exe`].byteLength
        },
        {
          url: `Equaxis-Desktop-${version}-win-arm64-setup.exe`,
          sha512: sha512Of(`Equaxis-Desktop-${version}-win-arm64-setup.exe`),
          size: payloads[`Equaxis-Desktop-${version}-win-arm64-setup.exe`].byteLength
        }
      ]
    })
  );
  fs.writeFileSync(
    path.join(releaseDir, "latest-mac.yml"),
    buildUpdateYaml({
      version,
      files: [
        {
          url: `Equaxis-Desktop-${version}-mac-universal.zip`,
          sha512: sha512Of(`Equaxis-Desktop-${version}-mac-universal.zip`),
          size: payloads[`Equaxis-Desktop-${version}-mac-universal.zip`].byteLength
        }
      ]
    })
  );
  fs.writeFileSync(
    path.join(releaseDir, "latest-linux.yml"),
    buildUpdateYaml({
      version,
      files: [
        {
          url: `Equaxis-Desktop-${version}-linux-x86_64.AppImage`,
          sha512: sha512Of(`Equaxis-Desktop-${version}-linux-x86_64.AppImage`),
          size: payloads[`Equaxis-Desktop-${version}-linux-x86_64.AppImage`].byteLength
        }
      ]
    })
  );
  fs.writeFileSync(
    path.join(releaseDir, "latest-linux-arm64.yml"),
    buildUpdateYaml({
      version,
      files: [
        {
          url: `Equaxis-Desktop-${version}-linux-arm64.AppImage`,
          sha512: sha512Of(`Equaxis-Desktop-${version}-linux-arm64.AppImage`),
          size: payloads[`Equaxis-Desktop-${version}-linux-arm64.AppImage`].byteLength
        }
      ]
    })
  );

  const allFiles = fs.readdirSync(releaseDir).sort();
  const shaLines = allFiles.map((name) => {
    const hash = crypto.createHash("sha256").update(fs.readFileSync(path.join(releaseDir, name))).digest("hex");
    return `${hash}  ${name}`;
  });
  fs.writeFileSync(path.join(releaseDir, "SHA256SUMS.txt"), `${shaLines.join("\n")}\n`, "utf8");

  assert.equal(parseSha256SumsText(shaLines.join("\n")).size, allFiles.length);
  assert.equal(parseLatestUpdateYaml(fs.readFileSync(path.join(releaseDir, "latest.yml"), "utf8")).files.length, 2);

  const releaseReport = verifyReleaseArtifactsDirectory({ dir: releaseDir, version });
  assert.equal(releaseReport.sha256VerifiedCount, allFiles.length);

  // 篡改任一安装器文件必须被 SHA256SUMS 门禁捕获
  fs.writeFileSync(path.join(releaseDir, `Equaxis-Desktop-${version}-linux-x86_64.AppImage`), "tampered!");
  assert.throws(() => verifySha256SumsDirectory(releaseDir), /SHA-256 不匹配/);

  // 4. 预发布跳过 macOS 模式（--skip-macos）校验：缺 macOS 产物可过预发布，稳定 Tag 禁止跳过
  const parsedSkipCli = parseSigningCliArgs(["--mode", "release", "--skip-macos", "--tag", "v1.0.0-rc.1"]);
  assert.equal(parsedSkipCli.skipMacos, true);

  const noMacDir = makeTempDir(t, "equaxis-release-skip-mac-");
  for (const [name, buf] of Object.entries(payloads)) {
    if (name.includes("mac-universal") || name === "equaxis-native-macos-universal") continue;
    fs.writeFileSync(path.join(noMacDir, name), buf);
  }
  fs.copyFileSync(path.join(releaseDir, "latest.yml"), path.join(noMacDir, "latest.yml"));
  fs.copyFileSync(path.join(releaseDir, "latest-linux.yml"), path.join(noMacDir, "latest-linux.yml"));
  fs.copyFileSync(path.join(releaseDir, "latest-linux-arm64.yml"), path.join(noMacDir, "latest-linux-arm64.yml"));
  const noMacFiles = fs.readdirSync(noMacDir).sort();
  const noMacSums = noMacFiles
    .map((n) => `${crypto.createHash("sha256").update(fs.readFileSync(path.join(noMacDir, n))).digest("hex")}  ${n}`)
    .join("\n");
  fs.writeFileSync(path.join(noMacDir, "SHA256SUMS.txt"), `${noMacSums}\n`);

  const skipMacReport = verifyReleaseArtifactsDirectory({
    dir: noMacDir,
    version,
    tag: `v${version}-rc.1`,
    skipMacos: true
  });
  assert.equal(skipMacReport.skipMacos, true);
  assert.deepEqual(skipMacReport.macFiles, []);
  assert.throws(
    () =>
      verifyReleaseArtifactsDirectory({
        dir: noMacDir,
        version,
        tag: `v${version}`,
        skipMacos: true
      }),
    /严禁启用 --skip-macos/
  );
  assert.throws(
    () =>
      verifyReleaseArtifactsDirectory({
        dir: noMacDir,
        version,
        tag: `v${version}-rc.1`,
        skipMacos: false
      }),
    /缺少必需文件/
  );
});

test("v1.0.0-rc.1 → v1.0.0-rc.2 → v1.0.0（beta / stable 通道）升级与防降级闭环验证", async (t) => {
  assert.equal(compareSemVer("1.0.0-rc.1", "1.0.0-rc.2"), -1);
  assert.equal(compareSemVer("1.0.0-rc.2", "1.0.0"), -1);
  assert.equal(isVersionAllowedForChannel("1.0.0-rc.1", "beta"), true);
  assert.equal(isVersionAllowedForChannel("1.0.0-rc.2", "beta"), true);
  assert.equal(isVersionAllowedForChannel("1.0.0", "beta"), true);
  assert.equal(isVersionAllowedForChannel("1.0.0-rc.1", "stable"), false);
  assert.equal(isVersionAllowedForChannel("1.0.0-rc.2", "stable"), false);
  assert.equal(isVersionAllowedForChannel("1.0.0", "stable"), true);

  assert.equal(assertNoDowngrade("1.0.0-rc.1", "1.0.0-rc.2", { channel: "beta" }).isNewer, true);
  assert.equal(assertNoDowngrade("1.0.0-rc.2", "1.0.0", { channel: "beta" }).isNewer, true);
  assert.equal(assertNoDowngrade("1.0.0-rc.2", "1.0.0", { channel: "stable" }).isNewer, true);
  assert.throws(
    () => assertNoDowngrade("1.0.0-rc.2", "1.0.0-rc.1", { channel: "beta" }),
    (err) => err instanceof AutoUpdaterError && err.code === "ERR_DOWNGRADE_BLOCKED"
  );
  assert.throws(
    () => assertNoDowngrade("1.0.0", "1.0.0-rc.2", { channel: "beta" }),
    (err) => err instanceof AutoUpdaterError && err.code === "ERR_DOWNGRADE_BLOCKED"
  );
  assert.throws(
    () => assertNoDowngrade("1.0.0-rc.1", "1.0.0-rc.2", { channel: "stable" }),
    (err) => err instanceof AutoUpdaterError && err.code === "ERR_CHANNEL_MISMATCH"
  );

  // 1) beta 通道：v1.0.0-rc.1 通过 blockmap 增量差分升级到 v1.0.0-rc.2
  const workDir = makeTempDir(t, "equaxis-rc-upgrade-");
  const blockSize = 4096;
  const blk0 = Buffer.alloc(blockSize, 0x31);
  const blk1Rc1 = Buffer.alloc(blockSize, 0x32);
  const blk1Rc2 = Buffer.alloc(blockSize, 0x77);
  const blk1Final = Buffer.alloc(blockSize, 0x88);

  const rc1Bytes = Buffer.concat([blk0, blk1Rc1]);
  const rc2Bytes = Buffer.concat([blk0, blk1Rc2]);
  const finalBytes = Buffer.concat([blk0, blk1Final]);

  const rc1Path = path.join(workDir, "Equaxis-Desktop-1.0.0-rc.1-win-x64-setup.exe");
  fs.writeFileSync(rc1Path, rc1Bytes);

  const makeBlockmap = (name, secondBlock) =>
    zlib.gzipSync(
      Buffer.from(
        JSON.stringify({
          version: "2",
          files: [
            {
              name,
              offset: 0,
              sizes: [blockSize, blockSize],
              checksums: [computeBlockChecksum(blk0), computeBlockChecksum(secondBlock)]
            }
          ]
        }),
        "utf8"
      )
    );

  const rc2Filename = "Equaxis-Desktop-1.0.0-win-x64-setup.exe";
  const rc2Blockmap = makeBlockmap(rc2Filename, blk1Rc2);
  const rc2Sha512 = crypto.createHash("sha512").update(rc2Bytes).digest("base64");
  const rc2Sha256 = crypto.createHash("sha256").update(rc2Bytes).digest("hex");
  const rc2Yaml = buildUpdateYaml({
    version: "1.0.0-rc.2",
    files: [
      {
        url: rc2Filename,
        sha512: rc2Sha512,
        size: rc2Bytes.byteLength,
        blockMapSize: rc2Blockmap.byteLength
      }
    ]
  });
  const rc2Sums = `${rc2Sha256}  ${rc2Filename}\n`;

  const betaUpdater = new EquaxisAutoUpdater({
    currentVersion: "1.0.0-rc.1",
    channel: "beta",
    platform: "win32",
    arch: "x64",
    downloadDir: path.join(workDir, "dl-rc2"),
    resolveHostImpl: publicDnsResolver,
    fetchImpl: async (url, init) => {
      if (url.endsWith("/latest/download/beta.yml")) return createMockResponse({ status: 200, body: rc2Yaml });
      if (url.endsWith("/v1.0.0-rc.2/SHA256SUMS.txt")) return createMockResponse({ status: 200, body: rc2Sums });
      if (url.endsWith(`/v1.0.0-rc.2/${rc2Filename}.blockmap`)) {
        return createMockResponse({ status: 200, body: rc2Blockmap });
      }
      if (url.endsWith(`/v1.0.0-rc.2/${rc2Filename}`)) {
        assert.equal(init?.headers?.Range ?? init?.headers?.range, `bytes=${blockSize}-${blockSize * 2 - 1}`);
        return createMockResponse({ status: 206, body: blk1Rc2 });
      }
      return createMockResponse({ status: 404 });
    }
  });

  const rc2Check = await betaUpdater.checkForUpdates();
  assert.equal(rc2Check.updateAvailable, true);
  assert.equal(rc2Check.latestVersion, "1.0.0-rc.2");
  const rc2Downloaded = await betaUpdater.downloadAndVerifyUpdate(rc2Check, {
    baseFilePath: rc1Path,
    requireSha256: true
  });
  assert.equal(rc2Downloaded.differentialUsed, true);
  assert.equal(rc2Downloaded.reusedBytes, blockSize);
  assert.equal(rc2Downloaded.downloadedBytes, blockSize);
  assert.deepEqual(fs.readFileSync(rc2Downloaded.filePath), rc2Bytes);

  // 2) stable 通道：拒绝 rc.2 元数据，放行正式版 1.0.0 并完成增量升级
  const finalFilename = "Equaxis-Desktop-1.0.0-win-x64-setup.exe";
  const finalBlockmap = makeBlockmap(finalFilename, blk1Final);
  const finalSha512 = crypto.createHash("sha512").update(finalBytes).digest("base64");
  const finalSha256 = crypto.createHash("sha256").update(finalBytes).digest("hex");
  const finalYaml = buildUpdateYaml({
    version: "1.0.0",
    files: [
      {
        url: finalFilename,
        sha512: finalSha512,
        size: finalBytes.byteLength,
        blockMapSize: finalBlockmap.byteLength
      }
    ]
  });
  const finalSums = `${finalSha256}  ${finalFilename}\n`;

  const stableRejectsRcUpdater = new EquaxisAutoUpdater({
    currentVersion: "1.0.0-rc.2",
    channel: "stable",
    platform: "win32",
    arch: "x64",
    downloadDir: path.join(workDir, "dl-reject"),
    resolveHostImpl: publicDnsResolver,
    fetchImpl: async (url) => {
      if (url.endsWith("/latest/download/latest.yml")) return createMockResponse({ status: 200, body: rc2Yaml });
      return createMockResponse({ status: 404 });
    }
  });
  await assert.rejects(
    () => stableRejectsRcUpdater.checkForUpdates(),
    (err) => err instanceof AutoUpdaterError && err.code === "ERR_CHANNEL_MISMATCH"
  );

  const stableUpdater = new EquaxisAutoUpdater({
    currentVersion: "1.0.0-rc.2",
    channel: "stable",
    platform: "win32",
    arch: "x64",
    downloadDir: path.join(workDir, "dl-final"),
    resolveHostImpl: publicDnsResolver,
    fetchImpl: async (url, init) => {
      if (url.endsWith("/latest/download/latest.yml")) return createMockResponse({ status: 200, body: finalYaml });
      if (url.endsWith("/v1.0.0/SHA256SUMS.txt")) return createMockResponse({ status: 200, body: finalSums });
      if (url.endsWith(`/v1.0.0/${finalFilename}.blockmap`)) {
        return createMockResponse({ status: 200, body: finalBlockmap });
      }
      if (url.endsWith(`/v1.0.0/${finalFilename}`)) {
        assert.equal(init?.headers?.Range ?? init?.headers?.range, `bytes=${blockSize}-${blockSize * 2 - 1}`);
        return createMockResponse({ status: 206, body: blk1Final });
      }
      return createMockResponse({ status: 404 });
    }
  });
  const finalCheck = await stableUpdater.checkForUpdates();
  assert.equal(finalCheck.updateAvailable, true);
  assert.equal(finalCheck.latestVersion, "1.0.0");
  const finalDownloaded = await stableUpdater.downloadAndVerifyUpdate(finalCheck, {
    baseFilePath: rc2Downloaded.filePath,
    requireSha256: true
  });
  assert.equal(finalDownloaded.differentialUsed, true);
  assert.deepEqual(fs.readFileSync(finalDownloaded.filePath), finalBytes);

  // 3) 已升级到 1.0.0 后，即便切换回 beta 通道遇到旧 rc.2 也必须被防降级拦截
  const antiRollbackUpdater = new EquaxisAutoUpdater({
    currentVersion: "1.0.0",
    channel: "beta",
    platform: "win32",
    arch: "x64",
    downloadDir: path.join(workDir, "dl-rollback"),
    resolveHostImpl: publicDnsResolver,
    fetchImpl: async (url) => {
      if (url.endsWith("/latest/download/beta.yml")) return createMockResponse({ status: 200, body: rc2Yaml });
      return createMockResponse({ status: 404 });
    }
  });
  await assert.rejects(
    () => antiRollbackUpdater.checkForUpdates(),
    (err) => err instanceof AutoUpdaterError && err.code === "ERR_DOWNGRADE_BLOCKED"
  );
});

test("isStableReleaseTag 与 evaluateSigningGate 边界条件、--tag 动态解析及 fail-closed 验证", () => {
  // 1. isStableReleaseTag 边界
  for (const stableTag of ["v0.6.0", "v1.0.0", "v2.10.3", " v1.0.0 "]) {
    assert.equal(isStableReleaseTag(stableTag), true, `Expected stable tag: ${String(stableTag)}`);
  }
  for (const nonStableTag of [
    "v1.0.0-rc.1",
    "v1.0.0-rc.2",
    "v1.0.0-beta.1",
    "v1.0.0-alpha.1",
    "v1.0.0-0",
    "v1.0.0+build.1",
    "1.0.0",
    "v01.0.0",
    "v1.0",
    "main",
    "",
    "   ",
    null,
    undefined
  ]) {
    assert.equal(isStableReleaseTag(nonStableTag), false, `Expected non-stable tag: ${String(nonStableTag)}`);
  }

  assert.equal(parseReleaseTag("v1.0.0-rc.1").coreVersion, "1.0.0");
  assert.equal(parseReleaseTag("v1.0.0-01").valid, false);

  // 2. Windows 正式稳定 tag：必须 WIN_CSC_LINK + WIN_CSC_KEY_PASSWORD 或完整企业凭据
  assert.equal(evaluateSigningGate({ tag: "v1.0.0", platform: "win32", env: {} }).ok, false);
  assert.equal(
    evaluateSigningGate({ tag: "v1.0.0", platform: "win32", env: { WIN_CSC_LINK: "pfx-b64" } }).ok,
    false
  );
  assert.equal(
    evaluateSigningGate({ tag: "v1.0.0", platform: "win32", env: { WIN_CSC_KEY_PASSWORD: "secret" } }).ok,
    false
  );
  // 防止 macOS CSC_LINK 凭据误绕过 Windows 门禁
  assert.equal(
    evaluateSigningGate({
      tag: "v1.0.0",
      platform: "win32",
      env: { CSC_LINK: "mac-p12", CSC_KEY_PASSWORD: "pass" }
    }).ok,
    false
  );
  const winValid = evaluateSigningGate({
    tag: "v1.0.0",
    platform: "win32",
    env: { WIN_CSC_LINK: "win-pfx", WIN_CSC_KEY_PASSWORD: "secret" }
  });
  assert.equal(winValid.ok, true);
  assert.equal(winValid.requireSigning, true);
  assert.equal(winValid.signingEnabled, true);
  assert.equal(winValid.errors.length, 0);

  const winAzureValid = evaluateSigningGate({
    tag: "v1.0.0",
    platform: "Windows",
    env: {
      AZURE_TENANT_ID: "t",
      AZURE_CLIENT_ID: "c",
      AZURE_CLIENT_SECRET: "s",
      AZURE_KEY_VAULT_URI: "https://vault.example.com"
    }
  });
  assert.equal(winAzureValid.ok, true);
  assert.equal(winAzureValid.requireSigning, true);
  assert.equal(winAzureValid.signingEnabled, true);

  // 3. macOS 正式稳定 tag：必须 CSC_LINK + CSC_KEY_PASSWORD 且具备 Apple 公证凭据
  assert.equal(
    evaluateSigningGate({
      tag: "v1.0.0",
      platform: "darwin",
      env: { CSC_LINK: "mac-p12", APPLE_API_KEY: "api-key" }
    }).ok,
    false
  );
  assert.equal(
    evaluateSigningGate({
      tag: "v1.0.0",
      platform: "darwin",
      env: { CSC_LINK: "mac-p12", CSC_KEY_PASSWORD: "pass" }
    }).ok,
    false
  );
  assert.equal(
    evaluateSigningGate({
      tag: "v1.0.0",
      platform: "darwin",
      env: { CSC_LINK: "mac-p12", CSC_KEY_PASSWORD: "pass", APPLE_ID: "dev@example.com" }
    }).ok,
    false
  );
  const macApiKeyOk = evaluateSigningGate({
    tag: "v1.0.0",
    platform: "macOS",
    env: { CSC_LINK: "mac-p12", CSC_KEY_PASSWORD: "pass", APPLE_API_KEY: "key" }
  });
  assert.equal(macApiKeyOk.ok, true);
  assert.equal(macApiKeyOk.requireSigning, true);
  assert.equal(macApiKeyOk.signingEnabled, true);
  assert.equal(macApiKeyOk.notarizationEnabled, true);

  const macAppleIdOk = evaluateSigningGate({
    tag: "v1.0.0",
    platform: "darwin",
    env: {
      CSC_LINK: "mac-p12",
      CSC_KEY_PASSWORD: "pass",
      APPLE_ID: "dev@example.com",
      APPLE_APP_SPECIFIC_PASSWORD: "app-pw",
      APPLE_TEAM_ID: "TEAM123"
    }
  });
  assert.equal(macAppleIdOk.ok, true);
  assert.equal(macAppleIdOk.notarizationEnabled, true);

  // 4. Linux 稳定 tag 依赖 SHA-256 / SHA-512 清单校验
  const linuxStable = evaluateSigningGate({ tag: "v1.0.0", platform: "linux", env: {} });
  assert.equal(linuxStable.ok, true);
  assert.equal(linuxStable.requireSigning, true);

  // 5. 预发布 tag 与无 tag 演练允许 unsigned 并输出 [signing-audit] 告警
  for (const drillTag of ["v1.0.0-rc.1", "v1.0.0-beta.1", "", undefined]) {
    const winDrill = evaluateSigningGate({ tag: drillTag, platform: "win32", env: {} });
    assert.equal(winDrill.ok, true);
    assert.equal(winDrill.requireSigning, false);
    assert.equal(winDrill.signingEnabled, false);
    assert.ok(winDrill.warnings.some((w) => w.includes("[signing-audit]")));

    const macDrill = evaluateSigningGate({ tag: drillTag, platform: "darwin", env: {} });
    assert.equal(macDrill.ok, true);
    assert.equal(macDrill.requireSigning, false);
    assert.equal(macDrill.signingEnabled, false);
    assert.ok(macDrill.warnings.some((w) => w.includes("[signing-audit]")));
  }

  const macSignedNoNotarizeDrill = evaluateSigningGate({
    tag: "v1.0.0-rc.1",
    platform: "darwin",
    env: { CSC_LINK: "mac-p12", CSC_KEY_PASSWORD: "pass" }
  });
  assert.equal(macSignedNoNotarizeDrill.ok, true);
  assert.equal(macSignedNoNotarizeDrill.requireSigning, false);
  assert.equal(macSignedNoNotarizeDrill.signingEnabled, true);
  assert.equal(macSignedNoNotarizeDrill.notarizationEnabled, false);
  assert.ok(macSignedNoNotarizeDrill.warnings.some((w) => w.includes("[signing-audit]")));

  // 6. --tag 参数解析与动态读取 desktop/package.json 版本号
  const parsedArgs = parseSigningCliArgs(["--mode", "signing-gate", "--tag", "v1.0.0-rc.1", "--platform", "Windows"]);
  assert.equal(parsedArgs.mode, "signing-gate");
  assert.equal(parsedArgs.tag, "v1.0.0-rc.1");
  assert.equal(parsedArgs.platform, "Windows");

  const desktopPkg = JSON.parse(fs.readFileSync(path.join(desktopRoot, "package.json"), "utf8"));
  const rcStatic = runReleaseSigningVerification({
    repoRoot,
    mode: "static",
    tag: `v${desktopPkg.version}-rc.1`
  });
  assert.equal(rcStatic.ok, true);
  assert.equal(rcStatic.version, desktopPkg.version);

  assert.throws(
    () => runReleaseSigningVerification({ repoRoot, mode: "static", tag: "v99.99.99-rc.1" }),
    /不匹配/
  );
  assert.throws(
    () =>
      runReleaseSigningVerification({
        repoRoot,
        mode: "signing-gate",
        tag: "v1.0.0",
        platform: "win32",
        env: {}
      }),
    /WIN_CSC_LINK/
  );
});

test("仓库仅有 prerelease 时 stable 返回无更新而非 404，beta 通过 API 检出最新 rc/beta", async (t) => {
  const workDir = makeTempDir(t, "equaxis-channel-api-");
  const rcBytes = Buffer.from("equaxis-v1.5.0-rc1-installer", "utf8");
  const rcSha512 = crypto.createHash("sha512").update(rcBytes).digest("base64");
  const rcSha256 = crypto.createHash("sha256").update(rcBytes).digest("hex");
  const rcArtifact = "Equaxis-Desktop-1.5.0-rc.1-win-x64-setup.exe";
  const rcYaml = buildUpdateYaml({
    version: "1.5.0-rc.1",
    files: [{ url: rcArtifact, sha512: rcSha512, size: rcBytes.byteLength }]
  });
  const rcSums = `${rcSha256}  ${rcArtifact}\n`;

  const prereleaseOnlyFetch = async (url) => {
    if (url.endsWith("/releases/latest/download/latest.yml")) {
      return createMockResponse({ status: 404, body: "Not Found" });
    }
    if (url === "https://api.github.com/repos/6Riemann9/equaxis-agent/releases/latest") {
      return createMockResponse({ status: 404, body: '{"message":"Not Found"}' });
    }
    if (url === "https://api.github.com/repos/6Riemann9/equaxis-agent/releases?per_page=10") {
      return createMockResponse({
        status: 200,
        body: JSON.stringify([
          { tag_name: "v1.5.0-rc.1", prerelease: true, draft: false },
          { tag_name: "v1.5.0-beta.2", prerelease: true, draft: false }
        ])
      });
    }
    if (url.endsWith("/releases/download/v1.5.0-rc.1/beta.yml")) {
      return createMockResponse({ status: 404, body: "Not Found" });
    }
    if (url.endsWith("/releases/download/v1.5.0-rc.1/latest.yml")) {
      return createMockResponse({ status: 200, body: rcYaml });
    }
    if (url.endsWith("/releases/download/v1.5.0-rc.1/SHA256SUMS.txt")) {
      return createMockResponse({ status: 200, body: rcSums });
    }
    return createMockResponse({ status: 404, body: "Not Found" });
  };

  // 1) stable 通道仅有 prerelease 时不得 404 崩溃，应优雅报告已是最新
  const stableUpdater = new EquaxisAutoUpdater({
    currentVersion: "1.5.0-rc.1",
    channel: "stable",
    platform: "win32",
    arch: "x64",
    downloadDir: path.join(workDir, "dl-stable"),
    resolveHostImpl: publicDnsResolver,
    fetchImpl: prereleaseOnlyFetch
  });
  const stableRes = await stableUpdater.checkForUpdates();
  assert.equal(stableRes.updateAvailable, false);
  assert.equal(stableUpdater.getState().status, "up-to-date");

  // 2) beta 通道从 /releases?per_page=10 选取更高 rc 版本并回退拉取 latest.yml
  const betaUpdater = new EquaxisAutoUpdater({
    currentVersion: "1.4.0",
    channel: "beta",
    platform: "win32",
    arch: "x64",
    downloadDir: path.join(workDir, "dl-beta"),
    resolveHostImpl: publicDnsResolver,
    fetchImpl: prereleaseOnlyFetch
  });
  const betaRes = await betaUpdater.checkForUpdates();
  assert.equal(betaRes.updateAvailable, true);
  assert.equal(betaRes.latestVersion, "1.5.0-rc.1");
  assert.equal(betaRes.expectedSha256Hex, rcSha256);
});

async function compileUpdaterSecurityModules() {
  const outDir = path.join(tmpBuildDir, "sig-suite");
  fs.mkdirSync(outDir, { recursive: true });
  await build({
    entryPoints: [
      path.join(desktopRoot, "src", "main", "updater-signature.ts"),
      path.join(desktopRoot, "src", "main", "updater-installer.ts")
    ],
    outdir: outDir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    splitting: false,
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["electron"],
    logLevel: "silent"
  });
  const sigMod = await import(pathToFileURL(path.join(outDir, "updater-signature.mjs")).href);
  const instMod = await import(pathToFileURL(path.join(outDir, "updater-installer.mjs")).href);
  return { ...sigMod, ...instMod };
}

test("M13-6: verifySha256SumsSignature 支持 Ed25519 / Minisign 验签并拦截单字节篡改与错误密钥", async () => {
  const { verifySha256SumsSignature } = await compileUpdaterSecurityModules();
  const sumsContent = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  Equaxis-Desktop-1.5.0-win-x64-setup.exe\n";
  const sumsBuf = Buffer.from(sumsContent, "utf8");

  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const { publicKey: wrongPublicKey } = crypto.generateKeyPairSync("ed25519");
  const pemPub = publicKey.export({ type: "spki", format: "pem" }).toString("utf8");
  const wrongPemPub = wrongPublicKey.export({ type: "spki", format: "pem" }).toString("utf8");
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const rawPub32 = spkiDer.subarray(spkiDer.byteLength - 32);

  // 1) 标准 Ed25519 PEM 与 32 字节裸公钥均应校验通过
  const sigBase64 = crypto.sign(null, sumsBuf, privateKey).toString("base64");
  assert.deepEqual(
    verifySha256SumsSignature({ sumsBytes: sumsBuf, signatureText: sigBase64, publicKey: pemPub }),
    { ok: true, format: "ed25519" }
  );
  assert.deepEqual(
    verifySha256SumsSignature({ sumsBytes: sumsContent, signatureText: sigBase64, publicKey: rawPub32 }),
    { ok: true, format: "ed25519" }
  );

  // 单字节篡改或错误公钥必须抛出 ERR_SIGNATURE_MISMATCH
  const tamperedBuf = Buffer.from(sumsBuf);
  tamperedBuf[0] = tamperedBuf[0] === 0x61 ? 0x62 : 0x61;
  assert.throws(
    () => verifySha256SumsSignature({ sumsBytes: tamperedBuf, signatureText: sigBase64, publicKey: pemPub }),
    (err) => err?.code === "ERR_SIGNATURE_MISMATCH"
  );
  assert.throws(
    () => verifySha256SumsSignature({ sumsBytes: sumsBuf, signatureText: sigBase64, publicKey: wrongPemPub }),
    (err) => err?.code === "ERR_SIGNATURE_MISMATCH"
  );

  // 2) Minisign "ED" (BLAKE2b-512 prehash + trusted comment + KeyID) 校验与防篡改
  const keyId = Buffer.from("0102030405060708", "hex");
  const minisignPubText = [
    "untrusted comment: minisign public key 0807060504030201",
    Buffer.concat([Buffer.from("Ed", "ascii"), keyId, rawPub32]).toString("base64")
  ].join("\n");
  const prehashed = crypto.createHash("blake2b512").update(sumsBuf).digest();
  const mainSig = crypto.sign(null, prehashed, privateKey);
  const trustedComment = "timestamp:1760000000\tfile:SHA256SUMS.txt";
  const globalSig = crypto.sign(null, Buffer.concat([mainSig, Buffer.from(trustedComment, "utf8")]), privateKey);
  const minisigText = [
    "untrusted comment: signature from equaxis release key",
    Buffer.concat([Buffer.from("ED", "ascii"), keyId, mainSig]).toString("base64"),
    `trusted comment: ${trustedComment}`,
    globalSig.toString("base64")
  ].join("\n");

  assert.deepEqual(
    verifySha256SumsSignature({ sumsBytes: sumsBuf, signatureText: minisigText, publicKey: minisignPubText }),
    { ok: true, format: "minisign" }
  );

  // KeyID 不匹配或篡改 trusted comment 均应拒绝
  const mismatchKeyPubText = [
    "untrusted comment: wrong keyid",
    Buffer.concat([Buffer.from("Ed", "ascii"), Buffer.from("ffffffffffffffff", "hex"), rawPub32]).toString("base64")
  ].join("\n");
  assert.throws(
    () => verifySha256SumsSignature({ sumsBytes: sumsBuf, signatureText: minisigText, publicKey: mismatchKeyPubText }),
    (err) => err?.code === "ERR_SIGNATURE_MISMATCH"
  );
  assert.throws(
    () =>
      verifySha256SumsSignature({
        sumsBytes: sumsBuf,
        signatureText: minisigText.replace("1760000000", "1760000001"),
        publicKey: minisignPubText
      }),
    (err) => err?.code === "ERR_SIGNATURE_MISMATCH"
  );
});

test("M13-6: verifyInstallerCodeSignature 校验证书身份且 executeStagedUpdateInstall 拒签时绝不拉起安装器", async (t) => {
  const { verifyInstallerCodeSignature, executeStagedUpdateInstall } = await compileUpdaterSecurityModules();
  const workDir = makeTempDir(t, "equaxis-sig-exec-");
  const dlDir = path.join(workDir, "updates");
  fs.mkdirSync(dlDir, { recursive: true });
  const installerPath = path.join(dlDir, "Equaxis-Desktop-1.5.0-win-x64-setup.exe");
  const bytes = Buffer.from("MZ-fake-signed-installer-payload", "utf8");
  fs.writeFileSync(installerPath, bytes);
  const sha256Hex = crypto.createHash("sha256").update(bytes).digest("hex");
  const sha512Base64 = crypto.createHash("sha512").update(bytes).digest("base64");

  // 1) 未开启策略时保持向后兼容跳过
  assert.deepEqual(
    verifyInstallerCodeSignature({ filePath: installerPath, platform: "win32" }),
    { verified: false, skipped: true, reason: "policy-not-enforced" }
  );

  // 2) Windows Valid + 指纹匹配通过；NotSigned 或指纹不一致抛出 ERR_SIGNATURE_MISMATCH
  const winPass = verifyInstallerCodeSignature({
    filePath: installerPath,
    platform: "win32",
    policy: {
      requireCodeSignature: true,
      expectedWindowsThumbprints: ["ab cd ef 12 34 56 78 90"],
      expectedWindowsSubjectContains: ["CN=Equaxis Labs"],
      execFileImpl: (_cmd, _args, env) => {
        assert.equal(env?.EQUAXIS_VERIFY_TARGET, installerPath);
        return {
          status: 0,
          stdout: JSON.stringify({
            Status: "Valid",
            Subject: "CN=Equaxis Labs, O=Equaxis, C=US",
            Thumbprint: "ABCDEF1234567890"
          }),
          stderr: ""
        };
      }
    }
  });
  assert.equal(winPass.verified, true);
  assert.equal(winPass.thumbprint, "ABCDEF1234567890");

  assert.throws(
    () =>
      verifyInstallerCodeSignature({
        filePath: installerPath,
        platform: "win32",
        policy: {
          requireCodeSignature: true,
          expectedWindowsThumbprints: ["0000000000000000"],
          execFileImpl: () => ({
            status: 0,
            stdout: JSON.stringify({ Status: "Valid", Subject: "CN=Other", Thumbprint: "ABCDEF1234567890" }),
            stderr: ""
          })
        }
      }),
    (err) => err?.code === "ERR_SIGNATURE_MISMATCH"
  );

  // 3) macOS codesign 验证 TeamIdentifier 匹配与拒签
  const macPass = verifyInstallerCodeSignature({
    filePath: "/tmp/Equaxis-1.5.0.dmg",
    platform: "darwin",
    policy: {
      requireCodeSignature: true,
      expectedMacTeamIds: ["TEAM998877"],
      execFileImpl: (_cmd, args) => {
        if (args[0] === "--verify") return { status: 0, stdout: "", stderr: "valid on disk" };
        return {
          status: 0,
          stdout: "",
          stderr: "Authority=Developer ID Application: Equaxis (TEAM998877)\nTeamIdentifier=TEAM998877\n"
        };
      }
    }
  });
  assert.equal(macPass.verified, true);
  assert.equal(macPass.teamId, "TEAM998877");

  assert.throws(
    () =>
      verifyInstallerCodeSignature({
        filePath: "/tmp/Equaxis-1.5.0.dmg",
        platform: "darwin",
        policy: {
          requireCodeSignature: true,
          expectedMacTeamIds: ["TEAM998877"],
          execFileImpl: (_cmd, args) =>
            args[0] === "--verify"
              ? { status: 0, stdout: "", stderr: "" }
              : { status: 0, stdout: "", stderr: "TeamIdentifier=EVILTEAM00\n" }
        }
      }),
    (err) => err?.code === "ERR_SIGNATURE_MISMATCH"
  );

  // 4) executeStagedUpdateInstall 验签失败时 spawnImpl 必须 0 次调用且不触发 onQuitApp
  let spawnCalls = 0;
  let quitCalls = 0;
  assert.throws(
    () =>
      executeStagedUpdateInstall({
        record: {
          version: "1.5.0",
          channel: "stable",
          filePath: installerPath,
          byteLength: bytes.byteLength,
          sha256Hex,
          sha512Base64
        },
        downloadDir: dlDir,
        deps: {
          platform: "win32",
          spawnImpl: () => {
            spawnCalls += 1;
            return {};
          },
          onQuitApp: () => {
            quitCalls += 1;
          },
          signaturePolicy: {
            requireCodeSignature: true,
            execFileImpl: () => ({
              status: 0,
              stdout: JSON.stringify({ Status: "NotSigned", Subject: "", Thumbprint: "" }),
              stderr: ""
            })
          }
        }
      }),
    (err) => err?.code === "ERR_SIGNATURE_MISMATCH"
  );
  assert.equal(spawnCalls, 0);
  assert.equal(quitCalls, 0);
});

test("B-P1-6: macOS .zip 通过 ditto 解压内部 .app 验签并校验 TeamIdentifier（含安装脚本防窜改）", async (t) => {
  const { verifyInstallerCodeSignature, buildInstallCommandPlan } = await compileUpdaterSecurityModules();
  const workDir = makeTempDir(t, "equaxis-mac-zip-sig-");
  const zipPath = path.join(workDir, "Equaxis-Desktop-1.5.0-mac-universal.zip");
  fs.writeFileSync(zipPath, Buffer.from("PK\x03\x04mock-zip"), "utf8");

  // 1) .zip 正常解压出 .app 并核验 codesign + TeamIdentifier
  const observedCmds = [];
  let createdExtractDir = "";
  const zipOk = verifyInstallerCodeSignature({
    filePath: zipPath,
    platform: "darwin",
    policy: {
      requireCodeSignature: true,
      expectedMacTeamIds: ["TEAM998877"],
      execFileImpl: (cmd, args) => {
        observedCmds.push({ cmd, args: [...args] });
        if (cmd === "ditto") {
          createdExtractDir = args[3];
          fs.mkdirSync(path.join(createdExtractDir, "Equaxis.app", "Contents"), { recursive: true });
          return { status: 0, stdout: "", stderr: "" };
        }
        if (cmd === "codesign" && args[0] === "--verify") {
          assert.ok(args[4].endsWith("Equaxis.app"), "codesign 必须针对解压后的 .app 目录而非 .zip 本身");
          return { status: 0, stdout: "", stderr: "valid on disk" };
        }
        return {
          status: 0,
          stdout: "",
          stderr: "Authority=Developer ID Application: Equaxis (TEAM998877)\nTeamIdentifier=TEAM998877\n"
        };
      }
    }
  });
  assert.equal(zipOk.verified, true);
  assert.equal(zipOk.teamId, "TEAM998877");
  assert.equal(observedCmds[0].cmd, "ditto");
  assert.equal(fs.existsSync(createdExtractDir), false, "临时解压目录应在 finally 中删除");

  // 2) .zip 内无 .app 时抛出 ERR_SIGNATURE_MISMATCH 且清理临时目录
  let emptyExtractDir = "";
  assert.throws(
    () =>
      verifyInstallerCodeSignature({
        filePath: zipPath,
        platform: "darwin",
        policy: {
          requireCodeSignature: true,
          execFileImpl: (cmd, args) => {
            if (cmd === "ditto") {
              emptyExtractDir = args[3];
              return { status: 0, stdout: "", stderr: "" };
            }
            return { status: 0, stdout: "", stderr: "" };
          }
        }
      }),
    (err) => err?.code === "ERR_SIGNATURE_MISMATCH"
  );
  assert.equal(fs.existsSync(emptyExtractDir), false);

  // 3) buildInstallCommandPlan 携带 expectedMacTeamIds 时生成 TeamIdentifier shell 校验
  const plan = buildInstallCommandPlan({
    filePath: zipPath,
    platform: "darwin",
    currentAppPath: "/Applications/Equaxis.app/Contents/MacOS/Equaxis",
    tempDir: workDir,
    requireMacCodesignVerify: true,
    expectedMacTeamIds: ["TEAM998877", "TEAM222222"]
  });
  const scriptContent = fs.readFileSync(plan.scriptPath, "utf8");
  assert.match(scriptContent, /codesign --verify --deep --strict "\$SRC_APP"/);
  assert.match(scriptContent, /TeamIdentifier=/);
  assert.match(scriptContent, /case "\$TEAM_ID" in TEAM998877\|TEAM222222\)/);

  // 4) 非法 expectedMacTeamIds（含 shell 元字符）拒绝生成安装脚本
  assert.throws(
    () =>
      buildInstallCommandPlan({
        filePath: zipPath,
        platform: "darwin",
        currentAppPath: "/Applications/Equaxis.app/Contents/MacOS/Equaxis",
        tempDir: workDir,
        expectedMacTeamIds: ["TEAM;rm -rf /"]
      }),
    (err) => err?.code === "ERR_SIGNATURE_MISMATCH"
  );
});

test("B-P2-2: 差分 200 OK 整包单次缓存复用且非安全差分失败自动降级全量校验", async (t) => {
  const workDir = makeTempDir(t, "equaxis-bp22-delta-");
  const blkSize = 2048;
  const b0New = Buffer.alloc(blkSize, 0x11);
  const b1Shared = Buffer.alloc(blkSize, 0x22);
  const b2New = Buffer.alloc(blkSize, 0x33);
  const b0Old = Buffer.alloc(blkSize, 0x99);
  const b2Old = Buffer.alloc(blkSize, 0x88);
  const oldBytes = Buffer.concat([b0Old, b1Shared, b2Old]);
  const newBytes = Buffer.concat([b0New, b1Shared, b2New]);

  const blockmapJson = {
    version: "2",
    files: [
      {
        name: "Equaxis-Desktop-1.5.0-win-x64-setup.exe",
        offset: 0,
        sizes: [blkSize, blkSize, blkSize],
        checksums: [
          computeBlockChecksum(b0New),
          computeBlockChecksum(b1Shared),
          computeBlockChecksum(b2New)
        ]
      }
    ]
  };
  const gzippedBlockmap = zlib.gzipSync(Buffer.from(JSON.stringify(blockmapJson), "utf8"));
  const parsedBlockmap = parseBlockmap(gzippedBlockmap);
  const newSha512 = crypto.createHash("sha512").update(newBytes).digest("base64");
  const newSha256 = crypto.createHash("sha256").update(newBytes).digest("hex");

  // 1) 服务端忽略 Range 返回 200 整包时：多段缺失 Range 只发 1 次 fetch 并正确组装整包
  let artifactFetchCount = 0;
  const deltaRes = await applyDifferentialUpdate({
    baseBytes: oldBytes,
    blockmapEntry: parsedBlockmap.files[0],
    artifactUrl: "https://github.com/6Riemann9/equaxis-agent/releases/download/v1.5.0/Equaxis-Desktop-1.5.0-win-x64-setup.exe",
    expectedSha256Hex: newSha256,
    expectedSha512Base64: newSha512,
    expectedSize: newBytes.byteLength,
    resolveHostImpl: publicDnsResolver,
    fetchImpl: async () => {
      artifactFetchCount += 1;
      return createMockResponse({ status: 200, body: newBytes });
    }
  });
  assert.equal(artifactFetchCount, 1, "200 OK 整包应在多个缺失 Range 间缓存复用，避免重复整包下载");
  assert.equal(Buffer.compare(deltaRes.bytes, newBytes), 0);

  // 2) blockmap 拉取失败（404）时自动降级走全量下载并通过完整摘要校验
  const baseFilePath = path.join(workDir, "Equaxis-Desktop-1.0.0-win-x64-setup.exe");
  fs.writeFileSync(baseFilePath, oldBytes);
  const latestYml = buildUpdateYaml({
    version: "1.5.0",
    files: [
      {
        url: "Equaxis-Desktop-1.5.0-win-x64-setup.exe",
        sha512: newSha512,
        size: newBytes.byteLength,
        blockMapSize: gzippedBlockmap.byteLength
      }
    ]
  });
  const sumsText = `${newSha256}  Equaxis-Desktop-1.5.0-win-x64-setup.exe\n`;
  let fullDownloads = 0;
  const updater = new EquaxisAutoUpdater({
    currentVersion: "1.0.0",
    channel: "stable",
    platform: "win32",
    arch: "x64",
    downloadDir: path.join(workDir, "downloads"),
    resolveHostImpl: publicDnsResolver,
    fetchImpl: async (url, init) => {
      if (url.endsWith("/latest.yml")) return createMockResponse({ status: 200, body: latestYml });
      if (url.endsWith("/SHA256SUMS.txt")) return createMockResponse({ status: 200, body: sumsText });
      if (url.endsWith(".blockmap")) return createMockResponse({ status: 404, body: "missing" });
      if (url.endsWith("/Equaxis-Desktop-1.5.0-win-x64-setup.exe")) {
        assert.equal(init?.headers?.Range, undefined, "降级全量下载不应带 Range 头");
        fullDownloads += 1;
        return createMockResponse({ status: 200, body: newBytes });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }
  });
  const checkRes = await updater.checkForUpdates();
  assert.equal(checkRes.updateAvailable, true);
  const staged = await updater.downloadAndVerifyUpdate(checkRes, { baseFilePath });
  assert.equal(staged.differentialUsed, false);
  assert.equal(fullDownloads, 1);
  assert.equal(Buffer.compare(fs.readFileSync(staged.filePath), newBytes), 0);

  // 3) 若 blockmap URL 来自非可信源触发 ERR_UNTRUSTED_ORIGIN，绝不允许降级绕过
  const untrustedUpdater = new EquaxisAutoUpdater({
    currentVersion: "1.0.0",
    channel: "stable",
    platform: "win32",
    arch: "x64",
    downloadDir: path.join(workDir, "dl-untrusted"),
    resolveHostImpl: publicDnsResolver,
    fetchImpl: async () => createMockResponse({ status: 200, body: newBytes })
  });
  await assert.rejects(
    () =>
      untrustedUpdater.downloadAndVerifyUpdate(
        {
          ...checkRes,
          blockmapUrl: "https://evil.example.net/payload.blockmap"
        },
        { baseFilePath }
      ),
    (err) => err?.code === "ERR_UNTRUSTED_ORIGIN"
  );
});

test("resolveDefaultUpdaterSignaturePolicy 在生产打包态默认强制 OS 签名校验并支持 env 约束与显式降级", () => {
  // 生产打包态默认要求签名校验
  const prodDefault = resolveDefaultUpdaterSignaturePolicy({ isPackaged: true, env: {} });
  assert.equal(prodDefault.requireCodeSignature, true);
  assert.equal(prodDefault.expectedWindowsThumbprints, undefined);
  assert.equal(prodDefault.expectedMacTeamIds, undefined);

  // 开发态默认不阻断本地调试，但配置了证书指纹/Team ID/显式要求时必须自动启用
  assert.equal(
    resolveDefaultUpdaterSignaturePolicy({ isPackaged: false, env: {} }).requireCodeSignature,
    false
  );
  const pinnedDev = resolveDefaultUpdaterSignaturePolicy({
    isPackaged: false,
    env: {
      EQUAXIS_UPDATE_WIN_THUMBPRINTS: " AABBCC , DDEEFF ",
      EQUAXIS_UPDATE_WIN_SUBJECTS: "CN=Equaxis",
      EQUAXIS_UPDATE_MAC_TEAM_IDS: "TEAM123456"
    }
  });
  assert.equal(pinnedDev.requireCodeSignature, true);
  assert.deepEqual(pinnedDev.expectedWindowsThumbprints, ["AABBCC", "DDEEFF"]);
  assert.deepEqual(pinnedDev.expectedWindowsSubjectContains, ["CN=Equaxis"]);
  assert.deepEqual(pinnedDev.expectedMacTeamIds, ["TEAM123456"]);

  // 仅当显式设置 EQUAXIS_UPDATE_ALLOW_UNSIGNED=1 时允许跳过签名校验
  const explicitOverride = resolveDefaultUpdaterSignaturePolicy({
    isPackaged: true,
    env: { EQUAXIS_UPDATE_ALLOW_UNSIGNED: "1" }
  });
  assert.equal(explicitOverride.requireCodeSignature, false);
});
