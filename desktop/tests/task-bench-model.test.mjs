import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadMainModule, repoRoot } from "./load-main.mjs";

const { solvePython, isExactBenchModel, BenchError } = await loadMainModule("task-bench-runner");

test("task benchmark selection requires exact physical model IDs including slashes and case", () => {
  const target = { provider:"personal", model:"vendor/Alpha-v2" };
  const selected = { provider:target.provider, id:target.model, api:"openai-completions" };
  assert.equal(isExactBenchModel(target,selected),true);
  for (const change of [
    {provider:"other"}, {provider:"Personal"}, {id:"vendor/alpha-v2"}, {id:"vendor/Alpha"},
    {id:"vendor/Alpha-v2-2026"}, {api:"pi-virtual"}, {api:undefined}
  ]) assert.equal(isExactBenchModel(target,{...selected,...change}),false);
  assert.equal(isExactBenchModel(target,null),false);
});

test("the installed Pi CLI cannot send a task to a fuzzy match or a synthesized unknown ID", async t => {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"equaxis-bench-registry-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const agent=path.join(home,".equaxis","agent");
  fs.mkdirSync(agent,{recursive:true});
  const provider="bench-local-registration";
  fs.writeFileSync(path.join(agent,"models.json"),JSON.stringify({providers:{
    [provider]:{
      api:"openai-completions",baseUrl:"http://127.0.0.1:1/v1",apiKey:"local-registration-only",
      models:[{id:"unit/product-v1",name:"Product"}]
    }
  }}));
  const settings=path.join(agent,"settings.json");
  const original=JSON.stringify({defaultProvider:provider,defaultModel:"unit/product-v1"});
  fs.writeFileSync(settings,original);
  for (const model of ["unit/product","unregistered-model-id"]) {
    const row={provider,model,calls:[],attempt:1};
    await assert.rejects(
      solvePython(repoRoot,home,row,"Do not deliver this text.",AbortSignal.timeout(20000)),
      error=>error instanceof BenchError && error.issue==="mismatch"
    );
    assert.deepEqual(row.calls,[]);
    assert.equal(fs.readFileSync(settings,"utf8"),original);
  }
});
