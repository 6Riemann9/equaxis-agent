import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");

const tmpBuildDir = fs.mkdtempSync(
  path.join(os.tmpdir(), `equaxis-session-reducer-test-${process.pid}-`)
);

after(() => {
  try {
    fs.rmSync(tmpBuildDir, { recursive: true, force: true });
  } catch {
    // 清理临时构建目录失败时忽略
  }
});

const outfile = path.join(tmpBuildDir, "session-event-reducer.mjs");
await build({
  entryPoints: [
    path.join(desktopRoot, "src", "renderer", "store", "slices", "session", "session-event-reducer.ts")
  ],
  outfile,
  bundle: true,
  splitting: false,
  platform: "neutral",
  format: "esm",
  target: "es2022",
  tsconfig: path.join(desktopRoot, "tsconfig.json"),
  logLevel: "silent"
});

const { reduceAgentEvent } = await import(pathToFileURL(outfile).href);

function createBaseState(overrides = {}) {
  return {
    sessions: [
      {
        id: "s1",
        path: "/tmp/s1.jsonl",
        cwd: "/tmp/proj",
        name: "Session 1",
        createdAt: "2026-12-06T00:00:00.000Z",
        updatedAt: "2026-12-06T00:00:00.000Z",
        messageCount: 1,
        firstMessage: "hello",
        isRunning: false,
        permissionMode: "default"
      },
      {
        id: "s2",
        path: "/tmp/s2.jsonl",
        cwd: "/tmp/proj",
        name: "Session 2",
        createdAt: "2026-12-06T00:00:00.000Z",
        updatedAt: "2026-12-06T00:00:00.000Z",
        messageCount: 0,
        firstMessage: "",
        isRunning: false,
        permissionMode: "default"
      }
    ],
    activeSessionId: "s1",
    activeSessionPath: "/tmp/s1.jsonl",
    activeSessionCwd: "/tmp/proj",
    splitSessionId: null,
    sessionMeta: {},
    messagesBySession: { s1: [] },
    messageWindowBySession: {},
    sessionAccessOrder: [],
    streamingSessionIds: [],
    queuedPromptsBySession: {},
    backgroundTasks: null,
    activeModel: { provider: "openai", id: "gpt-4.1" },
    thinkingLevel: "medium",
    slashCommands: [],
    permissionMode: "default",
    permissionNotice: null,
    reviewComments: [],
    composerDraft: "",
    composerAttachments: [],
    executionEnv: "local",
    sshHosts: [],
    selectedSshHost: null,
    sideChatMessages: [],
    sideChatLoading: false,
    approvals: [],
    taskGraphsBySession: {},
    swarmsById: {},
    activeSwarmId: null,
    ...overrides
  };
}

function applyPatch(state, event) {
  return { ...state, ...reduceAgentEvent(state, event) };
}

test("reduceAgentEvent 覆盖 status 与 agent_end 的流式起停与消息收敛", () => {
  let state = createBaseState({
    messagesBySession: {
      s1: [{ id: "m1", role: "assistant", text: "hi", timestamp: 1000, streaming: true }]
    }
  });

  state = applyPatch(state, { sessionId: "s1", type: "status", isRunning: true });
  assert.equal(state.sessions[0].isRunning, true);
  assert.deepEqual(state.streamingSessionIds, ["s1"]);

  state = applyPatch(state, { sessionId: "s1", type: "status", isRunning: false });
  assert.equal(state.sessions[0].isRunning, false);
  assert.deepEqual(state.streamingSessionIds, []);
  assert.equal(state.messagesBySession.s1[0].streaming, false);
  assert.ok(state.sessionAccessOrder.includes("s1"));

  state = applyPatch(state, { sessionId: "s1", type: "status", isRunning: true });
  state = {
    ...state,
    messagesBySession: {
      ...state.messagesBySession,
      s1: [{ id: "m2", role: "assistant", text: "working", timestamp: 2000, streaming: true }]
    }
  };
  state = applyPatch(state, { sessionId: "s1", type: "agent_end" });
  assert.deepEqual(state.streamingSessionIds, []);
  assert.equal(state.messagesBySession.s1[0].streaming, false);
});

