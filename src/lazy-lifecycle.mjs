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
 *   owner?: object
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

  let status = LAZY_SERVICE_STATES.IDLE;
  let instance;
  let inflight = null;
  let generation = 0;
  let degradedError = null;
  let reason = null;
  let loadAttempts = 0;
  let initializedAt = null;
  let failedAt = null;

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
      return Promise.reject(degradedError ?? buildDegradedError(name, reason ?? "degraded"));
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
        status = LAZY_SERVICE_STATES.READY;
        initializedAt = new Date().toISOString();
        return loaded;
      } catch (err) {
        if (myGeneration !== generation) {
          throw err;
        }
        const wrapped = buildDegradedError(name, err);
        instance = undefined;
        degradedError = wrapped;
        reason = wrapped.reason;
        status = LAZY_SERVICE_STATES.DEGRADED;
        failedAt = new Date().toISOString();
        throw wrapped;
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
      return { ok: true, status: LAZY_SERVICE_STATES.READY, value, reason: null };
    } catch (error) {
      return {
        ok: false,
        status,
        reason: reason ?? errorMessage(error),
        error
      };
    }
  }

  async function healthCheck() {
    if (status === LAZY_SERVICE_STATES.IDLE) {
      return { name, status, ok: true, initialized: false, reason: "not initialized (idle)" };
    }
    if (status === LAZY_SERVICE_STATES.INITIALIZING) {
      return { name, status, ok: true, initialized: false, reason: "initializing" };
    }
    if (status === LAZY_SERVICE_STATES.DEGRADED) {
      return { name, status, ok: false, initialized: false, reason };
    }
    if (typeof healthCheckImpl !== "function") {
      return { name, status, ok: true, initialized: true, reason: null };
    }
    try {
      const checkResult = await healthCheckImpl(instance);
      const unhealthy = checkResult === false
        || (checkResult && typeof checkResult === "object" && checkResult.ok === false);
      if (unhealthy) {
        const detail = checkResult && typeof checkResult === "object" && checkResult.reason
          ? String(checkResult.reason)
          : "health check failed";
        const prev = instance;
        const wrapped = buildDegradedError(name, new Error(detail));
        instance = undefined;
        degradedError = wrapped;
        reason = wrapped.reason;
        status = LAZY_SERVICE_STATES.DEGRADED;
        failedAt = new Date().toISOString();
        await safeDisposeInstance(prev).catch(() => {});
        return { name, status, ok: false, initialized: false, reason };
      }
      return {
        name,
        status,
        ok: true,
        initialized: true,
        reason: null,
        ...(checkResult && typeof checkResult === "object" ? checkResult : {})
      };
    } catch (error) {
      const prev = instance;
      const wrapped = buildDegradedError(name, error);
      instance = undefined;
      degradedError = wrapped;
      reason = wrapped.reason;
      status = LAZY_SERVICE_STATES.DEGRADED;
      failedAt = new Date().toISOString();
      await safeDisposeInstance(prev).catch(() => {});
      return { name, status, ok: false, initialized: false, reason };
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
      initializedAt,
      failedAt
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
