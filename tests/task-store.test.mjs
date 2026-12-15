import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-task-store-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import * as protocolIndex from "#protocol";
import {
  PLAN_READ_ONLY_TOOLS,
  RISK,
  evaluateDesktopPermissionMode
} from "#protocol/permission";
import * as workspaceEventsProtocol from "#protocol/workspace-events";
import {
  WORKSPACE_EVENT_PROTOCOL_VERSION,
  WORKSPACE_EVENT_STATUS_KEY,
  WORKSPACE_EVENT_STATUS_PREFIX,
  decodeWorkspaceEvent,
  encodeWorkspaceEvent,
  validateWorkspaceEvent
} from "#protocol/workspace-events";
import { checkArchitectureDeps, extractModuleSpecifiers } from "../scripts/check-arch-deps.mjs";
import { createGoalStore, goalStatePath, loadGoalState } from "../src/goal-state.mjs";
import { resetTelemetryHubs } from "../src/extension-runtime-services.mjs";
import {
  createTaskStore,
  detectBlockedByCycle,
  formatTaskRecitation,
  reconcileAndValidateTaskGraph,
  taskGraphPath
} from "../src/task-store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function makeWorkspace(t, prefix = "equaxis-task-store-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeClock(startIso = "2026-12-05T10:00:00.000Z") {
  let ms = Date.parse(startIso);
  return {
    now: () => {
      const iso = new Date(ms).toISOString();
      ms += 1000;
      return iso;
    }
  };
}

// ---------------------------------------------------------------------------
// 1. workspace-events 协议：零内部依赖、编解码、脱敏与 Plan 权限放行
// ---------------------------------------------------------------------------

test("packages/protocol/workspace-events.mjs 零内部依赖、支持 require(esm) 与 #protocol 聚合导出", () => {
  const absFile = path.join(repoRoot, "packages", "protocol", "workspace-events.mjs");
  const code = fs.readFileSync(absFile, "utf8");
  const specs = extractModuleSpecifiers(code, absFile);
  for (const item of specs) {
    assert.equal(
      item.specifier.startsWith("node:"),
      true,
      `workspace-events.mjs:${item.line} 禁止导入非 node:* 模块: ${item.specifier}`
    );
  }

  const req = createRequire(import.meta.url);
  const reqMod = req(absFile);
  assert.equal(reqMod.WORKSPACE_EVENT_PROTOCOL_VERSION, 1);
  assert.equal(reqMod.WORKSPACE_EVENT_STATUS_KEY, "equaxis.event");
  assert.equal(typeof reqMod.encodeWorkspaceEvent, "function");
  assert.equal(typeof reqMod.decodeWorkspaceEvent, "function");

  assert.equal(protocolIndex.WORKSPACE_EVENT_PROTOCOL_VERSION, workspaceEventsProtocol.WORKSPACE_EVENT_PROTOCOL_VERSION);
  assert.equal(protocolIndex.encodeWorkspaceEvent, workspaceEventsProtocol.encodeWorkspaceEvent);
  assert.equal(protocolIndex.decodeWorkspaceEvent, workspaceEventsProtocol.decodeWorkspaceEvent);
  assert.equal(protocolIndex.validateWorkspaceEvent, workspaceEventsProtocol.validateWorkspaceEvent);

  const archReport = checkArchitectureDeps({ repoRoot });
  assert.equal(archReport.ok, true, JSON.stringify(archReport));
});

