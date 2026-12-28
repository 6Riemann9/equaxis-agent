import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { extractTraceEnv, injectTraceEnv } from "#observability";
import { createSandboxSpec } from "#protocol/sandbox-spec";
import { executeInSandbox } from "#sandbox/executor";
import { buildSanitizedEnv } from "#sandbox/os-backends";
import { killProcessTree, spawnTracked } from "#sandbox/process-tree";
import { diffWorktree, inspectWorktreeDirty, prepareWorktreeSandbox, removeWorktree } from "#sandbox/worktree";
import { loadEquaxisConfig } from "./equaxis-config.mjs";
import { loadModelCatalog, teammateModelArgs } from "./model-slots.mjs";
import { resolveProjectRuntimeDir } from "#protocol/equaxis-paths";

export function resolveExternalApprovalPaths({ projectRoot, config }) {
  const approval = config?.reliability?.approval;
  const externalPolicy = String(approval?.externalEditPolicy ?? "prompt").trim().toLowerCase();
  if (externalPolicy === "deny") {
    return { writable: [], readOnly: [] };
  }
  const rawRoots = Array.isArray(approval?.externalEditRoots) ? approval.externalEditRoots : [];
  const resolved = [];
  for (const raw of rawRoots) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed) continue;
    const abs = trimmed === "<workspace>" ? path.resolve(projectRoot) : path.resolve(projectRoot, trimmed);
    if (!resolved.includes(abs)) resolved.push(abs);
  }
  return externalPolicy === "auto"
    ? { writable: resolved, readOnly: [] }
    : { writable: [], readOnly: resolved };
}

function mergeUniqueSandboxPaths(basePaths = [], extraPaths = [], projectRoot = process.cwd()) {
  const out = [];
  for (const item of [...basePaths, ...extraPaths]) {
    const trimmed = typeof item === "string" ? item.trim() : "";
    if (!trimmed) continue;
    const abs = path.resolve(projectRoot, trimmed);
    if (!out.includes(abs)) out.push(abs);
  }
  return out;
}

function resolveSubagentTraceContext(baseEnv, optionsTrace, taskTrace) {
  const fromEnv = extractTraceEnv(baseEnv);
  const opt = typeof optionsTrace === "function" ? optionsTrace() : optionsTrace;
  const t = taskTrace && typeof taskTrace === "object" ? taskTrace : {};
  const traceId = t.traceId ?? opt?.traceId ?? fromEnv.traceId;
  const parentSpanId = t.parentSpanId ?? t.spanId ?? opt?.parentSpanId ?? opt?.spanId ?? fromEnv.parentSpanId;
  const sessionId = t.sessionId ?? opt?.sessionId ?? fromEnv.sessionId;
  return {
    ...(traceId ? { traceId } : {}),
    ...(parentSpanId ? { parentSpanId } : {}),
    ...(sessionId ? { sessionId } : {})
  };
}

function prepareSubagentIsolation({ projectRoot, cwd, baseEnv, id, isolation = {}, traceContext = {} }) {
  const safeId = String(id ?? "subagent").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "subagent";
  const outputRoot = resolveProjectRuntimeDir(projectRoot, {
    rawDir: isolation.outputRoot,
    defaultSubdir: "isolated"
  });
  const outputDir = path.resolve(outputRoot, "subagent", safeId);
  fs.mkdirSync(outputDir, { recursive: true });
  const resolvedExtra = typeof isolation.extraEnv === "function" ? isolation.extraEnv() : isolation.extraEnv;
  const env = buildSanitizedEnv(
    baseEnv,
    {
      scrub: isolation.scrubEnv !== false,
      allowlist: isolation.extraEnvAllowlist,
      extra: resolvedExtra,
      allowSecretExtra: isolation.allowSecretExtraEnv
    },
    outputDir
  );
  env.EQUAXIS_ISOLATED_RUN = "1";
  env.EQUAXIS_ISOLATION_OUTPUT_DIR = outputDir;
  env.ELECTRON_RUN_AS_NODE = "1";
  injectTraceEnv(env, traceContext);
  return { cwd, env };
}

