import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-session-retention-"));
const uiCacheBase = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(uiCacheBase, { recursive: true });
const uiCacheDir = fs.mkdtempSync(path.join(uiCacheBase, `equaxis-retention-ui-${process.pid}-`));

let retentionPromise = null;
let storeModPromise = null;
let bannerModPromise = null;
let cacheHelpersPromise = null;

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

async function loadBannerModule() {
  if (!bannerModPromise) {
    bannerModPromise = (async () => {
      const outdir = path.join(uiCacheDir, "banner");
      fs.mkdirSync(outdir, { recursive: true });
      await build({
        entryPoints: [
          path.join(desktopRoot, "src", "renderer", "components", "chat", "LoadOlderMessagesBanner.tsx")
        ],
        outdir,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        splitting: false,
        platform: "browser",
        format: "esm",
        target: "es2022",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        external: ["react", "react/*", "react-dom", "react-dom/*"],
        logLevel: "silent"
      });
      return await import(pathToFileURL(path.join(outdir, "LoadOlderMessagesBanner.mjs")).href);
    })();
  }
  return await bannerModPromise;
}

async function loadCacheHelpersModule() {
  if (!cacheHelpersPromise) {
    cacheHelpersPromise = (async () => {
      const outdir = path.join(tmpCacheDir, "cache-helpers");
      fs.mkdirSync(outdir, { recursive: true });
      await build({
        entryPoints: [
          path.join(desktopRoot, "src", "renderer", "store", "slices", "session-cache-helpers.ts")
        ],
        outdir,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        splitting: false,
        platform: "browser",
        format: "esm",
        target: "es2022",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        logLevel: "silent"
      });
      return await import(pathToFileURL(path.join(outdir, "session-cache-helpers.mjs")).href);
    })();
  }
  return await cacheHelpersPromise;
}

