import test from "node:test";
import assert from "node:assert/strict";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-mem-drift-home-");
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
import { execFileSync } from "node:child_process";
import {createFileMemoryPort,parseFrontmatter as parse} from "../packages/memory/index.mjs";
import { detectMemoryDrift } from "../packages/memory/drift.mjs";

test("anchors are bounded, literal and optional",()=>{
 const meta=parse('---\nrelated_files: ["f,ile", "../danger", "-x", "/root", "D:/outside"]\nanchor_commit: deadbeef\nrationale: '+ "a".repeat(300)+'\n---');
 assert.deepEqual(meta.relatedFiles,["f,ile"]);
 assert.equal(meta.anchorCommit,"deadbeef");
 assert.equal(meta.rationale.length,240);
 assert.equal(parse("---\nanchorCommit: --help\n---").anchorCommit,undefined);
});

test("batch detection with real Git covers age, dirty, committed, deleted, absent revision and non-Git",async t=>{
 const cwd=temp(t), rootDir=temp(t);
 const calls=[];
 const git=(...args)=>execFileSync("git",args,{cwd,windowsHide:true,stdio:"pipe",encoding:"utf8"}).trim();
 const run=(bin,args,opts)=>{calls.push(args[0]);return execFileSync(bin,args,opts);};
 const note={relatedFiles:["main.ts"],anchorCommit:"deadbeef"};
 assert.equal(detectMemoryDrift([note],cwd,run)[0].drift.status,"missing");
 git("init");git("config","user.name","Equaxis");git("config","user.email","test@example.invalid");
 const file=path.join(cwd,"main.ts");
 fs.writeFileSync(file,"v1");git("add","main.ts");git("commit","-m","v1");
 detectMemoryDrift([{name:"old"}],cwd,run);
 assert.deepEqual(calls,[]);
 const entry={...note,anchorCommit:git("rev-parse","--short","HEAD")};
 assert.equal(detectMemoryDrift(Array(10).fill(entry),cwd,run)[0].drift.status,"verified");
 assert.deepEqual(calls,["status","diff"]);
 assert.equal(detectMemoryDrift([note],cwd)[0].drift.status,"anchor_unreachable");
 const port=createFileMemoryPort({cwd,rootDir,now:()=>Date.now()+6*86400000});
 assert.ok((await port.remember({...entry,path:"notes/example.md",name:"design",anchorCommit:"auto",rationale:"durability",content:"x".repeat(9000)})).ok);
 const get=async()=> (await port.search("durability"))[0];
 assert.equal((await get()).stale,false);
 assert.match(port.executeToolCommand({command:"view",path:"notes/example.md"}).output,/verified @/);
 const ctx=await port.loadInjectedContext({prompt:"durability"});
 assert.match(ctx.text,/Rationale: durability/);assert.ok(ctx.chars<=8000);
 fs.writeFileSync(file,"v2");
 assert.equal((await get()).drift.status,"drifted");
 git("commit","-am","v2");
 assert.equal((await get()).drift.status,"drifted");
 fs.unlinkSync(file);
 assert.equal((await get()).drift.status,"missing");
});

test("detectMemoryDrift does not falsely mark valid notes past 32-commit cap as anchor_unreachable", (t) => {
  const cwd = temp(t);
  const git = (...args) =>
    execFileSync("git", args, { cwd, windowsHide: true, stdio: "pipe", encoding: "utf8" }).trim();
  git("init");
  git("config", "user.name", "Equaxis");
  git("config", "user.email", "test@example.invalid");
  const file = path.join(cwd, "app.ts");
  fs.writeFileSync(file, "export const v = 0;\n", "utf8");
  git("add", "app.ts");
  git("commit", "-m", "c0");
  const validHead = git("rev-parse", "--short", "HEAD");

  // 32 distinct dummy SHAs fill the diff budget, followed by note #33 anchored at valid HEAD
  const notes = [
    ...Array.from({ length: 32 }, (_, i) => ({
      name: `note-${i}`,
      relatedFiles: ["app.ts"],
      anchorCommit: `dead${String(i).padStart(4, "0")}`
    })),
    {
      name: "note-33-valid",
      relatedFiles: ["app.ts"],
      anchorCommit: validHead
    }
  ];
  const checked = detectMemoryDrift(notes, cwd);
  assert.equal(checked[0].drift.status, "anchor_unreachable");
  assert.equal(
    checked[32].drift,
    undefined,
    "notes skipped due to the 32-commit diff budget cap must not be falsely stamped anchor_unreachable"
  );
});
