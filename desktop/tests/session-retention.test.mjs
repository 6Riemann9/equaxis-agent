import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-session-retention-"));

let retentionPromise = null;
let storeModPromise = null;

async function loadRetentionModule() {
  if (!retentionPromise) {
    retentionPromise = (async () => {
      const outdir = path.join(tmpCacheDir, "retention");
      fs.mkdirSync(outdir, { recursive: true });
      await build({
        entryPoints: [path.join(desktopRoot, "src", "renderer", "store", "session-retention.ts")],
        outdir,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        splitting: false,
        platform: "neutral",
        format: "esm",
        target: "node22",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        logLevel: "silent"
      });
      const outFile = path.join(outdir, "session-retention.mjs");
      const compiledCode = fs.readFileSync(outFile, "utf8");
      const mod = await import(pathToFileURL(outFile).href);
      return { mod, compiledCode };
    })();
  }
  return await retentionPromise;
}

async function loadStoreModule(mockApi) {
  globalThis.window = {
    equaxis: mockApi
  };

  if (!storeModPromise) {
    storeModPromise = (async () => {
      const outdir = path.join(tmpCacheDir, "store");
      fs.mkdirSync(outdir, { recursive: true });
      await build({
        entryPoints: [path.join(desktopRoot, "src", "renderer", "store", "useDesktopStore.ts")],
        outdir,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        splitting: false,
        platform: "browser",
        format: "esm",
        target: "es2022",
        mainFields: ["browser", "module", "main"],
        define: {
          "process.env.NODE_ENV": '"test"'
        },
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        logLevel: "silent"
      });
      return await import(pathToFileURL(path.join(outdir, "useDesktopStore.mjs")).href);
    })();
  }
  return await storeModPromise;
}

after(() => {
  delete globalThis.window;
  try {
    fs.rmSync(tmpCacheDir, { recursive: true, force: true });
  } catch {
    // 尽力清理临时目录
  }
});

function makeMessage(id, overrides = {}) {
  return {
    id,
    role: "assistant",
    text: `msg-${id}`,
    timestamp: 1_700_000_000_000,
    ...overrides
  };
}

function makeToolCard(id, status = "done") {
  return {
    id,
    name: "read_file",
    argsSummary: `file-${id}.ts`,
    status
  };
}

function makeSessionInfo(id, cwd = "/repo/demo", overrides = {}) {
  return {
    id,
    path: `/sessions/${id}.jsonl`,
    cwd,
    name: `Session ${id}`,
    createdAt: "2026-12-04T00:00:00.000Z",
    updatedAt: "2026-12-04T00:00:00.000Z",
    messageCount: 1,
    firstMessage: `Hello ${id}`,
    isRunning: false,
    permissionMode: "default",
    ...overrides
  };
}

function createMockDesktopApi(readCalls, sessionList) {
  return {
    isElectron: false,
    platform: "win32",
    sessionsRead: async ({ sessionPath }) => {
      readCalls.push(sessionPath);
      const id = path.basename(sessionPath, ".jsonl");
      return {
        session: sessionList.find((s) => s.id === id) ?? makeSessionInfo(id),
        messages: [makeMessage(`${id}-hist-1`), makeMessage(`${id}-hist-2`)]
      };
    },
    sessionMetaUpdate: async ({ sessionId, patch }) => ({
      [sessionId]: patch
    }),
    sessionsDelete: async ({ sessionIds }) => ({
      ok: true,
      deletedIds: sessionIds,
      errors: []
    }),
    projectsList: async () => [],
    gitStatus: async () => ({
      isRepo: false,
      branch: "",
      ahead: 0,
      behind: 0,
      added: 0,
      removed: 0,
      dirty: false,
      files: [],
      elapsedMs: 0
    }),
    gitDiff: async () => ({ cwd: "", files: [], added: 0, removed: 0, elapsedMs: 0 }),
    gitWorktrees: async () => [],
    fsTree: async () => [],
    harnessSnapshot: async () => null,
    memoryStats: async () => null,
    memoryGraph: async () => null,
    approvalsList: async () => [],
    companionOverview: async () => null,
    scheduledList: async () => []
  };
}

