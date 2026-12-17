import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assertCleanBundledPiSettings,
  parseArgs as parseStageArgs,
  stageDesktopResources
} from "../desktop/scripts/stage-package.mjs";
import {
  assertReleasePiHygiene,
  runEquaxisProductCli
} from "../scripts/equaxis-product.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");

const CLEAN_SETTINGS = {
  defaultThinkingLevel: "off",
  compaction: {
    enabled: true,
    reserveTokens: 100000,
    keepRecentTokens: 64000
  },
  packages: ["npm:billion-context-pi"]
};

function createTempRepo(t, settingsObj = CLEAN_SETTINGS) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-stage-hygiene-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  if (settingsObj !== null) {
    fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".pi", "settings.json"),
      `${JSON.stringify(settingsObj, null, 2)}\n`,
      "utf8"
    );
  }
  return dir;
}

function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    windowsHide: true,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
}

function initCleanGitRepo(t, settingsObj = CLEAN_SETTINGS) {
  const dir = createTempRepo(t, settingsObj);
  runGit(dir, ["init"]);
  runGit(dir, ["config", "user.email", "stage-hygiene@equaxis.local"]);
  runGit(dir, ["config", "user.name", "Equaxis Stage Hygiene"]);
  runGit(dir, ["add", "--", ".pi/settings.json"]);
  runGit(dir, ["-c", "commit.gpgsign=false", "commit", "-m", "chore: clean settings"]);
  return dir;
}

test("assertCleanBundledPiSettings 拦截包含 defaultProvider 或 defaultModel 的 .pi/settings.json", (t) => {
  const withProvider = createTempRepo(t, {
    ...CLEAN_SETTINGS,
    defaultProvider: "magpie"
  });
  assert.throws(
    () => assertCleanBundledPiSettings(withProvider),
    (err) => err instanceof Error && /defaultProvider/.test(err.message) && /打包门禁失败/.test(err.message)
  );

  const withModel = createTempRepo(t, {
    ...CLEAN_SETTINGS,
    defaultModel: "upstream-a/Kimi-K3"
  });
  assert.throws(
    () => assertCleanBundledPiSettings(withModel),
    (err) => err instanceof Error && /defaultModel/.test(err.message)
  );

  const withBoth = createTempRepo(t, {
    defaultProvider: "openai-inprior",
    defaultModel: "gpt-5.5"
  });
  assert.throws(
    () => assertCleanBundledPiSettings(withBoth),
    (err) => err instanceof Error && /defaultProvider/.test(err.message) && /defaultModel/.test(err.message)
  );

  const missingDir = createTempRepo(t, null);
  assert.throws(
    () => assertCleanBundledPiSettings(missingDir),
    (err) => err instanceof Error && /缺少必要配置文件/.test(err.message)
  );
});

test("assertCleanBundledPiSettings 拦截未提交或已暂存的 .pi/ git 变更（即使未含 defaultProvider）", (t) => {
  const gitRepo = initCleanGitRepo(t, CLEAN_SETTINGS);
  const settingsPath = path.join(gitRepo, ".pi", "settings.json");

  // 1. 修改 .pi/settings.json 但不提交，也未加 defaultProvider/defaultModel
  const modified = {
    ...CLEAN_SETTINGS,
    compaction: {
      ...CLEAN_SETTINGS.compaction,
      reserveTokens: 90000
    }
  };
  fs.writeFileSync(settingsPath, `${JSON.stringify(modified, null, 2)}\n`, "utf8");

  assert.throws(
    () => assertCleanBundledPiSettings(gitRepo),
    (err) => err instanceof Error && /未提交工作区变更/.test(err.message) && /--skip-git-check/.test(err.message)
  );

  // 2. git add 暂存但未提交时同样拦截（git diff --cached --exit-code -- .pi/）
  runGit(gitRepo, ["add", "--", ".pi/settings.json"]);
  assert.throws(
    () => assertCleanBundledPiSettings(gitRepo),
    (err) => err instanceof Error && /已暂存未提交变更/.test(err.message)
  );

  // 3. 显式传入 skipGitCheck 时放行仅字段洁净的配置，但仍拦截含 defaultProvider 的配置
  assert.doesNotThrow(() => assertCleanBundledPiSettings(gitRepo, { skipGitCheck: true }));

  fs.writeFileSync(
    settingsPath,
    `${JSON.stringify({ ...CLEAN_SETTINGS, defaultProvider: "magpie" }, null, 2)}\n`,
    "utf8"
  );
  assert.throws(
    () => assertCleanBundledPiSettings(gitRepo, { skipGitCheck: true }),
    (err) => err instanceof Error && /defaultProvider/.test(err.message)
  );
});

