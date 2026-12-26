import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { isSameOrInside, assertSafePathSegments, resolveSafeRealPath } from "#protocol/path-safety";
import { ensureGitInfoExcludeRules, migrateLegacyPiAgentDirIfNeeded, resolveEquaxisAgentDir } from "#protocol/equaxis-paths";
import { PERMISSION_MODES, isValidPermissionMode } from "#protocol/permission";
import { redactSecretText } from "#protocol/secrets";
import { detectCurrentSandbox } from "#sandbox/probe";
import { killProcessTree } from "#sandbox/process-tree";
import {
  isAutoApproveAllowed,
  matchStagedStructuredApproval,
  resolveExtensionApprovalMeta
} from "../hub-daemon/pi-rpc-backend-helpers.mjs";
import {
  isAskUserDialogRequest,
  parseEquaxisStatusPayload
} from "../hub-daemon/rpc-helpers.mjs";
import { createPiRpcClient } from "../pi-adapter/index.mjs";

export const ACP_PROTOCOL_VERSION = 1;

export const JSON_RPC_ERRORS = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603
});

class JsonRpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = "JsonRpcError";
    this.code = code;
    this.data = data;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function makeSuccess(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function makeError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: "2.0", id: id ?? null, error: err };
}

function makeNotification(method, params) {
  return { jsonrpc: "2.0", method, params };
}

function defaultAgentVersion() {
  try {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    return String(pkg?.version || "0.6.0");
  } catch {
    return "0.6.0";
  }
}

function extractTextFromPromptBlocks(rawPrompt, rawMessage) {
  if (typeof rawPrompt === "string") {
    const trimmed = rawPrompt;
    if (!trimmed.trim()) {
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, "prompt must not be empty");
    }
    return {
      promptBlocks: [{ type: "text", text: trimmed }],
      text: trimmed,
      images: []
    };
  }

  if (rawPrompt === undefined && typeof rawMessage === "string") {
    if (!rawMessage.trim()) {
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, "message must not be empty");
    }
    return {
      promptBlocks: [{ type: "text", text: rawMessage }],
      text: rawMessage,
      images: []
    };
  }

  if (!Array.isArray(rawPrompt) || rawPrompt.length === 0) {
    throw new JsonRpcError(
      JSON_RPC_ERRORS.INVALID_PARAMS,
      "session/prompt requires a non-empty prompt array or string"
    );
  }

  const textParts = [];
  const images = [];

  for (const block of rawPrompt) {
    if (!isPlainObject(block) || typeof block.type !== "string") {
      throw new JsonRpcError(
        JSON_RPC_ERRORS.INVALID_PARAMS,
        "Each prompt content block must be an object with a string type"
      );
    }

    if (block.type === "text") {
      if (typeof block.text !== "string") {
        throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, "text block requires string text");
      }
      if (block.text.length > 0) {
        textParts.push(block.text);
      }
      continue;
    }

    if (block.type === "image") {
      if (typeof block.data !== "string" || typeof block.mimeType !== "string") {
        throw new JsonRpcError(
          JSON_RPC_ERRORS.INVALID_PARAMS,
          "image block requires string data and mimeType"
        );
      }
      images.push({
        type: "image",
        data: block.data,
        mimeType: block.mimeType
      });
      continue;
    }

    if (block.type === "resource" && isPlainObject(block.resource)) {
      const uri = typeof block.resource.uri === "string" ? block.resource.uri : "resource";
      const body = typeof block.resource.text === "string" ? block.resource.text : "";
      textParts.push(body ? `[resource: ${uri}]\n${body}` : `[resource: ${uri}]`);
      continue;
    }

    if (block.type === "resource_link" && typeof block.uri === "string") {
      const label = typeof block.name === "string" && block.name ? block.name : block.uri;
      textParts.push(`[resource_link: ${label} (${block.uri})]`);
    }
  }

  const text = textParts.join("\n");
  if (!text.trim() && images.length === 0) {
    throw new JsonRpcError(
      JSON_RPC_ERRORS.INVALID_PARAMS,
      "session/prompt must contain at least one non-empty text or image block"
    );
  }

  return { promptBlocks: rawPrompt, text, images };
}

function inferToolKind(toolName) {
  const name = String(toolName ?? "").toLowerCase();
  if (name === "read" || name === "ls" || name === "view") return "read";
  if (name === "write" || name === "edit" || name === "ast_rename") return "edit";
  if (name === "grep" || name === "grep_batch" || name === "find" || name === "search" || name === "tool_search") return "search";
  if (name === "bash" || name === "powershell" || name === "exec") return "execute";
  if (name.includes("crawl") || name.includes("fetch") || name.includes("web")) return "fetch";
  return "other";
}