const PI_JSON_STREAM_TYPES = new Set([
  "session",
  "agent_start",
  "agent_end",
  "turn_start",
  "turn_end",
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "auto_compaction_start",
  "auto_compaction_end",
  "auto_retry_start",
  "auto_retry_end",
  "error"
]);

const MAX_CAPTURED_STREAM_CHARS = 4 * 1024 * 1024;
const MAX_LINE_BUFFER_CHARS = 16 * 1024 * 1024;

function extractAssistantMessageText(message) {
  if (!message || typeof message !== "object") return "";
  if (typeof message.content === "string") return message.content.trim();
  if (!Array.isArray(message.content)) return "";
  const parts = [];
  for (const part of message.content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
      parts.push(part.text);
    }
  }
  return parts.join("\n").trim();
}

function accumulateUsage(target, usage) {
  if (!usage || typeof usage !== "object") return;
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  target.input += num(usage.input);
  target.output += num(usage.output);
  target.cacheRead += num(usage.cacheRead);
  target.cacheWrite += num(usage.cacheWrite);
  target.totalTokens += num(usage.totalTokens || (num(usage.input) + num(usage.output)));
  const costTotal = typeof usage.cost === "object" && usage.cost ? num(usage.cost.total) : num(usage.cost);
  target.costUsd = Number((target.costUsd + costTotal).toFixed(6));
}

/**
 * 增量解析 Pi `--mode json` 的多行 NDJSON 事件流，提取最终 assistant 回复、
 * 模型错误/中止状态与累计 token/cost 统计；非 NDJSON 文本保持原样兼容。
 */
