import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { desktopRoot, repoRoot } from "./load-main.mjs";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const cacheDir = path.join(desktopRoot, "node_modules", ".cache", `wave1-stream-retry-${process.pid}`);
fs.mkdirSync(cacheDir, { recursive: true });
let mainBundlePromise = null;
let bundlePromise = null;

async function loadMainBundle() {
  if (!mainBundlePromise) {
    mainBundlePromise = (async () => {
      const outfile = path.join(cacheDir, "main-bundle.mjs");
      const res = await build({
        stdin: {
          contents: [
            'export { handlePiRpcEvent } from "./src/main/pi-rpc/pi-rpc-event-handler.ts";',
            'export { mapSessionMessagesToChat } from "./src/main/agent-bridge/message-mapper.ts";',
            'export { AgentNotificationDispatcher } from "./src/main/desktop-runtime/notification-helpers.ts";',
            'export { HubDaemonBackend, HubDaemonClientError } from "./src/main/hub-daemon-client.ts";',
            'export { PiRpcAdapter } from "./src/main/pi-rpc-adapter.ts";',
            'export { ensureRuntimeOperation } from "./src/main/agent-bridge/runtime-coordinator.ts";'
          ].join("\n"),
          resolveDir: desktopRoot,
          loader: "ts"
        },
        outfile,
        bundle: true,
        splitting: false,
        platform: "node",
        format: "esm",
        target: "node22",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        alias: getProtocolEsbuildAlias(repoRoot),
        external: ["electron", "ws", "@earendil-works/*", "fsevents"],
        logLevel: "silent"
      });
      assert.equal(res.errors.length, 0);
      return await import(pathToFileURL(outfile).href);
    })();
  }
  return await mainBundlePromise;
}

const {
  handlePiRpcEvent,
  mapSessionMessagesToChat,
  AgentNotificationDispatcher,
  HubDaemonBackend,
  HubDaemonClientError,
  PiRpcAdapter,
  ensureRuntimeOperation
} = await loadMainBundle();

function withMockApiDefaults(overrides) {
  return new Proxy(overrides, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (typeof prop === "string") {
        return async () => null;
      }
      return undefined;
    }
  });
}

