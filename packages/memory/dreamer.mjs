import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DREAM_DEFAULTS, MEMORY_LIMITS } from "#protocol/memory-port";
import { detectMemoryDrift } from "./drift.mjs";
import {
  appendDreamHistoryEntry,
  capturePreDreamSnapshot,
  listDreamHistory,
  restorePreDreamSnapshot,
  rollbackDreamCycle,
  validateDreamCommand
} from "./dream-guard.mjs";
import { assertMemoryPathInside } from "./paths.mjs";
import { parseFrontmatter, readMemoryIndex, scanMemoryFiles } from "./scanner.mjs";
import { atomicWriteFile, ensureMemoryLayout, executeMemoryCommand, withMemoryWriteLock } from "./store.mjs";
import { listTranscriptSessions, readRecentTranscripts } from "./transcripts.mjs";
import { buildWikiGraph, collectFileTargetKeys, rewriteWikiLinksInContent } from "./wiki-graph.mjs";

export { validateDreamCommand, listDreamHistory, rollbackDreamCycle };

const DREAM_STATE_FILE = ".dream-state.json";
const DREAM_LOCK_FILE = ".dream.lock";

const RELATIVE_DATE_HINT_RE = /\b(today|yesterday|tomorrow|last week|next week|this week)\b|(?:今天|昨天|前天|明天|本周|上周|下周)/i;
const ABSOLUTE_DATE_RE = /\b20\d{2}-\d{2}-\d{2}\b/;

function resolveNow(nowOpt) {
  if (typeof nowOpt === "function") return Number(nowOpt());
  if (nowOpt !== undefined) return Number(nowOpt);
  return Date.now();
}

function readJsonFileSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function inspectDreamLock(memoryRoot, staleLockMs, nowMs) {
  const lockPath = path.join(memoryRoot, DREAM_LOCK_FILE);
  const stat = fs.lstatSync(lockPath, { throwIfNoEntry: false });
  if (!stat) {
    return { exists: false, locked: false, stale: false, isSymlink: false, holder: null, lockPath };
  }
  if (stat.isSymbolicLink()) {
    return { exists: true, locked: false, stale: true, isSymlink: true, holder: null, lockPath };
  }
  if (!stat.isFile()) {
    return { exists: true, locked: false, stale: true, isSymlink: false, holder: null, lockPath };
  }

  const parsed = readJsonFileSafe(lockPath);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    // 活跃锁通过原子 linkSync 完整发布；空文件或损坏 JSON 视为崩溃残留，立即允许回收
    return { exists: true, locked: false, stale: true, isSymlink: false, holder: null, lockPath };
  }
  const startedMs = Number(parsed.startedMs ?? 0);
  const pid = Number(parsed.pid ?? 0);
  if (!Number.isFinite(startedMs) || startedMs <= 0 || !Number.isInteger(pid) || pid <= 0) {
    return { exists: true, locked: false, stale: true, isSymlink: false, holder: parsed, lockPath };
  }
  const ageMs = Math.max(0, nowMs - startedMs);
  const pidAlive = isPidAlive(pid);
  const stale = ageMs >= staleLockMs || !pidAlive;

  return {
    exists: true,
    locked: !stale,
    stale,
    isSymlink: false,
    holder: parsed,
    lockPath
  };
}

/**
 * 纯只读评估 Dreaming 三道门禁：时间间隔（默认 >=24h）、新会话积累数（默认 >=5）、排他锁。
 */
