import assert from "node:assert/strict";
import { test } from "node:test";
import { loadMainModule,repoRoot } from "./load-main.mjs";
import { setTimeout as delay } from "node:timers/promises";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const {publicPrompt,importTasks,regressionTasks,TaskBenchController,checkReference,gradeAnswer}=await loadMainModule("task-bench");
const {localImage}=await loadMainModule("task-bench-runner");
const sample={prompt:"identity",starter:"def solve(n): return n*n//n",reference:"def solve(n):\n    return n",
  examples:[{args:[1],expected:1}],target:[{args:[0],expected:0}],regressions:[{args:[7],expected:7}]};
const docker={skip:process.env.EQUAXIS_TEST_LOCAL_DOCKER!=="1"};

test("task suites validate shape and only the public material enters the solver request",()=>{
  const [task]=importTasks(JSON.stringify([{...sample,metadata:"private",examples:[{...sample.examples[0],note:"private"}]}]));
  assert.deepEqual(task,sample);
  const prompt=publicPrompt(task);
  assert.deepEqual(JSON.parse(prompt.split("\n").at(-1)),{prompt:sample.prompt,starter:sample.starter,examples:sample.examples});
  for (const secret of [task.reference,'"target"','"regressions"','"private"','[7]']) assert.ok(!prompt.includes(secret));
  for (const invalid of [[],[{}],[sample,sample],[{...sample,target:[]}],[{...sample,regressions:[{args:[1]}]}]]) {
    assert.throws(()=>importTasks(JSON.stringify(invalid)),/Invalid task set/);
  }
});

test("a run rejects duplicate selections, invalid concurrency, unauthorized model and stale job ids before work",()=>{
  const controller=new TaskBenchController();
  const one={provider:"owned",model:"one"};
  const request={cwd:repoRoot,action:"start",suite:"built-in",concurrency:2,targets:[one]};
  for (const change of [{targets:[one,one]},{targets:[]},{targets:[{provider:"-x",model:"x"}]},{concurrency:0},{concurrency:4.1},{action:"retry",id:"other"}]) {
    assert.throws(()=>controller.dispatch({...request,...change},repoRoot,undefined,()=>{}));
  }
  assert.throws(()=>controller.dispatch(request,repoRoot,undefined,()=>{throw Error("offline");}),/offline/);
  assert.equal(controller.dispatch({action:"status",cwd:repoRoot},repoRoot,undefined,()=>{}),null);
});

test("isolated judging keeps independent results per case and rechecks public examples on final answers",docker,async()=>{
  const signal=new AbortController().signal, image=await localImage(signal);
  await checkReference(image,sample,signal);
  assert.deepEqual(await gradeAnswer(image,sample,sample.starter,signal),{target:0,regressions:1,examples:1,stage:"failed"});
  assert.deepEqual(await gradeAnswer(image,sample,"def solve(n): return None if n==1 else n",signal),
    {target:1,regressions:1,examples:0,stage:"failed"});
  await Promise.all(regressionTasks.map(task=>checkReference(image,task,signal)));
});

test("wrong reference consumes no model calls and can be retried without crossing workspaces",docker,async t=>{
  const controller=new TaskBenchController();
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"eq-reference-"));
  t.after(()=>{controller.dispose();fs.rmSync(home,{recursive:true,force:true});});
  const dispatch=req=>controller.dispatch({cwd:home,...req},repoRoot,home,()=>{});
  const req={action:"start",suite:"import",json:JSON.stringify([{...sample,reference:"def solve(n): return -8"}]),
    concurrency:1,targets:[{provider:"personal",model:"original"}]};
  let snap=dispatch(req);
  assert.throws(()=>dispatch(req),/active/);
  assert.equal(dispatch({cwd:repoRoot,action:"status"}),null);
  assert.throws(()=>dispatch({cwd:repoRoot,action:"stop",id:snap.id}),/Stale/);
  for(let i=1;i<=2;i++){
    if(i===2)snap=dispatch({action:"retry",id:snap.id});
    for(let n=0;snap.running&&n<300;n++){await delay(100);snap=dispatch({action:"status"});}
    assert.equal(snap.running,false);
    const [row]=snap.rows;
    assert.equal(row.issue,"reference");
    assert.equal(row.attempt,i);
    assert.equal(row.cohort,"unseen");
    assert.equal(row.calls.length,0);
    assert.equal(snap.tokens,0);
    assert.ok(!JSON.stringify(snap).includes("solve("));
  }
});
