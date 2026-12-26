import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_TELEPORT_LEASE_MS,
  MAX_TELEPORT_LEASE_MS,
  TELEPORT_ERROR_CODES,
  TELEPORT_TARGETS,
  TeleportError,
  acquireSessionTeleportLock,
  buildTeleportCommand,
  getSessionTeleportStatus,
  isPidAlive,
  releaseSessionTeleportLock,
  resolveDefaultTeleportStateDir,
  sanitizeOptionalPathField,
  scrubTeleportText,
  transferSessionTeleport,
  validateExpectedSeq,
  validateSessionId,
  validateTeleportTarget
} from "#protocol/teleport";
import { requestJson } from "./hub-daemon/http-utils.mjs";
import {
  readJsonSafe,
  resolveDefaultHubStateDir,
  sanitizeIdentifier
} from "./hub-daemon/security-utils.mjs";

export {
  DEFAULT_TELEPORT_LEASE_MS,
  MAX_TELEPORT_LEASE_MS,
  TELEPORT_TARGETS,
  TeleportError,
  acquireSessionTeleportLock,
  buildTeleportCommand,
  getSessionTeleportStatus,
  isPidAlive,
  releaseSessionTeleportLock,
  resolveDefaultTeleportStateDir,
  scrubTeleportText,
  transferSessionTeleport,
  validateExpectedSeq,
  validateSessionId,
  validateTeleportTarget
};

const HUB_CLIENT_TYPE_MAP = Object.freeze({
  cli: "cli",
  desktop: "desktop",
  companion: "companion",
  pwa: "companion"
});

function resolveClientTypeForHub(rawType, teleportTarget) {
  const candidate = sanitizeIdentifier(rawType || HUB_CLIENT_TYPE_MAP[teleportTarget] || "cli").toLowerCase();
  if (candidate === "pwa") return "companion";
  if (candidate === "desktop" || candidate === "cli" || candidate === "companion") return candidate;
  throw new TeleportError(
    TELEPORT_ERROR_CODES.INVALID_INPUT,
    `非法的 clientType "${String(rawType)}"（仅支持 desktop | cli | companion）`
  );
}

function readHubEndpointFromStateDir(stateDir) {
  const resolved = path.resolve(stateDir);
  const state = readJsonSafe(path.join(resolved, "hub.state.json"));
  let token = "";
  try {
    token = fs.readFileSync(path.join(resolved, "hub.token"), "utf8").trim();
  } catch {
    // catch-ok: 未找到 hub.token 时交由调用方判定 Hub 是否可用
    token = "";
  }
  const pid = Number(state?.pid ?? 0);
  const running = Boolean(state?.status === "running" && state?.port && pid > 0 && isPidAlive(pid));
  const rawHost = typeof state?.host === "string" && state.host.trim() ? state.host.trim() : "127.0.0.1";
  const host = rawHost === "0.0.0.0" || rawHost === "::" ? "127.0.0.1" : rawHost;
  return { resolved, state, token, running, host, port: Number(state?.port ?? 0) };
}

/**
 * 协调 Hub Daemon 多订阅写锁移交（`POST /sessions/lock/handover`）与可选本地 Teleport 接力锁更新。
 */