test("session-retention.ts has zero DOM/Electron/Zustand dependencies and exposes default bounds", async () => {
  const { mod, compiledCode } = await loadRetentionModule();

  assert.equal(mod.DEFAULT_MAX_CACHED_SESSIONS, 12);
  assert.equal(mod.DEFAULT_MAX_MESSAGES_PER_SESSION, 400);
  assert.equal(mod.DEFAULT_MAX_TOOL_CARDS_PER_SESSION, 200);

  for (const forbidden of ["zustand", "electron", "localStorage", "document.", "window."]) {
    assert.equal(
      compiledCode.includes(forbidden),
      false,
      `compiled session-retention.mjs must not depend on ${forbidden}`
    );
  }
});

test("touchSessionAccess and pruneSessionCaches follow LRU eviction order and evict associated caches", async () => {
  const { mod } = await loadRetentionModule();

  const initialOrder = ["s1", "s2", "s3"];
  const touched = mod.touchSessionAccess(initialOrder, "s1");
  assert.deepEqual(initialOrder, ["s1", "s2", "s3"]);
  assert.deepEqual(touched, ["s2", "s3", "s1"]);
  assert.deepEqual(mod.touchSessionAccess(["a", "a", "b", ""], "a"), ["b", "a"]);

  const messagesBySession = {};
  const draftsBySession = {};
  const streamingBuffers = {};
  let accessOrder = [];
  for (let i = 1; i <= 15; i += 1) {
    const id = `s${i}`;
    messagesBySession[id] = [makeMessage(`${id}-m1`)];
    draftsBySession[id] = `draft-${id}`;
    streamingBuffers[id] = `buf-${id}`;
    accessOrder = mod.touchSessionAccess(accessOrder, id);
  }

  // 重新访问 s1 与 s2，使其跃迁到 MRU 队尾；此时最久未用应为 s3, s4, s5
  accessOrder = mod.touchSessionAccess(accessOrder, "s1");
  accessOrder = mod.touchSessionAccess(accessOrder, "s2");

  const result = mod.pruneSessionCaches({
    messagesBySession,
    draftsBySession,
    extraCaches: { streamingBuffers },
    accessOrder,
    activeSessionId: "s15"
  });

  assert.equal(result.changed, true);
  assert.deepEqual(result.evictedSessionIds, ["s3", "s4", "s5"]);
  assert.equal(Object.keys(result.messagesBySession).length, 12);
  assert.equal(result.messagesBySession.s1 !== undefined, true);
  assert.equal(result.messagesBySession.s2 !== undefined, true);
  assert.equal(result.messagesBySession.s3, undefined);
  assert.equal(result.messagesBySession.s4, undefined);
  assert.equal(result.messagesBySession.s5, undefined);
  assert.equal(result.draftsBySession.s3, undefined);
  assert.equal(result.draftsBySession.s1, "draft-s1");
  assert.equal(result.extraCaches.streamingBuffers.s4, undefined);
  assert.equal(result.extraCaches.streamingBuffers.s15, "buf-s15");
});