export function checkDreamGates(
  memoryRoot,
  {
    minIntervalHours = DREAM_DEFAULTS.MIN_INTERVAL_HOURS,
    minNewSessions = DREAM_DEFAULTS.MIN_NEW_SESSIONS,
    staleLockMs = DREAM_DEFAULTS.STALE_LOCK_MS,
    now = Date.now(),
    force = false
  } = {}
) {
  const resolvedRoot = path.resolve(String(memoryRoot || ""));
  const nowMs = resolveNow(now);
  const state = readJsonFileSafe(path.join(resolvedRoot, DREAM_STATE_FILE));
  const lastDreamMs = Number(state?.lastDreamMs ?? 0);
  const hasRunBefore = lastDreamMs > 0;
  const hoursSinceLast = hasRunBefore ? Math.max(0, (nowMs - lastDreamMs) / 3_600_000) : Infinity;

  const { newSessionsCount } = listTranscriptSessions(resolvedRoot, { sinceMs: lastDreamMs });
  const lockInfo = inspectDreamLock(resolvedRoot, staleLockMs, nowMs);

  const timeOk = !hasRunBefore || hoursSinceLast >= minIntervalHours;
  const sessionOk = newSessionsCount >= minNewSessions;
  const lockOk = !lockInfo.locked;

  const reasons = [];
  if (!lockOk) {
    reasons.push("dream_locked");
  }
  if (!force) {
    if (!timeOk) {
      reasons.push(`interval_not_elapsed (${hoursSinceLast.toFixed(1)}h < ${minIntervalHours}h)`);
    }
    if (!sessionOk) {
      reasons.push(`insufficient_sessions (${newSessionsCount} < ${minNewSessions})`);
    }
  }

  return {
    shouldRun: lockOk && (Boolean(force) || (timeOk && sessionOk)),
    timeOk,
    sessionOk,
    lockOk,
    reasons,
    hoursSinceLast: Number.isFinite(hoursSinceLast) ? Number(hoursSinceLast.toFixed(2)) : null,
    newSessions: newSessionsCount,
    minIntervalHours,
    minNewSessions,
    locked: lockInfo.locked,
    staleLock: lockInfo.stale,
    lastDreamAt: state?.lastDreamAt ?? null,
    lastDreamMs
  };
}

function acquireDreamLock(memoryRoot, staleLockMs, nowMs) {
  ensureMemoryLayout(memoryRoot);
  const lockPath = path.join(memoryRoot, DREAM_LOCK_FILE);
  const lockToken = crypto.randomUUID();
  const payload = JSON.stringify({
    pid: process.pid,
    token: lockToken,
    startedAt: new Date(nowMs).toISOString(),
    startedMs: nowMs
  });

  // 原子发布完整锁文件（先写入同目录临时文件再 linkSync 原子链接），消除空/半写 .dream.lock 竞态窗口
  const tryPublish = () => {
    const tmpPath = path.join(memoryRoot, `.dream.lock.tmp-${process.pid}-${crypto.randomUUID()}`);
    fs.writeFileSync(tmpPath, payload, { flag: "wx", encoding: "utf8" });
    try {
      fs.linkSync(tmpPath, lockPath);
    } finally {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // catch-ok: 清理临时锁文件尽力而为，不影响已发布的硬链接锁
      }
    }
  };

  let acquired = false;
  for (let attempt = 0; attempt < 3 && !acquired; attempt += 1) {
    try {
      tryPublish();
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") {
        if (process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES")) {
          const checkStat = fs.lstatSync(lockPath, { throwIfNoEntry: false });
          if (!checkStat) return { acquired: false, lockPath };
        } else {
          throw err;
        }
      }
      const lockInfo = inspectDreamLock(memoryRoot, staleLockMs, nowMs);
      if (!lockInfo.exists) continue;
      if (!lockInfo.stale) {
        return { acquired: false, lockPath };
      }
      if (lockInfo.isSymlink) {
        // 绝不跟随或重命名读取符号链接目标，直接解除链接自身后重试原子发布
        try {
          fs.unlinkSync(lockPath);
        } catch (unlinkErr) {
          if (unlinkErr?.code !== "ENOENT") return { acquired: false, lockPath };
        }
        continue;
      }
      const staleClaimPath = path.join(
        memoryRoot,
        `.dream.lock.stale-${process.pid}-${crypto.randomUUID()}`
      );
      try {
        // 使用 renameSync 原子夺取过期/损坏锁的所有权，消除双进程同时 unlink + 发布 的 TOCTOU 竞态
        fs.renameSync(lockPath, staleClaimPath);
        const claimed = readJsonFileSafe(staleClaimPath);
        const claimedStarted = Number(claimed?.startedMs ?? 0);
        const claimedPid = Number(claimed?.pid ?? 0);
        const claimedStillStale =
          !claimed ||
          typeof claimed !== "object" ||
          Array.isArray(claimed) ||
          !Number.isFinite(claimedStarted) ||
          claimedStarted <= 0 ||
          !Number.isInteger(claimedPid) ||
          claimedPid <= 0 ||
          Math.max(0, nowMs - claimedStarted) >= staleLockMs ||
          !isPidAlive(claimedPid);

        if (!claimedStillStale) {
          // 极端竞态下另一进程刚接管并写入新锁，尝试原位归还并主动退避
          try {
            if (!fs.lstatSync(lockPath, { throwIfNoEntry: false })) {
              fs.renameSync(staleClaimPath, lockPath);
            }
          } catch {
            // catch-ok: 抢占过期锁竞态失败时归还尽力而为，安全退让即可
          }
          return { acquired: false, lockPath };
        }

        try {
          fs.rmSync(staleClaimPath, { recursive: true, force: true });
        } catch {
          // catch-ok: 清理过期锁声明失败交由下一轮 tryPublish 兜底判定
        }
      } catch {
        return { acquired: false, lockPath };
      } finally {
        if (fs.lstatSync(staleClaimPath, { throwIfNoEntry: false })) {
          try {
            fs.rmSync(staleClaimPath, { recursive: true, force: true });
          } catch {
            // catch-ok: 退出抢占流程时尽力清理残留 staleClaim 文件
          }
        }
      }
    }
  }

  if (!acquired) {
    return { acquired: false, lockPath };
  }

  return {
    acquired: true,
    lockPath,
    token: lockToken,
    release() {
      try {
        // 仅当锁为常规文件且内容中的 token 与当前持有者一致时才删除，防止跟随符号链接或误删新持锁者的锁
        const st = fs.lstatSync(lockPath, { throwIfNoEntry: false });
        if (!st || st.isSymbolicLink() || !st.isFile()) return;
        const current = readJsonFileSafe(lockPath);
        if (current && current.token === lockToken) {
          fs.unlinkSync(lockPath);
        }
      } catch {
        // catch-ok: 释放 Dreaming 锁文件尽力而为，已移除或失效可安全忽略
      }
    }
  };
}

