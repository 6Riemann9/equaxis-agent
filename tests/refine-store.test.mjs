import test from "node:test";
import assert from "node:assert/strict";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-refine-store-home-");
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

import {createProposal,approveAndApplyProposal,rejectProposal,rollbackProposal,listProposals} from "../src/refine-store.mjs";
test("proposals require human approval, reject stale files, preserve original bytes, and reject forbidden targets",t=>{
  const root=temp(t), file=path.join(root,"AGENTS.md");
  fs.writeFileSync(file,"Hello\r\n");
  const base={projectRoot:root,target:"AGENTS.md",kind:"prompt",content:"later\n",reason:"edit"};
  const first=createProposal(base);
  assert.equal(first.status,"pending");
  assert.match(first.diff,/\+later/);
  assert.equal(fs.readFileSync(file,"utf8"),"Hello\r\n");
  const act={projectRoot:root,id:first.id,approvedBy:"human"};
  assert.throws(()=>approveAndApplyProposal({...act,approvedBy:"agent"}));
  assert.equal(approveAndApplyProposal(act).status,"applied");
  fs.writeFileSync(file,"manual");
  assert.equal(rollbackProposal(act).conflict,true);
  fs.writeFileSync(file,"later\n");
  assert.equal(rollbackProposal(act).status,"rolled_back");
  assert.equal(fs.readFileSync(file,"utf8"),"Hello\r\n");
  const pending=createProposal(base);
  fs.writeFileSync(file,"human");
  assert.equal(approveAndApplyProposal({...act,id:pending.id}).conflict,true);
  assert.equal(rejectProposal({...act,id:pending.id}).status,"rejected");
  assert.equal(listProposals(base).length,2);
  for(const target of ["src/policy.mjs","src/harness/loop-guard.mjs",".pi/extensions/x.ts","../oops",".env","a.key",".git/config",".equaxis/equaxis.json"]) {
    assert.throws(()=>createProposal({...base,kind:"file",target}),target);
  }
  assert.throws(()=>createProposal({...base,content:"sk-"+"A".repeat(48)}));
});
test("config patches reject security and prototype paths, validate the result and roll back creation",t=>{
  const projectRoot=temp(t);
  const propose=(dotPath,value)=>createProposal({projectRoot,kind:"config",dotPath,value,reason:"tune"});
  for (const key of ["reliability.mode","reliability.approval.enabled","runtime.profile","sandbox","__proto__.test","protocols.lsp.command","memory.crossProject.enabled"]) assert.throws(()=>propose(key,true));
  assert.throws(()=>propose("memory.recallLimit",0));
  const {id}=propose("memory.recallLimit",2);
  const args={projectRoot,id,approvedBy:"human"};
  approveAndApplyProposal(args);
  const file=path.join(projectRoot,".equaxis","equaxis.json");
  assert.equal(JSON.parse(fs.readFileSync(file)).memory.recallLimit,2);
  rollbackProposal(args);assert.equal(fs.existsSync(file),false);
});
