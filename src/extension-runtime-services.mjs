import crypto from "node:crypto";
import path from "node:path";
import { resolveMemoryRoot } from "#memory";
import {
  createOtlpHttpExporter,
  createRotatingJsonlStore,
  createTelemetryHub,
  extractTraceEnv,
  resolveTelemetryRoot
} from "#observability";
import { loadEquaxisConfig } from "./equaxis-config.mjs";

export const EXTENSION_RUNTIME_SERVICES_VERSION = 1;
const DEFAULT_MAX_CACHED_HUBS = 32;

const hubByWorkspace = new Map();
const latestHubByExt = new Map();
const pendingDisposals = new Set();
const fetchIdMap = new WeakMap();
let nextFetchId = 1;

function workspaceKey(cwd) {
  const resolved = path.resolve(cwd ?? process.cwd());
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function getFetchToken(fetchImpl) {
  if (typeof fetchImpl !== "function") return "default";
  let id = fetchIdMap.get(fetchImpl);
  if (!id) {
    id = `fn:${nextFetchId++}`;
    fetchIdMap.set(fetchImpl, id);
  }
  return id;
}

function buildOptionsFingerprint(config, options = {}) {
  const obs = config?.observability ?? {};
  const env = options.env ?? process.env;
  const inherited = extractTraceEnv(env);
  const resolvedHome =
    (options.homeDir && String(options.homeDir).trim()) ||
    (env?.EQUAXIS_HOME && String(env.EQUAXIS_HOME).trim()) ||
    "";

  const payload = {
    traceEnabled: config?.runtime?.services?.trace !== false,
    obs: {
      enabled: obs.enabled !== false,
      persist: obs.persist !== false,
      storage: obs.storage ?? "project-global",
      rootDir: obs.rootDir ?? "",
      redactionMode: obs.redactionMode ?? "full",
      maxBufferEvents: obs.maxBufferEvents ?? null,
      maxFileBytes: obs.maxFileBytes ?? null,
      maxFiles: obs.maxFiles ?? null,
      otlp: obs.otlp ?? null
    },
    overrides: {
      maxEvents: options.maxEvents ?? null,
      persist: options.persist ?? null,
      otlpEnabled: options.otlpEnabled ?? null,
      redactionMode: options.redactionMode ?? null,
      home: resolvedHome,
      fetch: getFetchToken(options.fetchImpl)
    },
    inherited
  };

  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

function evictHubRecord(record) {
  if (!record || record.disposed) return record?.disposePromise ?? Promise.resolve();
  record.disposed = true;
  hubByWorkspace.delete(record.compositeKey);
  for (const [extId, hub] of latestHubByExt.entries()) {
    if (hub === record.hub) latestHubByExt.delete(extId);
  }
  const job = (async () => {
    try {
      await record.hub.flush();
    } catch {
      // best effort flush before dispose
    }
    try {
      await record.hub.dispose();
    } catch {
      // best effort dispose
    }
  })();
  record.disposePromise = job;
  pendingDisposals.add(job);
  job.finally(() => {
    pendingDisposals.delete(job);
  });
  return job;
}

function touchHubRecord(record) {
  hubByWorkspace.delete(record.compositeKey);
  hubByWorkspace.set(record.compositeKey, record);
}

function enforceCacheLruLimit(maxCachedHubs) {
  const cap = Number.isInteger(maxCachedHubs) && maxCachedHubs >= 1 ? maxCachedHubs : DEFAULT_MAX_CACHED_HUBS;
  while (hubByWorkspace.size > cap) {
    let victim = null;
    for (const candidate of hubByWorkspace.values()) {
      if (candidate.refCount <= 0) {
        victim = candidate;
        break;
      }
    }
    if (!victim) {
      victim = hubByWorkspace.values().next().value;
    }
    if (!victim) break;
    void evictHubRecord(victim);
  }
}

export function getWorkspaceTelemetryHub(cwd) {
  const wKey = workspaceKey(cwd);
  let matched = null;
  // 遍历 Map 保留最近活跃（LRU 尾部）的工作区 Hub
  for (const record of hubByWorkspace.values()) {
    if (!record.disposed && record.workspaceKey === wKey) {
      matched = record.hub;
    }
  }
  return matched;
}

export async function resetTelemetryHubs() {
  const records = [...hubByWorkspace.values()];
  for (const record of records) {
    await evictHubRecord(record);
  }
  if (pendingDisposals.size > 0) {
    await Promise.allSettled([...pendingDisposals]);
  }
  hubByWorkspace.clear();
  latestHubByExt.clear();
}

export function getExtensionTelemetrySink(extensionId, cwd) {
  if (cwd) {
    const hub = getWorkspaceTelemetryHub(cwd);
    if (hub) return hub.scoped(extensionId ?? "equaxis");
  }
  const fallbackHub = latestHubByExt.get(extensionId);
  return fallbackHub ? fallbackHub.scoped(extensionId ?? "equaxis") : null;
}

function safeMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function buildHubForWorkspace(cwd, config, options = {}) {
  const obs = config?.observability ?? {};
  const env = options.env ?? process.env;
  const maxEvents = options.maxEvents ?? obs.maxBufferEvents ?? 500;
  const redactionMode = options.redactionMode ?? obs.redactionMode ?? "full";
  const persistEnabled =
    config?.runtime?.services?.trace !== false &&
    obs.enabled !== false &&
    obs.persist !== false &&
    options.persist !== false;

  const telemetryDir = resolveTelemetryRoot({
    cwd,
    storage: obs.storage,
    rootDir: obs.rootDir,
    homeDir: options.homeDir,
    env
  });

  const store = persistEnabled
    ? createRotatingJsonlStore({
        dir: telemetryDir,
        fileName: "events.jsonl",
        maxFileBytes: obs.maxFileBytes,
        maxFiles: obs.maxFiles
      })
    : null;

  const otlp =
    obs.enabled === false || options.otlpEnabled === false
      ? null
      : createOtlpHttpExporter({
          config: obs.otlp,
          env,
          redactionMode,
          fetchImpl: options.fetchImpl
        });

  const inherited = extractTraceEnv(env);

  return {
    telemetryDir,
    telemetryFile: store ? store.filePath : "in-memory telemetry sink",
    hub: createTelemetryHub({
      maxEvents,
      redactionMode,
      store,
      otlp,
      defaultTraceId: inherited.traceId,
      defaultParentSpanId: inherited.parentSpanId,
      defaultSessionId: inherited.sessionId
    })
  };
}

/**
 * 创建按工作区与配置指纹隔离的扩展运行期服务门面（配置 / 遥测 / 诊断 / 状态）。
 * @param {object} [options]
 * @param {string} [options.cwd]
 * @param {string} [options.extensionId]
 * @param {any} [options.pi]
 * @param {number} [options.maxEvents]
 * @param {boolean} [options.persist]
 * @param {string} [options.homeDir]
 * @param {Record<string, string | undefined>} [options.env]
 * @param {any} [options.fetchImpl]
 * @param {boolean} [options.otlpEnabled]
 * @param {string} [options.redactionMode]
 * @param {number} [options.maxCachedHubs]
 */
export function createExtensionRuntimeServices(options = {}) {
  const {
    cwd,
    extensionId,
    pi,
    maxEvents,
    persist,
    homeDir,
    env,
    fetchImpl,
    otlpEnabled,
    redactionMode,
    maxCachedHubs = DEFAULT_MAX_CACHED_HUBS
  } = options;
  let activeCwd = path.resolve(cwd ?? process.cwd());
  let config = loadEquaxisConfig(activeCwd);
  let activeHubRecord = null;
  let telemetry = null;
  let disposed = false;
  let serviceDisposePromise = null;

  const hubOptions = {
    maxEvents,
    persist,
    homeDir,
    env,
    fetchImpl,
    otlpEnabled,
    redactionMode
  };

  const releaseRecord = (record, { awaitDisposal = false } = {}) => {
    if (!record || record.disposed) return Promise.resolve();
    record.refCount = Math.max(0, record.refCount - 1);
    if (record.refCount === 0) {
      const job = evictHubRecord(record);
      return awaitDisposal ? job : Promise.resolve();
    }
    return Promise.resolve();
  };

  const ensureHub = () => {
    const wKey = workspaceKey(activeCwd);
    const fingerprint = buildOptionsFingerprint(config, hubOptions);
    const compositeKey = `${wKey}::${fingerprint}`;

    if (activeHubRecord && activeHubRecord.compositeKey === compositeKey && !activeHubRecord.disposed) {
      touchHubRecord(activeHubRecord);
      return;
    }

    const prevRecord = activeHubRecord;
    let record = hubByWorkspace.get(compositeKey);
    if (!record || record.disposed) {
      const built = buildHubForWorkspace(activeCwd, config, hubOptions);
      record = {
        ...built,
        compositeKey,
        workspaceKey: wKey,
        optionsFingerprint: fingerprint,
        refCount: 0,
        disposed: false,
        disposePromise: null
      };
      hubByWorkspace.set(compositeKey, record);
    } else {
      touchHubRecord(record);
    }

    record.refCount += 1;
    activeHubRecord = record;
    telemetry = record.hub.scoped(extensionId ?? "equaxis");
    if (extensionId) {
      latestHubByExt.set(extensionId, record.hub);
    }
    enforceCacheLruLimit(maxCachedHubs);
    if (prevRecord && prevRecord !== record) {
      void releaseRecord(prevRecord, { awaitDisposal: false });
    }
  };
  ensureHub();

  function configure(nextCwd) {
    if (disposed) return config;
    activeCwd = path.resolve(nextCwd ?? activeCwd);
    config = loadEquaxisConfig(activeCwd);
    ensureHub();
    return config;
  }

  async function dispose() {
    if (serviceDisposePromise) return serviceDisposePromise;
    disposed = true;
    const record = activeHubRecord;
    activeHubRecord = null;
    if (extensionId && record && latestHubByExt.get(extensionId) === record.hub) {
      latestHubByExt.delete(extensionId);
    }
    serviceDisposePromise = releaseRecord(record, { awaitDisposal: true });
    return serviceDisposePromise;
  }

  function record(ctx, event, data = {}) {
    if (disposed || !config.runtime.services.trace || config.observability?.enabled === false) return true;
    try {
      const payload = data && typeof data === "object" && !Array.isArray(data) ? data : { value: data };
      telemetry.emit({
        source: extensionId ?? "equaxis",
        event: String(event ?? "event"),
        level: payload.level ?? "info",
        ...(payload.kind ? { kind: payload.kind } : {}),
        ...(payload.status ? { status: payload.status } : {}),
        ...(payload.durationMs !== undefined ? { durationMs: payload.durationMs } : {}),
        ...(payload.target ? { target: payload.target } : {}),
        ...(payload.traceId ? { traceId: payload.traceId } : {}),
        ...(payload.spanId ? { spanId: payload.spanId } : {}),
        ...(payload.parentSpanId ? { parentSpanId: payload.parentSpanId } : {}),
        sessionId: ctx?.sessionManager?.getSessionId?.() ?? payload.sessionId,
        data: payload
      });
      return true;
    } catch (error) {
      if (ctx?.hasUI && config.runtime.services.diagnostics) {
        ctx.ui.notify(`${extensionId} trace failed: ${safeMessage(error)}`, "error");
      }
      return false;
    }
  }

  function notify(ctx, message, level = "info") {
    if (config.runtime.services.diagnostics && ctx?.hasUI) ctx.ui.notify(message, level);
  }

  function setStatus(ctx, key, value) {
    if (config.runtime.services.status && ctx?.ui?.setStatus) ctx.ui.setStatus(key, value);
  }

  return {
    version: EXTENSION_RUNTIME_SERVICES_VERSION,
    extensionId,
    pi,
    get cwd() { return activeCwd; },
    get config() { return config; },
    get telemetry() { return telemetry; },
    get hub() { return activeHubRecord?.hub ?? null; },
    get paths() {
      return {
        workspace: activeCwd,
        traceDir: path.resolve(activeCwd, config.reliability.traceDir),
        telemetryRoot: activeHubRecord?.telemetryDir ?? "",
        telemetryFile: activeHubRecord?.telemetryFile ?? "in-memory telemetry sink",
        memoryRoot: resolveMemoryRoot({
          cwd: activeCwd,
          storage: config.memory?.storage,
          rootDir: config.memory?.rootDir,
          homeDir,
          env
        })
      };
    },
    configure,
    dispose,
    trace: { record },
    diagnostics: { notify, message: safeMessage },
    status: { set: setStatus }
  };
}