export async function handoverSessionWriteLock(options = {}) {
  const rawSessionId = sanitizeIdentifier(options.sessionId);
  if (!rawSessionId) {
    throw new TeleportError(TELEPORT_ERROR_CODES.INVALID_INPUT, "sessionId 不能为空");
  }

  const target = options.to !== undefined || options.target !== undefined
    ? validateTeleportTarget(options.to ?? options.target, "to")
    : (options.clientType && TELEPORT_TARGETS.includes(String(options.clientType).toLowerCase())
        ? String(options.clientType).toLowerCase()
        : "cli");
  const toClientType = resolveClientTypeForHub(options.toClientType ?? options.clientType, target);
  const toClientId =
    sanitizeIdentifier(options.toClientId ?? options.targetClientId ?? options.clientId) ||
    `${toClientType}-${process.pid}`;
  const fromClientId = options.fromClientId !== undefined ? sanitizeIdentifier(options.fromClientId) : undefined;
  const expectedLockEpoch =
    options.expectedLockEpoch !== undefined && options.expectedLockEpoch !== null
      ? Number(options.expectedLockEpoch)
      : undefined;
  if (expectedLockEpoch !== undefined && (!Number.isInteger(expectedLockEpoch) || expectedLockEpoch < 0)) {
    throw new TeleportError(TELEPORT_ERROR_CODES.INVALID_INPUT, "expectedLockEpoch 必须为非负整数");
  }
  const expectedSeq = validateExpectedSeq(options.expectedSeq);
  const cwd = sanitizeOptionalPathField(options.cwd, "cwd");
  const sessionFile = sanitizeOptionalPathField(options.sessionFile, "sessionFile");
  const reason = options.reason ? scrubTeleportText(String(options.reason)).slice(0, 256) : undefined;
  const leaseMs = options.leaseMs;

  const explicitHub = Boolean(
    options.hubManager || options.hubStateDir || options.hubUrl || (options.hubHost && options.hubPort)
  );
  const hasTeleportStateDir = Boolean(options.stateDir || process.env.EQUAXIS_TELEPORT_DIR?.trim());
  const shouldRunLocalTeleport =
    options.localTeleport === true ||
    (options.localTeleport !== false && (hasTeleportStateDir || !explicitHub));

  // 前置校验本地 Teleport 参数与乐观锁 seq，防止在本地接力必然冲突时提前变更 Hub 写锁造成脑裂
  if (shouldRunLocalTeleport) {
    validateSessionId(rawSessionId);
    if (expectedSeq !== undefined) {
      const currentStatus = await getSessionTeleportStatus({
        sessionId: rawSessionId,
        stateDir: options.stateDir
      });
      if (currentStatus.seq !== expectedSeq) {
        throw new TeleportError(
          TELEPORT_ERROR_CODES.SEQ_CONFLICT,
          `TELEPORT_SEQ_CONFLICT: 会话 ${rawSessionId} 期望 seq=${expectedSeq}，当前 seq=${currentStatus.seq}`,
          { expectedSeq, actualSeq: currentStatus.seq, lock: currentStatus }
        );
      }
    }
  }

  let hubHandover = null;
  let activeHubConn = null;
  const sender = options.hubRequestImpl ?? requestJson;

  if (options.hubManager && typeof options.hubManager.handoverSessionWriteLock === "function") {
    hubHandover = await options.hubManager.handoverSessionWriteLock({
      sessionId: rawSessionId,
      toClientId,
      toClientType,
      ...(fromClientId ? { fromClientId } : {}),
      ...(expectedLockEpoch !== undefined ? { expectedLockEpoch } : {}),
      ...(leaseMs !== undefined ? { leaseMs } : {}),
      ...(reason ? { reason } : {})
    });
  } else if (options.hub !== false) {
    let conn = null;
    if (options.hubUrl) {
      const parsed = new URL(String(options.hubUrl));
      const token = String(options.hubToken ?? options.token ?? "").trim();
      if (!token) throw new TeleportError(TELEPORT_ERROR_CODES.INVALID_INPUT, "hubUrl 模式需要提供 hubToken");
      conn = { host: parsed.hostname.replace(/^\[(.*)\]$/, "$1"), port: Number(parsed.port || 80), token };
    } else if (options.hubHost && options.hubPort) {
      const token = String(options.hubToken ?? options.token ?? "").trim();
      if (!token) throw new TeleportError(TELEPORT_ERROR_CODES.INVALID_INPUT, "hubHost 模式需要提供 hubToken");
      conn = { host: options.hubHost, port: Number(options.hubPort), token };
    } else {
      const dir = options.hubStateDir || resolveDefaultHubStateDir();
      const probed = readHubEndpointFromStateDir(dir);
      if (probed.running && probed.port > 0 && probed.token) {
        conn = { host: probed.host, port: probed.port, token: probed.token };
      } else if (explicitHub) {
        throw new TeleportError(
          TELEPORT_ERROR_CODES.LOCK_BUSY,
          `Hub Daemon 未运行或缺少凭据 (${probed.resolved})`
        );
      }
    }

    if (conn) {
      activeHubConn = conn;
      const res = await sender({
        host: conn.host,
        port: conn.port,
        method: "POST",
        reqPath: "/sessions/lock/handover",
        token: conn.token,
        body: {
          sessionId: rawSessionId,
          toClientId,
          toClientType,
          ...(fromClientId ? { fromClientId } : {}),
          ...(expectedLockEpoch !== undefined ? { expectedLockEpoch } : {}),
          ...(leaseMs !== undefined ? { leaseMs } : {}),
          ...(reason ? { reason } : {})
        },
        timeoutMs: options.timeoutMs ?? 5000
      });
      if (res.status < 200 || res.status >= 300 || !res.json?.ok) {
        const err = new TeleportError(
          res.json?.code || TELEPORT_ERROR_CODES.LOCK_HELD,
          res.json?.error || `Hub handover failed with HTTP ${res.status}`,
          { lock: res.json?.holder ?? undefined }
        );
        err.statusCode = res.status;
        if (res.json?.lockEpoch !== undefined) err.lockEpoch = res.json.lockEpoch;
        if (res.json?.holder !== undefined) err.holder = res.json.holder;
        throw err;
      }
      hubHandover = res.json;
    }
  }

  let teleport = null;
  if (shouldRunLocalTeleport) {
    try {
      teleport = await transferSessionTeleport({
        sessionId: rawSessionId,
        to: target,
        ...(options.from !== undefined && TELEPORT_TARGETS.includes(String(options.from)) ? { from: options.from } : {}),
        expectedSeq,
        cwd,
        sessionFile,
        holderId: toClientId,
        ...(leaseMs !== undefined ? { leaseMs } : {}),
        ...(reason ? { note: reason } : {}),
        stateDir: options.stateDir
      });
    } catch (teleportErr) {
      // 并发竞态导致本地接力失败时，尽力将已变更的 Hub 写锁回滚至原持有者，防止双端脑裂
      const prevHolder = hubHandover?.previousHolder;
      if (prevHolder?.clientId) {
        const rollbackBody = {
          sessionId: rawSessionId,
          toClientId: prevHolder.clientId,
          toClientType: prevHolder.clientType || "cli",
          fromClientId: toClientId,
          ...(hubHandover.lockEpoch !== undefined ? { expectedLockEpoch: hubHandover.lockEpoch } : {}),
          reason: "rollback_after_local_teleport_conflict"
        };
        try {
          if (options.hubManager && typeof options.hubManager.handoverSessionWriteLock === "function") {
            await options.hubManager.handoverSessionWriteLock(rollbackBody);
          } else if (activeHubConn) {
            await sender({
              host: activeHubConn.host,
              port: activeHubConn.port,
              method: "POST",
              reqPath: "/sessions/lock/handover",
              token: activeHubConn.token,
              body: rollbackBody,
              timeoutMs: options.timeoutMs ?? 5000
            });
          }
        } catch {
          // catch-ok: 回滚 Hub 写锁尽力而为，保留原始 Teleport 冲突异常上抛
        }
      }
      throw teleportErr;
    }
  }

  const command =
    teleport?.command ??
    `equaxis teleport handover ${rawSessionId} --to ${target} --to-client-id ${toClientId}${
      hubHandover?.lockEpoch !== undefined ? ` --expected-epoch ${hubHandover.lockEpoch}` : ""
    }`;
  const hint = [
    `会话 ${rawSessionId} 写锁已移交至 ${toClientId} (${toClientType})`,
    hubHandover ? `lockEpoch=${hubHandover.lockEpoch} seq=${hubHandover.seq}` : "Hub Daemon 未运行，已跳过 Hub 写锁同步",
    `后续接力命令: ${command}`
  ].join("；");

  return {
    ok: true,
    action: "handover",
    sessionId: rawSessionId,
    to: target,
    toClientId,
    toClientType,
    ...(fromClientId ? { fromClientId } : {}),
    ...(hubHandover
      ? {
          lockEpoch: hubHandover.lockEpoch,
          seq: hubHandover.seq,
          holder: hubHandover.holder,
          previousHolder: hubHandover.previousHolder ?? null,
          hubHandover
        }
      : {
          seq: teleport?.seq ?? 0,
          hubHandover: { ok: false, skipped: true }
        }),
    ...(teleport ? { teleport, teleportSeq: teleport.seq } : {}),
    command,
    hint
  };
}

