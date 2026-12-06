import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSyncManaged } from "#sandbox/spawn-managed";
import { buildNativeOptional, formatMissingCargoGuidance } from "../scripts/build-native-optional.mjs";
import { assertPiPackageVersions, isExactSemver } from "../scripts/check-pi-versions.mjs";
import { ensureDesktopDeps, hasDesktopDeps } from "../scripts/ensure-desktop-deps.mjs";
import { assertPackFiles, packFilePaths } from "../src/productization.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");

function makeTempDir(t, prefix = "equaxis-build-deps-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }));
  return dir;
}

function seedDesktopDeps(root, { react = false, esbuild = false, electron = false } = {}) {
  if (react) {
    const dir = path.join(root, "desktop", "node_modules", "react");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "react", version: "19.1.0" }));
  }
  if (esbuild) {
    const dir = path.join(root, "desktop", "node_modules", "esbuild");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "esbuild", version: "0.25.0" }));
  }
  if (electron) {
    const dir = path.join(root, "desktop", "node_modules", "electron");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "electron", version: "37.6.0" }));
  }
}

test("I1: hasDesktopDeps 与 ensureDesktopDeps 幂等检查 react/esbuild、不触碰 electron 且通过受控进程安装", (t) => {
  const emptyRoot = makeTempDir(t, "equaxis-deps-empty-");
  assert.equal(hasDesktopDeps(emptyRoot), false);

  // 仅存在 react 或仅存在 esbuild 时均视为缺失
  const partialRoot = makeTempDir(t, "equaxis-deps-partial-");
  seedDesktopDeps(partialRoot, { react: true, esbuild: false });
  assert.equal(hasDesktopDeps(partialRoot), false);

  // react + esbuild 均就绪（即使没有 electron）时秒跳过且不触发子进程
  const readyRoot = makeTempDir(t, "equaxis-deps-ready-");
  seedDesktopDeps(readyRoot, { react: true, esbuild: true, electron: false });
  assert.equal(hasDesktopDeps(readyRoot), true);

  const skippedCalls = [];
  const skipOut = [];
  const skipRes = ensureDesktopDeps({
    projectRoot: readyRoot,
    platform: "win32",
    stdout: (line) => skipOut.push(line),
    spawnSyncImpl: (...args) => {
      skippedCalls.push(args);
      return { status: 0 };
    }
  });
  assert.equal(skipRes.ok, true);
  assert.equal(skipRes.skipped, true);
  assert.equal(skipRes.status, 0);
  assert.equal(skippedCalls.length, 0);
  assert.equal(fs.existsSync(path.join(readyRoot, "desktop", "node_modules", "electron")), false);
  assert.match(skipOut.join("\n"), /skipping/i);

  // 缺失依赖时在 Windows 走 spawnSyncManaged 零黑窗调用 npm --prefix desktop install --no-audit --no-fund
  const winCalls = [];
  const winRes = ensureDesktopDeps({
    projectRoot: partialRoot,
    platform: "win32",
    env: { COMSPEC: "cmd.exe" },
    stdout: () => {},
    spawnSyncImpl: (cmd, args, opts) => {
      winCalls.push({ cmd, args, opts });
      return { status: 0 };
    }
  });
  assert.equal(winRes.ok, true);
  assert.equal(winRes.skipped, false);
  assert.equal(winRes.status, 0);
  assert.equal(winCalls.length, 1);
  assert.equal(winCalls[0].opts.windowsHide, true);
  assert.equal(winCalls[0].opts.shell, false);
  assert.equal(winCalls[0].opts.cwd, path.resolve(partialRoot));
  const flattenedWinInvocation = `${winCalls[0].cmd} ${winCalls[0].args.join(" ")}`;
  assert.match(flattenedWinInvocation, /--prefix desktop install --no-audit --no-fund/);

  // POSIX 下直传 npm 参数且保留 windowsHide: true
  const posixCalls = [];
  const posixRes = ensureDesktopDeps({
    projectRoot: emptyRoot,
    platform: "linux",
    env: {},
    stdout: () => {},
    spawnSyncImpl: (cmd, args, opts) => {
      posixCalls.push({ cmd, args, opts });
      return { status: 0 };
    }
  });
  assert.equal(posixRes.ok, true);
  assert.equal(posixCalls[0].cmd, "npm");
  assert.deepEqual(posixCalls[0].args, ["--prefix", "desktop", "install", "--no-audit", "--no-fund"]);
  assert.equal(posixCalls[0].opts.windowsHide, true);

  // 安装失败应返回非零状态与错误详情
  const errLines = [];
  const failRes = ensureDesktopDeps({
    projectRoot: emptyRoot,
    platform: "linux",
    stdout: () => {},
    stderr: (line) => errLines.push(line),
    spawnSyncImpl: () => ({ status: 2 })
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.status, 2);
  assert.match(errLines.join("\n"), /status=2/);

  // 根 package.json 脚本接线校验
  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert.equal(rootPkg.scripts?.["desktop:install"], "npm --prefix desktop install --no-audit --no-fund");
  assert.equal(
    rootPkg.scripts?.["desktop:build"],
    "node scripts/ensure-desktop-deps.mjs && npm run desktop:native && npm --prefix desktop run build"
  );
});

test("I2: buildNativeOptional 在有 Cargo 时编译、无 Cargo 时降级返回 0 并输出 Windows 指引，strict 模式拦截失败", (t) => {
  const root = makeTempDir(t, "equaxis-native-opt-");

  // 1. Cargo 可用 -> 执行 cargo build --release --manifest-path crates/equaxis-native/Cargo.toml
  const okCalls = [];
  const okOut = [];
  const okRes = buildNativeOptional({
    projectRoot: root,
    platform: "win32",
    stdout: (msg) => okOut.push(msg),
    stderr: () => {},
    spawnSyncImpl: (cmd, args, opts) => {
      okCalls.push({ cmd, args, opts });
      if (args.includes("--version")) {
        return { status: 0, stdout: "cargo 1.97.1\n", stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    }
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.status, 0);
  assert.equal(okRes.built, true);
  assert.equal(okRes.degraded, false);
  assert.equal(okCalls.length, 2);
  assert.equal(okCalls[0].cmd, "cargo");
  assert.deepEqual(okCalls[0].args, ["--version"]);
  assert.equal(okCalls[0].opts.windowsHide, true);
  assert.equal(okCalls[1].cmd, "cargo");
  assert.deepEqual(okCalls[1].args, [
    "build",
    "--release",
    "--manifest-path",
    "crates/equaxis-native/Cargo.toml"
  ]);
  assert.equal(okCalls[1].opts.cwd, path.resolve(root));
  assert.equal(okCalls[1].opts.windowsHide, true);

  // 2. Cargo 可用但编译失败 -> 透传非零状态
  const compileFailErr = [];
  const compileFailRes = buildNativeOptional({
    projectRoot: root,
    platform: "linux",
    stdout: () => {},
    stderr: (msg) => compileFailErr.push(msg),
    spawnSyncImpl: (_cmd, args) =>
      args.includes("--version") ? { status: 0, stdout: "cargo 1.97.1\n" } : { status: 101 }
  });
  assert.equal(compileFailRes.ok, false);
  assert.equal(compileFailRes.status, 101);
  assert.equal(compileFailRes.built, false);
  assert.match(compileFailErr.join("\n"), /status=101/);

  // 3. Cargo 缺失且非 strict -> 打印降级提示 + Windows rustup & VS Build Tools 指引，返回 0
  const degradeCalls = [];
  const degradeOut = [];
  const degradeRes = buildNativeOptional({
    projectRoot: root,
    platform: "win32",
    strict: false,
    stdout: (msg) => degradeOut.push(msg),
    stderr: () => {},
    spawnSyncImpl: (cmd, args) => {
      degradeCalls.push({ cmd, args });
      return { status: null, error: new Error("spawnSync cargo ENOENT") };
    }
  });
  assert.equal(degradeRes.ok, true);
  assert.equal(degradeRes.status, 0);
  assert.equal(degradeRes.built, false);
  assert.equal(degradeRes.degraded, true);
  assert.equal(degradeCalls.length, 1);
  const guidanceText = degradeOut.join("\n");
  assert.match(guidanceText, /rustup/i);
  assert.match(guidanceText, /https:\/\/rustup\.rs/);
  assert.match(guidanceText, /Visual Studio C\+\+ Build Tools/);
  assert.match(formatMissingCargoGuidance({ platform: "linux", strict: false }), /https:\/\/rustup\.rs/);

  // 4. Cargo 缺失且 strict=true -> 返回非 0 并输出错误到 stderr
  const strictErr = [];
  const strictRes = buildNativeOptional({
    projectRoot: root,
    platform: "win32",
    strict: true,
    stdout: () => {},
    stderr: (msg) => strictErr.push(msg),
    spawnSyncImpl: () => ({ status: 1 })
  });
  assert.equal(strictRes.ok, false);
  assert.equal(strictRes.status, 1);
  assert.equal(strictRes.degraded, false);
  assert.match(strictErr.join("\n"), /--strict/);
  assert.match(strictErr.join("\n"), /Visual Studio C\+\+ Build Tools/);

  // 5. CLI 真实子进程在空 PATH 下默认降级返回 0，--strict 返回 1
  const emptyPathEnv = { ...process.env, PATH: "" };
  delete emptyPathEnv.Path;
  const cliDegradeOut = execFileSync(
    process.execPath,
    [path.join(repoRoot, "scripts", "build-native-optional.mjs")],
    { cwd: repoRoot, env: emptyPathEnv, encoding: "utf8" }
  );
  assert.match(cliDegradeOut, /https:\/\/rustup\.rs/);
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [path.join(repoRoot, "scripts", "build-native-optional.mjs"), "--strict"],
        { cwd: repoRoot, env: emptyPathEnv, encoding: "utf8", stdio: "pipe" }
      ),
    (err) => err?.status === 1
  );

  // 6. 根 package.json desktop:native 接线校验
  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert.equal(rootPkg.scripts?.["desktop:native"], "node scripts/build-native-optional.mjs");
});

test("I3: pi-* 三包精确锁定同一版本且 assertPiPackageVersions 拦截范围前缀、错配与 strict lockfile 漂移", (t) => {
  assert.equal(isExactSemver("1.3.0"), true);
  assert.equal(isExactSemver("^1.3.0"), false);
  assert.equal(isExactSemver("~1.3.0"), false);
  assert.equal(isExactSemver(">=1.3.0"), false);
  assert.equal(isExactSemver("1.3.x"), false);
  assert.equal(isExactSemver("*"), false);

  // 1. 真实仓库校验通过并接入 npm run check
  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const pinnedPiVersion = rootPkg.dependencies?.["@earendil-works/pi-coding-agent"];
  assert.equal(isExactSemver(pinnedPiVersion), true);
  assert.equal(rootPkg.dependencies?.["@earendil-works/pi-coding-agent"], pinnedPiVersion);
  assert.equal(rootPkg.devDependencies?.["@earendil-works/pi-ai"], pinnedPiVersion);
  assert.equal(rootPkg.devDependencies?.["@earendil-works/pi-tui"], pinnedPiVersion);
  assert.match(
    rootPkg.scripts?.check ?? "",
    /&&\s*node scripts\/check-pi-versions\.mjs\s+--strict-lockfile(?:\s|$)/
  );

  const realResult = assertPiPackageVersions(repoRoot);
  assert.equal(realResult.ok, true);
  assert.equal(realResult.version, pinnedPiVersion);

  const cliOut = execFileSync(
    process.execPath,
    [path.join(repoRoot, "scripts", "check-pi-versions.mjs"), "--json"],
    { cwd: repoRoot, encoding: "utf8" }
  );
  const cliReport = JSON.parse(cliOut);
  assert.equal(cliReport.ok, true);
  assert.equal(cliReport.version, pinnedPiVersion);

  // 2. 拦截 ^ / ~ / >= 等范围前缀与版本错配
  const badRangeRoot = makeTempDir(t, "equaxis-pi-range-");
  fs.writeFileSync(
    path.join(badRangeRoot, "package.json"),
    JSON.stringify({
      dependencies: { "@earendil-works/pi-coding-agent": "1.3.0" },
      devDependencies: {
        "@earendil-works/pi-ai": "^1.3.0",
        "@earendil-works/pi-tui": "~1.3.0"
      }
    })
  );
  assert.throws(() => assertPiPackageVersions(badRangeRoot), /exact version/);

  const mismatchRoot = makeTempDir(t, "equaxis-pi-mismatch-");
  fs.writeFileSync(
    path.join(mismatchRoot, "package.json"),
    JSON.stringify({
      dependencies: { "@earendil-works/pi-coding-agent": "1.3.0" },
      devDependencies: {
        "@earendil-works/pi-ai": "0.83.0",
        "@earendil-works/pi-tui": "1.3.0"
      }
    })
  );
  assert.throws(() => assertPiPackageVersions(mismatchRoot), /align/);

  // 3. 默认不因未同步 lockfile 误失败；启用 strictLockfile 后必须全量对齐
  const lockRoot = makeTempDir(t, "equaxis-pi-lock-");
  fs.writeFileSync(
    path.join(lockRoot, "package.json"),
    JSON.stringify({
      dependencies: { "@earendil-works/pi-coding-agent": "1.3.0" },
      devDependencies: {
        "@earendil-works/pi-ai": "1.3.0",
        "@earendil-works/pi-tui": "1.3.0"
      }
    })
  );
  fs.writeFileSync(
    path.join(lockRoot, "package-lock.json"),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": {
          dependencies: { "@earendil-works/pi-coding-agent": "1.3.0" },
          devDependencies: {
            "@earendil-works/pi-ai": "^0.83.0",
            "@earendil-works/pi-tui": "^0.83.0"
          }
        },
        "node_modules/@earendil-works/pi-coding-agent": { version: "1.3.0" },
        "node_modules/@earendil-works/pi-ai": { version: "0.83.0" },
        "node_modules/@earendil-works/pi-tui": { version: "0.83.0" }
      }
    })
  );
  assert.equal(assertPiPackageVersions(lockRoot, { strictLockfile: false }).ok, true);
  assert.throws(() => assertPiPackageVersions(lockRoot, { strictLockfile: true }), /lockfile/i);

  // 对齐后的 lockfile 在 --strict-lockfile 下必须通过
  fs.writeFileSync(
    path.join(lockRoot, "package-lock.json"),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": {
          dependencies: { "@earendil-works/pi-coding-agent": "1.3.0" },
          devDependencies: {
            "@earendil-works/pi-ai": "1.3.0",
            "@earendil-works/pi-tui": "1.3.0"
          }
        },
        "node_modules/@earendil-works/pi-coding-agent": { version: "1.3.0" },
        "node_modules/@earendil-works/pi-ai": { version: "1.3.0" },
        "node_modules/@earendil-works/pi-tui": { version: "1.3.0" }
      }
    })
  );
  assert.equal(assertPiPackageVersions(lockRoot, { strictLockfile: true }).ok, true);
});

