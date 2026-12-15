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

import { undoSessionFile, listSessionEditedFiles, diffSessionCheckpoint } from "../src/session-checkpoint.mjs";
import { snapshotToolCheckpoint } from "../src/harness/session-state.mjs";
import { defaultToolCatalog } from "../src/tool-catalog.mjs";
import { listCheckpoints } from "#sandbox/workspace-guard";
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
