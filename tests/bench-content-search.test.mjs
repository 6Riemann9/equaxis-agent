import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  disposeResidentSearchClient,
  resolveRgBinary,
  resolveRgBinaryInfo,
  runSingleProcessRgBatch
} from "../src/content-search.mjs";
import {
  runSearchMemorySoak,
  runSearchStressSuite
} from "../scripts/bench-content-search.mjs";
import { resolveNativeAccelerator } from "#sandbox/native-accelerator";
import { registeredChildren } from "#sandbox/process-tree";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REAL_RG_PATH = resolveRgBinary({ repoRoot: REPO_ROOT });
const NATIVE_INFO = resolveNativeAccelerator({ repoRoot: REPO_ROOT });
const REQUIRE_NATIVE = process.env.EQUAXIS_REQUIRE_NATIVE_SEARCH === "1";

const SKIP_NO_RG = !REAL_RG_PATH ? "real rg binary unavailable; skipping live rg benchmark subprocess tests" : false;
const SKIP_NO_NATIVE =
  !REQUIRE_NATIVE && !NATIVE_INFO.available
    ? "equaxis-native binary unavailable; skipping native benchmark tests"
    : false;

after(async () => {
  await disposeResidentSearchClient();
});

function createTempDir(t, prefix = "equaxis-bench-test-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 });
  });
  return dir;
}

function buildMinimalSystemPath(extraDirs = []) {
  const dirs = [...extraDirs, path.dirname(process.execPath)];
  if (process.platform === "win32") {
    const sysRoot = process.env.SystemRoot || "C:\\Windows";
    dirs.push(path.join(sysRoot, "System32"));
  } else {
    dirs.push("/usr/bin", "/bin");
  }
  return dirs.join(path.delimiter);
}

function runBenchSubprocess(env, extraArgs = []) {
  return spawnSync(process.execPath, ["scripts/bench-content-search.mjs", "--json", ...extraArgs], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
    windowsHide: true,
    timeout: 60_000
  });
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

test("#243-13 (BASE-07): resolveRgBinaryInfo 覆盖 PATH-only、绝对路径、裸命令与完全缺失，并屏蔽目录同名干扰", (t) => {
  const tmp = createTempDir(t, "equaxis-rg-resolve-");
  const binDir = path.join(tmp, "bin");
  const decoyDir = path.join(tmp, "decoy");
  const emptyHome = path.join(tmp, "home");
  const emptyRepo = path.join(tmp, "repo");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(decoyDir, { recursive: true });
  fs.mkdirSync(emptyHome, { recursive: true });
  fs.mkdirSync(emptyRepo, { recursive: true });

  const exeName = process.platform === "win32" ? "rg.exe" : "rg";
  // 干扰目录（同名文件夹绝不能被误判为可执行文件）
  fs.mkdirSync(path.join(decoyDir, exeName), { recursive: true });

  const fakeBin = path.join(binDir, exeName);
  fs.writeFileSync(fakeBin, "placeholder", "utf8");
  if (process.platform !== "win32") {
    fs.chmodSync(fakeBin, 0o755);
  }

  // 1. PATH-only 解析必须返回绝对路径，二次回传 resolveRgBinary({ rgPath }) 必须再次命中
  const pathEnv = {
    PATH: `${decoyDir}${path.delimiter}${binDir}`,
    HOME: emptyHome,
    USERPROFILE: emptyHome
  };
  const pathInfo = resolveRgBinaryInfo({ env: pathEnv, repoRoot: emptyRepo });
  assert.equal(pathInfo.mode, "path");
  assert.equal(path.isAbsolute(pathInfo.binaryPath), true);
  assert.equal(pathInfo.binaryPath, fs.realpathSync(fakeBin));
  assert.equal(resolveRgBinary({ rgPath: pathInfo.binaryPath, env: pathEnv, repoRoot: emptyRepo }), pathInfo.binaryPath);

  // 2. 即使显式传入裸命令 "rg" / "rg.exe"，也必须沿 PATH 解析为绝对路径
  const bareInfo = resolveRgBinaryInfo({ rgPath: exeName, env: pathEnv, repoRoot: emptyRepo });
  assert.equal(bareInfo.mode, "explicit-path");
  assert.equal(bareInfo.binaryPath, fs.realpathSync(fakeBin));

  // 3. EQUAXIS_RG_BIN 绝对路径模式
  const explicitInfo = resolveRgBinaryInfo({
    env: { EQUAXIS_RG_BIN: fakeBin, PATH: "", HOME: emptyHome, USERPROFILE: emptyHome },
    repoRoot: emptyRepo
  });
  assert.equal(explicitInfo.mode, "explicit");
  assert.equal(explicitInfo.binaryPath, fs.realpathSync(fakeBin));

  // 4. 含路径分隔符的错误显式路径绝不静默回退到 PATH
  const badExplicit = resolveRgBinaryInfo({
    rgPath: path.join(tmp, "missing", exeName),
    env: pathEnv,
    repoRoot: emptyRepo
  });
  assert.equal(badExplicit.mode, "missing");
  assert.equal(badExplicit.binaryPath, null);

  // 5. 完全移除 rg（隔离自定义 env 不串读宿主机 ~/.equaxis 或 ~/.pi）
  const missingInfo = resolveRgBinaryInfo({
    env: { PATH: "", HOME: emptyHome, USERPROFILE: emptyHome },
    repoRoot: emptyRepo
  });
  assert.equal(missingInfo.mode, "missing");
  assert.equal(missingInfo.binaryPath, null);
});