/**
 * 解析 `equaxis teleport [handover] <session-id> [...]` 命令行参数。
 */
export function parseTeleportCliArgs(args = []) {
  let sessionId;
  let to;
  let toClientId;
  let fromClientId;
  let clientType;
  let status = false;
  let release = false;
  let handover = false;
  let expectedSeq;
  let expectedEpoch;
  let leaseMs;
  let reason;
  let cwd;
  let stateDir;
  let hubStateDir;
  let hubUrl;
  let json = false;
  let help = false;

  const takeValue = (index, flag) => {
    const next = args[index + 1];
    if (next === undefined || next.startsWith("-")) {
      throw new TeleportError(TELEPORT_ERROR_CODES.INVALID_INPUT, `${flag} 缺少参数值`);
    }
    return next;
  };

  const parseNonNegInt = (raw, flag) => {
    if (!/^\d+$/.test(raw)) {
      throw new TeleportError(TELEPORT_ERROR_CODES.INVALID_INPUT, `非法的 ${flag}: "${raw}"`);
    }
    return Number(raw);
  };

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === "--help" || token === "-h") { help = true; continue; }
    if (token === "--json") { json = true; continue; }
    if (token === "--status") { status = true; continue; }
    if (token === "--release") { release = true; continue; }
    if (token === "--handover") { handover = true; continue; }
    if (token === "--to" || token.startsWith("--to=")) {
      const val = token.includes("=") ? token.slice("--to=".length) : takeValue(i, "--to");
      if (!token.includes("=")) i += 1;
      to = validateTeleportTarget(val, "--to");
      continue;
    }
    if (token === "--to-client-id" || token.startsWith("--to-client-id=") || token === "--client-id" || token.startsWith("--client-id=")) {
      const eq = token.indexOf("=");
      toClientId = sanitizeIdentifier(eq !== -1 ? token.slice(eq + 1) : takeValue(i, token));
      if (eq === -1) i += 1;
      continue;
    }
    if (token === "--from-client-id" || token.startsWith("--from-client-id=") || token === "--from" || token.startsWith("--from=")) {
      const eq = token.indexOf("=");
      fromClientId = sanitizeIdentifier(eq !== -1 ? token.slice(eq + 1) : takeValue(i, token));
      if (eq === -1) i += 1;
      continue;
    }
    if (token === "--client-type" || token.startsWith("--client-type=")) {
      const val = token.includes("=") ? token.slice("--client-type=".length) : takeValue(i, "--client-type");
      if (!token.includes("=")) i += 1;
      clientType = resolveClientTypeForHub(val, "cli");
      continue;
    }
    if (token === "--expected-seq" || token.startsWith("--expected-seq=")) {
      const raw = token.includes("=") ? token.slice("--expected-seq=".length) : takeValue(i, "--expected-seq");
      if (!token.includes("=")) i += 1;
      expectedSeq = validateExpectedSeq(parseNonNegInt(raw, "--expected-seq"));
      continue;
    }
    if (token === "--expected-epoch" || token.startsWith("--expected-epoch=") || token === "--lock-epoch" || token.startsWith("--lock-epoch=")) {
      const eq = token.indexOf("=");
      const raw = eq !== -1 ? token.slice(eq + 1) : takeValue(i, token);
      if (eq === -1) i += 1;
      expectedEpoch = parseNonNegInt(raw, "--expected-epoch");
      continue;
    }
    if (token === "--lease-ms" || token.startsWith("--lease-ms=")) {
      const raw = token.includes("=") ? token.slice("--lease-ms=".length) : takeValue(i, "--lease-ms");
      if (!token.includes("=")) i += 1;
      leaseMs = parseNonNegInt(raw, "--lease-ms");
      continue;
    }
    if (token === "--reason" || token.startsWith("--reason=")) {
      const raw = token.includes("=") ? token.slice("--reason=".length) : takeValue(i, "--reason");
      if (!token.includes("=")) i += 1;
      reason = scrubTeleportText(raw);
      continue;
    }
    if (token === "--cwd" || token.startsWith("--cwd=")) {
      cwd = sanitizeOptionalPathField(token.includes("=") ? token.slice("--cwd=".length) : takeValue(i, "--cwd"), "--cwd");
      if (!token.includes("=")) i += 1;
      continue;
    }
    if (token === "--state-dir" || token.startsWith("--state-dir=")) {
      stateDir = sanitizeOptionalPathField(token.includes("=") ? token.slice("--state-dir=".length) : takeValue(i, "--state-dir"), "--state-dir");
      if (!token.includes("=")) i += 1;
      continue;
    }
    if (token === "--hub-state-dir" || token.startsWith("--hub-state-dir=")) {
      hubStateDir = sanitizeOptionalPathField(token.includes("=") ? token.slice("--hub-state-dir=".length) : takeValue(i, "--hub-state-dir"), "--hub-state-dir");
      if (!token.includes("=")) i += 1;
      continue;
    }
    if (token === "--hub-url" || token.startsWith("--hub-url=")) {
      hubUrl = sanitizeOptionalPathField(token.includes("=") ? token.slice("--hub-url=".length) : takeValue(i, "--hub-url"), "--hub-url");
      if (!token.includes("=")) i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      throw new TeleportError(TELEPORT_ERROR_CODES.INVALID_INPUT, `未知参数: ${token}`);
    }
    if (!handover && sessionId === undefined && token === "handover") {
      handover = true;
      continue;
    }
    if (sessionId !== undefined) {
      throw new TeleportError(TELEPORT_ERROR_CODES.INVALID_INPUT, `多余的位置参数: ${token}`);
    }
    sessionId = validateSessionId(token);
  }

  if (help) return { help: true, json };
  if (!sessionId) {
    throw new TeleportError(
      TELEPORT_ERROR_CODES.INVALID_INPUT,
      `用法: equaxis teleport [handover] <session-id> [--to ${TELEPORT_TARGETS.join("|")}] [--status] [--release] [--expected-seq <n>] [--cwd <dir>] [--json]`
    );
  }
  const modeCount = Number(status) + Number(release) + Number(handover);
  if (modeCount > 1) {
    throw new TeleportError(TELEPORT_ERROR_CODES.INVALID_INPUT, "--status、--release 与 handover 不能同时使用");
  }
  if ((status || release) && to !== undefined) {
    throw new TeleportError(TELEPORT_ERROR_CODES.INVALID_INPUT, "--to 不能与 --status 或 --release 同时使用");
  }

  const mode = handover ? "handover" : status ? "status" : release ? "release" : "transfer";
  return {
    help: false, mode, sessionId, to: to ?? "cli", toClientId, fromClientId, clientType,
    expectedSeq, expectedEpoch, leaseMs, reason, cwd, stateDir, hubStateDir, hubUrl, json
  };
}

