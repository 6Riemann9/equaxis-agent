import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-chk-mgr-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import {
  SHADOW_GC_INTERVAL,
  createTurnCheckpoint,
  diffTurnCheckpoint,
  listTurnCheckpoints,
  resetCheckpointGcCounters,
  restoreTurnCheckpoint
} from "../src/checkpoint-manager.mjs";

function makeTempDir(t, prefix = "equaxis-chk-mgr-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function resolveAvailableNativeBin() {
  const candidates = [
    process.env.EQUAXIS_NATIVE_BIN,
    path.resolve("crates", "equaxis-native", "target", "release", "equaxis-native.exe"),
    path.resolve("crates", "equaxis-native", "target", "release", "equaxis-native"),
    path.resolve("crates", "equaxis-native", "target", "debug", "equaxis-native.exe"),
    path.resolve("crates", "equaxis-native", "target", "debug", "equaxis-native")
  ].filter(Boolean);
  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand;
  }
  return null;
}

const realNativeBin = resolveAvailableNativeBin();

test(
  "Shadow Checkpoint 真实 Rust 引擎闭环：捕获 Bash 副作用新增/修改文件、列表、Diff、dryRun 与全量恢复",
  { skip: !realNativeBin ? "equaxis-native binary unavailable" : false },
  async (t) => {
    resetCheckpointGcCounters();
    const ws = makeTempDir(t, "equaxis-shadow-bridge-real-");
    fs.writeFileSync(path.join(ws, "tracked.txt"), "v1\n", "utf8");

    const runtime = { binaryPath: realNativeBin, disableAutoGc: true };
    const snap1 = await createTurnCheckpoint({ cwd: ws, label: "before-bash" }, runtime);
    assert.equal(snap1.backend, "shadow-git");
    assert.ok(snap1.id.startsWith("chk_"));

    // 模拟 bash 子命令同时修改已有文件并创建新文件
    execFileSync(
      process.execPath,
      [
        "-e",
        'const fs=require("fs"); fs.writeFileSync("tracked.txt","v2-bash\\n"); fs.writeFileSync("bash-created.txt","hello-bash\\n");'
      ],
      { cwd: ws, windowsHide: true }
    );
    assert.equal(fs.existsSync(path.join(ws, "bash-created.txt")), true);

    const listed = await listTurnCheckpoints({ cwd: ws }, runtime);
    assert.equal(listed.backend, "shadow-git");
    assert.equal(listed.checkpoints.length, 1);
    assert.equal(listed.checkpoints[0].id, snap1.id);

    const diffRes = await diffTurnCheckpoint({ cwd: ws, from: snap1.id }, runtime);
    assert.equal(diffRes.backend, "shadow-git");
    assert.ok(diffRes.files.some((f) => f.path === "tracked.txt" && f.status === "modified"));
    assert.ok(diffRes.files.some((f) => f.path === "bash-created.txt" && f.status === "added"));
    assert.match(diffRes.unifiedDiff, /v2-bash/);

    // dryRun 不改动工作区文件
    const dryRes = await restoreTurnCheckpoint({ cwd: ws, id: snap1.id, dryRun: true }, runtime);
    assert.equal(dryRes.dryRun, true);
    assert.ok(dryRes.restoredFiles.includes("tracked.txt"));
    assert.ok(dryRes.deletedFiles.includes("bash-created.txt"));
    assert.match(dryRes.previewHash, /^shadow-v1:[a-f0-9]{64}$/);
    assert.equal(fs.readFileSync(path.join(ws, "tracked.txt"), "utf8"), "v2-bash\n");
    assert.equal(fs.existsSync(path.join(ws, "bash-created.txt")), true);

    // 预览后外部改动同一新增文件，文件清单保持不变也必须停下。
    const edited = path.join(ws, "bash-created.txt");
    fs.writeFileSync(edited, "human edit\n");
    const request = { cwd: ws, id: snap1.id, dryRun: false, previewHash: dryRes.previewHash };
    await assert.rejects(restoreTurnCheckpoint(request, runtime), /CHECKPOINT_PREVIEW_CHANGED/);
    assert.equal(fs.readFileSync(edited, "utf8"), "human edit\n");
    assert.equal(fs.readFileSync(path.join(ws, "tracked.txt"), "utf8"), "v2-bash\n");
    const latest = await restoreTurnCheckpoint({ cwd: ws, id: snap1.id, dryRun: true }, runtime);

    // 确认时出现同名兼容快照，不允许原生回滚切换至另一套后端。
    await createTurnCheckpoint({ cwd: ws, id: snap1.id, files: ["tracked.txt"] }, { forceFallback: true });
    const confirmed = { ...request, previewHash: latest.previewHash };
    await assert.rejects(restoreTurnCheckpoint(confirmed, { forceFallback: true }), /CHECKPOINT_PREVIEW_UNSUPPORTED/);
    assert.equal(fs.readFileSync(edited, "utf8"), "human edit\n");
    const restored = await restoreTurnCheckpoint(confirmed, runtime);
    assert.equal(restored.backend, "shadow-git");
    assert.equal(restored.ok, true);
    assert.equal(restored.dryRun, false);
    assert.equal(fs.readFileSync(path.join(ws, "tracked.txt"), "utf8"), "v1\n");
    assert.equal(fs.existsSync(path.join(ws, "bash-created.txt")), false);
  }
);