test("pruneSessionCaches strictly exempts activeSessionId, splitSessionId, and all streaming sessions", async () => {
  const { mod } = await loadRetentionModule();

  const messagesBySession = {
    s1: [makeMessage("1")], // activeSessionId（最老）
    s2: [makeMessage("2", { streaming: true })], // 消息级 streaming
    s3: [makeMessage("3", { tools: [makeToolCard("t3", "running")] })], // 工具运行中
    s4: [makeMessage("4")], // sessions[i].isRunning === true
    s5: [makeMessage("5")], // 显式传入 streamingSessionIds
    s6: [makeMessage("6")], // splitSessionId
    s7: [makeMessage("7")], // 普通空闲会话
    s8: [makeMessage("8")], // 普通空闲会话
    s9: [makeMessage("9")] // 最新普通空闲会话
  };
  const accessOrder = ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9"];
  const sessions = [makeSessionInfo("s4", "/repo", { isRunning: true })];

  // 上限设为 7，共 9 个会话：应精确淘汰最旧的普通空闲会话 s7, s8，而豁免 s1..s6
  const pruned = mod.pruneSessionCaches({
    messagesBySession,
    accessOrder,
    activeSessionId: "s1",
    splitSessionId: "s6",
    streamingSessionIds: ["s5"],
    sessions,
    maxCachedSessions: 7
  });

  assert.deepEqual(pruned.evictedSessionIds, ["s7", "s8"]);
  assert.equal(Object.keys(pruned.messagesBySession).length, 7);
  for (const exemptId of ["s1", "s2", "s3", "s4", "s5", "s6", "s9"]) {
    assert.ok(pruned.messagesBySession[exemptId], `${exemptId} must be retained`);
  }

  // 若豁免会话数量本身超过上限（maxCachedSessions = 2，但有 3 个豁免会话），仍强豁免不误杀
  const strictRes = mod.pruneSessionCaches({
    messagesBySession: {
      a: [makeMessage("a")],
      b: [makeMessage("b", { streaming: true })],
      c: [makeMessage("c")],
      d: [makeMessage("d")]
    },
    accessOrder: ["a", "b", "c", "d"],
    activeSessionId: "a",
    streamingSessionIds: ["c"],
    maxCachedSessions: 2
  });

  assert.deepEqual(strictRes.evictedSessionIds, ["d"]);
  assert.deepEqual(Object.keys(strictRes.messagesBySession).sort(), ["a", "b", "c"]);
});

test("trimSessionMessages and trimSessionToolCards enforce per-session caps while protecting active items", async () => {
  const { mod } = await loadRetentionModule();

  // 默认 400 条消息上限测试
  const manyMsgs = Array.from({ length: 450 }, (_, idx) => makeMessage(`m${idx}`));
  const trimmedDefault = mod.trimSessionMessages(manyMsgs);
  assert.equal(trimmedDefault.length, 400);
  assert.equal(trimmedDefault[0].id, "m50");
  assert.equal(trimmedDefault[399].id, "m449");

  // 流式消息优先保护，同时严格不超过上限
  const mixedMsgs = [
    makeMessage("m0", { streaming: true }),
    makeMessage("m1"),
    makeMessage("m2"),
    makeMessage("m3"),
    makeMessage("m4")
  ];
  const trimmedProtected = mod.trimSessionMessages(mixedMsgs, 3);
  assert.deepEqual(
    trimmedProtected.map((m) => m.id),
    ["m0", "m3", "m4"]
  );

  // 单会话工具卡片总量上限（跨多条消息，默认 200）
  const msgWithManyTools = [
    makeMessage("a0", {
      tools: Array.from({ length: 120 }, (_, i) => makeToolCard(`t0-${i}`, i === 0 ? "running" : "done"))
    }),
    makeMessage("a1", {
      tools: Array.from({ length: 120 }, (_, i) => makeToolCard(`t1-${i}`, "done"))
    })
  ];
  const trimmedMsgsByTools = mod.trimSessionToolCards(msgWithManyTools);
  const totalKept = trimmedMsgsByTools.reduce((sum, m) => sum + (m.tools?.length ?? 0), 0);
  assert.equal(totalKept, 200);
  assert.equal(trimmedMsgsByTools[0].tools[0].id, "t0-0");
  assert.equal(trimmedMsgsByTools[0].tools[0].status, "running");
  assert.equal(trimmedMsgsByTools[1].tools.length, 120);

  // 扁平 ToolExecutionCard 数组截断支持
  const flatCards = Array.from({ length: 230 }, (_, i) => makeToolCard(`fc-${i}`, "done"));
  const trimmedFlat = mod.trimSessionToolCards(flatCards);
  assert.equal(trimmedFlat.length, 200);
  assert.equal(trimmedFlat[0].id, "fc-30");
  assert.equal(trimmedFlat[199].id, "fc-229");

  // 边界上限 0 校验
  assert.deepEqual(mod.trimSessionMessages(manyMsgs, 0), []);
  assert.deepEqual(mod.trimSessionToolCards(flatCards, 0), []);
});

