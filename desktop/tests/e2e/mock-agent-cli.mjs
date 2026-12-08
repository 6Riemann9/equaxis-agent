#!/usr/bin/env node
/**
 * 桌面端 Playwright E2E 可控 Mock Agent CLI：
 * - 同时支持 `--mode rpc`（Pi RPC NDJSON）与 `--acp`（ACP JSON-RPC 2.0）；
 * - 按需触发结构化工具审批请求（`#protocol/approval-events`）并响应批准/拒绝结果；
 * - 复用根仓 `createRuntimeHooksBridge` 真实触发 `hooks.json` 规则并将执行记录落盘至 `.pi/runtime/hooks-log.jsonl`。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..", "..");

const approvalEventsMod = await import(
  pathToFileURL(path.join(repoRoot, "packages", "protocol", "approval-events.mjs")).href
);
const hooksBridgeMod = await import(
  pathToFileURL(path.join(repoRoot, "src", "harness", "hooks-bridge.mjs")).href
);

const {
  EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
  createApprovalRequestEvent,
  encodeStructuredApprovalStatus
} = approvalEventsMod;
const { createRuntimeHooksBridge } = hooksBridgeMod;

function parseCliArgs(argv) {
  let mode = "rpc";
  let sessionFile = "";
  let sessionId = `mock-session-${crypto.randomUUID().slice(0, 8)}`;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--acp") {
      mode = "acp";
    } else if (token === "--mode" && i + 1 < argv.length) {
      mode = argv[i + 1] === "acp" ? "acp" : "rpc";
      i += 1;
    } else if (token === "--session" && i + 1 < argv.length) {
      sessionFile = argv[i + 1];
      i += 1;
    } else if (token === "--session-id" && i + 1 < argv.length) {
      sessionId = argv[i + 1];
      i += 1;
    }
  }

  return { mode, sessionFile, sessionId };
}

function writeJsonLine(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function extractPromptDirectives(rawPrompt) {
  const text = String(rawPrompt ?? "");
  const cleanPrompt = text
    .replace(/<equaxis_user_preferences>[\s\S]*?<\/equaxis_user_preferences>\s*/g, "")
    .replace(/<equaxis_plan_mode>[\s\S]*?<\/equaxis_plan_mode>\s*(?:User request:\s*)?/g, "")
    .replace(/<equaxis_command_instruction>[\s\S]*?<\/equaxis_command_instruction>\s*/gi, "")
    .replace(/<equaxis_quote>[\s\S]*?<\/equaxis_quote>\s*/gi, "")
    .trim();
  const wantsApproval = /\[E2E_APPROVAL\]/i.test(cleanPrompt);
  const wantsHighApproval = /\[E2E:APPROVAL_HIGH\]/i.test(cleanPrompt);
  const wantsHookTool = /\[E2E_HOOK_TOOL\]/i.test(cleanPrompt) || wantsApproval;
  const writeMatch = /\[E2E_WRITE_FILE:([^\]]+)\]/i.exec(cleanPrompt);
  const writeRelPath = writeMatch?.[1]?.trim() || "";
  const streamStallMatch = /\[E2E:STREAM_STALL(?::(\d+))?\]/i.exec(cleanPrompt);
  const wantsStreamStall = Boolean(streamStallMatch);
  const streamStallRecoverMs = streamStallMatch?.[1] ? Number(streamStallMatch[1]) : 0;
  const slowReplyMatch = /\[E2E:SLOW_REPLY:([^:\]]+)(?::(\d+))?\]/i.exec(cleanPrompt);
  const slowReplyTag = slowReplyMatch?.[1]?.trim() || "";
  const slowReplyDelayMs = slowReplyMatch?.[2] ? Number(slowReplyMatch[2]) : 600;
  const wantsCrashExit = /\[E2E:CRASH_EXIT\]/i.test(cleanPrompt);
  const wantsAbortFail = /\[E2E:ABORT_FAIL\]/i.test(cleanPrompt);
  const wantsEchoPid = /\[E2E:ECHO_PID\]/i.test(cleanPrompt);
  return {
    cleanPrompt,
    wantsApproval,
    wantsHighApproval,
    wantsHookTool,
    writeRelPath,
    wantsStreamStall,
    streamStallRecoverMs,
    slowReplyTag,
    slowReplyDelayMs,
    wantsCrashExit,
    wantsAbortFail,
    wantsEchoPid
  };
}

