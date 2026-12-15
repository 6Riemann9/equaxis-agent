import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import { desktopRoot, loadMainModule, repoRoot } from "./load-main.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const tmpBuildDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-pr3-reg-${process.pid}-`));

after(() => {
  try {
    fs.rmSync(tmpBuildDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: 测试临时构建产物清理失败时静默忽略
  }
});

const zustandWrapperPlugin = {
  name: "zustand-ssr-live-state",
  setup(buildApi) {
    buildApi.onResolve({ filter: /^zustand$/ }, (args) => {
      if (args.namespace === "zustand-wrapper") {
        return { path: "zustand", external: true };
      }
      return { path: "zustand", namespace: "zustand-wrapper" };
    });
    buildApi.onLoad({ filter: /.*/, namespace: "zustand-wrapper" }, () => ({
      contents: `
        import { create as realCreate } from "zustand";
        export * from "zustand";
        export const create = (fn) => {
          if (typeof fn !== "function") {
            return (inner) => create(inner);
          }
          return realCreate((set, get, api) => {
            api.getInitialState = () => api.getState();
            return fn(set, get, api);
          });
        };
      `,
      loader: "js"
    }));
  }
};

let bundlesPromise = null;
async function loadPr3Bundles() {
  if (!bundlesPromise) {
    bundlesPromise = (async () => {
      await Promise.all([
        build({
          stdin: {
            contents: [
              'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
              'export { reduceAgentEvent } from "./src/renderer/store/slices/session/session-event-reducer.ts";',
              'export { commitSessionCacheUpdate } from "./src/renderer/store/slices/session-cache-helpers.ts";',
              'export { collectOpenVisibleSessionIds, filterApprovalsForSession } from "./src/renderer/store/slices/session-helpers.ts";',
              'export { executeComposerSubmit } from "./src/renderer/components/composer/composer-submit.ts";',
              'export { STREAMING_WATCHDOG_TIMEOUT_MS, STREAMING_WATCHDOG_INTERVAL_MS } from "./src/renderer/store/slices/session/session-watchdog.ts";'
            ].join("\n"),
            resolveDir: desktopRoot,
            loader: "ts"
          },
          outfile: path.join(tmpBuildDir, "renderer-pr3.mjs"),
          bundle: true,
          splitting: false,
          platform: "browser",
          format: "esm",
          target: "es2022",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          alias: getProtocolEsbuildAlias(repoRoot),
          plugins: [zustandWrapperPlugin],
          external: ["react", "react/*", "react-dom", "react-dom/*", "lucide-react", "zustand", "zustand/*"],
          loader: { ".css": "empty" },
          logLevel: "silent"
        }),
        build({
          stdin: {
            contents: [
              'export { PiRpcAdapter } from "./src/main/pi-rpc-adapter.ts";',
              'export { handlePiRpcEvent } from "./src/main/pi-rpc/pi-rpc-event-handler.ts";',
              'export { extractProjectionMessagesWithEntryId, mapSessionMessagesToChat } from "./src/main/agent-bridge/message-mapper.ts";',
              'export { truncateEntriesByTimestamp } from "./src/main/agent-bridge/session-jsonl.ts";',
              'export { sessionsListOperation, sessionsReadOperation } from "./src/main/agent-bridge/session-helpers.ts";',
              'export { getPendingApprovalsOperation } from "./src/main/agent-bridge/prompt-runner.ts";',
              'export { ensureRuntimeOperation } from "./src/main/agent-bridge/runtime-coordinator.ts";'
            ].join("\n"),
            resolveDir: desktopRoot,
            loader: "ts"
          },
          outfile: path.join(tmpBuildDir, "main-pr3.mjs"),
          bundle: true,
          splitting: false,
          platform: "node",
          format: "esm",
          target: "node22",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          alias: getProtocolEsbuildAlias(repoRoot),
          external: ["electron", "ws", "@earendil-works/*", "fsevents"],
          logLevel: "silent"
        })
      ]);
      const [renderer, main] = await Promise.all([
        import(pathToFileURL(path.join(tmpBuildDir, "renderer-pr3.mjs")).href),
        import(pathToFileURL(path.join(tmpBuildDir, "main-pr3.mjs")).href)
      ]);
      return { renderer, main };
    })();
  }
  return await bundlesPromise;
}

function makeSession(id, cwd, overrides = {}) {
  return {
    id,
    path: `${cwd}/${id}.jsonl`,
    cwd,
    name: `Session ${id}`,
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
    messageCount: 1,
    firstMessage: "hi",
    isRunning: false,
    permissionMode: "auto",
    ...overrides
  };
}

function createFakeEquaxisApi(overrides = {}) {
  return {
    isElectron: false,
    platform: "win32",
    approvalsList: async () => [],
    approvalsResolve: async () => ({ ok: true }),
    sessionApprovalRulesList: async () => [],
    harnessSnapshot: async () => null,
    memoryStats: async () => null,
    memoryGraph: async () => null,
    companionOverview: async () => null,
    sessionsList: async () => [],
    sessionsRead: async () => ({ session: makeSession("s1", "/repo-a"), messages: [] }),
    sessionsCreate: async () => ({ session: makeSession("s-new", "/repo-b"), messages: [] }),
    sessionsDelete: async ({ sessionIds }) => ({ deletedIds: sessionIds, errors: [] }),
    sessionMetaUpdate: async ({ sessionId, patch }) => ({ [sessionId]: patch }),
    setPermissionMode: async ({ mode }) => ({ ok: true, mode }),
    agentSend: async () => ({ accepted: true, disposition: "started" }),
    agentAbort: async () => {},
    agentSetModel: async () => {},
    agentSetThinkingLevel: async () => {},
    modelsList: async () => [],
    gitStatus: async () => null,
    gitDiff: async () => null,
    gitWorktrees: async () => [],
    fsTree: async () => [],
    scheduledList: async () => [],
    scheduledUpsert: async () => [],
    scheduledDelete: async () => [],
    settingsUpdate: async () => {
      throw new Error("not mocked");
    },
    projectConfigGet: async () => null,
    switchWorkspace: async () => {},
    commandsList: async () => [],
    previewState: async () => null,
    projectsList: async () => [],
    sideChatAsk: async () => ({ reply: "ok", degraded: false }),
    ...overrides
  };
}

function resetStoreState(store, initialState = {}) {
  const base = store.getInitialState();
  store.setState({
    ...base,
    cwd: "/repo-a",
    sessions: [makeSession("s1", "/repo-a"), makeSession("s2", "/repo-b")],
    activeSessionId: "s1",
    activeSessionPath: "/repo-a/s1.jsonl",
    activeSessionCwd: "/repo-a",
    splitSessionId: null,
    messagesBySession: {},
    messageWindowBySession: {},
    streamingSessionIds: [],
    queuedPromptsBySession: {},
    approvals: [],
    scheduledTasks: [],
    composerDraftsBySession: {},
    composerAttachmentsBySession: {},
    taskGraphsBySession: {},
    sessionMeta: {},
    reviewComments: [],
    sideChatMessages: [],
    sideChatLoading: false,
    permissionNotice: null,
    ...initialState
  });
}

test("P1-01 & P1-26: 分屏次级会话 approval_requested / ask_user 不被丢弃、定向审批传参且严格过滤后台审批", async () => {
  const { renderer, main } = await loadPr3Bundles();
  const { useDesktopStore, reduceAgentEvent, filterApprovalsForSession } = renderer;
  const { getPendingApprovalsOperation } = main;

  // 1) 主进程 getPendingApprovalsOperation 自动补全 sessionId
  const bridgedApprovals = getPendingApprovalsOperation(
    new Map([
      [
        "s2",
        {
          sessionId: "s2",
          cwd: path.resolve("/repo-b"),
          backend: {
            getPendingApprovals: () => [
              {
                id: "ask-split-1",
                toolName: "ask_user",
                summary: "请选择部署策略",
                risk: "low",
                createdAt: "2026-12-08T00:00:00.000Z",
                status: "pending",
                interactionKind: "ask_user"
              }
            ]
          }
        }
      ]
    ])
  );
  assert.equal(bridgedApprovals[0]?.sessionId, "s2");

  // 2) reduceAgentEvent 对可见分屏 s2 放行 approval_requested 与 ask_user，对未打开后台 s3 丢弃
  let state = {
    ...useDesktopStore.getInitialState(),
    sessions: [makeSession("s1", "/repo-a"), makeSession("s2", "/repo-b"), makeSession("s3", "/repo-a")],
    activeSessionId: "s1",
    splitSessionId: "s2",
    approvals: []
  };
  state = {
    ...state,
    ...reduceAgentEvent(state, {
      sessionId: "s2",
      type: "approval_requested",
      approval: {
        id: "ask-s2",
        toolName: "ask_user",
        summary: "选型",
        risk: "low",
        createdAt: "2026-12-08T00:00:00.000Z",
        status: "pending",
        interactionKind: "ask_user"
      }
    })
  };
  state = {
    ...state,
    ...reduceAgentEvent(state, {
      sessionId: "s3",
      type: "approval_requested",
      approval: {
        id: "apr-bg-s3",
        toolName: "bash",
        summary: "rm -rf /tmp/x",
        risk: "high",
        createdAt: "2026-12-08T00:00:00.000Z",
        status: "pending"
      }
    })
  };
  assert.deepEqual(
    state.approvals.map((a) => `${a.id}:${a.sessionId}`),
    ["ask-s2:s2"]
  );
  assert.deepEqual(
    filterApprovalsForSession(state.approvals, "s1").map((a) => a.id),
    []
  );

  // 3) refreshGovernance 过滤后台审批，resolveApproval 携带次级会话真实 sessionId 与 cwd
  const resolveCalls = [];
  const prevWindow = globalThis.window;
  globalThis.window = {
    equaxis: createFakeEquaxisApi({
      approvalsList: async ({ cwd }) => {
        if (cwd === "/repo-a") {
          return [
            {
              id: "apr-s1",
              sessionId: "s1",
              toolName: "bash",
              summary: "cmd1",
              risk: "high",
              createdAt: "2026-12-08T00:00:00.000Z",
              status: "pending"
            },
            {
              id: "apr-bg",
              sessionId: "s3",
              toolName: "bash",
              summary: "bg",
              risk: "high",
              createdAt: "2026-12-08T00:00:00.000Z",
              status: "pending"
            }
          ];
        }
        return [
          {
            id: "ask-s2",
            sessionId: "s2",
            toolName: "ask_user",
            summary: "confirm?",
            risk: "low",
            createdAt: "2026-12-08T00:00:00.000Z",
            status: "pending",
            interactionKind: "ask_user"
          }
        ];
      },
      approvalsResolve: async (payload) => {
        resolveCalls.push(payload);
        return { ok: true };
      }
    })
  };
  try {
    resetStoreState(useDesktopStore, {
      cwd: "/repo-a",
      activeSessionId: "s1",
      splitSessionId: "s2",
      sessions: [makeSession("s1", "/repo-a"), makeSession("s2", "/repo-b"), makeSession("s3", "/repo-a")]
    });
    await useDesktopStore.getState().refreshGovernance("/repo-a");
    assert.deepEqual(
      useDesktopStore.getState().approvals.map((a) => a.id),
      ["apr-s1", "ask-s2"]
    );
    await useDesktopStore.getState().resolveApproval("ask-s2", "approve", "选项B");
    assert.deepEqual(resolveCalls[0], {
      cwd: "/repo-b",
      id: "ask-s2",
      decision: "approve",
      sessionId: "s2",
      responseValue: "选项B"
    });
  } finally {
    globalThis.window = prevWindow;
    resetStoreState(useDesktopStore);
  }
});

test("P1-02: sessionsRead 保留 entryId、JSONL 截断清理未来非消息条目、重复 继续 精确回溯/分叉、附件命令保留与纯附件防连击", async () => {
  const { renderer, main } = await loadPr3Bundles();
  const { useDesktopStore } = renderer;
  const { truncateEntriesByTimestamp, sessionsReadOperation, mapSessionMessagesToChat } = main;

  // 1) truncateEntriesByTimestamp 清理截断点后残留的 compaction / model_change / thinking_level_change 及配对外非消息尾部
  const truncated = truncateEntriesByTimestamp(
    [
      {
        type: "model_change",
        id: "mc-0",
        parentId: null,
        timestamp: "1970-01-01T00:00:01.000Z"
      },
      {
        type: "message",
        id: "u1",
        parentId: "mc-0",
        timestamp: "1970-01-01T00:00:02.000Z",
        message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 2000 }
      },
      {
        type: "compaction",
        id: "cmp-mid",
        parentId: "u1",
        summary: "orphan without ts",
        firstKeptEntryId: "u1"
      },
      {
        type: "message",
        id: "u2",
        parentId: "cmp-mid",
        timestamp: "1970-01-01T00:00:05.000Z",
        message: { role: "user", content: [{ type: "text", text: "later" }], timestamp: 5000 }
      },
      {
        type: "thinking_level_change",
        id: "tl-future",
        parentId: "u2",
        timestamp: "1970-01-01T00:00:06.000Z"
      }
    ],
    2500
  );
  assert.deepEqual(
    truncated.map((e) => e.id),
    ["mc-0", "u1"]
  );

  // 2) sessionsReadOperation 保留 entryId；mapSessionMessagesToChat 提取持久化图片与指令前缀
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pr3-read-"));
  const sessionPath = path.join(tmpDir, "sess.jsonl");
  fs.writeFileSync(
    sessionPath,
    JSON.stringify({ type: "session", version: 3, id: "s-read", cwd: tmpDir, timestamp: "2026-12-08T00:00:00.000Z" }) +
      "\n",
    "utf8"
  );
  const fakeSm = {
    getSessionId: () => "s-read",
    getCwd: () => tmpDir,
    getHeader: () => ({ id: "s-read", cwd: tmpDir, timestamp: "2026-12-08T00:00:00.000Z" }),
    getSessionName: () => "Read test",
    buildSessionProjection: () => ({
      thinkingLevel: "medium",
      model: { provider: "openai", modelId: "gpt-4.1" },
      entries: [
        {
          sourceEntry: { id: "entry-u1" },
          messages: [
            {
              role: "user",
              timestamp: 1000,
              content: [
                {
                  type: "text",
                  text: "<equaxis_command_instruction>\nrun review\n</equaxis_command_instruction>\n\n继续"
                },
                { type: "image", data: "QUJD", mimeType: "image/png" }
              ]
            }
          ]
        }
      ],
      messages: []
    })
  };
  const readDetail = await sessionsReadOperation(
    {
      loadPiModule: async () => ({
        SessionManager: { open: () => fakeSm }
      }),
      nativeClient: { gitBranch: async () => ({ branch: "main" }) },
      inMemorySessions: new Map(),
      authorizedSessionPaths: new Set([path.resolve(sessionPath)]),
      sessionFiles: new Map(),
      runtimes: new Map(),
      sessionModels: new Map(),
      getSessionPermissionMode: () => "auto",
      setPermissionMode: async () => ({ ok: true, mode: "auto" })
    },
    { sessionPath }
  );
  assert.equal(readDetail.messages[0]?.entryId, "entry-u1");
  assert.equal(readDetail.messages[0]?.images?.length, 1);
  assert.equal(readDetail.messages[0]?.attachments?.[0]?.kind, "image");
  assert.match(readDetail.messages[0]?.promptPrefix ?? "", /<equaxis_command_instruction>/);
  fs.rmSync(tmpDir, { recursive: true, force: true });

  // mapSessionMessagesToChat 缺失 timestamp 时 ID 必须确定且非 Date.now()
  const detA = mapSessionMessagesToChat([{ role: "user", content: [{ type: "text", text: "a" }] }]);
  const detB = mapSessionMessagesToChat([{ role: "user", content: [{ type: "text", text: "a" }] }]);
  assert.equal(detA[0].id, detB[0].id);

  // 3) 两次相同 "继续" 重发第二条不得命中第一条；先中止运行态；保留附件/images/promptPrefix/reviewComments + 命令解析；支持纯附件重发与防连击
  const rewindCalls = [];
  const forkCalls = [];
  const abortCalls = [];
  const permCalls = [];
  const sendCalls = [];
  let releaseRewindGate;
  const rewindGate = new Promise((r) => {
    releaseRewindGate = r;
  });

  const persistedMsgs = [
    { id: "hist_e1", entryId: "e-cont-1", role: "user", text: "继续", timestamp: 1000 },
    { id: "hist_e2", entryId: "e-ans-1", role: "assistant", text: "resp 1", timestamp: 1100 },
    { id: "hist_e3", entryId: "e-mid-user", role: "user", text: "中间提问", timestamp: 1200 },
    { id: "hist_e4", entryId: "e-mid-ans", role: "assistant", text: "中间回答", timestamp: 1300 },
    {
      id: "hist_e5",
      entryId: "e-cont-2",
      role: "user",
      text: "继续",
      timestamp: 1400,
      images: [{ type: "image", data: "QUJD", mimeType: "image/png", name: "shot.png" }],
      attachments: [{ kind: "image", name: "shot.png", mimeType: "image/png", previewUrl: "data:image/png;base64,QUJD" }],
      promptPrefix: '<attached_file name="a.ts" path="/repo-a/a.ts" reference="local_path" />',
      reviewComments: [{ id: "rc-1", filePath: "a.ts", side: "new", line: 12, body: "fix me", createdAt: 1399 }]
    }
  ];

  const prevWindow = globalThis.window;
  globalThis.window = {
    equaxis: createFakeEquaxisApi({
      sessionsRead: async () => ({
        session: makeSession("s1", "/repo-a", { messageCount: persistedMsgs.length }),
        messages: persistedMsgs
      }),
      sessionRewind: async (params) => {
        rewindCalls.push(params);
        await rewindGate;
        return {
          ok: true,
          sessionId: "s1",
          sessionPath: "/repo-a/s1.jsonl",
          backupPath: null,
          keptMessages: 4,
          removedMessages: 1,
          removedTurns: 1,
          detail: {
            session: makeSession("s1", "/repo-a", { messageCount: 4 }),
            messages: persistedMsgs.slice(0, 4)
          }
        };
      },
      sessionFork: async (params) => {
        forkCalls.push(params);
        return {
          ok: true,
          parentSessionId: "s1",
          parentSessionPath: "/repo-a/s1.jsonl",
          session: makeSession("s-fork", "/repo-a"),
          detail: { session: makeSession("s-fork", "/repo-a"), messages: persistedMsgs }
        };
      },
      agentAbort: async (p) => {
        abortCalls.push(p);
      },
      setPermissionMode: async ({ mode }) => {
        permCalls.push(mode);
        return { ok: true, mode };
      },
      agentSend: async (p) => {
        sendCalls.push(p);
        return { accepted: true, disposition: "started" };
      }
    })
  };
  try {
    // 内存中没有 entryId 的本地乐观列表，验证重复 "继续" 与纯附件回放
    const localMsgs = persistedMsgs.map((m, i) => ({
      ...m,
      id: `local-${i}`,
      entryId: undefined
    }));
    resetStoreState(useDesktopStore, {
      sessions: [makeSession("s1", "/repo-a", { isRunning: true })],
      streamingSessionIds: ["s1"],
      messagesBySession: { s1: localMsgs }
    });

    // 连击两次 rewindAndResendMessage，第二次必须被锁拦截
    const firstRewind = useDesktopStore
      .getState()
      .rewindAndResendMessage("s1", "local-4", "/plan");
    const dupRewind = await useDesktopStore
      .getState()
      .rewindAndResendMessage("s1", "local-4", "/plan");
    assert.equal(dupRewind, false);
    releaseRewindGate();
    const firstOk = await firstRewind;
    assert.equal(firstOk, true);
    useDesktopStore.getState().handleAgentEvent({ sessionId: "s1", type: "status", isRunning: false });
    assert.equal(abortCalls.length, 1, "运行中回放前必须先中止");
    assert.equal(rewindCalls[0]?.targetMessageId, "e-mid-ans", "必须精准定位到第二个继续的前驱节点");
    assert.deepEqual(permCalls, ["plan"], "编辑中的 /plan 命令必须生效");
    assert.equal(sendCalls[0]?.images?.[0]?.data, "QUJD");
    assert.equal(sendCalls[0]?.reviewComments?.[0]?.id, "rc-1");
    assert.match(sendCalls[0]?.message ?? "", /<attached_file name="a\.ts"/);

    // 纯附件空文本重发
    const localAttachOnly = [
      { id: "u-before", entryId: "e-before", role: "user", text: "first", timestamp: 900 },
      {
        id: "u-img-only",
        entryId: "e-img",
        role: "user",
        text: "",
        timestamp: 1000,
        images: [{ type: "image", data: "QUJD", mimeType: "image/png" }],
        attachments: [{ kind: "image", name: "p.png", mimeType: "image/png", previewUrl: "data:image/png;base64,QUJD" }]
      }
    ];
    useDesktopStore.setState({
      sessions: [makeSession("s1", "/repo-a", { isRunning: false })],
      streamingSessionIds: [],
      messagesBySession: { s1: localAttachOnly }
    });
    const pureRes = await useDesktopStore.getState().rewindAndResendMessage("s1", "u-img-only", "");
    assert.equal(pureRes, true);
    useDesktopStore.getState().handleAgentEvent({ sessionId: "s1", type: "status", isRunning: false });
    assert.equal(sendCalls[1]?.images?.[0]?.data, "QUJD");

    // 重复 "继续" 上对第二个 "继续" 分叉必须命中 e-cont-2
    useDesktopStore.setState({
      messagesBySession: { s1: localMsgs }
    });
    await useDesktopStore.getState().forkSessionAtMessage("s1", "local-4");
    assert.equal(forkCalls[0]?.upToMessageId, "e-cont-2");
  } finally {
    globalThis.window = prevWindow;
    resetStoreState(useDesktopStore);
  }
});

