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

/**
 * 解析 `equaxis teleport <session-id> [...]` 命令行参数。
 */
export function parseTeleportCliArgs(args = []) {
  let sessionId;
  let to;
  let status = false;
  let release = false;
  let expectedSeq;
  let cwd;
  let stateDir;
  let json = false;
  let help = false;

  const takeValue = (index, flag) => {
    const next = args[index + 1];
    if (next === undefined || next.startsWith("-")) {
      throw new TeleportError(TELEPORT_ERROR_CODES.INVALID_INPUT, `${flag} 缺少参数值`);
    }
    return next;
  };

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (token === "--json") {
      json = true;
      continue;
    }
    if (token === "--status") {
      status = true;
      continue;
    }
    if (token === "--release") {
      release = true;
      continue;
    }
    if (token === "--to") {
      to = validateTeleportTarget(takeValue(i, "--to"), "--to");
      i += 1;
      continue;
    }
    if (token.startsWith("--to=")) {
      to = validateTeleportTarget(token.slice("--to=".length), "--to");
      continue;
    }
    if (token === "--expected-seq") {
      const raw = takeValue(i, "--expected-seq");
      if (!/^\d+$/.test(raw)) {
        throw new TeleportError(TELEPORT_ERROR_CODES.INVALID_INPUT, `非法的 --expected-seq: "${raw}"`);
      }
      expectedSeq = validateExpectedSeq(Number(raw));
      i += 1;
      continue;
    }
    if (token.startsWith("--expected-seq=")) {
      const raw = token.slice("--expected-seq=".length);
      if (!/^\d+$/.test(raw)) {
        throw new TeleportError(TELEPORT_ERROR_CODES.INVALID_INPUT, `非法的 --expected-seq: "${raw}"`);
      }
      expectedSeq = validateExpectedSeq(Number(raw));
      continue;
    }
    if (token === "--cwd") {
      cwd = sanitizeOptionalPathField(takeValue(i, "--cwd"), "--cwd");
      i += 1;
      continue;
    }
    if (token.startsWith("--cwd=")) {
      cwd = sanitizeOptionalPathField(token.slice("--cwd=".length), "--cwd");
      continue;
    }
    if (token === "--state-dir") {
      stateDir = sanitizeOptionalPathField(takeValue(i, "--state-dir"), "--state-dir");
      i += 1;
      continue;
    }
    if (token.startsWith("--state-dir=")) {
      stateDir = sanitizeOptionalPathField(token.slice("--state-dir=".length), "--state-dir");
      continue;
    }
    if (token.startsWith("-")) {
      throw new TeleportError(TELEPORT_ERROR_CODES.INVALID_INPUT, `未知参数: ${token}`);
    }
    if (sessionId !== undefined) {
      throw new TeleportError(TELEPORT_ERROR_CODES.INVALID_INPUT, `多余的位置参数: ${token}`);
    }
    sessionId = validateSessionId(token);
  }

  if (help) {
    return { help: true, json };
  }
  if (!sessionId) {
    throw new TeleportError(
      TELEPORT_ERROR_CODES.INVALID_INPUT,
      `用法: equaxis teleport <session-id> [--to ${TELEPORT_TARGETS.join("|")}] [--status] [--release] [--expected-seq <n>] [--cwd <dir>] [--json]`
    );
  }
  if (status && release) {
    throw new TeleportError(TELEPORT_ERROR_CODES.INVALID_INPUT, "--status 与 --release 不能同时使用");
  }
  if ((status || release) && to !== undefined) {
    throw new TeleportError(TELEPORT_ERROR_CODES.INVALID_INPUT, "--to 不能与 --status 或 --release 同时使用");
  }

  const mode = status ? "status" : release ? "release" : "transfer";
  return {
    help: false,
    mode,
    sessionId,
    to: to ?? "cli",
    expectedSeq,
    cwd,
    stateDir,
    json
  };
}

/**
 * 格式化 `equaxis teleport --help` 命令行帮助文本。
 */
export function formatTeleportHelp() {
  return [
    "用法: equaxis teleport <session-id> [选项]",
    "",
    "选项:",
    `  --to <target>          接力目标端: ${TELEPORT_TARGETS.join(" | ")} (默认 cli)`,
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
    return {
      ok: true,
      exitCode: 0,
      json: parsed.json,
      payload: { ok: true, help: formatTeleportHelp() },
      text: formatTeleportHelp()
    };
  }

  const effectiveStateDir = parsed.stateDir ?? options.stateDir;

  if (parsed.mode === "status") {
    const lock = await getSessionTeleportStatus({
      sessionId: parsed.sessionId,
      stateDir: effectiveStateDir
    });
    const text = lock.locked
      ? `session=${lock.sessionId} locked=true holder=${lock.holder} seq=${lock.seq} expiresAt=${lock.expiresAt}`
      : `session=${lock.sessionId} locked=false seq=${lock.seq}${lock.stale ? ` stale=${lock.staleReason}` : ""}`;
    return {
      ok: true,
      exitCode: 0,
      json: parsed.json,
      payload: { ok: true, action: "status", ...lock },
      text
    };
  }

  if (parsed.mode === "release") {
    const result = await releaseSessionTeleportLock({
      sessionId: parsed.sessionId,
      expectedSeq: parsed.expectedSeq,
      stateDir: effectiveStateDir,
      force: true
    });
    const text = result.released
      ? `已释放会话 ${parsed.sessionId} 接力锁 (seq=${result.seq})`
      : `会话 ${parsed.sessionId} 当前未持有接力锁 (seq=${result.seq})`;
    return {
      ok: true,
      exitCode: 0,
      json: parsed.json,
      payload: { action: "release", ...result },
      text
    };
  }

  const result = await transferSessionTeleport({
    sessionId: parsed.sessionId,
    to: parsed.to,
    expectedSeq: parsed.expectedSeq,
    cwd: parsed.cwd,
    stateDir: effectiveStateDir
  });
  const text = [
    `会话 ${result.sessionId} 已接力至 ${result.to} (seq=${result.seq}${result.staleRecovered ? ", 已回收过期锁" : ""})`,
    `命令: ${result.command}`
  ].join("\n");

  return {
    ok: true,
    exitCode: 0,
    json: parsed.json,
    payload: { action: "transfer", ...result },
    text
  };
}