function extractPinnedBlock(existingRaw) {
  const match = String(existingRaw ?? "").match(
    /<!--\s*equaxis:pinned:start\s*-->[\s\S]*?<!--\s*equaxis:pinned:end\s*-->/
  );
  return match ? match[0].trim() : "";
}

function lineBytesWithBreak(line, hasPrev) {
  return Buffer.byteLength(line, "utf8") + (hasPrev ? 1 : 0);
}

/**
 * 按 Anthropic「Index over Archive」模式重建 MEMORY.md，并保证严格不超过 200 行与 25 KB，
 * 同时优先完整保留 `<!-- equaxis:pinned:start --> ... <!-- equaxis:pinned:end -->` 置顶块（永不拦腰切断）。
 */
export function buildMemoryIndexContent({
  existingIndexRaw = "",
  files = [],
  maxLines = MEMORY_LIMITS.MAX_INDEX_LINES,
  maxBytes = MEMORY_LIMITS.MAX_INDEX_BYTES
} = {}) {
  const sections = [
    { title: "User", match: (f) => f.area !== "wiki" && f.type === "user" },
    { title: "Feedback", match: (f) => f.area !== "wiki" && f.type === "feedback" },
    { title: "Project", match: (f) => f.area !== "wiki" && f.type === "project" },
    { title: "Reference", match: (f) => f.area !== "wiki" && f.type === "reference" },
    { title: "Wiki", match: (f) => f.area === "wiki" }
  ];

  const headerLines = ["# Equaxis Memory Index", ""];
  const pinned = extractPinnedBlock(existingIndexRaw);
  const pinnedLines = pinned ? pinned.split(/\r?\n/) : [];

  const dynamicLines = [];
  for (const section of sections) {
    const matched = files.filter(section.match);
    if (!matched.length) continue;
    dynamicLines.push(`## ${section.title}`);
    for (const file of matched) {
      const desc = file.description ? ` — ${file.description.replace(/\r?\n/g, " ")}` : "";
      dynamicLines.push(`- [${file.name}](${file.relPath})${desc}`);
    }
    dynamicLines.push("");
  }

  if (dynamicLines.length === 0) {
    dynamicLines.push("No durable memory notes recorded yet.");
  }

  const trimmed = [];
  let usedBytes = 0;

  const pushChecked = (line) => {
    const cost = lineBytesWithBreak(line, trimmed.length > 0);
    if (trimmed.length >= maxLines || usedBytes + cost > maxBytes) {
      return false;
    }
    trimmed.push(line);
    usedBytes += cost;
    return true;
  };

  for (const line of headerLines) {
    pushChecked(line);
  }

  if (pinnedLines.length > 0) {
    const pinnedBytes = pinnedLines.reduce(
      (sum, line, idx) => sum + lineBytesWithBreak(line, trimmed.length > 0 || idx > 0),
      0
    );
    if (trimmed.length + pinnedLines.length <= maxLines && usedBytes + pinnedBytes <= maxBytes) {
      for (const line of pinnedLines) {
        pushChecked(line);
      }
      if (trimmed.length + 1 < maxLines && usedBytes + lineBytesWithBreak("", true) < maxBytes) {
        pushChecked("");
      }
    } else {
      // 置顶块本身超过总预算时，仍保证 start/end 成对闭合，仅裁减中间正文行
      const startMarker = pinnedLines[0];
      const endMarker = pinnedLines[pinnedLines.length - 1];
      const endCost = lineBytesWithBreak(endMarker, true);
      pushChecked(startMarker);
      for (const bodyLine of pinnedLines.slice(1, -1)) {
        const cost = lineBytesWithBreak(bodyLine, trimmed.length > 0);
        if (trimmed.length + 1 >= maxLines || usedBytes + cost + endCost > maxBytes) {
          break;
        }
        trimmed.push(bodyLine);
        usedBytes += cost;
      }
      if (trimmed.length < maxLines && usedBytes + endCost <= maxBytes) {
        trimmed.push(endMarker);
        usedBytes += endCost;
      }
    }
  }

  let truncated = false;
  const reserveFooter = "- ... (index capped; search notes/ or wiki/ for additional entries)";
  const reserveBytes = lineBytesWithBreak(reserveFooter, true);

  for (const line of dynamicLines) {
    const lineBytes = lineBytesWithBreak(line, trimmed.length > 0);
    if (trimmed.length + 1 >= maxLines || usedBytes + lineBytes + reserveBytes > maxBytes) {
      truncated = true;
      break;
    }
    trimmed.push(line);
    usedBytes += lineBytes;
  }

  if (truncated) {
    if (trimmed.length >= maxLines || usedBytes + lineBytesWithBreak(reserveFooter, trimmed.length > 0) > maxBytes) {
      while (trimmed.length > 0) {
        const last = trimmed[trimmed.length - 1];
        if (pinnedLines.length && /<!--\s*equaxis:pinned:end\s*-->/.test(last)) break;
        const removed = trimmed.pop();
        usedBytes -= lineBytesWithBreak(removed, trimmed.length > 0);
        if (trimmed.length < maxLines && usedBytes + lineBytesWithBreak(reserveFooter, trimmed.length > 0) <= maxBytes) {
          break;
        }
      }
    }
    if (trimmed.length < maxLines && usedBytes + lineBytesWithBreak(reserveFooter, trimmed.length > 0) <= maxBytes) {
      trimmed.push(reserveFooter);
    }
  }

  return `${trimmed.join("\n").replace(/\n+$/, "")}\n`;
}