test("P1-04: 冷启动发送期内 queue 提交不阻塞、agent_end 同步推动运行态并自动出队且延迟 agent_settled 不误杀新回合", async () => {
  const { renderer, main } = await loadPr3Bundles();
  const { useDesktopStore, executeComposerSubmit } = renderer;
  const { PiRpcAdapter } = main;

  // 1) AUDIT-10-04: 第一条异步 sendPrompt 尚在途占用锁时，queue 模式第二条必须立即成功入队
  let releaseColdStart;
  const coldStartGate = new Promise((r) => {
    releaseColdStart = r;
  });
  const enqueuedItems = [];
  const draftUpdates = [];
  const firstSubmitPromise = executeComposerSubmit({
    mode: "code",
    locale: "zh",
    isRunning: false,
    midTurnSendMode: "queue",
    activeSessionId: "s1",
    activeMessagesCount: 0,
    composerDraft: "冷启动首条消息",
    attachments: [],
    reviewCommentsCount: 0,
    setComposerDraft: (val) => draftUpdates.push(["first", val]),
    setAttachments: () => {},
    setAttachmentErrors: () => {},
    setSubmitError: () => {},
    closeMenus: () => {},
    sendPrompt: async () => {
      await coldStartGate;
      return true;
    },
    enqueuePrompt: (p) => {
      enqueuedItems.push(p);
      return p;
    },
    compactSession: async () => true,
    setPermissionMode: async () => {}
  });
  const queuedOk = await executeComposerSubmit({
    mode: "code",
    locale: "zh",
    isRunning: true,
    midTurnSendMode: "queue",
    activeSessionId: "s1",
    activeMessagesCount: 1,
    composerDraft: "排队消息二号",
    attachments: [],
    reviewCommentsCount: 0,
    setComposerDraft: (val) => draftUpdates.push(["second", val]),
    setAttachments: () => {},
    setAttachmentErrors: () => {},
    setSubmitError: () => {},
    closeMenus: () => {},
    sendPrompt: async () => true,
    enqueuePrompt: (p) => {
      enqueuedItems.push(p);
      return p;
    },
    compactSession: async () => true,
    setPermissionMode: async () => {}
  });
  assert.equal(queuedOk, true);
  assert.equal(enqueuedItems.length, 1);
  assert.equal(enqueuedItems[0].text, "排队消息二号");
  releaseColdStart();
  assert.equal(await firstSubmitPromise, true);

  // 2) agent_end 到来同步置 isRunning:false 并触发 flushNextQueuedPrompt；在途延迟到达的旧 status(false) 不得误杀 Turn 2
  const sentPrompts = [];
  const prevWindow = globalThis.window;
  globalThis.window = {
    equaxis: createFakeEquaxisApi({
      agentSend: async (p) => {
        sentPrompts.push(p);
        // 模拟 Turn 2 发送请求在途尚未收到 status(true) 时，Turn 1 的延迟 agent_settled status(false) 到达
        useDesktopStore.getState().handleAgentEvent({
          sessionId: "s1",
          type: "status",
          isRunning: false
        });
        assert.equal(
          useDesktopStore.getState().sessions.find((s) => s.id === "s1")?.isRunning,
          true,
          "新回合发送请求尚未完成时，旧回合延迟 status(false) 不得提前把 Turn 2 置为 false"
        );
        return { accepted: true, disposition: "started" };
      }
    })
  };
  try {
    resetStoreState(useDesktopStore, {
      sessions: [makeSession("s1", "/repo-a", { isRunning: true })],
      streamingSessionIds: ["s1"]
    });
    useDesktopStore.getState().enqueuePrompt({ sessionId: "s1", text: "回合二自动出队" });
    useDesktopStore.getState().handleAgentEvent({ sessionId: "s1", type: "agent_end" });
    assert.equal(useDesktopStore.getState().sessions[0].isRunning, false);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sentPrompts.length, 1);
    assert.equal(sentPrompts[0].message, "回合二自动出队");
    assert.equal(useDesktopStore.getState().queuedPromptsBySession.s1, undefined);
    useDesktopStore.getState().handleAgentEvent({ sessionId: "s1", type: "status", isRunning: false });
  } finally {
    globalThis.window = prevWindow;
    resetStoreState(useDesktopStore);
  }

  // 3) PiRpcAdapter + handlePiRpcEvent：Turn 1 agent_end 后 Turn 2 已 started，Turn 1 延迟 agent_settled 不得 emit status(false)
  let rpcEmitter = null;
  let turnIndex = 0;
  class DelayedSettleMockRpc extends EventEmitter {
    constructor() {
      super();
      rpcEmitter = this;
    }
    onEvent(listener) {
      this.on("event", listener);
      return () => this.off("event", listener);
    }
    onExit(listener) {
      this.on("exit", listener);
      return () => this.off("exit", listener);
    }
    isAlive() {
      return true;
    }
    async start() {}
    async stop() {}
    async abort() {}
    async setAutoCompaction() {}
    async setAutoRetry() {}
    async getState() {
      return { isStreaming: false, pendingMessageCount: 0 };
    }
    async prompt() {
      turnIndex += 1;
      if (turnIndex === 1) {
        queueMicrotask(() => {
          this.emit("event", { type: "agent_start" });
          this.emit("event", { type: "agent_end" });
        });
      }
      return "started";
    }
  }
  const adapter = new PiRpcAdapter({
    loadPiModule: async () => ({ RpcClient: DelayedSettleMockRpc })
  });
  const adapterEvents = [];
  adapter.onEvent((ev) => adapterEvents.push(ev));
  await adapter.start({ sessionId: "s-rpc", cwd: repoRoot });
  await adapter.prompt({ message: "turn-1", permissionMode: "auto" });
  await new Promise((r) => setTimeout(r, 15));
  await adapter.prompt({ message: "turn-2", permissionMode: "auto" });
  const lenBeforeLateSettle = adapterEvents.length;
  // Turn 1 延迟的 agent_settled 在 Turn 2 发出 agent_start 之前抵达
  rpcEmitter.emit("event", { type: "agent_settled", aborted: false });
  const falseStopDuringTurn2 = adapterEvents
    .slice(lenBeforeLateSettle)
    .some((e) => e.type === "status" && e.isRunning === false);
  assert.equal(falseStopDuringTurn2, false);
  // Turn 2 正常跑完并 settle，才应该恢复 status(false)
  rpcEmitter.emit("event", { type: "agent_start" });
  rpcEmitter.emit("event", { type: "agent_end" });
  rpcEmitter.emit("event", { type: "agent_settled", aborted: false });
  assert.equal(adapterEvents.at(-1)?.type, "status");
  assert.equal(adapterEvents.at(-1)?.isRunning, false);
  await adapter.stop();
});