function extractPiToolText(result) {
  if (typeof result === "string") return result;
  if (!isPlainObject(result)) return result == null ? "" : String(result);
  if (Array.isArray(result.content)) {
    const texts = result.content
      .map((item) => (isPlainObject(item) && item.type === "text" ? String(item.text ?? "") : ""))
      .filter(Boolean);
    if (texts.length > 0) return texts.join("\n");
  }
  if (typeof result.output === "string") return result.output;
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return String(result);
  }
}

export async function stopPiRpcProcessSafe(rpc) {
  if (!rpc) return;
  if (rpc.pendingRequests instanceof Map) {
    const entries = [...rpc.pendingRequests.values()];
    rpc.pendingRequests.clear();
    const stopErr = new Error("ACP Pi RPC client stopped");
    for (const entry of entries) {
      try {
        entry?.reject?.(stopErr);
      } catch {
        // catch-ok: ignore pending request rejection callback failure during ACP shutdown
      }
    }
  }

  const proc = rpc.process;
  const pid = proc?.pid;
  let exitTimer = null;
  let onProcExit = null;
  const exitObserved =
    proc && typeof proc.once === "function" && proc.exitCode === null && proc.signalCode === null
      ? new Promise((resolve) => {
          onProcExit = () => {
            if (exitTimer) {
              clearTimeout(exitTimer);
              exitTimer = null;
            }
            resolve(true);
          };
          proc.once("exit", onProcExit);
        })
      : Promise.resolve(Boolean(proc));
  try {
    rpc.stopReadingStdout?.();
  } catch {
    // catch-ok: ignore stdout reader cleanup error during ACP shutdown
  }
  if (pid) {
    // Redline #16: 先按 PID 终止整棵进程树，避免父进程先退出导致 Windows taskkill /T 漏杀孙进程
    await killProcessTree(pid, { signal: "SIGKILL" }).catch(() => {});
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      // taskkill 退出后 libuv 派发 ChildProcess 'exit' 存在短窗口竞态，等待确认退出避免误入 1s rpc.stop()
      await Promise.race([
        exitObserved,
        new Promise((resolve) => {
          exitTimer = setTimeout(() => {
            exitTimer = null;
            resolve(false);
          }, 250);
          exitTimer.unref?.();
        })
      ]);
    }
  }
  if (exitTimer) {
    clearTimeout(exitTimer);
    exitTimer = null;
  }
  if (onProcExit && typeof proc?.off === "function") {
    proc.off("exit", onProcExit);
  }
  if (!proc || (proc.exitCode === null && proc.signalCode === null)) {
    await rpc.stop?.().catch(() => {});
  }
  try {
    rpc.stopReadingStdout = null;
    rpc.process = null;
    rpc.pendingRequests?.clear?.();
  } catch {
    // catch-ok: custom rpc wrappers may expose read-only fields
  }
  try {
    proc?.stdin?.destroy?.();
    proc?.stdout?.destroy?.();
    proc?.stderr?.destroy?.();
  } catch {
    // catch-ok: ignore stream destroy race during ACP shutdown
  }
}

