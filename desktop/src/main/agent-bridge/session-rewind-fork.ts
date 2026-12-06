import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  ChatMessage,
  PermissionMode,
  SessionDetailPayload,
  SessionForkParams,
  SessionForkResult,
  SessionReadRangeParams,
  SessionReadRangeResult,
  SessionRewindParams,
  SessionRewindResult
} from "../../shared/protocol.js";
import { mapSessionMessagesToChat } from "./message-mapper.js";
import {
  getPiSessionsRootDir,
  isSameOrInsidePath,
  resolveExistingOrNearestReal
} from "./session-helpers.js";
import type {
  InMemorySessionRecord,
  PiCodingAgentWithSessions,
  PiSessionManagerInstance
} from "./types.js";

/** JSONL 会话文件首行 Header 结构 */
export interface SessionHeaderRecord {
  type: "session";
  version?: number;
  id: string;
  timestamp?: string;
  cwd?: string;
  parentSession?: string;
  [key: string]: any;
}

/** JSONL 会话文件日志条目结构 */
export interface SessionEntryRecord {
  type: string;
  id: string;
  parentId: string | null;
  timestamp?: string;
  [key: string]: any;
}

/** 解析后的会话 JSONL 文档结构 */
export interface ParsedSessionJsonl {
  header: SessionHeaderRecord;
  entries: SessionEntryRecord[];
}

/** 解析并校验后的会话目标描述符 */
export interface AuthorizedSessionTarget {
  sessionId: string;
  resolvedPath: string;
  inMem?: InMemorySessionRecord;
  exists: boolean;
}

/** 会话回滚、分叉与分段读取所需上下文边界 */
export interface SessionRewindForkContext {
  loadPiModule: () => Promise<PiCodingAgentWithSessions>;
  inMemorySessions: Map<string, InMemorySessionRecord>;
  authorizedSessionPaths: Set<string>;
  sessionFiles: Map<string, string>;
  sessionModes: Map<string, PermissionMode>;
  getSessionPermissionMode: (
    sessionId: string,
    cwd?: string,
    cache?: Map<string, PermissionMode>
  ) => PermissionMode;
  stopSessionRuntime: (sessionId: string) => Promise<void>;
  sessionsRead: (params: {
    sessionPath: string;
    permissionMode?: PermissionMode;
  }) => Promise<SessionDetailPayload>;
  onSessionFileChanged?: (sessionPath: string) => Promise<void> | void;
}

interface SessionProjectionWithEntries {
  entries?: Array<{
    sourceEntry?: Record<string, any>;
    messages?: Array<Record<string, any>>;
  }>;
  messages: Array<Record<string, any>>;
  thinkingLevel: string;
  model: { provider: string; modelId: string } | null;
}

interface PiSessionManagerWithBranch extends PiSessionManagerInstance {
  getBranch?: (fromId?: string) => Array<Record<string, any>>;
}

interface ReadRangeCacheEntry {
  mtimeMs: number;
  size: number;
  sessionId: string;
  messages: ChatMessage[];
}

const MAX_READ_RANGE_CACHE_ENTRIES = 4;
const readRangeLruCache = new Map<string, ReadRangeCacheEntry>();

/** 清理分段读取 LRU 缓存（供写入变更或测试重置调用） */
export function clearSessionReadRangeCache(sessionPath?: string): void {
  if (sessionPath) {
    readRangeLruCache.delete(path.resolve(sessionPath));
    return;
  }
  readRangeLruCache.clear();
}

function generateEntryId(usedIds: Set<string>): string {
  for (let i = 0; i < 100; i += 1) {
    const candidate = crypto.randomUUID().slice(0, 8);
    if (!usedIds.has(candidate)) return candidate;
  }
  return crypto.randomUUID();
}

