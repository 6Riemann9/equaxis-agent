import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateBudgetWatermark, annotateToolTiming, mergeBudgetMessage } from "../src/harness/budget-guard.mjs";
import { loadEquaxisConfig } from "../src/equaxis-config.mjs";
const config = { costBrake:{enabled:true,maxSessionCostUsd:1,warnThresholds:[.8,.9,.95],slowToolThresholdMs:15000} };

test("warn once per threshold, preserving plan controls and hard-stop notice",()=>{
  const state={};
  const check=costUsd=>evaluateBudgetWatermark({state,config,costUsd});
  assert.equal(check(.79),null);
  assert.match(check(.91),/90%/);
  assert.equal(check(.91),null);
  assert.deepEqual(state.costWarnedThresholds,[.8,.9]);
  const plan={customType:"plan",content:"Read only",display:false};
  assert.match(mergeBudgetMessage(plan,check(.96)).content,/Read only[\s\S]*95%/);
  assert.match(check(1.1),/100%/);
  assert.equal(check(1.1),null);
  assert.equal(mergeBudgetMessage(plan,null),plan);
});
test("tool timing uses execution time only, leaves blocked, abort, waiting and structured content alone",()=>{
  const result={content:[{type:"text",text:"guarded"}],details:{x:1}};
  const invoke=(toolName,opts={})=>annotateToolTiming({config,state:{},event:{toolName},execDurationMs:18400,result,...opts});
  assert.match(invoke("read").content.at(-1).text,/18.4s/);
  assert.equal(invoke("read").structuredContent,undefined);
  for(const tool of ["ask_user","swarm_wait","subagent_wait"])assert.equal(invoke(tool),result);
  assert.equal(invoke("read",{aborted:true}),result);
  assert.equal(invoke("read",{execDurationMs:50}),result);
  assert.equal(invoke("read",{blocked:true}),result);
});
test("production defaults are bounded and opt in for sharing",()=>{
  const cfg=loadEquaxisConfig(process.cwd());
  assert.equal(cfg.compaction.contextHygiene.maxPins,8);
  assert.equal(cfg.memory.crossProject.enabled,false);
  assert.equal(cfg.reliability.costBrake.slowToolThresholdMs,15000);
});