test("P1-20, P1-24, P3-11, P1-25, P1-26, P2-39..40: Watchdog/LRU/并发竞态/缓存清理与定时任务隔离", async (t) => {
  const { renderer } = await loadPr3Bundles();
  const { useDesktopStore, commitSessionCacheUpdate, STREAMING_WATCHDOG_TIMEOUT_MS } = renderer;

  // 1) P1-24 & P3-11: 首帧只有 delta（无 agent_start）也调度看门狗，且超时时把 running 工具卡置为 aborted
  let watchdogSessions = [];
  const prevWindow = globalThis.window;
  globalThis.window = {
    equaxis: createFakeEquaxisApi({
      sessionsList: async () => watchdogSessions
    })
  };
  try {
    resetStoreState(useDesktopStore, {
      cwd: "/repo-a",
      activeSessionId: "s-wd",
      sessions: [makeSession("s-wd", "/repo-a", { isRunning: false })],
      streamingSessionIds: [],
      messagesBySession: {
        "s-wd": [
          {
            id: "m-wd",
            role: "assistant",
            text: "",
            streaming: true,
            tools: [{ id: "tc-run", name: "bash", argsSummary: "sleep", status: "running" }],
            timestamp: 5_000_000
          }
        ]
      }
    });
    useDesktopStore.getState().handleAgentEvent({ sessionId: "s-wd", type: "status", isRunning: false });
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 5_000_000 });
    useDesktopStore.setState({
      streamingSessionIds: [],
      messagesBySession: {
        "s-wd": [
          {
            id: "m-wd",
            role: "assistant",
            text: "",
            streaming: true,
            tools: [{ id: "tc-run", name: "bash", argsSummary: "sleep", status: "running" }],
            timestamp: 5_000_000
          }
        ]
      }
    });
    watchdogSessions = [makeSession("s-wd", "/repo-a", { isRunning: false })];
    // 无前置 agent_start / status(true)，直接首帧增量入队
    useDesktopStore.getState().handleAgentEvent({
      sessionId: "s-wd",
      type: "text_delta",
      messageId: "m-wd",
      delta: "first"
    });
    t.mock.timers.tick(30); // 等待流式节流落盘 + 确认看门狗已调度
    assert.deepEqual(useDesktopStore.getState().streamingSessionIds, ["s-wd"]);

    // 两次扫描间隔推进（20s + 20s = 40s > 30s），验证异步微任务期间看门狗正确收敛 running 工具卡为 aborted
    t.mock.timers.tick(20_000);
    await Promise.resolve();
    t.mock.timers.tick(20_000);
    for (let i = 0; i < 20 && useDesktopStore.getState().streamingSessionIds.length > 0; i += 1) {
      await Promise.resolve();
    }
    assert.deepEqual(useDesktopStore.getState().streamingSessionIds, []);
    assert.equal(useDesktopStore.getState().messagesBySession["s-wd"][0].streaming, false);
    assert.equal(
      useDesktopStore.getState().messagesBySession["s-wd"][0].tools[0].status,
      "aborted"
    );
  } finally {
    t.mock.timers.reset();
    globalThis.window = prevWindow;
    resetStoreState(useDesktopStore);
  }

  // 2) P1-25: 流式期内 commitSessionCacheUpdate(preserveNonEmptyMemory: true) 严禁因盘长 >= 内存长而覆盖导致重复气泡
  const protectedRes = commitSessionCacheUpdate({
    state: {
      ...useDesktopStore.getInitialState(),
      streamingSessionIds: ["s1"],
      messagesBySession: {
        s1: [
          { id: "u1", role: "user", text: "go", timestamp: 10 },
          { id: "msg-live", role: "assistant", text: "partial stream", streaming: true, timestamp: 11 }
        ]
      },
      messageWindowBySession: {},
      sessionAccessOrder: ["s1"]
    },
    sessionId: "s1",
    messages: [
      { id: "hist_1", role: "user", text: "go", timestamp: 10 },
      { id: "hist_2", role: "assistant", text: "stale disk snapshot", streaming: false, timestamp: 11 }
    ],
    preserveNonEmptyMemory: true
  });
  assert.equal(protectedRes.messagesBySession.s1[1].id, "msg-live");

  // 3) P1-20 / P1-25 / P1-26 / P2-39..40 Store 综合并发与清理验证
  const scheduledUpserts = [];
  const scheduledDeletes = [];
  const settingsCalls = [];
  const createPayloads = [];
  let deleteLoadReadCalls = 0;
  let releaseLoadWindow;
  const loadWindowGate = new Promise((r) => {
    releaseLoadWindow = r;
  });
  let releaseSideChat;
  const sideChatGate = new Promise((r) => {
    releaseSideChat = r;
  });
  let releaseTasksGet;
  const tasksGetGate = new Promise((r) => {
    releaseTasksGet = r;
  });
  let releaseSetModel;
  const setModelGate = new Promise((r) => {
    releaseSetModel = r;
  });
  let resolveMetaB;
  const metaBGate = new Promise((r) => {
    resolveMetaB = r;
  });

  const prevWin2 = globalThis.window;
  globalThis.window = {
    equaxis: createFakeEquaxisApi({
      scheduledUpsert: async (p) => {
        scheduledUpserts.push(p);
        return [{ ...p.task, source: "desktop" }];
      },
      scheduledDelete: async (p) => {
        scheduledDeletes.push(p);
        return [];
      },
      settingsUpdate: async ({ patch }) => {
        settingsCalls.push(patch);
        if (settingsCalls.length === 1) {
          return {
            ...useDesktopStore.getInitialState().settings,
            appearance: { ...useDesktopStore.getInitialState().settings.appearance, theme: "dark" }
          };
        }
        return {
          ...useDesktopStore.getInitialState().settings,
          appearance: {
            ...useDesktopStore.getInitialState().settings.appearance,
            theme: "dark",
            locale: "en"
          }
        };
      },
      sessionMetaUpdate: async ({ sessionId, patch }) => {
        if (sessionId === "s2") {
          await metaBGate;
          throw new Error("meta persist error");
        }
        return { [sessionId]: patch };
      },
      projectConfigGet: async ({ projectPath }) =>
        projectPath === "/repo-b" ? { defaultPermissionMode: "plan" } : null,
      sessionsCreate: async (p) => {
        createPayloads.push(p);
        return {
          session: makeSession("s-cross", p.cwd, { permissionMode: p.permissionMode }),
          messages: []
        };
      },
      sessionsReadRange: async () => {
        deleteLoadReadCalls += 1;
        await loadWindowGate;
        return {
          sessionId: "s1",
          sessionPath: "/repo-a/s1.jsonl",
          messages: [{ id: "m-end", role: "user", text: "end", timestamp: 2 }],
          offset: 0,
          limit: 100,
          totalMessages: 1,
          hasMoreBefore: false,
          hasMoreAfter: false
        };
      },
      agentSetModel: async () => {
        await setModelGate;
        throw new Error("set model rejected");
      },
      sideChatAsk: async () => {
        await sideChatGate;
        return { reply: "stale answer", degraded: false };
      },
      tasksGet: async () => {
        await tasksGetGate;
        return {
          ok: true,
          graph: {
            schemaVersion: 1,
            sessionId: "s1",
            items: [],
            revision: 1,
            updatedAt: "2026-12-08T00:00:00.000Z"
          }
        };
      }
    })
  };

  try {
    resetStoreState(useDesktopStore, {
      cwd: "/repo-a",
      activeSessionId: "s1",
      sessions: [
        makeSession("s1", "/repo-a"),
        makeSession("s2", "/repo-a"),
        makeSession("s-del", "/repo-a")
      ],
      scheduledTasks: [
        {
          id: "t-a",
          name: "Task A",
          schedule: "0 9 * * *",
          prompt: "p",
          cwd: "/repo-a",
          isolatedWorktree: false,
          enabled: true,
          source: "desktop"
        },
        {
          id: "t-b",
          name: "Task B",
          schedule: "0 9 * * *",
          prompt: "p2",
          cwd: "/repo-b",
          isolatedWorktree: false,
          enabled: true,
          source: "desktop"
        }
      ],
      composerDraftsBySession: { "s-del": "draft", s1: "keep" },
      composerAttachmentsBySession: { "s-del": [{ id: "att-1" }] },
      taskGraphsBySession: {
        "s-del": { schemaVersion: 1, sessionId: "s-del", items: [], revision: 1, updatedAt: "" }
      },
      messageWindowBySession: {
        "s-del": { windowStart: 0, totalMessages: 10, hasMoreBefore: false, hasMoreAfter: true },
        s1: { windowStart: 0, totalMessages: 10, hasMoreBefore: false, hasMoreAfter: true }
      },
      reviewComments: [{ id: "c1", filePath: "x.ts", side: "new", line: 1, body: "old", createdAt: 1 }],
      gitDiff: { cwd: "/repo-a", files: [], raw: "old diff" }
    });

    // P1-20: upsert 跨工作区任务不覆盖当前 /repo-a 列表；delete 按 task.cwd (/repo-b) 定向删除
    await useDesktopStore.getState().upsertScheduledTask({
      id: "t-b2",
      name: "Task B2",
      schedule: "0 10 * * *",
      prompt: "run b2",
      cwd: "/repo-b",
      isolatedWorktree: false,
      enabled: true
    });
    assert.equal(scheduledUpserts[0]?.cwd, "/repo-b");
    assert.deepEqual(
      useDesktopStore.getState().scheduledTasks.map((t) => t.id),
      ["t-a", "t-b"]
    );
    await useDesktopStore.getState().deleteScheduledTask("t-b");
    assert.equal(scheduledDeletes[0]?.cwd, "/repo-b");
    assert.deepEqual(
      useDesktopStore.getState().scheduledTasks.map((t) => t.id),
      ["t-a"]
    );

    // P1-25: sendPrompt 在 loadLatestMessagesWindow 异步期间被 abortAgent 中止时，不得发送且不得抹除 manuallyAbortedSessions
    const sendDuringLoad = useDesktopStore.getState().sendPrompt("should cancel");
    await new Promise((r) => setTimeout(r, 10));
    // 发送窗口刚起步时新增一条 reviewComment，同时手动 abortAgent
    useDesktopStore.getState().addReviewComment({
      filePath: "y.ts",
      side: "new",
      line: 2,
      body: "new annotation"
    });
    await useDesktopStore.getState().abortAgent("s1");
    releaseLoadWindow();
    const sentAfterAbort = await sendDuringLoad;
    assert.equal(sentAfterAbort, false);
    // 手动中止后晚到流式事件仍必须被 manuallyAbortedSessions 拦截
    useDesktopStore.getState().handleAgentEvent({
      sessionId: "s1",
      type: "message_start",
      messageId: "ghost-msg"
    });
    assert.equal(
      (useDesktopStore.getState().messagesBySession.s1 ?? []).some((m) => m.id === "ghost-msg"),
      false
    );

    // P1-25: deleteSession 移除多余预读并彻底清理 composerDrafts/Attachments/taskGraphsBySession
    const readsBeforeDelete = deleteLoadReadCalls;
    await useDesktopStore.getState().deleteSession("s-del");
    assert.equal(deleteLoadReadCalls, readsBeforeDelete);
    assert.equal(useDesktopStore.getState().composerDraftsBySession["s-del"], undefined);
    assert.equal(useDesktopStore.getState().composerAttachmentsBySession["s-del"], undefined);
    assert.equal(useDesktopStore.getState().taskGraphsBySession["s-del"], undefined);

    // P1-26: updateSettings 串行写入队列保留后续新设置不被早到响应覆写
    await Promise.all([
      useDesktopStore.getState().updateSettings({ appearance: { theme: "dark" } }),
      useDesktopStore.getState().updateSettings({ appearance: { locale: "en" } })
    ]);
    assert.equal(useDesktopStore.getState().settings.appearance.locale, "en");
    assert.equal(useDesktopStore.getState().settings.appearance.theme, "dark");

    // P1-26: patchSessionMetaOptimistic 隔离并发会改并失败回滚 + 设置报错提示
    const metaA = useDesktopStore.getState().pinSession("s1", true);
    const metaB = useDesktopStore.getState().pinSession("s2", true);
    await metaA;
    resolveMetaB();
    await metaB;
    assert.equal(useDesktopStore.getState().sessionMeta.s1?.pinned, true);
    assert.equal(useDesktopStore.getState().sessionMeta.s2?.pinned, undefined);
    assert.match(useDesktopStore.getState().permissionNotice ?? "", /meta persist error/);

    // P2-39/40: clearSideChat 递增 epoch 并复位 sideChatLoading，过期响应不得追加
    const sideReq = useDesktopStore.getState().askSideChat("question");
    useDesktopStore.getState().clearSideChat();
    assert.equal(useDesktopStore.getState().sideChatLoading, false);
    releaseSideChat();
    await sideReq;
    assert.equal(useDesktopStore.getState().sideChatMessages.length, 0);

    // P1-26: loadSessionTasks 较旧 revision 返回不得覆盖更新的 todo_updated
    const loadTasksPromise = useDesktopStore.getState().loadSessionTasks("s1", "/repo-a");
    useDesktopStore.getState().handleAgentEvent({
      sessionId: "s1",
      type: "todo_updated",
      graph: {
        schemaVersion: 1,
        sessionId: "s1",
        focus: "newer",
        items: [],
        revision: 5,
        updatedAt: "2026-12-08T00:00:05.000Z"
      }
    });
    releaseTasksGet();
    await loadTasksPromise;
    assert.equal(useDesktopStore.getState().taskGraphsBySession.s1?.revision, 5);

    // P1-26: setModel 在 await 期间切走会话后失败不得回滚覆盖新会话模型
    useDesktopStore.setState({
      activeSessionId: "s1",
      activeModel: { provider: "openai", id: "gpt-4.1" }
    });
    const setModelPromise = useDesktopStore.getState().setModel("anthropic", "claude-sonnet");
    useDesktopStore.setState({
      activeSessionId: "s2",
      activeModel: { provider: "deepseek", id: "deepseek-chat" }
    });
    releaseSetModel();
    await setModelPromise;
    assert.deepEqual(useDesktopStore.getState().activeModel, {
      provider: "deepseek",
      id: "deepseek-chat"
    });

    // P1-26: createSession 跨项目先清旧缓存并按目标项目 /repo-b 权限配置新建
    useDesktopStore.setState({
      cwd: "/repo-a",
      registeredProjects: [
        { id: "a", path: "/repo-a", name: "A", exists: true },
        { id: "b", path: "/repo-b", name: "B", exists: true }
      ],
      permissionMode: "auto",
      gitDiff: { cwd: "/repo-a", files: [], raw: "old diff" },
      reviewComments: [{ id: "c-old", filePath: "a.ts", side: "new", line: 1, body: "old", createdAt: 1 }]
    });
    await useDesktopStore.getState().createSession({ cwd: "/repo-b", mode: "code" });
    assert.equal(createPayloads[0]?.permissionMode, "plan");
    assert.equal(useDesktopStore.getState().gitDiff, null);
    assert.deepEqual(useDesktopStore.getState().reviewComments, []);

    // P1-25 & P1-26: commitSessionCacheUpdate 淘汰多余会话时同步清理 drafts/attachments/taskGraphs；sendPrompt 去重回滚合并新增 reviewComments；refreshSessions 合并局部运行态
    resetStoreState(useDesktopStore, {
      cwd: "/repo-a",
      activeSessionId: "s-keep",
      sessions: [makeSession("s-keep", "/repo-a", { isRunning: true }), makeSession("s-old", "/repo-a")],
      streamingSessionIds: ["s-keep"],
      reviewComments: [{ id: "rc-send", filePath: "a.ts", side: "new", line: 1, body: "send", createdAt: 1 }],
      composerDraftsBySession: { "s-evict": "evict me", "s-keep": "keep" },
      composerAttachmentsBySession: { "s-evict": [{ id: "att-e" }] },
      taskGraphsBySession: {
        "s-evict": { schemaVersion: 1, sessionId: "s-evict", items: [], revision: 1, updatedAt: "" }
      },
      messagesBySession: Object.fromEntries(
        Array.from({ length: 13 }, (_, idx) => [
          idx === 0 ? "s-evict" : `s-extra-${idx}`,
          [{ id: `m-${idx}`, role: "user", text: "x", timestamp: idx + 1 }]
        ])
      ),
      sessionAccessOrder: [
        "s-evict",
        ...Array.from({ length: 12 }, (_, idx) => `s-extra-${idx + 1}`)
      ]
    });
    const prunedState = commitSessionCacheUpdate({
      state: useDesktopStore.getState(),
      sessionId: "s-keep",
      messages: [{ id: "mk", role: "user", text: "keep", timestamp: 99 }],
      touch: true,
      prune: true
    });
    assert.equal(prunedState.composerDraftsBySession?.["s-evict"], undefined);
    assert.equal(prunedState.composerAttachmentsBySession?.["s-evict"], undefined);
    assert.equal(prunedState.taskGraphsBySession?.["s-evict"], undefined);

    globalThis.window.equaxis.agentSend = async () => {
      useDesktopStore.getState().addReviewComment({
        filePath: "b.ts",
        side: "new",
        line: 5,
        body: "added mid-send"
      });
      return { accepted: true, disposition: "deduplicated" };
    };
    globalThis.window.equaxis.sessionsList = async () => [
      makeSession("s-keep", "/repo-a", { isRunning: false })
    ];
    await useDesktopStore.getState().refreshSessions();
    assert.equal(useDesktopStore.getState().sessions[0].isRunning, true);
    // P1-26: setPermissionMode / setThinkingLevel 在 await 期间切走会话后不得错写新会话模式
    let releasePermGate;
    const permGate = new Promise((r) => {
      releasePermGate = r;
    });
    let releaseThinkGate;
    const thinkGate = new Promise((r) => {
      releaseThinkGate = r;
    });
    globalThis.window.equaxis.setPermissionMode = async ({ mode }) => {
      await permGate;
      return { ok: true, mode };
    };
    globalThis.window.equaxis.agentSetThinkingLevel = async () => {
      await thinkGate;
      throw new Error("thinking unsupported");
    };
    useDesktopStore.setState({
      cwd: "/repo-a",
      activeSessionId: "s-keep",
      permissionMode: "auto",
      thinkingLevel: "medium",
      sessions: [makeSession("s-keep", "/repo-a", { permissionMode: "auto" }), makeSession("s-old", "/repo-a", { permissionMode: "default" })]
    });
    const permPromise = useDesktopStore.getState().setPermissionMode("plan");
    const thinkPromise = useDesktopStore.getState().setThinkingLevel("high");
    useDesktopStore.setState({
      activeSessionId: "s-old",
      permissionMode: "default",
      thinkingLevel: "low"
    });
    releasePermGate();
    releaseThinkGate();
    await Promise.all([permPromise, thinkPromise]);
    assert.equal(useDesktopStore.getState().permissionMode, "default");
    assert.equal(useDesktopStore.getState().thinkingLevel, "low");
    assert.equal(
      useDesktopStore.getState().sessions.find((s) => s.id === "s-keep")?.permissionMode,
      "plan"
    );

    const dedupSent = await useDesktopStore.getState().sendPrompt("dup prompt");
    assert.equal(dedupSent, false);
    assert.equal(useDesktopStore.getState().reviewComments.length, 2);
  } finally {
    globalThis.window = prevWin2;
    resetStoreState(useDesktopStore);
  }
});

