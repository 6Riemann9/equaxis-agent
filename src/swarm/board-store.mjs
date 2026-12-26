import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertPathInsideProjectOrRuntime, listProjectRuntimeCandidateDirs, resolveProjectRuntimeDir } from "#protocol/equaxis-paths";
import { withFileLeaseSync } from "#protocol/file-lease";
import { loadEquaxisConfig } from "../equaxis-config.mjs";
import { forkPiSession } from "../pi-adapter/index.mjs";

const WINDOWS_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES", "EEXIST"]);
const SYNC_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function pauseSyncMs(ms) {
  try {
    Atomics.wait(SYNC_WAIT_BUF, 0, 0, ms);
  } catch {
    // catch-ok: 环境不支持 Atomics.wait 时退化为无停顿重试
  }
}

function renameWithWindowsRetry(tmpPath, targetPath) {
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return;
    } catch (err) {
      if (!WINDOWS_RETRY_CODES.has(err?.code) || attempt === 6) throw err;
      pauseSyncMs(attempt * 8);
    }
  }
}

function appendFileWithWindowsRetry(filePath, content) {
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    try {
      fs.appendFileSync(filePath, content, "utf8");
      return;
    } catch (err) {
      if (!WINDOWS_RETRY_CODES.has(err?.code) || attempt === 6) throw err;
      pauseSyncMs(attempt * 8);
    }
  }
}

const SWARM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MENTION_RE = /(?<![A-Za-z0-9_.+-])@([a-z0-9][a-z0-9_-]*)/g;
const DEFAULT_BOARD_LIMIT = 20;
const MAX_BOARD_LIMIT = 200;

/**
 * 读取持久化状态文件的变更指纹（`mtimeMs:size`），供跨进程热重载比对。
 * @param {string} filePath
 * @returns {string}
 */
export function readFileStatKey(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    // catch-ok: 状态文件尚未落盘时返回空指纹
    return "";
  }
}

export function sanitizeHubSessionId(raw) {
  const cleaned = String(raw ?? "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
  return cleaned.slice(0, 96) || `swarm-${crypto.randomUUID().slice(0, 8)}`;
}

export async function forkPiSessionFile(sourcePath, targetCwd, sessionDir, targetSessionId) {
  return await forkPiSession(sourcePath, targetCwd, sessionDir, targetSessionId);
}

/** 配置文件存在但损坏/解析失败时的 Fail-Closed 保守默认成本熔断阈值（美元） */
export const DEFAULT_FALLBACK_MAX_COST_USD = 5;

export function readConfigMaxCostUsd(projectRoot) {
  try {
    const cfg = loadEquaxisConfig(projectRoot);
    if (cfg?.reliability?.costBrake?.enabled && Number(cfg.reliability.costBrake.maxSessionCostUsd) > 0) {
      return Number(cfg.reliability.costBrake.maxSessionCostUsd);
    }
    return null;
  } catch (err) {
    const code = /** @type {{ code?: string } | null} */ (err)?.code;
    if (code === "ENOENT") {
      return null;
    }
    console.warn(
      "[swarm/board-store] Failed to load Equaxis config for cost brake; applying conservative fallback cap:",
      {
        projectRoot,
        fallbackCapUsd: DEFAULT_FALLBACK_MAX_COST_USD,
        error: err instanceof Error ? err.message : String(err)
      }
    );
    return DEFAULT_FALLBACK_MAX_COST_USD;
  }
}

const MAX_SESSION_COST_CACHE = 512;
const sessionCostCache = new Map();

export function resetSessionCostCache() {
  sessionCostCache.clear();
}

function parseCostLines(text, carryRemainder = "") {
  const combined = carryRemainder ? `${carryRemainder}${text}` : text;
  const endsWithNewline = combined.endsWith("\n");
  const lines = combined.split(/\r?\n/);
  const remainder = endsWithNewline ? "" : (lines.pop() ?? "");
  let delta = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed);
      if (entry?.type === "message" && entry?.message?.role === "assistant") {
        const c = Number(entry.message?.usage?.cost?.total ?? 0);
        if (Number.isFinite(c) && c > 0) delta += c;
      }
    } catch {
      // catch-ok: 跳过未写完或损坏的 JSONL 行，防止统计费用中断
    }
  }
  return { delta, remainder };
}