after(() => {
  delete globalThis.window;
  try {
    fs.rmSync(tmpCacheDir, { recursive: true, force: true });
  } catch {
    // catch-ok: 尽力清理系统临时测试目录
  }
  try {
    fs.rmSync(uiCacheDir, { recursive: true, force: true });
  } catch {
    // catch-ok: 尽力清理 node_modules/.cache 下临时产物目录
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

test("computeTrimmedWindowMeta & mergeOlderMessagesWindow 精准维护滑动窗口与去重截断", async () => {
  const { mod } = await loadRetentionModule();
  assert.equal(mod.DEFAULT_OLDER_MESSAGES_PAGE_SIZE, 100);

  // replace 模式计算尾部窗口
  const replaced = mod.computeTrimmedWindowMeta({
    rawLength: 650,
    keptLength: 400,
    mode: "replace"
  });
  assert.deepEqual(replaced, {
    windowStart: 250,
    totalMessages: 650,
    hasMoreBefore: true,
    hasMoreAfter: false
  });

  // append 模式在未脱离尾部时递增 totalMessages 与 windowStart
  const appended = mod.computeTrimmedWindowMeta({
    rawLength: 402,
    keptLength: 400,
    prevMeta: replaced,
    mode: "append"
  });
  assert.deepEqual(appended, {
    windowStart: 252,
    totalMessages: 652,
    hasMoreBefore: true,
    hasMoreAfter: false
  });

  // append 模式脱离尾部（hasMoreAfter=true）时不丢失尾部截断标记
  const detachedAppend = mod.computeTrimmedWindowMeta({
    rawLength: 401,
    keptLength: 400,
    prevMeta: {
      windowStart: 100,
      totalMessages: 650,
      hasMoreBefore: true,
      hasMoreAfter: true
    },
    mode: "append"
  });
  assert.deepEqual(detachedAppend, {
    windowStart: 101,
    totalMessages: 650,
    hasMoreBefore: true,
    hasMoreAfter: true
  });

  // mergeOlderMessagesWindow：ID 去重并从尾部截断，同时保护尾部流式消息
  const current = [
    makeMessage("m4"),
    makeMessage("m5"),
    makeMessage("m6", { streaming: true })
  ];
  const older = [
    makeMessage("m1"),
    makeMessage("m2"),
    makeMessage("m2"), // 重复
    makeMessage("m3"),
    makeMessage("m4") // 与 current 重叠
  ];
  const merged = mod.mergeOlderMessagesWindow({
    currentMessages: current,
    olderMessages: older,
    olderOffset: 0,
    totalMessages: 6,
    maxMessages: 4
  });
  assert.equal(merged.prependedCount, 3);
  assert.deepEqual(
    merged.messages.map((m) => m.id),
    ["m1", "m2", "m3", "m6"]
  );
  assert.deepEqual(merged.meta, {
    windowStart: 0,
    totalMessages: 6,
    hasMoreBefore: false,
    hasMoreAfter: true,
    loadingOlder: false
  });
});

test("650 条消息会话无断层向上翻页直达第 1 条（index 0），全程遵守 400 条内存上限并支持回到底部", async () => {
  const totalCount = 650;
  const allMessages = Array.from({ length: totalCount }, (_, i) =>
    makeMessage(`long-msg-${i}`, { role: i % 2 === 0 ? "user" : "assistant" })
  );
  const longSession = makeSessionInfo("long-650", "/repo/long", {
    messageCount: totalCount,
    firstMessage: "long-msg-0"
  });

  const rangeCalls = [];
  let shouldFailRangeOnce = false;
  const baseApi = createMockDesktopApi([], [longSession]);
  const mockApi = {
    ...baseApi,
    sessionsRead: async () => ({
      session: longSession,
      messages: allMessages
    }),
    sessionsReadRange: async ({ sessionId, sessionPath, beforeIndex, limit }) => {
      rangeCalls.push({ sessionId, sessionPath, beforeIndex, limit });
      if (shouldFailRangeOnce) {
        shouldFailRangeOnce = false;
        throw new Error("模拟读取分页失败");
      }
      const end = Math.max(0, Math.min(totalCount, beforeIndex ?? totalCount));
      const size = Math.max(1, limit ?? 100);
      const offset = Math.max(0, end - size);
      const slice = allMessages.slice(offset, end);
      return {
        sessionId,
        sessionPath,
        messages: slice,
        offset,
        limit: size,
        totalMessages: totalCount,
        hasMoreBefore: offset > 0,
        hasMoreAfter: offset + slice.length < totalCount
      };
    },
    agentSend: async () => ({ accepted: true, disposition: "started" }),
    approvalsList: async () => [],
    sessionApprovalRulesList: async () => [],
    backgroundTasksSnapshot: async () => null
  };

  const storeMod = await loadStoreModule(mockApi);
  const store = storeMod.useDesktopStore;
  store.setState({
    cwd: "/repo/long",
    sessions: [longSession],
    messagesBySession: {},
    messageWindowBySession: {},
    sessionAccessOrder: [],
    streamingSessionIds: [],
    activeSessionId: null,
    splitSessionId: null
  });

  // 1. 打开 650 条长会话：初始窗口应严格截断为尾部 [250..649]（400 条）
  await store.getState().selectSession(longSession);
  let state = store.getState();
  let msgs = state.messagesBySession["long-650"];
  let win = state.messageWindowBySession["long-650"];
  assert.equal(msgs.length, 400);
  assert.equal(msgs[0].id, "long-msg-250");
  assert.equal(msgs[399].id, "long-msg-649");
  assert.deepEqual(win, {
    windowStart: 250,
    totalMessages: 650,
    hasMoreBefore: true,
    hasMoreAfter: false
  });

  // 验证异常失败时正确复位 loadingOlder 而不锁死界面
  shouldFailRangeOnce = true;
  const failedPage = await store.getState().loadOlderMessages("long-650");
  assert.equal(failedPage.loaded, 0);
  assert.equal(store.getState().messageWindowBySession["long-650"].loadingOlder, false);

  // 2. 第 1 次向上加载 100 条：[150..249] -> 窗口变为 [150..549]
  const p1 = await store.getState().loadOlderMessages("long-650");
  assert.deepEqual(p1, {
    loaded: 100,
    hasMoreBefore: true,
    windowStart: 150,
    totalMessages: 650
  });
  state = store.getState();
  msgs = state.messagesBySession["long-650"];
  assert.equal(msgs.length, 400);
  assert.equal(msgs[0].id, "long-msg-150");
  assert.equal(msgs[399].id, "long-msg-549");
  assert.equal(state.messageWindowBySession["long-650"].hasMoreAfter, true);

  // 3. 第 2 次向上加载 100 条：[50..149] -> 窗口变为 [50..449]
  const p2 = await store.getState().loadOlderMessages("long-650");
  assert.deepEqual(p2, {
    loaded: 100,
    hasMoreBefore: true,
    windowStart: 50,
    totalMessages: 650
  });
  state = store.getState();
  msgs = state.messagesBySession["long-650"];
  assert.equal(msgs.length, 400);
  assert.equal(msgs[0].id, "long-msg-50");
  assert.equal(msgs[399].id, "long-msg-449");

  // 4. 第 3 次向上加载剩余 50 条：[0..49] -> 窗口直达 [0..399]
  const p3 = await store.getState().loadOlderMessages("long-650");
  assert.deepEqual(p3, {
    loaded: 50,
    hasMoreBefore: false,
    windowStart: 0,
    totalMessages: 650
  });
  state = store.getState();
  msgs = state.messagesBySession["long-650"];
  win = state.messageWindowBySession["long-650"];
  assert.equal(msgs.length, 400);
  assert.equal(msgs[0].id, "long-msg-0", "必须直达第 1 条消息（index 0）");
  assert.equal(msgs[399].id, "long-msg-399");
  assert.equal(win.windowStart, 0);
  assert.equal(win.hasMoreBefore, false);
  assert.equal(win.hasMoreAfter, true);
  assert.equal(win.loadingOlder, false);
  for (let i = 0; i < msgs.length; i += 1) {
    assert.equal(msgs[i].id, `long-msg-${i}`, `索引 ${i} 消息不能断层`);
  }

  // 已到第 1 条后再调用 loadOlderMessages 不应发出冗余 RPC
  const callCountBeforeNoop = rangeCalls.length;
  const p4 = await store.getState().loadOlderMessages("long-650");
  assert.equal(p4.loaded, 0);
  assert.equal(rangeCalls.length, callCountBeforeNoop);

  // 5. 点击「回到底部」触发 loadLatestMessagesWindow 切回尾部 [250..649]
  await store.getState().loadLatestMessagesWindow("long-650");
  state = store.getState();
  msgs = state.messagesBySession["long-650"];
  win = state.messageWindowBySession["long-650"];
  assert.equal(msgs.length, 400);
  assert.equal(msgs[0].id, "long-msg-250");
  assert.equal(msgs[399].id, "long-msg-649");
  assert.equal(win.windowStart, 250);
  assert.equal(win.hasMoreBefore, true);
  assert.equal(win.hasMoreAfter, false);
});

test("computeAnchoredScrollTop 视口锚定数学与 LoadOlderMessagesBanner 渲染校验", async () => {
  const bannerMod = await loadBannerModule();
  const { computeAnchoredScrollTop, LoadOlderMessagesBanner } = bannerMod;

  // 标准前插高度差补偿
  assert.equal(computeAnchoredScrollTop(1000, 1800, 120), 920);
  assert.equal(computeAnchoredScrollTop(1000, 1000, 0), 0);
  // 高度减少时不回退负偏移
  assert.equal(computeAnchoredScrollTop(1800, 1500, 60), 60);
  // 负数与非有限值边界防御
  assert.equal(computeAnchoredScrollTop(100, 300, -20), 200);
  assert.equal(computeAnchoredScrollTop(Number.NaN, 500, Number.NaN), 500);

  // 无更多历史时返回空 HTML
  const emptyHtml = renderToStaticMarkup(
    React.createElement(LoadOlderMessagesBanner, {
      windowMeta: {
        windowStart: 0,
        totalMessages: 40,
        hasMoreBefore: false,
        hasMoreAfter: false
      },
      isZh: true,
      widthClass: "max-w-3xl",
      onLoadOlder: () => {}
    })
  );
  assert.equal(emptyHtml, "");

  // 顶部有未载入历史时渲染中英文哨兵与计数
  const zhHtml = renderToStaticMarkup(
    React.createElement(LoadOlderMessagesBanner, {
      windowMeta: {
        windowStart: 250,
        totalMessages: 650,
        hasMoreBefore: true,
        hasMoreAfter: false
      },
      isZh: true,
      widthClass: "max-w-3xl",
      onLoadOlder: () => {}
    })
  );
  assert.ok(zhHtml.includes('data-testid="load-older-sentinel"'));
  assert.ok(zhHtml.includes('data-testid="load-older-messages-btn"'));
  assert.ok(zhHtml.includes("加载更早消息（顶部还有 250 条）"));
  assert.equal(/<button[^>]*\sdisabled(?:=""|\s|>)/.test(zhHtml), false);

  const enLoadingHtml = renderToStaticMarkup(
    React.createElement(LoadOlderMessagesBanner, {
      windowMeta: {
        windowStart: 150,
        totalMessages: 650,
        hasMoreBefore: true,
        hasMoreAfter: true,
        loadingOlder: true
      },
      isZh: false,
      widthClass: "max-w-3xl",
      onLoadOlder: () => {}
    })
  );
  assert.ok(enLoadingHtml.includes("Loading older messages…"));
  assert.equal(/<button[^>]*\sdisabled(?:=""|\s|>)/.test(enLoadingHtml), true);
});

test("commitSessionCacheUpdate 在 LRU 淘汰会话时同步清理 messageWindowBySession", async () => {
  const { commitSessionCacheUpdate } = await loadCacheHelpersModule();

  let state = {
    activeSessionId: "w-14",
    splitSessionId: "w-2",
    streamingSessionIds: ["w-3"],
    sessions: [],
    messagesBySession: {},
    messageWindowBySession: {},
    sessionAccessOrder: []
  };

  for (let i = 1; i <= 14; i += 1) {
    const sid = `w-${i}`;
    const res = commitSessionCacheUpdate({
      state,
      sessionId: sid,
      messages: Array.from({ length: 410 }, (_, idx) => makeMessage(`${sid}-m-${idx}`)),
      windowMode: "replace",
      touch: true,
      prune: true
    });
    state = {
      ...state,
      messagesBySession: res.messagesBySession,
      sessionAccessOrder: res.sessionAccessOrder,
      messageWindowBySession: res.messageWindowBySession
    };
  }

  // 共 14 个会话，LRU 上限为 12；w-2 (split) 与 w-3 (streaming) 受豁免，最久未用的 w-1 与 w-4 应被同步清理
  assert.equal(Object.keys(state.messagesBySession).length, 12);
  assert.equal(state.messagesBySession["w-1"], undefined);
  assert.equal(state.messageWindowBySession["w-1"], undefined);
  assert.equal(state.messagesBySession["w-4"], undefined);
  assert.equal(state.messageWindowBySession["w-4"], undefined);

  // 豁免与保留会话的 messageWindowBySession 必须保留且数值精准
  assert.deepEqual(state.messageWindowBySession["w-2"], {
    windowStart: 10,
    totalMessages: 410,
    hasMoreBefore: true,
    hasMoreAfter: false
  });
  assert.deepEqual(state.messageWindowBySession["w-3"], {
    windowStart: 10,
    totalMessages: 410,
    hasMoreBefore: true,
    hasMoreAfter: false
  });
  assert.deepEqual(state.messageWindowBySession["w-14"], {
    windowStart: 10,
    totalMessages: 410,
    hasMoreBefore: true,
    hasMoreAfter: false
  });

  // append 模式校验：在 w-14 尾部追加 2 条，窗口起点与总消息数应分别推进至 12 与 412
  const appendRes = commitSessionCacheUpdate({
    state,
    sessionId: "w-14",
    messages: [
      ...state.messagesBySession["w-14"],
      makeMessage("w-14-new-1"),
      makeMessage("w-14-new-2")
    ],
    windowMode: "append",
    touch: true,
    prune: true
  });
  assert.equal(appendRes.messagesBySession["w-14"].length, 400);
  assert.deepEqual(appendRes.messageWindowBySession["w-14"], {
    windowStart: 12,
    totalMessages: 412,
    hasMoreBefore: true,
    hasMoreAfter: false
  });
});

test("Bug 5: 存在 queuedPromptsBySession 或活跃 queueHolds（编辑草稿）的会话豁免 LRU 淘汰，孤立草稿正常淘汰", async () => {
  const { commitSessionCacheUpdate } = await loadCacheHelpersModule();
  assert.equal(typeof commitSessionCacheUpdate, "function");

  let state = {
    activeSessionId: "q-15",
    splitSessionId: null,
    paneLayout: null,
    chatPaneLayout: null,
    streamingSessionIds: [],
    sessions: [],
    queuedPromptsBySession: {
      "q-1": [{ id: "qp-1", sessionId: "q-1", text: "queued msg", cwd: "/repo", createdAt: 1 }]
    },
    queueHolds: {
      "q-2": "editing"
    },
    queueEditDraftsBySession: {
      "q-2": { "qp-2": "editing draft" },
      "q-3": { "qp-3": "orphaned draft" }
    },
    messagesBySession: {},
    messageWindowBySession: {},
    sessionAccessOrder: []
  };

  for (let i = 1; i <= 15; i += 1) {
    const sid = `q-${i}`;
    const res = commitSessionCacheUpdate({
      state,
      sessionId: sid,
      messages: [makeMessage(`${sid}-m-1`)],
      windowMode: "replace",
      touch: true,
      prune: true
    });
    state = {
      ...state,
      messagesBySession: res.messagesBySession,
      sessionAccessOrder: res.sessionAccessOrder,
      messageWindowBySession: res.messageWindowBySession,
      ...(res.queueEditDraftsBySession ? { queueEditDraftsBySession: res.queueEditDraftsBySession } : {})
    };
  }

  assert.ok(state.messagesBySession["q-1"], "queuedPromptsBySession 非空的 q-1 必须豁免淘汰");
  assert.ok(state.messagesBySession["q-2"], "活跃 queueHolds 的 q-2 必须豁免淘汰");
  assert.equal(state.queueEditDraftsBySession["q-2"]?.["qp-2"], "editing draft");
  assert.equal(state.messagesBySession["q-3"], undefined, "无排队且无 queueHold 的孤立草稿会话 q-3 应被正常淘汰");
  assert.equal(state.queueEditDraftsBySession["q-3"], undefined, "q-3 淘汰时须同步清理孤立编辑草稿");
});

test("LRU 淘汰同步清理 modelBySession / thinkingLevelBySession / queueRecoveryStatus，杜绝长周期单调内存增长 (#127.3)", async () => {
  const { commitSessionCacheUpdate, commitSessionSwitchWithComposerCaches, pickPrunedExtraCaches } =
    await loadCacheHelpersModule();

  let state = {
    activeSessionId: null,
    splitSessionId: "m-2",
    paneLayout: null,
    chatPaneLayout: null,
    streamingSessionIds: [],
    sessions: [],
    queuedPromptsBySession: {
      "m-3": [{ id: "qp-m3", sessionId: "m-3", text: "still queued", cwd: "/repo", createdAt: 1 }]
    },
    queueHolds: {},
    composerDraft: "",
    composerAttachments: [],
    reviewComments: [],
    composerDraftsBySession: {},
    composerAttachmentsBySession: {},
    reviewCommentsBySession: {},
    queueEditDraftsBySession: {},
    taskGraphsBySession: {},
    modelBySession: {},
    thinkingLevelBySession: {},
    queueRecoveryStatus: {},
    messagesBySession: {},
    messageWindowBySession: {},
    sessionAccessOrder: []
  };

  for (let i = 1; i <= 40; i += 1) {
    const sid = `m-${i}`;
    state = {
      ...state,
      modelBySession: {
        ...state.modelBySession,
        [sid]: { provider: "openai", id: `model-${i}` }
      },
      thinkingLevelBySession: {
        ...state.thinkingLevelBySession,
        [sid]: i % 2 === 0 ? "high" : "medium"
      },
      queueRecoveryStatus: {
        ...state.queueRecoveryStatus,
        [sid]: { phase: "recovered", restoredCount: 1, updatedAt: i }
      }
    };
    const res = commitSessionCacheUpdate({
      state,
      sessionId: sid,
      messages: [makeMessage(`${sid}-msg-1`)],
      windowMode: "replace",
      touch: true,
      prune: true,
      activeSessionId: sid
    });
    state = {
      ...state,
      activeSessionId: sid,
      messagesBySession: res.messagesBySession,
      sessionAccessOrder: res.sessionAccessOrder,
      messageWindowBySession: res.messageWindowBySession,
      ...pickPrunedExtraCaches(res)
    };
  }

  assert.equal(Object.keys(state.messagesBySession).length, 12);
  assert.equal(Object.keys(state.messageWindowBySession).length, 12);
  assert.equal(Object.keys(state.modelBySession).length, 12, "modelBySession 不得随会话数单调泄漏");
  assert.equal(Object.keys(state.thinkingLevelBySession).length, 12, "thinkingLevelBySession 不得单调泄漏");
  assert.equal(Object.keys(state.queueRecoveryStatus).length, 12, "queueRecoveryStatus 不得单调泄漏");

  // 豁免会话（split m-2、queued m-3、active m-40）的模型/思考档位/恢复状态必须完整保留，已淘汰会话 m-1 必须清空
  for (const exemptId of ["m-2", "m-3", "m-40"]) {
    assert.ok(state.modelBySession[exemptId], `${exemptId} 的 modelBySession 应保留`);
    assert.ok(state.thinkingLevelBySession[exemptId], `${exemptId} 的 thinkingLevelBySession 应保留`);
    assert.ok(state.queueRecoveryStatus[exemptId], `${exemptId} 的 queueRecoveryStatus 应保留`);
  }
  assert.equal(state.modelBySession["m-1"], undefined);
  assert.equal(state.thinkingLevelBySession["m-1"], undefined);
  assert.equal(state.queueRecoveryStatus["m-1"], undefined);

  // 通过 commitSessionSwitchWithComposerCaches 切换到新会话 m-41 时，同样同步裁剪三大派生映射
  state = {
    ...state,
    modelBySession: { ...state.modelBySession, "m-41": { provider: "anthropic", id: "claude" } },
    thinkingLevelBySession: { ...state.thinkingLevelBySession, "m-41": "max" },
    queueRecoveryStatus: { ...state.queueRecoveryStatus, "m-41": { phase: "idle", restoredCount: 0, updatedAt: 41 } }
  };
  const switched = commitSessionSwitchWithComposerCaches({
    state,
    targetSessionId: "m-41",
    messages: [makeMessage("m-41-msg-1")],
    windowMode: "replace"
  });
  assert.equal(Object.keys(switched.messagesBySession).length, 12);
  assert.equal(Object.keys(switched.modelBySession ?? state.modelBySession).length, 12);
  assert.equal(Object.keys(switched.thinkingLevelBySession ?? state.thinkingLevelBySession).length, 12);
  assert.equal(Object.keys(switched.queueRecoveryStatus ?? state.queueRecoveryStatus).length, 12);
});

test("流式 commitBufferedDeltaBatch 在 12×400×200 规模下零冗余窗口引用抖动且超限仍精确淘汰", async () => {
  const { commitBufferedDeltaBatch } = await loadCacheHelpersModule();

  const messagesBySession = {};
  const messageWindowBySession = {};
  const sessionAccessOrder = [];
  for (let s = 0; s < 12; s += 1) {
    const sid = `stream-s-${s}`;
    sessionAccessOrder.push(sid);
    messagesBySession[sid] = Array.from({ length: 400 }, (_, i) =>
      makeMessage(`${sid}-m-${i}`, {
        text: `body-${i}`,
        tools: i >= 200 ? [makeToolCard(`${sid}-t-${i}`, "done")] : undefined
      })
    );
    messageWindowBySession[sid] = {
      windowStart: 0,
      totalMessages: 400,
      hasMoreBefore: false,
      hasMoreAfter: false
    };
  }

  let state = {
    activeSessionId: "stream-s-11",
    splitSessionId: null,
    paneLayout: null,
    chatPaneLayout: null,
    streamingSessionIds: ["stream-s-11"],
    sessions: [],
    queuedPromptsBySession: {},
    queueHolds: {},
    composerDraftsBySession: {},
    composerAttachmentsBySession: {},
    reviewCommentsBySession: {},
    queueEditDraftsBySession: {},
    taskGraphsBySession: {},
    modelBySession: {},
    thinkingLevelBySession: {},
    queueRecoveryStatus: {},
    messagesBySession,
    messageWindowBySession,
    sessionAccessOrder
  };

  let windowRefChanges = 0;
  for (let tick = 0; tick < 200; tick += 1) {
    const prevWinRef = state.messageWindowBySession;
    const ops = new Map([
      [
        "stream-s-11",
        [
          {
            sessionId: "stream-s-11",
            messageId: "stream-s-11-m-399",
            textDelta: "x",
            thinkingDelta: "t",
            toolUpdates: new Map([["stream-s-11-t-399", `out-${tick}`]])
          }
        ]
      ]
    ]);
    const res = commitBufferedDeltaBatch(state, ops);
    if (res.messageWindowBySession !== prevWinRef) {
      windowRefChanges += 1;
    }
    state = {
      ...state,
      messagesBySession: res.messagesBySession,
      sessionAccessOrder: res.sessionAccessOrder,
      streamingSessionIds: res.streamingSessionIds,
      messageWindowBySession: res.messageWindowBySession
    };
  }

  assert.equal(windowRefChanges, 0, "尾部原位增量刷新不得触发无意义的 messageWindowBySession 引用变更");
  const tailMsg = state.messagesBySession["stream-s-11"][399];
  assert.equal(tailMsg.text, `body-399${"x".repeat(200)}`);
  assert.equal(tailMsg.thinking, "t".repeat(200));
  assert.equal(tailMsg.tools[0].output, "out-199");

  // 新增第 13 个会话的流式增量时应退出快路径并执行完整 LRU 淘汰（含 modelBySession 等）
  state = {
    ...state,
    modelBySession: { "stream-s-0": { provider: "openai", id: "gpt" } },
    thinkingLevelBySession: { "stream-s-0": "high" },
    queueRecoveryStatus: { "stream-s-0": { phase: "idle", restoredCount: 0, updatedAt: 1 } }
  };
  const overflowRes = commitBufferedDeltaBatch(
    state,
    new Map([
      [
        "stream-s-12",
        [
          {
            sessionId: "stream-s-12",
            messageId: "stream-s-12-m-0",
            textDelta: "hello",
            thinkingDelta: "",
            toolUpdates: new Map()
          }
        ]
      ]
    ])
  );
  assert.equal(Object.keys(overflowRes.messagesBySession).length, 12);
  assert.equal(overflowRes.messagesBySession["stream-s-0"], undefined);
  assert.equal(overflowRes.modelBySession?.["stream-s-0"], undefined);
  assert.equal(overflowRes.thinkingLevelBySession?.["stream-s-0"], undefined);
  assert.equal(overflowRes.queueRecoveryStatus?.["stream-s-0"], undefined);
});
