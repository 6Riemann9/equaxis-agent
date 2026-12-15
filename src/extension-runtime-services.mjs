import crypto from "node:crypto";
import path from "node:path";
import { resolveMemoryRoot } from "#memory";
import {
  createLlmPayloadStore,
  createOtlpHttpExporter,
  createRotatingJsonlStore,
  createTelemetryHub,
  extractTraceEnv,
  normalizeLocalLlmIoMode,
  resolveTelemetryRoot
} from "#observability";
import { StaleEditGuard } from "#sandbox/workspace-guard";
import { loadEquaxisConfig } from "./equaxis-config.mjs";

export const EXTENSION_RUNTIME_SERVICES_VERSION = 1;
const DEFAULT_MAX_CACHED_HUBS = 32;
const TELEMETRY_LEVEL_RANK = { debug: 0, info: 1, warn: 2, error: 3 };
const DEFAULT_PERSIST_MIN_LEVEL = "info";
const LIFTED_ENVELOPE_KEYS = [
  "level",
  "kind",
  "status",
  "durationMs",
  "target",
  "traceId",
  "spanId",
  "parentSpanId",
  "sessionId"
];

function normalizePersistMinLevel(raw) {
  const candidate = String(raw ?? "").trim().toLowerCase();
  return Object.hasOwn(TELEMETRY_LEVEL_RANK, candidate) ? candidate : DEFAULT_PERSIST_MIN_LEVEL;
}

function resolvePersistMinLevel(config, options = {}) {
  const obs = config?.observability ?? {};
  const env = options.env ?? process.env;
  return normalizePersistMinLevel(
    options.persistMinLevel ??
      obs.persistMinLevel ??
      env?.EQUAXIS_TELEMETRY_PERSIST_MIN_LEVEL ??
      DEFAULT_PERSIST_MIN_LEVEL
  );
}

function wrapStoreWithMinLevel(store, minLevel) {
  if (!store) return null;
  const normalizedMin = normalizePersistMinLevel(minLevel);
  const minRank = TELEMETRY_LEVEL_RANK[normalizedMin];
  if (minRank <= 0) return store;
  return {
    ...store,
    append(envelope) {
      const rank =
        TELEMETRY_LEVEL_RANK[String(envelope?.level ?? "info").toLowerCase()] ?? TELEMETRY_LEVEL_RANK.info;
      if (rank < minRank) {
        return { ok: true, skipped: true, bytes: 0 };
      }
      return store.append(envelope);
    }
  };
}

const hubByWorkspace = new Map();
const latestHubByExt = new Map();
const staleEditGuardByWorkspace = new Map();
const pendingDisposals = new Set();

/**
 * 获取当前工作区跨扩展共享的 StaleEditGuard 单例，消除 reliability-harness 与 code-intelligence 双实例脑裂。
 */
export function getSharedStaleEditGuard(cwd) {
  const key = workspaceKey(cwd);
  let guard = staleEditGuardByWorkspace.get(key);
  if (!guard) {
    guard = new StaleEditGuard();
    staleEditGuardByWorkspace.set(key, guard);
  }
  return guard;
}

/**
 * 清理共享 StaleEditGuard 缓存（供测试隔离或会话卸载使用）。
 */