test("I8 & I9: desktop Electron 升级至受支持稳定版 (>=45)、verify.yml 覆盖 Node 22.19.0 下限、dist 脚本前置构建且分架构打包", () => {
  const desktopPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "desktop", "package.json"), "utf8"));
  assert.match(String(desktopPkg.devDependencies?.electron ?? ""), /^\^(?:4[5-9]|[5-9]\d)\./);

  for (const scriptName of ["dist:dir", "dist:win:x64", "dist:win:arm64", "dist:mac", "dist:linux"]) {
    const cmd = desktopPkg.scripts?.[scriptName] ?? "";
    assert.ok(
      cmd.startsWith("npm run build && "),
      `desktop/package.json scripts["${scriptName}"] 必须以 "npm run build && " 开头`
    );
  }
  assert.equal(
    desktopPkg.scripts?.["dist:win"],
    "npm run build && npm run dist:win:x64 && npm run dist:win:arm64"
  );
  assert.match(desktopPkg.scripts?.["dist:win:x64"] ?? "", /package-arch\.mjs --platform win --arch x64/);
  assert.match(desktopPkg.scripts?.["dist:win:arm64"] ?? "", /package-arch\.mjs --platform win --arch arm64/);

  const verifyYml = fs.readFileSync(path.join(repoRoot, ".github", "workflows", "verify.yml"), "utf8");
  assert.match(verifyYml, /node-version:\s*\["24"\]/);
  assert.match(verifyYml, /os:\s*ubuntu-latest\r?\n\s+node-version:\s*"22\.19\.0"/);
  assert.match(verifyYml, /node-version:\s*\$\{\{\s*matrix\.node-version\s*\}\}/);
});

