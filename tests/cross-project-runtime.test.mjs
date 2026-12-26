import test from "node:test";
import assert from "node:assert/strict";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-cross-proj-home-");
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
import { executeCrossProjectCommand, recallCrossProject } from "../src/cross-project-memory.mjs";
import { createFileMemoryPort, resolveCrossProjectMemoryRoot } from "../packages/memory/index.mjs";

test("only the user config grants cross-project sharing, recall is capped and revocation stops reads",async t=>{
  const a=temp(t),b=temp(t),home=temp(t),storeDir=resolveCrossProjectMemoryRoot({homeDir:home});
  const globalConfigPath=path.join(home,"config.json");
  const write=(file,authorizedProjects,enabled=true)=>fs.writeFileSync(file,
    JSON.stringify({memory:{crossProject:{enabled,storeDir,authorizedProjects}}}));
  fs.mkdirSync(path.join(b,".equaxis"));
  write(path.join(b,".equaxis","equaxis.json"),[b]);
  const ctx={cwd:b,sessionId:"test-session",globalConfigPath};
  const list=()=>executeCrossProjectCommand(ctx,{command:"list"});
  assert.equal((await list()).code,"UNAUTHORIZED_PROJECT");
  assert.equal(fs.existsSync(storeDir),false);
  write(globalConfigPath,[a,b]);
  const share=content=>executeCrossProjectCommand({...ctx,cwd:a},{command:"share",title:"blueberry",category:"team_preference",content,premise:"unit tests"});
  assert.equal((await share("sk-"+"Q".repeat(48))).code,"SECRET_DETECTED");
  assert.ok((await share("blueberry "+ "z".repeat(4000))).ok);
  assert.equal((await list()).nodes[0].evidence[0].sessionId,"test-session");
  const shared=recallCrossProject(ctx,"blueberry",8000);
  assert.match(shared,/Cross-Project Experience/);assert.match(shared,/Premise/);
  assert.ok(shared.length<=2400);
  const port=createFileMemoryPort({cwd:b,rootDir:path.join(home,"empty")});
  const result=await port.loadInjectedContext({crossProjectText:shared,maxChars:1200});
  assert.ok(result.chars<=1200);assert.match(result.text,/blueberry/);
  write(globalConfigPath,[b]);
  assert.deepEqual((await list()).nodes,[]);
  write(globalConfigPath,[a]);
  fs.writeFileSync(path.join(storeDir,"cross-project-graph.json"),"{bad");
  assert.equal((await list()).code,"UNAUTHORIZED_PROJECT");
  assert.equal(recallCrossProject(ctx,"blueberry",8000),"");
});
import { execFileSync } from "node:child_process";
import { resolveMemoryProjectRoot } from "../packages/memory/index.mjs";
test("only a real linked worktree shares the main repository's authorization",t=>{
  const main=temp(t),other=temp(t),linked=path.join(temp(t),"linked");
  const git=(...args)=>execFileSync("git",args,{cwd:main,windowsHide:true,stdio:"pipe"});
  git("init");
  git("-c","user.name=Equaxis","-c","user.email=test@example.invalid","commit","--allow-empty","-m","initial");
  git("worktree","add","--detach",linked);
  assert.equal(resolveMemoryProjectRoot(linked),fs.realpathSync.native(main));
  fs.writeFileSync(path.join(other,".git"),fs.readFileSync(path.join(linked,".git")));
  assert.equal(resolveMemoryProjectRoot(other),fs.realpathSync.native(other));
  fs.writeFileSync(path.join(other,".git"),"gitdir: "+path.join(main,".git")+"\n");
  assert.equal(resolveMemoryProjectRoot(other),fs.realpathSync.native(other));

  // Linked worktree whose admin gitdir file points through a symlinked/junction parent alias must still match main
  const wtParent = temp(t);
  const aliasParent = path.join(temp(t), "alias-parent");
  const realLinked = path.join(wtParent, "wt-via-alias");
  fs.symlinkSync(wtParent, aliasParent, process.platform === "win32" ? "junction" : "dir");
  git("worktree", "add", "--detach", realLinked);
  const adminGitDirLine = fs.readFileSync(path.join(realLinked, ".git"), "utf8").trim().replace(/^gitdir:\s*/i, "");
  const adminDir = path.resolve(realLinked, adminGitDirLine);
  fs.writeFileSync(path.join(adminDir, "gitdir"), `${path.join(aliasParent, "wt-via-alias", ".git")}\n`, "utf8");
  assert.equal(
    resolveMemoryProjectRoot(realLinked),
    fs.realpathSync.native(main),
    "real linked worktree whose admin gitdir points via symlinked parent alias must still share main repository authorization"
  );
});
