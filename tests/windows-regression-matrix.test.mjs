import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { killProcessTree } from "#sandbox/process-tree";
import {
  REQUIRED_DESKTOP_ASSET_FILES,
  assertProcessesExited,
  runIsolatedStageCheck,
  verifyDesktopPackagedConfig,
  verifyStagedPackageLayout,
  verifyUnpackedAppLayout
} from "../desktop/scripts/verify-packaged-layout.mjs";
import { stageDesktopResources } from "../desktop/scripts/stage-package.mjs";
import {
  findDescendantPids,
  parsePosixProcessTable,
  parseWindowsProcessTable,
  resolveDesktopTarget,
  resolveNativeBinary
} from "../scripts/smoke-desktop.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const realDesktopRoot = path.join(repoRoot, "desktop");
const verifyLayoutScript = path.join(realDesktopRoot, "scripts", "verify-packaged-layout.mjs");

function makeTempDir(t, prefix = "equaxis-win-matrix-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 }));
  return dir;
}

function createDesktopPkgFixture({
  asar = true,
  asarUnpack = ["dist/main/assets/**/*"],
  files = ["dist/**/*", "package.json"],
  extraResources = [
    { from: "build-resources/native", to: "native" },
    { from: "build-resources/runtime", to: "runtime" },
    { from: "build-resources/runtime/node_modules", to: "runtime/node_modules", filter: ["**/*"] }
  ],
  nsisInclude = "build/installer.nsh",
  distWinX64 = "npm run build && node scripts/stage-package.mjs --target-arch x64 && node scripts/package-arch.mjs --platform win --arch x64",
  distWinArm64 = "npm run build && node scripts/stage-package.mjs --target-arch arm64 && node scripts/package-arch.mjs --platform win --arch arm64",
  version = "1.0.0"
} = {}) {
  return {
    name: "@equaxis/desktop",
    version,
    private: true,
    type: "module",
    scripts: {
      "dist:win:x64": distWinX64,
      "dist:win:arm64": distWinArm64
    },
    build: {
      appId: "dev.equaxis.desktop",
      productName: "Equaxis Desktop",
      asar,
      asarUnpack,
      files,
      extraResources,
      nsis: {
        include: nsisInclude
      }
    }
  };
}

