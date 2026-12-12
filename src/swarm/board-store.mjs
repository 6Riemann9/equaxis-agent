import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertPathInsideProjectOrRuntime, listProjectRuntimeCandidateDirs, resolveProjectRuntimeDir } from "#protocol/equaxis-paths";
import { loadEquaxisConfig } from "../equaxis-config.mjs";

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
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const forked = SessionManager.forkFrom(sourcePath, targetCwd, sessionDir, { id: targetSessionId });
  return { sessionFile: forked.getSessionFile(), sessionId: forked.getSessionId() };
}

export function readConfigMaxCostUsd(projectRoot) {
  try {
    const cfg = loadEquaxisConfig(projectRoot);
    if (cfg?.reliability?.costBrake?.enabled && Number(cfg.reliability.costBrake.maxSessionCostUsd) > 0) {
      return Number(cfg.reliability.costBrake.maxSessionCostUsd);
    }
  } catch {
    // catch-ok: 读取配置失败时退化为无默认预算上限
  }
  return null;
}

export function readSessionFileCostUsd(sessionFile) {
  if (!sessionFile || !fs.existsSync(sessionFile)) return 0;
  try {
    let total = 0;
    for (const line of fs.readFileSync(sessionFile, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line);
      if (entry?.type === "message" && entry?.message?.role === "assistant") {
        total += Number(entry.message?.usage?.cost?.total ?? 0);
      }
    }
    return Number(total.toFixed(6));
  } catch {
    // catch-ok: 读取会话文件费用失败时保持当前累计值
    return 0;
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

export function formatWorkerBriefPrompt({ swarmId, member, parentName, brief, seq, headSeq }) {
  const worktreeNote =
    member.workspaceMode === "worktree"
      ? [
          `- Worktree note: ".git/" may be read-only inside the OS sandbox; do NOT run "git add" or "git commit" if blocked — leave verified edits in your worktree and report completion via \`post_message\` so @${parentName} can inspect diff and merge with \`autoCommit: true\`.`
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
  const waiters = new Set();
  let cacheLoaded = false;
  let boardStatKey = "";
  let cachedEntries = [];
  let headSeq = 0;

  function ensureLoaded() {
    const nextKey = readFileStatKey(boardFile);
    if (cacheLoaded && nextKey === boardStatKey) return;
    cacheLoaded = true;
    boardStatKey = nextKey;
    if (!nextKey || !fs.existsSync(boardFile)) {
      cachedEntries = [];
      headSeq = 0;
      return;
    }
    const parsed = parseBoardLines(fs.readFileSync(boardFile, "utf8"), safeSwarmId);
    cachedEntries = parsed.entries;
    headSeq = parsed.maxSeq;
  }

  function reload() {
    cacheLoaded = false;
    boardStatKey = "";
    ensureLoaded();
    return { head: headSeq, total: cachedEntries.length };
  }

  function appendMessage({ agent, text, kind = "post", mentions } = {}) {
    ensureLoaded();
    const sender = String(agent ?? "").trim();
    if (!sender) throw new Error("board post requires a non-empty agent name");
    const body = String(text ?? "").trim();
    if (!body) throw new Error("board post requires non-empty text");

    const resolvedMentions = Array.isArray(mentions)
      ? [...new Set(mentions.map((m) => String(m).trim()).filter((m) => m && m !== sender))]
      : extractBoardMentions(body, sender);
    const effectiveKind =
      kind === "post" && /^\[done\]/i.test(body.replace(/^@(?:[a-z0-9][a-z0-9_-]*)\s+/i, ""))
        ? "done"
        : String(kind || "post");

    const entry = {
      seq: headSeq + 1,
      ts: new Date().toISOString(),
      agent: sender,
      kind: effectiveKind,
      text: body,
      mentions: resolvedMentions,
      swarmId: safeSwarmId
    };

    fs.mkdirSync(dir, { recursive: true });
    // 单次 appendFileSync 追加单行 JSONL，防止半行写坏
    fs.appendFileSync(boardFile, `${JSON.stringify(entry)}\n`, "utf8");
    boardStatKey = readFileStatKey(boardFile);
    headSeq = entry.seq;
    cachedEntries.push(entry);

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
    ensureLoaded();
    const targetSeq = Number(seq);
    if (!Number.isInteger(targetSeq) || targetSeq <= 0) return false;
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
        fs.renameSync(tmpPath, boardFile);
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
