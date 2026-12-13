import assert from "node:assert/strict";
import test from "node:test";
import { loadRendererLibModule } from "./load-main.mjs";

const { taskRows, matchingSession, hasLocalHistory, matchesHistory, taskSummary, runCenterAction, appendWorkflow } =
  await loadRendererLibModule("task-center");
const { queueSnapshot, parseQueueSnapshots } = await loadRendererLibModule("queue-recovery");

function fixture() {
  const session = {id:"s1", path:"D:/sessions/1.jsonl", cwd:"D:/a", name:"Develop", updatedAt:"2026-12-10"};
  const other = {id:"s2", path:"D:/sessions/2.jsonl", cwd:"D:/b", name:"Debug", updatedAt:"2026-12-12"};
  const approval = {
    id:"a", sessionId:"s2", cwd:other.cwd, summary:"edit", risk:"normal", toolName:"write",
    status:"pending", createdAt:"2026-12-10"
  };
  const task = {sessionId:"s2", cwd:other.cwd, isRunning:true, managedByHub:false, runStartedAtMs:55};
  const queue = [{sessionId:"s1", id:"q1", ownerCwd:session.cwd, text:"next", createdAt:100}];
  const state = {
    sessions:[session,other], activeSessionId:session.id, activeSessionCwd:session.cwd, cwd:session.cwd,
    streamingSessionIds:[], queuedPromptsBySession:{s1:queue}, queueHolds:{s1:"restored"},
    backgroundTasks:{sessions:[task],pendingApprovals:[approval]}, approvals:[], sessionMeta:{}
  };
  return {state,session,other,approval,task};
}

test("project identity survives a restart without dispatching a restored queue", () => {
  const {state, session} = fixture();
  const snapshot=queueSnapshot(session,state.queuedPromptsBySession.s1);
  assert.ok(snapshot);
  const restored=parseQueueSnapshots(JSON.stringify([snapshot]))[0];
  const restarted={...state,queuedPromptsBySession:{s1:restored.items}};
  for (const projection of [state, restarted, restarted]) {
    const rows=taskRows(projection);
    assert.deepEqual(rows.map(r=>[r.id,r.status,r.cwd]),[["s2","waiting","D:/b"],["s1","paused","D:/a"]]);
    assert.deepEqual(rows[1].queueIds,["q1"]);
    assert.equal(matchingSession(state,rows[1]).path,session.path);
    assert.equal(matchesHistory(rows[1],{sessionId:"s1",sessionPath:"D:/sessions/1.jsonl"}),true);
    assert.equal(matchesHistory(rows[1],{sessionId:"s1",sessionPath:"D:/sessions/2.jsonl"}),false);
  }
});

test("resuming uses one existing queue transition and cannot replay a stale confirmation", async () => {
  const {state,session}=fixture();
  const row=taskRows(state)[1], transitions=[];
  state.setQueueHold=(id, next) => {
    transitions.push([id,next]);
    if (next) state.queueHolds[id]=next;
    else delete state.queueHolds[id];
  };
  assert.equal(await runCenterAction(state,row,{type:"resume"}),true);
  assert.equal(await runCenterAction(state,row,{type:"resume"}),false);
  assert.equal(await runCenterAction(state,taskRows(state)[1],{type:"pause"}),true);
  assert.deepEqual(transitions,[["s1",null],["s1","manual"]]);
  const original=taskRows(state)[1];
  state.queuedPromptsBySession.s1[0].id="replaced";
  assert.equal(await runCenterAction(state,original,{type:"clear"}),false);
  session.cwd="D:/b";
  assert.equal(await runCenterAction(state,taskRows(state)[1],{type:"resume"}),false);
});

test("stale, moved, expired, replaced or redirected approvals and turns are never acted upon",async()=>{
  const {state,approval,task}=fixture();
  const row=taskRows(state)[0];
  state.backgroundTasksStale=true;
  assert.equal(await runCenterAction(state,row,{type:"stop"}),false);
  state.backgroundTasksStale=false;
  state.backgroundTasks.sessions=[{...task,runStartedAtMs:77}];
  assert.equal(await runCenterAction(state,row,{type:"stop"}),false);
  state.backgroundTasks.sessions=[{...task,managedByHub:true}];
  assert.equal(await runCenterAction(state,row,{type:"stop"}),false);
  for(const changes of [{sessionId:"s1"},{cwd:"D:/a"},{summary:"changed"},{toolName:"ask_user"},
    {status:"resolved"},{timeoutMs:1},{risk:"blocked"}]) {
    state.backgroundTasks.pendingApprovals=[{...approval,...changes}];
    assert.equal(await runCenterAction(state,row,{type:"approve",approval}),false);
  }
  state.backgroundTasks.pendingApprovals=[approval,approval];
  assert.equal(await runCenterAction(state,row,{type:"deny",approval}),false);
  const sent=[];
  state.backgroundTasks.pendingApprovals=[approval];
  state.resolveBackgroundApproval=async request=>{sent.push(request);return {...request,ok:true};};
  assert.equal(await runCenterAction(state,row,{type:"approve",approval}),true);
  assert.deepEqual(sent,[{sessionId:"s2",cwd:"D:/b",approvalId:"a",decision:"approve"}]);
});