function createPiJsonStreamAccumulator() {
  let isPiStream = false;
  let lastAssistantText = "";
  let stopReason = null;
  let errorMessage = null;
  let lastTopLevelError = null;
  let hasSuccessfulAssistantAfterError = false;
  let pendingLine = "";
  let rawHead = "";
  let rawTail = "";
  let rawTotalChars = 0;
  let sawAnyUsage = false;
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, costUsd: 0 };

  function handleParsedEvent(ev) {
    if (!ev || typeof ev !== "object" || typeof ev.type !== "string" || !PI_JSON_STREAM_TYPES.has(ev.type)) {
      return;
    }
    isPiStream = true;
    if (ev.type === "error") {
      const msg = String(ev.message ?? ev.error ?? "subagent runtime error").trim();
      if (msg) {
        lastTopLevelError = msg;
        hasSuccessfulAssistantAfterError = false;
      }
      return;
    }
    if (ev.type === "message_end" && ev.message?.role === "assistant") {
      const msg = ev.message;
      const text = extractAssistantMessageText(msg);
      if (text) lastAssistantText = text;
      if (typeof msg.stopReason === "string" && msg.stopReason) {
        stopReason = msg.stopReason;
      }
      if (msg.stopReason === "error" || msg.stopReason === "aborted") {
        errorMessage = String(msg.errorMessage ?? ev.errorMessage ?? msg.stopReason).trim();
        hasSuccessfulAssistantAfterError = false;
      } else if (text) {
        errorMessage = null;
        hasSuccessfulAssistantAfterError = true;
      }
      if (msg.usage) {
        sawAnyUsage = true;
        accumulateUsage(usage, msg.usage);
      }
      return;
    }
    if (ev.type === "agent_end" && Array.isArray(ev.messages)) {
      for (let i = ev.messages.length - 1; i >= 0; i -= 1) {
        const msg = ev.messages[i];
        if (msg?.role !== "assistant") continue;
        const text = extractAssistantMessageText(msg);
        if (text) lastAssistantText = text;
        if (typeof msg.stopReason === "string" && msg.stopReason) {
          stopReason = msg.stopReason;
        }
        if (msg.stopReason === "error" || msg.stopReason === "aborted") {
          errorMessage = String(msg.errorMessage ?? msg.stopReason).trim();
          hasSuccessfulAssistantAfterError = false;
        } else if (text) {
          errorMessage = null;
          hasSuccessfulAssistantAfterError = true;
        }
        if (!sawAnyUsage && msg.usage) {
          sawAnyUsage = true;
          accumulateUsage(usage, msg.usage);
        }
        break;
      }
    }
  }

  function processLine(line) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== "{") return;
    try {
      const parsed = JSON.parse(trimmed);
      handleParsedEvent(parsed);
    } catch {
      // catch-ok: 非 JSON 诊断行跳过，避免破坏 NDJSON 主流提取
    }
  }

  function push(chunkStr) {
    const str = String(chunkStr ?? "");
    if (!str) return;
    rawTotalChars += str.length;
    const halfCap = Math.floor(MAX_CAPTURED_STREAM_CHARS / 2);
    if (rawHead.length < halfCap) {
      rawHead += str.slice(0, halfCap - rawHead.length);
    }
    rawTail = (rawTail + str).slice(-halfCap);

    pendingLine += str;
    if (pendingLine.length > MAX_LINE_BUFFER_CHARS) {
      pendingLine = pendingLine.slice(-MAX_LINE_BUFFER_CHARS);
    }
    let idx = pendingLine.indexOf("\n");
    while (idx !== -1) {
      const line = pendingLine.slice(0, idx);
      pendingLine = pendingLine.slice(idx + 1);
      processLine(line);
      idx = pendingLine.indexOf("\n");
    }
  }

  function finalize() {
    if (pendingLine.trim()) {
      processLine(pendingLine);
      pendingLine = "";
    }
    const rawCombined =
      rawTotalChars <= MAX_CAPTURED_STREAM_CHARS
        ? (rawTotalChars <= Math.floor(MAX_CAPTURED_STREAM_CHARS / 2) ? rawHead : `${rawHead}${rawTail.slice(Math.max(0, rawTail.length - (rawTotalChars - rawHead.length)))}`)
        : `${rawHead}\n... [truncated ${rawTotalChars - MAX_CAPTURED_STREAM_CHARS} chars] ...\n${rawTail}`;

    if (!isPiStream) {
      return {
        isPiStream: false,
        failed: false,
        stopReason: null,
        errorMessage: null,
        output: rawCombined.trim(),
        rawStdout: rawCombined,
        usage: null
      };
    }

    const failedByStop = stopReason === "error" || stopReason === "aborted";
    const failedByTopError = Boolean(lastTopLevelError && !hasSuccessfulAssistantAfterError);
    const failed = failedByStop || failedByTopError;
    const resolvedError = failed
      ? (errorMessage || lastTopLevelError || `subagent finished with stopReason=${stopReason}`)
      : null;
    return {
      isPiStream: true,
      failed,
      stopReason,
      errorMessage: resolvedError,
      output: lastAssistantText,
      rawStdout: rawCombined,
      usage: sawAnyUsage ? { ...usage } : null
    };
  }

  return { push, finalize };
}

/**
 * 解析 Pi `--mode json` 输出字符串，返回清洗后的 assistant 最终文本与状态。
 * 非 Pi NDJSON 文本/单行 JSON 将原样透传以兼容轻量 mock 执行器。
 */
export function parsePiJsonStreamOutput(rawStdout) {
  const acc = createPiJsonStreamAccumulator();
  acc.push(String(rawStdout ?? ""));
  return acc.finalize();
}

/**
 * Real subagent executor that runs Pi in JSON mode as a subprocess per agent.
 *
 * The executor is the "effect" a SubagentRuntime schedules. This module keeps
 * the subprocess plumbing isolated so the runtime stays deterministic and the
 * spawn is injectable for tests. Pi JSON mode writes an NDJSON event stream to
 * stdout; we extract the final assistant reply, usage, and model error status.
 */