test("workspace-events 四类事件编解码、凭据脱敏、UTF-16 截断与异常载荷拒绝", () => {
  assert.equal(WORKSPACE_EVENT_PROTOCOL_VERSION, 1);
  const fakeKey = ["sk", "ant", "api03", "secretvalue1234567890"].join("-");
  const fakeEqc = "eqc1_supersecret999";
  const emojiTitle = "🎯".repeat(200);

  const todoEncoded = encodeWorkspaceEvent({
    kind: "todo.snapshot",
    graph: {
      schemaVersion: 1,
      sessionId: "sess-1",
      objective: `Ship with Bearer ${fakeKey}`,
      focus: "Core",
      revision: 2,
      updatedAt: "2026-12-05T10:00:00.000Z",
      items: [
        {
          id: "t1",
          title: emojiTitle,
          status: "completed",
          blockedBy: [],
          evidence: `token=${fakeEqc} api_key=${fakeKey}`,
          updatedAt: "2026-12-05T10:00:00.000Z"
        }
      ]
    }
  });
  assert.ok(todoEncoded.startsWith(WORKSPACE_EVENT_STATUS_PREFIX));
  const todoDecoded = decodeWorkspaceEvent(WORKSPACE_EVENT_STATUS_KEY, todoEncoded);
  assert.equal(todoDecoded?.kind, "todo.snapshot");
  assert.equal(todoDecoded.graph.objective.includes(fakeKey), false);
  assert.match(todoDecoded.graph.objective, /Bearer \[REDACTED\]/);
  assert.equal(todoDecoded.graph.items[0].evidence.includes(fakeEqc), false);
  assert.equal(todoDecoded.graph.items[0].title.includes("\uFFFD"), false);

  const swarmEncoded = encodeWorkspaceEvent({
    kind: "swarm.update",
    swarmId: "swarm-1",
    title: "Wave 1",
    status: "active",
    workers: [{ name: "todos-core", state: "working", model: "gpt-5", workspace: "share" }]
  });
  assert.equal(decodeWorkspaceEvent(swarmEncoded)?.kind, "swarm.update");

  const boardEncoded = encodeWorkspaceEvent({
    kind: "swarm.board_message",
    swarmId: "swarm-1",
    seq: 8,
    agent: "coordinator",
    text: `Check https://user:pw1234@example.com/repo`,
    mentions: ["todos-core"],
    msgKind: "brief"
  });
  const boardDecoded = decodeWorkspaceEvent(boardEncoded);
  assert.equal(boardDecoded?.kind, "swarm.board_message");
  assert.equal(boardDecoded.text.includes("pw1234"), false);

  const chkEncoded = encodeWorkspaceEvent({
    kind: "checkpoint.created",
    checkpointId: "chk-1",
    sessionId: "sess-1",
    files: ["src/task-store.mjs"],
    backend: "shadow-git"
  });
  assert.equal(decodeWorkspaceEvent(chkEncoded)?.kind, "checkpoint.created");

  // 错误 key、畸形载荷或非法状态均安全返回 null / valid=false
  assert.equal(decodeWorkspaceEvent("other", todoEncoded), null);
  assert.equal(decodeWorkspaceEvent(WORKSPACE_EVENT_STATUS_KEY, "equaxis.event:v1:{broken"), null);
  assert.equal(decodeWorkspaceEvent("plain text"), null);
  assert.equal(validateWorkspaceEvent({ kind: "todo.snapshot", graph: { sessionId: "s", items: [{ id: "1", title: "x", status: "bogus" }] } }).ok, false);
  assert.equal(validateWorkspaceEvent({ kind: "swarm.board_message", seq: -1, agent: "a", text: "hi" }).ok, false);
});

test("PLAN_READ_ONLY_TOOLS 放行 Tasks / LSP / Swarm 只读工具且保留明文密钥硬拦截", () => {
  for (const toolName of ["todo_write", "task_update", "task_list", "lsp_query", "read_board", "swarm_wait"]) {
    assert.equal(PLAN_READ_ONLY_TOOLS.has(toolName), true, `${toolName} must be in PLAN_READ_ONLY_TOOLS`);
    const verdict = evaluateDesktopPermissionMode({
      mode: "plan",
      toolName,
      classification: { risk: RISK.MEDIUM, reason: "unregistered tool", approval: false }
    });
    assert.equal(verdict.allowed, true);
    assert.equal(verdict.decision, "allow");
  }

  const secretBlocked = evaluateDesktopPermissionMode({
    mode: "plan",
    toolName: "todo_write",
    classification: { risk: RISK.BLOCKED, reason: "possible raw secret in tool arguments", approval: false, redactInput: true }
  });
  assert.equal(secretBlocked.allowed, false);
  assert.equal(secretBlocked.decision, "deny");
});

// ---------------------------------------------------------------------------
// 2. Task Graph 持久化引擎：DAG 环检测、解锁、单 Owner 门控与并发版本
// ---------------------------------------------------------------------------