test("conflicting project snapshots do not share session details or controls",async()=>{
  const {state,task}=fixture();
  state.backgroundTasks.sessions=[{...task,cwd:"D:/different"}];
  const rows=taskRows(state).filter(row=>row.id==="s2");
  assert.equal(rows.length,2);
  for (const row of rows) {
    assert.equal(row.mismatched,true);
    assert.equal(await runCenterAction(state,row,{type:"stop"}),false);
  }
});

test("detached tasks cannot reuse another project's cached messages or graph with the same ID",()=>{
  const {state,task}=fixture();
  const original=taskRows(state)[0];
  assert.equal(hasLocalHistory(state,original),true);
  state.sessions=state.sessions.filter(s=>s.id!==task.sessionId);
  state.backgroundTasks.pendingApprovals=[];
  state.backgroundTasks.sessions=[{...task,cwd:"D:/different",detached:true}];
  const detached=taskRows(state).find(row=>row.id===task.sessionId);
  assert.equal(detached.mismatched,false);
  assert.equal(hasLocalHistory(state,detached),false);
  assert.equal(hasLocalHistory(state,original),false);
});

test("summary respects latest user turn, token scope, graph progress and redaction",()=>{
  const messages=[
    {role:"assistant",text:"old",verification:{status:"passed"}},
    {role:"user",text:"fix"},
    {role:"assistant",text:"key sk-secret12345",usage:{totalTokens:33,costUsd:0.03}}
  ];
  const summary=taskSummary(messages,{items:[{status:"completed"},{status:"pending"}]});
  assert.equal(summary.verification,undefined);
  assert.equal(summary.tokens,33);
  assert.equal(summary.cost,0.03);
  assert.equal(summary.completed,1);
  assert.equal(summary.count,2);
  assert.doesNotMatch(summary.last,/secret12345/);
  messages.push({role:"assistant",text:"",usage:{totalTokens:7}},{role:"system",verification:{status:"revise"}});
  assert.equal(taskSummary(messages).tokens,40);
  assert.equal(taskSummary(messages).cost,undefined);
  assert.equal(taskSummary(messages).verification.status,"revise");
});

test("workflow insertion only appends to the chosen draft and preserves the active model and permissions",()=>{
  const {state, session}=fixture(), actions=[];
  state.permissionMode="normal";
  state.activeModel={provider:"custom",id:"user/selected"};
  state.appendToComposer=(...args)=>actions.push(args);
  state.setSidebarView=view=>actions.push(view);
  assert.equal(appendWorkflow(state,session,"D:/b","build"),false);
  assert.equal(appendWorkflow(state,session,"D:/a","build"),true);
  state.activeSessionId="s2";
  assert.equal(appendWorkflow(state,session,"D:/a","build"),false);
  assert.deepEqual(actions,[["build","s1"],"sessions"]);
  assert.equal(state.permissionMode,"normal");
  assert.equal(state.activeModel.id,"user/selected");
});

test("workflow engine compiles variables, verification commands, and validates required inputs", async () => {
  const engine = await loadRendererLibModule("workflow-engine");
  const presets = await loadRendererLibModule("workflow-presets");
  const develop = presets.createBuiltinWorkflows("zh").find(w => w.id === "develop");
  assert.ok(develop);
  assert.equal(develop.steps.length, 4);

  const vars = engine.extractTemplateVariables(develop);
  assert.deepEqual(vars, ["feature", "scope", "verifyCmd"]);

  const missing = engine.validateWorkflowRun(develop, { feature: "   ", verifyCmd: "npm test" });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "missing-required");
  assert.deepEqual(missing.missingFields, ["需求描述"]);

  const compiled = engine.compileWorkflowPipeline(
    develop,
    { feature: "增加工作流引擎", scope: "", verifyCmd: "npm run check" },
    "zh"
  );
  assert.equal(compiled.length, 4);
  assert.match(compiled[0].prompt, /Stage 1\/4/);
  assert.match(compiled[0].prompt, /增加工作流引擎/);
  assert.equal(compiled[0].prompt.includes("参考范围："), false, "空可选参数行应被自动清理");
  assert.match(compiled[2].prompt, /npm run check/);
  assert.equal(compiled[2].verifyCommand, "npm run check");
});