/**
 * 按文件字节偏移增量统计会话 JSONL 累计费用，避免长会话每次同步反复全量重读数 MB 文件。
 */
export function readSessionFileCostUsd(sessionFile) {
  if (!sessionFile) return 0;
  const key = path.resolve(sessionFile);
  let stat;
  try {
    stat = fs.statSync(key);
  } catch {
    // catch-ok: 会话文件不存在或不可读时清除缓存并返回 0
    sessionCostCache.delete(key);
    return 0;
  }
  if (!stat.isFile()) return 0;
  const cached = sessionCostCache.get(key);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs && cached.ino === stat.ino) {
    return Number(cached.totalCostUsd.toFixed(6));
  }

  let fd = null;
  try {
    const canResume = cached && cached.ino === stat.ino && stat.size >= cached.offset;
    let offset = canResume ? cached.offset : 0;
    let totalCostUsd = canResume ? cached.totalCostUsd : 0;
    let remainder = canResume ? cached.remainder : "";

    const bytesToRead = stat.size - offset;
    if (bytesToRead > 0) {
      fd = fs.openSync(key, "r");
      const buf = Buffer.allocUnsafe(bytesToRead);
      const bytesRead = fs.readSync(fd, buf, 0, bytesToRead, offset);
      offset += bytesRead;
      const chunkText = buf.subarray(0, bytesRead).toString("utf8");
      const parsed = parseCostLines(chunkText, remainder);
      totalCostUsd += parsed.delta;
      remainder = parsed.remainder;
    }

    // 处理末尾无换行但已是完整 JSON 的场景（不消耗 remainder，仅计算即时视图）
    let trailingDelta = 0;
    if (remainder.trim()) {
      try {
        const entry = JSON.parse(remainder.trim());
        if (entry?.type === "message" && entry?.message?.role === "assistant") {
          const c = Number(entry.message?.usage?.cost?.total ?? 0);
          if (Number.isFinite(c) && c > 0) trailingDelta = c;
        }
      } catch {
        // catch-ok: 末尾残行尚未刷盘完整，等待下次追加再结算
      }
    }

    if (sessionCostCache.size >= MAX_SESSION_COST_CACHE && !sessionCostCache.has(key)) {
      const oldestKey = sessionCostCache.keys().next().value;
      if (oldestKey !== undefined) sessionCostCache.delete(oldestKey);
    }
    sessionCostCache.set(key, {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ino: stat.ino,
      offset,
      totalCostUsd,
      remainder
    });
    return Number((totalCostUsd + trailingDelta).toFixed(6));
  } catch {
    // catch-ok: 读取会话文件费用失败时回退上次已知累计值或 0
    return cached ? Number(cached.totalCostUsd.toFixed(6)) : 0;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // catch-ok: 关闭只读文件描述符失败忽略
      }
    }
  }
}

/**
 * 校验并规范化 Swarm 标识符，防止目录穿越或非法控制字符。
 */
export function sanitizeSwarmId(rawId = "default") {
  const cleaned = String(rawId ?? "default")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-_.]+|[-_.]+$/g, "")
    .slice(0, 64);
  const candidate = cleaned || "default";
  if (!SWARM_ID_RE.test(candidate)) {
    throw new Error(`Invalid swarmId: ${JSON.stringify(rawId)}`);
  }
  return candidate;
}

/**
 * 列出项目已落盘的全部 Swarm ID（新隔离目录优先，兼容工作区遗留目录）。
 */