test(
  "#243-13 (BASE-07): bench-content-search 子进程在 PATH-only 与 EQUAXIS_RG_BIN 绝对路径模式下均通过二次探测并产出独立串行样本",
  { skip: SKIP_NO_RG || SKIP_NO_NATIVE },
  (t) => {
    const tmp = createTempDir(t, "equaxis-bench-modes-");
    const pathBinDir = path.join(tmp, "path-bin");
    const absBinDir = path.join(tmp, "abs-bin");
    const emptyHome = path.join(tmp, "home");
    fs.mkdirSync(pathBinDir, { recursive: true });
    fs.mkdirSync(absBinDir, { recursive: true });
    fs.mkdirSync(emptyHome, { recursive: true });

    const exeName = process.platform === "win32" ? "rg.exe" : "rg";
    const pathRgCopy = path.join(pathBinDir, exeName);
    const absRgCopy = path.join(absBinDir, exeName);
    fs.copyFileSync(REAL_RG_PATH, pathRgCopy);
    fs.copyFileSync(REAL_RG_PATH, absRgCopy);
    if (process.platform !== "win32") {
      fs.chmodSync(pathRgCopy, 0o755);
      fs.chmodSync(absRgCopy, 0o755);
    }

    const baseIsolatedEnv = {
      ...process.env,
      HOME: emptyHome,
      USERPROFILE: emptyHome,
      EQUAXIS_HOME: path.join(emptyHome, ".equaxis"),
      EQUAXIS_AGENT_DIR: path.join(emptyHome, ".equaxis", "agent"),
      PI_CODING_AGENT_DIR: path.join(emptyHome, ".pi", "agent")
    };
    delete baseIsolatedEnv.EQUAXIS_RG_BIN;

    // 模式 1：仅 PATH 提供 rg（复现原二次探测失败场景，现必须稳定通过）
    const resPathOnly = runBenchSubprocess({
      ...baseIsolatedEnv,
      PATH: buildMinimalSystemPath([pathBinDir])
    });
    assert.equal(resPathOnly.status, 0, `PATH-only bench failed: ${resPathOnly.stderr}`);
    const report1 = JSON.parse(resPathOnly.stdout);
    assert.equal(report1.rgResolution.available, true);
    assert.equal(report1.rgResolution.mode, "path");
    assert.equal(path.isAbsolute(report1.rgResolution.binaryPath), true);
    assert.equal(report1.engines.piGrepSingle.available, true);
    assert.equal(report1.engines.piGrepSingle.independentSerialRounds, 5);
    assert.equal(report1.engines.piGrepSingle.warm6QueriesSeqSamplesMs.length, 5);
    assert.equal(report1.engines.rgBatchSingleProcess.available, true);
    assert.equal(report1.engines.rgBatchSingleProcess.accuracyVsRg, "6/6");
    assert.ok(report1.engines.rgBatchSingleProcess.matchedHitTotal > 0);
    assert.equal(report1.engines.residentNativeBatch.accuracyVsRg, "6/6");
    assert.equal(report1.overlapOwnershipParity, true);
    assert.match(report1.soakNote, /--soak-hours 8/);

    // 模式 2：仅 EQUAXIS_RG_BIN 绝对路径提供 rg（PATH 无 rg）
    const resAbsOnly = runBenchSubprocess({
      ...baseIsolatedEnv,
      PATH: buildMinimalSystemPath([]),
      EQUAXIS_RG_BIN: absRgCopy
    });
    assert.equal(resAbsOnly.status, 0, `EQUAXIS_RG_BIN bench failed: ${resAbsOnly.stderr}`);
    const report2 = JSON.parse(resAbsOnly.stdout);
    assert.equal(report2.rgResolution.available, true);
    assert.equal(report2.rgResolution.mode, "explicit");
    assert.equal(report2.rgResolution.binaryPath, fs.realpathSync(absRgCopy));
    assert.equal(report2.engines.rgBatchSingleProcess.available, true);
    assert.equal(report2.engines.rgBatchSingleProcess.accuracyVsRg, "6/6");
    assert.equal(report2.engines.residentNativeBatch.accuracyVsRg, "6/6");
    assert.equal(report2.overlapOwnershipParity, true);
  }
);