function getReadRangeCached(
  resolvedPath: string,
  mtimeMs: number,
  size: number
): ReadRangeCacheEntry | null {
  const existing = readRangeLruCache.get(resolvedPath);
  if (!existing) return null;
  if (existing.mtimeMs !== mtimeMs || existing.size !== size) {
    readRangeLruCache.delete(resolvedPath);
    return null;
  }
  // 命中时刷新至 Map 尾部以维持 LRU 顺序
  readRangeLruCache.delete(resolvedPath);
  readRangeLruCache.set(resolvedPath, existing);
  return existing;
}

function setReadRangeCached(resolvedPath: string, entry: ReadRangeCacheEntry): void {
  if (readRangeLruCache.has(resolvedPath)) {
    readRangeLruCache.delete(resolvedPath);
  } else if (readRangeLruCache.size >= MAX_READ_RANGE_CACHE_ENTRIES) {
    const oldestKey = readRangeLruCache.keys().next().value;
    if (oldestKey !== undefined) {
      readRangeLruCache.delete(oldestKey);
    }
  }
  readRangeLruCache.set(resolvedPath, entry);
}

/**
 * 解析 `.jsonl` 会话文本内容：
 * 跳过空行与损坏 JSON 行，要求首条有效记录必须为 `type === "session"` Header。
 */
export function parseSessionJsonlContent(content: string): ParsedSessionJsonl {
  const lines = content.split(/\r?\n/);
  let header: SessionHeaderRecord | null = null;
  const entries: SessionEntryRecord[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // catch-ok: 跳过损坏的 JSONL 行以保证会话历史可部分恢复
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      continue;
    }
    const record = parsed as Record<string, any>;
    if (!header) {
      if (record.type !== "session" || typeof record.id !== "string" || !record.id) {
        throw new Error("Invalid session JSONL: first valid entry must be a session header");
      }
      header = record as SessionHeaderRecord;
      continue;
    }
    if (record.type === "session") {
      continue;
    }
    entries.push(record as SessionEntryRecord);
  }

  if (!header) {
    throw new Error("Invalid session JSONL: missing session header");
  }

  return { header, entries };
}

/** 读取并解析磁盘上的 `.jsonl` 会话文件 */
export function parseSessionJsonlFile(filePath: string): ParsedSessionJsonl {
  const content = fs.readFileSync(filePath, "utf8");
  return parseSessionJsonlContent(content);
}

