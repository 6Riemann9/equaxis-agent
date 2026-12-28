import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolveEquaxisAgentDir,
  resolveExplicitAgentDir,
  resolveReadableAgentFilePath,
  resolveUserHomeDir
} from "#protocol/equaxis-paths";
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

const ISOLATED_AGENT_CONFIG_FILES = Object.freeze(["auth.json", "models.json", "settings.json"]);

function sameFsPath(a, b, platform = process.platform) {
  if (!a || !b) return false;
  const pa = path.resolve(a);
  const pb = path.resolve(b);
  return platform === "win32" ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

function writePrivateFileAtomic(dstPath, content) {
  const dir = path.dirname(dstPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dstStat = fs.lstatSync(dstPath, { throwIfNoEntry: false });
  if (dstStat?.isSymbolicLink()) {
    fs.rmSync(dstPath, { force: true });
  }
  const tmpPath = path.join(dir, `.seed-${process.pid}-${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, content, { mode: 0o600 });
    renameSyncWithRetry(tmpPath, dstPath, { maxAttempts: 8, baseDelayMs: 10 });
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // catch-ok: 清理隔离配置临时文件失败不影响主错误传播
    }
    throw err;
  }
}

function resolveSourceMagpieConfigPath(env = process.env, platform = process.platform) {
  const override = typeof env?.EQUAXIS_MAGPIE_CONFIG === "string" ? env.EQUAXIS_MAGPIE_CONFIG.trim() : "";
  if (override) return path.resolve(override);
  const homeDir = resolveUserHomeDir(undefined, env, platform);
  const defaultAgentDir = path.join(homeDir, ".equaxis", "agent");
  const legacyAgentDir = path.join(homeDir, ".pi", "agent");
  const explicitAgentDir = resolveExplicitAgentDir(env, undefined, platform);
  if (
    explicitAgentDir &&
    !sameFsPath(explicitAgentDir, defaultAgentDir, platform) &&
    !sameFsPath(explicitAgentDir, legacyAgentDir, platform)
  ) {
    const parentBase = path.basename(path.dirname(explicitAgentDir)).toLowerCase();
    if (
      path.basename(explicitAgentDir).toLowerCase() === "agent" &&
      (parentBase === ".pi" || parentBase === ".equaxis")
    ) {
      const sibling = path.join(path.dirname(path.dirname(explicitAgentDir)), ".equaxis", "magpie.json");
      if (fs.lstatSync(sibling, { throwIfNoEntry: false })?.isFile()) {
        return sibling;
      }
    }
    return null;
  }
  return path.join(homeDir, ".equaxis", "magpie.json");
}

function parseMagpieProviderForModelsJson(rawText) {
  let parsed;
  try {
    const data = JSON.parse(String(rawText ?? "").replace(/^\uFEFF/, ""));
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    parsed = data;
  } catch {
    // catch-ok: 忽略损坏的 magpie.json，不阻断其余模型配置同步
    return null;
  }
  const baseUrl = typeof parsed.baseUrl === "string" ? parsed.baseUrl.trim() : "";
  const apiKey = typeof parsed.apiKey === "string" ? parsed.apiKey.trim() : "";
  if (!baseUrl || !apiKey || !Array.isArray(parsed.models)) return null;
  const models = [];
  for (const item of parsed.models) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) continue;
    const contextWindow =
      typeof item.contextWindow === "number" && Number.isFinite(item.contextWindow) && item.contextWindow >= 1024
        ? Math.round(item.contextWindow)
        : 128_000;
    const rawMaxTokens =
      typeof item.maxTokens === "number" && Number.isFinite(item.maxTokens) && item.maxTokens >= 1
        ? Math.round(item.maxTokens)
        : Math.min(16_384, contextWindow);
    const cost = item.cost && typeof item.cost === "object" && !Array.isArray(item.cost) ? item.cost : {};
    const input = Array.isArray(item.input)
      ? item.input.filter((m) => m === "text" || m === "image")
      : ["text"];
    models.push({
      id,
      name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : id,
      reasoning: Boolean(item.reasoning),
      input: input.length > 0 ? input : ["text"],
      contextWindow,
      maxTokens: Math.min(rawMaxTokens, contextWindow),
      cost: {
        input: typeof cost.input === "number" && Number.isFinite(cost.input) && cost.input >= 0 ? cost.input : 0,
        output: typeof cost.output === "number" && Number.isFinite(cost.output) && cost.output >= 0 ? cost.output : 0,
        cacheRead: typeof cost.cacheRead === "number" && Number.isFinite(cost.cacheRead) && cost.cacheRead >= 0 ? cost.cacheRead : 0,
        cacheWrite: typeof cost.cacheWrite === "number" && Number.isFinite(cost.cacheWrite) && cost.cacheWrite >= 0 ? cost.cacheWrite : 0
      },
      ...(typeof item.api === "string" && item.api.trim() ? { api: item.api.trim() } : {}),
      ...(typeof item.baseUrl === "string" && item.baseUrl.trim() ? { baseUrl: item.baseUrl.trim() } : {})
    });
  }
  if (models.length === 0) return null;
  const providerId =
    typeof parsed.defaultProvider === "string" && parsed.defaultProvider.trim()
      ? parsed.defaultProvider.trim()
      : "magpie";
  const api = typeof parsed.api === "string" && parsed.api.trim() ? parsed.api.trim() : "openai-completions";
  return { providerId, entry: { baseUrl, apiKey, api, models } };
}

/**
 * 为非 Linux bwrap 后端（Windows Restricted Token / macOS Seatbelt / container 等）的隔离 Companion HOME
 * 仅同步白名单模型与鉴权配置文件（auth.json / models.json / settings.json 及可选 magpie.json），
 * 严禁跟随符号链接或泄露无关宿主机 HOME 文件；当源文件被删除时同步清理过期副本。
 */
export function seedIsolatedCompanionHome({
  homePath,
  env = process.env,
  backendId = "bwrap",
  platform = process.platform
} = {}) {
  if (!homePath) return { seeded: [], removed: [], synthesizedMagpie: false };
  const targetEquaxisDir = path.join(homePath, ".equaxis");
  const targetAgentDir = path.join(targetEquaxisDir, "agent");
  fs.mkdirSync(path.join(targetAgentDir, "sessions"), { recursive: true, mode: 0o700 });

  // Linux bwrap 通过只读 bind-mount 直接映射宿主机配置文件；仅在宿主机无 models.json 且存在 magpie.json 时补合成副本
  if (backendId === "bwrap" && platform === "linux") {
    const srcModels = resolveReadableAgentFilePath("models.json", { env, platform });
    const hasHostModels = Boolean(fs.lstatSync(srcModels, { throwIfNoEntry: false })?.isFile());
    const srcMagpie = resolveSourceMagpieConfigPath(env, platform);
    const dstMagpie = path.join(targetEquaxisDir, "magpie.json");
    const magpieStat = !hasHostModels && srcMagpie && !sameFsPath(srcMagpie, dstMagpie, platform)
      ? fs.lstatSync(srcMagpie, { throwIfNoEntry: false })
      : null;
    if (magpieStat && !magpieStat.isSymbolicLink() && magpieStat.isFile()) {
      const magpieRaw = fs.readFileSync(srcMagpie, "utf8");
      const parsedMagpie = parseMagpieProviderForModelsJson(magpieRaw);
      if (parsedMagpie) {
        writePrivateFileAtomic(dstMagpie, magpieRaw);
        writePrivateFileAtomic(
          path.join(targetAgentDir, "models.json"),
          `${JSON.stringify({ providers: { [parsedMagpie.providerId]: parsedMagpie.entry } }, null, 2)}\n`
        );
        return { seeded: ["magpie.json"], removed: [], synthesizedMagpie: true };
      }
    }
    return { seeded: [], removed: [], synthesizedMagpie: false };
  }

  const seeded = [];
  const removed = [];
  for (const fileName of ISOLATED_AGENT_CONFIG_FILES) {
    const srcPath = resolveReadableAgentFilePath(fileName, { env, platform });
    const dstPath = path.join(targetAgentDir, fileName);
    if (sameFsPath(srcPath, dstPath, platform)) continue;
    const srcStat = fs.lstatSync(srcPath, { throwIfNoEntry: false });
    if (srcStat && !srcStat.isSymbolicLink() && srcStat.isFile()) {
      const data = fs.readFileSync(srcPath);
      writePrivateFileAtomic(dstPath, data);
      seeded.push(fileName);
    } else if (fs.lstatSync(dstPath, { throwIfNoEntry: false })) {
      fs.rmSync(dstPath, { force: true });
      removed.push(fileName);
    }
  }

  let synthesizedMagpie = false;
  const srcMagpie = resolveSourceMagpieConfigPath(env, platform);
  const dstMagpie = path.join(targetEquaxisDir, "magpie.json");
  const magpieStat = srcMagpie && !sameFsPath(srcMagpie, dstMagpie, platform)
    ? fs.lstatSync(srcMagpie, { throwIfNoEntry: false })
    : null;
  if (magpieStat && !magpieStat.isSymbolicLink() && magpieStat.isFile()) {
    const magpieRaw = fs.readFileSync(srcMagpie, "utf8");
    writePrivateFileAtomic(dstMagpie, magpieRaw);
    seeded.push("magpie.json");
    // Companion 以 noExtensions: true 启动 Pi，不会加载 provider.ts；若仅有 magpie.json，将其合成进隔离 models.json
    const parsedMagpie = parseMagpieProviderForModelsJson(magpieRaw);
    if (parsedMagpie) {
      const dstModelsPath = path.join(targetAgentDir, "models.json");
      let modelsDoc = { providers: {} };
      if (fs.lstatSync(dstModelsPath, { throwIfNoEntry: false })?.isFile()) {
        try {
          const existing = JSON.parse(fs.readFileSync(dstModelsPath, "utf8").replace(/^\uFEFF/, ""));
          if (existing && typeof existing === "object" && !Array.isArray(existing)) {
            modelsDoc = existing;
          }
        } catch {
          // catch-ok: 若隔离副本 models.json 损坏则用空 providers 结构重建，不阻断 Magpie 注入
        }
      }
      if (!modelsDoc.providers || typeof modelsDoc.providers !== "object" || Array.isArray(modelsDoc.providers)) {
        modelsDoc.providers = {};
      }
      if (!Object.prototype.hasOwnProperty.call(modelsDoc.providers, parsedMagpie.providerId)) {
        modelsDoc.providers[parsedMagpie.providerId] = parsedMagpie.entry;
        writePrivateFileAtomic(dstModelsPath, `${JSON.stringify(modelsDoc, null, 2)}\n`);
        synthesizedMagpie = true;
      }
    }
  } else if (fs.lstatSync(dstMagpie, { throwIfNoEntry: false })) {
    fs.rmSync(dstMagpie, { force: true });
    removed.push("magpie.json");
  }

  return { seeded, removed, synthesizedMagpie };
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
    const homePath = homeModel === "isolated" ? store.teammateHome(teammate, projectRoot) : null;
    if (homePath) {
      seedIsolatedCompanionHome({ homePath, env: process.env, backendId, platform: process.platform });
    }
    const cacheKey = `${workspacePath}|${teammate.model ?? ""}|${sessionId ?? "per-task"}`;
    const cached = executors.get(teammate.id);
    if (cached && cached.key === cacheKey) {
      return cached.executor;
    }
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
    const piAgentDir = resolveEquaxisAgentDir(undefined, process.env);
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
              readOnlyPaths: runtimeRoot ? [runtimeRoot] : [],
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