export function listSwarmIds(projectRoot = process.cwd()) {
  const ids = [];
  const seen = new Set();
  for (const swarmsRoot of listProjectRuntimeCandidateDirs(projectRoot, { defaultSubdir: "swarms" })) {
    if (!fs.existsSync(swarmsRoot)) continue;
    for (const entry of fs.readdirSync(swarmsRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith(".")) {
        try {
          const safe = sanitizeSwarmId(entry.name);
          if (!seen.has(safe)) {
            seen.add(safe);
            ids.push(safe);
          }
        } catch {
          // catch-ok: 忽略非法的 Swarm 目录名
        }
      }
    }
  }
  return ids;
}

/**
 * 解析指定 Swarm 的持久化运行目录（默认为 `~/.equaxis/projects/<slug>-<hash12>/runtime/swarms/<swarmId>`）。
 */
export function resolveSwarmDir(projectRoot, swarmId = "default") {
  const root = path.resolve(projectRoot ?? process.cwd());
  const safeId = sanitizeSwarmId(swarmId);
  const primarySwarmsRoot = resolveProjectRuntimeDir(root, { defaultSubdir: "swarms" });
  const primary = path.join(primarySwarmsRoot, safeId);
  if (fs.existsSync(primary)) {
    return assertPathInsideProjectOrRuntime(primary, root, { baseDirForRelative: primarySwarmsRoot }).absPath;
  }
  for (const candRoot of listProjectRuntimeCandidateDirs(root, { defaultSubdir: "swarms" })) {
    const legacy = path.join(candRoot, safeId);
    if (fs.existsSync(legacy)) {
      return assertPathInsideProjectOrRuntime(legacy, root, { baseDirForRelative: candRoot }).absPath;
    }
  }
  return assertPathInsideProjectOrRuntime(primary, root, { baseDirForRelative: primarySwarmsRoot }).absPath;
}

/**
 * 从消息正文中提取 `@name` / `@all` 提及目标，自动去重并过滤发送者自身。
 */
export function extractBoardMentions(text, sender = "") {
  const self = String(sender ?? "").trim().toLowerCase();
  const seen = new Set();
  const mentions = [];
  const rawText = String(text ?? "");
  MENTION_RE.lastIndex = 0;
  let match;
  while ((match = MENTION_RE.exec(rawText)) !== null) {
    const target = match[1].slice(0, 24);
    if (!target || target === self || seen.has(target)) continue;
    seen.add(target);
    mentions.push(target);
  }
  return mentions;
}

/**
 * 判断一条消息板记录是否应唤醒指定成员。
 */
export function messageMatchesAgent(entry, agent, group = null, mentionsOnly = true) {
  if (!entry || entry.agent === agent) return false;
  if (!mentionsOnly) return true;
  const mentions = Array.isArray(entry.mentions) ? entry.mentions : [];
  if (mentions.includes("all") || mentions.includes(agent)) return true;
  return Boolean(group && mentions.includes(group));
}

export function formatWorkerBriefPrompt({ swarmId, member, parentName, brief, seq, headSeq, peerOwnerships = [] }) {
  const worktreeNote =
    member.workspaceMode === "worktree"
      ? [
          `- Worktree note: ".git/" is read-only inside the OS sandbox. Do NOT attempt "git add" or "git commit". Leave verified edits in your worktree and report via \`post_message\` so @${parentName} can review and merge with \`autoCommit: true\`.`
        ]
      : [];
  return [
    `You are "${member.name}" in Equaxis Swarm "${swarmId}" (parent: @${parentName}, depth: ${member.depth}).`,
    `Workspace mode: ${member.workspaceMode}${member.worktreeBranch ? ` (branch: ${member.worktreeBranch})` : ""}.`,
    "",
    `Initial assignment (board #${seq}):`,
    brief,
    "",
    "Board protocol:",
    `- Use \`read_board\` with \`since: ${headSeq}\` for newer context or \`seqs: [${seq}]\` for specific posts.`,
    `- Report findings or completion to @${parentName} via \`post_message\` (start final delivery with "@${parentName} [done] ...").`,
    "- When idle and waiting for replies, call `swarm_wait` with your highest seen `seq` and end your turn immediately (0 idle tokens).",
    ...(member.ownedPaths?.length ? ["Edit only your assigned paths: " + member.ownedPaths.join(", ")] : []),
    ...peerOwnerships.filter(p => p.name !== member.name && p.ownedPaths?.length).map(
      p => "Reserved for @" + p.name + " (do not modify): " + p.ownedPaths.join(", ")),
    ...worktreeNote
  ].join("\n");
}