test("I10: package.json#files 收录 desktop/build/、剔除 tests/ 与 desktop/tests/ 并通过 npm pack 内容门禁", () => {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const files = rootPkg.files ?? [];
  assert.equal(files.includes("desktop/build/"), true);
  assert.equal(files.includes("tests/"), false);
  assert.equal(files.includes("desktop/tests/"), false);
  for (const required of [
    "scripts/",
    "src/",
    "packages/",
    "desktop/package.json",
    ".pi/equaxis.json",
    ".pi/settings.json",
    ".pi/extensions/"
  ]) {
    assert.equal(files.includes(required), true, `package.json#files missing ${required}`);
  }

  const packRes = spawnSyncManaged("npm", ["pack", "--dry-run", "--json"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: "pipe",
    windowsHide: true
  });
  assert.equal(packRes.status, 0, packRes.stderr || packRes.error?.message);
  const packedPaths = packFilePaths(packRes.stdout);
  assert.ok(Array.isArray(packedPaths) && packedPaths.length > 0);
  const packCheck = assertPackFiles(packedPaths);
  assert.equal(packCheck.ok, true, JSON.stringify(packCheck));
  assert.equal(packedPaths.some((p) => p.startsWith("desktop/build/")), true);
  assert.equal(packedPaths.some((p) => p.startsWith("tests/")), false);
  assert.equal(packedPaths.some((p) => p.startsWith("desktop/tests/")), false);
});

test("I11: assertPiPackageVersions 拦截磁盘 node_modules 中 Pi 子包与锁版本漂移", (t) => {
  const driftRoot = makeTempDir(t, "equaxis-pi-disk-drift-");
  fs.writeFileSync(
    path.join(driftRoot, "package.json"),
    JSON.stringify({
      dependencies: { "@earendil-works/pi-coding-agent": "1.3.0" },
      devDependencies: { "@earendil-works/pi-ai": "1.3.0", "@earendil-works/pi-tui": "1.3.0" }
    })
  );
  for (const [pkg, ver] of [
    ["pi-coding-agent", "1.3.0"],
    ["pi-ai", "1.3.0"],
    ["pi-tui", "0.83.0"]
  ]) {
    const dir = path.join(driftRoot, "node_modules", "@earendil-works", pkg);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: `@earendil-works/${pkg}`, version: ver }));
  }
  assert.throws(() => assertPiPackageVersions(driftRoot), /installed "node_modules\/@earendil-works\/pi-tui" version is "0\.83\.0"/);
});
