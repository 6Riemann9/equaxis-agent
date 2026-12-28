import fs from "node:fs";
import path from "node:path";
import { createHubDaemonManager } from "../hub-daemon.mjs";
import { requestJson } from "../hub-daemon/http-utils.mjs";
import { createLazyService } from "../lazy-lifecycle.mjs";
import { listProjectRuntimeCandidateDirs, resolveProjectRuntimeDir } from "#protocol/equaxis-paths";
import { createBoardStore, listSwarmIds, resolveSwarmDir } from "./board-store.mjs";
import { createRosterStore } from "./roster-store.mjs";
import { diffSwarmWorktree, requireWorktreeMember } from "./worktree-ops.mjs";

const MAX_VALID_PID = 2_147_483_647;
const NETWORK_DISCONNECT_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ENOTFOUND"
]);

/** 判断错误是否因无任何运行中 Swarm Hub（且禁用进程内自动拉起）触发 */
export function isNoActiveHubError(err) {
  return err?.code === "ENO_ACTIVE_HUB" || err?.cause?.code === "ENO_ACTIVE_HUB";
}

/** 只读扫描并加载工作区磁盘中已落盘的 Swarm 列表（不拉起 Hub、不伪造空目录） */
export function readSwarmListFromDisk(projectRoot = process.cwd()) {
  const resolvedRoot = path.resolve(projectRoot);
  const swarms = [];
  for (const id of listSwarmIds(resolvedRoot)) {
    const rosterFile = path.join(resolveSwarmDir(resolvedRoot, id), "roster.json");
    if (!fs.existsSync(rosterFile)) continue;
    const boardRes = createBoardStore({ projectRoot: resolvedRoot, swarmId: id }).readBoard({ limit: 50 });
    swarms.push(
      createRosterStore({ projectRoot: resolvedRoot, swarmId: id }).buildOverview({
        headSeq: boardRes.head ?? 0,
        recentBoard: boardRes.messages ?? []
      })
    );
  }
  return { ok: true, swarms };
}

/** 只读加载单个 Swarm 的磁盘快照；若 `roster.json` 尚未落盘则返回 `{ ok: true, overview: null }` */
export function readSwarmOverviewFromDisk(projectRoot = process.cwd(), swarmId = "default") {
  const resolvedRoot = path.resolve(projectRoot);
  const targetId = String(swarmId || "default");
  const rosterFile = path.join(resolveSwarmDir(resolvedRoot, targetId), "roster.json");
  if (!fs.existsSync(rosterFile)) {
    return { ok: true, overview: null };
  }
  const boardRes = createBoardStore({ projectRoot: resolvedRoot, swarmId: targetId }).readBoard({ limit: 50 });
  return {
    ok: true,
    overview: createRosterStore({ projectRoot: resolvedRoot, swarmId: targetId }).buildOverview({
      headSeq: boardRes.head ?? 0,
      recentBoard: boardRes.messages ?? []
    })
  };
}

/** 只读读取单个 Swarm 磁盘消息板；若 `board.jsonl` 不存在返回空消息 */
export function readSwarmBoardFromDisk(projectRoot = process.cwd(), params = {}) {
  const resolvedRoot = path.resolve(projectRoot);
  const targetId = String(params?.swarmId || "default");
  const boardFile = path.join(resolveSwarmDir(resolvedRoot, targetId), "board.jsonl");
  if (!fs.existsSync(boardFile)) {
    return { ok: true, messages: [], headSeq: 0 };
  }
  const boardRes = createBoardStore({ projectRoot: resolvedRoot, swarmId: targetId }).readBoard({
    since: params?.since,
    limit: params?.limit,
    seqs: params?.seqs
  });
  return {
    ok: true,
    messages: boardRes.messages ?? [],
    headSeq: typeof boardRes.head === "number" ? boardRes.head : 0
  };
}

/** 只读计算单个 Swarm Worker 隔离 Worktree 的 Diff（不拉起 Hub、不创建瞬态目录） */
export async function readSwarmWorktreeDiffFromDisk(projectRoot = process.cwd(), params = {}) {
  const resolvedRoot = path.resolve(projectRoot);
  const targetId = String(params?.swarmId || "default");
  const name = String(params?.name ?? "").trim();
  const rosterFile = path.join(resolveSwarmDir(resolvedRoot, targetId), "roster.json");
  if (!fs.existsSync(rosterFile)) {
    throw new Error(`Unknown swarm worker: "${name}"`);
  }
  const store = createRosterStore({ projectRoot: resolvedRoot, swarmId: targetId });
  const member = requireWorktreeMember(store, name);
  const diff = await diffSwarmWorktree({
    projectRoot: resolvedRoot,
    worktreeId: member.worktreeId,
    worktreePath: member.worktreePath
  });
  return { ...diff, swarmId: targetId, workerName: member.name };
}

function isNetworkDisconnectError(err, signal) {
  if (signal?.aborted || Number.isInteger(err?.statusCode)) return false;
  const code = err?.code || err?.cause?.code;
  return Boolean(code && NETWORK_DISCONNECT_CODES.has(code));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > MAX_VALID_PID) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // catch-ok: EPERM 表示进程存在但当前用户无权发信号，其余错误按进程已退出处理
    return err?.code === "EPERM";
  }
}

async function probeHubStateDir(stateDir) {
  const probeManager = createHubDaemonManager({ stateDir });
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
  return null;
}

