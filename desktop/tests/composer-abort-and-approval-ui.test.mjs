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
            'export { SharedToolCard, InlineApprovalsBar } from "./src/renderer/components/chat/ChatMessageShared.tsx";',
            'export { ChatApprovalsBar } from "./src/renderer/components/ChatApprovalsBar.tsx";',
            'export { AgentActivityBar } from "./src/renderer/components/AgentActivityBar.tsx";',
            'export { ChatModeView, ChatMessageItem } from "./src/renderer/components/ChatModeView.tsx";',
            'export { MessageRow } from "./src/renderer/components/ChatThreadPane.tsx";'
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
