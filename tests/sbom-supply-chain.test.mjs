import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assertTriManifestVersionAlignment,
  buildCargoPurl,
  buildNpmPurl,
  generateSbomDocument,
  parseNpmLockfile,
  scanSbomForLeaks,
  verifySbomFile
} from "../scripts/generate-sbom.mjs";
import {
  runReleaseSigningVerification,
  verifyReleaseArtifactsDirectory
} from "../desktop/scripts/verify-release-signing.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const sbomScript = path.join(repoRoot, "scripts", "generate-sbom.mjs");

function makeTempDir(t, prefix = "equaxis-sbom-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  });
  return dir;
}

function copyManifestFixtureRepo(targetDir) {
  fs.mkdirSync(path.join(targetDir, "desktop"), { recursive: true });
  fs.mkdirSync(path.join(targetDir, "crates", "equaxis-native"), { recursive: true });
  for (const rel of [
    "package.json",
    "package-lock.json",
    path.join("desktop", "package.json"),
    path.join("desktop", "package-lock.json"),
    path.join("crates", "equaxis-native", "Cargo.toml"),
    path.join("crates", "equaxis-native", "Cargo.lock")
  ]) {
    fs.copyFileSync(path.join(repoRoot, rel), path.join(targetDir, rel));
  }
}

test("buildNpmPurl and buildCargoPurl encode scoped and standard packages per purl-spec", () => {
  assert.equal(buildNpmPurl("acorn", "8.17.0"), "pkg:npm/acorn@8.17.0");
  assert.equal(
    buildNpmPurl("@earendil-works/pi-coding-agent", "1.3.0"),
    "pkg:npm/%40earendil-works/pi-coding-agent@1.3.0"
  );
  assert.equal(buildNpmPurl("@equaxis/desktop", "1.0.0"), "pkg:npm/%40equaxis/desktop@1.0.0");
  assert.equal(buildCargoPurl("equaxis-native", "1.0.0"), "pkg:cargo/equaxis-native@1.0.0");
  assert.equal(buildCargoPurl("serde_json", "1.0.154"), "pkg:cargo/serde_json@1.0.154");
});

