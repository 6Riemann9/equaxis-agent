import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { extractTraceEnv, injectTraceEnv } from "#observability";
import { createSandboxSpec } from "#protocol/sandbox-spec";
import { executeInSandbox } from "#sandbox/executor";
import { buildSanitizedEnv } from "#sandbox/os-backends";
import { killProcessTree, spawnTracked } from "#sandbox/process-tree";
import { prepareWorktreeSandbox, removeWorktree } from "#sandbox/worktree";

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
  const outputRoot = isolation.outputRoot ?? path.join(".pi", "runtime", "isolated");
  const outputDir = path.resolve(projectRoot, outputRoot, "subagent", safeId);
  fs.mkdirSync(outputDir, { recursive: true });
  const env = buildSanitizedEnv(
    baseEnv,
    {
      scrub: isolation.scrubEnv !== false,
      allowlist: isolation.extraEnvAllowlist,
      extra: isolation.extraEnv,
      allowSecretExtra: isolation.allowSecretExtraEnv
    },
    outputDir
  );
  env.EQUAXIS_ISOLATED_RUN = "1";
  env.EQUAXIS_ISOLATION_OUTPUT_DIR = outputDir;
  injectTraceEnv(env, traceContext);
  return { cwd, env };
}

/**
 * Real subagent executor that runs Pi in JSON mode as a subprocess per agent.
 *
 * The executor is the "effect" a SubagentRuntime schedules. This module keeps
 * the subprocess plumbing isolated so the runtime stays deterministic and the
 * spawn is injectable for tests. Pi JSON mode writes its final reply to stdout;
 * we also expose stderr for diagnostics.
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
  const artifactDir = options.artifactDir ?? path.join(projectRoot, ".pi", "runtime", "subagents", "artifacts");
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
  edit: "edit"
};

  return async function piJsonExecutor(task, { signal } = {}) {
    if (!task?.prompt) throw new Error("subagent prompt is required");
    // 默认启用 --no-extensions（可叠加受控白名单扩展），防止子进程隐式继承全部项目扩展
    const hasNoExtFlag = baseArgs.includes("--no-extensions") || baseArgs.includes("-ne");
    const extArgs = [
      ...(noExtensions && !hasNoExtFlag ? ["--no-extensions"] : []),
      ...controlledExtensions.flatMap((extPath) => ["--extension", extPath])
    ];
    const hasToolsFlag = baseArgs.includes("--tools") || baseArgs.includes("-t");
    const mappedTools = Array.isArray(task.allowedTools) && task.allowedTools.length > 0 && !hasToolsFlag
      ? [...new Set(task.allowedTools.map((t) => PI_TOOL_ALIAS[String(t).toLowerCase()] ?? "").filter(Boolean))]
      : [];
    const toolArgs = mappedTools.length > 0 ? ["--tools", mappedTools.join(",")] : [];
    const args = [piEntry, ...extArgs, ...toolArgs, ...baseArgs, "--mode", "json", task.prompt];
    // Optional worktree sandbox: run the subagent in a detached git worktree
    // when isolation.worktree is enabled. Falls back to the normal cwd when
    // the project is not a git repository or git fails.
    let worktreeCwd = null;
    if (isolation.worktree === true) {
      worktreeCwd = await prepareWorktreeSandbox(projectRoot, task.id, { execImpl: options.gitImpl });
    }
    const runCwd = worktreeCwd ?? cwd;
    // Track kill promise so we can await it before removing the worktree.
    // Without this, removeWorktree can race against a dying process tree.
    let killPromise = null;
    try {
      const traceContext = resolveSubagentTraceContext(baseEnv, options.traceContext, task.traceContext);
      const requestedTier = typeof isolation?.tier === "string" && isolation.tier !== "host" && isolation.tier !== "worktree"
        ? isolation.tier
        : null;
      if (requestedTier && !options.spawnImpl) {
        const sbxExtraEnv = injectTraceEnv({ ...(isolation.extraEnv ?? {}) }, traceContext);
        const sbxSpec = createSandboxSpec({
          cwd: runCwd,
          projectRoot,
          tier: requestedTier,
          fallbackAllowed: isolation.fallbackAllowed !== false,
          writablePaths: [runCwd],
          readOnlyPaths: [projectRoot],
          protectedPaths: Array.isArray(isolation.protectedPaths) ? isolation.protectedPaths : [],
          network: isolation.network ?? "allowlist",
          allowedHosts: isolation.allowedHosts ?? [],
          timeoutMs: Number.isFinite(Number(task?.timeoutMs)) ? Number(task.timeoutMs) : 60_000,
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
                // an observer must never break the run
              }
            }
          }
        });
        if (signal?.aborted || sbxOutcome.aborted) throw new Error("cancelled");
        if (sbxOutcome.exitCode === 0) {
          return { ok: true, id: task.id, label: task.label, output: sbxOutcome.stdout.trim(), stderr: sbxOutcome.stderr.trim() };
        }
        const artifact = spillFailure(task, { code: sbxOutcome.exitCode, stdout: sbxOutcome.stdout, stderr: sbxOutcome.stderr });
        const tail = sbxOutcome.stderr.trim().slice(-400);
        const detail = artifact ? ` (full output: ${artifact})` : "";
        const error = new Error(`pi json subprocess exited ${sbxOutcome.exitCode}: ${tail}${detail}`);
        error.code = "SUBAGENT_EXIT";
        throw error;
      }

      return await new Promise((resolve, reject) => {
        const spawnOptions = isolation.enabled === false
          ? { cwd: runCwd, env: injectTraceEnv({ ...baseEnv }, traceContext) }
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
        options: { cwd: spawnOptions.cwd, env: spawnOptions.env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" },
        label: `subagent:${task.id}`,
        spawnImpl
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const done = (error, { kill = true, spill = false } = {}) => {
        if (settled) return;
        settled = true;
        // Only kill the process tree on error/cancel/timeout paths.
        // On normal exit (code === 0) the child has already terminated and
        // its PID may have been recycled — killing it could hit an unrelated
        // process (Windows taskkill) or process group (POSIX -pid).
        if (kill && child?.pid) {
          killPromise = killProcessTree(child.pid);
        }
        if (spill && (stdout || stderr)) spillFailure(task, { code: "aborted", stdout, stderr });
        if (error) return reject(error);
        resolve({ ok: true, id: task.id, label: task.label, output: stdout.trim(), stderr: stderr.trim() });
      };
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString();
        if (onOutput) {
          try {
            onOutput(chunk);
          } catch {
            // an observer must never break the run
          }
        }
      });
      child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
      child.on("error", (error) => done(error, { spill: true }));
      child.on("close", (code) => {
        if (signal?.aborted) return done(new Error("cancelled"), { spill: true });
        if (code === 0) return done(undefined, { kill: false });
        const artifact = spillFailure(task, { code, stdout, stderr });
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
          done(new Error("cancelled"), { spill: true });
        } else {
          // 统一经由 done() 触发并记录 killPromise，由 finally 等待进程树彻底退出，避免派生双份未等待的 taskkill
          signal.addEventListener("abort", () => {
            done(new Error("cancelled"), { spill: true });
          }, { once: true });
        }
      }
      });
    } finally {
      // Await the kill promise before removing the worktree so the process
      // tree is fully terminated and files are not locked (Windows).
      if (killPromise) await killPromise;
      if (worktreeCwd) await removeWorktree(projectRoot, task.id, { execImpl: options.gitImpl });
    }
  };
}