function safeWriteWorkspaceFile(cwd, relPath, content) {
  const root = path.resolve(cwd);
  const target = path.resolve(root, relPath);
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Refusing to write outside workspace: ${relPath}`);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf8");
  return target;
}

const cliOptions = parseCliArgs(process.argv.slice(2));
const cwd = path.resolve(process.cwd());
// 捕获目标工作区路径后立即释放 OS 进程工作目录句柄，避免 Windows 下卸载 Worktree 时因 CWD 占用报 Permission denied
try {
  process.chdir(os.tmpdir());
} catch {
  // 忽略切换工作目录异常
}
const hooksBridge = createRuntimeHooksBridge({ cwd, env: process.env });

if (cliOptions.mode === "acp") {
  runAcpServer();
} else {
  runRpcServer();
}

function runRpcServer() {
  let isStreaming = false;
  let turnAbortRequested = false;
  let currentPermissionMode =
    String(process.env.EQUAXIS_DESKTOP_PERMISSION_MODE || "default").trim() || "default";
  let activePromptChain = Promise.resolve();
  let activeWaiter = null;
  const pendingUiResponses = new Map();

  const createWaiter = (mode, timeoutMs, timeoutReason = "completed", abortFailArmed = false) => {
    let settled = false;
    let timer = null;
    let resolveFn = null;
    const promise = new Promise((resolve) => {
      resolveFn = resolve;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          waiter.finish(timeoutReason);
        }, timeoutMs);
        timer.unref?.();
      }
    });
    const waiter = {
      mode,
      abortFailArmed,
      promise,
      scheduleFinish(reason, delayMs) {
        if (settled) return;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        timer = setTimeout(() => {
          waiter.finish(reason);
        }, delayMs);
        timer.unref?.();
      },
      finish(reason) {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (activeWaiter === waiter) {
          activeWaiter = null;
        }
        resolveFn?.(reason);
      }
    };
    activeWaiter = waiter;
    return waiter;
  };

  const waitForUiResponse = (reqId, timeoutMs = 45_000) =>
    new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingUiResponses.delete(reqId);
        resolve({ cancelled: true, timedOut: true });
      }, timeoutMs);
      timer.unref?.();
      pendingUiResponses.set(reqId, (payload) => {
        clearTimeout(timer);
        resolve(payload);
      });
    });

  const emitTextChunks = async (chunks) => {
    for (const delta of chunks) {
      writeJsonLine({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta }
      });
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  };

  const executePromptTurn = async (message) => {
    isStreaming = true;
    turnAbortRequested = false;
    const {
      cleanPrompt,
      wantsApproval,
      wantsHighApproval,
      wantsHookTool,
      writeRelPath,
      wantsStreamStall,
      streamStallRecoverMs,
      slowReplyTag,
      slowReplyDelayMs,
      wantsCrashExit,
      wantsAbortFail,
      wantsEchoPid
    } = extractPromptDirectives(message);

    writeJsonLine({ type: "agent_start" });
    writeJsonLine({
      type: "message_start",
      message: { role: "assistant", provider: "mock", model: "mock-e2e-1" }
    });

    await hooksBridge
      .runEvent(
        "UserPromptSubmit",
        {
          cwd,
          sessionId: cliOptions.sessionId,
          promptSummary: cleanPrompt.slice(0, 200)
        },
        { cwd }
      )
      .catch(() => {});

    let replyChunks = [];
    let stopReason = "stop";
    let skipSettledEmit = false;

    if (wantsCrashExit) {
      await emitTextChunks(["即将触发模拟崩溃..."]);
      await new Promise((resolve) => setTimeout(resolve, 25));
      process.stderr.write(
        "FATAL_MOCK_CRASH: simulated worker panic line 1\nFATAL_MOCK_CRASH_CODE_17\n"
      );
      setTimeout(() => {
        process.exit(17);
      }, 40);
      return;
    }

    if (wantsStreamStall) {
      const stallWaitMs = streamStallRecoverMs > 0 ? streamStallRecoverMs : 60_000;
      const waiter = createWaiter("stall", 0, "completed", false);
      await emitTextChunks(["正在等待响应流..."]);
      waiter.scheduleFinish("completed", stallWaitMs);
      const reason = turnAbortRequested ? "aborted" : await waiter.promise;
      if (reason === "aborted") {
        stopReason = "aborted";
        replyChunks = [];
      } else if (streamStallRecoverMs > 0) {
        replyChunks = [" [STREAM_RECOVERED]"];
      }
    } else if (wantsAbortFail) {
      const waiter = createWaiter("abort_fail", 60_000, "completed", true);
      await emitTextChunks(["正在执行不可轻易中止任务..."]);
      const reason = await waiter.promise;
      if (reason === "preempted") {
        skipSettledEmit = true;
      } else if (reason === "abort_fail_done") {
        replyChunks = [" [ABORT_FAIL_SETTLED]"];
      }
    } else if (slowReplyTag) {
      const waiter = createWaiter("slow", 0, "completed", false);
      await emitTextChunks([`${slowReplyTag}:开始 `]);
      waiter.scheduleFinish("completed", Math.max(0, slowReplyDelayMs));
      const reason = turnAbortRequested ? "aborted" : await waiter.promise;
      if (reason === "aborted") {
        stopReason = "aborted";
        replyChunks = [`${slowReplyTag}:已中止`];
      } else {
        replyChunks = [`${slowReplyTag}:完成`];
      }
    } else if (wantsApproval || wantsHighApproval || wantsHookTool) {
      const isApprovalFlow = wantsApproval || wantsHighApproval;
      const toolCallId = `tc-e2e-${crypto.randomUUID().slice(0, 8)}`;
      const toolName = "bash";
      const commandText = wantsHighApproval
        ? "rm -rf /tmp/e2e-high-risk-target"
        : wantsApproval
          ? "rm -rf ./tmp-e2e-artifact"
          : "echo e2e-hook-check";

      writeJsonLine({
        type: "tool_execution_start",
        toolCallId,
        toolName,
        args: { command: commandText }
      });

      const preOutcome = await hooksBridge
        .runEvent(
          "PreToolUse",
          {
            cwd,
            sessionId: cliOptions.sessionId,
            toolCallId,
            toolName,
            target: toolName,
            toolInput: { command: commandText },
            risk: isApprovalFlow ? "high" : "low"
          },
          { cwd }
        )
        .catch(() => ({ blocked: false, executed: 0, reason: null }));

      if (preOutcome.blocked) {
        const blockText = preOutcome.reason || "Blocked by PreToolUse hook";
        writeJsonLine({
          type: "tool_execution_end",
          toolCallId,
          toolName,
          isError: true,
          result: blockText,
          durationMs: 12
        });
        replyChunks = [`[HOOK_BLOCKED] `, blockText];
      } else if (isApprovalFlow) {
        const approvalId = `apr-e2e-${crypto.randomUUID().slice(0, 8)}`;
        const uiReqId = `ui-${crypto.randomUUID().slice(0, 8)}`;
        const structuredEvent = createApprovalRequestEvent({
          approvalId,
          toolCallId,
          toolName,
          risk: "high",
          reason: "E2E high-risk bash execution requires explicit confirmation",
          summary: `${toolName}: ${commandText}`
        });

        writeJsonLine({
          type: "extension_ui_request",
          id: `status-${uiReqId}`,
          method: "setStatus",
          statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
          statusText: encodeStructuredApprovalStatus(structuredEvent)
        });

        writeJsonLine({
          type: "extension_ui_request",
          id: uiReqId,
          method: "select",
          title: `[approval:${approvalId}] High-risk ${toolName} action`,
          message: `Allow executing ${commandText}?`,
          options: ["Approve this call", "Deny"],
          timeout: 60_000
        });

        const uiResp = await waitForUiResponse(uiReqId);
        const approved =
          uiResp?.confirmed === true ||
          (typeof uiResp?.value === "string" &&
            /^(approve|allow|yes)/i.test(uiResp.value.trim()));

        await hooksBridge
          .runEvent(
            "PostToolUse",
            {
              cwd,
              sessionId: cliOptions.sessionId,
              toolCallId,
              toolName,
              target: toolName,
              isError: !approved,
              durationMs: 18
            },
            { cwd }
          )
          .catch(() => {});

        writeJsonLine({
          type: "tool_execution_end",
          toolCallId,
          toolName,
          isError: !approved,
          result: approved
            ? `Approved execution completed: ${commandText}`
            : "Denied by user via approval card",
          durationMs: 18
        });

        if (wantsHighApproval) {
          replyChunks = approved
            ? ["[APPROVAL_APPROVED] ", `[mode:${currentPermissionMode}] 高危工具审批已批准。`]
            : ["[APPROVAL_DENIED] ", `[mode:${currentPermissionMode}] 高危工具调用已被拦截拒绝。`];
        } else {
          replyChunks = approved
            ? ["[APPROVAL_APPROVED] ", "工具审批已批准，命令执行成功。"]
            : ["[APPROVAL_DENIED] ", "工具审批已被拒绝，已安全拦截执行。"];
        }
      } else {
        await hooksBridge
          .runEvent(
            "PostToolUse",
            {
              cwd,
              sessionId: cliOptions.sessionId,
              toolCallId,
              toolName,
              target: toolName,
              isError: false,
              durationMs: 10
            },
            { cwd }
          )
          .catch(() => {});

        writeJsonLine({
          type: "tool_execution_end",
          toolCallId,
          toolName,
          isError: false,
          result: `Hook executed (${preOutcome.executed} rule(s))`,
          durationMs: 10
        });
        replyChunks = [
          "[HOOK_TOOL_DONE] ",
          `工具 ${toolName} 已执行并触发 ${preOutcome.executed} 条 PreToolUse Hook。`
        ];
      }
    } else if (writeRelPath) {
      const target = safeWriteWorkspaceFile(
        cwd,
        writeRelPath,
        `// E2E generated file for ${writeRelPath}\nexport const e2eGenerated = true;\n`
      );
      replyChunks = [`[FILE_WRITTEN] `, `已写入工作区文件：${path.basename(target)}`];
    } else if (wantsEchoPid) {
      replyChunks = [
        `[MOCK_PID:${process.pid}] `,
        `Mock 助手已收到：${cleanPrompt || "(空消息)"}`
      ];
    } else {
      replyChunks = ["Mock 助手已收到：", cleanPrompt || "(空消息)"];
    }

    if (replyChunks.length > 0) {
      await emitTextChunks(replyChunks);
    }

    writeJsonLine({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason
      }
    });
    writeJsonLine({ type: "agent_end" });
    isStreaming = false;
    if (!skipSettledEmit) {
      writeJsonLine({ type: "agent_settled" });
    }
  };

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (msg.type === "extension_ui_response" && msg.id) {
      const resolver = pendingUiResponses.get(String(msg.id));
      if (resolver) {
        pendingUiResponses.delete(String(msg.id));
        resolver(msg);
      }
      return;
    }

    const id = msg.id;
    const type = String(msg.type ?? "");
    const respond = (data = {}, success = true, error) => {
      if (!id) return;
      writeJsonLine({
        type: "response",
        id,
        command: type,
        success,
        ...(success ? { data } : { error: error || "Unknown error" })
      });
    };

    if (type === "prompt") {
      const modeMatch = /^\/mode\s+(\S+)/i.exec(String(msg.message ?? "").trim());
      if (modeMatch) {
        currentPermissionMode = modeMatch[1].trim() || currentPermissionMode;
        respond({ disposition: "handled" });
        return;
      }
      if (activeWaiter && activeWaiter.mode === "abort_fail" && !activeWaiter.abortFailArmed) {
        activeWaiter.finish("preempted");
      }
      respond({ disposition: "started" });
      activePromptChain = activePromptChain.then(() => executePromptTurn(msg.message));
    } else if (type === "get_state") {
      respond({
        sessionId: cliOptions.sessionId,
        sessionFile: cliOptions.sessionFile || undefined,
        model: { provider: "mock", id: "mock-e2e-1" },
        thinkingLevel: "medium",
        isStreaming
      });
    } else if (type === "set_model") {
      respond({ provider: msg.provider || "mock", id: msg.modelId || "mock-e2e-1" });
    } else if (type === "set_thinking_level") {
      respond({});
    } else if (type === "get_available_models") {
      respond({
        models: [
          {
            provider: "mock",
            id: "mock-e2e-1",
            name: "Mock E2E Model",
            contextWindow: 128000,
            reasoning: true
          }
        ]
      });
    } else if (type === "get_commands") {
      respond({
        commands: [
          {
            name: "mode",
            description: "Switch session permission mode",
            source: "extension"
          }
        ]
      });
    } else if (type === "abort") {
      turnAbortRequested = true;
      for (const [reqId, resolver] of pendingUiResponses.entries()) {
        pendingUiResponses.delete(reqId);
        resolver({ cancelled: true });
      }
      if (activeWaiter && activeWaiter.mode === "abort_fail" && activeWaiter.abortFailArmed) {
        activeWaiter.abortFailArmed = false;
        respond({}, false, "simulated abort failure");
        activeWaiter.scheduleFinish("abort_fail_done", 80);
        return;
      }
      if (activeWaiter) {
        activeWaiter.finish("aborted");
      }
      isStreaming = false;
      respond({});
    } else {
      respond({});
    }
  });

  rl.on("close", () => {
    hooksBridge.dispose();
    process.exit(0);
  });
}