test("generate-sbom.mjs deterministically generates valid CycloneDX 1.5 npm and desktop SBOMs without leaks", (t) => {
  const outDirA = makeTempDir(t, "equaxis-sbom-a-");
  const outDirB = makeTempDir(t, "equaxis-sbom-b-");

  const stdoutA = execFileSync(
    process.execPath,
    [sbomScript, "--target", "all", "--out-dir", outDirA, "--json"],
    { cwd: repoRoot, encoding: "utf8" }
  );
  const stdoutB = execFileSync(
    process.execPath,
    [sbomScript, "--target", "all", "--out-dir", outDirB, "--json"],
    { cwd: repoRoot, encoding: "utf8" }
  );

  const reportA = JSON.parse(stdoutA);
  const reportB = JSON.parse(stdoutB);
  assert.equal(reportA.ok, true);
  assert.equal(reportA.files.length, 2);
  assert.deepEqual(
    reportA.files.map((f) => ({ fileName: f.fileName, sha256: f.sha256, serialNumber: f.serialNumber })),
    reportB.files.map((f) => ({ fileName: f.fileName, sha256: f.sha256, serialNumber: f.serialNumber })),
    "SBOM generation must be byte-for-byte deterministic across runs"
  );

  const version = reportA.version;
  const npmFileA = path.join(outDirA, `equaxis-agent-${version}.cdx.json`);
  const npmFileB = path.join(outDirB, `equaxis-agent-${version}.cdx.json`);
  const desktopFileA = path.join(outDirA, `equaxis-desktop-${version}.cdx.json`);
  const desktopFileB = path.join(outDirB, `equaxis-desktop-${version}.cdx.json`);

  const npmText = fs.readFileSync(npmFileA, "utf8");
  const desktopText = fs.readFileSync(desktopFileA, "utf8");
  assert.equal(npmText, fs.readFileSync(npmFileB, "utf8"));
  assert.equal(desktopText, fs.readFileSync(desktopFileB, "utf8"));

  // 无宿主机绝对路径或敏感目录泄漏（边界精确匹配，避免 Linux os.tmpdir()="/tmp" 误匹配 pkg:npm/tmp@x.y.z）
  const escapeRegExp = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const hostHints = [repoRoot, os.homedir(), os.tmpdir(), outDirA, outDirB].filter(Boolean);
  const containsHostPath = (text, candidatePath) => {
    const variants = [...new Set([candidatePath, candidatePath.replaceAll("\\", "/")])];
    return variants.some((variant) => {
      if (!variant || variant === "/") return false;
      const re = new RegExp(`(?:^|[\\s"'=])${escapeRegExp(variant)}(?:[/\\\\"']|$)`);
      return re.test(text);
    });
  };
  for (const text of [npmText, desktopText]) {
    for (const hint of hostHints) {
      assert.equal(containsHostPath(text, hint), false, `SBOM must not leak host path: ${hint}`);
    }
  }

  const npmBom = JSON.parse(npmText);
  const desktopBom = JSON.parse(desktopText);

  // CycloneDX 1.5 核心结构校验
  for (const bom of [npmBom, desktopBom]) {
    assert.equal(bom.bomFormat, "CycloneDX");
    assert.equal(bom.specVersion, "1.5");
    assert.match(bom.serialNumber, /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(bom.version, 1);
    assert.equal(bom.metadata.component.version, version);
    assert.ok(Array.isArray(bom.components) && bom.components.length > 0);
    assert.ok(Array.isArray(bom.dependencies) && bom.dependencies.length > 0);
    scanSbomForLeaks(bom);
  }

  // npm SBOM 校验
  assert.equal(npmBom.metadata.component.name, "equaxis-agent");
  assert.equal(npmBom.metadata.component.purl, `pkg:npm/equaxis-agent@${version}`);
  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const piVersion = rootPkg.dependencies?.["@earendil-works/pi-coding-agent"];
  assert.ok(piVersion, "package.json must declare @earendil-works/pi-coding-agent");
  assert.ok(
    npmBom.components.some((c) => c.purl === `pkg:npm/%40earendil-works/pi-coding-agent@${piVersion}`),
    "npm SBOM must include scoped dependency @earendil-works/pi-coding-agent"
  );
  assert.ok(
    npmBom.components.some((c) => c.purl.startsWith("pkg:npm/acorn@")),
    "npm SBOM must include acorn"
  );

  // desktop 聚合 SBOM 校验：同时涵盖 desktop npm + embedded runtime npm + Cargo crates
  assert.equal(desktopBom.metadata.component.name, "@equaxis/desktop");
  assert.equal(desktopBom.metadata.component.purl, `pkg:npm/%40equaxis/desktop@${version}`);
  const desktopPurls = new Set(desktopBom.components.map((c) => c.purl));
  assert.ok(desktopPurls.has(`pkg:npm/equaxis-agent@${version}`), "desktop SBOM must include embedded equaxis-agent");
  assert.ok(desktopPurls.has(`pkg:cargo/equaxis-native@${version}`), "desktop SBOM must include equaxis-native crate");
  assert.ok(
    [...desktopPurls].some((p) => p.startsWith("pkg:npm/electron@")),
    "desktop SBOM must include electron"
  );
  assert.ok(
    [...desktopPurls].some((p) => p.startsWith("pkg:cargo/portable-pty@")),
    "desktop SBOM must include Rust dependency portable-pty"
  );
  assert.ok(
    desktopPurls.has("pkg:cargo/bitflags@1.3.2") && desktopPurls.has("pkg:cargo/bitflags@2.13.2"),
    "desktop SBOM must preserve multi-version Cargo crates without bom-ref collision"
  );

  // 分发边界校核：desktop SBOM 标记 devDependencies (equaxis:npm:dev=true)，同时保留纯生产 npm-runtime 依赖树
  const desktopBuilderComp = desktopBom.components.find((c) => c.name === "electron-builder");
  assert.ok(desktopBuilderComp, "desktop SBOM should record build tooling with dev marker");
  assert.equal(
    desktopBuilderComp.properties?.some((p) => p.name === "equaxis:npm:dev" && p.value === "true"),
    true,
    "electron-builder must be tagged with equaxis:npm:dev=true"
  );
  const piRuntimeComp = desktopBom.components.find((c) => c.name === "@earendil-works/pi-coding-agent");
  assert.ok(piRuntimeComp, "desktop SBOM must include bundled @earendil-works/pi-coding-agent");
  assert.equal(
    piRuntimeComp.properties?.some((p) => p.name === "equaxis:origin" && p.value.includes("npm-runtime")),
    true,
    "runtime agent dependency must carry npm-runtime origin"
  );
  assert.equal(
    piRuntimeComp.properties?.some((p) => p.name === "equaxis:npm:dev"),
    false,
    "runtime agent dependency must not be marked dev-only"
  );

  // --verify CLI 对合法 SBOM 返回 OK
  for (const file of [npmFileA, desktopFileA]) {
    const verifyStdout = execFileSync(
      process.execPath,
      [sbomScript, "--verify", file, "--json"],
      { cwd: repoRoot, encoding: "utf8" }
    );
    const verifyRes = JSON.parse(verifyStdout);
    assert.equal(verifyRes.ok, true);
    assert.equal(verifyRes.version, version);
  }
});

test("generate-sbom.mjs --verify intercepts tampered hashes, versions, dangling refs, and path leaks", (t) => {
  const outDir = makeTempDir(t, "equaxis-sbom-tamper-");
  execFileSync(
    process.execPath,
    [sbomScript, "--target", "all", "--out-dir", outDir],
    { cwd: repoRoot, encoding: "utf8" }
  );

  const version = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")).version;
  const npmFile = path.join(outDir, `equaxis-agent-${version}.cdx.json`);
  const originalBom = JSON.parse(fs.readFileSync(npmFile, "utf8"));

  // 1. 篡改组件摘要
  const tamperedHashPath = path.join(outDir, "tampered-hash.cdx.json");
  const tamperedHashBom = structuredClone(originalBom);
  const compWithHash = tamperedHashBom.components.find((c) => Array.isArray(c.hashes) && c.hashes.length > 0);
  assert.ok(compWithHash);
  const oldHex = compWithHash.hashes[0].content;
  compWithHash.hashes[0].content = (oldHex[0] === "0" ? "1" : "0") + oldHex.slice(1);
  fs.writeFileSync(tamperedHashPath, JSON.stringify(tamperedHashBom, null, 2));
  assert.throws(
    () =>
      execFileSync(process.execPath, [sbomScript, "--verify", tamperedHashPath], {
        cwd: repoRoot,
        stdio: "pipe"
      }),
    (err) => err?.status !== 0
  );

  // 2. 篡改组件版本号与 purl
  const tamperedVerPath = path.join(outDir, "tampered-ver.cdx.json");
  const tamperedVerBom = structuredClone(originalBom);
  tamperedVerBom.metadata.component.version = "9.9.9";
  fs.writeFileSync(tamperedVerPath, JSON.stringify(tamperedVerBom, null, 2));
  assert.throws(
    () => verifySbomFile({ filePath: tamperedVerPath, repoRoot }),
    /不匹配/
  );

  // 3. 篡改依赖图引入悬空引用
  const tamperedDepsPath = path.join(outDir, "tampered-deps.cdx.json");
  const tamperedDepsBom = structuredClone(originalBom);
  tamperedDepsBom.dependencies[0].dependsOn.push("pkg:npm/evil-ghost-pkg@0.0.1");
  fs.writeFileSync(tamperedDepsPath, JSON.stringify(tamperedDepsBom, null, 2));
  assert.throws(
    () => verifySbomFile({ filePath: tamperedDepsPath, repoRoot }),
    /未知 bom-ref/
  );

  // 4. 注入本机绝对路径或凭据必须触发泄漏拦截
  const leakBom = structuredClone(originalBom);
  leakBom.components[0].description = "built from C:\\Users\\developer\\secret-workspace";
  assert.throws(() => scanSbomForLeaks(leakBom), /绝对路径泄漏拦截/);

  const posixLeakBom = structuredClone(originalBom);
  posixLeakBom.components[0].description = "loaded from /home/runner/work/secret/.env";
  assert.throws(() => scanSbomForLeaks(posixLeakBom), /绝对路径泄漏拦截/);
});

test("generate-sbom enforces tri-manifest and lockfile version alignment", (t) => {
  const fixtureRepo = makeTempDir(t, "equaxis-sbom-align-");
  copyManifestFixtureRepo(fixtureRepo);
  const expectedVersion = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")).version;

  // 未篡改前对齐校验通过
  assert.equal(assertTriManifestVersionAlignment(fixtureRepo).version, expectedVersion);

  // 修改 Cargo.toml 版本制造漂移
  const cargoTomlPath = path.join(fixtureRepo, "crates", "equaxis-native", "Cargo.toml");
  const originalCargo = fs.readFileSync(cargoTomlPath, "utf8");
  fs.writeFileSync(cargoTomlPath, originalCargo.replace(/^version\s*=\s*"[^"]+"/m, 'version = "99.0.1"'));
  assert.throws(
    () => generateSbomDocument({ repoRoot: fixtureRepo, target: "npm" }),
    /三端清单版本未对齐/
  );

  // 还原 Cargo.toml 后验证 lockfile 版本不一致拦截
  fs.writeFileSync(cargoTomlPath, originalCargo);
  const rootPkg = JSON.parse(fs.readFileSync(path.join(fixtureRepo, "package.json"), "utf8"));
  const rootLock = JSON.parse(fs.readFileSync(path.join(fixtureRepo, "package-lock.json"), "utf8"));
  rootLock.packages[""].version = "0.9.9";
  assert.throws(
    () => parseNpmLockfile(rootLock, rootPkg),
    /版本不一致/
  );
});

test("verify-release-signing --mode release requires CycloneDX SBOMs in SHA256SUMS.txt and intercepts SBOM tampering", (t) => {
  const releaseDir = makeTempDir(t, "equaxis-release-sbom-");
  const version = JSON.parse(fs.readFileSync(path.join(repoRoot, "desktop", "package.json"), "utf8")).version;

  const buildUpdateYaml = (files) => {
    const lines = [`version: ${version}`, "files:"];
    for (const f of files) {
      lines.push(`  - url: ${f.url}`);
      lines.push(`    sha512: ${f.sha512}`);
      lines.push(`    size: ${f.size}`);
    }
    lines.push(`path: ${files[0].url}`);
    lines.push(`sha512: ${files[0].sha512}`);
    lines.push("releaseDate: '2026-12-04T12:00:00.000Z'");
    return `${lines.join("\n")}\n`;
  };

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
    buildUpdateYaml([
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
    ])
  );
  fs.writeFileSync(
    path.join(releaseDir, "latest-mac.yml"),
    buildUpdateYaml([
      {
        url: `Equaxis-Desktop-${version}-mac-universal.zip`,
        sha512: sha512Of(`Equaxis-Desktop-${version}-mac-universal.zip`),
        size: payloads[`Equaxis-Desktop-${version}-mac-universal.zip`].byteLength
      }
    ])
  );
  fs.writeFileSync(
    path.join(releaseDir, "latest-linux.yml"),
    buildUpdateYaml([
      {
        url: `Equaxis-Desktop-${version}-linux-x86_64.AppImage`,
        sha512: sha512Of(`Equaxis-Desktop-${version}-linux-x86_64.AppImage`),
        size: payloads[`Equaxis-Desktop-${version}-linux-x86_64.AppImage`].byteLength
      }
    ])
  );
  fs.writeFileSync(
    path.join(releaseDir, "latest-linux-arm64.yml"),
    buildUpdateYaml([
      {
        url: `Equaxis-Desktop-${version}-linux-arm64.AppImage`,
        sha512: sha512Of(`Equaxis-Desktop-${version}-linux-arm64.AppImage`),
        size: payloads[`Equaxis-Desktop-${version}-linux-arm64.AppImage`].byteLength
      }
    ])
  );

  // 生成真实 SBOM 并写入 SHA256SUMS.txt
  execFileSync(process.execPath, [sbomScript, "--target", "all", "--out-dir", releaseDir], {
    cwd: repoRoot,
    encoding: "utf8"
  });

  const writeChecksums = () => {
    const names = fs
      .readdirSync(releaseDir)
      .filter((name) => name !== "SHA256SUMS.txt")
      .sort();
    const lines = names.map((name) => {
      const digest = crypto.createHash("sha256").update(fs.readFileSync(path.join(releaseDir, name))).digest("hex");
      return `${digest}  ${name}`;
    });
    fs.writeFileSync(path.join(releaseDir, "SHA256SUMS.txt"), `${lines.join("\n")}\n`, "utf8");
  };
  writeChecksums();

  const report = runReleaseSigningVerification({
    repoRoot,
    mode: "release",
    dir: releaseDir,
    tag: `v${version}-rc.1`
  });
  assert.equal(report.ok, true);
  assert.deepEqual(report.release.sbomFiles, [
    `equaxis-agent-${version}.cdx.json`,
    `equaxis-desktop-${version}.cdx.json`
  ]);

  // 即使重新计算 SHA256SUMS.txt，被篡改的 SBOM 仍必须被 --mode release 门禁拦截
  const desktopSbomPath = path.join(releaseDir, `equaxis-desktop-${version}.cdx.json`);
  const originalDesktopSbom = fs.readFileSync(desktopSbomPath, "utf8");
  const tampered = JSON.parse(originalDesktopSbom);
  tampered.components[0].version = "0.0.0-tampered";
  fs.writeFileSync(desktopSbomPath, JSON.stringify(tampered, null, 2));
  writeChecksums();

  assert.throws(
    () => runReleaseSigningVerification({ repoRoot, mode: "release", dir: releaseDir }),
    /校验失败|不匹配/
  );

  // 缺失 SBOM 文件时同样被拦截
  fs.rmSync(desktopSbomPath);
  writeChecksums();
  assert.throws(
    () => verifyReleaseArtifactsDirectory({ dir: releaseDir, version, requireSbom: true }),
    /缺少必需文件/
  );
});