test(
  "#243-13 (BASE-07): 完全移除 rg 时明确报告缺失并真实运行 equaxis-native 回退引擎（--require-rg 明确失败）",
  { skip: SKIP_NO_NATIVE },
  (t) => {
    const tmp = createTempDir(t, "equaxis-bench-missing-rg-");
    const emptyHome = path.join(tmp, "home");
    fs.mkdirSync(emptyHome, { recursive: true });

    const exeName = process.platform === "win32" ? "rg.exe" : "rg";
    const nodeDir = path.dirname(process.execPath);
    let noRgBinDir = nodeDir;
    if (fs.existsSync(path.join(nodeDir, exeName))) {
      noRgBinDir = path.join(tmp, "no-rg-bin");
      fs.mkdirSync(noRgBinDir, { recursive: true });
      const nodeLink = path.join(noRgBinDir, path.basename(process.execPath));
      fs.symlinkSync(process.execPath, nodeLink);
    }
    const noRgPathDirs = [noRgBinDir];
    if (process.platform === "win32") {
      const sysDir = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
      if (!fs.existsSync(path.join(sysDir, exeName))) noRgPathDirs.push(sysDir);
    }

    const noRgEnv = {
      ...process.env,
      PATH: noRgPathDirs.join(path.delimiter),
      HOME: emptyHome,
      USERPROFILE: emptyHome,
      EQUAXIS_HOME: path.join(emptyHome, ".equaxis"),
      EQUAXIS_AGENT_DIR: path.join(emptyHome, ".equaxis", "agent"),
      PI_CODING_AGENT_DIR: path.join(emptyHome, ".pi", "agent")
    };
    delete noRgEnv.EQUAXIS_RG_BIN;

    const fallbackRun = runBenchSubprocess(noRgEnv);
    assert.equal(fallbackRun.status, 0, `missing-rg fallback bench failed: ${fallbackRun.stderr}`);
    const report = JSON.parse(fallbackRun.stdout);
    assert.equal(report.rgResolution.available, false);
    assert.equal(report.rgResolution.mode, "missing");
    assert.equal(report.fallbackEngine, "rust-native");
    assert.equal(report.engines.piGrepSingle.available, false);
    assert.equal(report.engines.rgBatchSingleProcess.available, false);
    assert.equal(report.engines.residentNativeSingle.available, true);
    assert.equal(report.engines.residentNativeSingle.independentSerialRounds, 5);
    assert.equal(report.engines.residentNativeBatch.available, true);
    assert.ok(report.engines.residentNativeBatch.matchedHitTotal > 0);
    assert.ok(report.engines.residentNativeBatch.warmBatchP50Ms >= 0);

    const strictRun = runBenchSubprocess(noRgEnv, ["--require-rg"]);
    assert.notEqual(strictRun.status, 0);
    assert.match(strictRun.stderr, /ripgrep \(rg\) binary is not available/);
  }
);