test("reduceAgentEvent 覆盖 message_start、text_delta、thinking_delta 与 message_end", () => {
  let state = createBaseState({
    messagesBySession: {
      s1: [{ id: "m0", role: "assistant", text: "old", timestamp: 1000, streaming: true }]
    }
  });

  // 活跃会话同步模型标签并收敛旧流式消息
  state = applyPatch(state, {
    sessionId: "s1",
    type: "message_start",
    messageId: "m1",
    modelLabel: "anthropic/claude-sonnet-4"
  });
  assert.deepEqual(state.activeModel, { provider: "anthropic", id: "claude-sonnet-4" });
  assert.equal(state.messagesBySession.s1.length, 2);
  assert.equal(state.messagesBySession.s1[0].streaming, false);
  assert.equal(state.messagesBySession.s1[1].id, "m1");
  assert.equal(state.messagesBySession.s1[1].streaming, true);

  // 重复 message_start 幂等不重复插入
  state = applyPatch(state, {
    sessionId: "s1",
    type: "message_start",
    messageId: "m1"
  });
  assert.equal(state.messagesBySession.s1.length, 2);

  // 非活跃会话 message_start 不覆盖当前 activeModel
  state = applyPatch(state, {
    sessionId: "s2",
    type: "message_start",
    messageId: "m2-bg",
    modelLabel: "openai/gpt-5"
  });
  assert.deepEqual(state.activeModel, { provider: "anthropic", id: "claude-sonnet-4" });

  // text_delta 与 thinking_delta（含新建与追加）
  state = applyPatch(state, {
    sessionId: "s1",
    type: "thinking_delta",
    messageId: "m1",
    delta: "plan..."
  });
  state = applyPatch(state, {
    sessionId: "s1",
    type: "text_delta",
    messageId: "m1",
    delta: "hello "
  });
  state = applyPatch(state, {
    sessionId: "s1",
    type: "text_delta",
    messageId: "m1",
    delta: "world"
  });
  const m1 = state.messagesBySession.s1.find((m) => m.id === "m1");
  assert.equal(m1.thinking, "plan...");
  assert.equal(m1.text, "hello world");

  // message_end 支持 expectingTools 与 planPending
  state = applyPatch(state, {
    sessionId: "s1",
    type: "message_end",
    messageId: "m1",
    expectingTools: true,
    planPending: true
  });
  assert.equal(state.messagesBySession.s1.find((m) => m.id === "m1").streaming, true);
  assert.equal(state.messagesBySession.s1.find((m) => m.id === "m1").planPending, true);

  state = applyPatch(state, {
    sessionId: "s1",
    type: "message_end",
    messageId: "m1",
    expectingTools: false
  });
  assert.equal(state.messagesBySession.s1.find((m) => m.id === "m1").streaming, false);
  assert.equal(state.messagesBySession.s1.find((m) => m.id === "m1").planPending, true);
});