function createDefaultPiRunner(options = {}) {
  const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const defaultCliPath = path.join(packageRoot, "scripts", "equaxis.mjs");
  const cliPath = options.cliPath ?? (fs.existsSync(defaultCliPath) ? defaultCliPath : undefined);
  const runtimeProfile = options.runtimeProfile;
  const extraCliArgs = Array.isArray(options.cliArgs) ? options.cliArgs : [];
  const logDiag = options.onDiagnostic ?? ((msg) => process.stderr.write(`${msg}\n`));
  const isSandboxed =
    typeof options.isSandboxed === "function"
      ? () => Boolean(options.isSandboxed())
      : () => detectCurrentSandbox(process.env);

  function startAbortDrain(runnerState, timeoutMs = 5_000) {
    if (!runnerState?.rpc) return Promise.resolve({ settled: true, timedOut: false });
    if (runnerState.pendingAbort) return runnerState.pendingAbort;
    const { rpc } = runnerState;
    const proc = rpc.process;
    const p = new Promise((resolve) => {
      let done = false;
      let timer = null;
      let unsub = null;
      const finishDrain = (result) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        unsub?.();
        proc?.off?.("exit", onExit);
        resolve(result);
      };
      const onExit = () => finishDrain({ settled: true, timedOut: false });
      unsub = rpc.onEvent((raw) => {
        if (raw && typeof raw === "object" && String(raw.type ?? "") === "agent_settled") {
          finishDrain({ settled: true, timedOut: false });
        }
      });
      proc?.once?.("exit", onExit);
      timer = setTimeout(() => finishDrain({ settled: false, timedOut: true }), timeoutMs);
      timer.unref?.();
      void rpc.abort().catch(() => {
        // catch-ok: abort RPC may reject if child already exited during cancel drain
      });
    });
    runnerState.pendingAbort = p;
    return p;
  }

  async function ensureSessionRpc(session) {
    if (session.runnerState?.pendingAbort) {
      const drained = await session.runnerState.pendingAbort;
      if (session.runnerState) session.runnerState.pendingAbort = null;
      if (drained?.timedOut && session.runnerState?.rpc) {
        await stopPiRpcProcessSafe(session.runnerState.rpc);
        session.runnerState = null;
      }
    }
    if (
      session.runnerState?.rpc?.process &&
      session.runnerState.rpc.process.exitCode === null &&
      session.runnerState.rpc.process.signalCode === null &&
      session.runnerState.rpc.process.stdin?.writable &&
      !session.runnerState.rpc.process.stdin?.destroyed &&
      session.runnerState.mode === session.mode
    ) {
      return session.runnerState.rpc;
    }

    if (session.runnerState?.rpc) {
      await stopPiRpcProcessSafe(session.runnerState.rpc);
      session.runnerState = null;
    }

    const args = ["--no-banner", ...extraCliArgs];
    if (runtimeProfile && !args.some((a) => a === "--profile" || a.startsWith("--profile="))) {
      args.push("--profile", runtimeProfile);
    }

    const agentDir = resolveEquaxisAgentDir(undefined, process.env);
    const migration = migrateLegacyPiAgentDirIfNeeded({ env: process.env });
    if (migration?.reason === "error") {
      process.stderr.write(
        `[equaxis-acp] agentDir migration failed (${redactSecretText(String(migration.legacyDir ?? ""), { mode: "full" })} -> ${redactSecretText(String(migration.targetDir ?? ""), { mode: "full" })}): ${redactSecretText(String(migration.error ?? "unknown error"), { mode: "full" })}\n`
      );
    }
    const rpc = await createPiRpcClient({
      ...(cliPath ? { cliPath } : {}),
      cwd: session.cwd,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: agentDir,
        EQUAXIS_DESKTOP_PERMISSION_MODE: session.mode,
        EQUAXIS_ACP_SESSION_ID: session.id
      },
      args
    });

    await rpc.start();
    session.runnerState = {
      rpc,
      mode: session.mode
    };
    return rpc;
  }

  function respondExtensionUi(rpc, reqId, payload) {
    const stdin = rpc?.process?.stdin;
    if (!stdin || !stdin.writable || stdin.destroyed) return;
    try {
      stdin.write(JSON.stringify({ type: "extension_ui_response", id: reqId, ...payload }) + "\n");
    } catch (error) {
      logDiag(
        `[equaxis-acp] extension_ui_response write failed (${reqId}): ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  return {
    async runPrompt({ session, text, images, mode, signal, emit }) {
      const rpc = await ensureSessionRpc(session);
      if (signal.aborted) {
        return { stopReason: "cancelled" };
      }

      return await new Promise((resolve, reject) => {
        let settled = false;
        let promptAccepted = false;
        let lastErrorMessage = null;
        const stagedStructuredApprovals = [];
        const activeToolNames = new Map();
        const runnerState = session.runnerState;
        const proc = rpc.process;

        const finish = (outcome, error) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          proc?.off?.("exit", onProcExit);
          proc?.off?.("error", onProcError);
          if (runnerState?.activePrompt === activePrompt) {
            runnerState.activePrompt = null;
          }
          unsubscribe();
          if (error) {
            reject(error);
          } else {
            resolve(outcome);
          }
        };

        const activePrompt = {
          rejectForModeChange: () => {
            finish(null, new Error("Session mode changed while prompt was active"));
          }
        };
        if (runnerState) runnerState.activePrompt = activePrompt;

        const onProcExit = (code, exitSignal) => {
          if (signal.aborted) {
            finish({ stopReason: "cancelled" });
          } else {
            finish(null, new Error(`Pi RPC process exited unexpectedly (code=${code ?? "null"}${exitSignal ? `, signal=${exitSignal}` : ""})`));
          }
        };

        const onProcError = (err) => {
          finish(null, err instanceof Error ? err : new Error(String(err)));
        };

        const onAbort = () => {
          void startAbortDrain(runnerState);
          finish({ stopReason: "cancelled" });
        };

        const unsubscribe = rpc.onEvent((raw) => {
          if (!raw || typeof raw !== "object") return;
          const type = String(raw.type ?? "");
          if (type === "agent_start") {
            stagedStructuredApprovals.length = 0;
            promptAccepted = true;
          } else if (type === "turn_start" || type === "message_start") {
            promptAccepted = true;
          }

          if (type === "extension_ui_request") {
            const reqId = String(raw.id ?? "");
            const method = String(raw.method ?? "");
            if (method === "setStatus" && raw.statusKey === "equaxis.event") {
              const parsed = parseEquaxisStatusPayload(raw.statusKey, raw.statusText);
              if (parsed.kind === "clear_approvals") {
                stagedStructuredApprovals.length = 0;
              } else if (parsed.kind === "approval_resolved") {
                for (let i = stagedStructuredApprovals.length - 1; i >= 0; i -= 1) {
                  if (stagedStructuredApprovals[i].approvalId === parsed.resolved.approvalId) {
                    stagedStructuredApprovals.splice(i, 1);
                  }
                }
              } else if (parsed.kind === "approval") {
                stagedStructuredApprovals.push(parsed.structured);
                if (stagedStructuredApprovals.length > 32) stagedStructuredApprovals.shift();
              }
              return;
            }
            if (method === "confirm" || method === "select") {
              const rawTitle = String(raw.title ?? "");
              const rawMessage = String(raw.message ?? "");
              const hasRunningAskUser = [...activeToolNames.values()].some((n) => n === "ask_user");
              if (isAskUserDialogRequest(raw, method, hasRunningAskUser)) {
                respondExtensionUi(rpc, reqId, { cancelled: true });
                return;
              }
              const staged = matchStagedStructuredApproval(
                stagedStructuredApprovals,
                raw,
                reqId,
                rawTitle,
                rawMessage
              );
              const isWorkspaceTrustDialog =
                /(?:workspace\s+trust|工作区信任|untrusted\s+workspace|未受信工作区)/i.test(
                  `${rawTitle}\n${rawMessage}`
                );

              let allowAuto = false;
              if (mode === "plan" || mode === "dontAsk") {
                allowAuto = false;
              } else if (isWorkspaceTrustDialog) {
                allowAuto = mode === "zen" || (mode === "bypass" && isSandboxed());
              } else {
                // Redline #3: 与 Hub Daemon 保持一致的 fail-closed 审批判定，未知/无标签/中文弹窗默认按 high-risk 归类
                const meta = resolveExtensionApprovalMeta(staged, rawTitle, rawMessage, reqId);
                allowAuto = isAutoApproveAllowed(meta, mode, isSandboxed);
              }

              if (method === "confirm") {
                respondExtensionUi(rpc, reqId, allowAuto ? { confirmed: true } : { cancelled: true });
              } else {
                const opts = Array.isArray(raw.options) ? raw.options.map(String) : [];
                if (allowAuto && opts.length > 0) {
                  const chosen = opts.find((o) => /^(approve|allow|yes|once)/i.test(o.trim())) ?? opts[0];
                  respondExtensionUi(rpc, reqId, { value: chosen });
                } else {
                  respondExtensionUi(rpc, reqId, { cancelled: true });
                }
              }
            } else if (method === "input" || method === "editor") {
              respondExtensionUi(rpc, reqId, { cancelled: true });
            } else if (method === "notify") {
              logDiag(`[equaxis-acp:${session.id}] ${String(raw.message ?? "")}`);
            }
            return;
          }

          if (type === "message_update") {
            const ev = raw.assistantMessageEvent;
            if (!ev || typeof ev !== "object") return;
            if (ev.type === "text_delta" && typeof ev.delta === "string") {
              emit({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: ev.delta }
              });
            } else if (ev.type === "thinking_delta" && typeof ev.delta === "string") {
              emit({
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: ev.delta }
              });
            }
            return;
          }

          if (type === "tool_execution_start") {
            const toolCallId = String(raw.toolCallId ?? `tool_${Date.now()}`);
            const toolName = String(raw.toolName ?? "tool");
            activeToolNames.set(toolCallId, toolName);
            emit({
              sessionUpdate: "tool_call",
              toolCallId,
              title: toolName,
              kind: inferToolKind(toolName),
              status: "in_progress",
              rawInput: raw.args,
              _meta: { toolName }
            });
            return;
          }

          if (type === "tool_execution_update") {
            const toolCallId = String(raw.toolCallId ?? "");
            const outputText = extractPiToolText(raw.partialResult);
            emit({
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: "in_progress",
              rawOutput: raw.partialResult,
              ...(outputText
                ? { content: [{ type: "content", content: { type: "text", text: outputText } }] }
                : {})
            });
            return;
          }

          if (type === "tool_execution_end") {
            const toolCallId = String(raw.toolCallId ?? "");
            activeToolNames.delete(toolCallId);
            const outputText = extractPiToolText(raw.result);
            emit({
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: raw.isError ? "failed" : "completed",
              rawOutput: raw.result,
              ...(outputText
                ? { content: [{ type: "content", content: { type: "text", text: outputText } }] }
                : {}),
              ...(typeof raw.durationMs === "number" ? { _meta: { durationMs: raw.durationMs } } : {})
            });
            return;
          }

          if (type === "message_end" && raw.message?.role === "assistant") {
            if (raw.message.stopReason === "error" && raw.message.errorMessage) {
              lastErrorMessage = String(raw.message.errorMessage);
            } else {
              lastErrorMessage = null;
            }
            return;
          }

          if (type === "agent_settled") {
            if (!promptAccepted && !signal.aborted && raw.aborted === true) {
              return;
            }
            if (signal.aborted) {
              finish({ stopReason: "cancelled" });
            } else if (lastErrorMessage) {
              finish(null, new Error(lastErrorMessage));
            } else {
              finish({ stopReason: "end_turn" });
            }
          }
        });

        proc?.once?.("exit", onProcExit);
        proc?.once?.("error", onProcError);
        signal.addEventListener("abort", onAbort, { once: true });

        void rpc
          .prompt(text, images.length > 0 ? images : undefined)
          .then((disposition) => {
            promptAccepted = true;
            if (disposition === "handled") {
              finish({ stopReason: signal.aborted ? "cancelled" : "end_turn" });
            }
          })
          .catch((err) => {
            finish(null, err instanceof Error ? err : new Error(String(err)));
          });
      });
    },

    async cancel({ session }) {
      if (session.runnerState?.rpc) {
        void startAbortDrain(session.runnerState);
      }
    },

    async setMode({ session, mode }) {
      if (session.runnerState && session.runnerState.mode !== mode) {
        // 权限模式变化时先终止在途 prompt，再重启底层 Pi RPC 子进程以注入新模式环境变量
        session.runnerState.activePrompt?.rejectForModeChange?.();
        await stopPiRpcProcessSafe(session.runnerState.rpc);
        session.runnerState = null;
      }
    },

    async disposeSession({ session }) {
      if (session.runnerState?.rpc) {
        await stopPiRpcProcessSafe(session.runnerState.rpc);
        session.runnerState = null;
      }
    }
  };
}

function normalizeRunner(customRunner, options) {
  if (typeof customRunner === "function") {
    return { runPrompt: customRunner };
  }
  if (isPlainObject(customRunner)) {
    const runFn = customRunner.runPrompt ?? customRunner.run ?? customRunner.prompt;
    if (typeof runFn !== "function") {
      throw new TypeError("ACP custom runner object must expose runPrompt(ctx), run(ctx), or prompt(ctx)");
    }
    return {
      runPrompt: runFn.bind(customRunner),
      cancel: typeof customRunner.cancel === "function" ? customRunner.cancel.bind(customRunner) : undefined,
      setMode: typeof customRunner.setMode === "function" ? customRunner.setMode.bind(customRunner) : undefined,
      disposeSession:
        typeof customRunner.disposeSession === "function"
          ? customRunner.disposeSession.bind(customRunner)
          : undefined,
      dispose: typeof customRunner.dispose === "function" ? customRunner.dispose.bind(customRunner) : undefined
    };
  }
  return createDefaultPiRunner(options);
}

/**
 * 创建遵循 ACP（Agent Client Protocol）JSON-RPC 2.0 协议的逻辑服务端实例。
 */
export function createAcpServer(options = {}) {
  const supportedProtocolVersion = options.supportedProtocolVersion ?? ACP_PROTOCOL_VERSION;
  const agentInfo = Object.freeze({
    name: options.agentInfo?.name ?? "equaxis",
    title: options.agentInfo?.title ?? "Equaxis Agent",
    version: options.agentInfo?.version ?? defaultAgentVersion()
  });
  const agentCapabilities = Object.freeze({
    loadSession: false,
    promptCapabilities: {
      image: true,
      audio: false,
      embeddedContext: true
    },
    mcpCapabilities: {
      http: false,
      sse: false
    },
    sessionCapabilities: {}
  });

  const allowedRoots = Array.isArray(options.allowedRoots)
    ? options.allowedRoots.map((root) => {
        const resolved = path.resolve(String(root));
        try {
          return resolveSafeRealPath(resolved, resolved);
        } catch {
          return resolved;
        }
      })
    : null;
  const logDiag =
    typeof options.onDiagnostic === "function"
      ? options.onDiagnostic
      : (msg) => process.stderr.write(`${msg}\n`);
  const onNotification = typeof options.onNotification === "function" ? options.onNotification : () => {};
  const ownPackageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const runner = normalizeRunner(options.runner, {
    ...options,
    onDiagnostic: logDiag
  });

  const sessions = new Map();
  let initialized = false;
  let negotiatedProtocolVersion = supportedProtocolVersion;
  let clientInfo = null;
  let clientCapabilities = {};
  let disposed = false;

  function emitNotification(method, params) {
    if (disposed) return;
    try {
      onNotification(makeNotification(method, params));
    } catch (error) {
      logDiag(`[equaxis-acp] notification sink failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function validateSessionCwd(rawCwd) {
    if (typeof rawCwd !== "string" || !rawCwd.trim() || rawCwd.includes("\0")) {
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, "session/new requires a valid non-empty cwd string");
    }
    try {
      assertSafePathSegments(rawCwd, { allowAbsolute: true });
    } catch (error) {
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, error instanceof Error ? error.message : String(error));
    }
    if (!path.isAbsolute(rawCwd)) {
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `cwd must be an absolute path: ${rawCwd}`);
    }

    const resolvedCwd = path.resolve(rawCwd);
    let stat;
    try {
      stat = fs.statSync(resolvedCwd);
    } catch {
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `cwd does not exist: ${resolvedCwd}`);
    }
    if (!stat.isDirectory()) {
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `cwd is not a directory: ${resolvedCwd}`);
    }

    const realCwd = resolveSafeRealPath(resolvedCwd, resolvedCwd);
    if (allowedRoots && allowedRoots.length > 0) {
      const permitted = allowedRoots.some((root) => isSameOrInside(root, realCwd));
      if (!permitted) {
        throw new JsonRpcError(
          JSON_RPC_ERRORS.INVALID_PARAMS,
          `cwd is outside allowed workspace roots: ${resolvedCwd}`
        );
      }
    }
    return { resolvedCwd, realCwd };
  }

  function requireSession(params) {
    if (!isPlainObject(params)) {
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, "params must be a JSON object");
    }
    const sessionId = params.sessionId;
    if (typeof sessionId !== "string" || !sessionId.trim()) {
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, "sessionId must be a non-empty string");
    }
    const session = sessions.get(sessionId);
    if (!session) {
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Unknown sessionId: ${sessionId}`);
    }
    return session;
  }

  async function handleInitialize(params) {
    if (params !== undefined && !isPlainObject(params)) {
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, "initialize params must be an object");
    }
    const safeParams = params ?? {};
    const requestedVersion = safeParams.protocolVersion;
    if (requestedVersion !== undefined) {
      if (typeof requestedVersion === "number") {
        if (!Number.isInteger(requestedVersion) || requestedVersion < 1) {
          throw new JsonRpcError(
            JSON_RPC_ERRORS.INVALID_PARAMS,
            `Invalid protocolVersion: ${String(requestedVersion)}`
          );
        }
        negotiatedProtocolVersion = Math.min(requestedVersion, supportedProtocolVersion);
      } else if (typeof requestedVersion === "string") {
        if (!requestedVersion.trim()) {
          throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, "protocolVersion string must not be empty");
        }
        negotiatedProtocolVersion = supportedProtocolVersion;
      } else {
        throw new JsonRpcError(
          JSON_RPC_ERRORS.INVALID_PARAMS,
          `Unsupported protocolVersion type: ${typeof requestedVersion}`
        );
      }
    } else {
      negotiatedProtocolVersion = supportedProtocolVersion;
    }

    if (safeParams.clientCapabilities !== undefined && !isPlainObject(safeParams.clientCapabilities)) {
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, "clientCapabilities must be an object");
    }

    initialized = true;
    clientCapabilities = safeParams.clientCapabilities ?? {};
    clientInfo = isPlainObject(safeParams.clientInfo) ? safeParams.clientInfo : null;

    return {
      protocolVersion: negotiatedProtocolVersion,
      agentCapabilities,
      agentInfo,
      authMethods: []
    };
  }

  async function handleSessionNew(params) {
    if (!isPlainObject(params)) {
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, "session/new requires a params object");
    }

    const { resolvedCwd, realCwd } = validateSessionCwd(params.cwd);
    if (params.mcpServers !== undefined && !Array.isArray(params.mcpServers)) {
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, "mcpServers must be an array");
    }

    const initialMode = params.modeId ?? params.mode ?? "default";
    if (!isValidPermissionMode(initialMode)) {
      throw new JsonRpcError(
        JSON_RPC_ERRORS.INVALID_PARAMS,
        `Invalid permission mode "${String(initialMode)}": expected default | acceptEdits | plan | auto | dontAsk | bypass | zen`
      );
    }
    ensureGitInfoExcludeRules(realCwd, { ownPackageRoot });

    const sessionId = `acp_${crypto.randomUUID()}`;
    const session = {
      id: sessionId,
      cwd: resolvedCwd,
      realCwd,
      mode: initialMode,
      mcpServers: params.mcpServers ?? [],
      createdAt: new Date().toISOString(),
      activePrompt: null,
      runnerState: null
    };
    sessions.set(sessionId, session);

    return {
      sessionId,
      modes: {
        currentModeId: session.mode,
        availableModes: PERMISSION_MODES.map((m) => ({
          id: m.id,
          name: m.label,
          description: m.description
        }))
      }
    };
  }

  async function handleSessionSetMode(params) {
    const session = requireSession(params);
    const modeId = params.modeId ?? params.mode;
    if (!isValidPermissionMode(modeId)) {
      throw new JsonRpcError(
        JSON_RPC_ERRORS.INVALID_PARAMS,
        `Invalid permission mode "${String(modeId)}": expected default | acceptEdits | plan | auto | dontAsk | bypass | zen`
      );
    }

    session.mode = modeId;
    if (runner.setMode) {
      await runner.setMode({ session, mode: modeId });
    }

    emitNotification("session/update", {
      sessionId: session.id,
      update: {
        sessionUpdate: "current_mode_update",
        currentModeId: modeId
      }
    });

    return {
      modeId,
      currentModeId: modeId
    };
  }

  async function handleSessionPrompt(params, requestId) {
    const session = requireSession(params);
    if (session.activePrompt) {
      throw new JsonRpcError(
        JSON_RPC_ERRORS.INVALID_PARAMS,
        `Session ${session.id} already has an active prompt`
      );
    }

    const { promptBlocks, text, images } = extractTextFromPromptBlocks(params.prompt, params.message);
    const abortController = new AbortController();
    const activePrompt = {
      requestId,
      abortController,
      cancelled: false
    };
    session.activePrompt = activePrompt;

    const emit = (update) => {
      if (!isPlainObject(update) || typeof update.sessionUpdate !== "string") {
        throw new Error("ACP session/update payload must include string sessionUpdate");
      }
      emitNotification("session/update", {
        sessionId: session.id,
        update
      });
    };

    try {
      const outcome = await runner.runPrompt({
        session,
        prompt: promptBlocks,
        text,
        images,
        mode: session.mode,
        signal: abortController.signal,
        emit,
        requestId
      });

      if (activePrompt.cancelled || abortController.signal.aborted) {
        return { stopReason: "cancelled" };
      }

      const stopReason =
        isPlainObject(outcome) && typeof outcome.stopReason === "string" && outcome.stopReason
          ? outcome.stopReason
          : "end_turn";
      return { stopReason };
    } catch (error) {
      if (activePrompt.cancelled || abortController.signal.aborted) {
        return { stopReason: "cancelled" };
      }
      throw error;
    } finally {
      if (session.activePrompt === activePrompt) {
        session.activePrompt = null;
      }
    }
  }

  async function handleSessionCancel(params, isNotification) {
    if (!isPlainObject(params) || typeof params.sessionId !== "string" || !params.sessionId.trim()) {
      if (isNotification) {
        logDiag("[equaxis-acp] ignoring session/cancel notification without valid sessionId");
        return null;
      }
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, "session/cancel requires sessionId");
    }

    const session = sessions.get(params.sessionId);
    if (!session) {
      if (isNotification) {
        logDiag(`[equaxis-acp] ignoring session/cancel for unknown session ${params.sessionId}`);
        return null;
      }
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Unknown sessionId: ${params.sessionId}`);
    }

    const active = session.activePrompt;
    if (active) {
      active.cancelled = true;
      active.abortController.abort(new Error("Cancelled by session/cancel"));
      if (runner.cancel) {
        Promise.resolve(runner.cancel({ session, signal: active.abortController.signal })).catch((err) => {
          logDiag(`[equaxis-acp] runner cancel error: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
    }

    return isNotification ? null : { cancelled: Boolean(active) };
  }

  async function handleMessage(message) {
    if (!isPlainObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string" || !message.method) {
      return makeError(
        isPlainObject(message) ? (message.id ?? null) : null,
        JSON_RPC_ERRORS.INVALID_REQUEST,
        "Invalid JSON-RPC 2.0 request"
      );
    }

    const hasId = message.id !== undefined && message.id !== null;
    if (message.id !== undefined && message.id !== null && typeof message.id !== "string" && typeof message.id !== "number") {
      return makeError(null, JSON_RPC_ERRORS.INVALID_REQUEST, "JSON-RPC id must be string, number, or null");
    }

    const { id, method, params } = message;

    try {
      if (method === "notifications/initialized" || method === "initialized") {
        return hasId ? makeSuccess(id, {}) : null;
      }
      if (method === "ping") {
        return hasId ? makeSuccess(id, {}) : null;
      }
      if (method === "initialize") {
        const result = await handleInitialize(params);
        return hasId ? makeSuccess(id, result) : null;
      }
      if (method === "session/new") {
        const result = await handleSessionNew(params);
        return hasId ? makeSuccess(id, result) : null;
      }
      if (method === "session/set_mode") {
        const result = await handleSessionSetMode(params);
        return hasId ? makeSuccess(id, result) : null;
      }
      if (method === "session/prompt") {
        const result = await handleSessionPrompt(params, id);
        return hasId ? makeSuccess(id, result) : null;
      }
      if (method === "session/cancel") {
        const result = await handleSessionCancel(params, !hasId);
        return hasId ? makeSuccess(id, result) : null;
      }

      if (!hasId) {
        // JSON-RPC 2.0 规定对未知通知不返回任何错误响应
        return null;
      }
      return makeError(id, JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`);
    } catch (error) {
      if (!hasId) {
        logDiag(`[equaxis-acp] notification "${method}" failed: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      }
      if (error instanceof JsonRpcError) {
        return makeError(id, error.code, error.message, error.data);
      }
      return makeError(
        id,
        JSON_RPC_ERRORS.INTERNAL_ERROR,
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  async function handleRawLine(line) {
    const trimmed = String(line ?? "").replace(/\r$/, "").trim();
    if (!trimmed) return null;

    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return makeError(null, JSON_RPC_ERRORS.PARSE_ERROR, "Parse error: invalid JSON");
    }

    return await handleMessage(parsed);
  }

  async function dispose() {
    if (disposed) return;
    disposed = true;

    const allSessions = [...sessions.values()];
    sessions.clear();
    await Promise.all(
      allSessions.map(async (session) => {
        if (session.activePrompt) {
          session.activePrompt.cancelled = true;
          session.activePrompt.abortController.abort(new Error("ACP server disposed"));
        }
        if (runner.disposeSession) {
          await runner.disposeSession({ session }).catch(() => {});
        }
      })
    );
    if (runner.dispose) {
      await runner.dispose().catch(() => {});
    }
  }

  return Object.freeze({
    agentInfo,
    agentCapabilities,
    get initialized() {
      return initialized;
    },
    get protocolVersion() {
      return negotiatedProtocolVersion;
    },
    get clientInfo() {
      return clientInfo;
    },
    get clientCapabilities() {
      return clientCapabilities;
    },
    getSession(sessionId) {
      const s = sessions.get(sessionId);
      if (!s) return null;
      return {
        id: s.id,
        cwd: s.cwd,
        realCwd: s.realCwd,
        mode: s.mode,
        createdAt: s.createdAt,
        isPromptActive: Boolean(s.activePrompt)
      };
    },
    listSessions() {
      return [...sessions.keys()].map((id) => this.getSession(id)).filter(Boolean);
    },
    handleMessage,
    handleRawLine,
    dispose
  });
}

/**
 * 启动基于 NDJSON over stdio 的 ACP JSON-RPC 2.0 服务端。
 * 严格隔离 stdout 仅输出协议帧，所有日志与诊断信息定向至 stderr。
 */
export function runAcpStdioServer(options = {}) {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errorOutput = options.errorOutput ?? process.stderr;

  // 持有原始 stdout write 引用，避免外部误调用 console.log / stdout.write 污染协议流
  const rawOutputWrite = output.write.bind(output);
  const ownsProcessStdout = output === process.stdout;
  const prevStdoutWrite = ownsProcessStdout ? process.stdout.write : null;

  if (ownsProcessStdout) {
    process.stdout.write = (chunk, encoding, callback) => {
      if (typeof encoding === "function") {
        return errorOutput.write(chunk, encoding);
      }
      return errorOutput.write(chunk, encoding, callback);
    };
  }

  const writeFrame = (payload) => {
    if (!payload) return;
    const serialized = `${JSON.stringify(payload)}\n`;
    rawOutputWrite(serialized, "utf8");
  };

  const server = createAcpServer({
    ...options,
    onDiagnostic:
      options.onDiagnostic ??
      ((line) => {
        errorOutput.write(`${String(line).replace(/\n$/, "")}\n`, "utf8");
      }),
    onNotification: (notification) => {
      writeFrame(notification);
    }
  });

  const rl = readline.createInterface({
    input,
    crlfDelay: Infinity,
    terminal: false
  });

  let closed = false;
  let resolveClosed;
  const closedPromise = new Promise((resolve) => {
    resolveClosed = resolve;
  });

  const inFlightTasks = new Set();

  rl.on("line", (line) => {
    // 并发派发每行请求，保证 session/prompt 运行期间仍能实时响应 session/cancel
    const task = (async () => {
      try {
        const response = await server.handleRawLine(line);
        if (response && !closed) {
          writeFrame(response);
        }
      } catch (error) {
        errorOutput.write(
          `[equaxis-acp] unhandled line error: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`
        );
      }
    })();
    inFlightTasks.add(task);
    void task.finally(() => {
      inFlightTasks.delete(task);
    });
  });

  async function close() {
    if (closed) return;
    closed = true;

    try {
      rl.close();
    } catch {
      // catch-ok: ignore readline close race during ACP stdio teardown
    }

    if (ownsProcessStdout && prevStdoutWrite) {
      process.stdout.write = prevStdoutWrite;
    }

    await server.dispose();
    await Promise.allSettled([...inFlightTasks]);
    resolveClosed();
  }

  const onInputEnd = () => {
    void close();
  };
  input.once("end", onInputEnd);
  input.once("close", onInputEnd);

  if (options.handleSignals !== false && input === process.stdin) {
    const onSignal = () => {
      void close().then(() => {
        process.exit(0);
      });
    };
    process.once("SIGTERM", onSignal);
    process.once("SIGINT", onSignal);
  }

  return {
    server,
    close,
    closed: closedPromise
  };
}
