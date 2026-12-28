import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renameSyncWithRetry } from "#sandbox/workspace-guard";
import { createNotifier } from "../../src/companion-notify.mjs";
import { createDefaultContextEnricher, parsePiJsonReply, parsePiUsage, runCompanionWorker } from "../../src/companion-runtime.mjs";
import { loadEquaxisConfigLayers } from "../../src/equaxis-config.mjs";
import { resolvePiEntry } from "../../src/extension-compat.mjs";
import { teammateModelArgs } from "../../src/model-slots.mjs";
import { ownPackageRoot } from "../../src/runtime-root.mjs";
import { createPiJsonExecutor } from "../../src/subagent-executor.mjs";
import { BACKEND_ORDER, createBackendSpawnWrapper, formatBackendChoice, resolveBackend } from "./backends.mjs";

function isRawPiNdjsonStream(text) {
  const trimmed = String(text ?? "").trimStart();
  if (!trimmed.startsWith("{")) return false;
  const firstLine = trimmed.split("\n", 1)[0].trim();
  try {
    const parsed = JSON.parse(firstLine);
    return Boolean(parsed && typeof parsed === "object" && typeof parsed.type === "string");
  } catch {
    return false;
  }
}

function readUsageFromTaskLog(store, taskId) {
  try {
    const logFile = store.taskLogFile(taskId);
    if (!fs.existsSync(logFile)) return null;
    return parsePiUsage(fs.readFileSync(logFile, "utf8"));
  } catch {
    return null;
  }
}

function defaultPiEntry(runtimeRoot) {
  const resolved = resolvePiEntry({ runtimeRoot, packageRoot: ownPackageRoot(import.meta.url) });
  if (resolved) return resolved;
  const bundled = path.join(runtimeRoot, "pi-versions", "v130", "package", "dist", "cli.js");
  if (fs.existsSync(bundled)) return bundled;
  throw new Error("companion: cannot locate a Pi entry (expected node_modules/@earendil-works/pi-coding-agent/dist/cli.js)");
}

function readTraceDir(root) {
  try {
    const layers = loadEquaxisConfigLayers(root);
    return layers.effective?.reliability?.traceDir ?? ".equaxis/runtime";
  } catch {
    return ".equaxis/runtime";
  }
}

function readWebhookCredential(store) {
  const file = store.webhookCredentialFile();
  try {
    const existing = fs.readFileSync(file, "utf8").trim();
    if (existing) return existing;
  } catch {
    // catch-ok: 首次启动尚未生成 webhook 凭据文件，随后调用 issueWebhookCredential 创建
  }
  store.issueWebhookCredential();
  return fs.readFileSync(file, "utf8").trim();
}