export function createPiJsonExecutor(options = {}) {
  const nodePath = options.nodePath ?? process.execPath;
  const piEntry = options.piEntry;
  if (!piEntry) throw new Error("piEntry is required");
  const spawnImpl = options.spawnImpl ?? spawn;
  const baseArgs = options.args ?? [];
  const noExtensions = options.noExtensions !== false;
  const controlledExtensions = Array.isArray(options.extensions)
    ? options.extensions.filter((entry) => typeof entry === "string" && entry.trim().length > 0)
    : [];
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const cwd = options.cwd ? path.resolve(projectRoot, options.cwd) : projectRoot;
  const baseEnv = { ...process.env, ...(options.env ?? {}) };
  const isolation = options.isolation ?? { enabled: true };
  // Failed subagent output is spilled to this directory (DSH-style): the
  // error message carries the tail plus the artifact path so diagnosis does
  // not require keeping unbounded output in memory.
  const artifactDir = options.artifactDir ?? resolveProjectRuntimeDir(projectRoot, {
    defaultSubdir: "subagents/artifacts"
  });
  // Live output hook: the companion worker streams the JSON-mode stream to a
  // per-task log file so a running task is observable instead of a black box.
  const onOutput = typeof options.onOutput === "function" ? options.onOutput : null;

  function spillFailure(task, { code, stdout, stderr }) {
    try {
      fs.mkdirSync(artifactDir, { recursive: true });
      // task.id is model-controlled via subagent_spawn; sanitize so a crafted
      // id (../../x) cannot escape the artifact directory.
      const safeId = String(task.id ?? "unknown").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128);
      const filePath = path.join(artifactDir, `${safeId}-attempt${task.attempt ?? 1}.out`);
      fs.writeFileSync(filePath, `--- pi json subprocess exited ${code} ---\n\n=== stdout ===\n${stdout}\n\n=== stderr ===\n${stderr}\n`, "utf8");
      return path.relative(projectRoot, filePath);
    } catch {
      return null;
    }
  }

const PI_TOOL_ALIAS = {
  read: "read",
  grep: "grep",
  glob: "find",
  find: "find",
  ls: "ls",
  bash: "bash",
  write: "write",
  edit: "edit",
  web_search: "web_search",
  web_crawl: "web_crawl",
  wiki_search: "wiki_search",
  wiki_graph: "wiki_graph",
  wiki_ingest: "wiki_ingest",
  document_inspect: "document_inspect",
  document_query: "document_query",
  memory: "memory",
  cross_project_memory: "cross_project_memory"
};