test(
  "#243-13: 高命中压力、真实 rg 子进程在途 abort 与子进程退出零残留（含短时 soak 采样校验，排除 8h 长稳）",
  { skip: SKIP_NO_NATIVE },
  async (t) => {
    withIsolatedHome(t, "equaxis-bench-stress-");

    const stress = await runSearchStressSuite({
      repoRoot: REPO_ROOT,
      ...(REAL_RG_PATH ? { rgPath: REAL_RG_PATH } : {})
    });
    assert.equal(stress.ok, true);
    assert.equal(stress.totalCorpusHits, 6400);
    assert.equal(stress.highHitResults.native.q200Matches, 200);
    assert.equal(stress.highHitResults.native.q200Truncated, true);
    assert.equal(stress.highHitResults.native.q200LimitReached, true);
    assert.equal(stress.highHitResults.native.q500Matches, 500);
    assert.equal(stress.childCleanup.exitedCleanly, true);
    assert.deepEqual(stress.childCleanup.leftoverChildren, []);
    if (REAL_RG_PATH) {
      assert.equal(stress.highHitResults.rg.q200Matches, 200);
      assert.equal(stress.highHitResults.rg.q500Matches, 500);
      assert.equal(stress.abortResults.rg.cancelled, true);

      // 确定性验证：真实 rg 子进程启动存活后触发 AbortSignal，立即回收进程树且 registeredChildren 清空
      const ws = createTempDir(t, "equaxis-rg-live-abort-");
      for (let i = 0; i < 40; i += 1) {
        fs.writeFileSync(path.join(ws, `f_${i}.txt`), "ABORT_LIVE_RG_NEEDLE\n".repeat(400), "utf8");
      }
      const ac = new AbortController();
      let spawnedRgPid = null;
      let sawRegistered = false;
      const observingSpawn = (cmd, args, opts) => {
        const child = spawn(cmd, args, opts);
        spawnedRgPid = child.pid;
        setImmediate(() => {
          sawRegistered = registeredChildren().some((c) => c.pid === spawnedRgPid);
          ac.abort();
        });
        return child;
      };
      const rgAbortRes = await runSingleProcessRgBatch(
        { root: ws, queries: [{ id: "live-ab", pattern: "ABORT_LIVE_RG_NEEDLE", literal: true }] },
        { rgPath: REAL_RG_PATH, signal: ac.signal, spawnImpl: observingSpawn }
      );
      assert.equal(rgAbortRes.cancelled, true);
      assert.equal(sawRegistered, true, "spawnTracked must register active rg child PID before abort");
      assert.ok(spawnedRgPid && spawnedRgPid > 0);
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(isPidAlive(spawnedRgPid), false, "aborted rg child PID must be terminated");
      assert.deepEqual(
        registeredChildren().filter((c) => c.label.includes("search") || c.label.includes("rg")),
        []
      );
    }

    // 短时 soak 采样逻辑校验（完整 8 小时 OBS-04 长稳通过 `--soak-hours 8` 独立执行）
    const miniSoak = await runSearchMemorySoak({
      durationMs: 250,
      sampleIntervalMs: 80,
      repoRoot: REPO_ROOT,
      ...(REAL_RG_PATH ? { rgPath: REAL_RG_PATH } : {})
    });
    assert.equal(miniSoak.ok, true);
    assert.ok(miniSoak.sampleCount >= 1);
    assert.equal(miniSoak.leftoverChildrenCount, 0);
  }
);