/** 提取条目的毫秒时间戳，无法解析时返回 null */
export function extractEntryTimestampMs(entry: Record<string, any>): number | null {
  const msgTs = entry?.message?.timestamp;
  if (typeof msgTs === "number" && Number.isFinite(msgTs)) {
    return msgTs;
  }
  if (typeof entry?.timestamp === "string" && entry.timestamp.trim()) {
    const parsed = Date.parse(entry.timestamp);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

/**
 * 重连并修复截断后条目数组的 `parentId` 链，避免 `SessionManager.open()` 产生断链或孤儿节点。
 */
export function repairParentChain(entries: SessionEntryRecord[]): SessionEntryRecord[] {
  const keptIds = new Set<string>();
  let prevId: string | null = null;
  const repaired: SessionEntryRecord[] = [];

  for (const rawEntry of entries) {
    const entry: SessionEntryRecord = { ...rawEntry };
    if (entry.parentId !== null && (typeof entry.parentId !== "string" || !keptIds.has(entry.parentId))) {
      entry.parentId = prevId;
    }
    if (
      entry.type === "compaction" &&
      typeof entry.firstKeptEntryId === "string" &&
      entry.firstKeptEntryId !== entry.id &&
      !keptIds.has(entry.firstKeptEntryId)
    ) {
      entry.firstKeptEntryId = entry.id;
    }
    if (typeof entry.id === "string" && entry.id) {
      keptIds.add(entry.id);
      prevId = entry.id;
    }
    repaired.push(entry);
  }

  return repaired;
}

/**
 * 从 `SessionManager.buildSessionProjection()` 提取消息并注入对应的 `sourceEntry.id` 作为 `entryId`。
 */
export function extractProjectionMessagesWithEntryId(
  projection: SessionProjectionWithEntries
): Array<Record<string, any>> {
  if (Array.isArray(projection?.entries) && projection.entries.length > 0) {
    const result: Array<Record<string, any>> = [];
    for (const projected of projection.entries) {
      const entryId =
        typeof projected?.sourceEntry?.id === "string" && projected.sourceEntry.id
          ? projected.sourceEntry.id
          : undefined;
      const msgs = Array.isArray(projected?.messages) ? projected.messages : [];
      for (const msg of msgs) {
        if (entryId && msg && typeof msg === "object") {
          result.push({ ...msg, entryId });
        } else if (msg) {
          result.push(msg);
        }
      }
    }
    return result;
  }
  return Array.isArray(projection?.messages) ? projection.messages : [];
}

/**
 * 按目标消息索引截断条目序列：保留该条目及之前所有条目，
 * 若目标条目是含 `toolCall` 的 assistant 消息，则紧随其后配对的 `toolResult` 条目一并保留。
 */
export function truncateEntriesAfterIndex(
  entries: SessionEntryRecord[],
  targetIdx: number
): SessionEntryRecord[] {
  if (targetIdx < 0 || targetIdx >= entries.length) {
    throw new Error(`Target entry index out of range: ${targetIdx}`);
  }
  let cutEndIdx = targetIdx;
  const targetEntry = entries[targetIdx];
  if (
    targetEntry.type === "message" &&
    targetEntry.message?.role === "assistant" &&
    Array.isArray(targetEntry.message?.content)
  ) {
    const toolCallIds = new Set<string>();
    for (const block of targetEntry.message.content) {
      if (
        block &&
        typeof block === "object" &&
        block.type === "toolCall" &&
        typeof block.id === "string" &&
        block.id
      ) {
        toolCallIds.add(block.id);
      }
    }
    if (toolCallIds.size > 0) {
      for (let i = targetIdx + 1; i < entries.length; i += 1) {
        const nextEntry = entries[i];
        if (nextEntry.type !== "message" || nextEntry.message?.role !== "toolResult") {
          break;
        }
        const callId =
          typeof nextEntry.message?.toolCallId === "string" ? nextEntry.message.toolCallId : "";
        if (callId && !toolCallIds.has(callId)) {
          break;
        }
        cutEndIdx = i;
      }
    }
  }
  return entries.slice(0, cutEndIdx + 1);
}

/**
 * 按毫秒时间戳截断条目序列：
 * 顺序保留前置元数据条目、`timestamp <= cutoffMs` 的对话消息（`role !== "toolResult"`）以及匹配前序工具结果；
 * 一旦遇到首个时间戳 `> cutoffMs` 的对话消息即截断并丢弃其后所有条目。
 */
export function truncateEntriesByTimestamp(
  entries: SessionEntryRecord[],
  cutoffMs: number
): SessionEntryRecord[] {
  const kept: SessionEntryRecord[] = [];
  const activeToolCallIds = new Set<string>();

  for (const entry of entries) {
    if (entry.type === "message") {
      const role = String(entry.message?.role ?? "");
      if (role === "toolResult") {
        const callId =
          typeof entry.message?.toolCallId === "string" ? entry.message.toolCallId : "";
        if (callId ? activeToolCallIds.has(callId) : activeToolCallIds.size > 0) {
          kept.push(entry);
        }
        continue;
      }

      const ts = extractEntryTimestampMs(entry);
      if (ts !== null && ts > cutoffMs) {
        break;
      }

      kept.push(entry);
      activeToolCallIds.clear();
      if (role === "assistant" && Array.isArray(entry.message?.content)) {
        for (const block of entry.message.content) {
          if (
            block &&
            typeof block === "object" &&
            block.type === "toolCall" &&
            typeof block.id === "string" &&
            block.id
          ) {
            activeToolCallIds.add(block.id);
          }
        }
      }
      continue;
    }

    kept.push(entry);
  }

  return kept;
}

/** 原子写入文本文件：先写临时文件再 rename，Windows 遇到 EPERM/EBUSY/EACCES 时回退直接覆写 */
export function atomicWriteTextFileSync(targetPath: string, content: string): void {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    try {
      fs.renameSync(tmpPath, targetPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (
        process.platform === "win32" &&
        (code === "EPERM" || code === "EBUSY" || code === "EACCES")
      ) {
        fs.writeFileSync(targetPath, content, "utf8");
      } else {
        throw err;
      }
    }
  } finally {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // catch-ok: 尽力清理原子写入临时文件
    }
  }
}

function serializeSessionJsonl(
  header: SessionHeaderRecord,
  entries: SessionEntryRecord[]
): string {
  const lines = [JSON.stringify(header)];
  for (const entry of entries) {
    lines.push(JSON.stringify(entry));
  }
  return `${lines.join("\n")}\n`;
}

function resolveNearestRealWithRemainder(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const trailing: string[] = [];
  let probe = resolved;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) {
      return resolved;
    }
    trailing.unshift(path.basename(probe));
    probe = parent;
  }
  try {
    const realBase = fs.realpathSync.native(probe);
    return trailing.length > 0 ? path.join(realBase, ...trailing) : realBase;
  } catch {
    // catch-ok: 探测最深有效祖先真实路径失败时回退到绝对路径
    return resolved;
  }
}