function runAcpServer() {
  let nextServerRpcId = 1;
  let currentMode = "default";
  const remoteSessionId = `acp-${cliOptions.sessionId}`;
  const pendingRpcResponses = new Map();

  const sendRequest = (method, params) =>
    new Promise((resolve) => {
      const id = nextServerRpcId++;
      pendingRpcResponses.set(String(id), resolve);
      writeJsonLine({ jsonrpc: "2.0", id, method, params });
    });

  const handlePromptAcp = async (rpcId, params) => {
    const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
    const promptText = blocks
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
    const {
      cleanPrompt,
      wantsApproval,
      wantsHighApproval,
      wantsHookTool,
      slowReplyTag,
      slowReplyDelayMs,
      wantsCrashExit,
      wantsEchoPid
    } = extractPromptDirectives(promptText);

    await hooksBridge
      .runEvent(
        "UserPromptSubmit",
        {
          cwd,
          sessionId: remoteSessionId,
          promptSummary: cleanPrompt.slice(0, 200)
        },
        { cwd }
      )
      .catch(() => {});

    if (wantsCrashExit) {
      process.stderr.write(
        "FATAL_MOCK_CRASH: simulated worker panic line 1\nFATAL_MOCK_CRASH_CODE_17\n"
      );
      setTimeout(() => process.exit(17), 40);
      return;
    }

    let replyText = wantsEchoPid
      ? `[MOCK_PID:${process.pid}] Mock ACP 回复：${cleanPrompt}`
      : `Mock ACP 回复：${cleanPrompt}`;

    if (slowReplyTag) {
      writeJsonLine({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: remoteSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `${slowReplyTag}:开始 ` }
          }
        }
      });
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, slowReplyDelayMs)));
      replyText = `${slowReplyTag}:完成`;
    } else if (wantsApproval || wantsHighApproval || wantsHookTool) {
      const isApprovalFlow = wantsApproval || wantsHighApproval;
      const commandText = wantsHighApproval
        ? "rm -rf /tmp/e2e-high-risk-target"
        : wantsApproval
          ? "rm -rf ./tmp-e2e-artifact"
          : "echo hook";
      const toolCallId = `acp-tc-${crypto.randomUUID().slice(0, 8)}`;
      writeJsonLine({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: remoteSessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId,
            title: "bash",
            kind: "execute",
            status: "in_progress",
            rawInput: { command: commandText }
          }
        }
      });

      await hooksBridge
        .runEvent(
          "PreToolUse",
          {
            cwd,
            sessionId: remoteSessionId,
            toolCallId,
            toolName: "bash",
            target: "bash",
            toolInput: { command: commandText },
            risk: isApprovalFlow ? "high" : "low"
          },
          { cwd }
        )
        .catch(() => {});

      let approved = true;
      if (isApprovalFlow) {
        const permResp = await sendRequest("session/request_permission", {
          sessionId: remoteSessionId,
          toolCall: {
            toolCallId,
            title: "bash",
            kind: "execute",
            rawInput: { command: commandText }
          },
          options: [
            { optionId: "allow", name: "Approve", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" }
          ]
        });
        approved = permResp?.outcome?.optionId === "allow";
      }

      writeJsonLine({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: remoteSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: approved ? "completed" : "failed",
            rawOutput: approved ? "Approved execution" : "Denied by user"
          }
        }
      });

      replyText = isApprovalFlow
        ? approved
          ? `[APPROVAL_APPROVED] ACP 审批已通过 (mode:${currentMode})`
          : `[APPROVAL_DENIED] ACP 审批已拒绝 (mode:${currentMode})`
        : "[HOOK_TOOL_DONE] ACP Hook 工具执行完成";
    }

    writeJsonLine({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: remoteSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: replyText }
        }
      }
    });

    writeJsonLine({
      jsonrpc: "2.0",
      id: rpcId,
      result: { stopReason: "end_turn" }
    });
  };

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (msg.id !== undefined && !msg.method) {
      const resolver = pendingRpcResponses.get(String(msg.id));
      if (resolver) {
        pendingRpcResponses.delete(String(msg.id));
        resolver(msg.result);
      }
      return;
    }

    if (msg.method === "initialize") {
      writeJsonLine({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "mock-equaxis-acp", version: "1.0.0" },
          agentCapabilities: {}
        }
      });
    } else if (msg.method === "session/new") {
      writeJsonLine({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: remoteSessionId,
          modes: { currentModeId: currentMode }
        }
      });
    } else if (msg.method === "session/set_mode") {
      currentMode = msg.params?.modeId || currentMode;
      writeJsonLine({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.method === "session/prompt") {
      void handlePromptAcp(msg.id, msg.params);
    } else if (msg.id !== undefined) {
      writeJsonLine({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  });

  rl.on("close", () => {
    hooksBridge.dispose();
    process.exit(0);
  });
}