function deterministicConsolidation(memoryRoot, files, { nowMs }) {
  const dedupedPaths = [];
  const dedupReplacements = new Map();
  const relativeDateWarnings = [];

  // 1. 去重：规范化标题与正文哈希完全一致的旧笔记保留最新一份
  const groups = new Map();
  for (const file of files) {
    const normName = file.name.trim().toLowerCase();
    const normBody = String(file.body ?? "").trim().replace(/\s+/g, " ");
    const bodyHash = crypto.createHash("sha256").update(normBody).digest("hex").slice(0, 16);
    const key = `${file.area}:${file.type}:${normName}:${bodyHash}`;
    const list = groups.get(key) ?? [];
    list.push(file);
    groups.set(key, list);
  }

  const dedupFilesByPath = new Map(files.map((f) => [f.relPath, f]));
  const isProtectedDedupTarget = (file) =>
    !validateDreamCommand(
      { command: "delete", path: file.relPath },
      { memoryRoot, existingFilesByPath: dedupFilesByPath }
    ).ok;

  for (const group of groups.values()) {
    if (group.length <= 1) continue;
    group.sort((a, b) => {
      const aProt = isProtectedDedupTarget(a) ? 1 : 0;
      const bProt = isProtectedDedupTarget(b) ? 1 : 0;
      if (aProt !== bProt) return bProt - aProt;
      return b.mtimeMs - a.mtimeMs || a.relPath.localeCompare(b.relPath);
    });
    const keeper = group[0];
    for (const staleDup of group.slice(1)) {
      if (isProtectedDedupTarget(staleDup)) continue;
      const delRes = executeMemoryCommand(
        memoryRoot,
        { command: "delete", path: staleDup.relPath },
        { now: () => nowMs }
      );
      if (delRes.ok) {
        dedupedPaths.push(staleDup.relPath);
        dedupReplacements.set(staleDup.relPath, { relPath: keeper.relPath, name: keeper.name });
      }
    }
  }

  // 2. 检测陈旧笔记中的未锚定相对时间表述
  for (const file of files) {
    if (dedupedPaths.includes(file.relPath)) continue;
    if (!file.age?.stale) continue;
    const text = `${file.description} ${file.body}`;
    if (RELATIVE_DATE_HINT_RE.test(text) && !ABSOLUTE_DATE_RE.test(text)) {
      relativeDateWarnings.push({
        path: file.relPath,
        age: file.age.label,
        reason: "Contains relative date reference without YYYY-MM-DD calendar anchor"
      });
    }
  }

  return { dedupedPaths, dedupReplacements, relativeDateWarnings };
}