test("assertCleanBundledPiSettings 放行干净 git 仓库下的洁净 .pi/settings.json（含基线 defaultThinkingLevel）", (t) => {
  const gitRepo = initCleanGitRepo(t, CLEAN_SETTINGS);
  assert.doesNotThrow(() => assertCleanBundledPiSettings(gitRepo));

  // 当前真实仓库中的 .pi/settings.json 也必须不含 defaultProvider/defaultModel
  assert.doesNotThrow(() => assertCleanBundledPiSettings(repoRoot, { skipGitCheck: true }));
});

test("stageDesktopResources 解析 --skip-git-check 并在清理输出目录及暂存 copyEntries 前阻断脏配置", (t) => {
  assert.equal(parseStageArgs([]).skipGitCheck, false);
  assert.equal(parseStageArgs(["--skip-git-check"]).skipGitCheck, true);

  const dirtyRepo = initCleanGitRepo(t, {
    ...CLEAN_SETTINGS,
    defaultProvider: "magpie",
    defaultModel: "kimi-k3"
  });
  const fakeNative = path.join(dirtyRepo, "fake-native.bin");
  fs.writeFileSync(fakeNative, "native-placeholder", "utf8");

  const outDir = path.join(dirtyRepo, "out-resources");
  const sentinelPath = path.join(outDir, "keep.txt");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(sentinelPath, "must-not-be-deleted-before-hygiene-gate", "utf8");

  assert.throws(
    () =>
      stageDesktopResources({
        repoRoot: dirtyRepo,
        outDir,
        skipNpmInstall: true,
        nativeBin: fakeNative
      }),
    (err) => err instanceof Error && /defaultProvider/.test(err.message)
  );

  assert.equal(fs.existsSync(sentinelPath), true, "门禁失败时不应破坏既有 outDir");
});

test("stageDesktopResources 在干净仓库放行暂存，并在未提交 .pi/ 改动时拦截（支持 skipGitCheck 显式放行）", (t) => {
  const cleanRepo = createTempRepo(t, CLEAN_SETTINGS);
  for (const relFile of [
    "package.json",
    "package-lock.json",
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
    const abs = path.join(cleanRepo, relFile);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, relFile.endsWith(".json") ? "{}\n" : "export {};\n", "utf8");
  }

  runGit(cleanRepo, ["init"]);
  runGit(cleanRepo, ["config", "user.email", "stage-hygiene@equaxis.local"]);
  runGit(cleanRepo, ["config", "user.name", "Equaxis Stage Hygiene"]);
  runGit(cleanRepo, ["add", "--", ".pi/", "package.json", "package-lock.json", "src/", "scripts/", "packages/"]);
  runGit(cleanRepo, ["-c", "commit.gpgsign=false", "commit", "-m", "chore: clean stage fixture"]);

  const fakeNative = path.join(cleanRepo, "fake-native.bin");
  fs.writeFileSync(fakeNative, "native-placeholder", "utf8");
  const outDir = path.join(cleanRepo, "out-clean");

  const staged = stageDesktopResources({
    repoRoot: cleanRepo,
    outDir,
    skipNpmInstall: true,
    nativeBin: fakeNative
  });
  assert.equal(staged.outDir, outDir);
  assert.equal(fs.existsSync(path.join(outDir, "runtime", ".pi", "settings.json")), true);

  // 未提交修改 .pi/settings.json 时默认被 git diff 门禁拦截
  fs.writeFileSync(
    path.join(cleanRepo, ".pi", "settings.json"),
    `${JSON.stringify({ ...CLEAN_SETTINGS, packages: ["npm:temp-edit"] }, null, 2)}\n`,
    "utf8"
  );
  assert.throws(
    () =>
      stageDesktopResources({
        repoRoot: cleanRepo,
        outDir,
        skipNpmInstall: true,
        nativeBin: fakeNative
      }),
    (err) => err instanceof Error && /未提交工作区变更/.test(err.message)
  );

  // 显式传入 skipGitCheck: true 时允许只读/调试暂存
  assert.doesNotThrow(() =>
    stageDesktopResources({
      repoRoot: cleanRepo,
      outDir,
      skipNpmInstall: true,
      skipGitCheck: true,
      nativeBin: fakeNative
    })
  );
});