test("reduceAgentEvent 覆盖 tool_start、tool_update 与 tool_end", () => {
  let state = createBaseState();

  // 目标消息不存在时 tool_start 自动补建助手消息
  state = applyPatch(state, {
    sessionId: "s1",
    type: "tool_start",
    messageId: "m-tool",
    tool: { id: "t1", name: "bash", argsSummary: "ls -la", status: "running" }
  });
  assert.equal(state.messagesBySession.s1.length, 1);
  assert.equal(state.messagesBySession.s1[0].tools.length, 1);
  assert.ok(typeof state.messagesBySession.s1[0].tools[0].startedAt === "number");

  // 重复 tool_start 同 toolId 覆盖而不重复追加
  state = applyPatch(state, {
    sessionId: "s1",
    type: "tool_start",
    messageId: "m-tool",
    tool: { id: "t1", name: "bash", argsSummary: "ls -lh", status: "running", startedAt: 1234 }
  });
  assert.equal(state.messagesBySession.s1[0].tools.length, 1);
  assert.equal(state.messagesBySession.s1[0].tools[0].argsSummary, "ls -lh");

  // tool_update 空输出忽略；非空输出更新工具卡片
  const emptyPatch = reduceAgentEvent(state, {
    sessionId: "s1",
    type: "tool_update",
    messageId: "m-tool",
    toolId: "t1",
    output: ""
  });
  assert.deepEqual(emptyPatch, {});

  state = applyPatch(state, {
    sessionId: "s1",
    type: "tool_update",
    messageId: "m-tool",
    toolId: "t1",
    output: "partial output"
  });
  assert.equal(state.messagesBySession.s1[0].tools[0].output, "partial output");

  // tool_end 更新状态与耗时，空 output 保留旧输出
  state = applyPatch(state, {
    sessionId: "s1",
    type: "tool_end",
    messageId: "m-tool",
    toolId: "t1",
    status: "done",
    output: "",
    durationMs: 42
  });
  assert.equal(state.messagesBySession.s1[0].tools[0].status, "done");
  assert.equal(state.messagesBySession.s1[0].tools[0].output, "partial output");
  assert.equal(state.messagesBySession.s1[0].tools[0].durationMs, 42);
});

test("reduceAgentEvent 覆盖 error 与 system_notice（含去重与状态停止）", () => {
  let state = createBaseState({
    sessions: [{ ...createBaseState().sessions[0], isRunning: true }],
    streamingSessionIds: ["s1"],
    messagesBySession: {
      s1: [{ id: "m1", role: "assistant", text: "partial", timestamp: 1000, streaming: true }]
    }
  });

  state = applyPatch(state, {
    sessionId: "s1",
    type: "system_notice",
    level: "warn",
    message: "Sandbox warning"
  });
  // 短窗内重复 notice 自动去重
  state = applyPatch(state, {
    sessionId: "s1",
    type: "system_notice",
    level: "warn",
    message: "Sandbox warning"
  });
  assert.equal(state.messagesBySession.s1.filter((m) => m.text === "Sandbox warning").length, 1);

  state = applyPatch(state, {
    sessionId: "s1",
    type: "error",
    message: "Process crashed"
  });
  assert.equal(state.sessions[0].isRunning, false);
  assert.deepEqual(state.streamingSessionIds, []);
  assert.equal(state.messagesBySession.s1[0].streaming, false);
  assert.equal(state.messagesBySession.s1.at(-1).text, "Process crashed");
});

test("reduceAgentEvent 覆盖 approval_requested 与 approval_resolved", () => {
  let state = createBaseState();

  // 非当前活跃会话审批不污染活跃面板审批列表
  state = applyPatch(state, {
    sessionId: "s2",
    type: "approval_requested",
    approval: {
      id: "apr-other",
      toolName: "bash",
      summary: "rm -rf /tmp/x",
      risk: "high",
      createdAt: "2026-12-06T00:00:00.000Z",
      status: "pending"
    }
  });
  assert.equal(state.approvals.length, 0);

  // 当前活跃会话审批入队并支持同 ID 幂等更新
  state = applyPatch(state, {
    sessionId: "s1",
    type: "approval_requested",
    approval: {
      id: "apr-1",
      toolName: "bash",
      summary: "git push",
      risk: "high",
      createdAt: "2026-12-06T00:00:00.000Z",
      status: "pending"
    }
  });
  state = applyPatch(state, {
    sessionId: "s1",
    type: "approval_requested",
    approval: {
      id: "apr-1",
      toolName: "bash",
      summary: "git push origin feat",
      risk: "high",
      createdAt: "2026-12-06T00:00:01.000Z",
      status: "pending"
    }
  });
  assert.equal(state.approvals.length, 1);
  assert.equal(state.approvals[0].summary, "git push origin feat");
  assert.equal(state.approvals[0].sessionId, "s1");

  // 超时 resolved 移除卡片并追加系统提示
  state = applyPatch(state, {
    sessionId: "s1",
    type: "approval_resolved",
    id: "apr-1",
    decision: "deny",
    outcome: "timeout",
    reason: "超过 120 秒未响应"
  });
  assert.equal(state.approvals.length, 0);
  assert.match(state.messagesBySession.s1.at(-1).text, /审批已超时 \(bash\)：超过 120 秒未响应/);
});

