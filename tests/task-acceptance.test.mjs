import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-task-acceptance-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import { discoverAndLoadExtensions, convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import { createTaskStore, formatTaskRecitation, projectTaskGraph } from "../src/task-store.mjs";
import { resetTelemetryHubs } from "../src/extension-runtime-services.mjs";

function workspace(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(),"eq-accept-"));
  t.after(() => fs.rmSync(cwd,{recursive:true,force:true,maxRetries:3}));
  const options = {projectRoot:cwd,sessionId:"three-criteria",syncGoal:false};
  const items = ["a","b","c"].map(id => ({
    id, title:"implement " + id, criteria:"return " + id,
    files:[id+".mjs",id+".test.mjs"], verify:"node --test "+id+".test.mjs"
  }));
  for (const {id} of items) {
    fs.writeFileSync(path.join(cwd,id+".mjs"),"export default "+JSON.stringify(id==="b" ? "bad" : id));
    fs.writeFileSync(path.join(cwd,id+".test.mjs"),[
      'import test from "node:test"; import assert from "node:assert/strict";',
      'import actual from "./'+id+'.mjs";',
      'test("check",()=>assert.equal(actual,"'+id+'"));'
    ].join("\n"));
  }
  return {cwd,options,items};
}

let seq = 0;
async function check(cwd, command, start, end) {
  const event = {toolCallId:"real-"+(++seq),toolName:"bash",input:{command}};
  await start({...event,type:"tool_call"});
  const env={...process.env};
  delete env.NODE_TEST_CONTEXT; // use the normal standalone Node reporter
  const r = spawnSync(process.execPath,command.split(" ").slice(1),{cwd,env,windowsHide:true,encoding:"utf8"});
  assert.ok(Number.isInteger(r.status));
  await end({...event,type:"tool_result",isError:r.status!==0,
    content:[{type:"text",text:r.stdout+r.stderr}],details:{equaxisExecution:{exitCode:r.status}}});
}