function assertAuthorizedSessionPath(
  resolvedPath: string,
  inMem: InMemorySessionRecord | undefined,
  authorizedSessionPaths: Set<string>
): { exists: boolean } {
  if (path.extname(resolvedPath).toLowerCase() !== ".jsonl") {
    throw new Error(`Refusing to access non-jsonl session file: ${resolvedPath}`);
  }

  const piSessionsRoot = getPiSessionsRootDir();
  let lstat: fs.Stats | null = null;
  try {
    lstat = fs.lstatSync(resolvedPath);
  } catch {
    // catch-ok: 会话文件尚未落盘（例如未首轮对话的内存会话）
    lstat = null;
  }

  if (lstat?.isSymbolicLink()) {
    let realTarget: string;
    try {
      realTarget = fs.realpathSync.native(resolvedPath);
    } catch {
      throw new Error(
        `Refusing to access dangling symlink session outside authorized Pi storage: ${resolvedPath}`
      );
    }
    const symlinkAuthorized =
      isSameOrInsidePath(piSessionsRoot, realTarget) || authorizedSessionPaths.has(realTarget);
    if (!symlinkAuthorized || path.extname(realTarget).toLowerCase() !== ".jsonl") {
      throw new Error(
        `Refusing to access symlinked session outside authorized Pi storage: ${resolvedPath}`
      );
    }
    const realStat = fs.statSync(realTarget);
    if (!realStat.isFile()) {
      throw new Error(`Session symlink target is not a file: ${resolvedPath}`);
    }
    return { exists: true };
  }

  if (lstat && !lstat.isFile()) {
    throw new Error(`Session target is not a regular file: ${resolvedPath}`);
  }

  const realTarget = lstat
    ? resolveExistingOrNearestReal(resolvedPath)
    : resolveNearestRealWithRemainder(resolvedPath);
  const isUnderPiRoot = isSameOrInsidePath(piSessionsRoot, realTarget);
  const isAuthorizedPath =
    Boolean(inMem) || authorizedSessionPaths.has(resolvedPath) || isUnderPiRoot;

  if (!isAuthorizedPath) {
    throw new Error(`Refusing to access session outside authorized Pi storage: ${resolvedPath}`);
  }

  return { exists: Boolean(lstat) };
}