export function formatWakeupDigest(swarmId, member, messages, headSeq) {
  const lines = messages.map((m) => `#${m.seq} [${m.agent}] (${m.kind}): ${m.text}`);
  return [
    `[Swarm Wakeup · swarm=${swarmId} · head=#${headSeq}]`,
    `New board message(s) for @${member.name}:`,
    ...lines,
    "",
    `Continue your work and reply via \`post_message\`, or call \`swarm_wait({ since: ${headSeq} })\` when ready to sleep.`
  ].join("\n");
}

function parseBoardLines(rawContent, swarmId) {
  const entries = [];
  let maxSeq = 0;
  for (const line of String(rawContent ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object") continue;
      const seq = Number.isInteger(parsed.seq) && parsed.seq > 0 ? parsed.seq : maxSeq + 1;
      maxSeq = Math.max(maxSeq, seq);
      entries.push({
        seq,
        ts: typeof parsed.ts === "string" && parsed.ts ? parsed.ts : new Date().toISOString(),
        agent: String(parsed.agent ?? "unknown"),
        kind: String(parsed.kind ?? "post"),
        text: String(parsed.text ?? ""),
        mentions: Array.isArray(parsed.mentions) ? parsed.mentions.map(String) : [],
        swarmId: String(parsed.swarmId ?? swarmId)
      });
    } catch {
      // catch-ok: 跳过历史损坏的 JSONL 残行，确保消息板恢复不中断
    }
  }
  entries.sort((a, b) => a.seq - b.seq);
  return { entries, maxSeq };
}

/**
 * 创建 Swarm 共享消息板存储（`board.jsonl` 原子追加 + 单调 `seq` + 增量读 + 事件唤醒）。
 */