test("reduceAgentEvent 覆盖 todo_updated、swarm_updated 与 swarm_board_message", () => {
  let state = createBaseState();

  const graph = {
    schemaVersion: 1,
    sessionId: "s1",
    objective: "拆分模块",
    items: [{ id: "t1", title: "拆分 reducer", status: "in_progress", blockedBy: [], updatedAt: "2026-12-06T00:00:00.000Z" }],
    revision: 1,
    updatedAt: "2026-12-06T00:00:00.000Z"
  };
  state = applyPatch(state, { sessionId: "s1", type: "todo_updated", graph });
  assert.deepEqual(state.taskGraphsBySession.s1, graph);

  state = applyPatch(state, {
    sessionId: "s1",
    type: "swarm_updated",
    overview: {
      swarmId: "sw-1",
      title: "M16",
      workers: [{ name: "worker-a", state: "working" }],
      board: [
        {
          seq: 2,
          swarmId: "sw-1",
          agent: "coordinator",
          text: "start",
          time: "00:00:02",
          createdAt: "2026-12-06T00:00:02.000Z"
        }
      ],
      headSeq: 2,
      updatedAt: "2026-12-06T00:00:02.000Z"
    }
  });
  assert.equal(state.activeSwarmId, "sw-1");
  assert.equal(state.swarmsById["sw-1"].headSeq, 2);

  state = applyPatch(state, {
    sessionId: "s1",
    type: "swarm_board_message",
    swarmId: "sw-1",
    message: {
      seq: 3,
      swarmId: "sw-1",
      agent: "worker-a",
      text: "[done] finished",
      time: "00:00:03",
      createdAt: "2026-12-06T00:00:03.000Z"
    }
  });
  assert.equal(state.swarmsById["sw-1"].board.length, 2);
  assert.equal(state.swarmsById["sw-1"].headSeq, 3);
  assert.deepEqual(
    state.swarmsById["sw-1"].board.map((m) => m.seq),
    [2, 3]
  );
});

test("reduceAgentEvent 在新建对话下收到后台其他会话的 Swarm 事件不抢占 activeSwarmId", () => {
  let state = createBaseState({
    activeSessionId: "s-new",
    swarmsById: {},
    activeSwarmId: null
  });

  state = applyPatch(state, {
    sessionId: "s-other",
    type: "swarm_updated",
    overview: {
      swarmId: "s-other-swarm",
      title: "Other Session Swarm",
      workers: [{ name: "worker-x", state: "stopped" }],
      board: [],
      headSeq: 1,
      updatedAt: "2026-12-11T00:00:01.000Z"
    }
  });
  assert.equal(state.activeSwarmId, null, "后台其他会话 swarm_updated 不应抢占新会话的 activeSwarmId");
  assert.equal(state.swarmsById["s-other-swarm"]?.sessionId, "s-other");

  state = applyPatch(state, {
    sessionId: "s-other",
    type: "swarm_board_message",
    swarmId: "s-other-swarm",
    message: {
      seq: 2,
      swarmId: "s-other-swarm",
      agent: "worker-x",
      text: "done",
      time: "00:00:02",
      createdAt: "2026-12-11T00:00:02.000Z"
    }
  });
  assert.equal(state.activeSwarmId, null, "后台其他会话 swarm_board_message 不应抢占新会话的 activeSwarmId");
  assert.equal(state.swarmsById["s-other-swarm"]?.board.length, 1);
});