function readHeaderIdQuick(filePath: string): string {
  try {
    const content = fs.readFileSync(filePath, "utf8");
    const parsed = parseSessionJsonlContent(content);
    return parsed.header.id;
  } catch {
    // catch-ok: 快速预读 header 失败时保留空 sessionId 由后续流程处理
    return "";
  }
}

/**
 * 解析并校验授权的会话文件目标：
 * 优先解析 `sessionPath`，否则依次从 `inMemorySessions`、`sessionFiles`、`SessionManager.list(cwd)` / `listAll()` 查找；
 * 执行与 `sessionsReadOperation` 一致的路径与符号链接逃逸校验。
 */
export async function resolveAuthorizedSessionTarget(
  ctx: Pick<
    SessionRewindForkContext,
    "loadPiModule" | "inMemorySessions" | "authorizedSessionPaths" | "sessionFiles"
  >,
  params: { sessionPath?: string; sessionId?: string; cwd?: string }
): Promise<AuthorizedSessionTarget> {
  const rawPath = typeof params.sessionPath === "string" ? params.sessionPath.trim() : "";
  const rawSessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
  const rawCwd = typeof params.cwd === "string" ? params.cwd.trim() : "";

  let candidatePath = rawPath;
  let matchedInMem: InMemorySessionRecord | undefined;

  if (!candidatePath) {
    if (!rawSessionId) {
      throw new Error("Either sessionPath or sessionId is required");
    }
    matchedInMem = ctx.inMemorySessions.get(rawSessionId);
    if (matchedInMem) {
      candidatePath = matchedInMem.path;
    } else if (ctx.sessionFiles.has(rawSessionId)) {
      candidatePath = ctx.sessionFiles.get(rawSessionId)!;
    } else {
      const { SessionManager } = await ctx.loadPiModule();
      if (rawCwd) {
        const scoped = await SessionManager.list(path.resolve(rawCwd));
        const foundScoped = scoped.find((item) => item.id === rawSessionId);
        if (foundScoped?.path) {
          candidatePath = foundScoped.path;
        }
      }
      if (!candidatePath) {
        const all = await SessionManager.listAll();
        const foundAll = all.find((item) => item.id === rawSessionId);
        if (foundAll?.path) {
          candidatePath = foundAll.path;
        }
      }
    }
  }

  if (!candidatePath) {
    throw new Error(`Session not found: ${rawSessionId}`);
  }

  const resolvedPath = path.resolve(candidatePath);
  if (!matchedInMem) {
    matchedInMem = [...ctx.inMemorySessions.values()].find(
      (item) => path.resolve(item.path) === resolvedPath
    );
  }

  const { exists } = assertAuthorizedSessionPath(
    resolvedPath,
    matchedInMem,
    ctx.authorizedSessionPaths
  );

  let sessionId = rawSessionId || matchedInMem?.id || "";
  if (!sessionId) {
    for (const [sid, filePath] of ctx.sessionFiles.entries()) {
      if (path.resolve(filePath) === resolvedPath) {
        sessionId = sid;
        break;
      }
    }
  }
  if (!sessionId && exists) {
    sessionId = readHeaderIdQuick(resolvedPath);
  }

  return {
    sessionId,
    resolvedPath,
    inMem: matchedInMem,
    exists
  };
}

async function resolveCutEntriesByMessageId(
  ctx: Pick<SessionRewindForkContext, "loadPiModule">,
  resolvedPath: string,
  entries: SessionEntryRecord[],
  targetMessageId: string
): Promise<{
  keptEntries: SessionEntryRecord[];
  beforeMessages: ChatMessage[];
}> {
  const { SessionManager } = await ctx.loadPiModule();
  const sm = SessionManager.open(resolvedPath);
  const projection = sm.buildSessionProjection() as SessionProjectionWithEntries;
  const rawMessages = extractProjectionMessagesWithEntryId(projection);
  const beforeMessages = mapSessionMessagesToChat(rawMessages);

  const matched = beforeMessages.find(
    (m) => m.id === targetMessageId || m.entryId === targetMessageId
  );
  if (!matched) {
    throw new Error(`Target message not found: ${targetMessageId}`);
  }

  let targetIdx = matched.entryId
    ? entries.findIndex((entry) => entry.id === matched.entryId)
    : -1;
  if (targetIdx < 0) {
    targetIdx = entries.findIndex((entry) => entry.id === targetMessageId);
  }
  if (targetIdx < 0) {
    throw new Error(`Target message not found: ${targetMessageId}`);
  }

  return {
    keptEntries: truncateEntriesAfterIndex(entries, targetIdx),
    beforeMessages
  };
}