test("useDesktopStore preserves metadata on eviction, reloads via sessionsRead when switching back, and throttles stream deltas", async () => {
  const readCalls = [];
  const sessionList = Array.from({ length: 15 }, (_, idx) => makeSessionInfo(`sess-${idx + 1}`));
  const mockApi = createMockDesktopApi(readCalls, sessionList);

  const storeMod = await loadStoreModule(mockApi);
  assert.equal(typeof storeMod.useDesktopStore, "function");
  assert.equal(typeof storeMod.buildCodeFontStack, "function");
  assert.equal(typeof storeMod.getTranscriptWidthClass, "function");
  assert.equal(typeof storeMod.resolveThemePreference, "function");
  assert.equal(typeof storeMod.resolveBrandTheme, "function");

  const store = storeMod.useDesktopStore;
  store.setState({
    cwd: "/repo/demo",
    sessions: sessionList,
    sessionMeta: {
      "sess-1": { customName: "置顶历史会话", pinned: true }
    },
    messagesBySession: {},
    sessionAccessOrder: [],
    streamingSessionIds: [],
    activeSessionId: null,
    splitSessionId: null
  });

  // 验证流式增量节流（text_delta / thinking_delta / tool_update）：短时间连发增量时，Store 状态更新次数应显著少于事件数
  let updateCount = 0;
  const unsub = store.subscribe(() => {
    updateCount += 1;
  });

  store.getState().handleAgentEvent({
    sessionId: "sess-2",
    type: "status",
    isRunning: true
  });
  store.getState().handleAgentEvent({
    sessionId: "sess-2",
    type: "message_start",
    messageId: "stream-msg-2"
  });
  store.getState().handleAgentEvent({
    sessionId: "sess-2",
    type: "tool_start",
    messageId: "stream-msg-2",
    tool: makeToolCard("stream-tool-2", "running")
  });

  const beforeDeltaUpdates = updateCount;
  for (let i = 0; i < 40; i += 1) {
    store.getState().handleAgentEvent({
      sessionId: "sess-2",
      type: "text_delta",
      messageId: "stream-msg-2",
      delta: `${i % 10}`
    });
    store.getState().handleAgentEvent({
      sessionId: "sess-2",
      type: "thinking_delta",
      messageId: "stream-msg-2",
      delta: "t"
    });
    store.getState().handleAgentEvent({
      sessionId: "sess-2",
      type: "tool_update",
      messageId: "stream-msg-2",
      toolId: "stream-tool-2",
      output: `line-${i}`
    });
  }
  const duringDeltaUpdates = updateCount - beforeDeltaUpdates;
  assert.ok(duringDeltaUpdates <= 3, `expected throttled updates <= 3, got ${duringDeltaUpdates}`);

  // 等待节流定时器自动冲刷完成
  await new Promise((resolve) => setTimeout(resolve, 60));
  const streamedMsg = store.getState().messagesBySession["sess-2"][0];
  assert.equal(streamedMsg.text.length, 40);
  assert.equal(streamedMsg.thinking.length, 40);
  assert.equal(streamedMsg.tools[0].output, "line-39");
  unsub();

  // 依次切换其余 14 个会话（sess-2 仍在流式运行，sess-15 为最后激活会话）
  for (const s of sessionList) {
    if (s.id === "sess-2") continue;
    await store.getState().selectSession(s);
  }

  let state = store.getState();
  assert.equal(state.activeSessionId, "sess-15");
  assert.equal(state.sessions.length, 15, "sessions metadata list must remain intact");
  assert.equal(state.sessionMeta["sess-1"]?.customName, "置顶历史会话");
  assert.equal(state.sessionMeta["sess-1"]?.pinned, true);

  // sess-1, sess-3, sess-4 应被 LRU 淘汰（总缓存保持 12：含豁免的 sess-2 与 sess-15）
  assert.equal(Object.keys(state.messagesBySession).length, 12);
  assert.equal(state.messagesBySession["sess-1"], undefined);
  assert.equal(state.messagesBySession["sess-3"], undefined);
  assert.equal(state.messagesBySession["sess-4"], undefined);
  assert.ok(state.messagesBySession["sess-2"], "streaming session sess-2 must be exempt");
  assert.ok(state.messagesBySession["sess-15"], "active session sess-15 must be exempt");

  // 结束 sess-2 的流式输出并确认落盘后不再阻塞后续淘汰
  store.getState().handleAgentEvent({
    sessionId: "sess-2",
    type: "agent_end"
  });
  store.getState().handleAgentEvent({
    sessionId: "sess-2",
    type: "status",
    isRunning: false
  });
  assert.equal(store.getState().messagesBySession["sess-2"][0].streaming, false);

  // 切回已被淘汰的 sess-1：自动触发 sessionsRead 重新加载并保持缓存数量 <= 12
  const readsBeforeSwitchBack = readCalls.length;
  await store.getState().selectSession(sessionList[0]);
  state = store.getState();
  assert.equal(readCalls.length, readsBeforeSwitchBack + 1);
  assert.equal(readCalls[readCalls.length - 1], "/sessions/sess-1.jsonl");
  assert.equal(state.activeSessionId, "sess-1");
  assert.equal(state.messagesBySession["sess-1"]?.length, 2);
  assert.equal(state.messagesBySession["sess-1"][0].id, "sess-1-hist-1");
  assert.equal(Object.keys(state.messagesBySession).length, 12);

  // 对比分屏切换到已淘汰的 sess-3 也会自动触发 sessionsRead 恢复并受保护
  const readsBeforeSplit = readCalls.length;
  store.getState().setSplitSessionId("sess-3");
  await new Promise((resolve) => setTimeout(resolve, 20));
  state = store.getState();
  assert.equal(readCalls.length, readsBeforeSplit + 1);
  assert.equal(readCalls[readCalls.length - 1], "/sessions/sess-3.jsonl");
  assert.equal(state.splitSessionId, "sess-3");
  assert.equal(state.messagesBySession["sess-3"]?.length, 2);
  assert.equal(Object.keys(state.messagesBySession).length, 12);
  store.getState().setSplitSessionId(null);

  // 验证单会话消息与 toolCards 截断上限在 Store 内生效
  for (let i = 0; i < 420; i += 1) {
    store.getState().handleAgentEvent({
      sessionId: "sess-1",
      type: "message_start",
      messageId: `cap-msg-${i}`
    });
    store.getState().handleAgentEvent({
      sessionId: "sess-1",
      type: "tool_start",
      messageId: `cap-msg-${i}`,
      tool: makeToolCard(`cap-tool-${i}`, "done")
    });
  }
  store.getState().handleAgentEvent({ sessionId: "sess-1", type: "agent_end" });
  store.getState().handleAgentEvent({ sessionId: "sess-1", type: "status", isRunning: false });

  const sess1Msgs = store.getState().messagesBySession["sess-1"];
  const sess1Tools = sess1Msgs.reduce((acc, m) => acc + (m.tools?.length ?? 0), 0);
  assert.equal(sess1Msgs.length, 400);
  assert.equal(sess1Tools, 200);

  // 删除会话时同步清理缓存与 LRU 队列
  await store.getState().deleteSession("sess-1");
  state = store.getState();
  assert.equal(state.messagesBySession["sess-1"], undefined);
  assert.equal(state.sessionAccessOrder.includes("sess-1"), false);
  assert.equal(state.activeSessionId, null);

  // 等待 agent_end 的防抖刷新定时器自然落盘完成，避免测试结束后遗留异步活动
  await new Promise((resolve) => setTimeout(resolve, 320));
});