async function loadRendererBundle() {
  if (!bundlePromise) {
    bundlePromise = (async () => {
      const outfile = path.join(cacheDir, "renderer-bundle.mjs");
      const zustandWrapperPlugin = {
        name: "zustand-initial-state-wrapper",
        setup(b) {
          b.onResolve({ filter: /^zustand$/ }, (args) => {
            if (args.namespace === "zustand-shim") {
              return { path: "zustand", external: true };
            }
            return {
              path: "zustand",
              namespace: "zustand-shim"
            };
          });
          b.onLoad({ filter: /.*/, namespace: "zustand-shim" }, () => ({
            contents: `
              import { create as realCreate } from "zustand";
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

      const res = await build({
        stdin: {
          contents: [
            'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
            'export { storeEpochs } from "./src/renderer/store/slices/types.ts";',
            'export { reduceAgentEvent } from "./src/renderer/store/slices/session/session-event-reducer.ts";',
            'export { mergeDiskHistoryWithStreamingTail, syncDesktopWindowScope } from "./src/renderer/store/slices/session/session-crud-actions.ts";',
            'export { resolveSessionTargetPermissionMode } from "./src/renderer/lib/permission-defaults.ts";',
            'export { deriveAgentActivity, setSessionTransientActivity, clearSessionTransientActivity, getSessionTransientActivity } from "./src/renderer/lib/agent-activity.ts";',
            'export { AgentActivityBar } from "./src/renderer/components/AgentActivityBar.tsx";',
            'export { createHttpBridgeClient, disposeDesktopClient } from "./src/renderer/lib/client.ts";'
          ].join("\n"),
          resolveDir: desktopRoot,
          loader: "ts"
        },
        outfile,
        bundle: true,
        splitting: false,
        platform: "browser",
        format: "esm",
        target: "es2022",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        external: [
          "react",
          "react/*",
          "react-dom",
          "react-dom/*",
          "lucide-react",
          "zustand",
          "zustand/*",
          "react-markdown",
          "remark-gfm",
          "shiki",
          "@tanstack/react-virtual"
        ],
        loader: { ".css": "empty" },
        plugins: [zustandWrapperPlugin],
        logLevel: "silent"
      });
      assert.equal(res.errors.length, 0);
      return await import(pathToFileURL(outfile).href);
    })();
  }
  return await bundlePromise;
}

test.after(() => {
  fs.rmSync(cacheDir, { recursive: true, force: true });
});

test("Item 1: resolveSessionTargetPermissionMode 按会话记住 zen 并遵循沙箱与组织策略约束", async () => {
  const { resolveSessionTargetPermissionMode } = await loadRendererBundle();

  assert.equal(
    resolveSessionTargetPermissionMode({
      sessionId: "s-zen",
      sessionPermissionMode: "zen",
      explicitSessionModes: new Map(),
      effectiveDefault: "default"
    }),
    "zen"
  );

  assert.equal(
    resolveSessionTargetPermissionMode({
      sessionId: "s-zen",
      sessionPermissionMode: "zen",
      explicitSessionModes: new Map(),
      effectiveDefault: "default",
      disallowedModes: new Set(["zen"])
    }),
    "default"
  );

  assert.equal(
    resolveSessionTargetPermissionMode({
      sessionId: "s-bypass",
      sessionPermissionMode: "bypass",
      explicitSessionModes: new Map(),
      effectiveDefault: "auto",
      sandboxed: false
    }),
    "auto"
  );

  assert.equal(
    resolveSessionTargetPermissionMode({
      sessionId: "s-bypass",
      sessionPermissionMode: "bypass",
      explicitSessionModes: new Map(),
      effectiveDefault: "default",
      sandboxed: true,
      allowBypassInSandbox: true
    }),
    "bypass"
  );
});

test("Item 2: Pi RPC event handler、RuntimeCoordinator、Reducer、Queue 与 ActivityBar 完整透传 willRetry/compaction/auto_retry", async () => {
  const {
    reduceAgentEvent,
    deriveAgentActivity,
    setSessionTransientActivity,
    clearSessionTransientActivity,
    getSessionTransientActivity,
    AgentActivityBar,
    useDesktopStore
  } = await loadRendererBundle();

  // 2a) handlePiRpcEvent 透传 willRetry + compaction/auto_retry 且 willRetry=true 不增加 agentEndCounter
  const emitted = [];
  const streamState = {
    isRunning: true,
    currentMessageId: null,
    lastAssistantMessageId: null,
    agentStartCounter: 1,
    agentEndCounter: 0,
    settledCounter: 0
  };
  const handlerCtx = {
    sessionId: "s-ev",
    streamState,
    activeTools: new Map(),
    toolMessageByCallId: new Map(),
    pendingApprovalDialogs: new Map(),
    stagedStructuredEvents: [],
    sessionApprovalRules: [],
    permissionMode: "default",
    isSandboxed: false,
    sendExtensionUiResponse: () => {},
    emit: (ev) => emitted.push(ev)
  };
  handlePiRpcEvent(handlerCtx, { type: "auto_compaction_start", reason: "threshold" });
  handlePiRpcEvent(handlerCtx, { type: "auto_compaction_end", reason: "threshold", willRetry: true });
  handlePiRpcEvent(handlerCtx, { type: "agent_end", willRetry: true });
  assert.equal(streamState.agentEndCounter, 0);
  handlePiRpcEvent(handlerCtx, {
    type: "auto_retry_start",
    attempt: 2,
    maxAttempts: 3,
    delayMs: 2000,
    errorMessage: "429 overloaded"
  });
  handlePiRpcEvent(handlerCtx, { type: "auto_retry_end", success: true, attempt: 2 });
  handlePiRpcEvent(handlerCtx, { type: "agent_end", willRetry: false });
  assert.equal(streamState.agentEndCounter, 1);
  assert.deepEqual(
    emitted.map((e) => e.type),
    ["compaction_start", "compaction_end", "agent_end", "auto_retry_start", "auto_retry_end", "agent_end"]
  );
  assert.equal(emitted[2].willRetry, true);
  assert.equal(emitted[5].willRetry, false);

  // 2b) ensureRuntimeOperation (runtime-coordinator) 遇到 agent_end({ willRetry: true }) 不 settle 运行态
  let backendListener = null;
  const fakeBackend = {
    kind: "pi-rpc",
    isAlive: () => true,
    onEvent: (fn) => {
      backendListener = fn;
      return () => {};
    },
    onExit: () => () => {},
    start: async () => {},
    stop: async () => {},
    getState: async () => ({ isRunning: false })
  };
  const rcCtx = {
    runtimes: new Map(),
    startingRuntimes: new Map(),
    startingEpochs: new Map(),
    stoppingRuntimes: new Map(),
    inMemorySessions: new Map(),
    sessionFiles: new Map(),
    authorizedSessionPaths: new Set(),
    sessionModels: new Map(),
    sessionThinkingLevels: new Map(),
    repoRoot,
    maxConcurrentRuntimes: 4,
    idleRuntimeTtlMs: 60_000,
    nowMs: () => Date.now(),
    isSandboxed: () => false,
    isDisposed: () => false,
    createBackendForSession: async () => fakeBackend,
    emit: () => {}
  };
  const rt = await ensureRuntimeOperation(rcCtx, {
    sessionId: "s-rc",
    cwd: process.cwd(),
    backendKind: "pi-rpc",
    permissionMode: "default",
    executionEnv: "local",
    connectorPolicySignature: "c",
    connectorPoliciesJson: "{}",
    projectEnvSignature: "p",
    projectEnv: {},
    proxySignature: "px",
    proxyConfig: { mode: "system" },
    browserConfigSignature: "b",
    browserConfigJson: "{}",
    runtimeConfigSignature: "r"
  });
  backendListener({ type: "status", sessionId: "s-rc", isRunning: true });
  assert.equal(rt.isRunning, true);
  backendListener({ type: "agent_end", sessionId: "s-rc", willRetry: true });
  assert.equal(rt.isRunning, true, "willRetry: true must not settle RuntimeCoordinator");
  backendListener({ type: "agent_end", sessionId: "s-rc", willRetry: false });
  assert.equal(rt.isRunning, false, "terminal agent_end must settle RuntimeCoordinator");

  // 2c) reduceAgentEvent + ActivityBar 展示压缩与自动重试状态，且 willRetry: true 不 settle 消息、不出队
  const baseState = {
    ...useDesktopStore.getInitialState(),
    activeSessionId: "s-ui",
    sessions: [
      {
        id: "s-ui",
        path: "/tmp/s-ui.jsonl",
        cwd: "/tmp",
        name: "UI",
        createdAt: "2026-12-15T00:00:00Z",
        updatedAt: "2026-12-15T00:00:00Z",
        messageCount: 1,
        isRunning: true
      }
    ],
    streamingSessionIds: ["s-ui"],
    messagesBySession: {
      "s-ui": [{ id: "m1", role: "assistant", text: "draft", streaming: true, timestamp: 100 }]
    }
  };
  const afterWillRetry = reduceAgentEvent(baseState, {
    type: "agent_end",
    sessionId: "s-ui",
    willRetry: true
  });
  assert.equal(afterWillRetry.sessions[0].isRunning, true);
  assert.deepEqual(afterWillRetry.streamingSessionIds, ["s-ui"]);
  assert.equal(afterWillRetry.messagesBySession["s-ui"][0].streaming, true);

  // 活动条双语文案渲染
  const compactZh = deriveAgentActivity({
    isRunning: true,
    messages: [],
    locale: "zh",
    transientActivity: { kind: "compacting", reason: "threshold", startedAt: 100 }
  });
  assert.equal(compactZh?.phase, "compacting");
  assert.match(compactZh?.label ?? "", /正在压缩上下文/);

  const retryEn = deriveAgentActivity({
    isRunning: true,
    messages: [],
    locale: "en",
    transientActivity: {
      kind: "retrying",
      attempt: 2,
      maxAttempts: 3,
      delayMs: 1500,
      errorMessage: "429 rate limit",
      startedAt: 100
    }
  });
  assert.equal(retryEn?.phase, "retrying");
  assert.match(retryEn?.label ?? "", /Auto-retrying \(attempt 2\/3\)/);
  assert.match(retryEn?.detail ?? "", /1\.5s/);
  assert.match(retryEn?.detail ?? "", /429 rate limit/);

  setSessionTransientActivity("s-bar", { kind: "compacting", reason: "overflow", startedAt: Date.now() });
  const barHtml = renderToStaticMarkup(
    React.createElement(AgentActivityBar, {
      isRunning: true,
      messages: [],
      locale: "zh",
      widthClass: "max-w-3xl",
      onAbort: () => {},
      sessionId: "s-bar"
    })
  );
  assert.match(barHtml, /上下文超限，正在压缩并恢复/);
  clearSessionTransientActivity("s-bar");
  assert.equal(getSessionTransientActivity("s-bar"), null);

  // 2d) Store handleAgentEvent: willRetry: true 不触发 flushNextQueuedPrompt，终态 agent_end 才触发
  const origFlush = useDesktopStore.getState().flushNextQueuedPrompt;
  let flushCalls = 0;
  useDesktopStore.setState({
    ...baseState,
    queuedPromptsBySession: {
      "s-ui": [{ id: "q1", text: "next task", createdAt: 100, cwd: "/tmp" }]
    },
    queueHolds: {},
    flushNextQueuedPrompt: async () => {
      flushCalls += 1;
    }
  });
  try {
    useDesktopStore.getState().handleAgentEvent({ type: "error", sessionId: "s-ui", message: "429 retryable" });
    assert.equal(useDesktopStore.getState().queueHolds["s-ui"], "failed");
    useDesktopStore.getState().handleAgentEvent({ type: "agent_end", sessionId: "s-ui", willRetry: true });
    useDesktopStore.getState().handleAgentEvent({
      type: "auto_retry_start",
      sessionId: "s-ui",
      attempt: 1,
      maxAttempts: 3,
      delayMs: 1000,
      errorMessage: "429 retryable"
    });
    await Promise.resolve();
    assert.equal(flushCalls, 0, "willRetry: true must NEVER trigger flushNextQueuedPrompt");
    assert.equal(useDesktopStore.getState().queueHolds["s-ui"], undefined, "transient failed hold clears on retry");
    assert.equal(getSessionTransientActivity("s-ui")?.kind, "retrying");

    useDesktopStore.getState().handleAgentEvent({ type: "auto_retry_end", sessionId: "s-ui", success: true, attempt: 1 });
    assert.equal(getSessionTransientActivity("s-ui"), null);
    useDesktopStore.getState().handleAgentEvent({ type: "agent_end", sessionId: "s-ui", willRetry: false });
    await Promise.resolve();
    assert.equal(flushCalls, 1, "terminal agent_end should flush next queued prompt");
  } finally {
    useDesktopStore.setState({ flushNextQueuedPrompt: origFlush });
    clearSessionTransientActivity("s-ui");
  }
});

test("Item 3: 主进程 AgentNotificationDispatcher 与渲染进程通知严格去重（重试瞬态不报失败、致命错误不报已完成）", async () => {
  // 3a) 主进程 AgentNotificationDispatcher
  const delivered = [];
  const dispatch = async (payload) => {
    delivered.push(payload);
    return { delivered: true, channels: { native: true, flash: false, webhook: false, ntfy: false, telegram: false }, errors: [] };
  };
  const dispatcher = new AgentNotificationDispatcher({ errorDeferMs: 25 });

  try {
    // 场景 A：瞬态可重试错误 -> auto_retry 成功 -> 最终完成 => 0 次 agentError + 1 次 agentCompleted
    await dispatcher.handleEvent({ type: "status", sessionId: "n1", isRunning: true }, dispatch);
    await dispatcher.handleEvent({ type: "error", sessionId: "n1", message: "HTTP 429" }, dispatch);
    await dispatcher.handleEvent({ type: "agent_end", sessionId: "n1", willRetry: true }, dispatch);
    await dispatcher.handleEvent({ type: "auto_retry_start", sessionId: "n1", attempt: 1, maxAttempts: 3 }, dispatch);
    await dispatcher.handleEvent({ type: "auto_retry_end", sessionId: "n1", success: true, attempt: 1 }, dispatch);
    await dispatcher.handleEvent({ type: "agent_end", sessionId: "n1", willRetry: false }, dispatch);
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(
      delivered.map((d) => d.event),
      ["agentCompleted"]
    );

    // 场景 B：致命错误后紧跟 agent_end => 仅 1 次 agentError，0 次 agentCompleted
    delivered.length = 0;
    await dispatcher.handleEvent({ type: "status", sessionId: "n2", isRunning: true }, dispatch);
    await dispatcher.handleEvent({ type: "error", sessionId: "n2", message: "Invalid API key" }, dispatch);
    await dispatcher.handleEvent({ type: "agent_end", sessionId: "n2", willRetry: false }, dispatch);
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(
      delivered.map((d) => d.event),
      ["agentError"]
    );

    // 场景 C：重试耗尽（message_end error -> agent_end(false) -> auto_retry_end(false)）=> 仅 1 次 agentError，0 次 agentCompleted
    delivered.length = 0;
    await dispatcher.handleEvent({ type: "status", sessionId: "n3", isRunning: true }, dispatch);
    await dispatcher.handleEvent({ type: "error", sessionId: "n3", message: "503" }, dispatch);
    await dispatcher.handleEvent({ type: "agent_end", sessionId: "n3", willRetry: true }, dispatch);
    await dispatcher.handleEvent({ type: "auto_retry_start", sessionId: "n3", attempt: 1, maxAttempts: 1 }, dispatch);
    await dispatcher.handleEvent({ type: "error", sessionId: "n3", message: "503 final" }, dispatch);
    await dispatcher.handleEvent({ type: "agent_end", sessionId: "n3", willRetry: false }, dispatch);
    await dispatcher.handleEvent({ type: "auto_retry_end", sessionId: "n3", success: false, attempt: 1, errorMessage: "503 final" }, dispatch);
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(
      delivered.map((d) => d.event),
      ["agentError"]
    );

    // 场景 D：中止 => 0 次 agentError、0 次 agentCompleted
    delivered.length = 0;
    await dispatcher.handleEvent({ type: "status", sessionId: "n4", isRunning: true }, dispatch);
    await dispatcher.handleEvent({ type: "message_end", sessionId: "n4", messageId: "m4", aborted: true }, dispatch);
    await dispatcher.handleEvent({ type: "agent_end", sessionId: "n4", willRetry: false }, dispatch);
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(delivered, []);
  } finally {
    dispatcher.dispose();
  }

  // 3b) 渲染进程 notifyEventIfNeeded（Web Bridge 浏览器通知去重）
  const { useDesktopStore } = await loadRendererBundle();
  const browserNotices = [];
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  function MockNotification(title, opts) {
    browserNotices.push({ title, body: opts?.body });
  }
  MockNotification.permission = "granted";
  globalThis.window = { Notification: MockNotification };
  globalThis.document = { hasFocus: () => false, visibilityState: "hidden" };
  useDesktopStore.setState({
    settings: {
      ...useDesktopStore.getInitialState().settings,
      notifications: {
        ...useDesktopStore.getInitialState().settings.notifications,
        enabled: true,
        nativeBanner: true,
        soundEnabled: false,
        onlyWhenUnfocused: false,
        flashTaskbar: false,
        events: { agentCompleted: true, approvalRequested: true, agentError: true, scheduleCompleted: true }
      }
    }
  });
  try {
    // 致命错误 + agent_end：只弹一次失败，绝不弹已完成
    useDesktopStore.getState().handleAgentEvent({ type: "status", sessionId: "rn1", isRunning: true });
    useDesktopStore.getState().handleAgentEvent({ type: "error", sessionId: "rn1", message: "boom" });
    useDesktopStore.getState().handleAgentEvent({ type: "agent_end", sessionId: "rn1", willRetry: false });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(browserNotices.length, 1);
    assert.match(browserNotices[0].title, /执行失败/);

    // 瞬态重试恢复：不弹失败，只弹一次已完成
    browserNotices.length = 0;
    useDesktopStore.getState().handleAgentEvent({ type: "status", sessionId: "rn2", isRunning: true });
    useDesktopStore.getState().handleAgentEvent({ type: "error", sessionId: "rn2", message: "429" });
    useDesktopStore.getState().handleAgentEvent({ type: "agent_end", sessionId: "rn2", willRetry: true });
    useDesktopStore.getState().handleAgentEvent({ type: "auto_retry_start", sessionId: "rn2", attempt: 1, maxAttempts: 2 });
    useDesktopStore.getState().handleAgentEvent({ type: "auto_retry_end", sessionId: "rn2", success: true, attempt: 1 });
    useDesktopStore.getState().handleAgentEvent({ type: "agent_end", sessionId: "rn2", willRetry: false });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(browserNotices.length, 1);
    assert.match(browserNotices[0].title, /任务已完成/);
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});

test("Item 5: windowSetScope 在主窗口清 scope，在子窗口随 selectSession/createSession/openSessionInSplit/deleteSession/switchWorkspace 同步更新", async () => {
  const { syncDesktopWindowScope, useDesktopStore, storeEpochs } = await loadRendererBundle();

  // 5a) 主窗口：清除遗留深链绑定
  const primaryCalls = [];
  const prevWin = globalThis.window;
  globalThis.window = { location: { search: "" } };
  try {
    syncDesktopWindowScope(
      {
        isElectron: true,
        windowSetScope: async (scope) => {
          primaryCalls.push(scope);
          return { windowId: "main", isPrimary: true, ...scope };
        }
      },
      { sessionId: "s-2", projectRoot: "/repo-a" }
    );
    await Promise.resolve();
    assert.deepEqual(primaryCalls, [{ sessionId: "", projectRoot: "" }]);

    // 5b) 子窗口（?session=s-1&project=/repo-a, isPrimary=false）：全生命周期同步 scope
    const childCalls = [];
    const childApi = withMockApiDefaults({
      isElectron: true,
      windowSetScope: async (scope) => {
        childCalls.push(scope);
        return { windowId: "child-1", isPrimary: false, ...scope };
      },
      sessionsRead: async ({ sessionPath }) => ({
        session: {
          id: sessionPath.includes("s-2") ? "s-2" : "s-1",
          path: sessionPath,
          cwd: "/repo-a",
          name: "S",
          createdAt: "2026-12-15T00:00:00Z",
          updatedAt: "2026-12-15T00:00:00Z",
          messageCount: 0,
          isRunning: false,
          permissionMode: "default"
        },
        messages: []
      }),
      sessionsCreate: async ({ cwd, permissionMode }) => ({
        session: {
          id: "s-created",
          path: "/repo-a/s-created.jsonl",
          cwd,
          name: "New",
          createdAt: "2026-12-15T00:00:00Z",
          updatedAt: "2026-12-15T00:00:00Z",
          messageCount: 0,
          isRunning: false,
          permissionMode: permissionMode ?? "default"
        },
        messages: []
      }),
      sessionsDelete: async ({ sessionIds }) => ({ deletedIds: sessionIds, errors: [] }),
      sessionMetaUpdate: async () => ({}),
      projectsList: async () => [
        { path: "/repo-a", name: "a", exists: true },
        { path: "/repo-b", name: "b", exists: true }
      ],
      switchWorkspace: async () => ({ ok: true }),
      projectConfigGet: async () => null,
      modelsList: async () => [],
      sessionsList: async () => [],
      gitStatus: async () => ({ isGitRepo: false, branch: "", dirty: false, files: [] }),
      fsTree: async () => ({ root: "/repo-b", entries: [] }),
      scheduledList: async () => [],
      harnessSnapshot: async () => null,
      approvalsList: async () => [],
      commandsList: async () => [],
      previewState: async () => null
    });
    globalThis.window = {
      equaxis: childApi,
      location: { search: "?session=s-1&project=%2Frepo-a" },
      addEventListener: () => {}
    };
    storeEpochs.workspace += 1;
    storeEpochs.sessionSelect += 1;
    useDesktopStore.setState({
      ...useDesktopStore.getInitialState(),
      cwd: "/repo-a",
      activeSessionId: "s-1",
      activeSessionPath: "/repo-a/s-1.jsonl",
      registeredProjects: [
        { path: "/repo-a", name: "a", exists: true },
        { path: "/repo-b", name: "b", exists: true }
      ],
      sessions: [
        {
          id: "s-1",
          path: "/repo-a/s-1.jsonl",
          cwd: "/repo-a",
          name: "S1",
          createdAt: "2026-12-15T00:00:00Z",
          updatedAt: "2026-12-15T00:00:00Z",
          messageCount: 0,
          isRunning: false
        },
        {
          id: "s-2",
          path: "/repo-a/s-2.jsonl",
          cwd: "/repo-a",
          name: "S2",
          createdAt: "2026-12-15T00:00:00Z",
          updatedAt: "2026-12-15T00:00:00Z",
          messageCount: 0,
          isRunning: false
        }
      ]
    });

    await useDesktopStore.getState().selectSession(useDesktopStore.getState().sessions[1]);
    assert.deepEqual(childCalls.at(-1), { sessionId: "s-2", projectRoot: "/repo-a" });

    await useDesktopStore.getState().openSessionInSplit(useDesktopStore.getState().sessions[0]);
    assert.deepEqual(childCalls.at(-1), { sessionId: "", projectRoot: "/repo-a" });

    await useDesktopStore.getState().createSession();
    assert.deepEqual(childCalls.at(-1), { sessionId: "s-created", projectRoot: "/repo-a" });

    await useDesktopStore.getState().deleteSession("s-created");
    assert.deepEqual(childCalls.at(-1), { sessionId: "", projectRoot: "/repo-a" });

    await useDesktopStore.getState().switchWorkspace("/repo-b");
    assert.deepEqual(childCalls.at(-1), { sessionId: "", projectRoot: "/repo-b" });
  } finally {
    globalThis.window = prevWin;
  }
});

test("Item 6: LRU 合并、ws-reconnected 同步空闲与完整历史、Hub cursorRewound/gap/404 审批及 WS 客户端重连游标回卷/补拉失败兜底", async () => {
  const {
    mergeDiskHistoryWithStreamingTail,
    createHttpBridgeClient,
    disposeDesktopClient
  } = await loadRendererBundle();

  // 6a) LRU 驱逐后仅剩 1 条流式消息，合并磁盘历史且不丢失历史、不重复气泡
  const diskHist = [
    { id: "h1", entryId: "e1", role: "user", text: "turn 1", timestamp: 1 },
    { id: "h2", entryId: "e2", role: "assistant", text: "answer 1", timestamp: 2 },
    { id: "h3", entryId: "e3", role: "user", text: "turn 2", timestamp: 3 }
  ];
  const liveOnly = [{ id: "live-1", role: "assistant", text: "streaming turn 2", streaming: true, timestamp: 4 }];
  const mergedEvicted = mergeDiskHistoryWithStreamingTail(diskHist, liveOnly);
  assert.equal(mergedEvicted.length, 4);
  assert.deepEqual(
    mergedEvicted.map((m) => m.id),
    ["h1", "h2", "h3", "live-1"]
  );

  // 未被驱逐且内存已有完整历史时，保留内存实时流式气泡不重复
  const fullMemory = [
    { id: "u1", role: "user", text: "turn 1", timestamp: 1 },
    { id: "live-a1", role: "assistant", text: "live partial", streaming: true, timestamp: 2 }
  ];
  const mergedNonEvicted = mergeDiskHistoryWithStreamingTail(diskHist.slice(0, 2), fullMemory);
  assert.equal(mergedNonEvicted.length, 2);
  assert.equal(mergedNonEvicted[1].id, "live-a1");

  // 6b) HubDaemonBackend: cursorRewound 复位为 0 不被 page.latestCursor 覆盖，gap 跳过旧历史，resolveApprovalDialog 404 广播 cancelled
  let pollCall = 0;
  let gapDetectedCount = 0;
  const backendEvents = [];
  const mockHubClient = {
    async attach() {
      return { ok: true };
    },
    async detach() {
      return { ok: true };
    },
    async ensureSession() {
      return {
        session: { sessionId: "hub-g1", status: "running", isRunning: true, lastCursor: 5, pendingApprovals: [] },
        lastCursor: 5
      };
    },
    async getEvents({ since }) {
      pollCall += 1;
      if (pollCall === 1) {
        assert.equal(since, 5);
        return {
          sessionId: "hub-g1",
          since: 5,
          latestCursor: 3,
          oldestCursor: 1,
          gap: false,
          cursorRewound: true,
          events: [{ cursor: 3, type: "text_delta", messageId: "m1", delta: "skip-rewound-poll" }]
        };
      }
      if (pollCall === 2) {
        assert.equal(since, 0, "cursorRewound must keep lastCursor=0 for next replay instead of overwriting with page.latestCursor");
        return {
          sessionId: "hub-g1",
          since: 0,
          latestCursor: 2,
          oldestCursor: 1,
          gap: false,
          events: [
            { cursor: 1, type: "compaction_start", reason: "threshold" },
            { cursor: 2, type: "auto_retry_start", attempt: 1, maxAttempts: 2 }
          ]
        };
      }
      if (pollCall === 3) {
        assert.equal(since, 2);
        return {
          sessionId: "hub-g1",
          since: 2,
          latestCursor: 20,
          oldestCursor: 10,
          gap: true,
          events: [{ cursor: 10, type: "text_delta", messageId: "old", delta: "must-not-overwrite-snapshot" }]
        };
      }
      assert.equal(since, 20, "after gap, subsequent polls must start from latestCursor=20");
      return {
        sessionId: "hub-g1",
        since: 20,
        latestCursor: 20,
        oldestCursor: 10,
        gap: false,
        events: []
      };
    },
    async listSessions() {
      return [{ sessionId: "hub-g1", status: "running", isRunning: true, pendingApprovals: [] }];
    },
    async resolveApproval() {
      throw new HubDaemonClientError("Approval not found", 404, "EAPPROVALNOTFOUND");
    }
  };
  const hubBackend = new HubDaemonBackend({
    client: mockHubClient,
    pollIntervalMs: 60_000,
    initialCursor: 5,
    onGapDetected: () => {
      gapDetectedCount += 1;
    }
  });
  hubBackend.onEvent((ev) => backendEvents.push(ev));
  await hubBackend.start({ sessionId: "hub-g1", cwd: "/tmp", permissionMode: "default" });
  await hubBackend.pollOnce(); // cursorRewound -> reset to 0
  await hubBackend.pollOnce(); // replays from 0 -> receives compaction_start & auto_retry_start
  await hubBackend.pollOnce(); // gap -> advances to 20 without replaying stale cursor 10
  assert.equal(hubBackend.getLastCursor(), 20);
  assert.equal(gapDetectedCount, 2);
  assert.ok(backendEvents.some((e) => e.type === "compaction_start" && e.reason === "threshold"));
  assert.ok(backendEvents.some((e) => e.type === "auto_retry_start" && e.attempt === 1));
  assert.equal(
    backendEvents.some((e) => e.type === "text_delta" && e.delta === "must-not-overwrite-snapshot"),
    false
  );

  // resolveApprovalDialog 404 应保留 hadLocal 判断并广播 approval_resolved(cancelled)
  hubBackend.pendingApprovals.set("ap-404", {
    id: "ap-404",
    sessionId: "hub-g1",
    toolName: "bash",
    risk: "high",
    reason: "test",
    summary: "rm",
    createdAt: Date.now()
  });
  const ok404 = hubBackend.resolveApprovalDialog("ap-404", "approve");
  assert.equal(ok404, true);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(
    backendEvents.some((e) => e.type === "approval_resolved" && e.id === "ap-404" && e.outcome === "cancelled")
  );
  await hubBackend.stop({ terminateRemote: false });

  // 6c) WebSocketEventBus：Bridge 重启游标回卷重置 & deltaRecovery 失败触发 cursor_gap 兜底
  const prevWin = globalThis.window;
  const prevWs = globalThis.WebSocket;
  const prevFetch = globalThis.fetch;
  const sockets = [];
  const wsReconnectEvents = [];
  class FakeWS {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = FakeWS.OPEN;
      this.sent = [];
      sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close() {
      this.readyState = FakeWS.CLOSED;
    }
  }
  globalThis.WebSocket = FakeWS;
  globalThis.fetch = async () => {
    throw new Error("delta endpoint down");
  };
  globalThis.window = {
    location: { protocol: "http:", host: "127.0.0.1:41234" },
    setTimeout,
    clearTimeout,
    dispatchEvent: (ev) => wsReconnectEvents.push(ev.detail ?? ev)
  };
  try {
    const client = createHttpBridgeClient();
    const got = [];
    client.onAgentEvent((ev) => got.push(ev));
    await Promise.resolve();
    const ws1 = sockets[0];
    // 收到 cursor 1..5
    for (let c = 1; c <= 5; c += 1) {
      ws1.onmessage({ data: JSON.stringify({ event: "agent.event", payload: { type: "text_delta", sessionId: "ws1", messageId: "m", delta: `c${c}`, cursor: c } }) });
    }
    assert.equal(got.length, 5);

    // 触发跳号 5 -> 8 且 /api/events/delta 失败：应兜底触发 equaxis:ws-reconnected 且不把 cursor 8 锁死在缓冲中
    ws1.onmessage({ data: JSON.stringify({ event: "agent.event", payload: { type: "text_delta", sessionId: "ws1", messageId: "m", delta: "c8", cursor: 8 } }) });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(wsReconnectEvents.some((d) => d?.cursorGap === true && d?.recoveryFailed === true));
    assert.ok(got.some((e) => e.cursor === 8), "buffered event must be drained when delta recovery fails");

    // 断线重连后 Bridge 重启，游标回卷到 1（< 8）：不得丢弃 cursor 1、2，并触发 cursorRewound 同步
    ws1.onclose();
    await new Promise((r) => setTimeout(r, 450));
    const ws2 = sockets[1];
    assert.ok(ws2, "should reconnect");
    await Promise.resolve();
    wsReconnectEvents.length = 0;
    ws2.onmessage({ data: JSON.stringify({ event: "agent.event", payload: { type: "text_delta", sessionId: "ws1", messageId: "m", delta: "restarted-1", cursor: 1 } }) });
    ws2.onmessage({ data: JSON.stringify({ event: "agent.event", payload: { type: "text_delta", sessionId: "ws1", messageId: "m", delta: "restarted-2", cursor: 2 } }) });
    assert.ok(wsReconnectEvents.some((d) => d?.cursorRewound === true));
    assert.ok(got.some((e) => e.delta === "restarted-1"));
    assert.ok(got.some((e) => e.delta === "restarted-2"));
  } finally {
    disposeDesktopClient();
    globalThis.window = prevWin;
    globalThis.WebSocket = prevWs;
    globalThis.fetch = prevFetch;
  }
});

test("Item 6d: equaxis:ws-reconnected 同步 detail.session.isRunning 与 streamingSessionIds 并允许空闲完整历史覆盖残片", async () => {
  const { useDesktopStore } = await loadRendererBundle();
  const prevWin = globalThis.window;
  const listeners = new Map();

  const mockApi = withMockApiDefaults({
    getBootstrap: async () => ({ defaultCwd: "/proj", recentWorkspaces: ["/proj"], sandboxed: false }),
    modelsList: async () => [],
    sessionMetaList: async () => ({}),
    sshHostsList: async () => [],
    settingsGet: async () => null,
    projectsList: async () => [{ path: "/proj", name: "proj", exists: true }],
    projectConfigGet: async () => null,
    sessionsList: async () => [
      {
        id: "s-rec",
        path: "/proj/s-rec.jsonl",
        cwd: "/proj",
        name: "Rec",
        createdAt: "2026-12-15T00:00:00Z",
        updatedAt: "2026-12-15T01:00:00Z",
        messageCount: 2,
        isRunning: false
      }
    ],
    gitStatus: async () => ({ isGitRepo: false, branch: "", dirty: false, files: [] }),
    fsTree: async () => ({ root: "/proj", entries: [] }),
    scheduledList: async () => [],
    harnessSnapshot: async () => null,
    approvalsList: async () => [],
    commandsList: async () => [],
    previewState: async () => null,
    onAgentEvent: () => () => {},
    onPreviewEvent: () => () => {},
    sessionsRead: async () => ({
      session: {
        id: "s-rec",
        path: "/proj/s-rec.jsonl",
        cwd: "/proj",
        name: "Rec",
        createdAt: "2026-12-15T00:00:00Z",
        updatedAt: "2026-12-15T01:00:00Z",
        messageCount: 2,
        isRunning: false
      },
      messages: [
        { id: "h1", role: "user", text: "hi", timestamp: 1 },
        { id: "h2", role: "assistant", text: "full completed answer from disk", streaming: false, timestamp: 2 }
      ]
    })
  });
  globalThis.window = {
    equaxis: mockApi,
    location: { search: "" },
    addEventListener: (name, fn) => listeners.set(name, fn),
    matchMedia: () => ({ addEventListener: () => {} })
  };

  try {
    // 导入全新 store 以绑定 listeners
    const freshPath = path.join(cacheDir, "renderer-bundle-wsrec.mjs");
    fs.copyFileSync(path.join(cacheDir, "renderer-bundle.mjs"), freshPath);
    const { useDesktopStore: freshStore } = await import(pathToFileURL(freshPath).href);
    await freshStore.getState().initDesktop();
    freshStore.setState({
      cwd: "/proj",
      activeSessionId: "s-rec",
      activeSessionPath: "/proj/s-rec.jsonl",
      sessions: [
        {
          id: "s-rec",
          path: "/proj/s-rec.jsonl",
          cwd: "/proj",
          name: "Rec",
          createdAt: "2026-12-15T00:00:00Z",
          updatedAt: "2026-12-15T00:00:00Z",
          messageCount: 1,
          isRunning: true
        }
      ],
      streamingSessionIds: ["s-rec"],
      messagesBySession: {
        "s-rec": [{ id: "partial-1", role: "assistant", text: "cut off...", streaming: true, timestamp: 1 }]
      }
    });

    const onReconnect = listeners.get("equaxis:ws-reconnected");
    assert.equal(typeof onReconnect, "function");
    onReconnect();
    await new Promise((r) => setTimeout(r, 30));

    const st = freshStore.getState();
    assert.equal(st.sessions.find((s) => s.id === "s-rec")?.isRunning, false);
    assert.deepEqual(st.streamingSessionIds, []);
    assert.equal(st.messagesBySession["s-rec"].length, 2);
    assert.equal(st.messagesBySession["s-rec"][1].text, "full completed answer from disk");
    assert.ok(useDesktopStore);
  } finally {
    globalThis.window = prevWin;
  }
});

test("Item 7: fetchVisibleApprovals 校验单调请求版本号与 activeSessionId，防止同项目切会话串审批或旧响应复活已决审批", async () => {
  const { useDesktopStore } = await loadRendererBundle();
  const prevWin = globalThis.window;

  let resolveFirstList;
  let listCalls = 0;
  const firstListGate = new Promise((r) => {
    resolveFirstList = r;
  });

  const mockApi = {
    approvalsList: async () => {
      listCalls += 1;
      if (listCalls === 1) {
        return await firstListGate;
      }
      return [];
    }
  };
  globalThis.window = { equaxis: mockApi, location: { search: "" } };

  try {
    useDesktopStore.setState({
      ...useDesktopStore.getInitialState(),
      cwd: "/same-proj",
      activeSessionId: "s-1",
      splitSessionId: null,
      approvals: [],
      sessions: [
        {
          id: "s-1",
          path: "/same-proj/s-1.jsonl",
          cwd: "/same-proj",
          name: "S1",
          createdAt: "2026-12-15T00:00:00Z",
          updatedAt: "2026-12-15T00:00:00Z",
          messageCount: 0,
          isRunning: true
        },
        {
          id: "s-2",
          path: "/same-proj/s-2.jsonl",
          cwd: "/same-proj",
          name: "S2",
          createdAt: "2026-12-15T00:00:00Z",
          updatedAt: "2026-12-15T00:00:00Z",
          messageCount: 0,
          isRunning: false
        }
      ]
    });

    // 1) s-1 收到审批请求，发起缓慢的 approvalsList #1；随后立即切到同项目的 s-2
    useDesktopStore.getState().handleAgentEvent({
      type: "approval_requested",
      sessionId: "s-1",
      approval: {
        id: "ap-stale",
        sessionId: "s-1",
        toolName: "bash",
        risk: "high",
        reason: "rm",
        summary: "rm -rf tmp",
        createdAt: Date.now()
      }
    });
    // 同项目切会话到 s-2（cwd 不变，activeSessionId 变为 s-2）
    useDesktopStore.setState({ activeSessionId: "s-2", approvals: [] });
    resolveFirstList([
      {
        id: "ap-stale",
        sessionId: "s-1",
        toolName: "bash",
        risk: "high",
        reason: "rm",
        summary: "rm -rf tmp",
        createdAt: Date.now()
      }
    ]);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(
      useDesktopStore.getState().approvals,
      [],
      "stale approvalsList from s-1 must not bleed into s-2 in the same project"
    );

    // 2) 未切会话但已收到 approval_resolved，旧的 approvalsList 晚到不得复活已决审批
    let resolveSlowPreResolve;
    const slowPreResolveGate = new Promise((r) => {
      resolveSlowPreResolve = r;
    });
    let callPhase = 0;
    mockApi.approvalsList = async () => {
      callPhase += 1;
      if (callPhase === 1) return await slowPreResolveGate;
      return [];
    };
    useDesktopStore.setState({ activeSessionId: "s-1", approvals: [] });
    useDesktopStore.getState().handleAgentEvent({
      type: "approval_requested",
      sessionId: "s-1",
      approval: {
        id: "ap-resurrect",
        sessionId: "s-1",
        toolName: "bash",
        risk: "high",
        reason: "test",
        summary: "cmd",
        createdAt: Date.now()
      }
    });
    useDesktopStore.getState().handleAgentEvent({
      type: "approval_resolved",
      sessionId: "s-1",
      id: "ap-resurrect",
      decision: "approve"
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(useDesktopStore.getState().approvals, []);

    resolveSlowPreResolve([
      {
        id: "ap-resurrect",
        sessionId: "s-1",
        toolName: "bash",
        risk: "high",
        reason: "test",
        summary: "cmd",
        createdAt: Date.now()
      }
    ]);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(
      useDesktopStore.getState().approvals,
      [],
      "older approvalsList response must not resurrect an already resolved approval"
    );
  } finally {
    globalThis.window = prevWin;
  }
});

test("Item 8: mapSessionMessagesToChat 回放保留部分输出后的报错信息，不丢弃错误态", () => {
  const mappedPartialError = mapSessionMessagesToChat([
    {
      entryId: "e-partial",
      timestamp: 1000,
      role: "assistant",
      stopReason: "error",
      errorMessage: "Stream disconnected mid-response",
      content: [{ type: "text", text: "Here is the first half of my analysis..." }]
    }
  ]);
  assert.equal(mappedPartialError.length, 2);
  assert.equal(mappedPartialError[0].role, "assistant");
  assert.equal(mappedPartialError[0].text, "Here is the first half of my analysis...");
  assert.equal(mappedPartialError[0].errorMessage, "Stream disconnected mid-response");
  assert.equal(mappedPartialError[1].role, "system");
  assert.match(mappedPartialError[1].text, /Stream disconnected mid-response/);

  const mappedEmptyError = mapSessionMessagesToChat([
    {
      entryId: "e-empty",
      timestamp: 2000,
      role: "assistant",
      stopReason: "error",
      errorMessage: "401 Unauthorized",
      content: []
    }
  ]);
  assert.equal(mappedEmptyError.length, 1);
  assert.equal(mappedEmptyError[0].role, "assistant");
  assert.match(mappedEmptyError[0].text, /401 Unauthorized/);
  assert.equal(mappedEmptyError[0].errorMessage, "401 Unauthorized");
});

test("Wave 1 #80 (Desktop): P0-5 setMode 原子性、P1-3 handleStreamStall/turnHadTools、P1-4 并发 steer/followUp/晚到 agent_settled、P1-5 冷启动模型校正", async (t) => {
  const makeProc = () => {
    const listeners = new Map();
    const proc = {
      pid: undefined,
      exitCode: null,
      signalCode: null,
      stdin: { writable: true, destroyed: false, write() {}, destroy() { this.destroyed = true; this.writable = false; } },
      stdout: { destroy() {} },
      stderr: { destroy() {} },
      once(ev, fn) {
        const list = listeners.get(ev) ?? [];
        list.push(fn);
        listeners.set(ev, list);
      },
      emitClose() {
        proc.exitCode = 0;
        for (const fn of listeners.get("close") ?? []) fn();
        listeners.delete("close");
      }
    };
    return proc;
  };

  // 1) P0-5 setMode: 运行中或策略拒绝绝不篡改本地 permissionMode；合法切换才更新
  {
    let emitRaw = null;
    const rpc = {
      process: makeProc(),
      onEvent(fn) { emitRaw = fn; return () => { emitRaw = null; }; },
      getStderr: () => "",
      async start() {},
      async stop() {},
      async getState() { return { isStreaming: false }; },
      async getCommands() { return [{ name: "mode" }]; },
      async prompt(msg) {
        if (msg === "/mode zen") {
          emitRaw?.({
            type: "extension_ui_request",
            id: "u1",
            method: "setStatus",
            statusKey: "equaxis.mode_result",
            statusText: JSON.stringify({ ok: false, requestedMode: "zen", mode: "default", reason: "disableZen=true" })
          });
          return "handled";
        }
        if (msg === "/mode plan") {
          emitRaw?.({
            type: "extension_ui_request",
            id: "u2",
            method: "setStatus",
            statusKey: "equaxis.mode_result",
            statusText: JSON.stringify({ ok: true, requestedMode: "plan", mode: "plan" })
          });
          return "handled";
        }
        emitRaw?.({ type: "agent_start" });
        return "started";
      }
    };
    const adapter = new PiRpcAdapter({ repoRoot, loadPiModule: async () => ({ RpcClient: function () { return rpc; } }) });
    t.after(() => adapter.stop());
    await adapter.start({ sessionId: "p05-adp", cwd: process.cwd(), permissionMode: "default" });

    assert.equal(await adapter.setMode("zen"), false);
    assert.equal((await adapter.getState()).permissionMode, "default");

    await adapter.prompt({ message: "run" });
    assert.equal(await adapter.setMode("plan"), false, "setMode while running must fail without mutating local permissionMode");
    assert.equal((await adapter.getState()).permissionMode, "default");

    emitRaw?.({ type: "agent_end" });
    emitRaw?.({ type: "agent_settled" });
    assert.equal(await adapter.setMode("plan"), true);
    assert.equal((await adapter.getState()).permissionMode, "plan");
  }

  // 2) P1-3 handleStreamStall: abortEpoch 防手动停止后复活重试 + 超时回收进程 + followUp 不清 turnHadTools
  {
    let emitRaw = null;
    let releaseStallAbort = null;
    const prompts = [];
    const events = [];
    const rpc = {
      process: makeProc(),
      onEvent(fn) { emitRaw = fn; return () => { emitRaw = null; }; },
      getStderr: () => "",
      async start() {},
      async stop() {},
      async getState() { return {}; },
      async prompt(msg) {
        prompts.push(msg);
        emitRaw?.({ type: "agent_start" });
        return "started";
      },
      async abort() {
        await new Promise((r) => { releaseStallAbort = r; });
        emitRaw?.({ type: "agent_end" });
        emitRaw?.({ type: "agent_settled" });
      }
    };
    const adapter = new PiRpcAdapter({
      repoRoot,
      ttftTimeoutMs: 40,
      streamIdleTimeoutMs: 500,
      autoRetryOnTtftStall: true,
      loadPiModule: async () => ({ RpcClient: function () { return rpc; } })
    });
    adapter.onEvent((e) => events.push(e));
    t.after(() => adapter.stop());
    await adapter.start({ sessionId: "p13-abort-race", cwd: process.cwd() });
    await adapter.prompt({ message: "slow-prompt" });
    // 等待 handleStreamStall 进入 rpc.abort()
    for (let i = 0; i < 40 && !releaseStallAbort; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(releaseStallAbort, "handleStreamStall should have called rpc.abort()");
    // 用户在 stall abort 期间手动点 Stop -> abortEpoch 递增
    const manualAbort = adapter.abort();
    releaseStallAbort();
    await manualAbort;
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(prompts.length, 1, "handleStreamStall must NOT re-send prompt after manual abort()");

    // P1-3b: stall abort 超时失败时强制回收进程并触发 onExit(SIGKILL)
    const exits = [];
    const hungProc = makeProc();
    const hungRpc = {
      process: hungProc,
      onEvent(fn) { emitRaw = fn; return () => { emitRaw = null; }; },
      getStderr: () => "",
      async start() {},
      async stop() { hungProc.emitClose(); },
      async getState() { return {}; },
      async prompt() { emitRaw?.({ type: "agent_start" }); return "started"; },
      async abort() { throw new Error("Timeout waiting for response to abort"); }
    };
    const adapter2 = new PiRpcAdapter({
      repoRoot,
      ttftTimeoutMs: 35,
      streamIdleTimeoutMs: 500,
      loadPiModule: async () => ({ RpcClient: function () { return hungRpc; } })
    });
    adapter2.onExit((info) => exits.push(info));
    t.after(() => adapter2.stop());
    await adapter2.start({ sessionId: "p13-timeout-recycle", cwd: process.cwd() });
    await adapter2.prompt({ message: "hung-prompt" });
    for (let i = 0; i < 60 && exits.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(exits.length, 1, "handleStreamStall abort timeout must recycle hung process and emit exit");
    assert.equal(exits[0].signal, "SIGKILL");
    assert.equal(adapter2.isAlive(), false);

    // P1-3c: 运行中发送 followUp 不清空 turnHadTools，后续子回合 TTFT 假死不得误判为首回合重发
    const subTurnPrompts = [];
    const subTurnEvents = [];
    const subProc = makeProc();
    const subRpc = {
      process: subProc,
      onEvent(fn) { emitRaw = fn; return () => { emitRaw = null; }; },
      getStderr: () => "",
      async start() {},
      async stop() { subProc.emitClose(); },
      async getState() { return {}; },
      async abort() {
        emitRaw?.({ type: "agent_end" });
        emitRaw?.({ type: "agent_settled" });
      },
      async prompt(msg, _imgs, behavior) {
        subTurnPrompts.push({ msg, behavior: behavior ?? "normal" });
        if (!behavior) {
          emitRaw?.({ type: "agent_start" });
          return "started";
        }
        return "queued";
      }
    };
    const adapter3 = new PiRpcAdapter({
      repoRoot,
      ttftTimeoutMs: 35,
      streamIdleTimeoutMs: 500,
      promptDedupWindowMs: 0,
      loadPiModule: async () => ({ RpcClient: function () { return subRpc; } })
    });
    adapter3.onEvent((e) => subTurnEvents.push(e));
    t.after(() => adapter3.stop());
    await adapter3.start({ sessionId: "p13-followup-tools", cwd: process.cwd() });
    await adapter3.prompt({ message: "first-turn" });
    emitRaw?.({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "bash", args: {} });
    emitRaw?.({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "bash", result: "ok", isError: false });
    await adapter3.prompt({ message: "queued-followup", streamingBehavior: "followUp" });
    emitRaw?.({ type: "turn_start" });
    for (let i = 0; i < 60 && !subTurnEvents.some((e) => e.type === "error"); i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(
      subTurnEvents.some((e) => e.type === "error" && /after tool calls/i.test(e.message)),
      `followUp must preserve turnHadTools and report sub-turn TTFT timeout, got: ${JSON.stringify(subTurnEvents)}`
    );
    assert.equal(
      subTurnPrompts.filter((p) => p.msg === "first-turn").length,
      1,
      "sub-turn TTFT stall must not auto-retry first-turn prompt"
    );
  }

  // 3) P1-4: 并发 steer 串行化 + 保留 followUp 队列 + 晚 5ms 到达的 agent_settled 自动恢复滞留队列
  {
    let emitRaw = null;
    const timeline = [];
    let pendingCount = 0;
    const rpc = {
      process: makeProc(),
      onEvent(fn) { emitRaw = fn; return () => { emitRaw = null; }; },
      getStderr: () => "",
      async start() {},
      async stop() {},
      async clearQueue() {
        timeline.push("clearQueue");
        const hadPending = pendingCount > 0;
        pendingCount = 0;
        return hadPending
          ? { steering: ["late-queued"], followUp: ["keep-fu-2"] }
          : { steering: [], followUp: ["keep-fu-1"] };
      },
      async abort() {
        timeline.push("abort:start");
        await new Promise((r) => setTimeout(r, 30));
        emitRaw?.({ type: "agent_end" });
        emitRaw?.({ type: "agent_settled" });
        timeline.push("abort:end");
      },
      async getState() {
        return { isStreaming: false, pendingMessageCount: pendingCount };
      },
      async prompt(msg, _imgs, behavior) {
        timeline.push(`prompt:${msg}:${behavior ?? "normal"}`);
        if (msg === "base-run") {
          emitRaw?.({ type: "agent_start" });
          emitRaw?.({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: {} });
          return "started";
        }
        if (msg === "steer-1" && !behavior) {
          emitRaw?.({ type: "agent_start" });
          emitRaw?.({ type: "tool_execution_start", toolCallId: "t2", toolName: "bash", args: {} });
          return "started";
        }
        if (msg === "steer-2" && !behavior) {
          emitRaw?.({ type: "agent_start" });
          emitRaw?.({ type: "agent_end" });
          emitRaw?.({ type: "agent_settled" });
          return "started";
        }
        if (msg === "late-queued" && behavior === "steer") {
          pendingCount = 1;
          // 故意 10ms 后才到 agent_settled（模拟晚 1ms+ 到达）
          setTimeout(() => {
            emitRaw?.({ type: "agent_end" });
            emitRaw?.({ type: "agent_settled" });
          }, 10);
          return "queued";
        }
        if (msg === "late-queued" && !behavior) {
          emitRaw?.({ type: "agent_start" });
          emitRaw?.({ type: "agent_end" });
          emitRaw?.({ type: "agent_settled" });
          return "started";
        }
        return "queued";
      }
    };
    const adapter = new PiRpcAdapter({
      repoRoot,
      promptDedupWindowMs: 0,
      loadPiModule: async () => ({ RpcClient: function () { return rpc; } })
    });
    t.after(() => adapter.stop());
    await adapter.start({ sessionId: "p14-steer", cwd: process.cwd() });
    await adapter.prompt({ message: "base-run" });

    // 并发发出两个 steer：必须严格串行完成 steer-1 后再进入 steer-2，且保留 followUp "keep-fu-1"
    const p1 = adapter.prompt({ message: "steer-1", streamingBehavior: "steer" });
    const p2 = adapter.prompt({ message: "steer-2", streamingBehavior: "steer" });
    await Promise.all([p1, p2]);
    const idxS1 = timeline.indexOf("prompt:steer-1:normal");
    const idxFu1 = timeline.indexOf("prompt:keep-fu-1:followUp");
    const idxS2 = timeline.indexOf("prompt:steer-2:normal");
    assert.ok(idxS1 >= 0 && idxFu1 > idxS1 && idxS2 > idxFu1, `expected serialized steer-1 -> followUp -> steer-2, got: ${JSON.stringify(timeline)}`);

    // 晚到 agent_settled 滞留恢复：prompt 返回 queued 时尚未 settle，10ms 后 agent_settled 到达自动补发 late-queued 并保留 keep-fu-2
    emitRaw?.({ type: "agent_start" });
    const qRes = await adapter.prompt({ message: "late-queued", streamingBehavior: "steer" });
    assert.equal(qRes.disposition, "queued");
    for (let i = 0; i < 40 && !timeline.includes("prompt:late-queued:normal"); i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(timeline.includes("prompt:late-queued:normal"), `late agent_settled must rescue stranded queued prompt: ${JSON.stringify(timeline)}`);
    assert.ok(timeline.includes("prompt:keep-fu-2:followUp"), "rescued queued prompt must preserve queued followUps");
  }

  // 4) P1-5: 冷启动 setModel 失败时用 getState().model 回写校正 runtime.currentModelLabel
  {
    const rpc = {
      process: makeProc(),
      onEvent() { return () => {}; },
      getStderr: () => "",
      async start() {},
      async stop() {},
      async getState() {
        return { model: { provider: "anthropic", id: "claude-sonnet-4-5" }, thinkingLevel: "medium" };
      },
      async setModel() {
        throw new Error("unknown model openai/gpt-bad");
      }
    };
    const adapter = new PiRpcAdapter({ repoRoot, loadPiModule: async () => ({ RpcClient: function () { return rpc; } }) });
    t.after(() => adapter.stop());
    const rcCtx = {
      runtimes: new Map(),
      startingRuntimes: new Map(),
      startingEpochs: new Map(),
      stoppingRuntimes: new Map(),
      inMemorySessions: new Map(),
      sessionFiles: new Map(),
      authorizedSessionPaths: new Set(),
      sessionModels: new Map(),
      sessionThinkingLevels: new Map(),
      repoRoot,
      maxConcurrentRuntimes: 4,
      idleRuntimeTtlMs: 60_000,
      nowMs: () => Date.now(),
      isSandboxed: () => false,
      isDisposed: () => false,
      createBackendForSession: async () => adapter,
      emit: () => {}
    };
    const rt = await ensureRuntimeOperation(rcCtx, {
      sessionId: "p15-cold-model",
      cwd: process.cwd(),
      backendKind: "pi-rpc",
      permissionMode: "default",
      executionEnv: "local",
      model: { provider: "openai", modelId: "gpt-bad" },
      connectorPolicySignature: "c",
      connectorPoliciesJson: "{}",
      projectEnvSignature: "p",
      projectEnv: {},
      proxySignature: "px",
      proxyConfig: { mode: "system" },
      browserConfigSignature: "b",
      browserConfigJson: "{}",
      runtimeConfigSignature: "r"
    });
    assert.equal(
      rt.currentModelLabel,
      "anthropic/claude-sonnet-4-5",
      "cold-start setModel failure must calibrate runtime.currentModelLabel from backend.getState().model"
    );
  }
});