/** 原子写入 Companion Worker 运行状态锁文件，供桌面端与外部 CLI 协同检测。 */
function writeWorkerPidFile(workerFile, info) {
  const tmpFile = `${workerFile}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.mkdirSync(path.dirname(workerFile), { recursive: true });
    fs.writeFileSync(tmpFile, `${JSON.stringify(info, null, 2)}\n`, "utf8");
    renameSyncWithRetry(tmpFile, workerFile, { maxAttempts: 8, baseDelayMs: 10 });
  } catch {
    try {
      fs.rmSync(tmpFile, { force: true });
    } catch {
      // catch-ok: 清理临时 worker.json 失败时忽略
    }
    // catch-ok: worker.json 状态写入失败不应阻断 Worker 核心队列执行
  }
}

/** 仅当状态文件仍属于当前 PID 时清理，避免误删接管新进程的状态文件。 */
function removeWorkerPidFile(workerFile, pid) {
  try {
    if (!fs.existsSync(workerFile)) return;
    const parsed = JSON.parse(fs.readFileSync(workerFile, "utf8"));
    if (Number(parsed?.pid) !== Number(pid)) return;
    fs.rmSync(workerFile, { force: true });
  } catch {
    // catch-ok: 退出清理状态文件失败时忽略残留由下次探活自动回收
  }
}

export async function runWorkerOrServeCommand({ command, flags, projectRoot, runtimeRoot, store, fail }) {
  const isServe = command === "serve";
  const piEntry = defaultPiEntry(runtimeRoot);
  // Sandbox: auto = os-sandbox (bwrap / seatbelt / Windows Restricted Token) when available.
  const sandboxMode = String(flags.sandbox ?? "auto");
  if (!["auto", "off", ...BACKEND_ORDER].includes(sandboxMode)) {
    return fail(`--sandbox must be auto, off, or one of ${BACKEND_ORDER.join(", ")} (got "${sandboxMode}")`);
  }
  let sandboxed = false;
  let backendId = "directory";
  const sshConfig = typeof flags["ssh-host"] === "string" && String(flags["ssh-host"]).trim()
    ? {
        host: String(flags["ssh-host"]).trim(),
        remoteCwd: typeof flags["ssh-cwd"] === "string" ? String(flags["ssh-cwd"]).trim() : undefined
      }
    : undefined;
  if (sandboxMode === "ssh" && !sshConfig?.host) {
    return fail("--sandbox ssh requires --ssh-host <alias>");
  }
  if (sandboxMode !== "off") {
    let choice;
    try {
      choice = await resolveBackend(sandboxMode === "auto" ? "auto" : sandboxMode, {
        ceiling: String(flags["sandbox-ceiling"] ?? "bwrap")
      });
    } catch (error) {
      return fail(`--sandbox ${sandboxMode}: ${error.message}`);
    }
    sandboxed = choice.backend.id !== "directory";
    backendId = choice.backend.id;
    console.error(`companion: sandbox ${formatBackendChoice(choice)}`);
  } else {
    console.error("companion: sandbox off (plain subprocesses)");
  }
  const contextMode = String(flags.context ?? "per-teammate");
  if (!["per-teammate", "per-task"].includes(contextMode)) {
    return fail(`--context must be per-teammate or per-task (got "${contextMode}")`);
  }
  if (contextMode === "per-teammate" && !sandboxed) {
    console.error("companion: warning — per-teammate context with --sandbox off reuses the real HOME, so sessions are shared with your own");
  }
  const homeModel = String(flags.home ?? (sandboxed ? "isolated" : "shared"));
  if (!sandboxed && homeModel === "isolated") {
    return fail("--home isolated requires a sandbox backend (bwrap or container)");
  }
  if (sandboxed) console.error(`companion: HOME model: ${homeModel}`);
  // One executor per teammate config tuple (workspace, model, sessionId):
  // cache is invalidated automatically whenever session is reset or model/workspace changes.
  const executors = new Map();
  // A teammate runs one task at a time (its workspace and HOME are shared
  // state), so the current task id is keyed by teammate, not by slot.
  const currentTaskByTeammate = new Map();
  function executorFor(teammate, workspacePath) {
    const sessionId = contextMode === "per-teammate"
      ? store.ensureTeammateSession(teammate.name)
      : null;
    const cacheKey = `${workspacePath}|${teammate.model ?? ""}|${sessionId ?? "per-task"}`;
    const cached = executors.get(teammate.id);
    if (cached && cached.key === cacheKey) {
      return cached.executor;
    }
    const homePath = homeModel === "isolated" ? store.teammateHome(teammate, projectRoot) : null;
    // Create <HOME>/.equaxis/agent/sessions before the first isolated run.
    if (homePath) fs.mkdirSync(path.join(homePath, ".equaxis", "agent", "sessions"), { recursive: true });
    const modelArgs = teammateModelArgs(teammate.model).args;
    const sessionArgs = sessionId ? ["--session-id", sessionId] : [];
    const onOutput = (chunk) => {
      const logTaskId = currentTaskByTeammate.get(teammate.id);
      if (!logTaskId) return;
      try {
        const file = store.taskLogFile(logTaskId);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, chunk);
      } catch {
        // catch-ok: 流式任务日志写入失败属于 best-effort 旁路记录，不应中断子进程执行
      }
    };
    let effectiveConfig = {};
    try {
      effectiveConfig = loadEquaxisConfigLayers(projectRoot).effective ?? {};
    } catch {
      // catch-ok: 读取配置异常时安全回退为空对象
      effectiveConfig = {};
    }
    const sandboxCfg = effectiveConfig.sandbox ?? {};
    const protectedPaths = Array.isArray(effectiveConfig.reliability?.protectPaths)
      ? effectiveConfig.reliability.protectPaths
      : [];
    const networkPolicy = sandboxCfg.network?.policy ?? "allowlist";
    const allowedHosts = Array.isArray(sandboxCfg.network?.allowedHosts)
      ? sandboxCfg.network.allowedHosts
      : [];
    const piAgentDir =
      String(process.env.EQUAXIS_AGENT_DIR ?? process.env.PI_CODING_AGENT_DIR ?? "").trim() ||
      path.join(os.homedir(), ".equaxis", "agent");
    const extraEnvAllowlist = [
      "ELECTRON_RUN_AS_NODE",
      "PI_CODING_AGENT_DIR",
      "EQUAXIS_AGENT_DIR",
      "EQUAXIS_HOME",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "NO_PROXY",
      "http_proxy",
      "https_proxy",
      "no_proxy",
      ...(homePath ? ["HOME", "USERPROFILE"] : [])
    ];
    const isolatedAgentDir = homePath ? path.join(homePath, ".equaxis", "agent") : null;
    const sharedEquaxisHome = String(process.env.EQUAXIS_HOME ?? "").trim();
    const executorEnv = {
      ...(homePath
        ? {
            HOME: homePath,
            USERPROFILE: homePath,
            EQUAXIS_HOME: homePath,
            EQUAXIS_AGENT_DIR: isolatedAgentDir,
            PI_CODING_AGENT_DIR: isolatedAgentDir
          }
        : {
            PI_CODING_AGENT_DIR: piAgentDir,
            EQUAXIS_AGENT_DIR: piAgentDir,
            ...(sharedEquaxisHome ? { EQUAXIS_HOME: sharedEquaxisHome } : {})
          }),
      ...(process.env.ELECTRON_RUN_AS_NODE === "1" ? { ELECTRON_RUN_AS_NODE: "1" } : {})
    };
    const executor = createPiJsonExecutor({
      piEntry,
      projectRoot,
      cwd: workspacePath,
      args: [...modelArgs, ...sessionArgs],
      noExtensions: true,
      onOutput,
      isolation: {
        enabled: true,
        scrubEnv: true,
        extraEnvAllowlist,
        protectedPaths,
        network: networkPolicy,
        allowedHosts
      },
      ...(Object.keys(executorEnv).length > 0 ? { env: executorEnv } : {}),
      ...(sandboxed
        ? {
            spawnImpl: createBackendSpawnWrapper({
              backend: backendId,
              workspace: workspacePath,
              projectRoot,
              homeDir: homePath,
              image: String(flags.image ?? sandboxCfg.container?.image ?? "docker.io/library/node:22-slim"),
              ssh: sshConfig,
              protectedPaths,
              network: networkPolicy,
              allowedHosts,
              spawnImpl: spawn
            })
          }
        : {})
    });
    executors.set(teammate.id, { key: cacheKey, executor });
    return executor;
  }
  const notify = createNotifier({ store, fetchImpl: fetch, env: process.env, logger: (...args) => console.error(...args) });

  let webhook = null;
  if (isServe) {
    const { startCompanionWebhook } = await import("../../src/companion-webhook.mjs");
    const listenHost = String(flags.listen ?? "127.0.0.1");
    const listenPort = Number(flags.port ?? 7890);
    const isLoopback = ["127.0.0.1", "localhost", "::1"].includes(listenHost);
    const extraHosts = new Set();
    if (!isLoopback) {
      extraHosts.add(`${listenHost}:${listenPort}`);
      for (const addrs of Object.values(os.networkInterfaces())) {
        for (const addr of addrs ?? []) {
          if (!addr.internal && addr.family === "IPv4") extraHosts.add(`${addr.address}:${listenPort}`);
        }
      }
    }
    for (const declared of String(flags["allow-host"] ?? "").split(",")) {
      const value = declared.trim().toLowerCase();
      if (value) {
        if (!value.includes(":")) return fail(`--allow-host expects host:port (got "${declared}")`);
        extraHosts.add(value);
      }
    }
    if (!isLoopback) {
      console.error(`companion: WARNING listening on ${listenHost} — every route still requires the bearer credential; expose only on trusted networks`);
    }
    webhook = await startCompanionWebhook({
      store,
      projectRoot,
      traceDir: readTraceDir(projectRoot),
      credential: readWebhookCredential(store),
      port: listenPort,
      host: listenHost,
      extraHosts: [...extraHosts],
      servePwa: flags["no-pwa"] !== true,
      logger: (...args) => console.error(...args)
    });
    console.error(`companion: webhook listening on http://${webhook.host}:${webhook.port}${isLoopback ? "" : ` (dashboard: http://<lan-ip>:${webhook.port}/)`} (credential: ${path.relative(projectRoot, store.webhookCredentialFile())})`);
  }

  const workerFile = path.join(store.rootDir, "worker.json");
  const pollMs = Number(flags.poll ?? 2000);
  writeWorkerPidFile(workerFile, {
    pid: process.pid,
    cwd: projectRoot,
    startedAt: new Date().toISOString(),
    pollMs,
    sandbox: backendId,
    managedBy: String(process.env.EQUAXIS_COMPANION_MANAGED_BY ?? "").trim() || "cli"
  });

  const stopController = new AbortController();
  const onStopSignal = () => {
    if (!stopController.signal.aborted) {
      console.error("\ncompanion: worker stopping…");
      stopController.abort();
    }
  };
  const onProcessExit = () => {
    removeWorkerPidFile(workerFile, process.pid);
  };
  process.on("SIGINT", onStopSignal);
  process.on("SIGTERM", onStopSignal);
  process.once("exit", onProcessExit);

  let summary;
  try {
    summary = await runCompanionWorker({
      store,
      concurrency: Number(flags.concurrency ?? 2),
      contextEnricher: flags["no-context"] === true ? null : createDefaultContextEnricher({ projectRoot }),
      onTaskStart: ({ task }) => currentTaskByTeammate.set(task.teammateId, task.id),
      onTaskEnd: ({ task }) => {
        if (currentTaskByTeammate.get(task.teammateId) === task.id) currentTaskByTeammate.delete(task.teammateId);
      },
      executor: async (task, ctx) => {
        const wrapper = await executorFor(ctx.teammate, ctx.workspacePath)(
          { id: task.id, prompt: ctx.prompt, attempt: task.attempts },
          { signal: ctx.signal }
        );
        const rawOutput = typeof wrapper?.output === "string" ? wrapper.output : "";
        const usage = wrapper?.usage
          ?? (isRawPiNdjsonStream(rawOutput) ? parsePiUsage(rawOutput) : null)
          ?? readUsageFromTaskLog(store, task.id);
        if (usage) store.recordUsage(task.id, usage);
        return isRawPiNdjsonStream(rawOutput) ? (parsePiJsonReply(rawOutput) || rawOutput) : rawOutput;
      },
      notify,
      once: !isServe && flags.once === true,
      pollMs,
      signal: stopController.signal,
      logger: (...args) => console.error(...args),
      projectRoot
    });
  } finally {
    process.off("SIGINT", onStopSignal);
    process.off("SIGTERM", onStopSignal);
    process.off("exit", onProcessExit);
    if (webhook) await webhook.close().catch(() => {});
    removeWorkerPidFile(workerFile, process.pid);
  }
  console.log(`companion: worker stopped (${summary.stoppedBy}): ${summary.completed} done, ${summary.failed} failed, ${summary.delegated} delegated`);
}
