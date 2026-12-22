/**
 * 统一惰性生命周期原语（Architecture Reduction P2）
 *
 * 状态机：idle -> initializing -> ready | degraded
 * - 扩展加载/注册阶段仅声明服务，不执行任何进程、网络或重模块初始化
 * - 并发首次调用共享同一个单飞 initialization Promise（single-flight 去重）
 * - 初始化失败进入 degraded 并保留可读原因，不拖垮 Pi 核心
 * - 支持 reset() 清空降级状态并允许再次初始化，以及 dispose() 安全释放资源
 */

export const LAZY_SERVICE_STATES = Object.freeze({
  IDLE: "idle",
  INITIALIZING: "initializing",
  READY: "ready",
  DEGRADED: "degraded"
});

const ownerServices = new WeakMap();
const latestServicesByName = new Map();

function errorMessage(error) {
  if (error instanceof Error && error.message) return error.message;
  const text = String(error ?? "").trim();
  return text || "unknown initialization error";
}

function buildDegradedError(serviceName, cause) {
  const raw = errorMessage(cause);
  const prefix = `${serviceName} unavailable:`;
  const reason = raw.startsWith(prefix) ? raw : `${prefix} ${raw}`;
  const error = new Error(reason);
  error.name = "LazyServiceDegradedError";
  error.code = "LAZY_SERVICE_DEGRADED";
  error.serviceName = serviceName;
  error.reason = reason;
  if (cause !== undefined) error.cause = cause;
  return error;
}

/**
 * 将惰性服务绑定到宿主对象（例如 Pi ExtensionAPI）以便状态检查与统一销毁。
 */
export function registerLazyService(owner, service) {
  if (service?.name) {
    latestServicesByName.set(service.name, service);
  }
  if (!owner || typeof owner !== "object") return service;
  let services = ownerServices.get(owner);
  if (!services) {
    services = new Map();
    ownerServices.set(owner, services);
  }
  services.set(service.name, service);
  return service;
}

export function getLazyServices(owner) {
  if (!owner || typeof owner !== "object") return [];
  const services = ownerServices.get(owner);
  return services ? [...services.values()] : [];
}

export function getLazyService(owner, name) {
  if (!owner || typeof owner !== "object") return undefined;
  return ownerServices.get(owner)?.get(name);
}

export function getLazyServiceByName(name) {
  return latestServicesByName.get(String(name ?? ""));
}

export async function disposeLazyServices(owner) {
  const services = getLazyServices(owner);
  await Promise.all(services.map((service) => service.dispose().catch(() => {})));
}

/**
 * 创建惰性初始化服务包装器。
 *
 * @param {{
 *   name?: string,
 *   load: () => Promise<any> | any,
 *   dispose?: (instance: any) => Promise<void> | void,
 *   healthCheck?: (instance: any) => Promise<boolean | { ok: boolean, reason?: string }> | boolean | { ok: boolean, reason?: string },
 *   owner?: object,
 *   retryBackoffMs?: number,
 *   maxRetryBackoffMs?: number,
 *   maxAutoRetries?: number,
 *   now?: () => number
 * }} options
 */