/**
 * 持久化回滚指定会话 `.jsonl` 历史至目标消息或时间戳之前：
 * 先停止活跃 Runtime，备份原文件为 `.bak`，原子覆写截断并修复 `parentId` 链后的内容，再触发索引更新与重读。
 */
export async function sessionRewindOperation(
  ctx: SessionRewindForkContext,
  params: SessionRewindParams
): Promise<SessionRewindResult> {
  const targetMessageId =
    typeof params?.targetMessageId === "string" ? params.targetMessageId.trim() : "";
  const hasBeforeTimestamp =
    typeof params?.beforeTimestampMs === "number" && Number.isFinite(params.beforeTimestampMs);

  if (!targetMessageId && !hasBeforeTimestamp) {
    throw new Error("Session rewind requires targetMessageId or a finite beforeTimestampMs");
  }

  const target = await resolveAuthorizedSessionTarget(ctx, params);

  if (!target.exists) {
    if (target.inMem) {
      await ctx.stopSessionRuntime(target.inMem.id);
      const detail = await ctx.sessionsRead({ sessionPath: target.resolvedPath });
      return {
        ok: true,
        sessionId: detail.session.id,
        sessionPath: target.resolvedPath,
        backupPath: null,
        keptMessages: 0,
        removedMessages: 0,
        removedTurns: 0,
        detail
      };
    }
    throw new Error(`Session file does not exist: ${target.resolvedPath}`);
  }

  // 先停止活跃 Runtime，避免并发追加写入污染后续读取与原子覆写
  if (target.sessionId) {
    await ctx.stopSessionRuntime(target.sessionId);
  }

  const parsed = parseSessionJsonlFile(target.resolvedPath);
  if (!target.sessionId && parsed.header.id) {
    await ctx.stopSessionRuntime(parsed.header.id);
  }

  let beforeMessages: ChatMessage[];
  let truncatedEntries: SessionEntryRecord[];

  if (targetMessageId) {
    const resolved = await resolveCutEntriesByMessageId(
      ctx,
      target.resolvedPath,
      parsed.entries,
      targetMessageId
    );
    beforeMessages = resolved.beforeMessages;
    truncatedEntries = resolved.keptEntries;
  } else {
    const { SessionManager } = await ctx.loadPiModule();
    const sm = SessionManager.open(target.resolvedPath);
    const projection = sm.buildSessionProjection() as SessionProjectionWithEntries;
    beforeMessages = mapSessionMessagesToChat(extractProjectionMessagesWithEntryId(projection));
    truncatedEntries = truncateEntriesByTimestamp(parsed.entries, params.beforeTimestampMs!);
  }

  const beforeCount = beforeMessages.length;
  const beforeTurns = beforeMessages.filter((m) => m.role === "user").length;
  const repairedEntries = repairParentChain(truncatedEntries);

  const rawTag =
    (typeof params.checkpointId === "string" && params.checkpointId.trim()) ||
    targetMessageId ||
    (hasBeforeTimestamp ? `ts-${Math.floor(params.beforeTimestampMs!)}` : "manual");
  const safeTag =
    rawTag
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "manual";
  const backupPath = `${target.resolvedPath}.rewind-${safeTag}-${Date.now()}.bak`;

  fs.copyFileSync(target.resolvedPath, backupPath);
  const nextContent = serializeSessionJsonl(parsed.header, repairedEntries);
  atomicWriteTextFileSync(target.resolvedPath, nextContent);
  clearSessionReadRangeCache(target.resolvedPath);

  await ctx.onSessionFileChanged?.(target.resolvedPath);
  const detail = await ctx.sessionsRead({ sessionPath: target.resolvedPath });
  const keptMessages = detail.messages.length;
  const removedMessages = Math.max(0, beforeCount - keptMessages);
  const afterTurns = detail.messages.filter((m) => m.role === "user").length;
  const removedTurns = Math.max(0, beforeTurns - afterTurns);

  return {
    ok: true,
    sessionId: detail.session.id,
    sessionPath: target.resolvedPath,
    backupPath,
    keptMessages,
    removedMessages,
    removedTurns,
    detail
  };
}

