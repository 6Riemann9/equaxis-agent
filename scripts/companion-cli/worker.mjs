import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createNotifier } from "../../src/companion-notify.mjs";
import { createDefaultContextEnricher, parsePiJsonReply, parsePiUsage, runCompanionWorker } from "../../src/companion-runtime.mjs";
import { loadEquaxisConfigLayers } from "../../src/equaxis-config.mjs";
import { teammateModelArgs } from "../../src/model-slots.mjs";
import { createPiJsonExecutor } from "../../src/subagent-executor.mjs";
import { BACKEND_ORDER, createBackendSpawnWrapper, formatBackendChoice, resolveBackend } from "./backends.mjs";

function defaultPiEntry(runtimeRoot) {
  const local = path.join(runtimeRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
  if (fs.existsSync(local)) return local;
  const bundled = path.join(runtimeRoot, "pi-versions", "v130", "package", "dist", "cli.js");
  if (fs.existsSync(bundled)) return bundled;
  throw new Error("companion: cannot locate a Pi entry (expected node_modules/@earendil-works/pi-coding-agent/dist/cli.js)");
}

function readTraceDir(root) {
  try {
    const layers = loadEquaxisConfigLayers(root);
    return layers.effective?.reliability?.traceDir ?? ".pi/runtime";
  } catch {
    return ".pi/runtime";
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
  // One executor per teammate: createPiJsonExecutor pins its cwd at
  // construction, and each teammate works in its own workspace.
  const executors = new Map();
  // A teammate runs one task at a time (its workspace and HOME are shared
  // state), so the current task id is keyed by teammate, not by slot.
  const currentTaskByTeammate = new Map();
  function executorFor(teammate, workspacePath) {
    let executor = executors.get(teammate.id);
    if (!executor) {
      const homePath = homeModel === "isolated" ? store.teammateHome(teammate, projectRoot) : null;
      // Pi creates <HOME>/.pi/agent/sessions/<slug> with a non-recursive
      // mkdir, so the parent chain must exist before the first run.
      if (homePath) fs.mkdirSync(path.join(homePath, ".pi", "agent", "sessions"), { recursive: true });
      const modelArgs = teammateModelArgs(teammate.model).args;
      const sessionArgs = contextMode === "per-teammate"
        ? ["--session-id", store.ensureTeammateSession(teammate.name)]
        : [];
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
      executor = createPiJsonExecutor({
        piEntry,
        projectRoot,
        cwd: workspacePath,
        args: [...modelArgs, ...sessionArgs],
        noExtensions: true,
        onOutput,
        isolation: {
          enabled: true,
          scrubEnv: true,
          extraEnvAllowlist: homePath ? ["HOME"] : [],
          protectedPaths,
          network: networkPolicy,
          allowedHosts
        },
        ...(homePath ? { env: { HOME: homePath } } : {}),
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
      executors.set(teammate.id, executor);
    }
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

  process.on("SIGINT", () => {
    console.error("\ncompanion: worker stopping…");
    process.exit(0);
  });
  const summary = await runCompanionWorker({
    store,
    concurrency: Number(flags.concurrency ?? 2),
    contextEnricher: flags["no-context"] === true ? null : createDefaultContextEnricher({ projectRoot }),
    onTaskStart: ({ task }) => currentTaskByTeammate.set(task.teammateId, task.id),
    onTaskEnd: ({ task }) => {
      if (currentTaskByTeammate.get(task.teammateId) === task.id) currentTaskByTeammate.delete(task.teammateId);
    },
    executor: async (task, ctx) => {
      const wrapper = await executorFor(ctx.teammate, ctx.workspacePath)({ id: task.id, prompt: ctx.prompt, attempt: task.attempts });
      const stream = wrapper?.output ?? "";
      store.recordUsage(task.id, parsePiUsage(stream));
      return parsePiJsonReply(stream);
    },
    notify,
    once: !isServe && flags.once === true,
    pollMs: Number(flags.poll ?? 2000),
    logger: (...args) => console.error(...args),
    projectRoot
  });
  if (webhook) await webhook.close();
  console.log(`companion: worker stopped (${summary.stoppedBy}): ${summary.completed} done, ${summary.failed} failed, ${summary.delegated} delegated`);
}
