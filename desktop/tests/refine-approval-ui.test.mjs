import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
function temp(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "eq-roadmap-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 4 }));
  return cwd;
}
import {loadMainModule, repoRoot} from "./load-main.mjs";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-refine-apr-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import {createProposal} from "../../src/refine-store.mjs";
import {upsertCrossProjectNode} from "../../packages/memory/index.mjs";
const {DesktopRuntime}=await loadMainModule("desktop-runtime");

test("real desktop RPC reviews proposals, preserves global settings, audits and revokes shared memory",async t=>{
  const cwd=temp(t), state=path.join(cwd,".equaxis");
  fs.mkdirSync(state);
  const file=path.join(state,"config.json");
  fs.writeFileSync(file,JSON.stringify({memory:{recallLimit:2}}));
  const runtime=new DesktopRuntime({repoRoot,defaultCwd:cwd,piAgentHomeDir:cwd,
    settingsFile:path.join(state,"desktop-settings.json"),projectsFile:path.join(state,"projects.json"),
    uiStateFile:path.join(state,"ui.json"),autoStartCompanionWorker:false,autoStartScheduleRunner:false});
  t.after(()=>runtime.dispose());
  const api=runtime.rpcHandlers;
  const opts={projectRoot:cwd,kind:"file",reason:"review",target:"new.md",content:"alpha"};
  const {id}=createProposal(opts);
  assert.ok((await api.refineList({cwd})).some(row=>row.id===id&&row.diff.includes("alpha")));
  assert.equal(fs.existsSync(path.join(cwd,"new.md")),false);
  assert.equal((await api.refineApprove({cwd,id})).conflict,false);
  assert.equal(fs.readFileSync(path.join(cwd,"new.md"),"utf8"),"alpha");
  assert.equal((await api.refineRollback({cwd,id})).conflict,false);
  assert.equal(fs.existsSync(path.join(cwd,"new.md")),false);
  await api.refineReject({cwd,id:createProposal(opts).id});
  assert.equal((await api.refineList({cwd}))[0].status,"rejected");
  await assert.rejects(api.refineList({cwd:temp(t)}));
  assert.equal((await api.crossProjectMemoryGet()).enabled,false);
  await assert.rejects(api.crossProjectMemoryUpdate({project:path.parse(cwd).root,authorized:true}));
  const updated=await api.crossProjectMemoryUpdate({enabled:true,project:cwd,authorized:true});
  assert.equal(updated.authorizedProjects.length,1);
  assert.equal(JSON.parse(fs.readFileSync(file,"utf8")).memory.recallLimit,2);
  const node=()=>upsertCrossProjectNode(path.join(state,"memory","cross-project"),{projectRoot:cwd,category:"team_preference",
    title:"audit",content:"persistent",evidence:[{sessionId:"test",excerptHash:"abc",projectRoot:cwd}]},updated);
  assert.ok(node().ok);
  const [entry]=(await api.crossProjectMemoryGet()).entries;
  assert.equal(entry.evidenceCount,1);
  assert.deepEqual((await api.crossProjectMemoryForget({id:entry.id})).entries,[]);
  assert.ok(node().ok);
  assert.deepEqual((await api.crossProjectMemoryUpdate({project:cwd,authorized:false})).entries,[]);
  await assert.rejects(api.crossProjectMemoryForget({id:entry.id}));
});

test("cross-project-memory revokes symlinked/aliased project paths and rejects drive root on revoke", async (t) => {
  const cwd = temp(t);
  const state = path.join(cwd, ".equaxis");
  fs.mkdirSync(state, { recursive: true });
  const realProject = path.join(cwd, "real-project");
  fs.mkdirSync(realProject, { recursive: true });
  const linkProject = path.join(cwd, "alias-project");

  const runtime = new DesktopRuntime({
    repoRoot,
    defaultCwd: cwd,
    piAgentHomeDir: cwd,
    settingsFile: path.join(state, "desktop-settings.json"),
    projectsFile: path.join(state, "projects.json"),
    uiStateFile: path.join(state, "ui.json"),
    autoStartCompanionWorker: false,
    autoStartScheduleRunner: false
  });
  t.after(() => runtime.dispose());
  const api = runtime.rpcHandlers;

  await assert.rejects(
    api.crossProjectMemoryUpdate({ project: path.parse(cwd).root, authorized: false }),
    /drive root/i
  );

  try {
    fs.symlinkSync(realProject, linkProject, process.platform === "win32" ? "junction" : "dir");
  } catch {
    // 非管理员环境无法创建目录 symlink/junction 时跳过符号链接子断言
    return;
  }

  // 通过别名路径授权后存储规范 realpath，再用同一别名路径撤权必须能命中删除
  const authViaLink = await api.crossProjectMemoryUpdate({
    enabled: true,
    project: linkProject,
    authorized: true
  });
  assert.equal(authViaLink.authorizedProjects.length, 1);
  assert.equal(
    path.relative(authViaLink.authorizedProjects[0], fs.realpathSync.native(realProject)),
    ""
  );

  const revokeViaLink = await api.crossProjectMemoryUpdate({
    project: linkProject,
    authorized: false
  });
  assert.deepEqual(revokeViaLink.authorizedProjects, []);

  // 通过真实路径授权，再用别名路径撤权也必须删除
  await api.crossProjectMemoryUpdate({ project: realProject, authorized: true });
  const revokeAliasAfterReal = await api.crossProjectMemoryUpdate({
    project: linkProject,
    authorized: false
  });
  assert.deepEqual(revokeAliasAfterReal.authorizedProjects, []);
});