export function createLazyService(options = {}) {
  const name = String(options.name ?? "lazy-service").trim() || "lazy-service";
  const load = options.load;
  const disposeImpl = options.dispose;
  const healthCheckImpl = options.healthCheck;
  if (typeof load !== "function") {
    throw new TypeError(`createLazyService("${name}") requires a load function`);
  }

  const retryBackoffMs =
    typeof options.retryBackoffMs === "number" && Number.isFinite(options.retryBackoffMs) && options.retryBackoffMs >= 0
      ? options.retryBackoffMs
      : 5000;
  const rawMaxBackoff =
    typeof options.maxRetryBackoffMs === "number" &&
    Number.isFinite(options.maxRetryBackoffMs) &&
    options.maxRetryBackoffMs >= 0
      ? options.maxRetryBackoffMs
      : 60_000;
  const maxRetryBackoffMs = Math.max(retryBackoffMs, rawMaxBackoff);
  const maxAutoRetries =
    typeof options.maxAutoRetries === "number" &&
    Number.isInteger(options.maxAutoRetries) &&
    options.maxAutoRetries >= 0
      ? options.maxAutoRetries
      : 5;
  const nowFn = typeof options.now === "function" ? options.now : () => Date.now();

  let status = LAZY_SERVICE_STATES.IDLE;
  let instance;
  let inflight = null;
  let generation = 0;
  let degradedError = null;
  let reason = null;
  let baseReason = null;
  let loadAttempts = 0;
  let consecutiveFailures = 0;
  let autoRetries = 0;
  let initializedAt = null;
  let failedAt = null;
  let nextRetryAt = null;

  function currentNow() {
    const val = Number(nowFn());
    return Number.isFinite(val) ? val : Date.now();
  }

  function computeRetryAfterMs(nowMs = currentNow()) {
    if (status !== LAZY_SERVICE_STATES.DEGRADED || nextRetryAt === null) {
      return null;
    }
    return Math.max(0, nextRetryAt - nowMs);
  }

  function enterDegraded(cause) {
    consecutiveFailures += 1;
    const failedAtMs = currentNow();
    failedAt = new Date(failedAtMs).toISOString();
    const wrapped = buildDegradedError(name, cause);
    baseReason = wrapped.reason;
    reason = wrapped.reason;
    status = LAZY_SERVICE_STATES.DEGRADED;
    if (autoRetries < maxAutoRetries) {
      const exponent = Math.max(0, consecutiveFailures - 1);
      const delayMs = Math.min(maxRetryBackoffMs, retryBackoffMs * Math.pow(2, exponent));
      nextRetryAt = failedAtMs + delayMs;
    } else {
      nextRetryAt = null;
    }
    wrapped.consecutiveFailures = consecutiveFailures;
    wrapped.autoRetries = autoRetries;
    wrapped.maxAutoRetries = maxAutoRetries;
    wrapped.failedAt = failedAt;
    wrapped.nextRetryAt = nextRetryAt;
    wrapped.retryAfterMs = computeRetryAfterMs(failedAtMs);
    instance = undefined;
    degradedError = wrapped;
    return wrapped;
  }

  function buildCooldownRejectionError(nowMs) {
    const core = baseReason ?? buildDegradedError(name, reason ?? "degraded").reason;
    if (autoRetries >= maxAutoRetries || nextRetryAt === null) {
      const err = new Error(
        `${core} (max auto-retries (${maxAutoRetries}) exhausted; call reset() to retry)`
      );
      err.name = "LazyServiceDegradedError";
      err.code = "LAZY_SERVICE_DEGRADED";
      err.serviceName = name;
      err.reason = core;
      err.consecutiveFailures = consecutiveFailures;
      err.autoRetries = autoRetries;
      err.maxAutoRetries = maxAutoRetries;
      err.failedAt = failedAt;
      err.nextRetryAt = null;
      err.retryAfterMs = null;
      if (degradedError?.cause !== undefined) err.cause = degradedError.cause;
      return err;
    }
    const retryAfterMs = Math.max(0, nextRetryAt - nowMs);
    const err = new Error(`${core} (cooldown active, retry in ${retryAfterMs}ms)`);
    err.name = "LazyServiceDegradedError";
    err.code = "LAZY_SERVICE_DEGRADED";
    err.serviceName = name;
    err.reason = core;
    err.consecutiveFailures = consecutiveFailures;
    err.autoRetries = autoRetries;
    err.maxAutoRetries = maxAutoRetries;
    err.failedAt = failedAt;
    err.nextRetryAt = nextRetryAt;
    err.retryAfterMs = retryAfterMs;
    if (degradedError?.cause !== undefined) err.cause = degradedError.cause;
    return err;
  }

  async function safeDisposeInstance(target) {
    if (target === undefined || typeof disposeImpl !== "function") return;
    await disposeImpl(target);
  }

  function ensure() {
    if (status === LAZY_SERVICE_STATES.READY) {
      return Promise.resolve(instance);
    }
    if (status === LAZY_SERVICE_STATES.INITIALIZING && inflight) {
      return inflight;
    }
    if (status === LAZY_SERVICE_STATES.DEGRADED) {
      const nowMs = currentNow();
      if (autoRetries >= maxAutoRetries || nextRetryAt === null || nowMs < nextRetryAt) {
        return Promise.reject(buildCooldownRejectionError(nowMs));
      }
      autoRetries += 1;
    }

    status = LAZY_SERVICE_STATES.INITIALIZING;
    loadAttempts += 1;
    const myGeneration = generation;

    inflight = (async () => {
      try {
        const loaded = await Promise.resolve().then(() => load());
        if (myGeneration !== generation) {
          await safeDisposeInstance(loaded).catch(() => {});
          const resetErr = new Error(`${name} was reset during initialization`);
          resetErr.code = "LAZY_SERVICE_RESET";
          throw resetErr;
        }
        instance = loaded;
        degradedError = null;
        reason = null;
        baseReason = null;
        consecutiveFailures = 0;
        autoRetries = 0;
        nextRetryAt = null;
        failedAt = null;
        status = LAZY_SERVICE_STATES.READY;
        initializedAt = new Date(currentNow()).toISOString();
        return loaded;
      } catch (err) {
        if (myGeneration !== generation) {
          throw err;
        }
        throw enterDegraded(err);
      } finally {
        if (myGeneration === generation) {
          inflight = null;
        }
      }
    })();

    return inflight;
  }

  async function tryEnsure() {
    try {
      const value = await ensure();
      return {
        ok: true,
        status: LAZY_SERVICE_STATES.READY,
        value,
        reason: null,
        consecutiveFailures: 0,
        nextRetryAt: null,
        retryAfterMs: null
      };
    } catch (error) {
      return {
        ok: false,
        status,
        reason: reason ?? errorMessage(error),
        error,
        consecutiveFailures,
        nextRetryAt,
        retryAfterMs: computeRetryAfterMs()
      };
    }
  }

  async function healthCheck() {
    if (status === LAZY_SERVICE_STATES.IDLE) {
      return {
        name,
        status,
        ok: true,
        initialized: false,
        reason: "not initialized (idle)",
        consecutiveFailures,
        nextRetryAt,
        retryAfterMs: null,
        failedAt,
        autoRetries,
        maxAutoRetries
      };
    }
    if (status === LAZY_SERVICE_STATES.INITIALIZING) {
      return {
        name,
        status,
        ok: true,
        initialized: false,
        reason: "initializing",
        consecutiveFailures,
        nextRetryAt,
        retryAfterMs: null,
        failedAt,
        autoRetries,
        maxAutoRetries
      };
    }
    if (status === LAZY_SERVICE_STATES.DEGRADED) {
      return {
        name,
        status,
        ok: false,
        initialized: false,
        reason,
        consecutiveFailures,
        nextRetryAt,
        retryAfterMs: computeRetryAfterMs(),
        failedAt,
        autoRetries,
        maxAutoRetries
      };
    }
    if (typeof healthCheckImpl !== "function") {
      return {
        name,
        status,
        ok: true,
        initialized: true,
        reason: null,
        consecutiveFailures: 0,
        nextRetryAt: null,
        retryAfterMs: null,
        failedAt: null,
        autoRetries: 0,
        maxAutoRetries
      };
    }
    const myGeneration = generation;
    try {
      const checkResult = await healthCheckImpl(instance);
      if (myGeneration !== generation) {
        return {
          name,
          status,
          ok: false,
          initialized: status === LAZY_SERVICE_STATES.READY && instance !== undefined,
          reason: "superseded by lifecycle reset",
          consecutiveFailures,
          nextRetryAt,
          retryAfterMs: computeRetryAfterMs(),
          failedAt,
          autoRetries,
          maxAutoRetries
        };
      }
      const unhealthy = checkResult === false
        || (checkResult && typeof checkResult === "object" && checkResult.ok === false);
      if (unhealthy) {
        const detail = checkResult && typeof checkResult === "object" && checkResult.reason
          ? String(checkResult.reason)
          : "health check failed";
        const prev = instance;
        enterDegraded(new Error(detail));
        await safeDisposeInstance(prev).catch(() => {});
        return {
          name,
          status,
          ok: false,
          initialized: false,
          reason,
          consecutiveFailures,
          nextRetryAt,
          retryAfterMs: computeRetryAfterMs(),
          failedAt,
          autoRetries,
          maxAutoRetries
        };
      }
      return {
        name,
        status,
        ok: true,
        initialized: true,
        reason: null,
        consecutiveFailures: 0,
        nextRetryAt: null,
        retryAfterMs: null,
        failedAt: null,
        autoRetries: 0,
        maxAutoRetries,
        ...(checkResult && typeof checkResult === "object" ? checkResult : {})
      };
    } catch (error) {
      if (myGeneration !== generation) {
        return {
          name,
          status,
          ok: false,
          initialized: status === LAZY_SERVICE_STATES.READY && instance !== undefined,
          reason: "superseded by lifecycle reset",
          consecutiveFailures,
          nextRetryAt,
          retryAfterMs: computeRetryAfterMs(),
          failedAt,
          autoRetries,
          maxAutoRetries
        };
      }
      const prev = instance;
      enterDegraded(error);
      await safeDisposeInstance(prev).catch(() => {});
      return {
        name,
        status,
        ok: false,
        initialized: false,
        reason,
        consecutiveFailures,
        nextRetryAt,
        retryAfterMs: computeRetryAfterMs(),
        failedAt,
        autoRetries,
        maxAutoRetries
      };
    }
  }

  function clearToIdle() {
    generation += 1;
    const prevInstance = instance;
    const prevInflight = inflight;
    instance = undefined;
    inflight = null;
    degradedError = null;
    reason = null;
    baseReason = null;
    consecutiveFailures = 0;
    autoRetries = 0;
    nextRetryAt = null;
    failedAt = null;
    status = LAZY_SERVICE_STATES.IDLE;
    return { prevInstance, prevInflight };
  }

  async function dispose() {
    const { prevInstance, prevInflight } = clearToIdle();
    if (prevInflight) {
      await Promise.resolve(prevInflight).catch(() => {});
    }
    await safeDisposeInstance(prevInstance);
  }

  async function reset() {
    const { prevInstance, prevInflight } = clearToIdle();
    if (prevInflight) {
      await Promise.resolve(prevInflight).catch(() => {});
    }
    await safeDisposeInstance(prevInstance).catch(() => {});
  }

  function snapshot() {
    return {
      name,
      status,
      ready: status === LAZY_SERVICE_STATES.READY,
      degraded: status === LAZY_SERVICE_STATES.DEGRADED,
      reason,
      loadAttempts,
      consecutiveFailures,
      autoRetries,
      maxAutoRetries,
      initializedAt,
      failedAt,
      nextRetryAt,
      retryAfterMs: computeRetryAfterMs()
    };
  }

  const service = {
    name,
    get status() { return status; },
    get state() { return status; },
    get ready() { return status === LAZY_SERVICE_STATES.READY; },
    get degraded() { return status === LAZY_SERVICE_STATES.DEGRADED; },
    get reason() { return reason; },
    get error() { return degradedError; },
    get consecutiveFailures() { return consecutiveFailures; },
    get autoRetries() { return autoRetries; },
    get failedAt() { return failedAt; },
    get nextRetryAt() { return nextRetryAt; },
    get retryAfterMs() { return computeRetryAfterMs(); },
    get instance() { return status === LAZY_SERVICE_STATES.READY ? instance : undefined; },
    ensure,
    tryEnsure,
    healthCheck,
    dispose,
    reset,
    snapshot
  };

  if (options.owner) {
    registerLazyService(options.owner, service);
  }
  return service;
}
