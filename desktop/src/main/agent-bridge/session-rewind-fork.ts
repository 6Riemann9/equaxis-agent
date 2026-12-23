import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  ChatMessage,
  PermissionMode,
  SessionForkParams,
  SessionForkResult,
  SessionReadRangeParams,
  SessionReadRangeResult,
  SessionRewindParams,
  SessionRewindResult
} from "../../shared/protocol.js";
import { readDesktopSettings } from "../desktop-settings.js";
import { importRepoModule } from "../paths.js";
import { validatePermissionModeChange } from "../permission-modes.js";
import { mapSessionMessagesToChat } from "./message-mapper.js";
import {
  atomicWriteTextFileSync,
  clearSessionReadRangeCache,
  extractEntryTimestampMs,
  extractProjectionMessagesWithEntryId,
  generateEntryId,
  getReadRangeCached,
  parseSessionJsonlContent,
  parseSessionJsonlFile,
  repairParentChain,
  resolveAuthorizedSessionTarget,
  serializeSessionJsonl,
  setReadRangeCached,
  truncateEntriesAfterIndex,
  truncateEntriesByTimestamp,
  type AuthorizedSessionTarget,
  type ParsedSessionJsonl,
  type SessionEntryRecord,
  type SessionHeaderRecord,
  type SessionProjectionWithEntries,
  type SessionRewindForkContext
} from "./session-jsonl.js";
import type { PiSessionManagerInstance } from "./types.js";

export {
  atomicWriteTextFileSync,
  clearSessionReadRangeCache,
  extractEntryTimestampMs,
  extractProjectionMessagesWithEntryId,
  parseSessionJsonlContent,
  parseSessionJsonlFile,
  repairParentChain,
  resolveAuthorizedSessionTarget,
  truncateEntriesAfterIndex,
  truncateEntriesByTimestamp,
  type AuthorizedSessionTarget,
  type ParsedSessionJsonl,
  type SessionEntryRecord,
  type SessionHeaderRecord,
  type SessionRewindForkContext
};

interface PiSessionManagerWithBranch extends PiSessionManagerInstance {
  getBranch?: (fromId?: string) => Array<Record<string, any>>;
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

  const sessionCwd =
    typeof parsed.header.cwd === "string" && parsed.header.cwd.trim()
      ? parsed.header.cwd.trim()
      : typeof params?.cwd === "string" && params.cwd.trim()
        ? path.resolve(params.cwd)
        : "";
  const keptEntryIds = new Set(
    truncatedEntries
      .map((entry) => entry.id)
      .filter((id): id is string => typeof id === "string" && id.length > 0)
  );
  const removedEntryIds = parsed.entries
    .map((entry) => entry.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0 && !keptEntryIds.has(id));
  let cutoffTimestampMs: number | null = hasBeforeTimestamp ? params.beforeTimestampMs! : null;
  if (cutoffTimestampMs === null) {
    for (let i = truncatedEntries.length - 1; i >= 0; i -= 1) {
      const ts = extractEntryTimestampMs(truncatedEntries[i]);
      if (ts !== null) {
        cutoffTimestampMs = ts;
        break;
      }
    }
  }

  fs.copyFileSync(target.resolvedPath, backupPath);
  const nextContent = serializeSessionJsonl(parsed.header, repairedEntries);
  atomicWriteTextFileSync(target.resolvedPath, nextContent);
  clearSessionReadRangeCache(target.resolvedPath);

  if (sessionCwd && (removedEntryIds.length > 0 || cutoffTimestampMs !== null)) {
    try {
      const memoryMod = await importRepoModule<{
        syncSessionMemoryRewind?: (args: {
          cwd: string;
          sessionId: string;
          cutoffTimestampMs: number | null;
          removedEntryIds: string[];
        }) => unknown;
      }>("packages/memory/index.mjs", ctx.repoRoot);
      await memoryMod.syncSessionMemoryRewind?.({
        cwd: sessionCwd,
        sessionId: parsed.header.id || target.sessionId,
        cutoffTimestampMs,
        removedEntryIds
      });
    } catch {
      // catch-ok: 记忆回滚同步尽力而为，不阻断会话 JSONL 回滚主流程
    }
  }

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
  let forkPointEntryId: string | null = null;
  let forkPointTimestampMs: number | null = hasUpToTimestamp ? params.upToTimestampMs! : null;
  if (repairedEntries.length > 0) {
    const lastSelected = repairedEntries[repairedEntries.length - 1];
    if (typeof lastSelected?.id === "string" && lastSelected.id) {
      forkPointEntryId = lastSelected.id;
    }
    if (forkPointTimestampMs === null) {
      for (let i = repairedEntries.length - 1; i >= 0; i -= 1) {
        const ts = extractEntryTimestampMs(repairedEntries[i]);
        if (ts !== null) {
          forkPointTimestampMs = ts;
          break;
        }
      }
    }
  }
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

  if (sessionCwd && parentSessionId) {
    try {
      const memoryMod = await importRepoModule<{
        syncSessionMemoryFork?: (args: {
          cwd: string;
          parentSessionId: string;
          childSessionId: string;
          forkPointTimestampMs: number | null;
          forkPointEntryId: string | null;
        }) => unknown;
      }>("packages/memory/index.mjs", ctx.repoRoot);
      await memoryMod.syncSessionMemoryFork?.({
        cwd: sessionCwd,
        parentSessionId,
        childSessionId: newSessionId,
        forkPointTimestampMs,
        forkPointEntryId
      });
    } catch {
      // catch-ok: 记忆分叉同步尽力而为，不阻断会话 JSONL 分叉主流程
    }
  }

  ctx.authorizedSessionPaths.add(newPath);
  ctx.sessionFiles.set(newSessionId, newPath);
  const rawInheritedMode =
    ctx.sessionModes.get(parentSessionId) ?? target.inMem?.permissionMode;
  if (rawInheritedMode) {
    let resolvedInheritedMode: PermissionMode =
      rawInheritedMode === "zen" ? "default" : rawInheritedMode;
    if (resolvedInheritedMode !== "default") {
      try {
        const sandboxed = ctx.services ? ctx.services.isSandboxed() : false;
        const reliabilityConfig = ctx.services
          ? (await ctx.services.loadConfigSafe(sessionCwd))?.reliability ?? {}
          : {};
        const modeCheck = await validatePermissionModeChange({
          requestedMode: resolvedInheritedMode,
          currentMode: "default",
          reliabilityConfig,
          sandboxed,
          repoRoot: ctx.repoRoot
        });
        if (!modeCheck.ok) {
          resolvedInheritedMode = "default";
        } else if (resolvedInheritedMode === "bypass") {
          const settings = readDesktopSettings(ctx.settingsFile);
          if (!settings.code.allowBypassInSandbox) {
            resolvedInheritedMode = "default";
          }
        }
      } catch {
        // catch-ok: 分叉会话校验继承权限模式异常时安全降级为 default
        resolvedInheritedMode = "default";
      }
    }
    ctx.sessionModes.set(newSessionId, resolvedInheritedMode);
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