function repairBrokenLinksFromRemovedFiles(survivingFiles, removedFiles, dedupReplacements) {
  const repairedBrokenLinks = [];
  if (!removedFiles.length || !survivingFiles.length) return repairedBrokenLinks;

  const survivingTargetKeys = new Set();
  for (const file of survivingFiles) {
    for (const key of collectFileTargetKeys(file.relPath, file.name)) {
      survivingTargetKeys.add(key);
    }
  }

  const repairPlans = [];
  for (const removed of removedFiles) {
    const rawKeys = collectFileTargetKeys(removed.relPath, removed.name);
    const targetKeys = new Set([...rawKeys].filter((key) => !survivingTargetKeys.has(key)));
    if (targetKeys.size === 0) continue;
    const keeper = dedupReplacements.get(removed.relPath) ?? null;
    const replacementStem = keeper ? path.posix.basename(keeper.relPath, ".md") : null;
    repairPlans.push({ removed, targetKeys, keeper, replacementStem });
  }

  if (!repairPlans.length) return repairedBrokenLinks;

  for (const file of survivingFiles) {
    let current = file.raw;
    for (const plan of repairPlans) {
      const res = rewriteWikiLinksInContent(current, plan.targetKeys, plan.replacementStem, {
        newRelPath: plan.keeper?.relPath ?? null,
        sourceRelPath: file.relPath
      });
      if (!res.changed) continue;
      if (Buffer.byteLength(res.content, "utf8") > MEMORY_LIMITS.MAX_FILE_BYTES) continue;
      current = res.content;
      repairedBrokenLinks.push({
        sourcePath: file.relPath,
        target: plan.removed.relPath,
        action: plan.replacementStem ? "rewritten" : "removed",
        ...(plan.keeper ? { replacement: plan.keeper.relPath } : {})
      });
    }
    if (current !== file.raw) {
      atomicWriteFile(file.absPath, current);
    }
  }

  return repairedBrokenLinks;
}

/**
 * 执行 4 阶段离线 Dreaming（Orient → Gather → Consolidate → Prune & Index）。
 */
