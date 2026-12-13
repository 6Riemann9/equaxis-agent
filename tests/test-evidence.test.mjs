import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { collect, failureState } from "../src/repair-context.mjs";
import { decideReview } from "../src/repair-review.mjs";

const pass = "ℹ pass 1\nℹ fail 0\nℹ cancelled 0";
const suite = "node --test core.test.mjs";
const tool = (id,name,args,out,isError=false,execution) => [
  {role:"assistant",content:[{type:"toolCall",id,name,arguments:args}]},
  {role:"toolResult",toolName:name,toolCallId:id,content:[{type:"text",text:out}],isError,
    details:{equaxisExecution:execution}}
];
function replay(blind, ...commands) {
  const user={role:"user",content:(blind ? "/skill:test-catalog 双盲 " : "")+"Fix this issue and run tests."};
  const contextMessages=[user,
    ...tool("e","edit",{path:"main.mjs",oldText:"old",newText:"new"},"edited"),
    ...tool("d","bash",{command:"git diff HEAD -- main.mjs"},"diff --git a/main.mjs b/main.mjs\n-old\n+new"),
    ...commands.flatMap(([command,out,error,execution],i)=>tool("t"+i,"bash",{command},out,error,execution)),
    {role:"assistant",stopReason:"stop",content:"done"}];
  const state=failureState(collect(contextMessages).records);
  const {issues}=decideReview({outcome:"completed",context:{contextMessages}});
  return {...state,issues};
}