test("real Pi task tools retain three requirements across abort, compaction, resume and file changes",async t=>{
  const {cwd,items}=workspace(t);
  const prevHome=process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME=path.join(cwd,"home");
  t.after(async()=>{
    await resetTelemetryHubs();
    if (prevHome===undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME=prevHome;
  });
  const ext=path.resolve(".pi/extensions/task-todos.ts");
  const loaded=await discoverAndLoadExtensions([ext],cwd,path.resolve(".pi/agent"));
  assert.deepEqual(loaded.errors,[]);
  const plugin=loaded.extensions[0], branch=[];
  loaded.runtime.appendEntry=(customType,data)=>branch.push({type:"custom",customType,data});
  const ctx={cwd,sessionManager:{getSessionId:()=>"long",getBranch:()=>branch},ui:{}};
  const invoke=(name,args)=>plugin.tools.get(name).definition.execute("t",args,undefined,undefined,ctx);
  const on=(type,evt={})=>plugin.handlers.get(type)[0]({type,...evt},ctx);
  const run=cmd=>check(cwd,cmd,e=>on("tool_call",e),e=>on("tool_result",e));
  await on("session_start",{reason:"new"});
  await invoke("todo_write",{items});
  await assert.rejects(invoke("task_update",{id:"a",status:"completed",evidence:"all passed"}),/verified|passing/i);
  await run(items[0].verify);
  await invoke("task_update",{id:"a",status:"completed"});
  await run(items[1].verify);
  await invoke("task_update",{id:"b",ruledOut:["not a loader error"]});
  await invoke("task_update",{id:"c",status:"blocked",blocker:"waiting on fixtures"});
  const list=async()=>(await invoke("task_list",{})).details.items;
  const states=async()=>(await list()).map(i=>i.acceptance.result.status);
  assert.deepEqual(await states(),["passed","failed","untested"]);
  const preparation={messagesToSummarize:[]};
  await on("session_before_compact",{preparation});
  const serialized=serializeConversation(convertToLlm(preparation.messagesToSummarize));
  assert.match(serialized,/not a loader error/);
  assert.match(serialized,/waiting on fixtures/);
  assert.doesNotMatch(serialized,/implement a/);
  await on("session_compact");
  assert.equal(await on("agent_before_settle",{outcome:"aborted"}),undefined);
  await on("session_shutdown");
  await on("session_start",{reason:"resume"});
  const recited=await on("before_agent_start",{messageType:"user",prompt:"continue"});
  assert.match(recited.message.content,/implement b/);
  assert.doesNotMatch(recited.message.content,/implement a/);
  assert.deepEqual(await states(),["passed","failed","untested"]);
  fs.writeFileSync(path.join(cwd,"b.mjs"),"export default 'b'");
  await run(items[1].verify);
  await invoke("task_update",{id:"b",status:"completed"});
  const beforeChange=branch.at(-1).data;
  fs.appendFileSync(path.join(cwd,"a.mjs"),";\n// changed outside this session");
  await on("session_shutdown");
  await on("session_start",{reason:"resume"});
  assert.deepEqual(await states(),["stale","passed","untested"]);
  assert.equal((await list())[0].status,"pending");
  assert.equal((await list())[1].status,"completed");
  assert.match(formatTaskRecitation({items:await list()}),/a\.mjs/);
  const publicGraph=projectTaskGraph({items:await list()});
  assert.match(publicGraph.items[0].evidence,/失效/);
  assert.equal(publicGraph.items[0].acceptance,undefined);
  branch.splice(0,branch.length,{type:"custom",customType:"equaxis-task-graph",data:beforeChange});
  await on("session_tree");
  assert.deepEqual(await states(),["stale","passed","untested"]);
});

test("untracked legacy todos are compatible and tracked evidence is host-only",async t=>{
  const {cwd,options,items}=workspace(t);
  const store=createTaskStore(options);
  store.writeTodos({items:[{id:"old",title:"discuss",status:"completed"},items[0]]});
  assert.equal(store.getGraph().items[0].acceptance,undefined);
  assert.throws(()=>store.updateTask({id:"a",status:"completed",acceptance:{result:{status:"passed"}}}),/verified|passing/i);
  assert.throws(()=>store.writeTodos({mode:"replace",items:[{id:"a",title:"renamed",status:"completed"}]}),/verified|passing/i);
  assert.throws(()=>store.updateTask({id:"a",files:["../other"]}),/traversal/i);
  assert.throws(()=>store.updateTask({id:"a",verify:"node --test\nnode --version"}));
  assert.throws(()=>store.updateTask({id:"a",verify:"node --test --token=sk-"+"A".repeat(40)}));
  const run=cmd=>{let ticket;return check(cwd,cmd,e=>{ticket=store.beginTest(e);},e=>store.finishTest(e,ticket));};
  await run(items[1].verify);
  assert.equal(store.getGraph().items[1].acceptance.result.status,"untested");
  await run(items[0].verify);
  store.updateTask({id:"a",status:"completed"});
  store.updateTask({id:"a",criteria:"new behavior"});
  assert.equal(store.getGraph().items[1].status,"pending");
  assert.equal(store.getGraph().items[1].acceptance.result.status,"stale");
});

test("a passing test from another working directory cannot certify local files",async t=>{
  const {cwd,options,items}=workspace(t);
  const other=workspace(t).cwd;
  const store=createTaskStore(options);
  store.writeTodos({items:[items[0]]});
  for (const dir of [path.relative(cwd,other).replaceAll("\\","/"), other.replaceAll("\\","/"), "."]) {
    const command="cd "+dir+" && "+items[0].verify;
    store.updateTask({id:"a",verify:command});
    const here=path.resolve(cwd,dir);
    let ticket;
    const withCmd=e=>({...e,input:{command}});
    await check(here,items[0].verify,e=>{ticket=store.beginTest(withCmd(e));},e=>store.finishTest(withCmd(e),ticket));
    if (dir === ".") {
      assert.equal(store.getGraph().items[0].acceptance.result.status,"passed");
    } else {
      assert.notEqual(store.getGraph().items[0].acceptance.result.status,"passed");
      assert.throws(()=>store.updateTask({id:"a",status:"completed"}),/passing/i);
    }
  }
});

test("revising a completed acceptance pauses active dependents until reverified",async t=>{
  const {cwd,options,items}=workspace(t);
  const store=createTaskStore(options);
  store.writeTodos({items:[items[0],{...items[1],blockedBy:["a"]},{...items[2],blocker:"awaiting input"}]});
  for (const method of ["updateTask","writeTodos"]) {
    let ticket;
    await check(cwd,items[0].verify,e=>{ticket=store.beginTest(e);},e=>store.finishTest(e,ticket));
    assert.deepEqual(store.updateTask({id:"a",status:"completed"}).unlockedIds,["b"]);
    store.updateTask({id:"b",status:"in_progress"});
    const patch={id:"a",criteria:"new behavior for "+method};
    if(method==="updateTask") store.updateTask(patch);
    else store.writeTodos({items:[patch]});
    const {graph,items:ready,counts,readyItems}=store.listTasks({readyOnly:true});
    assert.deepEqual(graph.items.map(i=>i.status),["pending","blocked","pending"]);
    assert.equal(counts.ready,1);
    assert.deepEqual(readyItems,ready);
    assert.deepEqual(ready.map(i=>i.id),["a"]);
    assert.throws(()=>store.updateTask({id:"b",status:"in_progress"}),/blocked by incomplete/);
  }
  store.updateTask({id:"c",blocker:""});
  assert.equal(store.listTasks({readyOnly:true}).counts.ready,2);
});
