import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { loadMainModule } from "./load-main.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(
  path.join(cacheBaseDir, `equaxis-composer-abort-approval-${process.pid}-`)
);

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // ignore cleanup failures
  }
});

let bundlePromise = null;
async function loadRendererBundle() {
  if (!bundlePromise) {
    bundlePromise = (async () => {
      const outfile = path.join(cacheDir, "bundle.mjs");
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

      const res = await build({
        stdin: {
          contents: [
            'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
            'export { reduceAgentEvent } from "./src/renderer/store/slices/session/session-event-reducer.ts";',
            'export { isSessionAborting } from "./src/renderer/lib/abort-state.ts";',
            'export { deriveAgentActivity } from "./src/renderer/lib/agent-activity.ts";',
            'export { formatApprovalSystemNoticeText, localizeApprovalReason } from "./src/renderer/lib/approval-display.ts";',
            'export { parseApprovalNoticeText } from "./src/shared/approval-notice.ts";',
            'export { SharedThinkingFold, SharedToolCard, InlineApprovalsBar } from "./src/renderer/components/chat/ChatMessageShared.tsx";',
            'export { AssistantTurnWorkFold } from "./src/renderer/components/chat/AssistantTurnWorkFold.tsx";',
            'export { ChatApprovalsBar } from "./src/renderer/components/ChatApprovalsBar.tsx";',
            'export { AgentActivityBar } from "./src/renderer/components/AgentActivityBar.tsx";',
            'export { ChatModeView, ChatMessageItem } from "./src/renderer/components/ChatModeView.tsx";',
            'export { MessageRow } from "./src/renderer/components/ChatThreadPane.tsx";',
            'export { executeComposerSubmit } from "./src/renderer/components/composer/composer-submit.ts";',
            'export { ComposerQueueDock } from "./src/renderer/components/composer/ComposerQueueDock.tsx";',
            'export { groupMessagesIntoTurnItems, buildMessageIndexToDisplayIndex, isBookkeepingOnlyMessage, isSubstantiveAnswerText, extractThinkingPreview, isShortCompactThinking } from "./src/renderer/lib/chat-turn-groups.ts";'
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

let rpcHandlerPromise = null;
async function loadPiRpcHandler() {
  if (!rpcHandlerPromise) {
    rpcHandlerPromise = (async () => {
      const outfile = path.join(cacheDir, "pi-rpc-event-handler.mjs");
      const res = await build({
        entryPoints: [path.join(desktopRoot, "src", "main", "pi-rpc", "pi-rpc-event-handler.ts")],
        outfile,
        bundle: true,
        splitting: false,
        platform: "node",
        format: "esm",
        target: "node22",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        logLevel: "silent"
      });
      assert.equal(res.errors.length, 0);
      return await import(pathToFileURL(outfile).href);
    })();
  }
  return await rpcHandlerPromise;
}

test("BUG-011: inFlightAborts 与主动中止窗口内屏蔽晚到事件零复活，并呈现独立「已中止」与「正在停止…」状态", async () => {
  const {
    useDesktopStore,
    reduceAgentEvent,
    isSessionAborting,
    deriveAgentActivity,
    SharedToolCard,
    AgentActivityBar,
    ChatMessageItem,
    MessageRow
  } = await loadRendererBundle();

  const prevWindow = globalThis.window;
  let resolveAbortRpc = null;
  globalThis.window = {
    equaxis: {
      isElectron: true,
      platform: "win32",
      agentAbort: () =>
        new Promise((resolve) => {
          resolveAbortRpc = resolve;
        }),
      agentSend: async () => ({ accepted: true, disposition: "started" }),
      approvalsList: async () => [],
      sessionApprovalRulesList: async () => []
    }
  };

  const prevState = useDesktopStore.getState();
  try {
    const sid = "s-abort-shield";
    useDesktopStore.setState({
      locale: "zh",
      activeSessionId: sid,
      activeSessionPath: "/tmp/s-abort-shield.jsonl",
      activeSessionCwd: "/tmp",
      sessions: [
        {
          id: sid,
          path: "/tmp/s-abort-shield.jsonl",
          cwd: "/tmp",
          name: "Abort Test",
          createdAt: "2026-12-07T00:00:00.000Z",
          updatedAt: "2026-12-07T00:00:00.000Z",
          messageCount: 2,
          firstMessage: "run slow task",
          isRunning: true,
          permissionMode: "default"
        }
      ],
      streamingSessionIds: [sid],
      messagesBySession: {
        [sid]: [
          { id: "u1", role: "user", text: "run slow task", timestamp: 1000 },
          {
            id: "a1",
            role: "assistant",
            text: "正在执行",
            streaming: true,
            timestamp: 2000,
            tools: [
              {
                id: "tc-running-1",
                name: "bash",
                argsSummary: "node src/slow-task.mjs 15",
                status: "running",
                startedAt: 2100
              }
            ]
          }
        ]
      }
    });

    // 1. 触发 abortAgent，在 IPC 未返回前处于 inFlightAborts 窗口
    const abortPromise = useDesktopStore.getState().abortAgent();
    assert.equal(isSessionAborting(sid), true);

    const stoppingSnapshot = deriveAgentActivity({
      isRunning: true,
      isStopping: true,
      messages: useDesktopStore.getState().messagesBySession[sid],
      locale: "zh"
    });
    assert.equal(stoppingSnapshot?.phase, "stopping");
    assert.equal(stoppingSnapshot?.label, "正在停止…");

    const activityHtml = renderToStaticMarkup(
      React.createElement(AgentActivityBar, {
        isRunning: true,
        isStopping: true,
        messages: useDesktopStore.getState().messagesBySession[sid],
        locale: "zh",
        widthClass: "max-w-3xl",
        onAbort: () => {}
      })
    );
    assert.ok(activityHtml.includes("正在停止…"));

    // 原运行中工具立即变为 aborted，不再保持 running
    assert.equal(useDesktopStore.getState().messagesBySession[sid][1].tools[0].status, "aborted");
    assert.equal(useDesktopStore.getState().messagesBySession[sid][1].streaming, false);
    assert.equal(useDesktopStore.getState().messagesBySession[sid][1].aborted, true);

    // 2. 在 inFlightAborts 窗口内注入晚到 tool_start / tool_update / message_start / *_delta / status(true)
    const { handleAgentEvent } = useDesktopStore.getState();
    handleAgentEvent({ sessionId: sid, type: "status", isRunning: true });
    handleAgentEvent({ sessionId: sid, type: "message_start", messageId: "a-late-1" });
    handleAgentEvent({
      sessionId: sid,
      type: "tool_start",
      messageId: "a1",
      tool: { id: "tc-resurrect-1", name: "bash", argsSummary: "echo late", status: "running" }
    });
    handleAgentEvent({
      sessionId: sid,
      type: "tool_update",
      messageId: "a1",
      toolId: "tc-running-1",
      output: "late partial chunk"
    });
    handleAgentEvent({
      sessionId: sid,
      type: "text_delta",
      messageId: "a1",
      delta: " late text resurrect"
    });
    handleAgentEvent({
      sessionId: sid,
      type: "thinking_delta",
      messageId: "a1",
      delta: "late thinking"
    });

    await new Promise((r) => setTimeout(r, 40));

    // 断言零复活
    let msgs = useDesktopStore.getState().messagesBySession[sid];
    assert.equal(msgs.length, 2, "不允许晚到 message_start 新建助手消息");
    assert.equal(msgs[1].tools.length, 1, "不允许晚到 tool_start 复活新工具卡片");
    assert.equal(msgs[1].text, "正在执行", "不允许晚到 text_delta 污染已中止消息");
    assert.equal(msgs[1].tools[0].output, undefined, "不允许晚到 tool_update 注入输出");
    assert.equal(msgs[1].tools[0].status, "aborted");

    // 3. 完成 agentAbort RPC；随后仍有晚到 tool_end(error) / tool_start / message_start / status(true) 到达
    resolveAbortRpc();
    await abortPromise;
    assert.equal(isSessionAborting(sid), false);
    assert.equal(useDesktopStore.getState().sessions[0].isRunning, false);
    assert.deepEqual(useDesktopStore.getState().streamingSessionIds, []);

    handleAgentEvent({ sessionId: sid, type: "status", isRunning: true });
    handleAgentEvent({ sessionId: sid, type: "message_start", messageId: "a-late-2" });
    handleAgentEvent({
      sessionId: sid,
      type: "tool_start",
      messageId: "a-late-2",
      tool: { id: "tc-resurrect-2", name: "read", argsSummary: "a.txt", status: "running" }
    });
    // 底层沙箱以 error/exit 137 收尾 -> 必须保持独立 aborted 状态，不能标成红色 error
    handleAgentEvent({
      sessionId: sid,
      type: "tool_end",
      messageId: "a1",
      toolId: "tc-running-1",
      status: "error",
      output: "Command aborted",
      durationMs: 1432
    });
    handleAgentEvent({
      sessionId: sid,
      type: "message_end",
      messageId: "a1",
      expectingTools: true,
      planPending: true
    });
    handleAgentEvent({
      sessionId: sid,
      type: "error",
      message: "Request was aborted"
    });

    await new Promise((r) => setTimeout(r, 40));
    msgs = useDesktopStore.getState().messagesBySession[sid];
    assert.equal(msgs.length, 2, "中止后晚到事件及 abort error 不得复活或追加红框错误");
    assert.equal(msgs[1].tools.length, 1);
    assert.equal(msgs[1].tools[0].status, "aborted");
    assert.equal(msgs[1].tools[0].durationMs, 1432);
    assert.equal(msgs[1].streaming, false);
    assert.equal(msgs[1].planPending, false);
    assert.equal(useDesktopStore.getState().sessions[0].isRunning, false);
    assert.deepEqual(useDesktopStore.getState().streamingSessionIds, []);

    // 4. 纯 reducer reduceAgentEvent 直测 inFlightAborts / manuallyAbortedSessions 屏蔽
    const directState = {
      ...useDesktopStore.getState(),
      sessions: [{ ...useDesktopStore.getState().sessions[0], isRunning: false }],
      streamingSessionIds: []
    };
    const shieldedPatch = reduceAgentEvent(
      directState,
      {
        sessionId: sid,
        type: "tool_start",
        messageId: "a1",
        tool: { id: "tc-direct-late", name: "bash", argsSummary: "pwd", status: "running" }
      },
      { inFlightAborts: new Set([sid]) }
    );
    assert.deepEqual(shieldedPatch, {});

    // 5. 渲染检查：工具卡与消息头均渲染独立「已中止」而非红色「失败」
    const abortedToolHtmlZh = renderToStaticMarkup(
      React.createElement(SharedToolCard, {
        tool: msgs[1].tools[0],
        verbosity: "normal"
      })
    );
    assert.ok(abortedToolHtmlZh.includes("已中止"));
    assert.equal(abortedToolHtmlZh.includes("失败"), false);
    assert.equal(abortedToolHtmlZh.includes("--status-danger"), false);

    const chatItemHtml = renderToStaticMarkup(
      React.createElement(ChatMessageItem, {
        message: msgs[1],
        locale: "zh",
        widthClass: "max-w-3xl",
        defaultView: "normal",
        verbosity: "normal",
        userAvatar: "",
        onExecuteAuto: () => {},
        onExecuteStep: () => {},
        onRefinePlan: () => {}
      })
    );
    assert.ok(chatItemHtml.includes('data-testid="assistant-aborted-badge"'));
    assert.ok(chatItemHtml.includes("已中止"));
    assert.equal(chatItemHtml.includes("失败"), false);

    const threadRowHtml = renderToStaticMarkup(
      React.createElement(MessageRow, {
        message: msgs[1],
        verbosity: "normal",
        widthClass: "max-w-3xl",
        defaultView: "normal",
        userAvatar: "",
        onExecuteAuto: () => {},
        onExecuteStep: () => {},
        onExecuteSwarm: () => {},
        onRefinePlan: () => {}
      })
    );
    assert.ok(threadRowHtml.includes('data-testid="assistant-aborted-badge"'));
    assert.ok(threadRowHtml.includes("已中止"));
    assert.equal(threadRowHtml.includes("失败"), false);

    // 6. 新一轮 sendPrompt 后解除中止屏蔽，可恢复正常流式运行
    const sentOk = await useDesktopStore.getState().sendPrompt("next round");
    assert.equal(sentOk, true);
    handleAgentEvent({ sessionId: sid, type: "message_start", messageId: "a2" });
    assert.ok(useDesktopStore.getState().messagesBySession[sid].some((m) => m.id === "a2"));
  } finally {
    globalThis.window = prevWindow;
    useDesktopStore.setState({
      locale: prevState.locale,
      activeSessionId: prevState.activeSessionId,
      activeSessionPath: prevState.activeSessionPath,
      activeSessionCwd: prevState.activeSessionCwd,
      sessions: prevState.sessions,
      streamingSessionIds: prevState.streamingSessionIds,
      messagesBySession: prevState.messagesBySession
    });
  }
});

test("BUG-011 (main): handlePiRpcEvent 与 mapSessionMessagesToChat 正确产出独立 aborted 状态", async () => {
  const { handlePiRpcEvent } = await loadPiRpcHandler();
  const { mapSessionMessagesToChat } = await loadMainModule("agent-bridge");

  const emitted = [];
  const ctx = {
    sessionId: "rpc-abort-1",
    permissionMode: "plan",
    isSandboxed: () => false,
    pendingApprovalDialogs: new Map(),
    stagedStructuredEvents: [],
    sessionApprovalRules: [],
    sendExtensionUiResponse: () => {},
    emit: (ev) => emitted.push(ev),
    streamState: {
      isRunning: true,
      currentMessageId: "m-rpc-1",
      lastAssistantMessageId: "m-rpc-1",
      agentStartCounter: 1,
      settledCounter: 0
    },
    activeTools: new Map(),
    toolMessageByCallId: new Map([["tc-1", "m-rpc-1"]])
  };

  handlePiRpcEvent(ctx, {
    type: "tool_execution_end",
    toolCallId: "tc-1",
    toolName: "bash",
    isError: true,
    result: { content: [{ type: "text", text: "partial stdout\nCommand aborted" }] },
    durationMs: 321
  });
  handlePiRpcEvent(ctx, {
    type: "message_end",
    message: { role: "assistant", stopReason: "aborted" }
  });

  const toolEndEv = emitted.find((e) => e.type === "tool_end");
  assert.equal(toolEndEv?.status, "aborted");
  const msgEndEv = emitted.find((e) => e.type === "message_end");
  assert.equal(msgEndEv?.aborted, true);
  assert.equal(msgEndEv?.planPending, undefined);

  const mapped = mapSessionMessagesToChat([
    {
      role: "assistant",
      stopReason: "aborted",
      errorMessage: "Request was aborted",
      content: [
        { type: "toolCall", id: "tc-hist-1", name: "bash", arguments: { command: "sleep 30" } }
      ],
      timestamp: 1000
    },
    {
      role: "toolResult",
      toolCallId: "tc-hist-1",
      toolName: "bash",
      isError: true,
      content: [{ type: "text", text: "Command aborted" }],
      timestamp: 2000
    }
  ]);

  assert.equal(mapped.length, 1);
  assert.equal(mapped[0].aborted, true);
  assert.equal(mapped[0].text, "");
  assert.equal(mapped[0].tools?.[0].status, "aborted");
});

test("BUG-004: 审批记录中文 i18n、命令行去重、锚定在工具执行卡片顶部及历史映射还原", async () => {
  const {
    useDesktopStore,
    reduceAgentEvent,
    formatApprovalSystemNoticeText,
    localizeApprovalReason,
    parseApprovalNoticeText,
    SharedToolCard,
    ChatApprovalsBar,
    InlineApprovalsBar,
    ChatMessageItem,
    MessageRow
  } = await loadRendererBundle();
  const { mapSessionMessagesToChat } = await loadMainModule("agent-bridge");

  const cmd = "ls -la && cat package.json 2>/dev/null";
  const englishReason =
    "Approval required for non-allowlisted bash in Default mode: command not in the safe allowlist";

  // 1. 双语理由与独立系统通知格式化（简体中文无英文残留，且相邻重复命令行去重）
  assert.equal(
    localizeApprovalReason(englishReason, "zh"),
    "Default 模式下非白名单 bash 操作需审批：不在安全命令白名单中"
  );
  assert.equal(localizeApprovalReason(englishReason, "en"), englishReason);

  const formattedRiskZh = formatApprovalSystemNoticeText(
    `Medium-risk: ${englishReason}\n\n${cmd}`,
    "zh"
  );
  assert.match(formattedRiskZh, /^中风险：Default 模式下非白名单 bash 操作需审批：不在安全命令白名单中/);
  assert.equal(formattedRiskZh.includes("Medium-risk"), false);

  const formattedReqZh = formatApprovalSystemNoticeText(
    `Approval requested (bash): ${cmd}`,
    "zh"
  );
  assert.equal(formattedReqZh, `请求审批（bash）：${cmd}`);

  // 2. reduceAgentEvent 时间线归约：tool_start -> system_notice(Medium-risk) -> approval_requested -> system_notice(Approval requested) -> approval_resolved
  let state = {
    ...useDesktopStore.getState(),
    locale: "zh",
    activeSessionId: "s-appr-1",
    sessions: [
      {
        id: "s-appr-1",
        path: "/tmp/s-appr-1.jsonl",
        cwd: "/tmp",
        name: "Approval UI Test",
        createdAt: "2026-12-07T00:00:00.000Z",
        updatedAt: "2026-12-07T00:00:00.000Z",
        messageCount: 1,
        firstMessage: "check files",
        isRunning: true,
        permissionMode: "default"
      }
    ],
    streamingSessionIds: ["s-appr-1"],
    messagesBySession: {
      "s-appr-1": [{ id: "u1", role: "user", text: "check files", timestamp: 1000 }]
    },
    approvals: []
  };

  const apply = (ev) => {
    state = { ...state, ...reduceAgentEvent(state, ev) };
  };

  apply({
    sessionId: "s-appr-1",
    type: "tool_start",
    messageId: "a1",
    tool: { id: "tc-bash-1", name: "bash", argsSummary: cmd, status: "running" }
  });
  apply({
    sessionId: "s-appr-1",
    type: "system_notice",
    level: "warn",
    message: `Medium-risk: ${englishReason}\n\n${cmd}`
  });
  apply({
    sessionId: "s-appr-1",
    type: "approval_requested",
    approval: {
      id: "tc-bash-1",
      toolName: "bash",
      summary: cmd,
      risk: "medium",
      reason: englishReason,
      createdAt: "2026-12-07T00:00:01.000Z",
      status: "pending"
    }
  });
  apply({
    sessionId: "s-appr-1",
    type: "system_notice",
    level: "warn",
    message: `Approval requested (bash): ${cmd}`
  });

  // 不应在工具卡片下方追加重复的 system 消息！
  assert.equal(state.messagesBySession["s-appr-1"].length, 2);
  const attachedTool = state.messagesBySession["s-appr-1"][1].tools[0];
  assert.equal(attachedTool.approval?.risk, "medium");
  assert.equal(attachedTool.approval?.status, "pending");

  // 验证待审批栏在中文模式下完整译为简体中文
  const prevLocale = useDesktopStore.getState().locale;
  useDesktopStore.setState({ locale: "zh" });
  try {
    const barHtml = renderToStaticMarkup(
      React.createElement(ChatApprovalsBar, {
        approvals: state.approvals,
        sessionApprovalRules: [],
        locale: "zh",
        widthClass: "max-w-3xl",
        onResolveApproval: async () => {},
        onRevokeSessionRule: async () => {}
      })
    );
    assert.ok(barHtml.includes("中风险"));
    assert.ok(barHtml.includes("Default 模式下非白名单 bash 操作需审批：不在安全命令白名单中"));
    assert.equal(barHtml.includes("Approval required"), false);

    const inlineHtml = renderToStaticMarkup(
      React.createElement(InlineApprovalsBar, {
        approvals: state.approvals,
        sessionApprovalRules: [],
        locale: "zh",
        widthClass: "max-w-3xl",
        onResolveApproval: async () => {},
        onRevokeSessionRule: async () => {}
      })
    );
    assert.ok(inlineHtml.includes("Default 模式下非白名单 bash 操作需审批：不在安全命令白名单中"));

    // 批准并完成执行
    apply({
      sessionId: "s-appr-1",
      type: "approval_resolved",
      id: "tc-bash-1",
      decision: "approve",
      outcome: "approved",
      reason: "Approved by user"
    });
    apply({
      sessionId: "s-appr-1",
      type: "tool_end",
      messageId: "a1",
      toolId: "tc-bash-1",
      status: "done",
      output: "package.json",
      durationMs: 25
    });

    const finalTool = state.messagesBySession["s-appr-1"][1].tools[0];
    assert.equal(finalTool.approval?.status, "approved");

    // 渲染 SharedToolCard：审批条必须位于工具执行行上方、全中文、且命令字符串只出现 1 次
    const cardHtml = renderToStaticMarkup(
      React.createElement(SharedToolCard, {
        tool: finalTool,
        verbosity: "normal"
      })
    );
    const approvalHeaderIdx = cardHtml.indexOf('data-testid="tool-approval-timeline-header"');
    const cmdHtml = "ls -la &amp;&amp; cat package.json 2&gt;/dev/null";
    const firstCmdIdx = cardHtml.indexOf(cmdHtml);
    const secondCmdIdx = cardHtml.indexOf(cmdHtml, firstCmdIdx + 1);
    assert.ok(approvalHeaderIdx >= 0, "工具卡顶部必须包含审批记录时间线条");
    assert.ok(firstCmdIdx > approvalHeaderIdx, "审批记录必须锚定在工具命令行之前");
    assert.equal(secondCmdIdx, -1, "同一命令字符串不得在审批卡与工具卡内重复渲染两行");
    assert.ok(cardHtml.includes("中风险"));
    assert.ok(cardHtml.includes("已批准"));
    assert.ok(cardHtml.includes("Default 模式下非白名单 bash 操作需审批：不在安全命令白名单中"));
    assert.equal(cardHtml.includes("Medium-risk"), false);
    assert.equal(cardHtml.includes("Approval requested"), false);

    // 独立 system 审批提示在 MessageRow 与 ChatMessageItem 中也能完成中文 i18n 与重复行去重
    const standaloneSysMsg = {
      id: "sys-standalone-1",
      role: "system",
      text: `Medium-risk: ${englishReason}\n\n${cmd}\nApproval requested (bash): ${cmd}`,
      timestamp: 3000
    };
    for (const html of [
      renderToStaticMarkup(
        React.createElement(MessageRow, {
          message: standaloneSysMsg,
          verbosity: "normal",
          widthClass: "max-w-3xl",
          defaultView: "normal",
          userAvatar: "",
          onExecuteAuto: () => {},
          onExecuteStep: () => {},
          onExecuteSwarm: () => {},
          onRefinePlan: () => {}
        })
      ),
      renderToStaticMarkup(
        React.createElement(ChatMessageItem, {
          message: standaloneSysMsg,
          locale: "zh",
          widthClass: "max-w-3xl",
          defaultView: "normal",
          verbosity: "normal",
          userAvatar: "",
          onExecuteAuto: () => {},
          onExecuteStep: () => {},
          onRefinePlan: () => {}
        })
      )
    ]) {
      assert.ok(html.includes("中风险：Default 模式下非白名单 bash 操作需审批：不在安全命令白名单中"));
      assert.equal(html.includes("Medium-risk"), false);
      assert.equal(html.includes("Approval requested"), false);
      const i1 = html.indexOf(cmdHtml);
      assert.ok(i1 >= 0);
      assert.equal(html.indexOf(cmdHtml, i1 + 1), -1);
    }
  } finally {
    useDesktopStore.setState({ locale: prevLocale });
  }

  // 3. 历史会话回放（mapSessionMessagesToChat）：紧随其后的 custom 审批记录应挂靠回对应工具卡片顶部而非排在下方
  const histMapped = mapSessionMessagesToChat([
    {
      role: "assistant",
      content: [{ type: "toolCall", id: "hist-tc-1", name: "bash", arguments: { command: cmd } }],
      timestamp: 1000
    },
    {
      role: "toolResult",
      toolCallId: "hist-tc-1",
      toolName: "bash",
      content: [{ type: "text", text: "ok" }],
      isError: false,
      timestamp: 1500
    },
    {
      role: "custom",
      display: true,
      content: [{ type: "text", text: `Medium-risk: ${englishReason}\n\n${cmd}` }],
      timestamp: 1600
    }
  ]);
  assert.equal(histMapped.length, 1);
  assert.equal(histMapped[0].tools?.[0].approval?.risk, "medium");
  assert.equal(histMapped[0].tools?.[0].approval?.reason, englishReason);

  // 4. blocked_mode / blocked_acp_mode 需填充 reason 并支持双语中文化与工具头挂靠展示
  const parsedBlockedMode = parseApprovalNoticeText(
    "Blocked interactive approval in dontAsk mode: bash: rm -rf /tmp/x"
  );
  assert.equal(parsedBlockedMode?.kind, "blocked_mode");
  assert.equal(parsedBlockedMode?.mode, "dontAsk");
  assert.equal(parsedBlockedMode?.reason, "Blocked interactive approval in dontAsk mode");
  assert.equal(parsedBlockedMode?.summary, "bash: rm -rf /tmp/x");

  const parsedBlockedAcp = parseApprovalNoticeText(
    "Blocked ACP permission request in plan mode: write /tmp/y"
  );
  assert.equal(parsedBlockedAcp?.kind, "blocked_acp_mode");
  assert.equal(parsedBlockedAcp?.mode, "plan");
  assert.equal(parsedBlockedAcp?.reason, "Blocked ACP permission request in plan mode");
  assert.equal(parsedBlockedAcp?.summary, "write /tmp/y");

  assert.equal(
    localizeApprovalReason(parsedBlockedMode?.reason, "zh"),
    "在 dontAsk 模式下已拦截交互审批"
  );
  assert.equal(
    localizeApprovalReason(parsedBlockedMode?.reason, "en"),
    "Blocked interactive approval in dontAsk mode"
  );
  assert.equal(
    localizeApprovalReason(parsedBlockedAcp?.reason, "zh"),
    "在 plan 模式下已拦截 ACP 权限请求"
  );
  assert.equal(
    localizeApprovalReason(parsedBlockedAcp?.reason, "en"),
    "Blocked ACP permission request in plan mode"
  );
  const planGuardReason =
    "Plan Mode read-only guard blocked non-read-only bash command (command not in the safe allowlist)";
  assert.equal(
    localizeApprovalReason(planGuardReason, "zh"),
    "Plan Mode 只读护栏已阻断非只读 bash 命令：不在安全命令白名单中"
  );
  assert.equal(localizeApprovalReason(planGuardReason, "en"), planGuardReason);
  const dontAskReason =
    "Don't Ask mode rejected interactive-approval operation: command not in the safe allowlist";
  assert.equal(
    localizeApprovalReason(dontAskReason, "zh"),
    "Don't Ask 模式已自动拒绝需审批操作：不在安全命令白名单中"
  );
  assert.equal(localizeApprovalReason(dontAskReason, "en"), dontAskReason);

  // 验证中文界面下 system_notice(blocked_mode) 挂靠 SharedToolCard 后展示中文化拦截原因
  useDesktopStore.setState({ locale: "zh" });
  try {
    let blockedState = {
      ...useDesktopStore.getState(),
      locale: "zh",
      activeSessionId: "s-blocked-1",
      sessions: [
        {
          id: "s-blocked-1",
          path: "/tmp/s-blocked-1.jsonl",
          cwd: "/tmp",
          name: "Blocked Mode Test",
          createdAt: "2026-12-07T00:00:00.000Z",
          updatedAt: "2026-12-07T00:00:00.000Z",
          messageCount: 1,
          firstMessage: "run bash",
          isRunning: true,
          permissionMode: "dontAsk"
        }
      ],
      streamingSessionIds: ["s-blocked-1"],
      messagesBySession: {
        "s-blocked-1": [{ id: "u-blk-1", role: "user", text: "run bash", timestamp: 1000 }]
      },
      approvals: []
    };
    const applyBlocked = (event) => {
      blockedState = { ...blockedState, ...reduceAgentEvent(blockedState, event) };
    };
    applyBlocked({
      sessionId: "s-blocked-1",
      type: "tool_start",
      messageId: "a-blk-1",
      tool: {
        id: "tc-blk-1",
        name: "bash",
        argsSummary: "rm -rf /tmp/e2e-high-risk-target",
        status: "running"
      }
    });
    applyBlocked({
      sessionId: "s-blocked-1",
      type: "system_notice",
      level: "warn",
      message: "Blocked interactive approval in dontAsk mode: bash: rm -rf /tmp/e2e-high-risk-target"
    });
    const blkTool = blockedState.messagesBySession["s-blocked-1"][1].tools[0];
    assert.equal(blkTool.approval?.status, "denied");
    assert.equal(blkTool.approval?.reason, "Blocked interactive approval in dontAsk mode");
    const blkCardHtml = renderToStaticMarkup(
      React.createElement(SharedToolCard, { tool: blkTool, verbosity: "normal" })
    );
    assert.ok(blkCardHtml.includes("已阻断"));
    assert.ok(blkCardHtml.includes("已拒绝"));
    assert.ok(blkCardHtml.includes("在 dontAsk 模式下已拦截交互审批"));
  } finally {
    useDesktopStore.setState({ locale: prevLocale });
  }
});

test("AssistantTurnWorkFold：多步过程出答案后自动融合折叠为「已运行 X 秒」，待审批与搜索自动展开", async () => {
  const {
    useDesktopStore,
    groupMessagesIntoTurnItems,
    buildMessageIndexToDisplayIndex,
    ChatMessageItem,
    MessageRow
  } = await loadRendererBundle();

  const userMsg = { id: "u-turn-1", role: "user", text: "Check math module", timestamp: 9_000 };
  const a1 = {
    id: "a-step-1",
    role: "assistant",
    thinking: "Inspect math exports first",
    text: "I'll read src/math.mjs first.",
    tools: [
      {
        id: "tool-1",
        name: "read",
        argsSummary: "src/math.mjs",
        output: "HIDDEN_READ_OUTPUT_MARKER",
        status: "done",
        durationMs: 200
      }
    ],
    timestamp: 10_000,
    modelLabel: "upstream-a/DeepSeek-V4.1-Flash"
  };
  const a2 = {
    id: "a-step-2",
    role: "assistant",
    text: "Running npm test to confirm:",
    tools: [
      {
        id: "tool-2",
        name: "bash",
        argsSummary: "npm test",
        output: "HIDDEN_BASH_OUTPUT_MARKER",
        status: "done",
        durationMs: 300
      }
    ],
    timestamp: 18_000
  };
  const a3 = {
    id: "a-step-final",
    role: "assistant",
    thinking: "All checks green, summarize clearly",
    text: "Final concise answer: all checks green.",
    timestamp: 25_000
  };

  const displayItems = groupMessagesIntoTurnItems([userMsg, a1, a2, a3]);
  assert.equal(displayItems.length, 2);
  assert.equal(displayItems[0].kind, "message");
  assert.equal(displayItems[1].kind, "assistant_turn");

  const group = displayItems[1].group;
  assert.equal(group.elapsedMs, 15_000);
  assert.equal(group.processSteps.length, 3);
  assert.equal(group.toolCount, 2);
  assert.equal(group.finalMessage?.id, "a-step-final");

  const indexMap = buildMessageIndexToDisplayIndex(displayItems);
  assert.equal(indexMap.get(0), 0);
  assert.equal(indexMap.get(1), 1);
  assert.equal(indexMap.get(2), 1);
  assert.equal(indexMap.get(3), 1);

  const prevLocale = useDesktopStore.getState().locale;
  useDesktopStore.setState({ locale: "zh" });
  try {
    const noop = () => {};
    const threadHtml = renderToStaticMarkup(
      React.createElement(MessageRow, {
        message: group.lastMessage,
        turnGroup: group,
        verbosity: "normal",
        widthClass: "max-w-3xl",
        defaultView: "normal",
        userAvatar: "",
        onExecuteAuto: noop,
        onExecuteStep: noop,
        onExecuteSwarm: noop,
        onRefinePlan: noop
      })
    );
    const chatHtml = renderToStaticMarkup(
      React.createElement(ChatMessageItem, {
        message: group.lastMessage,
        turnGroup: group,
        locale: "zh",
        widthClass: "max-w-3xl",
        defaultView: "normal",
        verbosity: "normal",
        userAvatar: "",
        onExecuteAuto: noop,
        onExecuteStep: noop,
        onRefinePlan: noop
      })
    );

    for (const html of [threadHtml, chatHtml]) {
      assert.ok(html.includes('data-testid="assistant-work-fold-toggle"'));
      const toggleHtml = html.match(/data-testid="assistant-work-fold-toggle"[\s\S]*?<\/button>/)?.[0] ?? "";
      assert.ok(toggleHtml.includes("-rotate-90"), "collapsed work fold chevron should point right (-rotate-90)");
      assert.equal(
        /(?:^|[\s"])rotate-90(?:[\s"]|$)/.test(toggleHtml),
        false,
        "collapsed work fold chevron should not rotate left"
      );
      assert.ok(html.includes("已运行 15 秒"));
      assert.ok(html.includes("Final concise answer: all checks green."));
      assert.equal(html.includes('data-testid="assistant-work-fold-body"'), false);
      assert.equal(html.includes("HIDDEN_READ_OUTPUT_MARKER"), false);
      assert.equal(html.includes("HIDDEN_BASH_OUTPUT_MARKER"), false);
      assert.equal(html.split(">Equaxis<").length - 1, 1, "merged turn should show Equaxis header once");
    }

    // 待审批或页内搜索命中中间步骤时必须自动展开过程面板
    const pendingItems = groupMessagesIntoTurnItems([
      userMsg,
      a1,
      {
        ...a2,
        tools: [
          {
            ...a2.tools[0],
            status: "running",
            approval: { risk: "high", reason: "Run shell", status: "pending" }
          }
        ]
      }
    ]);
    assert.equal(pendingItems[1].kind, "assistant_turn");
    const pendingHtml = renderToStaticMarkup(
      React.createElement(MessageRow, {
        message: pendingItems[1].group.lastMessage,
        turnGroup: pendingItems[1].group,
        verbosity: "normal",
        widthClass: "max-w-3xl",
        defaultView: "normal",
        userAvatar: "",
        onExecuteAuto: noop,
        onExecuteStep: noop,
        onExecuteSwarm: noop,
        onRefinePlan: noop
      })
    );
    assert.ok(pendingHtml.includes('data-testid="assistant-work-fold-body"'));
    assert.ok(pendingHtml.includes("npm test"));
    const pendingToggleHtml =
      pendingHtml.match(/data-testid="assistant-work-fold-toggle"[\s\S]*?<\/button>/)?.[0] ?? "";
    assert.equal(pendingToggleHtml.includes("rotate-90"), false, "expanded work fold chevron should point down");

    const searchExpandedHtml = renderToStaticMarkup(
      React.createElement(ChatMessageItem, {
        message: group.lastMessage,
        turnGroup: group,
        locale: "zh",
        widthClass: "max-w-3xl",
        defaultView: "normal",
        verbosity: "normal",
        userAvatar: "",
        highlightQuery: "math.mjs",
        activeHitMessageId: a1.id,
        activeFindSection: "text",
        onExecuteAuto: noop,
        onExecuteStep: noop,
        onRefinePlan: noop
      })
    );
    assert.ok(searchExpandedHtml.includes('data-testid="assistant-work-fold-body"'));
    const searchToggleHtml =
      searchExpandedHtml.match(/data-testid="assistant-work-fold-toggle"[\s\S]*?<\/button>/)?.[0] ?? "";
    assert.equal(searchToggleHtml.includes("rotate-90"), false, "search-expanded work fold chevron should point down");
    assert.ok(searchExpandedHtml.includes("chat-find-highlight"));
    assert.ok(searchExpandedHtml.includes("math.mjs"));
  } finally {
    useDesktopStore.setState({ locale: prevLocale });
  }
});

test("单条助手消息渲染顺序：thinking 优先于过渡文案，过渡文案优先于工具卡片", async () => {
  const { useDesktopStore, ChatMessageItem, MessageRow } = await loadRendererBundle();
  const prevLocale = useDesktopStore.getState().locale;
  useDesktopStore.setState({ locale: "zh" });
  try {
    const singleMsg = {
      id: "single-order-1",
      role: "assistant",
      thinking: "UNIQUE_THINKING_MARKER",
      text: "UNIQUE_TRANSITION_TEXT_BEFORE_TOOL",
      tools: [
        {
          id: "t-ord-1",
          name: "read",
          argsSummary: "UNIQUE_TOOL_SUMMARY_AFTER_TEXT",
          status: "done"
        }
      ],
      timestamp: 1_000
    };
    const noop = () => {};
    const threadHtml = renderToStaticMarkup(
      React.createElement(MessageRow, {
        message: singleMsg,
        verbosity: "normal",
        widthClass: "max-w-3xl",
        defaultView: "thinking",
        userAvatar: "",
        onExecuteAuto: noop,
        onExecuteStep: noop,
        onExecuteSwarm: noop,
        onRefinePlan: noop
      })
    );
    const chatHtml = renderToStaticMarkup(
      React.createElement(ChatMessageItem, {
        message: singleMsg,
        locale: "zh",
        widthClass: "max-w-3xl",
        defaultView: "thinking",
        verbosity: "normal",
        userAvatar: "",
        onExecuteAuto: noop,
        onExecuteStep: noop,
        onRefinePlan: noop
      })
    );

    for (const html of [threadHtml, chatHtml]) {
      const idxThinking = html.indexOf("UNIQUE_THINKING_MARKER");
      const idxText = html.indexOf("UNIQUE_TRANSITION_TEXT_BEFORE_TOOL");
      const idxTool = html.indexOf("UNIQUE_TOOL_SUMMARY_AFTER_TEXT");
      assert.ok(idxThinking !== -1 && idxText !== -1 && idxTool !== -1);
      assert.ok(idxThinking < idxText, "thinking must appear before transition text");
      assert.ok(idxText < idxTool, "transition text must appear before tool cards");
    }
  } finally {
    useDesktopStore.setState({ locale: prevLocale });
  }
});

test("SharedToolCard 折叠态箭头朝右、展开态箭头朝下且不残留 rotate-90", async () => {
  const { SharedToolCard } = await loadRendererBundle();
  const baseTool = {
    id: "t-chev-1",
    name: "bash",
    argsSummary: "git status --porcelain",
    status: "done",
    output: "M src/a.ts"
  };

  const collapsedHtml = renderToStaticMarkup(
    React.createElement(SharedToolCard, {
      tool: baseTool,
      verbosity: "normal"
    })
  );
  const collapsedBtn = collapsedHtml.match(/<button[\s\S]*?<\/button>/)?.[0] ?? "";
  assert.ok(collapsedBtn.includes("-rotate-90"), "collapsed SharedToolCard chevron should point right (-rotate-90)");
  assert.equal(/(?:^|[\s"])rotate-90(?:[\s"]|$)/.test(collapsedBtn), false);

  const expandedHtml = renderToStaticMarkup(
    React.createElement(SharedToolCard, {
      tool: { ...baseTool, status: "error" },
      verbosity: "normal"
    })
  );
  const expandedBtn = expandedHtml.match(/<button[\s\S]*?<\/button>/)?.[0] ?? "";
  assert.equal(expandedBtn.includes("rotate-90"), false, "expanded SharedToolCard chevron should point down (no rotate-90)");
});

test("[P0-07] ChatApprovalsBar 与 InlineApprovalsBar 对齐 rememberForSession/展开按钮/实时倒计时/py-0.5 与防连击", async () => {
  const { ChatApprovalsBar, InlineApprovalsBar } = await loadRendererBundle();
  const baseApproval = {
    id: "apr-ui-sync-1",
    toolName: "bash",
    summary: "echo " + "very-long-argument-".repeat(10),
    risk: "high",
    reason: "Custom approval policy",
    createdAt: new Date(Date.now() - 5000).toISOString(),
    timeoutMs: 30_000,
    status: "pending",
    isEscalation: false,
    rememberForSession: false
  };

  for (const BarComp of [ChatApprovalsBar, InlineApprovalsBar]) {
    const renderDecisionButtons = overrides => {
      const html = renderToStaticMarkup(React.createElement(BarComp, {
        approvals: [{ ...baseApproval, ...overrides, summary: "one action" }],
        sessionApprovalRules: [], locale: "zh", widthClass: "max-w-3xl",
        onResolveApproval: async () => {}, onRevokeSessionRule: async () => {}
      }));
      return [...html.matchAll(/<button\b([^>]+)>/g)].slice(-2).map(match => match[1].includes("disabled="));
    };
    assert.deepEqual(renderDecisionButtons({ risk: "blocked" }), [true, false]);
    assert.deepEqual(renderDecisionButtons({ timeoutMs: 1 }), [true, true]);
    assert.deepEqual(renderDecisionButtons({ timeoutMs: 0 }), [false, false]);
    const html = renderToStaticMarkup(
      React.createElement(BarComp, {
        approvals: [baseApproval],
        sessionApprovalRules: [],
        locale: "zh",
        widthClass: "max-w-3xl",
        onResolveApproval: async () => {},
        onRevokeSessionRule: async () => {}
      })
    );
    assert.equal(html.includes("允许本会话"), false, "rememberForSession === false 时必须隐藏「允许本会话」");
    assert.ok(html.includes('title="展开完整摘要"'), "长命令行必须渲染可点击展开的 summary 按钮");
    assert.ok(html.includes("truncate"), "默认折叠态应保持 truncate 并在点击后切换展开");
    assert.ok(html.includes("tabular-nums"), "倒计时应使用 tabular-nums 实时倒计时格式");
    assert.equal(html.includes("py-0.2"), false, "不得残留无效 Tailwind 类名 py-0.2");
    assert.ok(html.includes("py-0.5"), "徽章应使用有效类 py-0.5");
  }

  const chatApprovalsSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "ChatApprovalsBar.tsx"),
    "utf8"
  );
  assert.ok(chatApprovalsSrc.includes("inFlightIdsRef"), "ChatApprovalsBar 必须包含防连击并发锁");
  assert.ok(chatApprovalsSrc.includes("disabled={isPendingAction}"), "提交审批期间必须禁用决策按钮");
});

test("AssistantTurnWorkFold 回归：尾随 memory/记账工具与长正文+短收尾不再吞掉主体回答且不重复渲染", async () => {
  const {
    useDesktopStore,
    groupMessagesIntoTurnItems,
    isBookkeepingOnlyMessage,
    isSubstantiveAnswerText,
    ChatMessageItem,
    MessageRow
  } = await loadRendererBundle();

  assert.equal(
    isBookkeepingOnlyMessage({
      id: "bk-1",
      role: "assistant",
      text: "body",
      tools: [{ id: "t-bk", name: "memory", status: "done" }],
      timestamp: 1
    }),
    true
  );
  assert.equal(
    isBookkeepingOnlyMessage({
      id: "bk-2",
      role: "assistant",
      text: "body",
      tools: [
        { id: "t-bk1", name: "memory", status: "done" },
        { id: "t-web", name: "web_search", status: "done" }
      ],
      timestamp: 1
    }),
    false
  );
  assert.equal(isSubstantiveAnswerText("I'll read src/math.mjs first."), false);
  assert.equal(isSubstantiveAnswerText("主人来给小e判卷吧，这题答对了吗？"), false);
  assert.equal(
    isSubstantiveAnswerText("结论如下：\n\n- 要点一：原因分析\n- 要点二：修复方案"),
    true
  );

  // 场景 1：复现截图场景 web_search -> web_search -> (长正文 + memory) -> 短收尾
  const u1 = { id: "u-mem-1", role: "user", text: "解释这个梗", timestamp: 1_000 };
  const s1 = {
    id: "step-search-1",
    role: "assistant",
    thinking: "先搜一轮背景",
    text: "TRANSIENT_TRANSITION_1: 先查证一下再接。",
    tools: [{ id: "tw-1", name: "web_search", argsSummary: "query 1", status: "done", durationMs: 3000 }],
    timestamp: 2_000
  };
  const s2 = {
    id: "step-search-2",
    role: "assistant",
    thinking: "换关键词再搜一轮",
    text: "TRANSIENT_TRANSITION_2: 再精确搜一下。",
    tools: [{ id: "tw-2", name: "web_search", argsSummary: "query 2", status: "done", durationMs: 2100 }],
    timestamp: 6_000
  };
  const mainBody = [
    "SUBSTANTIVE_ANSWER_HEAD: 诚实作答如下：",
    "",
    "- 条目一：核心词源解释",
    "- 条目二：常见使用场景",
    "",
    "配套还有相关衍生语录说明。"
  ].join("\n");
  const s3 = {
    id: "step-answer-memory",
    role: "assistant",
    thinking: "整理结论并记录偏好",
    text: mainBody,
    tools: [{ id: "tm-1", name: "memory", argsSummary: "MEMORY.md", status: "done", durationMs: 3 }],
    timestamp: 30_000
  };
  const tailClosing = "FINAL_CLOSING_LINE: 请判卷吧，这题答对了吗？";
  const s4 = {
    id: "step-closing",
    role: "assistant",
    text: tailClosing,
    timestamp: 33_000
  };

  const turnItems = groupMessagesIntoTurnItems([u1, s1, s2, s3, s4]);
  assert.equal(turnItems.length, 2);
  assert.equal(turnItems[1].kind, "assistant_turn");
  const group = turnItems[1].group;

  // Codex 式分步：中间带工具步骤保留各自正文按时间穿插在 processSteps 中，完成后自动折叠，外层仅保留最终回答
  assert.deepEqual(group.finalMessageIds, ["step-answer-memory", "step-closing"]);
  assert.ok(group.finalMessage?.text.includes("SUBSTANTIVE_ANSWER_HEAD"));
  assert.ok(group.finalMessage?.text.includes("条目一：核心词源解释"));
  assert.ok(group.finalMessage?.text.includes("FINAL_CLOSING_LINE"));
  assert.equal(group.finalMessage?.text.includes("TRANSIENT_TRANSITION_1"), false);
  assert.equal(group.finalMessage?.text.includes("TRANSIENT_TRANSITION_2"), false);

  assert.equal(group.processSteps.length, 3);
  assert.equal(group.processSteps[0].id, "step-search-1");
  assert.equal(group.processSteps[0].text, "TRANSIENT_TRANSITION_1: 先查证一下再接。");
  assert.equal(group.processSteps[1].id, "step-search-2");
  assert.equal(group.processSteps[1].text, "TRANSIENT_TRANSITION_2: 再精确搜一下。");
  assert.equal(group.processSteps[2].id, "step-answer-memory__process");
  assert.equal(group.processSteps[2].text, "", "已提升的正文不得在过程面板内重复保留");
  assert.equal(group.processSteps[2].thinking, "整理结论并记录偏好");
  assert.equal(group.processSteps[2].tools?.[0]?.name, "memory");

  const prevLocale = useDesktopStore.getState().locale;
  useDesktopStore.setState({ locale: "zh" });
  try {
    const noop = () => {};
    const rowHtml = renderToStaticMarkup(
      React.createElement(MessageRow, {
        message: group.lastMessage,
        turnGroup: group,
        verbosity: "normal",
        widthClass: "max-w-3xl",
        defaultView: "normal",
        userAvatar: "",
        onExecuteAuto: noop,
        onExecuteStep: noop,
        onExecuteSwarm: noop,
        onRefinePlan: noop
      })
    );
    const chatHtml = renderToStaticMarkup(
      React.createElement(ChatMessageItem, {
        message: group.lastMessage,
        turnGroup: group,
        locale: "zh",
        widthClass: "max-w-3xl",
        defaultView: "normal",
        verbosity: "normal",
        userAvatar: "",
        highlightQuery: "核心词源",
        activeHitMessageId: "step-answer-memory",
        activeFindSection: "text",
        onExecuteAuto: noop,
        onExecuteStep: noop,
        onRefinePlan: noop
      })
    );
    for (const html of [rowHtml, chatHtml]) {
      assert.ok(html.includes('data-testid="assistant-work-fold-toggle"'));
      assert.equal(html.includes('data-testid="assistant-work-fold-body"'), false, "默认折叠过程面板");
      assert.ok(html.includes("SUBSTANTIVE_ANSWER_HEAD"));
      assert.ok(html.includes("FINAL_CLOSING_LINE"));
      assert.equal(html.includes("TRANSIENT_TRANSITION_1"), false);
      assert.equal(html.includes("TRANSIENT_TRANSITION_2"), false);
      const copyAttr = html.match(/data-message-copy-value="([^"]*)"/)?.[1] ?? "";
      if (copyAttr) {
        assert.ok(copyAttr.includes("SUBSTANTIVE_ANSWER_HEAD"));
        assert.ok(copyAttr.includes("FINAL_CLOSING_LINE"));
      }
    }
    assert.ok(chatHtml.includes("chat-find-highlight"), "搜索命中被提升的中间主体回答应在外层高亮");

    // 运行中时按 Codex 穿插顺序展开：每步文字紧跟自己的工具卡片（不是堆在一起）
    const activeItems = groupMessagesIntoTurnItems([u1, s1, s2], { isSessionRunning: true });
    const activeGroup = activeItems[1].group;
    const activeHtml = renderToStaticMarkup(
      React.createElement(MessageRow, {
        message: activeGroup.lastMessage,
        turnGroup: activeGroup,
        verbosity: "normal",
        widthClass: "max-w-3xl",
        defaultView: "normal",
        userAvatar: "",
        onExecuteAuto: noop,
        onExecuteStep: noop,
        onExecuteSwarm: noop,
        onRefinePlan: noop
      })
    );
    assert.ok(activeHtml.includes('data-testid="assistant-work-fold-body"'), "运行中应展开穿插过程");
    const idxT1 = activeHtml.indexOf("TRANSIENT_TRANSITION_1");
    const idxTool1 = activeHtml.indexOf("query 1");
    const idxT2 = activeHtml.indexOf("TRANSIENT_TRANSITION_2");
    const idxTool2 = activeHtml.indexOf("query 2");
    assert.ok(idxT1 > 0 && idxTool1 > idxT1 && idxT2 > idxTool1 && idxTool2 > idxT2, "运行中每步文字与工具必须严格按时间穿插排列");
  } finally {
    useDesktopStore.setState({ locale: prevLocale });
  }

  // 场景 2：兜底防吞长正文 — 非记账工具后附长篇列表主体回答 + 最后一句短收尾
  const bashMainItems = groupMessagesIntoTurnItems([
    u1,
    {
      id: "bash-main-1",
      role: "assistant",
      text: "LONG_REPORT_HEAD:\n\n1. 第一项检查完成\n2. 第二项检查完成\n3. 全部通过。",
      tools: [{ id: "tb-1", name: "bash", argsSummary: "npm test", status: "done", durationMs: 500 }],
      timestamp: 4_000
    },
    { id: "bash-tail-2", role: "assistant", text: "已完成。", timestamp: 5_000 }
  ]);
  assert.equal(bashMainItems[1].kind, "assistant_turn");
  assert.deepEqual(bashMainItems[1].group.finalMessageIds, ["bash-main-1", "bash-tail-2"]);
  assert.ok(bashMainItems[1].group.finalMessage?.text.includes("LONG_REPORT_HEAD"));
  assert.ok(bashMainItems[1].group.finalMessage?.text.includes("已完成。"));
  assert.equal(bashMainItems[1].group.processSteps.length, 1);
  assert.equal(bashMainItems[1].group.processSteps[0].text, "");
  assert.equal(bashMainItems[1].group.processSteps[0].tools?.[0]?.name, "bash");

  // 场景 3：回合直接以「正文 + memory」收尾（没有额外纯文本最后一条）
  const memEndItems = groupMessagesIntoTurnItems([
    u1,
    s1,
    {
      id: "mem-end-2",
      role: "assistant",
      text: "DIRECT_MEMORY_ANSWER: 核心结论已汇总如下。",
      tools: [{ id: "tm-end", name: "memory", argsSummary: "MEMORY.md", status: "done", durationMs: 2 }],
      timestamp: 8_000
    }
  ]);
  assert.equal(memEndItems[1].kind, "assistant_turn");
  assert.deepEqual(memEndItems[1].group.finalMessageIds, ["mem-end-2"]);
  assert.equal(memEndItems[1].group.finalMessage?.text, "DIRECT_MEMORY_ANSWER: 核心结论已汇总如下。");
  assert.equal(memEndItems[1].group.finalMessage?.tools, undefined);
  assert.equal(memEndItems[1].group.processSteps.length, 2);
  assert.equal(memEndItems[1].group.processSteps[1].id, "mem-end-2__process");
  assert.equal(memEndItems[1].group.processSteps[1].text, "");
  assert.equal(memEndItems[1].group.processSteps[1].tools?.[0]?.name, "memory");
});

test("SharedThinkingFold 与 AssistantTurnWorkFold：紧凑摘要预览、短思考免折叠、统一右/下箭头与一键展开思考", async () => {
  const {
    useDesktopStore,
    SharedThinkingFold,
    AssistantTurnWorkFold,
    groupMessagesIntoTurnItems,
    extractThinkingPreview,
    isShortCompactThinking
  } = await loadRendererBundle();

  assert.equal(
    extractThinkingPreview("**第一步**：\n- 先检查 index.ts 的入口配置。然后再对比依赖版本。", 30),
    "第一步： 先检查 index.ts 的入口配置。…"
  );
  assert.equal(isShortCompactThinking("先查一下 desktop/src 里的 PI_ 变量。"), true);
  assert.equal(isShortCompactThinking("第 1 行\n第 2 行\n第 3 行"), false);

  const prevLocale = useDesktopStore.getState().locale;
  useDesktopStore.setState({ locale: "zh" });
  try {
    // 1. 独立模式下，折叠态箭头朝右（-rotate-90）且展示摘要预览，不再渲染冗余品牌大图标
    const standaloneCollapsed = renderToStaticMarkup(
      React.createElement(SharedThinkingFold, {
        thinking: "先核对 Electron 主进程与 preload 的 IPC 通道定义。\n随后确认是否缺少兼容分支。",
        verbosity: "normal",
        defaultView: "normal",
        titleText: "思考过程"
      })
    );
    const standaloneBtn =
      standaloneCollapsed.match(/data-testid="thinking-fold-toggle"[\s\S]*?<\/button>/)?.[0] ?? "";
    assert.ok(standaloneBtn.includes("-rotate-90"), "思考折叠态箭头应与其他面板一致朝右");
    assert.equal(/(?:^|[\s"])rotate-90(?:[\s"]|$)/.test(standaloneBtn), false);
    assert.ok(standaloneCollapsed.includes("先核对 Electron 主进程与 preload 的 IPC 通道定义。"));
    assert.equal(standaloneCollapsed.includes("<svg class=\"h-4 w-4 shrink-0"), false);

    // 2. 多步时间线展开后：短思考直接内联展示，长思考展示具体摘要且提供「展开全部思考 (2)」一键开关
    const longStep1 = `${"先检查 desktop/src/main/index.ts 中 resolvePiAgentDir 的环境变量读取顺序。".repeat(3)} 收尾。`;
    const longStep2 = `${"再核对 package.json 依赖与构建产物的版本号差异。".repeat(3)} 收尾。`;
    const turnItems = groupMessagesIntoTurnItems([
      { id: "u-think", role: "user", text: "分析构建链路", timestamp: 1_000 },
      {
        id: "a-think-1",
        role: "assistant",
        thinking: "先快速列一下目录确认源码位置。",
        tools: [{ id: "t-a", name: "bash", argsSummary: "ls desktop/src", status: "done", durationMs: 50 }],
        timestamp: 2_000
      },
      {
        id: "a-think-2",
        role: "assistant",
        thinking: longStep1,
        tools: [{ id: "t-b", name: "bash", argsSummary: "grep -n PI_ desktop/src", status: "done", durationMs: 50 }],
        timestamp: 3_000
      },
      {
        id: "a-think-3",
        role: "assistant",
        thinking: longStep2,
        tools: [
          {
            id: "t-c",
            name: "bash",
            argsSummary: "node -v",
            status: "running",
            approval: { risk: "medium", reason: "Inspect runtime", status: "pending" }
          }
        ],
        timestamp: 4_000
      }
    ]);

    const group = turnItems[1].group;
    const workHtml = renderToStaticMarkup(
      React.createElement(AssistantTurnWorkFold, {
        group,
        locale: "zh",
        verbosity: "normal",
        defaultView: "normal"
      })
    );
    assert.ok(workHtml.includes('data-testid="thinking-compact-inline"'), "短思考在过程中应免折叠直出");
    assert.ok(workHtml.includes("先快速列一下目录确认源码位置。"));
    assert.ok(workHtml.includes('data-testid="work-fold-toggle-all-thinking"'), "多条长思考时应出现一键展开开关");
    assert.ok(workHtml.includes("展开全部思考 (2)"));
    assert.ok(workHtml.includes("先检查 desktop/src/main/index.ts 中 resolvePiAgentDir"));
    assert.ok(workHtml.includes("再核对 package.json 依赖与构建产物的版本号差异"));
    assert.equal(workHtml.includes(">思考过程<"), false, "紧凑过程折叠条不应出现空洞的「思考过程」标题");
  } finally {
    useDesktopStore.setState({ locale: prevLocale });
  }
});

test("M20: message_end 更新 modelLabel 与 activeModel，stopReason=error 提供可执行重试提示", async () => {
  const { useDesktopStore, reduceAgentEvent } = await loadRendererBundle();
  const { handlePiRpcEvent } = await loadPiRpcHandler();

  const emitted = [];
  const ctx = {
    sessionId: "s-model-end",
    cwd: "D:\\proj",
    explicitRepoRoot: undefined,
    permissionMode: "default",
    stagedStructuredEvents: [],
    activeTools: new Map(),
    toolMessageByCallId: new Map(),
    streamState: {
      isRunning: false,
      currentMessageId: null,
      lastAssistantMessageId: null,
      currentModelLabel: "router/auto",
      agentStartCounter: 0,
      settledCounter: 0
    },
    emit: (ev) => emitted.push(ev),
    respondDialog: () => {}
  };

  handlePiRpcEvent(ctx, { type: "agent_start" });
  handlePiRpcEvent(ctx, {
    type: "message_start",
    message: { role: "assistant", provider: "router", model: "auto" }
  });
  handlePiRpcEvent(ctx, {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "真实路由回复" }
  });
  handlePiRpcEvent(ctx, {
    type: "message_end",
    message: {
      role: "assistant",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      stopReason: "stop",
      usage: { input: 10, output: 20, totalTokens: 30 }
    }
  });

  const msgEndEv = emitted.find((e) => e.type === "message_end");
  assert.equal(msgEndEv?.modelLabel, "anthropic/claude-sonnet-4-6");
  assert.equal(ctx.streamState.currentModelLabel, "anthropic/claude-sonnet-4-6");

  let state = {
    ...useDesktopStore.getInitialState(),
    activeSessionId: "s-model-end",
    activeModel: { provider: "router", id: "auto" },
    sessions: [{ id: "s-model-end", cwd: "D:\\proj", path: "D:\\proj\\s.jsonl", isRunning: true, messageCount: 0, createdAt: "", updatedAt: "" }],
    messagesBySession: { "s-model-end": [] },
    sessionAccessOrder: ["s-model-end"],
    messageWindowBySession: {}
  };
  for (const ev of emitted) {
    state = { ...state, ...reduceAgentEvent(state, ev) };
  }
  const msg = state.messagesBySession["s-model-end"][0];
  assert.equal(msg.modelLabel, "anthropic/claude-sonnet-4-6");
  assert.deepEqual(state.activeModel, { provider: "anthropic", id: "claude-sonnet-4-6" });

  // stopReason=error 提供气泡操作指引，同时保留凭据错误标记与 retry cancelled
  emitted.length = 0;
  handlePiRpcEvent(ctx, { type: "message_start", message: { role: "assistant" } });
  handlePiRpcEvent(ctx, {
    type: "message_end",
    message: { role: "assistant", stopReason: "error", errorMessage: "upstream 503 timeout" }
  });
  const normalErr = emitted.find((e) => e.type === "error");
  assert.match(normalErr?.message ?? "", /upstream 503 timeout/);
  assert.match(normalErr?.message ?? "", /重试|编辑后重发/);

  emitted.length = 0;
  handlePiRpcEvent(ctx, { type: "message_start", message: { role: "assistant" } });
  handlePiRpcEvent(ctx, {
    type: "message_end",
    message: { role: "assistant", stopReason: "error", errorMessage: "401 unauthorized" }
  });
  assert.match(emitted.find((e) => e.type === "error")?.message ?? "", /^\[MODEL_AUTH_REJECTED\]/);

  emitted.length = 0;
  handlePiRpcEvent(ctx, { type: "message_start", message: { role: "assistant" } });
  handlePiRpcEvent(ctx, {
    type: "message_end",
    message: { role: "assistant", stopReason: "error", errorMessage: "retry cancelled" }
  });
  assert.equal(emitted.find((e) => e.type === "error")?.message, "retry cancelled");
});

test("M20: 冷启动取消 (disposition=aborted) 不误报 sendFailed 且绝不覆盖新草稿；ComposerQueueDock 按目录可用性展示按钮", async () => {
  const { useDesktopStore, executeComposerSubmit, ComposerQueueDock } = await loadRendererBundle();
  const prevWindow = globalThis.window;

  let resolveSend = null;
  let sendMode = "abort";
  const mockApi = {
    isElectron: true,
    platform: "win32",
    agentSend: () =>
      new Promise((resolve, reject) => {
        resolveSend = () => {
          if (sendMode === "abort") resolve({ accepted: true, disposition: "aborted" });
          else reject(new Error("real transport error"));
        };
      }),
    approvalsList: async () => [],
    sessionApprovalRulesList: async () => []
  };
  globalThis.window = { equaxis: mockApi, location: { search: "" } };

  const baseState = useDesktopStore.getInitialState();
  try {
    useDesktopStore.setState({
      ...baseState,
      cwd: "D:\\proj",
      activeSessionId: "s-cold-abort",
      activeSessionPath: "D:\\proj\\s.jsonl",
      sessions: [
        {
          id: "s-cold-abort",
          cwd: "D:\\proj",
          path: "D:\\proj\\s.jsonl",
          name: "Cold",
          isRunning: false,
          messageCount: 0,
          createdAt: "",
          updatedAt: ""
        }
      ],
      messagesBySession: { "s-cold-abort": [] },
      streamingSessionIds: []
    });

    // 1) 冷启动取消期间用户已输入新草稿 -> 不弹 sendFailed、不覆盖新草稿、撤回乐观用户气泡
    let draft = "first cold prompt";
    let attachments = [];
    let submitError = "stale-error";
    const submitPromise = executeComposerSubmit({
      mode: "code",
      locale: "zh",
      activeSessionId: "s-cold-abort",
      activeMessagesCount: 0,
      composerDraft: draft,
      attachments,
      reviewCommentsCount: 0,
      readComposerDraft: () => draft,
      readAttachments: () => attachments,
      setComposerDraft: (v) => { draft = v; },
      setAttachments: (u) => { attachments = typeof u === "function" ? u(attachments) : u; },
      setAttachmentErrors: () => {},
      setSubmitError: (err) => { submitError = err; },
      closeMenus: () => {},
      sendPrompt: useDesktopStore.getState().sendPrompt,
      compactSession: async () => true,
      setPermissionMode: async () => {},
      readPermissionNotice: () => useDesktopStore.getState().permissionNotice
    });
    assert.equal(draft, "");
    assert.equal(submitError, null);
    draft = "new draft typed during cold start";
    resolveSend();
    const okAborted = await submitPromise;
    assert.equal(okAborted, false);
    assert.equal(submitError, null, "冷启动主动中止不得弹出 sendFailed 错误横幅");
    assert.equal(draft, "new draft typed during cold start", "已有新草稿时绝不得覆写或拼接旧文本");
    assert.equal(useDesktopStore.getState().messagesBySession["s-cold-abort"].length, 0);

    // 2) 真实发送失败仍报错并保留/回滚草稿
    sendMode = "error";
    draft = "will fail";
    submitError = null;
    const failPromise = executeComposerSubmit({
      mode: "code",
      locale: "zh",
      activeSessionId: "s-cold-abort",
      activeMessagesCount: 0,
      composerDraft: draft,
      attachments: [],
      reviewCommentsCount: 0,
      readComposerDraft: () => draft,
      readAttachments: () => [],
      setComposerDraft: (v) => { draft = v; },
      setAttachments: () => {},
      setAttachmentErrors: () => {},
      setSubmitError: (err) => { submitError = err; },
      closeMenus: () => {},
      sendPrompt: useDesktopStore.getState().sendPrompt,
      compactSession: async () => true,
      setPermissionMode: async () => {},
      readPermissionNotice: () => useDesktopStore.getState().permissionNotice
    });
    resolveSend();
    const okFailed = await failPromise;
    assert.equal(okFailed, false);
    assert.match(submitError ?? "", /real transport error/);
    assert.equal(draft, "will fail");

    // 3) ComposerQueueDock 操作入口：moved/available 展示 rebind+discard；unavailable 或目标目录不可用仅展示 discard
    const qItems = [{ id: "q1", sessionId: "s-cold-abort", ownerCwd: "D:\\old", text: "wait", createdAt: 1 }];
    const movedAvailHtml = renderToStaticMarkup(
      React.createElement(ComposerQueueDock, {
        sessionId: "s-cold-abort",
        items: qItems,
        isRunning: false,
        hold: "moved",
        targetCwd: "D:\\new",
        targetCwdAvailable: true,
        locale: "zh",
        onRebind: async () => true,
        onDiscard: () => {},
        onSteer: () => {},
        onUpdate: () => {},
        onRemove: () => {}
      })
    );
    assert.ok(movedAvailHtml.includes('data-testid="queue-rebind"'));
    assert.ok(movedAvailHtml.includes('data-testid="queue-discard"'));

    const unavailableHtml = renderToStaticMarkup(
      React.createElement(ComposerQueueDock, {
        sessionId: "s-cold-abort",
        items: qItems,
        isRunning: false,
        hold: "unavailable",
        targetCwd: "D:\\deleted",
        targetCwdAvailable: false,
        locale: "zh",
        onRebind: async () => false,
        onDiscard: () => {},
        onSteer: () => {},
        onUpdate: () => {},
        onRemove: () => {}
      })
    );
    assert.equal(unavailableHtml.includes('data-testid="queue-rebind"'), false);
    assert.ok(unavailableHtml.includes('data-testid="queue-discard"'));
    assert.ok(unavailableHtml.includes("工作区目录已移除或不可用"));

    const restoredMismatchAvailHtml = renderToStaticMarkup(
      React.createElement(ComposerQueueDock, {
        sessionId: "s-cold-abort",
        items: qItems,
        isRunning: false,
        hold: "restored",
        targetCwd: "D:\\new",
        targetCwdAvailable: true,
        locale: "zh",
        onRebind: async () => true,
        onDiscard: () => {},
        onSteer: () => {},
        onUpdate: () => {},
        onRemove: () => {}
      })
    );
    assert.ok(restoredMismatchAvailHtml.includes('data-testid="queue-rebind"'));
    assert.ok(restoredMismatchAvailHtml.includes('data-testid="queue-discard"'));

    const movedMissingTargetHtml = renderToStaticMarkup(
      React.createElement(ComposerQueueDock, {
        sessionId: "s-cold-abort",
        items: qItems,
        isRunning: false,
        hold: "moved",
        targetCwd: "D:\\missing-new",
        targetCwdAvailable: false,
        locale: "zh",
        onRebind: async () => false,
        onDiscard: () => {},
        onSteer: () => {},
        onUpdate: () => {},
        onRemove: () => {}
      })
    );
    assert.equal(movedMissingTargetHtml.includes('data-testid="queue-rebind"'), false);
    assert.ok(movedMissingTargetHtml.includes('data-testid="queue-discard"'));
  } finally {
    useDesktopStore.setState(baseState);
    globalThis.window = prevWindow;
  }
});