test("workflow engine persists v2 definitions, migrates legacy v1 drafts, and validates JSON import", async () => {
  const engine = await loadRendererLibModule("workflow-engine");
  const mem = new Map();
  const storage = {
    getItem: k => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, String(v))
  };

  mem.set("equaxis.workflow.v1.zh.develop", "我的旧版功能开发指令");
  const migrated = engine.loadWorkflowDefinitions("zh", storage);
  assert.equal(migrated.find(w => w.id === "develop").steps[0].prompt, "我的旧版功能开发指令");

  const blank = engine.createBlankWorkflow("zh");
  assert.equal(engine.saveWorkflowDefinitions("zh", [...migrated, blank], storage), true);
  const reloaded = engine.loadWorkflowDefinitions("zh", storage);
  assert.equal(reloaded.some(w => w.id === blank.id && !w.builtin), true);

  const exported = engine.exportWorkflowJson(blank);
  const imported = engine.importWorkflowJson(exported);
  assert.ok(imported);
  assert.equal(imported.name, blank.name);
  assert.equal(imported.steps.length, blank.steps.length);
  assert.equal(engine.importWorkflowJson('{"name":"broken","steps":[]}'), null);
  assert.equal(engine.importWorkflowJson("not-json"), null);
});

test("launchWorkflowPipeline creates isolated session, dispatches stage 1 first, queues remaining stages, and respects gate", async () => {
  const engine = await loadRendererLibModule("workflow-engine");
  const presets = await loadRendererLibModule("workflow-presets");
  const develop = presets.createBuiltinWorkflows("zh").find(w => w.id === "develop");

  const calls = [];
  const createdSession = { id: "wf-sess-1", path: "D:/sessions/wf.jsonl", cwd: "D:/repo", isRunning: false };
  const store = {
    sessions: [],
    activeSessionId: null,
    activeSessionCwd: "",
    cwd: "D:/repo",
    streamingSessionIds: [],
    createSession: async opts => {
      calls.push(["createSession", opts]);
      store.sessions.push(createdSession);
      return createdSession;
    },
    renameSession: async (id, name) => {
      calls.push(["renameSession", id, name]);
    },
    sendPrompt: async (text, _comments, opts) => {
      calls.push(["sendPrompt", opts.targetSessionId, text.split("\n")[0]]);
      store.streamingSessionIds.push(opts.targetSessionId);
      return true;
    },
    enqueuePrompt: params => {
      calls.push(["enqueuePrompt", params.sessionId, params.text.split("\n")[0]]);
      return { id: "q-" + calls.length, createdAt: Date.now(), ...params };
    },
    setQueueHold: (sid, reason) => {
      calls.push(["setQueueHold", sid, reason]);
    },
    setSidebarView: view => {
      calls.push(["setSidebarView", view]);
    }
  };

  const res = await engine.launchWorkflowPipeline(
    store,
    develop,
    { feature: "多阶段流水线", verifyCmd: "npm test" },
    { target: "new-session", cwd: "D:/repo", isolatedWorktree: true, pauseAfterFirst: true, locale: "zh" }
  );

  assert.equal(res.ok, true);
  assert.equal(res.sessionId, "wf-sess-1");
  assert.equal(res.stepCount, 4);
  assert.equal(res.gated, true);
  assert.deepEqual(calls[0], ["createSession", { cwd: "D:/repo", isolatedWorktree: true, mode: "code" }]);
  assert.equal(calls[1][0], "renameSession");
  assert.equal(calls[2][0], "sendPrompt");
  assert.match(calls[2][2], /Stage 1\/4/);
  assert.equal(calls[3][0], "enqueuePrompt");
  assert.match(calls[3][2], /Stage 2\/4/);
  assert.equal(calls[4][0], "enqueuePrompt");
  assert.match(calls[4][2], /Stage 3\/4/);
  assert.equal(calls[5][0], "enqueuePrompt");
  assert.match(calls[5][2], /Stage 4\/4/);
  assert.deepEqual(calls[6], ["setQueueHold", "wf-sess-1", "manual"]);
  assert.deepEqual(calls[7], ["setSidebarView", "sessions"]);

  // 当目标会话已在运行中时，全部阶段顺序入队且不强行打断当前运行轮次
  const busyCalls = [];
  const busySession = { id: "s-busy", path: "D:/sessions/b.jsonl", cwd: "D:/repo", isRunning: true };
  const busyStore = {
    ...store,
    sessions: [busySession],
    activeSessionId: "s-busy",
    activeSessionCwd: "D:/repo",
    streamingSessionIds: ["s-busy"],
    sendPrompt: async () => { busyCalls.push("sendPrompt"); return true; },
    enqueuePrompt: p => { busyCalls.push(["enqueue", p.text.split("\n")[0]]); return { id: "q", createdAt: 1, ...p }; },
    setQueueHold: (sid, reason) => busyCalls.push(["hold", sid, reason]),
    setSidebarView: v => busyCalls.push(["view", v])
  };
  const busyRes = await engine.launchWorkflowPipeline(
    busyStore,
    develop,
    { feature: "排队追加任务", verifyCmd: "npm test" },
    { target: "current-session", cwd: "D:/repo", session: busySession, pauseAfterFirst: false, locale: "zh" }
  );
  assert.equal(busyRes.ok, true);
  assert.equal(busyCalls.filter(c => c === "sendPrompt").length, 0);
  assert.equal(busyCalls.filter(c => Array.isArray(c) && c[0] === "enqueue").length, 4);
});