test("equaxis-product.mjs release 门禁拦截脏配置与未提交 .pi/ 变更，且不误伤无 settings 的模拟目录", (t) => {
  // 1. 模拟最小目录（不含 .pi/settings.json 与 .git，如 productization.test.mjs）应放行
  const mockWithoutSettings = createTempRepo(t, null);
  assert.doesNotThrow(() => assertReleasePiHygiene(mockWithoutSettings));

  // 2. 含私有 defaultProvider 的仓库执行 release 时立即 fail-closed 返回非零退出码
  const dirtyProviderRepo = initCleanGitRepo(t, {
    ...CLEAN_SETTINGS,
    defaultProvider: "magpie"
  });
  const errors1 = [];
  const exitCode1 = runEquaxisProductCli(["release"], {
    projectRoot: dirtyProviderRepo,
    cwd: dirtyProviderRepo,
    stderr: (msg) => errors1.push(msg)
  });
  assert.equal(exitCode1, 1);
  assert.ok(errors1.some((line) => line.includes("defaultProvider") && line.includes("Equaxis release failed")));

  // 3. .pi/ 存在未提交改动时执行 release 同样 fail-closed 返回非零退出码
  const dirtyGitRepo = initCleanGitRepo(t, CLEAN_SETTINGS);
  fs.writeFileSync(
    path.join(dirtyGitRepo, ".pi", "settings.json"),
    `${JSON.stringify({ ...CLEAN_SETTINGS, packages: ["npm:local-debug"] }, null, 2)}\n`,
    "utf8"
  );
  const errors2 = [];
  const exitCode2 = runEquaxisProductCli(["release"], {
    projectRoot: dirtyGitRepo,
    cwd: dirtyGitRepo,
    stderr: (msg) => errors2.push(msg)
  });
  assert.equal(exitCode2, 1);
  assert.ok(errors2.some((line) => line.includes("未提交工作区变更")));
});

test("verify.yml 注入测试端口隔离 EQUAXIS_HUB_PORT=0 并校验 .pi/settings.json 洁净", () => {
  const verifyText = fs.readFileSync(path.join(repoRoot, ".github", "workflows", "verify.yml"), "utf8");

  assert.match(verifyText, /fs\.readFileSync\(["']\.pi\/settings\.json["']/);
  assert.match(verifyText, /defaultProvider/);
  assert.match(verifyText, /defaultModel/);

  for (const stepName of [
    "Root Node test suite",
    "Protocol regression",
    "Desktop test suite",
    "Desktop Electron E2E regression (Playwright · Linux)",
    "Desktop Electron E2E regression (Playwright · Windows)"
  ]) {
    const escaped = stepName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const blockMatch = verifyText.match(new RegExp(`- name: ${escaped}[\\s\\S]*?run:`));
    assert.ok(blockMatch, `verify.yml 缺少步骤 ${stepName}`);
    assert.match(blockMatch[0], /EQUAXIS_HUB_PORT:\s*["']0["']/, `${stepName} 必须设置 EQUAXIS_HUB_PORT: "0"`);
  }
});