test("AUDIT-10-04 主进程竞态: runtime-coordinator 在 agent_end 清零运行态且 PiRpcAdapter 不在 alreadyEnded 后补发 isRunning:true", async () => {
  const { main } = await loadPr3Bundles();
  const { PiRpcAdapter, ensureRuntimeOperation } = main;

  // 1) runtime-coordinator: agent_end 到达即清零 runtime.isRunning 与 runStartedAtMs，同时 pendingRestart 等待 status(false) 再拆机
  let nowCursor = 10_000;
  let stopCalls = 0;
  const listeners = new Set();
  const emittedToBridge = [];
  const fakeBackend = {
    kind: "pi",
    isAlive: () => true,
    isRunning: () => false,
    isPermissionModeSynced: () => true,
    onEvent: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    onExit: () => () => {},
    start: async () => {},
    stop: async () => {
      stopCalls += 1;
    },
    setMode: async () => true,
    getState: async () => ({ sessionFile: "" })
  };
  const runtimes = new Map();
  const ctx = {
    repoRoot,
    cliPathOverride: undefined,
    runtimes,
    startingRuntimes: new Map(),
    stoppingRuntimes: new Map(),
    inMemorySessions: new Map(),
    sessionFiles: new Map(),
    authorizedSessionPaths: new Set(),
    sessionModels: new Map(),
    sessionThinkingLevels: new Map(),
    isSandboxed: () => false,
    resolveManagedHubConfig: () => ({ enabled: false, detachOnQuit: false }),
    getHubClientIfCreated: () => undefined,
    hasHubClient: () => false,
    getOrCreateHubClient: () => {
      throw new Error("no hub client expected");
    },
    nowMs: () => nowCursor,
    isSessionProtected: () => false,
    maxActiveRuntimes: 10,
    idleTtlMs: 0,
    emit: (ev) => emittedToBridge.push(ev),
    createBackendForSession: async () => fakeBackend
  };
  const runtime = await ensureRuntimeOperation(ctx, {
    sessionId: "s-coord",
    cwd: repoRoot,
    backendKind: "pi",
    permissionMode: "auto",
    executionEnv: "local",
    connectorPolicySignature: "",
    connectorPoliciesJson: "{}",
    projectEnvSignature: "",
    projectEnv: {},
    proxySignature: "",
    proxyConfig: { mode: "system", proxyUrl: "", noProxy: "" },
    browserConfigSignature: "",
    browserConfigJson: "{}",
    runtimeConfigSignature: ""
  });
  for (const fn of listeners) fn({ sessionId: "s-coord", type: "status", isRunning: true });
  assert.equal(runtime.isRunning, true);
  assert.equal(runtime.runStartedAtMs, 10_000);

  nowCursor = 12_500;
  runtime.pendingRestart = true;
  for (const fn of listeners) fn({ sessionId: "s-coord", type: "agent_end" });
  assert.equal(runtime.isRunning, false);
  assert.equal(runtime.runStartedAtMs, null);
  assert.equal(runtime.lastRunElapsedMs, 2_500);
  assert.equal(stopCalls, 0, "pendingRestart 不得在 agent_end 过早停机，须等待 status(false)");

  for (const fn of listeners) fn({ sessionId: "s-coord", type: "status", isRunning: false });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(stopCalls, 1);

  // 2) PiRpcAdapter: rpc.prompt 返回前若已发生 agent_start + agent_end（agent_settled 延迟），绝不补发 status(isRunning: true)
  let rpcInst = null;
  let callNum = 0;
  class FastEndRpc extends EventEmitter {
    constructor() {
      super();
      rpcInst = this;
    }
    onEvent(fn) {
      this.on("event", fn);
      return () => this.off("event", fn);
    }
    onExit(fn) {
      this.on("exit", fn);
      return () => this.off("exit", fn);
    }
    isAlive() {
      return true;
    }
    async start() {}
    async stop() {}
    async abort() {}
    async setAutoCompaction() {}
    async setAutoRetry() {}
    async getState() {
      return { isStreaming: false, pendingMessageCount: 0 };
    }
    async prompt() {
      callNum += 1;
      if (callNum === 1) {
        this.emit("event", { type: "agent_start" });
        this.emit("event", { type: "agent_end" });
      }
      return "started";
    }
  }
  const adapter = new PiRpcAdapter({
    loadPiModule: async () => ({ RpcClient: FastEndRpc })
  });
  const adapterEvs = [];
  adapter.onEvent((ev) => adapterEvs.push(ev));
  await adapter.start({ sessionId: "s-fast", cwd: repoRoot });
  await adapter.prompt({ message: "fast-turn-1", permissionMode: "auto" });
  const lastEndIdx = adapterEvs.findLastIndex((e) => e.type === "agent_end");
  assert.ok(lastEndIdx >= 0);
  const trailingStatusTrue = adapterEvs
    .slice(lastEndIdx + 1)
    .some((e) => e.type === "status" && e.isRunning === true);
  assert.equal(trailingStatusTrue, false, "agent_end 已触发后 prompt 返回不得再补发 isRunning:true");

  // 随后立即出队第二轮（Turn 1 仍未 settled），Turn 2 应正常发射 status(true) 且不被 Turn 1 延迟 agent_settled 误杀
  const countBeforeTurn2 = adapterEvs.length;
  await adapter.prompt({ message: "queued-turn-2", permissionMode: "auto" });
  assert.equal(adapterEvs[countBeforeTurn2]?.type, "status");
  assert.equal(adapterEvs[countBeforeTurn2]?.isRunning, true);
  rpcInst.emit("event", { type: "agent_settled", aborted: false });
  assert.equal(
    adapterEvs.slice(countBeforeTurn2).some((e) => e.type === "status" && e.isRunning === false),
    false
  );
  rpcInst.emit("event", { type: "agent_start" });
  rpcInst.emit("event", { type: "agent_end" });
  rpcInst.emit("event", { type: "agent_settled", aborted: false });
  assert.equal(adapterEvs.at(-1)?.type, "status");
  assert.equal(adapterEvs.at(-1)?.isRunning, false);
  await adapter.stop();
});

