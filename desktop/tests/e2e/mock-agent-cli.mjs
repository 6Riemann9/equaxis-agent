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
    .trim();
  const wantsApproval = /\[E2E_APPROVAL\]/i.test(cleanPrompt);
  const wantsHookTool = /\[E2E_HOOK_TOOL\]/i.test(cleanPrompt) || wantsApproval;
  const writeMatch = /\[E2E_WRITE_FILE:([^\]]+)\]/i.exec(cleanPrompt);
  const writeRelPath = writeMatch?.[1]?.trim() || "";
  return { cleanPrompt, wantsApproval, wantsHookTool, writeRelPath };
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
  let activePromptChain = Promise.resolve();
  const pendingUiResponses = new Map();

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
    const { cleanPrompt, wantsApproval, wantsHookTool, writeRelPath } =
      extractPromptDirectives(message);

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

    if (wantsApproval || wantsHookTool) {
      const toolCallId = `tc-e2e-${crypto.randomUUID().slice(0, 8)}`;
      const toolName = "bash";
      const commandText = wantsApproval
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
            risk: wantsApproval ? "high" : "low"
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
      } else if (wantsApproval) {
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

        replyChunks = approved
          ? ["[APPROVAL_APPROVED] ", "工具审批已批准，命令执行成功。"]
          : ["[APPROVAL_DENIED] ", "工具审批已被拒绝，已安全拦截执行。"];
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
    } else {
      replyChunks = ["Mock 助手已收到：", cleanPrompt || "(空消息)"];
    }

    await emitTextChunks(replyChunks);

    writeJsonLine({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "stop"
      }
    });
    writeJsonLine({ type: "agent_end" });
    isStreaming = false;
    writeJsonLine({ type: "agent_settled" });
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
      respond({ commands: [] });
    } else if (type === "abort") {
      for (const [reqId, resolver] of pendingUiResponses.entries()) {
        pendingUiResponses.delete(reqId);
        resolver({ cancelled: true });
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
    const { cleanPrompt, wantsApproval, wantsHookTool } = extractPromptDirectives(promptText);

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

    let replyText = `Mock ACP 回复：${cleanPrompt}`;

    if (wantsApproval || wantsHookTool) {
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
            rawInput: { command: wantsApproval ? "rm -rf ./tmp-e2e-artifact" : "echo hook" }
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
            toolInput: { command: wantsApproval ? "rm -rf ./tmp-e2e-artifact" : "echo hook" },
            risk: wantsApproval ? "high" : "low"
          },
          { cwd }
        )
        .catch(() => {});

      let approved = true;
      if (wantsApproval) {
        const permResp = await sendRequest("session/request_permission", {
          sessionId: remoteSessionId,
          toolCall: {
            toolCallId,
            title: "bash",
            kind: "execute",
            rawInput: { command: "rm -rf ./tmp-e2e-artifact" }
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

      replyText = wantsApproval
        ? approved
          ? "[APPROVAL_APPROVED] ACP 审批已通过"
          : "[APPROVAL_DENIED] ACP 审批已拒绝"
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