/**
 * 从源会话当前有效分支或指定节点分叉创建全新独立 `.jsonl` 会话文件。
 */
export async function sessionForkOperation(
  ctx: SessionRewindForkContext,
  params: SessionForkParams
): Promise<SessionForkResult> {
  const target = await resolveAuthorizedSessionTarget(ctx, params);
  const upToMessageId =
    typeof params?.upToMessageId === "string" ? params.upToMessageId.trim() : "";
  const hasUpToTimestamp =
    typeof params?.upToTimestampMs === "number" && Number.isFinite(params.upToTimestampMs);

  let parentSessionId = target.sessionId;
  let sessionCwd =
    typeof params?.cwd === "string" && params.cwd.trim()
      ? path.resolve(params.cwd)
      : process.cwd();
  let selectedEntries: SessionEntryRecord[] = [];

  if (target.exists) {
    const parsed = parseSessionJsonlFile(target.resolvedPath);
    parentSessionId = parentSessionId || parsed.header.id;
    if (typeof parsed.header.cwd === "string" && parsed.header.cwd.trim()) {
      sessionCwd = parsed.header.cwd;
    }

    if (upToMessageId) {
      const resolved = await resolveCutEntriesByMessageId(
        ctx,
        target.resolvedPath,
        parsed.entries,
        upToMessageId
      );
      selectedEntries = resolved.keptEntries;
    } else if (hasUpToTimestamp) {
      selectedEntries = truncateEntriesByTimestamp(parsed.entries, params.upToTimestampMs!);
    } else {
      const { SessionManager } = await ctx.loadPiModule();
      const sm = SessionManager.open(target.resolvedPath) as PiSessionManagerWithBranch;
      const branch =
        typeof sm.getBranch === "function" ? sm.getBranch() : sm.getEntries();
      selectedEntries = (
        Array.isArray(branch) && branch.length > 0 ? branch : parsed.entries
      ) as SessionEntryRecord[];
    }
  } else if (target.inMem) {
    parentSessionId = target.inMem.id;
    sessionCwd = target.inMem.cwd || sessionCwd;
    if (upToMessageId) {
      throw new Error(`Target message not found: ${upToMessageId}`);
    }
  } else {
    throw new Error(`Source session file does not exist: ${target.resolvedPath}`);
  }

  const repairedEntries = repairParentChain(selectedEntries);
  const newSessionId = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const fileTimestamp = nowIso.replace(/[:.]/g, "-");
  const destDir = path.dirname(target.resolvedPath);
  fs.mkdirSync(destDir, { recursive: true });
  const newPath = path.resolve(path.join(destDir, `${fileTimestamp}_${newSessionId}.jsonl`));

  const newHeader: SessionHeaderRecord = {
    type: "session",
    version: 3,
    id: newSessionId,
    timestamp: nowIso,
    cwd: sessionCwd,
    parentSession: target.resolvedPath
  };

  const finalEntries = [...repairedEntries];
  const forkName = typeof params?.name === "string" ? params.name.replace(/[\r\n]+/g, " ").trim() : "";
  if (forkName) {
    const usedIds = new Set(
      finalEntries.map((entry) => entry.id).filter((id): id is string => typeof id === "string" && Boolean(id))
    );
    const lastId = finalEntries.length > 0 ? finalEntries[finalEntries.length - 1]?.id ?? null : null;
    finalEntries.push({
      type: "session_info",
      id: generateEntryId(usedIds),
      parentId: lastId,
      timestamp: nowIso,
      name: forkName
    });
  }

  atomicWriteTextFileSync(newPath, serializeSessionJsonl(newHeader, finalEntries));

  ctx.authorizedSessionPaths.add(newPath);
  ctx.sessionFiles.set(newSessionId, newPath);
  const inheritedMode =
    ctx.sessionModes.get(parentSessionId) ?? target.inMem?.permissionMode;
  if (inheritedMode) {
    ctx.sessionModes.set(newSessionId, inheritedMode);
  }

  await ctx.onSessionFileChanged?.(newPath);
  const detail = await ctx.sessionsRead({ sessionPath: newPath });

  return {
    ok: true,
    parentSessionId,
    parentSessionPath: target.resolvedPath,
    session: detail.session,
    detail
  };
}