test("当 equaxis-native 不可用时无缝自动降级至 workspace-guard 单文件快照并支持 dryRun", async (t) => {
  const ws = makeTempDir(t, "equaxis-shadow-fallback-");
  const target = path.join(ws, "module.mjs");
  fs.writeFileSync(target, "export const v = 1;\n", "utf8");

  const unavailableOpts = {
    repoRoot: os.tmpdir(),
    explicitPath: path.join(os.tmpdir(), "missing-equaxis-native.exe"),
    existsSyncImpl: () => false,
    env: {}
  };

  // createTurnCheckpoint dryRun 不写入真实快照
  const dryCreate = await createTurnCheckpoint({ cwd: ws, label: "dry", dryRun: true }, unavailableOpts);
  assert.equal(dryCreate.dryRun, true);
  assert.equal(dryCreate.backend, "workspace-guard");
  assert.equal((await listTurnCheckpoints({ cwd: ws }, unavailableOpts)).checkpoints.length, 0);

  // 真实降级创建快照
  const snap = await createTurnCheckpoint({ cwd: ws, label: "fallback-snap" }, unavailableOpts);
  assert.equal(snap.backend, "workspace-guard");
  assert.ok(snap.id.startsWith("chk_"));

  fs.writeFileSync(target, "export const v = 999;\n", "utf8");

  const list = await listTurnCheckpoints({ cwd: ws }, unavailableOpts);
  assert.equal(list.backend, "workspace-guard");
  assert.equal(list.checkpoints.length, 1);
  assert.equal(list.checkpoints[0].id, snap.id);

  const diff = await diffTurnCheckpoint({ cwd: ws, from: snap.id }, unavailableOpts);
  assert.equal(diff.backend, "workspace-guard");
  assert.equal(diff.files.length, 1);
  assert.equal(diff.files[0].path, "module.mjs");
  assert.match(diff.unifiedDiff, /v = 999/);

  const dryRestore = await restoreTurnCheckpoint({ cwd: ws, id: snap.id, dryRun: true }, unavailableOpts);
  assert.equal(dryRestore.dryRun, true);
  assert.deepEqual(dryRestore.restoredFiles, ["module.mjs"]);
  assert.equal(fs.readFileSync(target, "utf8"), "export const v = 999;\n");

  const realRestore = await restoreTurnCheckpoint({ cwd: ws, id: snap.id, dryRun: false }, unavailableOpts);
  assert.equal(realRestore.ok, true);
  assert.equal(realRestore.backend, "workspace-guard");
  assert.deepEqual(realRestore.restoredFiles, ["module.mjs"]);
  assert.equal(fs.readFileSync(target, "utf8"), "export const v = 1;\n");
});

test("每累计 50 次快照异步触发 git gc --auto --prune=7.days.ago，且仅当 shadowDir 为合法 Git 仓时执行", async (t) => {
  resetCheckpointGcCounters();
  assert.equal(SHADOW_GC_INTERVAL, 50);

  const ws = makeTempDir(t, "equaxis-shadow-gc-");
  const validShadow = path.join(ws, ".pi", "runtime", "shadow-checkpoints", "repo.git");
  fs.mkdirSync(path.join(validShadow, "objects"), { recursive: true });
  fs.writeFileSync(path.join(validShadow, "HEAD"), "ref: refs/heads/checkpoints\n", "utf8");

  const invalidShadow = path.join(ws, ".pi", "runtime", "shadow-checkpoints", "not-a-repo.git");
  fs.mkdirSync(invalidShadow, { recursive: true });

  const gcCalls = [];
  const gcSpawnImpl = (command, args, options) => {
    gcCalls.push({ command, args, options });
    const child = new EventEmitter();
    child.pid = 51515;
    child.unref = () => {};
    return child;
  };

  let seq = 0;
  const makeRpc = (shadowDir) => async (method) => {
    if (method === "checkpoint.snapshot") {
      seq += 1;
      return {
        id: `chk_${seq}`, commit: `c_${seq}`, label: "gc-test",
        createdAt: new Date().toISOString(), fileCount: 1, changedCount: 1,
        skippedLargeFiles: 0, shadowDir, elapsedMs: 1
      };
    }
    return {};
  };

  // 无效 git 目录即使到达第 50 次也不应触发 git gc
  for (let i = 0; i < 50; i += 1) {
    await createTurnCheckpoint(
      { cwd: ws, label: `invalid-${i}` },
      { rpcImpl: makeRpc(invalidShadow), gcSpawnImpl }
    );
  }
  assert.equal(gcCalls.length, 0);

  // 合法 shadowDir 前 49 次不触发，第 50 次精准触发且带 windowsHide: true
  for (let i = 0; i < 49; i += 1) {
    const r = await createTurnCheckpoint(
      { cwd: ws, label: `valid-${i}` },
      { rpcImpl: makeRpc(validShadow), gcSpawnImpl }
    );
    assert.equal(r.gcScheduled, undefined);
  }
  assert.equal(gcCalls.length, 0);

  const r50 = await createTurnCheckpoint(
    { cwd: ws, label: "valid-49" },
    { rpcImpl: makeRpc(validShadow), gcSpawnImpl }
  );
  assert.equal(r50.gcScheduled, true);
  assert.equal(gcCalls.length, 1);
  assert.equal(gcCalls[0].command, "git");
  assert.deepEqual(gcCalls[0].args, ["--git-dir", path.resolve(validShadow), "gc", "--auto", "--prune=7.days.ago"]);
  assert.equal(gcCalls[0].options.windowsHide, true);
});