/** 扫描当前项目专属用户隔离 swarms 目录下的 `.hub-cli-*`（并兼容旧工作区路径），复用存活 CLI Hub */
async function discoverProjectLocalHub(resolvedRoot) {
  const candidates = [];
  for (const swarmsRoot of listProjectRuntimeCandidateDirs(resolvedRoot, { defaultSubdir: "swarms" })) {
    if (!fs.existsSync(swarmsRoot)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(swarmsRoot, { withFileTypes: true });
    } catch {
      // catch-ok: 无法读取 swarms 目录时退回无外部 Hub
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(".hub-cli-")) continue;
      const candidateDir = path.join(swarmsRoot, entry.name);
      for (const fileName of ["hub.state.json", "state.json"]) {
        const stateFile = path.join(candidateDir, fileName);
        if (!fs.existsSync(stateFile)) continue;
        try {
          const stat = fs.statSync(stateFile);
          const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
          if (parsed?.pid !== undefined && !isPidAlive(Number(parsed.pid))) continue;
          candidates.push({ dir: candidateDir, mtimeMs: stat.mtimeMs });
          break;
        } catch {
          // catch-ok: 忽略损坏或写入瞬态的 Hub 状态文件
        }
      }
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const item of candidates) {
    const conn = await probeHubStateDir(item.dir);
    if (conn) return conn;
  }
  return null;
}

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
        if (!explicitStateDir) {
          const projectConn = await discoverProjectLocalHub(resolvedRoot);
          if (projectConn) return projectConn;
        }
        const externalConn = await probeHubStateDir(explicitStateDir);
        if (externalConn) return externalConn;
      }

      if (!autoStartInProcess) {
        const err = new Error("No running Equaxis Hub daemon found and autoStartInProcess is disabled");
        err.code = "ENO_ACTIVE_HUB";
        throw err;
      }

      // 纯 CLI 独立拉起时使用隔离状态目录，防止与未就绪全局锁冲突；并通过环境变量透传给子 Worker
      const localStateDir = explicitStateDir
        ? path.resolve(explicitStateDir)
        : path.join(
            resolveProjectRuntimeDir(resolvedRoot, { defaultSubdir: "swarms" }),
            `.hub-cli-${process.pid}`
          );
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
    let conn = await service.ensure();
    let res;
    try {
      res = await requestJson({
        host: conn.host,
        port: conn.port,
        method,
        reqPath,
        token: conn.token,
        body,
        timeoutMs,
        signal
      });
    } catch (err) {
      if (!isNetworkDisconnectError(err, signal)) throw err;
      // 外部 Hub 端口断连后重置服务，尝试重新发现或拉起并重试一次
      await service.dispose().catch(() => null);
      conn = await service.ensure();
      res = await requestJson({
        host: conn.host,
        port: conn.port,
        method,
        reqPath,
        token: conn.token,
        body,
        timeoutMs,
        signal
      });
    }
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
      if (Array.isArray(res.json?.conflicts)) err.conflicts = res.json.conflicts;
      if (typeof res.json?.conflicted === "boolean") err.conflicted = res.json.conflicted;
      if (Array.isArray(res.json?.conflictedFiles)) err.conflictedFiles = res.json.conflictedFiles;
      if (res.json?.conflictReport) err.conflictReport = res.json.conflictReport;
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
    statusWithOwnership: (swarmId = "default") => callHub("GET", "/swarms/status" + buildQuery({ swarmId })),
    overview: (swarmId = "default") =>
      callHub("GET", `/swarms/overview${buildQuery({ swarmId })}`),
    models: () => callHub("GET", `/swarms/models${buildQuery()}`),
    add: (params) => callHub("POST", "/swarms/add", withRoot(params), 60_000),
    post: (params) => callHub("POST", "/swarms/post", withRoot(params), 15_000),
    readBoard: (params = {}) =>
      callHub("GET", `/swarms/board${buildQuery(params)}`),
    wait: (params = {}, opts = {}) => {
      const { signal: paramSignal, ...cleanParams } = params ?? {};
      const signal = opts?.signal ?? paramSignal;
      const waitMs = Math.min(300_000, Math.max(100, Number(cleanParams.timeoutMs ?? 60_000)));
      const timeout = cleanParams.block ? Math.max(15_000, waitMs + 5000) : 15_000;
      return callHub("POST", "/swarms/wait", withRoot(cleanParams), timeout, signal);
    },
    switchModel: (params) => callHub("POST", "/swarms/model", withRoot(params), 20_000),
    kill: (params) => callHub("POST", "/swarms/kill", withRoot(params), 20_000),
    setTitle: (params) => callHub("POST", "/swarms/title", withRoot(params), 10_000),
    worktreeDiff: (params) =>
      callHub("GET", `/swarms/worktree/diff${buildQuery(params)}`),
    worktreeConflicts: (params) =>
      callHub("GET", `/swarms/worktree/conflicts${buildQuery(params)}`),
    worktreeSync: (params) =>
      callHub("POST", "/swarms/worktree/sync", withRoot(params), 120_000),
    worktreeMerge: (params) =>
      callHub("POST", "/swarms/worktree/merge", withRoot(params), 120_000),
    recordUsage: (params) => callHub("POST", "/swarms/usage", withRoot(params), 5_000),
    dispose: () => service.dispose()
  };
}
