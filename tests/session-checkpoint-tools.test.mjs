import test from "node:test";
import assert from "node:assert/strict";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-sess-chk-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
function temp(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "eq-roadmap-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 4 }));
  return cwd;
}

import { undoSessionFile, undoSessionBatch, listSessionEditedFiles, diffSessionCheckpoint } from "../src/session-checkpoint.mjs";
import { snapshotToolCheckpoint } from "../src/harness/session-state.mjs";
import { defaultToolCatalog } from "../src/tool-catalog.mjs";
import { resolveEquaxisProjectDataDir } from "#protocol/equaxis-paths";
import { createCheckpoint, listCheckpoints, renameSyncWithRetry } from "#sandbox/workspace-guard";
import { listTurnCheckpoints } from "../src/checkpoint-manager.mjs";
import { randomUUID } from "node:crypto";

function record(cwd, toolName, input, work, id = "s") {
  const confirm = snapshotToolCheckpoint({ event: { toolName, input, toolCallId: randomUUID() },
    ctx: { cwd, sessionManager: { getSessionId: () => id } }, state: {}, config: {}, projectRoot: cwd, trace() {} });
  work();
  confirm();
}

test("graph and AST rank for intent without displacing explicitly requested tools", () => {
  for (const [q, name] of [["调用链影响面", "code_graph_query"], ["跨文件重命名", "ast_rename"],
    ["大文件截断定位", "code_graph_query"], ["lsp_query 跨文件重构", "lsp_query"], ["multi_edit refactor","multi_edit"]]) {
    assert.equal(defaultToolCatalog.search(q)[0].name, name);
  }
});

test("multi-file edit, isolated session diff, guarded single file undo and undo history", async t => {
  const cwd = temp(t);
  const a = path.join(cwd,"a.js"), b = path.join(cwd,"b.js");
  const opts = { projectRoot: cwd, sessionId: "s", path: "a.js" };
  fs.writeFileSync(a,"original");
  fs.writeFileSync(b,"old");
  record(cwd, "multi_edit", { files: [{path:a},{path:b}] }, () => {
    fs.writeFileSync(a, "first"); fs.writeFileSync(b,"other");
  });
  assert.equal(listSessionEditedFiles(opts).length,2);
  assert.match(diffSessionCheckpoint(opts).unifiedDiff, /-original[\s\S]*\+first/);
  assert.equal(undoSessionFile({...opts,sessionId:"other"}).code,"NOT_MODIFIED_IN_SESSION");
  const dry = undoSessionFile({...opts,dryRun:true});
  assert.equal(fs.readFileSync(a,"utf8"),"first");
  assert.equal(undoSessionFile({...opts,previewHash:"stale"}).code,"PREVIEW_MISMATCH");
  assert.equal(undoSessionFile({...opts,previewHash:dry.previewHash}).ok,true);
  assert.equal(fs.readFileSync(a,"utf8"),"original");
  assert.equal(fs.readFileSync(b,"utf8"),"other");
  const latest=listCheckpoints(opts)[0];
  assert.match(latest.reason,/agent-undo/);
  const timeline=await listTurnCheckpoints({cwd});
  assert.ok(timeline.checkpoints.some(c=>c.id===latest.id));
  fs.writeFileSync(b,"manual");
  assert.equal(undoSessionFile({...opts,path:b}).code,"USER_MODIFICATION_CONFLICT");
  assert.equal(fs.readFileSync(b,"utf8"),"manual");
  assert.throws(()=>undoSessionFile({...opts,path:".git/config"}));
  assert.throws(()=>undoSessionFile({...opts,path:"../other"}));
});

test("new file uses a creation receipt, handles repeated edits and link rejection",t=>{
  const cwd=temp(t), file=path.join(cwd,"new.js");
  const opts={projectRoot:cwd,sessionId:"s",path:file};
  record(cwd,"write",{path:file,content:"created"},()=>fs.writeFileSync(file,"created"));
  fs.linkSync(file,path.join(cwd,"link.js"));
  assert.throws(()=>undoSessionFile(opts));
  fs.unlinkSync(path.join(cwd,"link.js"));
  fs.writeFileSync(file,"updated");
  assert.equal(undoSessionFile(opts).code,"USER_MODIFICATION_CONFLICT");
  const next=path.join(cwd,"two.js");
  record(cwd,"write",{path:next,content:"hello"},()=>fs.writeFileSync(next,"hello"));
  assert.equal(undoSessionFile({...opts,path:next}).ok,true);
  assert.equal(fs.existsSync(next),false);
  record(cwd,"edit",{path:file},()=>fs.writeFileSync(file,"twice"));
  assert.equal(undoSessionFile({...opts,target:"session_baseline"}).code,"USER_MODIFICATION_CONFLICT");
});