function seedRepoAndDesktopFixture(rootDir, { withDistAssets = true, version = "1.0.0" } = {}) {
  const desktopDir = path.join(rootDir, "desktop");
  fs.mkdirSync(path.join(desktopDir, "build"), { recursive: true });
  fs.writeFileSync(
    path.join(desktopDir, "package.json"),
    `${JSON.stringify(createDesktopPkgFixture({ version }), null, 2)}\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(desktopDir, "build", "installer.nsh"),
    '!macro customUnInstall\n  DeleteRegKey HKCU "Software\\Classes\\AppUserModelId\\dev.equaxis.desktop"\n!macroend\n',
    "utf8"
  );

  for (const iconName of REQUIRED_DESKTOP_ASSET_FILES) {
    const srcIcon = path.join(realDesktopRoot, "build", iconName);
    const bytes = fs.existsSync(srcIcon) ? fs.readFileSync(srcIcon) : Buffer.from(`icon:${iconName}`);
    fs.writeFileSync(path.join(desktopDir, "build", iconName), bytes);
    if (withDistAssets) {
      const distAssetDir = path.join(desktopDir, "dist", "main", "assets");
      fs.mkdirSync(distAssetDir, { recursive: true });
      fs.writeFileSync(path.join(distAssetDir, iconName), bytes);
    }
  }

  fs.writeFileSync(
    path.join(rootDir, "package.json"),
    `${JSON.stringify({ name: "equaxis-agent", version, type: "module" }, null, 2)}\n`,
    "utf8"
  );
  fs.writeFileSync(path.join(rootDir, "package-lock.json"), '{"lockfileVersion":3}\n', "utf8");

  for (const relPath of [
    "src/index.mjs",
    "scripts/equaxis.mjs",
    "packages/protocol/index.mjs",
    "packages/memory/index.mjs",
    "packages/observability/index.mjs",
    "packages/sandbox/index.mjs",
    ".pi/equaxis.json",
    ".pi/equaxis.schema.json",
    ".pi/extensions/provider.ts"
  ]) {
    const abs = path.join(rootDir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, relPath.endsWith(".json") ? "{}\n" : "export {};\n", "utf8");
  }
  fs.writeFileSync(
    path.join(rootDir, ".pi", "settings.json"),
    `${JSON.stringify({ defaultThinkingLevel: "off", packages: ["npm:billion-context-pi"] }, null, 2)}\n`,
    "utf8"
  );

  return { repoDir: rootDir, desktopDir };
}

test("verifyDesktopPackagedConfig 校验真实仓库静态打包配置并拦截无效 dist/ASAR/NSIS/单架构配置", (t) => {
  // 真实仓库在未构建 desktop/dist 阶段通过 skipDist: true 完成静态门禁校验
  const realStatic = verifyDesktopPackagedConfig(realDesktopRoot, { skipDist: true });
  assert.equal(realStatic.ok, true);
  assert.equal(realStatic.buildAssets.length, 4);

  // 含完整 dist/main/assets 的夹具在默认严格模式下（skipDist=false）通过
  const strictRoot = makeTempDir(t, "equaxis-cfg-strict-");
  const { desktopDir } = seedRepoAndDesktopFixture(strictRoot, { withDistAssets: true });
  const strictRes = verifyDesktopPackagedConfig(desktopDir);
  assert.equal(strictRes.ok, true);
  assert.equal(strictRes.distAssets.length, 4);

  // 缺失 dist/main/assets 时默认必须报错并给出清晰构建提示
  const noDistRoot = makeTempDir(t, "equaxis-cfg-nodist-");
  const { desktopDir: noDistDesktop } = seedRepoAndDesktopFixture(noDistRoot, { withDistAssets: false });
  assert.throws(
    () => verifyDesktopPackagedConfig(noDistDesktop),
    /npm --prefix desktop run build/
  );
  assert.equal(verifyDesktopPackagedConfig(noDistDesktop, { skipDist: true }).ok, true);

  // 拦截关键字段退化（asar / asarUnpack / files / extraResources / nsis.include / 单架构脚本）
  const writeDesktopPkg = (mutator) => {
    const pkg = createDesktopPkgFixture();
    mutator(pkg);
    fs.writeFileSync(path.join(desktopDir, "package.json"), JSON.stringify(pkg, null, 2), "utf8");
  };

  writeDesktopPkg((pkg) => {
    pkg.build.asar = false;
  });
  assert.throws(() => verifyDesktopPackagedConfig(desktopDir), /build\.asar/);

  writeDesktopPkg((pkg) => {
    pkg.build.asarUnpack = [];
  });
  assert.throws(() => verifyDesktopPackagedConfig(desktopDir), /asarUnpack/);

  writeDesktopPkg((pkg) => {
    pkg.build.files = ["dist/**/*"];
  });
  assert.throws(() => verifyDesktopPackagedConfig(desktopDir), /build\.files/);

  writeDesktopPkg((pkg) => {
    pkg.build.extraResources = [{ from: "build-resources/native", to: "native" }];
  });
  assert.throws(() => verifyDesktopPackagedConfig(desktopDir), /extraResources/);

  writeDesktopPkg((pkg) => {
    pkg.build.nsis.include = "build/wrong.nsh";
  });
  assert.throws(() => verifyDesktopPackagedConfig(desktopDir), /installer\.nsh/);

  writeDesktopPkg((pkg) => {
    pkg.scripts["dist:win:x64"] =
      "node scripts/stage-package.mjs --target-arch x64 && node scripts/package-arch.mjs --platform win --arch x64";
  });
  assert.throws(() => verifyDesktopPackagedConfig(desktopDir), /npm run build/);

  writeDesktopPkg((pkg) => {
    pkg.scripts["dist:win:arm64"] =
      "npm run build && node scripts/stage-package.mjs --target-arch x64 && node scripts/package-arch.mjs --platform win --arch arm64";
  });
  assert.throws(() => verifyDesktopPackagedConfig(desktopDir), /single arch|must not mix/i);
});

test("中文与带空格临时目录路径下 verifyStagedPackageLayout 与 verifyUnpackedAppLayout 校验通过且正确拦截缺失文件", (t) => {
  const baseTmp = makeTempDir(t, "equaxis-中文 路径-");
  const unicodeRoot = path.join(baseTmp, "用户 测试", "My Equaxis Workspace");
  const { repoDir, desktopDir } = seedRepoAndDesktopFixture(unicodeRoot, { withDistAssets: true });

  const nativeSrc = path.join(baseTmp, "原生 工具", "equaxis-native.exe");
  fs.mkdirSync(path.dirname(nativeSrc), { recursive: true });
  fs.writeFileSync(nativeSrc, "MZ-stub-native-exe", "utf8");

  const stagedOutDir = path.join(baseTmp, "暂存 目录", "build resources");
  stageDesktopResources({
    repoRoot: repoDir,
    outDir: stagedOutDir,
    skipNpmInstall: true,
    skipGitCheck: true,
    targetPlatform: "win32",
    nativeBin: nativeSrc
  });

  const stagedRes = verifyStagedPackageLayout({
    desktopRoot: desktopDir,
    outDir: stagedOutDir,
    nativeBin: nativeSrc,
    targetPlatform: "win32",
    skipNpmInstall: true
  });
  assert.equal(stagedRes.ok, true);
  assert.equal(stagedRes.nativeBinary, path.join(stagedOutDir, "native", "equaxis-native.exe"));

  // runtime/package.json 版本错配拦截
  const stagedRuntimePkgPath = path.join(stagedOutDir, "runtime", "package.json");
  const origRuntimePkg = fs.readFileSync(stagedRuntimePkgPath, "utf8");
  fs.writeFileSync(
    stagedRuntimePkgPath,
    JSON.stringify({ name: "equaxis-agent", version: "9.9.9" }),
    "utf8"
  );
  assert.throws(
    () =>
      verifyStagedPackageLayout({
        desktopRoot: desktopDir,
        outDir: stagedOutDir,
        targetPlatform: "win32",
        skipNpmInstall: true
      }),
    /does not match desktop\/package\.json/
  );
  fs.writeFileSync(stagedRuntimePkgPath, origRuntimePkg, "utf8");

  // 缺失 staged native 拦截
  fs.rmSync(path.join(stagedOutDir, "native", "equaxis-native.exe"));
  assert.throws(
    () =>
      verifyStagedPackageLayout({
        desktopRoot: desktopDir,
        outDir: stagedOutDir,
        targetPlatform: "win32",
        skipNpmInstall: true
      }),
    /equaxis-native\.exe/
  );

  // 构造含中文与空格的解包产物目录（win-unpacked 布局）
  const unpackedDir = path.join(baseTmp, "安装 目标", "Equaxis Desktop");
  const resourcesDir = path.join(unpackedDir, "resources");
  const unpackedAssetsDir = path.join(
    resourcesDir,
    "app.asar.unpacked",
    "dist",
    "main",
    "assets"
  );
  fs.mkdirSync(unpackedAssetsDir, { recursive: true });
  fs.mkdirSync(path.join(resourcesDir, "native"), { recursive: true });
  fs.writeFileSync(path.join(resourcesDir, "app.asar"), "ASAR-MOCK-ARCHIVE", "utf8");
  for (const iconName of REQUIRED_DESKTOP_ASSET_FILES) {
    fs.copyFileSync(
      path.join(desktopDir, "dist", "main", "assets", iconName),
      path.join(unpackedAssetsDir, iconName)
    );
  }
  fs.writeFileSync(path.join(resourcesDir, "native", "equaxis-native.exe"), "MZ-unpacked", "utf8");

  const unpackedRes = verifyUnpackedAppLayout(unpackedDir, { platform: "win32" });
  assert.equal(unpackedRes.ok, true);
  assert.equal(unpackedRes.unpackedAssets.length, 4);
  assert.equal(path.basename(unpackedRes.nativeBinary), "equaxis-native.exe");

  // CLI --unpacked-dir 在中文/带空格路径下正常运行
  const cliUnpackedOut = execFileSync(
    process.execPath,
    [verifyLayoutScript, "--unpacked-dir", unpackedDir, "--target-platform", "win32", "--json"],
    { cwd: repoRoot, encoding: "utf8" }
  );
  assert.equal(JSON.parse(cliUnpackedOut).unpackedCheck.ok, true);

  // 缺少解包图标文件时拦截
  fs.rmSync(path.join(unpackedAssetsDir, "tray-icon-32.png"));
  assert.throws(
    () => verifyUnpackedAppLayout(unpackedDir, { platform: "win32" }),
    /tray-icon-32\.png/
  );
});

test("runIsolatedStageCheck 与 --stage-check 在临时目录执行并在 finally 清理，绝不污染 desktop/build-resources", (t) => {
  const baseTmp = makeTempDir(t, "equaxis-stage-iso-");
  const { repoDir, desktopDir } = seedRepoAndDesktopFixture(path.join(baseTmp, "隔离 仓库"), {
    withDistAssets: true
  });
  const nativeBin = path.join(baseTmp, "equaxis-native.exe");
  fs.writeFileSync(nativeBin, "MZ-stage-check", "utf8");

  const outcome = runIsolatedStageCheck({
    desktopRoot: desktopDir,
    repoRoot: repoDir,
    nativeBin,
    targetPlatform: "win32",
    skipDist: false
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.stagedCheck.ok, true);
  assert.equal(fs.existsSync(path.join(desktopDir, "build-resources")), false);
  assert.equal(fs.existsSync(outcome.stagedCheck.outDir), false);

  const cliOut = execFileSync(
    process.execPath,
    [
      verifyLayoutScript,
      "--stage-check",
      "--desktop-root",
      desktopDir,
      "--native-bin",
      nativeBin,
      "--target-platform",
      "win32",
      "--json"
    ],
    { cwd: repoRoot, encoding: "utf8" }
  );
  const parsed = JSON.parse(cliOut);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.stageCheck.ok, true);
  assert.equal(fs.existsSync(path.join(desktopDir, "build-resources")), false);
  assert.equal(fs.existsSync(parsed.stageCheck.outDir), false);
});

test("assertProcessesExited 正确通过正常退出 PID 并超时拦截未退出进程泄漏（Mock + 真实子进程）", async (t) => {
  // 1. 模拟 PID 轮询直到退出
  let checks = 0;
  const mockPass = await assertProcessesExited([101, 202, null, -1, 101], {
    timeoutMs: 500,
    pollIntervalMs: 10,
    isPidAliveImpl: (pid) => {
      checks += 1;
      return pid === 202 && checks < 3;
    }
  });
  assert.equal(mockPass.ok, true);
  assert.deepEqual(mockPass.checkedPids, [101, 202]);

  // 2. 模拟未退出 PID 超时拦截
  await assert.rejects(
    () =>
      assertProcessesExited([303, 404], {
        timeoutMs: 80,
        pollIntervalMs: 20,
        isPidAliveImpl: (pid) => pid === 404
      }),
    (err) => err instanceof Error && /Process exit assertion failed/.test(err.message) && err.message.includes("404")
  );

  // 3. 真实短生命周期子进程退出通过
  const shortChild = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 40)"], {
    windowsHide: true,
    stdio: "ignore"
  });
  const shortPid = shortChild.pid;
  assert.ok(Number.isInteger(shortPid) && shortPid > 1);
  const realPass = await assertProcessesExited([shortPid], {
    timeoutMs: 3000,
    pollIntervalMs: 20
  });
  assert.equal(realPass.ok, true);

  // 4. 真实驻留子进程在超时内未退出 -> 抛错拦截；随后清理并确认已退出
  const lingeringChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    windowsHide: true,
    stdio: "ignore"
  });
  const lingeringPid = lingeringChild.pid;
  assert.ok(Number.isInteger(lingeringPid) && lingeringPid > 1);
  t.after(async () => {
    await killProcessTree(lingeringPid, { signal: "SIGKILL" });
  });

  await assert.rejects(
    () =>
      assertProcessesExited([lingeringPid], {
        timeoutMs: 120,
        pollIntervalMs: 25
      }),
    (err) => err instanceof Error && err.message.includes(String(lingeringPid))
  );

  await killProcessTree(lingeringPid, { signal: "SIGKILL" });
  const afterKill = await assertProcessesExited([lingeringPid], {
    timeoutMs: 3000,
    pollIntervalMs: 25
  });
  assert.equal(afterKill.ok, true);
});

test("smoke-desktop.mjs 优先尊重 EQUAXIS_NATIVE_BIN 且严格按父子关系追踪进程树（不误伤宿主机进程）", (t) => {
  const dir = makeTempDir(t, "equaxis-smoke-env-");
  const desktopDir = path.join(dir, "desktop");
  fs.mkdirSync(path.join(desktopDir, "dist", "main"), { recursive: true });
  fs.mkdirSync(path.join(desktopDir, "dist", "renderer"), { recursive: true });
  fs.writeFileSync(path.join(desktopDir, "package.json"), '{"name":"@equaxis/desktop"}\n', "utf8");
  fs.writeFileSync(path.join(desktopDir, "dist", "main", "bridge-server.mjs"), "// bridge\n", "utf8");
  fs.writeFileSync(path.join(desktopDir, "dist", "renderer", "index.html"), "<html><body><div id='root'></div></body></html>", "utf8");

  const customBin = path.join(dir, "custom", "equaxis-native.exe");
  fs.mkdirSync(path.dirname(customBin), { recursive: true });
  fs.writeFileSync(customBin, "override-native", "utf8");

  const resolved = resolveNativeBinary(desktopDir, {
    repoRoot: dir,
    platform: "win32",
    env: { EQUAXIS_NATIVE_BIN: customBin }
  });
  assert.equal(resolved.profile, "override");
  assert.equal(resolved.binary, customBin);

  const target = resolveDesktopTarget({
    repoRoot: dir,
    homedir: path.join(dir, "empty-home"),
    platform: "win32",
    env: { EQUAXIS_NATIVE_BIN: customBin }
  });
  assert.equal(target.nativeProfile, "override");
  assert.equal(target.nativeBinary, customBin);

  const missingOverride = resolveNativeBinary(desktopDir, {
    repoRoot: dir,
    platform: "win32",
    env: { EQUAXIS_NATIVE_BIN: path.join(dir, "missing.exe") }
  });
  assert.equal(missingOverride.binary, null);
  assert.equal(missingOverride.profile, "missing");

  // 进程树父子过滤：只捕获 smoke bridgePid 的子孙，绝不捕获宿主机独立 EquaxisDesktop.exe / Hub
  const winEntries = parseWindowsProcessTable(
    JSON.stringify([
      { ProcessId: 1000, ParentProcessId: 4 }, // 宿主机 EquaxisDesktop.exe
      { ProcessId: 1001, ParentProcessId: 1000 }, // 宿主机 equaxis-native.exe
      { ProcessId: 2000, ParentProcessId: 4 }, // 宿主机 Hub daemon
      { ProcessId: 5000, ParentProcessId: 999 }, // smoke bridge-server.mjs
      { ProcessId: 5001, ParentProcessId: 5000 }, // smoke equaxis-native.exe
      { ProcessId: 5002, ParentProcessId: 5001 } // smoke pty child
    ])
  );
  assert.deepEqual(findDescendantPids(5000, winEntries), [5001, 5002]);

  // Windows PID 复用防误伤：按 CreationDate (/Date(ms)/ 与 ISO-8601) 过滤早于当前父进程或无权读取的进程
  const rootCreatedAtMs = Date.parse("2026-12-06T21:19:00.000Z");
  const timedWinEntries = parseWindowsProcessTable(
    JSON.stringify([
      { ProcessId: 5000, ParentProcessId: 999, CreationDate: `/Date(${rootCreatedAtMs})/` }, // smoke bridge-server.mjs
      { ProcessId: 5001, ParentProcessId: 5000, CreationDate: `/Date(${rootCreatedAtMs + 150})/` }, // smoke equaxis-native.exe
      { ProcessId: 5002, ParentProcessId: 5001, CreationDate: "2026-12-06T21:19:00.400Z" }, // smoke child via pwsh ISO
      { ProcessId: 8088, ParentProcessId: 5000, CreationDate: `/Date(${rootCreatedAtMs - 60000})/` }, // 旧孤儿进程命中 PID 5000 复用
      { ProcessId: 8136, ParentProcessId: 8088, CreationDate: "2026-12-06T21:18:10.000Z" }, // 旧孤儿的子进程
      { ProcessId: 8184, ParentProcessId: 8136, CreationDate: `/Date(${rootCreatedAtMs + 500})/` }, // 挂在旧子树下
      { ProcessId: 8999, ParentProcessId: 5000, CreationDate: null } // 受保护系统进程
    ])
  );
  assert.deepEqual(findDescendantPids(5000, timedWinEntries, { minCreatedAtMs: rootCreatedAtMs - 2000 }), [5001, 5002]);

  const posixEntries = parsePosixProcessTable(" 1000 1\n 1001 1000\n 5000 999\n 5001 5000\n");
  assert.deepEqual(findDescendantPids(5000, posixEntries), [5001]);
});

test("WINDOWS_REGRESSION_MATRIX.md 与 verify.yml 完整覆盖矩阵维度和 Windows 打包布局门禁", () => {
  const docPath = path.join(repoRoot, "docs", "WINDOWS_REGRESSION_MATRIX.md");
  assert.equal(fs.existsSync(docPath), true, "缺少 docs/WINDOWS_REGRESSION_MATRIX.md");
  const docText = fs.readFileSync(docPath, "utf8");

  for (const requiredToken of [
    "Windows 10",
    "Windows 11",
    "100%",
    "125%",
    "150%",
    "200%",
    "pwsh 7",
    "Windows PowerShell 5.1",
    "cmd",
    "Git Bash",
    "NSIS",
    "windows-desktop-shell.test.mjs",
    "terminal-win-helpers.test.mjs",
    "sandbox-kernel.test.mjs",
    "smoke-desktop.mjs",
    "verify-packaged-layout.mjs",
    "windows-regression-matrix.test.mjs",
    "ELECTRON_RUN_AS_NODE"
  ]) {
    assert.ok(docText.includes(requiredToken), `WINDOWS_REGRESSION_MATRIX.md 缺少关键项: ${requiredToken}`);
  }

  const verifyYml = fs.readFileSync(path.join(repoRoot, ".github", "workflows", "verify.yml"), "utf8");
  assert.match(verifyYml, /name:\s*Desktop packaged layout smoke/);
  assert.match(verifyYml, /node desktop\/scripts\/verify-packaged-layout\.mjs --stage-check/);
});