/**
 * 格式化 `equaxis teleport --help` 命令行帮助文本（含多端写权移交 `teleport handover` 用法提示）。
 */
export function formatTeleportHelp() {
  return [
    "用法: equaxis teleport [handover] <session-id> [选项]",
    "",
    "子动作:",
    "  teleport <session-id>           获取/接力本地会话 Teleport 锁",
    "  teleport handover <session-id>  显式移交 Hub 多订阅写锁与 Teleport 接力权",
    "",
    "选项:",
    `  --to <target>          接力目标端: ${TELEPORT_TARGETS.join(" | ")} (默认 cli)`,
    "  --to-client-id <id>    [handover] 接收写锁的目标订阅方 clientId",
    "  --from-client-id <id>  [handover] 校验当前持锁客户端 clientId",
    "  --client-type <type>   [handover] 目标端类型 (desktop | cli | companion)",
    "  --expected-epoch <n>   [handover] 乐观并发 lockEpoch 校验",
    "  --hub-state-dir <dir>  [handover] 指定 Hub Daemon 状态目录",
    "  --status               查询当前接力锁持有端与 seq",
    "  --release              释放当前会话接力锁",
    "  --expected-seq <n>     乐观并发 seq 校验（不匹配返回 TELEPORT_SEQ_CONFLICT）",
    "  --cwd <dir>            关联工作区目录（用于生成接力命令）",
    "  --json                 以 JSON 格式输出",
    "  -h, --help             显示帮助信息"
  ].join("\n");
}