test("cross-session call_0 isolation, custom traceDir full pipeline, repeat batch undo, rollback errors, case dedup, prune & rename retry", (t) => {
  const cwd = temp(t);
  const a = path.join(cwd, "a.js");
  const created = path.join(cwd, "NewFile.js");
  fs.writeFileSync(a, "v0\n", "utf8");

  // 1) 不同会话复现相同 toolCallId ("call_0") 互不覆写
  const c1 = snapshotToolCheckpoint({
    event: { toolName: "edit", input: { path: a }, toolCallId: "call_0" },
    ctx: { cwd, sessionManager: { getSessionId: () => "session-alpha" } },
    state: {},
    config: {},
    projectRoot: cwd,
    trace() {}
  });
  fs.writeFileSync(a, "alpha\n", "utf8");
  c1();

  const c2 = snapshotToolCheckpoint({
    event: { toolName: "edit", input: { path: a }, toolCallId: "call_0" },
    ctx: { cwd, sessionManager: { getSessionId: () => "session-beta" } },
    state: {},
    config: {},
    projectRoot: cwd,
    trace() {}
  });
  fs.writeFileSync(a, "beta\n", "utf8");
  c2();

  assert.equal(listSessionEditedFiles({ projectRoot: cwd, sessionId: "session-alpha" }).length, 1);
  assert.equal(listSessionEditedFiles({ projectRoot: cwd, sessionId: "session-beta" }).length, 1);
  const allChks = listCheckpoints({ projectRoot: cwd, limit: 10 });
  assert.equal(new Set(allChks.map((c) => c.id)).size, 2);

  // 2) 同毫秒 createCheckpoint 默认 ID 唯一不冲突
  const auto1 = createCheckpoint({ projectRoot: cwd, files: [a] });
  const auto2 = createCheckpoint({ projectRoot: cwd, files: [a] });
  assert.notEqual(auto1.id, auto2.id);

  // 3) 自定义隔离 traceDir 全链路透传 + 新建文件批量二次 undo 不误报 USER_MODIFICATION_CONFLICT
  const customTraceDir = path.join(resolveEquaxisProjectDataDir(cwd), "custom-runtime-checkpoints");
  const recordCustom = (toolName, input, work, extraConfig = {}) => {
    const confirm = snapshotToolCheckpoint({
      event: { toolName, input, toolCallId: randomUUID() },
      ctx: { cwd, sessionManager: { getSessionId: () => "sess-custom" } },
      state: {},
      config: { traceDir: customTraceDir, ...extraConfig },
      projectRoot: cwd,
      trace() {}
    });
    work();
    confirm();
  };

  fs.writeFileSync(a, "base-a\n", "utf8");
  recordCustom("edit", { path: a }, () => fs.writeFileSync(a, "edited-a\n", "utf8"));
  recordCustom("write", { path: created, content: "created-v1\n" }, () => fs.writeFileSync(created, "created-v1\n", "utf8"));

  const customList = listSessionEditedFiles({ projectRoot: cwd, traceDir: customTraceDir, sessionId: "sess-custom" });
  assert.equal(customList.length, 2);
  const customDiff = diffSessionCheckpoint({ projectRoot: cwd, traceDir: customTraceDir, sessionId: "sess-custom" });
  assert.equal(customDiff.ok, true);
  assert.equal(customDiff.files.length, 2);

  // 第一次批量 undo：恢复 a.js 并删除 NewFile.js
  const undo1 = undoSessionBatch({
    projectRoot: cwd,
    traceDir: customTraceDir,
    sessionId: "sess-custom",
    paths: ["a.js", "NewFile.js", "newfile.js"],
    platform: "win32"
  });
  assert.equal(undo1.ok, true);
  assert.equal(undo1.files.length, 2, "Windows case-insensitive dedup must collapse NewFile.js and newfile.js");
  assert.equal(fs.readFileSync(a, "utf8"), "base-a\n");
  assert.equal(fs.existsSync(created), false);

  // 第二次批量 undo（撤销第一次 undo，重建之前删除的新建文件 NewFile.js）：不得误报冲突且 postWriteFiles 完整
  const undo2 = undoSessionBatch({
    projectRoot: cwd,
    traceDir: customTraceDir,
    sessionId: "sess-custom",
    paths: ["a.js", "newfile.js"],
    platform: "win32"
  });
  assert.equal(undo2.ok, true);
  assert.equal(fs.readFileSync(a, "utf8"), "edited-a\n");
  assert.equal(fs.readFileSync(created, "utf8"), "created-v1\n");

  const diffAfterRedo = diffSessionCheckpoint({
    projectRoot: cwd,
    traceDir: customTraceDir,
    sessionId: "sess-custom",
    path: "newfile.js",
    platform: "win32"
  });
  assert.equal(diffAfterRedo.ok, true);
  assert.equal(diffAfterRedo.files[0].conflict, undefined, "re-created file after second undo must not report conflict");

  // 第三次批量 undo 再次删除 NewFile.js，持续无假冲突
  const undo3 = undoSessionBatch({
    projectRoot: cwd,
    traceDir: customTraceDir,
    sessionId: "sess-custom",
    paths: ["a.js", "NewFile.js"]
  });
  assert.equal(undo3.ok, true);
  assert.equal(fs.existsSync(created), false);

  // 4) undoSessionBatch 回滚失败不再静默吞错
  recordCustom("edit", { path: a }, () => fs.writeFileSync(a, "mod-1\n", "utf8"));
  const b = path.join(cwd, "b.js");
  fs.writeFileSync(b, "b-base\n", "utf8");
  recordCustom("edit", { path: b }, () => fs.writeFileSync(b, "b-mod\n", "utf8"));
  assert.throws(
    () =>
      undoSessionBatch({
        projectRoot: cwd,
        traceDir: customTraceDir,
        sessionId: "sess-custom",
        paths: ["a.js", "b.js"],
        onBeforeWriteFile({ index }) {
          if (index === 1) throw new Error("disk full on second file");
        },
        onBeforeRollbackFile() {
          throw new Error("rollback write EACCES");
        }
      }),
    (err) =>
      err?.code === "UNDO_ROLLBACK_FAILED" &&
      Array.isArray(err.rollbackErrors) &&
      err.rollbackErrors.length === 1 &&
      /rollback write EACCES/.test(err.message)
  );

  // 5) snapshotToolCheckpoint 写入后按 config.checkpoints.keep 裁剪防止无限膨胀
  const pruneTraceDir = path.join(resolveEquaxisProjectDataDir(cwd), "prune-runtime-checkpoints");
  for (let i = 0; i < 6; i += 1) {
    const confirm = snapshotToolCheckpoint({
      event: { toolName: "edit", input: { path: a }, toolCallId: `prune-${i}` },
      ctx: { cwd, sessionManager: { getSessionId: () => "sess-prune" } },
      state: {},
      config: { traceDir: pruneTraceDir, checkpoints: { keep: 3 } },
      projectRoot: cwd,
      trace() {}
    });
    fs.writeFileSync(a, `prune-val-${i}\n`, "utf8");
    confirm();
  }
  assert.equal(listCheckpoints({ projectRoot: cwd, traceDir: pruneTraceDir, limit: 20 }).length, 3);

  // 6) renameSyncWithRetry 遇到 Windows EPERM/EBUSY 瞬态锁错误短暂重试后成功
  const srcTmp = path.join(cwd, "rename-src.tmp");
  const dstFile = path.join(cwd, "rename-dst.txt");
  fs.writeFileSync(srcTmp, "payload", "utf8");
  let renameAttempts = 0;
  renameSyncWithRetry(srcTmp, dstFile, {
    baseDelayMs: 1,
    renameSyncImpl(from, to) {
      renameAttempts += 1;
      if (renameAttempts === 1) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      if (renameAttempts === 2) throw Object.assign(new Error("perm"), { code: "EPERM" });
      fs.renameSync(from, to);
    }
  });
  assert.equal(renameAttempts, 3);
  assert.equal(fs.readFileSync(dstFile, "utf8"), "payload");
});