test("NativeClient 桥接适配器支持 mock 代理与二进制缺失自动降级", async (t) => {
  const ws = makeTempDir(t, "equaxis-shadow-nc-");
  fs.writeFileSync(path.join(ws, "a.txt"), "hello\n", "utf8");

  const calls = [];
  const mockNc = {
    async checkpointList(params) {
      calls.push(params);
      return { checkpoints: [{ id: "chk_nc_1", commit: "abc", label: "via-nc", createdAt: "2026-12-06T00:00:00Z", fileCount: 1, changedCount: 1, skippedLargeFiles: 0 }], shadowDir: "/s.git", elapsedMs: 2 };
    }
  };
  const viaNc = await listTurnCheckpoints({ cwd: ws }, { nativeClient: mockNc });
  assert.equal(viaNc.backend, "shadow-git");
  assert.equal(viaNc.checkpoints[0].id, "chk_nc_1");
  assert.equal(calls.length, 1);

  const unavailableNc = {
    getBinaryResolution: () => ({ path: null, candidates: [] }),
    isRunning: () => false
  };
  const fallbackSnap = await createTurnCheckpoint({ cwd: ws, label: "nc-fallback" }, { nativeClient: unavailableNc });
  assert.equal(fallbackSnap.backend, "workspace-guard");
});

test("shadow-git 为空时合并并优先路由 .pi/runtime/checkpoints/chk_* 工具链降级快照", async (t) => {
  const ws = makeTempDir(t, "equaxis-shadow-merged-");
  const srcDir = path.join(ws, "src");
  fs.mkdirSync(srcDir, { recursive: true });
  const mathFile = path.join(srcDir, "math.mjs");
  fs.writeFileSync(mathFile, "export const v = 1;\n", "utf8");

  const unavailableNc = {
    getBinaryResolution: () => ({ path: null, candidates: [] }),
    isRunning: () => false
  };
  const created = await createTurnCheckpoint(
    { cwd: ws, id: "chk_tool_1", label: "edit src/math.mjs", files: ["src/math.mjs"] },
    { nativeClient: unavailableNc }
  );
  assert.equal(created.id, "chk_tool_1");

  fs.writeFileSync(mathFile, "export const v = 2;\nexport const w = 3;\n", "utf8");

  const mockNcWithEmptyShadow = {
    async checkpointList() {
      return { checkpoints: [], shadowDir: "/s.git", elapsedMs: 1 };
    },
    async checkpointDiff() {
      throw new Error("should not call shadow-git checkpointDiff for workspace-guard chk_tool_1");
    },
    async checkpointRestore() {
      throw new Error("should not call shadow-git checkpointRestore for workspace-guard chk_tool_1");
    }
  };

  const listed = await listTurnCheckpoints({ cwd: ws }, { nativeClient: mockNcWithEmptyShadow });
  assert.equal(listed.backend, "workspace-guard");
  assert.equal(listed.checkpoints.length, 1);
  assert.equal(listed.checkpoints[0].id, "chk_tool_1");

  const diffRes = await diffTurnCheckpoint({ cwd: ws, from: "chk_tool_1" }, { nativeClient: mockNcWithEmptyShadow });
  assert.equal(diffRes.backend, "workspace-guard");
  assert.ok(diffRes.files.some((f) => f.path === "src/math.mjs" && f.status === "modified"));
  assert.match(diffRes.unifiedDiff, /w = 3/);

  const dryRes = await restoreTurnCheckpoint(
    { cwd: ws, id: "chk_tool_1", dryRun: true },
    { nativeClient: mockNcWithEmptyShadow }
  );
  assert.equal(dryRes.backend, "workspace-guard");
  assert.equal(dryRes.dryRun, true);
  assert.ok(dryRes.restoredFiles.includes("src/math.mjs"));

  const restored = await restoreTurnCheckpoint(
    { cwd: ws, id: "chk_tool_1", dryRun: false },
    { nativeClient: mockNcWithEmptyShadow }
  );
  assert.equal(restored.backend, "workspace-guard");
  assert.equal(restored.ok, true);
  assert.equal(fs.readFileSync(mathFile, "utf8"), "export const v = 1;\n");
});