/**
 * 按索引或回溯游标分段读取会话历史消息，内置 4 项 LRU 缓存（按 mtimeMs + size 自动失效）。
 */
export async function sessionsReadRangeOperation(
  ctx: Pick<
    SessionRewindForkContext,
    "loadPiModule" | "inMemorySessions" | "authorizedSessionPaths" | "sessionFiles"
  >,
  params: SessionReadRangeParams
): Promise<SessionReadRangeResult> {
  const target = await resolveAuthorizedSessionTarget(ctx, params);
  const rawLimit =
    typeof params?.limit === "number" && Number.isFinite(params.limit) ? params.limit : 100;
  const limit = Math.min(Math.max(Math.floor(rawLimit), 1), 400);

  if (!target.exists) {
    if (target.inMem) {
      return {
        sessionId: target.inMem.id,
        sessionPath: target.resolvedPath,
        messages: [],
        offset: 0,
        limit,
        totalMessages: 0,
        hasMoreBefore: false,
        hasMoreAfter: false
      };
    }
    throw new Error(`Session file does not exist: ${target.resolvedPath}`);
  }

  const stat = fs.statSync(target.resolvedPath);
  let cached = getReadRangeCached(target.resolvedPath, stat.mtimeMs, stat.size);

  if (!cached) {
    const { SessionManager } = await ctx.loadPiModule();
    const sm = SessionManager.open(target.resolvedPath);
    const sessionId = sm.getSessionId();
    const projection = sm.buildSessionProjection() as SessionProjectionWithEntries;
    const rawMessages = extractProjectionMessagesWithEntryId(projection);
    const messages = mapSessionMessagesToChat(rawMessages);
    cached = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      sessionId,
      messages
    };
    setReadRangeCached(target.resolvedPath, cached);
  }

  const totalMessages = cached.messages.length;
  let start: number;
  let end: number;

  if (typeof params?.beforeIndex === "number" && Number.isFinite(params.beforeIndex)) {
    end = Math.max(0, Math.min(totalMessages, Math.floor(params.beforeIndex)));
    start = Math.max(0, end - limit);
  } else {
    const rawOffset =
      typeof params?.offset === "number" && Number.isFinite(params.offset) ? params.offset : 0;
    start = Math.max(0, Math.min(totalMessages, Math.floor(rawOffset)));
    end = Math.min(totalMessages, start + limit);
  }

  return {
    sessionId: cached.sessionId,
    sessionPath: target.resolvedPath,
    messages: cached.messages.slice(start, end),
    offset: start,
    limit,
    totalMessages,
    hasMoreBefore: start > 0,
    hasMoreAfter: end < totalMessages
  };
}
