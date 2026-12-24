import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createTaskStore, detectBlockedByCycle, summarizeTaskGraph } from "../../src/task-store.mjs";
import { loadRendererLibModule } from "./load-main.mjs";

test("workflow-engine 与 SessionTaskGraph 真实联动：写入带 blockedBy 依赖链的任务图并容错隔离", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-wf-taskgraph-ws-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-wf-taskgraph-home-"));
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const engine = await loadRendererLibModule("workflow-engine");
  const presets = await loadRendererLibModule("workflow-presets");
  const develop = presets.createBuiltinWorkflows("zh").find((w) => w.id === "develop");
  assert.ok(develop && develop.steps.length === 4);

  // 1. 真实联动：store.updateSessionTask 接入真实 createTaskStore 落盘校验 DAG 状态机
  const createdSession = {
    id: "wf-graph-sess-1",
    path: path.join(home, "sessions", "wf-graph-sess-1.jsonl"),
    cwd: workspace,
    isRunning: false
  };
  const taskSyncInputs = [];
  let persistedGraph = null;
  let realTaskStore = null;

  const store = {
    sessions: [],
    activeSessionId: null,
    activeSessionCwd: "",
    cwd: workspace,
    streamingSessionIds: [],
    createSession: async () => {
      store.sessions.push(createdSession);
      return createdSession;
    },
    renameSession: async () => {},
    sendPrompt: async (_text, _comments, opts) => {
      store.streamingSessionIds.push(opts.targetSessionId);
      return true;
    },
    enqueuePrompt: (params) => ({ id: `q-${Math.random().toString(36).slice(2, 6)}`, createdAt: Date.now(), ...params }),
    setQueueHold: () => {},
    setSidebarView: () => {},
    updateSessionTask: async (input) => {
      taskSyncInputs.push(input);
      realTaskStore = createTaskStore({ projectRoot: input.cwd || workspace, sessionId: input.sessionId });
      const committed = realTaskStore.writeTodos({
        objective: input.objective,
        focus: input.focus,
        items: input.items,
        mode: "replace"
      });
      persistedGraph = committed.graph;
      return persistedGraph;
    }
  };

  const launchRes = await engine.launchWorkflowPipeline(
    store,
    develop,
    { feature: "融合工作流与任务图", verifyCmd: "npm test" },
    { target: "new-session", cwd: workspace, isolatedWorktree: false, pauseAfterFirst: false, locale: "zh" }
  );

  assert.equal(launchRes.ok, true);
  assert.equal(launchRes.sessionId, "wf-graph-sess-1");
  assert.equal(launchRes.stepCount, 4);
  assert.equal(taskSyncInputs.length, 1);

  const syncPayload = taskSyncInputs[0];
  assert.equal(syncPayload.sessionId, "wf-graph-sess-1");
  assert.equal(syncPayload.cwd, workspace);
  assert.equal(syncPayload.objective, develop.name);
  assert.equal(syncPayload.focus, develop.steps[0].title);
  assert.equal(syncPayload.items.length, 4);

  // 验证阶段 1 为 in_progress 无前驱，阶段 2..4 为 pending 且 blockedBy 严格串接前驱 ID
  assert.equal(syncPayload.items[0].status, "in_progress");
  assert.deepEqual(syncPayload.items[0].blockedBy, []);
  for (let i = 1; i < syncPayload.items.length; i += 1) {
    assert.equal(syncPayload.items[i].status, "pending");
    assert.deepEqual(syncPayload.items[i].blockedBy, [syncPayload.items[i - 1].id]);
    assert.equal(syncPayload.items[i].title, develop.steps[i].title);
  }

  // 验证真实 TaskStore 落盘与 DAG 状态机约束（无环、跳过前驱被拦截、完成前驱可推进）
  assert.ok(persistedGraph && realTaskStore);
  assert.equal(detectBlockedByCycle(persistedGraph.items), null);
  const summary = summarizeTaskGraph(persistedGraph);
  assert.equal(summary.counts.total, 4);
  assert.equal(summary.counts.in_progress, 1);
  assert.equal(summary.counts.pending, 3);
  assert.equal(fs.existsSync(path.join(workspace, ".equaxis")), false, "任务图落盘不得污染外部工作区");

  // 试图跳过第 1 阶段直接启动第 2 阶段必须被 DAG blockedBy 守卫阻断
  assert.throws(
    () => realTaskStore.updateTask({ id: persistedGraph.items[1].id, status: "in_progress" }),
    /blocked by incomplete prerequisite/i
  );
  // 完成第 1 阶段后，第 2 阶段可顺利切入 in_progress
  realTaskStore.updateTask({ id: persistedGraph.items[0].id, status: "completed" });
  const stage2Res = realTaskStore.updateTask({ id: persistedGraph.items[1].id, status: "in_progress" });
  assert.equal(stage2Res.task.status, "in_progress");

  // 2. 容错性：updateSessionTask 抛异常时绝不阻断工作流主派发与切回会话视图
  const sidebarViews = [];
  const failingTaskStore = {
    ...store,
    sessions: [],
    streamingSessionIds: [],
    setSidebarView: (view) => sidebarViews.push(view),
    updateSessionTask: async () => {
      throw new Error("simulated IPC failure");
    }
  };
  const resilientRes = await engine.launchWorkflowPipeline(
    failingTaskStore,
    develop,
    { feature: "任务图失败容错", verifyCmd: "npm test" },
    { target: "new-session", cwd: workspace, locale: "zh" }
  );
  assert.equal(resilientRes.ok, true);
  assert.deepEqual(sidebarViews, ["sessions"]);

  // 3. 原子性：当主派发失败（sendPrompt 返回 false）时，绝不提前写入孤儿任务图
  let orphanTaskCalls = 0;
  const dispatchFailStore = {
    ...store,
    sessions: [],
    streamingSessionIds: [],
    sendPrompt: async () => false,
    updateSessionTask: async () => {
      orphanTaskCalls += 1;
      return null;
    }
  };
  const failedRes = await engine.launchWorkflowPipeline(
    dispatchFailStore,
    develop,
    { feature: "派发失败不落脏图", verifyCmd: "npm test" },
    { target: "new-session", cwd: workspace, locale: "zh" }
  );
  assert.equal(failedRes.ok, false);
  assert.equal(failedRes.reason, "dispatch-failed");
  assert.equal(orphanTaskCalls, 0);

  // 4. 重复 step.id 归一化去重，避免自定义工作流导致 Task Graph ID 冲突
  const dupInput = engine.buildWorkflowTaskGraphInput(
    { name: "重复 ID 自定义流" },
    [
      { id: "dup", index: 1, total: 3, title: "步骤一", kind: "plan", prompt: "p1", pauseBefore: false },
      { id: "dup", index: 2, total: 3, title: "步骤二", kind: "implement", prompt: "p2", pauseBefore: false },
      { id: "", index: 3, total: 3, title: "步骤三", kind: "verify", prompt: "p3", pauseBefore: false }
    ],
    "sess-dup",
    workspace
  );
  assert.deepEqual(
    dupInput.items.map((it) => it.id),
    ["dup", "dup-2", "wf-stage-3"]
  );
  assert.deepEqual(dupInput.items[0].blockedBy, []);
  assert.deepEqual(dupInput.items[1].blockedBy, ["dup"]);
  assert.deepEqual(dupInput.items[2].blockedBy, ["dup-2"]);
  assert.equal(detectBlockedByCycle(dupInput.items), null);
});