export function createBoardStore({ projectRoot = process.cwd(), swarmId = "default" } = {}) {
  const safeSwarmId = sanitizeSwarmId(swarmId);
  const dir = resolveSwarmDir(projectRoot, safeSwarmId);
  const boardFile = path.join(dir, "board.jsonl");
  const leaseFile = `${boardFile}.lock`;
  const waiters = new Set();
  let cacheLoaded = false;
  let boardStatKey = "";
  let cachedEntries = [];
  let headSeq = 0;

  function loadFromDiskUnconditional() {
    cacheLoaded = true;
    boardStatKey = readFileStatKey(boardFile);
    if (!boardStatKey || !fs.existsSync(boardFile)) {
      cachedEntries = [];
      headSeq = 0;
      return;
    }
    const parsed = parseBoardLines(fs.readFileSync(boardFile, "utf8"), safeSwarmId);
    cachedEntries = parsed.entries;
    headSeq = parsed.maxSeq;
  }

  function ensureLoaded() {
    const nextKey = readFileStatKey(boardFile);
    if (cacheLoaded && nextKey === boardStatKey) return;
    loadFromDiskUnconditional();
  }

  function reload() {
    cacheLoaded = false;
    boardStatKey = "";
    ensureLoaded();
    return { head: headSeq, total: cachedEntries.length };
  }

  function appendMessage({ agent, text, kind = "post", mentions } = {}) {
    const sender = String(agent ?? "").trim();
    if (!sender) throw new Error("board post requires a non-empty agent name");
    const body = String(text ?? "").trim();
    if (!body) throw new Error("board post requires non-empty text");

    const resolvedMentions = Array.isArray(mentions)
      ? [...new Set(mentions.map((m) => String(m).trim()).filter((m) => m && m !== sender))]
      : extractBoardMentions(body, sender);
    const effectiveKind =
      kind === "post" && /^\[done\]/i.test(body.replace(/^(?:@(?:[a-z0-9][a-z0-9_-]*)\s+)+/i, ""))
        ? "done"
        : String(kind || "post");

    const entry = withFileLeaseSync(leaseFile, () => {
      // 锁内无条件重读磁盘，避免同毫秒同字节写入命中 stat 缓存或并发产生重复 seq
      loadFromDiskUnconditional();
      const nextEntry = {
        seq: headSeq + 1,
        ts: new Date().toISOString(),
        agent: sender,
        kind: effectiveKind,
        text: body,
        mentions: resolvedMentions,
        swarmId: safeSwarmId
      };
      fs.mkdirSync(dir, { recursive: true });
      appendFileWithWindowsRetry(boardFile, `${JSON.stringify(nextEntry)}\n`);
      boardStatKey = readFileStatKey(boardFile);
      headSeq = nextEntry.seq;
      cachedEntries.push(nextEntry);
      return nextEntry;
    }, { timeoutMs: 8000 });

    for (const waiter of [...waiters]) {
      if (entry.seq > waiter.since && messageMatchesAgent(entry, waiter.agent, waiter.group, waiter.mentionsOnly)) {
        waiters.delete(waiter);
        waiter.finish(false, false);
      }
    }
    return { ...entry, mentions: [...entry.mentions] };
  }

  /**
   * 原子回滚指定 seq 的消息（仅在成员孵化失败时清理未送达的孤立 brief）。
   */
  function rollbackMessage(seq) {
    const targetSeq = Number(seq);
    if (!Number.isInteger(targetSeq) || targetSeq <= 0) return false;
    return withFileLeaseSync(leaseFile, () => {
      loadFromDiskUnconditional();
      const idx = cachedEntries.findIndex((item) => item.seq === targetSeq);
      if (idx === -1) return false;
      cachedEntries.splice(idx, 1);
      headSeq = cachedEntries.reduce((max, item) => Math.max(max, item.seq), 0);
      if (fs.existsSync(boardFile)) {
        fs.mkdirSync(dir, { recursive: true });
        const content =
          cachedEntries.length > 0
            ? `${cachedEntries.map((item) => JSON.stringify(item)).join("\n")}\n`
            : "";
        const tmpPath = `${boardFile}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
        try {
          fs.writeFileSync(tmpPath, content, "utf8");
          renameWithWindowsRetry(tmpPath, boardFile);
          boardStatKey = readFileStatKey(boardFile);
        } catch (err) {
          try {
            fs.rmSync(tmpPath, { force: true });
          } catch {
            // catch-ok: 回滚临时文件清理失败时不覆盖主回滚状态
          }
          throw err;
        }
      }
      return true;
    }, { timeoutMs: 8000 });
  }

  function readBoard({ since, seqs, limit } = {}) {
    ensureLoaded();
    const resolvedLimit =
      Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_BOARD_LIMIT) : DEFAULT_BOARD_LIMIT;

    if (Array.isArray(seqs) && seqs.length > 0) {
      const wanted = new Set(seqs.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0));
      const matched = cachedEntries
        .filter((item) => wanted.has(item.seq))
        .map((item) => ({ ...item, mentions: [...item.mentions] }));
      return { ok: true, swarmId: safeSwarmId, messages: matched, head: headSeq, total: cachedEntries.length, hasMore: false };
    }

    if (since !== undefined && since !== null) {
      const minSeq = Number.isInteger(Number(since)) && Number(since) >= 0 ? Number(since) : 0;
      const newer = cachedEntries.filter((item) => item.seq > minSeq);
      const hasMore = newer.length > resolvedLimit;
      const slice = (hasMore ? newer.slice(0, resolvedLimit) : newer).map((item) => ({
        ...item,
        mentions: [...item.mentions]
      }));
      return { ok: true, swarmId: safeSwarmId, messages: slice, head: headSeq, total: cachedEntries.length, hasMore };
    }

    const total = cachedEntries.length;
    const slice = cachedEntries.slice(Math.max(0, total - resolvedLimit)).map((item) => ({
      ...item,
      mentions: [...item.mentions]
    }));
    return { ok: true, swarmId: safeSwarmId, messages: slice, head: headSeq, total, hasMore: total > slice.length };
  }

  function collectUnread({ agent, group = null, since = 0, mentionsOnly = true } = {}) {
    ensureLoaded();
    const minSeq = Number.isInteger(Number(since)) && Number(since) >= 0 ? Number(since) : 0;
    // 直接在完整增量历史条目上过滤目标 Agent 消息，避免超过 MAX_BOARD_LIMIT 噪声后新 @mention 被前置截断饿死
    const matchedAll = cachedEntries
      .filter((item) => item.seq > minSeq && messageMatchesAgent(item, agent, group, mentionsOnly))
      .map((item) => ({
        ...item,
        mentions: [...item.mentions]
      }));
    const matched =
      matchedAll.length > MAX_BOARD_LIMIT
        ? matchedAll.slice(matchedAll.length - MAX_BOARD_LIMIT)
        : matchedAll;
    return {
      matched,
      head: headSeq
    };
  }

  async function waitForMessage({ agent, group = null, since = 0, mentionsOnly = true, timeoutMs = 60_000, signal } = {}) {
    const minSeq = Number.isInteger(Number(since)) && Number(since) >= 0 ? Number(since) : 0;
    const initial = collectUnread({ agent, group, since: minSeq, mentionsOnly });
    if (initial.matched.length > 0) {
      return { ok: true, swarmId: safeSwarmId, woke: true, waiting: false, messages: initial.matched, head: initial.head };
    }
    if (signal?.aborted) {
      return { ok: true, swarmId: safeSwarmId, woke: false, aborted: true, waiting: true, messages: [], head: initial.head };
    }

    return await new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const onAbort = () => entry.finish(false, true);
      const entry = {
        agent,
        group,
        since: minSeq,
        mentionsOnly: Boolean(mentionsOnly),
        finish(timedOut = false, aborted = false) {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          waiters.delete(entry);
          signal?.removeEventListener("abort", onAbort);
          const latest = collectUnread({ agent, group, since: minSeq, mentionsOnly });
          resolve({
            ok: true,
            swarmId: safeSwarmId,
            woke: latest.matched.length > 0,
            timedOut,
            aborted,
            waiting: latest.matched.length === 0,
            messages: latest.matched,
            head: latest.head
          });
        }
      };

      waiters.add(entry);
      signal?.addEventListener("abort", onAbort, { once: true });
      // 登记后二次检查，彻底消除检查与挂载之间的消息竞态
      if (collectUnread({ agent, group, since: minSeq, mentionsOnly }).matched.length > 0) {
        entry.finish(false, false);
        return;
      }
      timer = setTimeout(() => entry.finish(true, false), Math.max(50, Number(timeoutMs) || 60_000));
      timer.unref?.();
    });
  }

  function cancelAllWaiters() {
    for (const waiter of [...waiters]) waiter.finish(false, true);
    waiters.clear();
  }

  return {
    swarmId: safeSwarmId,
    dir,
    boardFile,
    appendMessage,
    rollbackMessage,
    readBoard,
    collectUnread,
    waitForMessage,
    cancelAllWaiters,
    getHeadSeq: () => {
      ensureLoaded();
      return headSeq;
    },
    reload
  };
}
