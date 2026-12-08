import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  ChatMessage,
  PermissionMode,
  SessionDetailPayload
} from "../../shared/protocol.js";
import { isSameFsPath } from "../../shared/path-utils.js";
import {
  getPiSessionsRootDir,
  isSameOrInsidePath,
  resolveExistingOrNearestReal
} from "./session-helpers.js";
import type {
  InMemorySessionRecord,
  PiCodingAgentWithSessions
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
  piAgentHomeDir?: string;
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

export interface SessionProjectionWithEntries {
  entries?: Array<{
    sourceEntry?: Record<string, any>;
    messages?: Array<Record<string, any>>;
  }>;
  messages: Array<Record<string, any>>;
  thinkingLevel: string;
  model: { provider: string; modelId: string } | null;
}

export interface ReadRangeCacheEntry {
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

export function generateEntryId(usedIds: Set<string>): string {
  for (let i = 0; i < 100; i += 1) {
    const candidate = crypto.randomUUID().slice(0, 8);
    if (!usedIds.has(candidate)) return candidate;
  }
  return crypto.randomUUID();
}

export function getReadRangeCached(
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
  readRangeLruCache.delete(resolvedPath);
  readRangeLruCache.set(resolvedPath, existing);
  return existing;
}

export function setReadRangeCached(resolvedPath: string, entry: ReadRangeCacheEntry): void {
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
 * 按毫秒时间戳截断条目序列。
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

export function serializeSessionJsonl(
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
  authorizedSessionPaths: Set<string>,
  piAgentHomeDir?: string
): { exists: boolean } {
  if (path.extname(resolvedPath).toLowerCase() !== ".jsonl") {
    throw new Error(`Refusing to access non-jsonl session file: ${resolvedPath}`);
  }

  const piSessionsRoot = getPiSessionsRootDir(piAgentHomeDir);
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
      isSameOrInsidePath(piSessionsRoot, realTarget) ||
      authorizedSessionPaths.has(realTarget) ||
      [...authorizedSessionPaths].some((p) => isSameFsPath(p, realTarget));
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
    Boolean(inMem) ||
    authorizedSessionPaths.has(resolvedPath) ||
    [...authorizedSessionPaths].some((p) => isSameFsPath(p, resolvedPath)) ||
    isUnderPiRoot;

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
 * 解析并校验授权的会话文件目标。
 */
export async function resolveAuthorizedSessionTarget(
  ctx: Pick<
    SessionRewindForkContext,
    "loadPiModule" | "inMemorySessions" | "authorizedSessionPaths" | "sessionFiles"
  > &
    Partial<Pick<SessionRewindForkContext, "piAgentHomeDir">>,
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
      (item) => isSameFsPath(item.path, resolvedPath)
    );
  }

  const { exists } = assertAuthorizedSessionPath(
    resolvedPath,
    matchedInMem,
    ctx.authorizedSessionPaths,
    ctx.piAgentHomeDir
  );

  let sessionId = rawSessionId || matchedInMem?.id || "";
  if (!sessionId) {
    for (const [sid, filePath] of ctx.sessionFiles.entries()) {
      if (isSameFsPath(filePath, resolvedPath)) {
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