function createAbortError(message = "cancelled") {
  const err = new Error(message);
  err.code = "ABORT_ERR";
  return err;
}

  const resolveModelArgs = (task) => {
    const hasModelFlag = baseArgs.includes("--model") || baseArgs.includes("-m");
    if (hasModelFlag) return [];
    const hasProviderFlag = baseArgs.includes("--provider") || baseArgs.includes("-p");
    const rawProvider = typeof task?.provider === "string" ? task.provider.trim() : "";
    const rawModel = typeof task?.model === "string" ? task.model.trim() : "";
    if (!rawModel || rawModel === "default") return [];
    if (rawProvider) {
      return [...(hasProviderFlag ? [] : ["--provider", rawProvider]), "--model", rawModel];
    }
    const catalog = options.modelCatalog ?? loadModelCatalog(options.homeDir);
    const slash = rawModel.indexOf("/");
    if (slash > 0 && slash < rawModel.length - 1) {
      if (catalog.size > 0 && options.validateModel !== false) {
        return teammateModelArgs(rawModel, catalog).args;
      }
      return [
        ...(hasProviderFlag ? [] : ["--provider", rawModel.slice(0, slash)]),
        "--model",
        rawModel.slice(slash + 1)
      ];
    }
    if (catalog.size > 0) {
      return teammateModelArgs(rawModel, catalog).args;
    }
    return ["--model", rawModel];
  };

  const inspectAndFinalizeWorktree = async ({ worktreeCwd, worktreeId, worktreeBranch }) => {
    if (!worktreeCwd) return null;
    const dirtyInfo = await inspectWorktreeDirty(worktreeCwd, { execImpl: options.gitImpl });
    let diffInfo = null;
    try {
      diffInfo = await diffWorktree(projectRoot, worktreeCwd, { execImpl: options.gitImpl });
    } catch {
      // catch-ok: diffWorktree 在非完整 git mock 或浅克隆场景失败时回退 dirtyInfo，防止误删未提交改动
    }
    const shouldKeep = Boolean(
      dirtyInfo?.dirty ||
      diffInfo?.dirty ||
      (diffInfo?.aheadCommits ?? 0) > 0 ||
      diffInfo?.hasChanges
    );
    if (!shouldKeep) {
      await removeWorktree(projectRoot, worktreeId, { execImpl: options.gitImpl, branch: worktreeBranch });
    }
    return {
      id: worktreeId,
      branch: diffInfo?.branch ?? worktreeBranch,
      worktreePath: worktreeCwd,
      retained: shouldKeep,
      dirty: Boolean(dirtyInfo?.dirty ?? diffInfo?.dirty),
      aheadCommits: diffInfo?.aheadCommits ?? 0,
      diffSummary: diffInfo?.summary ?? (shouldKeep ? "Uncommitted changes retained" : "No changes")
    };
  };

  return async function piJsonExecutor(task, { signal } = {}) {
    if (!task?.prompt) throw new Error("subagent prompt is required");
    // 默认启用 --no-extensions（可叠加受控白名单扩展），防止子进程隐式继承全部项目扩展
    const hasNoExtFlag = baseArgs.includes("--no-extensions") || baseArgs.includes("-ne");
    const taskExtraExts = Array.isArray(task.extraExtensions)
      ? task.extraExtensions.filter((item) => typeof item === "string" && item.trim().length > 0)
      : [];
    const effectiveExtensions = [...new Set([...controlledExtensions, ...taskExtraExts])];
    const extArgs = [
      ...(noExtensions && !hasNoExtFlag ? ["--no-extensions"] : []),
      ...effectiveExtensions.flatMap((extPath) => ["--extension", extPath])
    ];
    const hasApproveFlag = baseArgs.some((a) =>
      ["--approve", "-a", "--no-approve", "-na"].includes(a)
    );
    const approveArgs = hasApproveFlag ? [] : ["--no-approve"];
    const hasSessionFlag = baseArgs.some(
      (a) =>
        ["--no-session", "--session", "--session-id", "--continue", "-c", "--resume", "-r"].includes(a) ||
        a.startsWith("--session=") ||
        a.startsWith("--session-id=")
    );
    const sessionArgs = hasSessionFlag ? [] : ["--no-session"];
    const hasToolsFlag = baseArgs.some((a) =>
      ["--tools", "-t", "--no-tools", "-nt", "--no-builtin-tools", "-nbt"].includes(a) ||
      a.startsWith("--tools=") ||
      a.startsWith("-t=")
    );
    const hasExplicitAllowlist = Array.isArray(task.allowedTools) && !hasToolsFlag;
    const mappedTools = hasExplicitAllowlist
      ? [...new Set(task.allowedTools.map((t) => PI_TOOL_ALIAS[String(t).toLowerCase()] ?? "").filter(Boolean))]
      : [];
    // Fail-Closed: 显式传入空或全未映射 allowedTools 时强制传 --no-tools，绝不回退为默认全量内置工具
    const toolArgs = !hasExplicitAllowlist
      ? []
      : mappedTools.length > 0
        ? ["--tools", mappedTools.join(",")]
        : ["--no-tools"];
    const modelArgs = resolveModelArgs(task);
    const args = [
      piEntry,
      ...extArgs,
      ...approveArgs,
      ...sessionArgs,
      ...toolArgs,
      ...modelArgs,
      ...baseArgs,
      "--mode",
      "json",
      task.prompt
    ];
    // 可选 Worktree 沙箱隔离：若显式指定 workspace="worktree" 或 isolation.worktree=true（且未强制 inherit），
    // 为子代理创建命名分支 worktree，且仅在干净无变更时自动清理。
    const wantWorktree = task.workspace === "worktree" || (task.workspace !== "inherit" && isolation.worktree === true);
    const safeWtId = String(task.id ?? "subagent").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "subagent";
    const attemptSuffix = Number(task.attempt) > 1 ? `-a${task.attempt}` : "";
    const worktreeId = `${safeWtId}${attemptSuffix}`;
    const worktreeBranch = `subagent/${worktreeId.replace(/[^A-Za-z0-9._-]/g, "-")}`;
    let worktreeCwd = null;
    if (wantWorktree) {
      worktreeCwd = await prepareWorktreeSandbox(projectRoot, worktreeId, {
        execImpl: options.gitImpl,
        branch: worktreeBranch,
        includeSync: isolation.includeSync !== false,
        linkDependencies: isolation.linkDependencies !== false
      });
      if (!worktreeCwd) {
        const wtErr = new Error(
          `Fail-Closed: workspace="worktree" requires a Git repository (failed to create worktree in ${projectRoot})`
        );
        wtErr.code = "WORKTREE_REQUIRED";
        throw wtErr;
      }
    }
    const runCwd = worktreeCwd ?? cwd;
    // Track kill promise so we can await it before removing the worktree.
    // Without this, removeWorktree can race against a dying process tree.
    let killPromise = null;
    let outcome = null;
    let runError = null;
    try {
      const traceContext = resolveSubagentTraceContext(baseEnv, options.traceContext, task.traceContext);
      const requestedTier = typeof isolation?.tier === "string" && isolation.tier !== "host" && isolation.tier !== "worktree"
        ? isolation.tier
        : null;
      if (requestedTier && !options.spawnImpl) {
        const runtimeConfig = options.config ?? loadEquaxisConfig(projectRoot);
        const policyPaths = resolveExternalApprovalPaths({ projectRoot, config: runtimeConfig });
        const writablePaths = mergeUniqueSandboxPaths(
          [runCwd],
          [...(Array.isArray(isolation.writablePaths) ? isolation.writablePaths : []), ...policyPaths.writable],
          projectRoot
        );
        const readOnlyPaths = mergeUniqueSandboxPaths(
          [projectRoot],
          [...(Array.isArray(isolation.readOnlyPaths) ? isolation.readOnlyPaths : []), ...policyPaths.readOnly],
          projectRoot
        );
        const resolvedExtra = typeof isolation?.extraEnv === "function" ? isolation.extraEnv() : isolation?.extraEnv;
        const sbxExtraEnv = injectTraceEnv(
          { ELECTRON_RUN_AS_NODE: "1", ...(resolvedExtra ?? {}) },
          traceContext
        );
        const sbxSpec = createSandboxSpec({
          cwd: runCwd,
          projectRoot,
          tier: requestedTier,
          fallbackAllowed: isolation.fallbackAllowed === true,
          writablePaths,
          readOnlyPaths,
          protectedPaths: Array.isArray(isolation.protectedPaths) ? isolation.protectedPaths : [],
          network: isolation.network ?? "allowlist",
          allowedHosts: isolation.allowedHosts ?? [],
          timeoutMs: typeof task?.timeoutMs === "number" && Number.isFinite(task.timeoutMs) && task.timeoutMs > 0
            ? task.timeoutMs
            : 300_000,
          outputIdleTimeoutMs: typeof isolation.outputIdleTimeoutMs === "number" && Number.isFinite(isolation.outputIdleTimeoutMs) && isolation.outputIdleTimeoutMs > 0
            ? isolation.outputIdleTimeoutMs
            : 180_000,
          containerImage: isolation.containerImage,
          ssh: isolation.ssh,
          envPolicy: {
            scrub: isolation.scrubEnv !== false,
            allowlist: isolation.extraEnvAllowlist,
            extra: sbxExtraEnv,
            allowSecretExtra: isolation.allowSecretExtraEnv
          }
        });
        const sbxOutcome = await executeInSandbox(sbxSpec, {
          command: nodePath,
          args,
          baseEnv,
          signal,
          onData: (buf) => {
            if (onOutput) {
              try {
                onOutput(buf);
              } catch {
                // catch-ok: 输出观察器异常不得中断子代理执行
              }
            }
          }
        });
        if (signal?.aborted || sbxOutcome.aborted) throw createAbortError("cancelled");
        if (sbxOutcome.timedOut) {
          const timeoutErr = new Error(
            `subagent timed out${sbxOutcome.timeoutReason ? ` (${sbxOutcome.timeoutReason})` : ""}`
          );
          timeoutErr.code = "TIMEOUT";
          throw timeoutErr;
        }
        if (sbxOutcome.exitCode === 0) {
          const parsed = parsePiJsonStreamOutput(sbxOutcome.stdout);
          if (parsed.failed) {
            const artifact = spillFailure(task, { code: 0, stdout: parsed.rawStdout, stderr: sbxOutcome.stderr });
            const detail = artifact ? ` (full output: ${artifact})` : "";
            const err = new Error(`subagent model error (${parsed.stopReason ?? "error"}): ${parsed.errorMessage}${detail}`);
            err.code = "SUBAGENT_MODEL_ERROR";
            err.stopReason = parsed.stopReason;
            throw err;
          }
          outcome = {
            ok: true,
            id: task.id,
            label: task.label,
            output: parsed.output,
            stderr: sbxOutcome.stderr.trim(),
            ...(parsed.usage ? { usage: parsed.usage } : {})
          };
        } else {
          const artifact = spillFailure(task, { code: sbxOutcome.exitCode, stdout: sbxOutcome.stdout, stderr: sbxOutcome.stderr });
          const tail = sbxOutcome.stderr.trim().slice(-400);
          const detail = artifact ? ` (full output: ${artifact})` : "";
          const error = new Error(`pi json subprocess exited ${sbxOutcome.exitCode}: ${tail}${detail}`);
          error.code = "SUBAGENT_EXIT";
          throw error;
        }
      } else {

      outcome = await new Promise((resolve, reject) => {
        const hostEnv = injectTraceEnv({ ...baseEnv }, traceContext);
        if (process.versions?.electron && !hostEnv.ELECTRON_RUN_AS_NODE) {
          hostEnv.ELECTRON_RUN_AS_NODE = "1";
        }
        const spawnOptions = isolation.enabled === false
          ? { cwd: runCwd, env: hostEnv }
          : prepareSubagentIsolation({
              projectRoot,
              cwd: runCwd,
              baseEnv,
              id: task.id,
              isolation,
              traceContext
            });
      const child = spawnTracked({
        command: nodePath,
        args,
        // POSIX: spawn as process-group leader so killProcessTree's negative
        // pid can reach grandchildren (detached on win32 is unnecessary —
        // taskkill /T handles the tree).
        options: {
          cwd: spawnOptions.cwd,
          env: spawnOptions.env,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          detached: process.platform !== "win32"
        },
        label: `subagent:${task.id}`,
        spawnImpl
      });
      const streamAcc = createPiJsonStreamAccumulator();
      let stderr = "";
      let settled = false;
      let childClosed = false;
      let resolveCloseWaiter = null;
      const closePromise = new Promise((res) => {
        resolveCloseWaiter = res;
      });
      let onAbort = null;
      const done = (error, { kill = true, spill = false } = {}) => {
        if (settled) return;
        settled = true;
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
          onAbort = null;
        }
        // Only kill the process tree on error/cancel/timeout paths.
        // On normal exit (code === 0) the child has already terminated and
        // its PID may have been recycled — killing it could hit an unrelated
        // process (Windows taskkill) or process group (POSIX -pid).
        if (kill && child?.pid) {
          killPromise = (async () => {
            await killProcessTree(child.pid).catch(() => null);
            if (!childClosed) {
              let fallbackTimer = null;
              await Promise.race([
                closePromise,
                new Promise((res) => {
                  fallbackTimer = setTimeout(res, 2000);
                })
              ]);
              if (fallbackTimer) clearTimeout(fallbackTimer);
            }
          })();
        }
        const parsed = streamAcc.finalize();
        if (spill && (parsed.rawStdout || stderr)) {
          spillFailure(task, { code: "aborted", stdout: parsed.rawStdout, stderr });
        }
        if (error) return reject(error);
        if (parsed.failed) {
          const artifact = spillFailure(task, { code: 0, stdout: parsed.rawStdout, stderr });
          const detail = artifact ? ` (full output: ${artifact})` : "";
          const modelErr = new Error(
            `subagent model error (${parsed.stopReason ?? "error"}): ${parsed.errorMessage}${detail}`
          );
          modelErr.code = "SUBAGENT_MODEL_ERROR";
          modelErr.stopReason = parsed.stopReason;
          return reject(modelErr);
        }
        resolve({
          ok: true,
          id: task.id,
          label: task.label,
          output: parsed.output,
          stderr: stderr.trim(),
          ...(parsed.usage ? { usage: parsed.usage } : {})
        });
      };
      child.stdout.on("data", (chunk) => {
        streamAcc.push(chunk.toString());
        if (onOutput) {
          try {
            onOutput(chunk);
          } catch {
            // catch-ok: 输出观察器异常不得中断子代理执行
          }
        }
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
        if (stderr.length > MAX_CAPTURED_STREAM_CHARS) {
          stderr = stderr.slice(-MAX_CAPTURED_STREAM_CHARS);
        }
      });
      child.on("error", (error) => {
        childClosed = true;
        resolveCloseWaiter?.();
        done(error, { spill: true });
      });
      child.on("close", (code) => {
        childClosed = true;
        resolveCloseWaiter?.();
        if (signal?.aborted) return done(createAbortError("cancelled"), { spill: true });
        if (code === 0) return done(undefined, { kill: false });
        const parsed = streamAcc.finalize();
        const artifact = spillFailure(task, { code, stdout: parsed.rawStdout, stderr });
        const tail = stderr.trim().slice(-400);
        const detail = artifact ? ` (full output: ${artifact})` : "";
        // SUBAGENT_EXIT marks a post-dispatch failure: the subagent ran (its
        // side effects may have applied) so the runtime must not retry it.
        const error = new Error(`pi json subprocess exited ${code}: ${tail}${detail}`);
        error.code = "SUBAGENT_EXIT";
        done(error);
      });
      if (signal) {
        // If the signal is already aborted, the abort event already fired
        // and addEventListener will never trigger — handle immediately.
        if (signal.aborted) {
          done(createAbortError("cancelled"), { spill: true });
        } else {
          // 统一经由 done() 触发并记录 killPromise，由 finally 等待进程树彻底退出，避免派生双份未等待的 taskkill
          onAbort = () => {
            done(createAbortError("cancelled"), { spill: true });
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }
      });
      }
    } catch (err) {
      runError = err;
    } finally {
      // 先等待进程树彻底退出，避免后续检测/清理 worktree 时发生文件句柄锁竞争（Windows）
      if (killPromise) await killPromise;
    }

    let worktreeReport = null;
    try {
      worktreeReport = await inspectAndFinalizeWorktree({ worktreeCwd, worktreeId, worktreeBranch });
    } catch (wtErr) {
      if (!runError) throw wtErr;
    }
    if (runError) {
      if (worktreeReport) {
        Object.assign(runError, {
          branch: worktreeReport.branch,
          worktreePath: worktreeReport.worktreePath,
          dirty: worktreeReport.dirty,
          diffSummary: worktreeReport.diffSummary,
          worktree: worktreeReport
        });
      }
      throw runError;
    }
    if (worktreeReport) {
      return {
        ...outcome,
        branch: worktreeReport.branch,
        worktreePath: worktreeReport.worktreePath,
        dirty: worktreeReport.dirty,
        diffSummary: worktreeReport.diffSummary,
        worktree: worktreeReport
      };
    }
    return outcome;
  };
}