test("Long-task watchdog safety: sessionsListOperation preserves live running runtimes and Hub sessions when disk scan misses or fails", async () => {
  const { main } = await loadPr3Bundles();
  const { sessionsListOperation } = main;

  const runtimes = new Map([
    [
      "s-live-runtime",
      {
        sessionId: "s-live-runtime",
        cwd: repoRoot,
        sessionFile: path.join(repoRoot, "s-live-runtime.jsonl"),
        isRunning: true,
        startedAt: "2026-12-15T06:00:00.000Z",
        startedAtMs: Date.now() - 60_000,
        lastActiveAtMs: Date.now()
      }
    ],
    [
      "s-idle-runtime",
      {
        sessionId: "s-idle-runtime",
        cwd: repoRoot,
        isRunning: false,
        startedAt: "2026-12-15T05:00:00.000Z",
        startedAtMs: Date.now() - 120_000,
        lastActiveAtMs: Date.now() - 120_000
      }
    ]
  ]);

  const list = await sessionsListOperation(
    {
      loadPiModule: async () => ({
        SessionManager: {
          list: async () => {
            throw new Error("simulated disk scan failure");
          },
          listAll: async () => {
            throw new Error("simulated disk scan failure");
          }
        }
      }),
      nativeClient: {},
      runtimes,
      inMemorySessions: new Map(),
      authorizedSessionPaths: new Set(),
      getSessionPermissionMode: () => "auto",
      resolveManagedHubConfig: () => ({ enabled: true, detachOnQuit: true }),
      hasHubClient: () => true,
      getOrCreateHubClient: () => ({
        isRunning: async () => true,
        listSessions: async () => [
          {
            sessionId: "s-hub-detached",
            cwd: repoRoot,
            sessionFile: path.join(repoRoot, "s-hub-detached.jsonl"),
            isRunning: true,
            startedAt: "2026-12-15T06:05:00.000Z"
          }
        ]
      })
    },
    { includeBranch: false, includeHub: true }
  );

  const byId = new Map(list.map((s) => [s.id, s]));
  assert.equal(byId.get("s-live-runtime")?.isRunning, true, "live running runtime must never vanish from sessionsList");
  assert.equal(byId.get("s-hub-detached")?.isRunning, true, "live running Hub session must never vanish from sessionsList");
  assert.equal(byId.has("s-idle-runtime"), false, "idle unpersisted runtime should not be synthesized");
});
