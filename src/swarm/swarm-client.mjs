import fs from "node:fs";
import path from "node:path";
import { createHubDaemonManager } from "../hub-daemon.mjs";
import { requestJson } from "../hub-daemon/http-utils.mjs";
import { createLazyService } from "../lazy-lifecycle.mjs";

function cleanTempStateDir(dirPath) {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // catch-ok: 尽力清理 CLI 临时 Hub 状态目录，避免影响关闭路径
  }
}

/**
 * 创建 Swarm 控制面惰性客户端：
 * - 优先复用外部运行中的 Hub Daemon（如 Desktop 托管实例或父 Swarm 注入的 `EQUAXIS_HUB_STATE_DIR`）；
 * - 纯 CLI 无外部 Hub 时，经 `createLazyService` 惰性拉起 `inProcess` 轻量 Hub 控制面并在 `dispose()` 时全回收。
 * @param {{
 *   projectRoot?: string;
 *   stateDir?: string;
 *   owner?: unknown;
 *   preferExternal?: boolean;
 *   autoStartInProcess?: boolean;
 *   sessionBackendFactory?: unknown;
 *   cliPath?: string;
 * }} [options]
 */
export function createSwarmClient({
  projectRoot = process.cwd(),
  stateDir = undefined,
  owner = undefined,
  preferExternal = true,
  autoStartInProcess = true,
  sessionBackendFactory = undefined,
  cliPath = undefined
} = {}) {
  const resolvedRoot = path.resolve(projectRoot);
  let ownedManager = null;
  let ownedTempStateDir = null;

  const service = createLazyService({
    name: "swarm-hub-client",
    owner,
    load: async () => {
      const explicitStateDir = stateDir || process.env.EQUAXIS_HUB_STATE_DIR?.trim() || undefined;
      if (preferExternal) {
        const probeManager = createHubDaemonManager({ stateDir: explicitStateDir });
        const probe = await probeManager.status().catch(() => null);

        if (probe?.running && probe?.reachable && probe?.port) {
          const token = probeManager.readToken();
          if (token) {
            return {
              mode: "external",
              host: probe.host || "127.0.0.1",
              port: probe.port,
              token,
              stateDir: probeManager.stateDir
            };
          }
        }
      }

      if (!autoStartInProcess) {
        throw new Error("No running Equaxis Hub daemon found and autoStartInProcess is disabled");
      }

      // 纯 CLI 独立拉起时使用隔离状态目录，防止与未就绪全局锁冲突；并通过环境变量透传给子 Worker
      const localStateDir = explicitStateDir
        ? path.resolve(explicitStateDir)
        : path.join(resolvedRoot, ".pi", "runtime", "swarms", `.hub-cli-${process.pid}`);
      if (!explicitStateDir) {
        ownedTempStateDir = localStateDir;
      }

      const manager = createHubDaemonManager({
        stateDir: localStateDir,
        port: 0,
        sessionBackendFactory,
        cliPath
      });
      const started = await manager.startDetached({ inProcess: true });
      ownedManager = manager;
      const token = manager.readToken();
      return {
        mode: "in-process",
        host: started.host || "127.0.0.1",
        port: started.port,
        token,
        stateDir: manager.stateDir
      };
    },
    dispose: async () => {
      if (ownedManager) {
        await ownedManager.stop().catch(() => null);
        ownedManager = null;
      }
      if (ownedTempStateDir) {
        cleanTempStateDir(ownedTempStateDir);
        ownedTempStateDir = null;
      }
    }
  });

  async function callHub(method, reqPath, body = undefined, timeoutMs = 30_000, signal = undefined) {
    const conn = await service.ensure();
    const res = await requestJson({
      host: conn.host,
      port: conn.port,
      method,
      reqPath,
      token: conn.token,
      body,
      timeoutMs,
      signal
    });
    if (res.status < 200 || res.status >= 300 || !res.json?.ok) {
      const baseMsg = res.json?.error || `Hub swarm request failed (${method} ${reqPath}, HTTP ${res.status})`;
      const diag = res.json?.diagnostic && typeof res.json.diagnostic === "object" ? res.json.diagnostic : null;
      const diagParts = [];
      if (diag?.workerName && !baseMsg.includes(String(diag.workerName))) {
        diagParts.push(`worker=${diag.workerName}`);
      }
      if (diag?.phase && !baseMsg.includes(String(diag.phase))) {
        diagParts.push(`phase=${diag.phase}`);
      }
      if (Number.isInteger(diag?.exitCode) && !baseMsg.includes(`code=${diag.exitCode}`)) {
        diagParts.push(`exitCode=${diag.exitCode}`);
      }
      const message = diagParts.length > 0 ? `${baseMsg} [${diagParts.join(", ")}]` : baseMsg;
      const err = new Error(message);
      if (res.json?.code) err.code = res.json.code;
      if (diag) err.diagnostic = diag;
      err.statusCode = res.status;
      throw err;
    }
    return res.json;
  }

  function withRoot(payload = {}) {
    return { projectRoot: resolvedRoot, ...payload };
  }

  function buildQuery(params = {}) {
    const qs = new URLSearchParams();
    qs.set("projectRoot", resolvedRoot);
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === "") continue;
      if (Array.isArray(v)) {
        if (v.length > 0) qs.set(k, v.join(","));
      } else {
        qs.set(k, String(v));
      }
    }
    return `?${qs.toString()}`;
  }

  return {
    projectRoot: resolvedRoot,
    get ready() {
      return service.ready;
    },
    get status() {
      return service.status;
    },
    snapshot: () => service.snapshot(),
    ensure: () => service.ensure(),
    listSwarms: () => callHub("GET", `/swarms${buildQuery()}`),
    overview: (swarmId = "default") =>
      callHub("GET", `/swarms/overview${buildQuery({ swarmId })}`),
    models: () => callHub("GET", `/swarms/models${buildQuery()}`),
    add: (params) => callHub("POST", "/swarms/add", withRoot(params), 30_000),
    post: (params) => callHub("POST", "/swarms/post", withRoot(params), 15_000),
    readBoard: (params = {}) =>
      callHub("GET", `/swarms/board${buildQuery(params)}`),
    wait: (params = {}, opts = {}) => {
      const { signal: paramSignal, ...cleanParams } = params ?? {};
      const signal = opts?.signal ?? paramSignal;
      const timeout = cleanParams.block ? Math.max(15_000, Number(cleanParams.timeoutMs ?? 60_000) + 5000) : 15_000;
      return callHub("POST", "/swarms/wait", withRoot(cleanParams), timeout, signal);
    },
    switchModel: (params) => callHub("POST", "/swarms/model", withRoot(params), 20_000),
    kill: (params) => callHub("POST", "/swarms/kill", withRoot(params), 20_000),
    setTitle: (params) => callHub("POST", "/swarms/title", withRoot(params), 10_000),
    worktreeDiff: (params) =>
      callHub("GET", `/swarms/worktree/diff${buildQuery(params)}`),
    worktreeMerge: (params) =>
      callHub("POST", "/swarms/worktree/merge", withRoot(params), 20_000),
    recordUsage: (params) => callHub("POST", "/swarms/usage", withRoot(params), 5_000),
    dispose: () => service.dispose()
  };
}