test("task-store: DAG 环检测、路径越狱防御与乐观并发版本号控制", (t) => {
  const root = makeWorkspace(t);
  const clk = makeClock();
  const store = createTaskStore({ projectRoot: root, sessionId: "sess-dag", now: clk.now });

  assert.throws(() => taskGraphPath(root, "../escape"), /Invalid task sessionId/);
  assert.throws(() => taskGraphPath(root, "bad:stream"), /alternate data stream/);
  assert.throws(() => createTaskStore({ projectRoot: root, sessionId: "s1", rootDir: "../outside" }), /escapes/i);

  // 自环与三跳环均显式拒绝
  assert.deepEqual(detectBlockedByCycle([{ id: "a", blockedBy: ["a"] }]), ["a", "a"]);
  assert.throws(
    () => store.writeTodos({ items: [{ id: "a", title: "A", blockedBy: ["b"] }, { id: "b", title: "B", blockedBy: ["a"] }] }),
    /Dependency cycle detected/
  );
  assert.equal(store.getGraph().items.length, 0);

  const first = store.writeTodos({
    objective: "Build Task Graph",
    items: [
      { id: "t1", title: "Design schema", status: "pending" },
      { id: "t2", title: "Write store", blockedBy: ["t1"] },
      { id: "t3", title: "Write tests", blockedBy: ["t1", "t2"] }
    ]
  });
  assert.equal(first.graph.revision, 1);
  assert.equal(first.graph.items[1].status, "blocked");
  assert.equal(first.graph.items[2].status, "blocked");

  // 并发版本冲突校验
  assert.throws(
    () => store.updateTask({ id: "t1", status: "in_progress", expectedRevision: 0 }),
    /revision conflict/i
  );

  // 重建 store 验证磁盘持久化与 revision 单调递增
  const reloaded = createTaskStore({ projectRoot: root, sessionId: "sess-dag", now: clk.now });
  assert.equal(reloaded.getGraph().revision, 1);
  const res2 = reloaded.updateTask({ id: "t1", status: "in_progress", expectedRevision: 1 });
  assert.equal(res2.graph.revision, 2);
});

test("task-store: 前置未完成禁止切 in_progress、completed 自动解锁与单 Owner 单 in_progress 门控", (t) => {
  const root = makeWorkspace(t);
  const clk = makeClock();
  const store = createTaskStore({ projectRoot: root, sessionId: "sess-gate", now: clk.now });

  store.writeTodos({
    items: [
      { id: "t1", title: "Step 1", status: "in_progress" },
      { id: "t2", title: "Step 2", status: "pending" },
      { id: "t3", title: "Step 3", status: "blocked", blockedBy: ["t1"] },
      { id: "t4", title: "Worker step", status: "pending", owner: "worker-a" }
    ]
  });

  // 同 owner ("main") 禁止第 2 条 in_progress
  assert.throws(
    () => store.updateTask({ id: "t2", status: "in_progress" }),
    /Owner "main" already has an in_progress task/
  );

  // 不同 owner ("worker-a") 允许并发持有 1 条 in_progress
  const workerRes = store.updateTask({ id: "t4", status: "in_progress" });
  assert.equal(workerRes.task.status, "in_progress");

  // 前置 t1 未 completed 时禁止将 t3 切为 in_progress（即使 t1 完成前先 pause 也不行）
  assert.throws(
    () => store.updateTask({ id: "t3", status: "in_progress" }),
    /blocked by incomplete prerequisite.*t1/
  );

  // 完成 t1 后，t3 自动由 blocked 解锁为 pending
  const doneRes = store.updateTask({ id: "t1", status: "completed", evidence: "ok" });
  assert.deepEqual(doneRes.unlockedIds, ["t3"]);
  assert.equal(doneRes.graph.items.find((it) => it.id === "t3")?.status, "pending");

  // 现在 t3 已就绪，允许切 in_progress
  const ready = store.listTasks({ readyOnly: true });
  assert.deepEqual(ready.items.map((it) => it.id).sort(), ["t2", "t3"]);
  const startT3 = store.updateTask({ id: "t3", status: "in_progress" });
  assert.equal(startT3.task.status, "in_progress");
});

