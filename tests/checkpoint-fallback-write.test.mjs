import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-checkpoint-fallback-home-");
});
after(async () => {
  await suiteHome?.restore();
});
import { createWriteTool } from "@earendil-works/pi-coding-agent";
import { resolveProjectRuntimeDir } from "#protocol/equaxis-paths";
import { checkpointIdFor, createCheckpoint } from "#sandbox/workspace-guard";
import { createTurnCheckpoint, diffTurnCheckpoint, restoreTurnCheckpoint } from "../src/checkpoint-manager.mjs";
import { snapshotToolCheckpoint } from "../src/harness/session-state.mjs";

const runtime = { forceFallback: true };

function workspace(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-checkpoint-"));
  const cwd = path.join(base, "workspace");
  fs.mkdirSync(cwd);
  const previous = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = path.join(base, "home");
  t.after(() => {
    if (previous === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = previous;
    fs.rmSync(base, { recursive: true, force: true });
  });
  return cwd;
}

async function writeTool(cwd, file, content, { complete = true, beforeComplete } = {}) {
  const toolCallId = "create-" + file;
  const input = { path: file, content };
  const confirmWrite = snapshotToolCheckpoint({
    event: { toolName: "write", toolCallId, input }, ctx: { cwd }, state: {}, config: {},
    projectRoot: cwd, trace() {}
  });
  await createWriteTool(cwd).execute(toolCallId, input);
  beforeComplete?.();
  if (complete) confirmWrite?.();
  return checkpointIdFor(toolCallId);
}

test("成功写入的新文件可随工具快照和整轮快照预览、回滚，其他新增文件保持不动", async (t) => {
  const cwd = workspace(t);
  fs.writeFileSync(path.join(cwd, "unchanged"), "same");
  const snap = await createTurnCheckpoint({ cwd }, runtime);
  const name = "docs/变更记录.md";
  const id = await writeTool(cwd, name, "测试\n");
  const personal = path.join(cwd, "personal.md");
  fs.writeFileSync(personal, "mine");
  for (const target of [id, snap.id]) {
    const diff = await diffTurnCheckpoint({ cwd, from: target }, runtime);
    assert.deepEqual(diff.files.map((f) => [f.path, f.status]), [[name, "added"]]);
    const preview = await restoreTurnCheckpoint({ cwd, id: target, dryRun: true }, runtime);
    assert.deepEqual(preview.deletedFiles, [name]);
    assert.deepEqual(preview.restoredFiles, []);
    assert.equal(fs.readFileSync(path.join(cwd, name), "utf8"), "测试\n");
  }
  const preview = await restoreTurnCheckpoint({ cwd, id: snap.id, dryRun: true }, runtime);
  const result = await restoreTurnCheckpoint({ cwd, id: snap.id, previewHash: preview.previewHash }, runtime);
  assert.deepEqual(result.deletedFiles, preview.deletedFiles);
  assert.deepEqual(result.restoredFiles, preview.restoredFiles);
  assert.equal(fs.existsSync(path.join(cwd, name)), false);
  assert.equal(fs.readFileSync(personal, "utf8"), "mine");
  assert.deepEqual((await restoreTurnCheckpoint({ cwd, id }, runtime)).deletedFiles, []);
});

test("预览后文件有变化时拒绝整批回滚，重新预览可见保留文件", async (t) => {
  const cwd = workspace(t);
  const prior = path.join(cwd, "before");
  fs.writeFileSync(prior, "old");
  const { id } = await createTurnCheckpoint({ cwd }, runtime);
  fs.writeFileSync(prior, "new");
  await writeTool(cwd, "added", "agent");
  const preview = await restoreTurnCheckpoint({ cwd, id, dryRun: true }, runtime);
  assert.match(preview.previewHash, /^[a-f0-9]{64}$/);
  fs.writeFileSync(path.join(cwd, "added"), "human");
  await assert.rejects(restoreTurnCheckpoint({ cwd, id, previewHash: preview.previewHash }, runtime), /CHECKPOINT_PREVIEW_CHANGED/);
  assert.equal(fs.readFileSync(prior, "utf8"), "new");
  for (const dryRun of [true, false]) {
    const res = await restoreTurnCheckpoint({ cwd, id, dryRun }, runtime);
    assert.deepEqual(res.deletedFiles, []);
    assert.deepEqual(res.retainedFiles, ["added"]);
    assert.deepEqual(res.restoredFiles, ["before"]);
  }
  assert.equal(fs.readFileSync(path.join(cwd, "added"), "utf8"), "human");
  assert.equal(fs.readFileSync(prior, "utf8"), "old");
});

test("未完成、写入内容不符、同名替换、硬链接、凭据错配和旧快照都不授权删除", async (t) => {
  const cwd = workspace(t);
  const cases = [
    ["incomplete", { complete: false }],
    ["mismatch", { beforeComplete: () => fs.writeFileSync(path.join(cwd, "mismatch"), "other") }],
    ["replaced"], ["linked"], ["moved-proof"], ["legacy"]
  ];
  for (const [file, opts] of cases) {
    const filePath = path.join(cwd, file);
    let id = await writeTool(cwd, file, "agent", opts);
    if (file === "replaced") {
      fs.renameSync(filePath, filePath + ".old");
      fs.writeFileSync(filePath, "agent");
    }
    if (file === "linked") fs.linkSync(filePath, filePath + ".hard");
    if (file === "moved-proof") {
      const globalDir = resolveProjectRuntimeDir(cwd, { defaultSubdir: "checkpoints" });
      const meta = JSON.parse(fs.readFileSync(path.join(globalDir, id, "meta.json"), "utf8"));
      id = "other-checkpoint";
      fs.mkdirSync(path.join(globalDir, id));
      fs.writeFileSync(path.join(globalDir, id, "meta.json"), JSON.stringify({ ...meta, id }));
    }
    if (file === "legacy") {
      const globalDir = resolveProjectRuntimeDir(cwd, { defaultSubdir: "checkpoints" });
      const localDir = path.join(cwd, ".pi", "runtime", "checkpoints");
      fs.mkdirSync(localDir, { recursive: true });
      fs.renameSync(path.join(globalDir, id), path.join(localDir, id));
    }
    for (const dryRun of [true, false]) {
      const res = await restoreTurnCheckpoint({ cwd, id, dryRun }, runtime);
      assert.deepEqual(res.deletedFiles, []);
      assert.deepEqual(res.retainedFiles, [file]);
      assert.equal(fs.existsSync(filePath), true);
    }
  }
});

test("批量回滚在预检失败时不会部分覆盖现有文件", async (t) => {
  const cwd = workspace(t);
  const files = ["A", "B"].map((name) => path.join(cwd, name));
  for (const file of files) fs.writeFileSync(file, "before");
  const { id } = await createTurnCheckpoint({ cwd, files }, runtime);
  for (const file of files) fs.writeFileSync(file, "after");
  const globalDir = resolveProjectRuntimeDir(cwd, { defaultSubdir: "checkpoints" });
  fs.unlinkSync(path.join(globalDir, id, "files", "B"));
  for (const dryRun of [true, false]) {
    await assert.rejects(restoreTurnCheckpoint({ cwd, id, dryRun }, runtime), /backup file missing/);
    for (const file of files) assert.equal(fs.readFileSync(file, "utf8"), "after");
  }
});

test("旧记录没有写入证明时保留同名目录，空文件也能安全恢复", async (t) => {
  const cwd = workspace(t);
  const dir = path.join(cwd, "folder");
  createCheckpoint({ projectRoot: cwd, id: "old", files: [dir] });
  fs.mkdirSync(dir);
  const res = await restoreTurnCheckpoint({ cwd, id: "old" }, runtime);
  assert.deepEqual(res.retainedFiles, ["folder"]);
  assert.ok(fs.statSync(dir).isDirectory());
  const id = await writeTool(cwd, "blank", "");
  assert.deepEqual((await restoreTurnCheckpoint({ cwd, id }, runtime)).deletedFiles, ["blank"]);
});