export function resetSharedStaleEditGuards() {
  staleEditGuardByWorkspace.clear();
}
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
      persistMinLevel: obs.persistMinLevel ?? null,
      storage: obs.storage ?? "project-global",
      rootDir: obs.rootDir ?? "",
      redactionMode: obs.redactionMode ?? "full",
      captureLocalLlmIo: obs.captureLocalLlmIo ?? "redacted",
      maxPayloadDirBytes: obs.maxPayloadDirBytes ?? null,
      maxPayloadFiles: obs.maxPayloadFiles ?? null,
      maxBufferEvents: obs.maxBufferEvents ?? null,
      maxFileBytes: obs.maxFileBytes ?? null,
      maxFiles: obs.maxFiles ?? null,
      otlp: obs.otlp ?? null
    },
    overrides: {
      maxEvents: options.maxEvents ?? null,
      persist: options.persist ?? null,
      persistMinLevel: options.persistMinLevel ?? env?.EQUAXIS_TELEMETRY_PERSIST_MIN_LEVEL ?? null,
      otlpEnabled: options.otlpEnabled ?? null,
      redactionMode: options.redactionMode ?? null,
      captureLocalLlmIo: options.captureLocalLlmIo ?? env?.EQUAXIS_TELEMETRY_CAPTURE_LOCAL_LLM_IO ?? null,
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

  const persistMinLevel = resolvePersistMinLevel(config, options);
  const rawStore = persistEnabled
    ? createRotatingJsonlStore({
        dir: telemetryDir,
        fileName: "events.jsonl",
        maxFileBytes: obs.maxFileBytes,
        maxFiles: obs.maxFiles
      })
    : null;
  const store = wrapStoreWithMinLevel(rawStore, persistMinLevel);
  const requestedLlmIoMode = normalizeLocalLlmIoMode(
    options.captureLocalLlmIo ??
      env?.EQUAXIS_TELEMETRY_CAPTURE_LOCAL_LLM_IO ??
      obs.captureLocalLlmIo ??
      "redacted"
  );
  const llmPayloadStore = createLlmPayloadStore({
    dir: telemetryDir,
    mode: persistEnabled ? requestedLlmIoMode : "off",
    maxDirBytes: obs.maxPayloadDirBytes,
    maxFiles: obs.maxPayloadFiles
  });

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
    llmPayloadStore,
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
 * @param {"debug" | "info" | "warn" | "error"} [options.persistMinLevel]
 * @param {string} [options.homeDir]
 * @param {Record<string, string | undefined>} [options.env]
 * @param {any} [options.fetchImpl]
 * @param {boolean} [options.otlpEnabled]
 * @param {string} [options.redactionMode]
 * @param {"off" | "redacted" | "raw"} [options.captureLocalLlmIo]
 * @param {number} [options.maxCachedHubs]
 */
export function createExtensionRuntimeServices(options = {}) {
  const {
    cwd,
    extensionId,
    pi,
    maxEvents,
    persist,
    persistMinLevel,
    homeDir,
    env,
    fetchImpl,
    otlpEnabled,
    redactionMode,
    captureLocalLlmIo,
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
    persistMinLevel,
    homeDir,
    env,
    fetchImpl,
    otlpEnabled,
    redactionMode,
    captureLocalLlmIo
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
      const rawPayload = data && typeof data === "object" && !Array.isArray(data) ? data : { value: data };
      const level = rawPayload.level ?? "info";
      const kind = rawPayload.kind || undefined;
      const status = rawPayload.status || undefined;
      const durationMs =
        typeof rawPayload.durationMs === "number" && Number.isFinite(rawPayload.durationMs)
          ? rawPayload.durationMs
          : undefined;
      const target = rawPayload.target || undefined;
      const traceId = rawPayload.traceId || undefined;
      const spanId = rawPayload.spanId || undefined;
      const parentSpanId = rawPayload.parentSpanId || undefined;
      const sessionId = ctx?.sessionManager?.getSessionId?.() ?? rawPayload.sessionId;

      // 剥离已提升至信封顶层的控制面字段，避免落盘 JSONL 双份冗余
      const cleanData = { ...rawPayload };
      for (const key of LIFTED_ENVELOPE_KEYS) {
        if (Object.hasOwn(cleanData, key)) {
          delete cleanData[key];
        }
      }

      telemetry.emit({
        source: extensionId ?? "equaxis",
        event: String(event ?? "event"),
        level,
        ...(kind ? { kind } : {}),
        ...(status ? { status } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(target ? { target } : {}),
        ...(traceId ? { traceId } : {}),
        ...(spanId ? { spanId } : {}),
        ...(parentSpanId ? { parentSpanId } : {}),
        ...(sessionId ? { sessionId } : {}),
        data: cleanData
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
    llmPayloads: {
      get mode() {
        return activeHubRecord?.llmPayloadStore?.mode ?? "off";
      },
      get dir() {
        return activeHubRecord?.llmPayloadStore?.dir ?? "";
      },
      recordRequest(input) {
        if (disposed || !activeHubRecord?.llmPayloadStore) {
          return { ok: true, skipped: true, recordId: undefined, systemPromptSha: undefined };
        }
        return activeHubRecord.llmPayloadStore.recordRequest(input);
      },
      recordResponse(input) {
        if (disposed || !activeHubRecord?.llmPayloadStore) {
          return { ok: true, skipped: true, recordId: input?.recordId };
        }
        return activeHubRecord.llmPayloadStore.recordResponse(input);
      },
      getRecordIdForTurnSpan(turnSpanId) {
        if (disposed || !activeHubRecord?.llmPayloadStore) return undefined;
        return activeHubRecord.llmPayloadStore.getRecordIdForTurnSpan(turnSpanId);
      }
    },
    diagnostics: { notify, message: safeMessage },
    status: { set: setStatus }
  };
}