export async function runDreamCycle(
  memoryRoot,
  {
    cwd = "",
    force = false,
    minIntervalHours = DREAM_DEFAULTS.MIN_INTERVAL_HOURS,
    minNewSessions = DREAM_DEFAULTS.MIN_NEW_SESSIONS,
    staleLockMs = DREAM_DEFAULTS.STALE_LOCK_MS,
    consolidateModel = null,
    now = () => Date.now()
  } = {}
) {
  const resolvedRoot = path.resolve(String(memoryRoot || ""));
  const nowMs = resolveNow(now);
  const gates = checkDreamGates(resolvedRoot, {
    minIntervalHours,
    minNewSessions,
    staleLockMs,
    now: nowMs,
    force
  });

  if (!force && !gates.shouldRun) {
    return {
      ok: true,
      ran: false,
      skippedReason: gates.reasons[0] ?? "gates_not_met",
      gates
    };
  }

  if (!gates.lockOk) {
    return {
      ok: true,
      ran: false,
      skippedReason: "dream_locked",
      gates
    };
  }

  const lock = acquireDreamLock(resolvedRoot, staleLockMs, nowMs);
  if (!lock.acquired) {
    return {
      ok: true,
      ran: false,
      skippedReason: "dream_locked",
      gates: { ...gates, lockOk: false, locked: true }
    };
  }

  try {
    // Phase 1: Orient（了解现有索引、文件与断链概况）
    const existingIndex = readMemoryIndex(resolvedRoot);
    const initialFiles = scanMemoryFiles(resolvedRoot, {
      maxFiles: Infinity,
      includeWiki: true,
      now: nowMs
    });
    const initialGraph = buildWikiGraph(resolvedRoot, { limit: 500, maxFiles: Infinity, now: nowMs });
    const orient = {
      indexExists: existingIndex.exists,
      indexLines: existingIndex.rawLines,
      indexBytes: existingIndex.rawBytes,
      indexTruncated: existingIndex.truncated,
      existingFiles: initialFiles.length,
      brokenLinks: initialGraph.brokenLinks.length,
      brokenLinkDetails: initialGraph.brokenLinks.slice(0, 50)
    };
    const backlinksByPath = new Map();
    for (const edge of initialGraph.edges) {
      if (!edge.target || edge.target.startsWith("unresolved:")) continue;
      const list = backlinksByPath.get(edge.target) ?? [];
      if (!list.includes(edge.source)) list.push(edge.source);
      backlinksByPath.set(edge.target, list);
    }
    for (const list of backlinksByPath.values()) list.sort();

    // Phase 2: Gather（读取自上次 Dream 以来新增会话样本）
    const transcripts = readRecentTranscripts(resolvedRoot, {
      maxSessions: 12,
      maxCharsPerSession: 4000,
      sinceMs: gates.lastDreamMs
    });
    const gather = {
      sessionsSampled: transcripts.length,
      turnsSampled: transcripts.reduce((sum, item) => sum + item.turnCount, 0)
    };

    // Phase 3: Consolidate（先快照再执行受守卫保护的模型整合 + 确定性去重、反向断链修复与时间锚点检测）
    const prevState = readJsonFileSafe(path.join(resolvedRoot, DREAM_STATE_FILE));
    const cycleId = Number(prevState?.cycles ?? 0) + 1;
    const snapshot = capturePreDreamSnapshot(resolvedRoot, cycleId, { nowMs });
    const allowedSessionIds = transcripts
      .map((t) => t.sessionId)
      .filter((id) => typeof id === "string" && id.trim().length > 0);
    const isCaseInsensitivePlatform = process.platform === "win32" || process.platform === "darwin";
    const normalizeRelKey = (rel) => {
      const clean = String(rel ?? "").replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
      return isCaseInsensitivePlatform ? clean.toLowerCase() : clean;
    };
    const deleteFileMapKey = (map, rel) => {
      if (map.delete(rel) || !isCaseInsensitivePlatform) return;
      const targetKey = normalizeRelKey(rel);
      for (const k of map.keys()) {
        if (normalizeRelKey(k) === targetKey) {
          map.delete(k);
          break;
        }
      }
    };
    const getFileMapEntry = (map, rel) => {
      const direct = map.get(rel);
      if (direct !== undefined || !isCaseInsensitivePlatform) return direct;
      const targetKey = normalizeRelKey(rel);
      for (const [k, v] of map.entries()) {
        if (normalizeRelKey(k) === targetKey) return v;
      }
      return undefined;
    };
    const baselineFilesByPath = new Map(initialFiles.map((f) => [f.relPath, f]));
    const existingFilesByPath = new Map(initialFiles.map((f) => [f.relPath, f]));
    const preExistingPaths = new Set(initialFiles.map((f) => normalizeRelKey(f.relPath)));
    const appliedCommands = [];
    const rejectedCommands = [];
    const createdPathsSet = new Set();

    let modelApplied = false;
    let modelActions = 0;
    if (typeof consolidateModel === "function") {
      const boundExecute = (cmd) => {
        const verdict = validateDreamCommand(cmd, {
          memoryRoot: resolvedRoot,
          cwd,
          cycleId,
          allowedSessionIds,
          existingFilesByPath,
          baselineFilesByPath,
          nowMs
        });
        if (!verdict.ok) {
          rejectedCommands.push({
            command: cmd?.command,
            path: cmd?.path ?? cmd?.old_path,
            reason: verdict.reason,
            details: verdict
          });
          return {
            ok: false,
            code: "DREAM_GUARD_REJECTED",
            reason: verdict.reason,
            error: verdict.error
          };
        }
        const res = executeMemoryCommand(resolvedRoot, verdict.command, { cwd, now: () => nowMs });
        if (res.ok) {
          if (verdict.command.command === "create") {
            const parsed = parseFrontmatter(verdict.command.file_text, verdict.relPath);
            deleteFileMapKey(existingFilesByPath, verdict.relPath);
            existingFilesByPath.set(verdict.relPath, {
              ...parsed,
              relPath: verdict.relPath,
              raw: verdict.command.file_text
            });
            if (!preExistingPaths.has(normalizeRelKey(verdict.relPath))) {
              createdPathsSet.add(verdict.relPath);
            }
            appliedCommands.push({
              command: "create",
              path: verdict.relPath,
              dreamVerified: verdict.dreamVerified
            });
          } else if (verdict.command.command === "delete") {
            deleteFileMapKey(existingFilesByPath, verdict.relPath);
            appliedCommands.push({ command: "delete", path: verdict.relPath });
          } else if (verdict.command.command === "rename") {
            const prevEntry = getFileMapEntry(existingFilesByPath, verdict.oldRelPath);
            deleteFileMapKey(existingFilesByPath, verdict.oldRelPath);
            deleteFileMapKey(existingFilesByPath, verdict.relPath);
            if (prevEntry) {
              existingFilesByPath.set(verdict.relPath, { ...prevEntry, relPath: verdict.relPath });
            }
            if (!preExistingPaths.has(normalizeRelKey(verdict.relPath))) {
              createdPathsSet.add(verdict.relPath);
            }
            appliedCommands.push({
              command: "rename",
              oldPath: verdict.oldRelPath,
              path: verdict.relPath
            });
          } else {
            try {
              const target = assertMemoryPathInside(resolvedRoot, verdict.relPath);
              const freshRaw = fs.readFileSync(target.realPath, "utf8");
              const parsed = parseFrontmatter(freshRaw, verdict.relPath);
              deleteFileMapKey(existingFilesByPath, verdict.relPath);
              existingFilesByPath.set(verdict.relPath, {
                ...parsed,
                relPath: verdict.relPath,
                raw: freshRaw
              });
            } catch {
              // catch-ok: refresh cache best-effort; validation falls back to disk if missing
            }
            appliedCommands.push({ command: verdict.command.command, path: verdict.relPath });
          }
        }
        return res;
      };
      let modelResult;
      try {
        modelResult = await consolidateModel({
          orient,
          files: initialFiles.map((f) => ({
            path: f.relPath,
            name: f.name,
            type: f.type,
            area: f.area,
            hasFrontmatter: f.hasFrontmatter,
            description: f.description,
            backlinks: backlinksByPath.get(f.relPath) ?? [],
            bodyPreview: String(f.body ?? "").replace(/\s+/g, " ").trim().slice(0, 240),
            age: f.age
          })),
          transcripts,
          executeCommand: boundExecute
        });
      } catch (modelErr) {
        if (appliedCommands.length > 0) {
          try {
            restorePreDreamSnapshot(resolvedRoot, snapshot.snapshotId, [...createdPathsSet]);
          } catch {
            // catch-ok: 尽力回滚半成品快照，保留原始模型异常上抛
          }
        }
        throw modelErr;
      }
      modelApplied = modelResult !== null && modelResult !== false;
      if (typeof modelResult?.actions === "number") {
        modelActions = modelResult.actions;
      }
    }

    // 在持有跨进程记忆写锁下重扫最新磁盘笔记并重读最新 MEMORY.md，防止 Dream 异步执行期间覆盖交互新增条目与 pinned 区块
    const {
      detResult,
      repairedBrokenLinks,
      driftedNotes,
      finalFiles,
      rebuiltIndex,
      finalGraph
    } = withMemoryWriteLock(resolvedRoot, () => {
      const latestBeforeDet = scanMemoryFiles(resolvedRoot, { maxFiles: Infinity, includeWiki: true, now: nowMs });
      const det = deterministicConsolidation(resolvedRoot, latestBeforeDet, { nowMs });

      const dedupedSet = new Set(det.dedupedPaths);
      let surviving = dedupedSet.size > 0
        ? latestBeforeDet.filter((file) => !dedupedSet.has(file.relPath))
        : latestBeforeDet;
      const survivingPaths = new Set(surviving.map((file) => file.relPath));
      const removedFiles = initialFiles.filter((file) => !survivingPaths.has(file.relPath));
      const repaired = repairBrokenLinksFromRemovedFiles(
        surviving,
        removedFiles,
        det.dedupReplacements
      );
      if (repaired.length > 0) {
        surviving = scanMemoryFiles(resolvedRoot, { maxFiles: Infinity, includeWiki: true, now: nowMs });
      }
      // 消费代码漂移检测，将 missing / drifted 笔记标注到 Dream 报告与 MEMORY.md 索引描述中
      const driftCheckedFiles = cwd ? detectMemoryDrift(surviving, cwd) : surviving;
      const drifted = [];
      const indexedFiles = driftCheckedFiles.map((f) => {
        if (f.drift && (f.drift.status === "missing" || f.drift.status === "drifted")) {
          drifted.push({ path: f.relPath, status: f.drift.status, warning: f.drift.warning });
          const tag = `[${f.drift.status}]`;
          const desc = String(f.description ?? "");
          return desc.includes(tag) ? f : { ...f, description: `${tag} ${desc}`.trim() };
        }
        return f;
      });
      const latestIndex = readMemoryIndex(resolvedRoot);
      const nextIndexContent = buildMemoryIndexContent({
        existingIndexRaw: latestIndex.content,
        files: indexedFiles
      });
      atomicWriteFile(path.join(resolvedRoot, "MEMORY.md"), nextIndexContent);
      const rebuilt = readMemoryIndex(resolvedRoot);
      const graph = buildWikiGraph(resolvedRoot, { limit: 500, maxFiles: Infinity, now: nowMs });
      return {
        detResult: det,
        repairedBrokenLinks: repaired,
        driftedNotes: drifted,
        finalFiles: surviving,
        rebuiltIndex: rebuilt,
        finalGraph: graph
      };
    });

    const createdPaths = [...createdPathsSet];
    const consolidate = {
      cycleId,
      snapshotId: snapshot.snapshotId,
      modelApplied,
      modelActions,
      rejectedActions: rejectedCommands.length,
      rejectedCommands,
      dedupedCount: detResult.dedupedPaths.length,
      dedupedPaths: detResult.dedupedPaths,
      repairedBrokenLinks,
      relativeDateWarnings: detResult.relativeDateWarnings,
      driftedNotes
    };

    const stats = {
      cycleId,
      snapshotId: snapshot.snapshotId,
      totalMemories: finalFiles.length,
      notesCount: finalFiles.filter((f) => f.area !== "wiki").length,
      wikiCount: finalFiles.filter((f) => f.area === "wiki").length,
      brokenLinks: finalGraph.brokenLinks.length,
      indexLines: rebuiltIndex.rawLines,
      indexBytes: rebuiltIndex.rawBytes,
      rejectedActions: rejectedCommands.length,
      rejectedCommands
    };

    const nextState = {
      lastDreamAt: new Date(nowMs).toISOString(),
      lastDreamMs: nowMs,
      cycles: cycleId,
      lastStats: stats
    };
    atomicWriteFile(
      path.join(resolvedRoot, DREAM_STATE_FILE),
      `${JSON.stringify(nextState, null, 2)}\n`
    );
    appendDreamHistoryEntry(resolvedRoot, {
      kind: "dream_cycle",
      cycleId,
      timestamp: new Date(nowMs).toISOString(),
      snapshotId: snapshot.snapshotId,
      snapshotDir: snapshot.snapshotDir,
      appliedCommands,
      rejectedCommands,
      createdPaths,
      dedupedPaths: detResult.dedupedPaths,
      driftedNotes
    });

    return {
      ok: true,
      ran: true,
      phases: {
        orient,
        gather,
        consolidate,
        pruneIndex: {
          indexLines: rebuiltIndex.rawLines,
          indexBytes: rebuiltIndex.rawBytes,
          truncated: rebuiltIndex.truncated
        }
      },
      stats
    };
  } finally {
    lock.release();
  }
}