test("task-store: 存在活跃 Goal 时自动同步摘要且不破坏现有字段", (t) => {
  const root = makeWorkspace(t);
  const goalStore = createGoalStore({ projectRoot: root });
  goalStore.activateGoal({ id: "g-1", objective: "Ship Todos" });

  const taskStore = createTaskStore({ projectRoot: root, sessionId: "sess-goal" });
  const res = taskStore.writeTodos({
    focus: "Implement store",
    items: [
      { id: "t1", title: "Protocol", status: "completed" },
      { id: "t2", title: "Store", status: "in_progress" }
    ]
  });
  assert.equal(res.goalSync.synced, true);
  const packet = loadGoalState(goalStatePath(root, ".pi/runtime/goals"));
  assert.equal(packet.goals["g-1"].taskSummary.counts.completed, 1);
  assert.equal(packet.goals["g-1"].taskSummary.counts.total, 2);
  assert.match(packet.goals["g-1"].nextAction, /^\[tasks\] 1\/2 completed/);
});

// ---------------------------------------------------------------------------
// 3. Pi Extension 集成：工具调用、状态广播、压缩复诵与防遗忘提醒
// ---------------------------------------------------------------------------

test("task-todos.ts 扩展加载、工具集成、session_compact 尾部复诵与 agent_before_settle 单次提醒", async (t) => {
  const ws = makeWorkspace(t, "equaxis-task-ext-");
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = path.join(ws, ".equaxis-home");
  t.after(async () => {
    await resetTelemetryHubs();
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
  });

  const extPath = path.join(repoRoot, ".pi", "extensions", "task-todos.ts");
  const loaded = await discoverAndLoadExtensions([extPath], ws, path.join(repoRoot, ".pi", "agent"));
  assert.deepEqual(loaded.errors, []);
  const ext = loaded.extensions[0];
  assert.ok(ext);
  assert.ok(ext.tools.has("todo_write"));
  assert.ok(ext.tools.has("task_update"));
  assert.ok(ext.tools.has("task_list"));
  assert.ok(ext.commands.has("tasks"));

  const appendedEntries = [];
  const statuses = [];
  const branchEntries = [];
  loaded.runtime.appendEntry = (customType, data) => {
    const entry = { type: "custom", customType, data };
    appendedEntries.push(entry);
    branchEntries.push(entry);
  };

  const ctx = {
    cwd: ws,
    hasUI: true,
    sessionManager: {
      getSessionId: () => "ext-session-1",
      getBranch: () => branchEntries
    },
    ui: {
      notify: () => {},
      setStatus: (key, text) => statuses.push({ key, text })
    }
  };

  const sessionStart = ext.handlers.get("session_start")?.[0];
  const sessionCompact = ext.handlers.get("session_compact")?.[0];
  const sessionTree = ext.handlers.get("session_tree")?.[0];
  const beforeAgentStart = ext.handlers.get("before_agent_start")?.[0];
  const beforeSettle = ext.handlers.get("agent_before_settle")?.[0];
  assert.ok(sessionStart && sessionCompact && sessionTree && beforeAgentStart && beforeSettle);

  await sessionStart({ type: "session_start", reason: "new" }, ctx);

  // 1) todo_write 超过 12 条返回温和 warning 但不中断，同时写入 entry 与广播 todo.snapshot
  const manyItems = Array.from({ length: 13 }, (_, idx) => ({
    id: `m-${idx + 1}`,
    title: `Step ${idx + 1}`,
    status: idx === 0 ? "in_progress" : "pending"
  }));
  const writeDef = ext.tools.get("todo_write").definition;
  const writeRes = await writeDef.execute("tc-1", { objective: "Large plan", focus: "Step 1", items: manyItems }, undefined, undefined, ctx);
  assert.match(writeRes.content[0].text, /Warning: Checklist currently has 13 items/);
  assert.ok(writeRes.details.warning);
  assert.equal(appendedEntries.at(-1)?.customType, "equaxis-task-graph");
  const lastBroadcast = decodeWorkspaceEvent(statuses.at(-1)?.key, statuses.at(-1)?.text);
  assert.equal(lastBroadcast?.kind, "todo.snapshot");
  assert.equal(lastBroadcast.graph.items.length, 13);

  // 2) task_update 增量更新并验证 task_list 只读查询
  const updateDef = ext.tools.get("task_update").definition;
  const listDef = ext.tools.get("task_list").definition;
  await updateDef.execute("tc-2", { id: "m-1", status: "completed", evidence: "done" }, undefined, undefined, ctx);
  await updateDef.execute("tc-3", { id: "m-2", status: "in_progress", focus: "Step 2" }, undefined, undefined, ctx);
  const listRes = await listDef.execute("tc-4", { status: "in_progress" }, undefined, undefined, ctx);
  assert.equal(listRes.details.items.length, 1);
  assert.equal(listRes.details.items[0].id, "m-2");

  // 3) 压缩后 before_agent_start 仅注入尾部复诵消息，严禁改写 systemPrompt
  const nonCompactRes = await beforeAgentStart(
    { type: "before_agent_start", messageType: "user", prompt: "continue", systemPrompt: "STATIC_SYS" },
    ctx
  );
  assert.equal(nonCompactRes, undefined);

  await sessionCompact({ type: "session_compact", reason: "threshold", willRetry: false }, ctx);
  const compactInjected = await beforeAgentStart(
    { type: "before_agent_start", messageType: "user", prompt: "next", systemPrompt: "STATIC_SYS" },
    ctx
  );
  assert.equal("systemPrompt" in (compactInjected ?? {}), false);
  assert.equal(compactInjected?.message?.customType, "equaxis-todo-recitation");
  assert.equal(compactInjected?.message?.display, false);
  assert.match(compactInjected?.message?.content, /<equaxis_active_tasks>/);
  assert.match(compactInjected?.message?.content, /m-2: Step 2/);

  // 复诵为一次性消费，下一轮不重复注入
  const secondRun = await beforeAgentStart(
    { type: "before_agent_start", messageType: "user", prompt: "again", systemPrompt: "STATIC_SYS" },
    ctx
  );
  assert.equal(secondRun, undefined);

  // 4) agent_before_settle 若存在 in_progress，本轮最多轻提醒 1 次
  const firstReminder = await beforeSettle({ type: "agent_before_settle", outcome: "completed", entries: [], continue: false }, ctx);
  assert.equal(firstReminder?.continue, true);
  assert.equal(firstReminder?.entries?.[0]?.customType, "equaxis-todo-reminder");
  assert.match(firstReminder?.entries?.[0]?.content, /m-2: Step 2/);

  const secondReminder = await beforeSettle({ type: "agent_before_settle", outcome: "completed", entries: [], continue: false }, ctx);
  assert.equal(secondReminder, undefined);

  // abort 场景不打扰用户
  await beforeAgentStart({ type: "before_agent_start", messageType: "user", prompt: "new run", systemPrompt: "STATIC_SYS" }, ctx);
  const abortedSettle = await beforeSettle({ type: "agent_before_settle", outcome: "aborted", entries: [], continue: false }, ctx);
  assert.equal(abortedSettle, undefined);

  // 5) session_start (resume) 与 session_tree 分支切换恢复
  await sessionStart({ type: "session_start", reason: "resume" }, ctx);
  const resumeRecitation = await beforeAgentStart(
    { type: "before_agent_start", messageType: "user", prompt: "resume", systemPrompt: "STATIC_SYS" },
    ctx
  );
  assert.equal(resumeRecitation?.message?.customType, "equaxis-todo-recitation");

  branchEntries.length = 0;
  await sessionTree({ type: "session_tree", newLeafId: "root", oldLeafId: "leaf" }, ctx);
  const afterTreeList = await listDef.execute("tc-5", {}, undefined, undefined, ctx);
  assert.equal(afterTreeList.details.items.length, 0);
  assert.ok(formatTaskRecitation(afterTreeList.details.graph) === "");

  // 6) 全部任务完成或取消后自动清空过时 focus，避免完成态仍残留旧步骤文案
  const clearedFocus = reconcileAndValidateTaskGraph({
    sessionId: "sess-done",
    objective: "Finish all",
    focus: "第 2 步: 测状态流转与依赖解锁",
    items: [
      { id: "d1", title: "Step 1", status: "completed" },
      { id: "d2", title: "Step 2", status: "cancelled" }
    ]
  });
  assert.equal(clearedFocus.graph.focus, undefined);
});