/**
 * 执行 `equaxis teleport` 本地命令并返回结构化结果或格式化文本。
 */
export async function runTeleportCli(args = [], options = {}) {
  const parsed = parseTeleportCliArgs(args);
  if (parsed.help) {
    return { ok: true, exitCode: 0, json: parsed.json, payload: { ok: true, help: formatTeleportHelp() }, text: formatTeleportHelp() };
  }

  const effectiveStateDir = parsed.stateDir ?? options.stateDir;

  if (parsed.mode === "status") {
    const lock = await getSessionTeleportStatus({ sessionId: parsed.sessionId, stateDir: effectiveStateDir });
    const text = lock.locked
      ? `session=${lock.sessionId} locked=true holder=${lock.holder} seq=${lock.seq} expiresAt=${lock.expiresAt}`
      : `session=${lock.sessionId} locked=false seq=${lock.seq}${lock.stale ? ` stale=${lock.staleReason}` : ""}`;
    return { ok: true, exitCode: 0, json: parsed.json, payload: { ok: true, action: "status", ...lock }, text };
  }

  if (parsed.mode === "release") {
    const result = await releaseSessionTeleportLock({
      sessionId: parsed.sessionId, expectedSeq: parsed.expectedSeq, stateDir: effectiveStateDir, force: true
    });
    const text = result.released
      ? `已释放会话 ${parsed.sessionId} 接力锁 (seq=${result.seq})`
      : `会话 ${parsed.sessionId} 当前未持有接力锁 (seq=${result.seq})`;
    return { ok: true, exitCode: 0, json: parsed.json, payload: { action: "release", ...result }, text };
  }

  if (parsed.mode === "handover") {
    const result = await handoverSessionWriteLock({
      sessionId: parsed.sessionId,
      to: parsed.to,
      toClientId: parsed.toClientId,
      toClientType: parsed.clientType,
      fromClientId: parsed.fromClientId,
      expectedLockEpoch: parsed.expectedEpoch,
      expectedSeq: parsed.expectedSeq,
      leaseMs: parsed.leaseMs,
      reason: parsed.reason,
      cwd: parsed.cwd,
      stateDir: effectiveStateDir,
      hubStateDir: parsed.hubStateDir ?? options.hubStateDir,
      hubUrl: parsed.hubUrl ?? options.hubUrl,
      hubToken: options.hubToken,
      hubManager: options.hubManager
    });
    const text = [result.hint, `命令: ${result.command}`].join("\n");
    return { ok: true, exitCode: 0, json: parsed.json, payload: result, text };
  }

  const result = await transferSessionTeleport({
    sessionId: parsed.sessionId, to: parsed.to, expectedSeq: parsed.expectedSeq, cwd: parsed.cwd, stateDir: effectiveStateDir
  });
  const text = [
    `会话 ${result.sessionId} 已接力至 ${result.to} (seq=${result.seq}${result.staleRecovered ? ", 已回收过期锁" : ""})`,
    `命令: ${result.command}`,
    `提示: 若需移交 Hub 多订阅写锁，请执行 equaxis teleport handover ${result.sessionId} --to ${result.to}`
  ].join("\n");

  return { ok: true, exitCode: 0, json: parsed.json, payload: { action: "transfer", ...result }, text };
}