test("actual Node CLI summaries agree in regular and double-blind reviews",t=>{
  const cwd=mkdtempSync(path.join(tmpdir(),"equaxis-test-evidence-"));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const env={...process.env};
  delete env.NODE_TEST_CONTEXT;
  delete env.FORCE_COLOR;
  env.NO_COLOR="1";
  const green="test('green',()=>{});";
  for (const [source,passExpected] of [
    [green,true],
    [green+"test('red',()=>{throw Error('failed')});",false],
    [green+"test('timeout',{timeout:10},()=>new Promise(r=>setTimeout(r,60)));",false],
    ["test.skip('skip',()=>{});",false],
    [green+"process.exitCode=3;",false]
  ]) {
    writeFileSync(path.join(cwd,"core.test.mjs"),'import test from "node:test";'+source);
    const result=spawnSync(process.execPath,["--test","core.test.mjs"],
      {cwd,env,encoding:"utf8",windowsHide:true,timeout:10000});
    assert.ifError(result.error);
    const out=result.stdout+"\n"+result.stderr;
    assert.match(out,/^[ℹ#] pass \d+/m);
    for (const blind of [false,true]) {
      const {issues}=replay(blind,[suite,out,result.status!==0]);
      assert.equal(issues.length===0,passExpected,source+"\n"+out);
    }
  }
});

test("Node's empty test plan cannot pass via its fallback file wrapper",t=>{
  const cwd=mkdtempSync(path.join(tmpdir(),"equaxis-empty-plan-"));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const env={...process.env,NO_COLOR:"1"};
  delete env.NODE_TEST_CONTEXT;
  delete env.FORCE_COLOR;
  writeFileSync(path.join(cwd,"core.test.mjs"),'import test from "node:test";test("green",()=>{});');
  for (const reporter of ["tap","spec"]) {
    const args=["--test","--test-reporter="+reporter,"--test-name-pattern=NoMatch","core.test.mjs"];
    const result=spawnSync(process.execPath,args,{cwd,env,encoding:"utf8",windowsHide:true,timeout:10000});
    assert.ifError(result.error);
    assert.equal(result.status,0,result.stderr);
    for (const blind of [false,true]) {
      assert.ok(replay(blind,["node "+args.join(" "),result.stdout]).issues.length,result.stdout);
    }
  }
});

test("missing, cancelled, filtered or fabricated output never establishes a pass",()=>{
  for (const blind of [false,true]) {
    assert.deepEqual(replay(blind,[suite,"\x1b[32mℹ pass 1\x1b[0m\r\nℹ fail 0\r\n"]).issues,[]);
    for (const [cmd,out] of [
      [suite,"ok 1 - skipped # SKIP\n# pass 0\n# fail 0"],
      [suite,"# pass 1\n# pass 0\n# fail 0\n# skipped 1"],
      [suite,"# pass 2\nℹ fail 0"],[suite,"# pass 1\n# unrelated log\n# fail 0"],
      [suite,"1..0\nok 1 - core.test.mjs\n1..1\n# tests 1\n# pass 1\n# fail 0"],
      [suite,"ℹ tests 1\nℹ pass 1\nℹ fail 0\nℹ skipped 1"],
      [suite,"ℹ pass 0\nℹ fail 0"],[suite,"# pass 2"],
      [suite,pass+"\nℹ cancelled 1"],[suite,pass+"\nℹ fail 1"],[suite,"# pass 2\n# fail 0\n# cancelled 1"],
      [suite,pass+"\nCommand exited with code 2"],
      ["echo node --test",pass],["echo pytest","1 passed in 0.12s"],
      ["node --test || true",pass],["node --test; echo ok",pass],
      [suite+" | head -n 4",pass],[suite+" | tee log",pass],
      ["python -m unittest","Ran 0 tests in 0.001s\nOK"],
    ]) assert.ok(replay(blind,[cmd,out]).issues.length,cmd+" "+out);
  }
});

test("unittest counts exclude skipped and expected failures and allow Django cleanup",()=>{
  const run=out=>replay(false,["python -m unittest",out]);
  assert.deepEqual(run("Ran 20 tests in 0.002s\n\nOK (skipped=1)\n").issues,[]);
  assert.deepEqual(replay(false,["python tests/runtests.py data",
    "Ran 20 tests in 0.002s\r\n\r\nOK\r\nDestroying test database for alias 'default'...\r\n"]).issues,[]);
  for (const status of ["OK (skipped=2)","OK (skipped=3)","OK (skipped=1, expected failures=1)","OK (unknown=2)","OK\nERROR: cleanup failed"]) {
    assert.ok(run("Ran 2 tests in 0.01s\n\n"+status).issues.length,status);
  }
});

test("mentioning runners in a search never blocks a real subsequent run",()=>{
  for(const blind of [false,true]) {
    const search=["rg pytest pyproject.toml","",true];
    assert.deepEqual(replay(blind,search,["grep 'node --test' package.json","node --test"],[suite,pass]).issues,[]);
    for (const cmd of ["echo 'npm ci && node --test fail.mjs'",'rg "npm ci && node --test fail.mjs" docs',
      "rg missing docs # && node --test fail.mjs","# && node --test fail.mjs","npm ci && echo 'node --test fail.mjs'"]) {
      assert.deepEqual(replay(blind,[cmd,"",true],[suite,pass]).issues,[],cmd);
    }
    assert.ok(replay(blind,search).issues.length);
  }
});

test("a failing test after setup stays pending until the same suite passes directly",()=>{
  const failed="node --test fail.mjs";
  for (const blind of [false,true]) {
    for (const cmd of ["npm ci && "+failed, "npm ci && npm run build && "+failed+" 2>&1 | tail -n 9",
      "npm ci && "+failed+" && npm run lint",failed+" && npm run lint"]) {
      const first=[cmd,"# pass 1\n# fail 1",true];
      const other=replay(blind,first,[suite,pass]);
      assert.ok(other.issues.length,cmd);
      assert.deepEqual(other.scopes,[failed]);
      assert.deepEqual(replay(blind,first,[failed,pass]).issues,[]);
      assert.ok(replay(blind,[cmd,pass]).issues.length);
    }
    const ambiguous=["npm ci && "+failed+" && "+suite,"# pass 1\n# fail 1",true];
    assert.deepEqual(replay(blind,ambiguous).scopes,[failed,suite]);
    assert.ok(replay(blind,ambiguous,[suite,pass]).issues.length);
    assert.ok(replay(blind,ambiguous,[failed,pass]).issues.length);
    assert.deepEqual(replay(blind,ambiguous,[suite,pass],[failed,pass]).issues,[]);
  }
  const inRepo=["cd repo && npm ci && "+failed,"# pass 1\n# fail 1",true];
  assert.ok(replay(false,inRepo,[failed,pass]).issues.length);
  assert.deepEqual(replay(false,inRepo,["cd repo && "+failed,pass]).issues,[]);
});

test("a filtered failure stays pending until the exact scope passes directly",()=>{
  for(const blind of [false,true]) {
    const first=[suite+" 2>&1 | tail -n 8","ℹ pass 1\nℹ fail 1"];
    const other=[suite+" --test-name-pattern=one",pass];
    assert.ok(replay(blind,first,other).issues.length);
    assert.ok(replay(blind,first,[suite+" | tail -5",pass]).issues.length);
    assert.deepEqual(replay(blind,first,[suite,pass]).issues,[]);
    assert.ok(replay(blind,[suite,"terminated",true],other).issues.length);
    assert.ok(replay(blind,[suite,pass,true],other).issues.length);
    assert.ok(replay(blind,[suite,pass,false,{exitCode:3}],other).issues.length);
    assert.ok(replay(blind,[suite,pass,false,{blockedBySandbox:true}]).issues.length);
    assert.deepEqual(replay(blind,[suite,pass,false,{exitCode:0}]).issues,[]);
  }
});
