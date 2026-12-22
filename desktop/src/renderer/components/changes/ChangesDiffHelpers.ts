import type {
  ChatMessage,
  GitDiffFile,
  GitDiffHunk,
  GitDiffLine,
  GitDiffResult,
  GitStatusResult,
  SessionRewindParams,
  SessionRewindResult
} from "@shared/protocol";
import type {
  ShadowCheckpointDiffResult,
  ShadowCheckpointListResult,
  ShadowCheckpointMeta,
  ShadowCheckpointRestoreResult
} from "@shared/rpc/domains/git";
import { getDesktopClient } from "../../lib/client";
import { shouldAutoCollapseDiffFile } from "../../lib/diff-limits";
import { translate, type Locale } from "../../lib/i18n";
import { commitSessionCacheUpdate, pickPrunedExtraCaches } from "../../store/slices/session-cache-helpers";
import { useDesktopStore } from "../../store/useDesktopStore";

/** 回滚模式：仅回滚工作区代码，或代码与对话历史同步回滚 */
export type CheckpointRestoreMode = "code_only" | "code_and_chat";

/** 回滚二次确认前基于 dryRun 预览计算的影响摘要 */
export interface CheckpointRestorePreview {
  mode: CheckpointRestoreMode;
  checkpoint: ShadowCheckpointMeta;
  dryRunResult: ShadowCheckpointRestoreResult;
  removedMessagesCount: number;
  removedTurnsCount: number;
}

/** Shadow Checkpoint 客户端最小契约接口（兼容完整 EquaxisDesktopApi 与单测精简 Mock） */
export interface CheckpointCapableApi {
  checkpointList?: (params: { cwd: string; shadowDir?: string; limit?: number }) => Promise<ShadowCheckpointListResult>;
  checkpointDiff?: (params: {
    cwd: string;
    from: string;
    to?: string;
    shadowDir?: string;
    maxDiffBytes?: number;
  }) => Promise<ShadowCheckpointDiffResult>;
  checkpointRestore?: (params: {
    cwd: string;
    id: string;
    dryRun?: boolean;
    previewHash?: string;
    shadowDir?: string;
  }) => Promise<ShadowCheckpointRestoreResult>;
  sessionRewind?(params: SessionRewindParams): Promise<SessionRewindResult | { ok: boolean }>;
}

function isSessionRewindResult(
  value: SessionRewindResult | { ok: boolean } | null | undefined
): value is SessionRewindResult {
  return Boolean(
    value &&
      typeof value === "object" &&
      "detail" in value &&
      value.detail &&
      Array.isArray(value.detail.messages)
  );
}

/** 将会话回滚结果同步写入桌面端 Store（优先使用后端持久化权威消息与会话元数据，缺失时退回时间戳过滤） */
export function applySessionRewindResultToStore(
  sessionId: string,
  rewindRes: SessionRewindResult | { ok: boolean } | null | undefined,
  cutoffMs: number,
  syncSessionStore?: (result: SessionRewindResult) => void
): void {
  if (isSessionRewindResult(rewindRes)) {
    useDesktopStore.setState((state) => {
      const nextSessions = rewindRes.detail.session
        ? state.sessions.map((item) =>
            item.id === sessionId
              ? {
                  ...item,
                  messageCount: rewindRes.detail.session.messageCount,
                  updatedAt: rewindRes.detail.session.updatedAt
                }
              : item
          )
        : state.sessions;
      const cache = commitSessionCacheUpdate({
        state,
        sessionId,
        messages: rewindRes.detail.messages,
        preserveNonEmptyMemory: false,
        windowMode: "replace",
        touch: true,
        prune: true,
        sessions: nextSessions
      });
      return {
        messagesBySession: cache.messagesBySession,
        sessionAccessOrder: cache.sessionAccessOrder,
        messageWindowBySession: cache.messageWindowBySession,
        ...pickPrunedExtraCaches(cache),
        sessions: nextSessions
      };
    });
    syncSessionStore?.(rewindRes);
    return;
  }

  if (Number.isFinite(cutoffMs)) {
    useDesktopStore.setState((state) => {
      const prevList = state.messagesBySession[sessionId] ?? [];
      const trimmed = prevList.filter((msg) => !Number.isFinite(msg.timestamp) || msg.timestamp <= cutoffMs);
      const cache = commitSessionCacheUpdate({
        state,
        sessionId,
        messages: trimmed,
        preserveNonEmptyMemory: false,
        windowMode: "replace",
        touch: true,
        prune: true
      });
      return {
        messagesBySession: cache.messagesBySession,
        sessionAccessOrder: cache.sessionAccessOrder,
        messageWindowBySession: cache.messageWindowBySession,
        ...pickPrunedExtraCaches(cache)
      };
    });
  }
}

/** 执行 dryRun 预演并计算待恢复/删除文件与将被回退的对话轮次 */
export async function previewCheckpointRestoreImpact(opts: {
  mode: CheckpointRestoreMode;
  cwd: string;
  checkpoint: ShadowCheckpointMeta;
  api: CheckpointCapableApi;
  sessionMessages?: readonly ChatMessage[];
}): Promise<CheckpointRestorePreview> {
  if (typeof opts.api.checkpointRestore !== "function") {
    throw new Error("checkpointRestore RPC is unavailable");
  }
  const dryRunResult = await opts.api.checkpointRestore({
    cwd: opts.cwd,
    id: opts.checkpoint.id,
    dryRun: true
  });

  let removedMessagesCount = 0;
  let removedTurnsCount = 0;
  const cutoffMs = Date.parse(opts.checkpoint.createdAt);
  if (opts.mode === "code_and_chat" && Array.isArray(opts.sessionMessages) && Number.isFinite(cutoffMs)) {
    for (const msg of opts.sessionMessages) {
      if (Number.isFinite(msg.timestamp) && msg.timestamp > cutoffMs) {
        removedMessagesCount += 1;
        if (msg.role === "user") {
          removedTurnsCount += 1;
        }
      }
    }
  }

  return {
    mode: opts.mode,
    checkpoint: opts.checkpoint,
    dryRunResult,
    removedMessagesCount,
    removedTurnsCount
  };
}

/** 回滚工作区后，若当前存在打开的预览文件则静默重读并刷新内容 */
export async function refreshPreviewFileAfterRestore(targetCwd?: string): Promise<void> {
  const state = useDesktopStore.getState();
  const relPath = state.previewFile?.relPath;
  const cwd = targetCwd ?? state.cwd;
  if (!cwd || !relPath) return;
  try {
    const refreshed = await getDesktopClient().fsRead({ root: cwd, relPath, maxBytes: 512 * 1024 });
    const latest = useDesktopStore.getState();
    if (latest.cwd !== cwd || latest.previewFile?.relPath !== relPath) return;
    useDesktopStore.setState((cur) => {
      if (cur.editorDirty[refreshed.relPath]) {
        return { previewFile: refreshed };
      }
      const nextHashes = { ...(cur.editorBaseHashes ?? {}) };
      if (refreshed.contentHash) nextHashes[refreshed.relPath] = refreshed.contentHash;
      else delete nextHashes[refreshed.relPath];
      const nextConflicts = { ...(cur.editorConflicts ?? {}) };
      delete nextConflicts[refreshed.relPath];
      return {
        previewFile: refreshed,
        editorDrafts: { ...cur.editorDrafts, [refreshed.relPath]: refreshed.content },
        editorBaseHashes: nextHashes,
        editorConflicts: nextConflicts
      };
    });
  } catch {
    // catch-ok: 回滚后预览文件可能已被删除或暂不可读，静默忽略以避免阻断回滚收尾流程
  }
}

/** 执行「仅回滚代码」或「代码+对话同步回滚」动作 */
export async function executeCheckpointRestore(opts: {
  mode: CheckpointRestoreMode;
  cwd: string;
  checkpoint: ShadowCheckpointMeta;
  previewHash?: string;
  api: CheckpointCapableApi;
  activeSessionId?: string | null;
  activeSessionPath?: string | null;
  refreshGit: (cwd?: string) => Promise<void>;
  refreshFileTree?: (cwd?: string) => Promise<void>;
  onRestoreWithConversation?: (checkpoint: ShadowCheckpointMeta) => Promise<void> | void;
  syncSessionStore?: (result: SessionRewindResult) => void;
}): Promise<ShadowCheckpointRestoreResult> {
  if (typeof opts.api.checkpointRestore !== "function") {
    throw new Error("checkpointRestore RPC is unavailable");
  }
  const result = await opts.api.checkpointRestore({
    cwd: opts.cwd, id: opts.checkpoint.id, dryRun: false,
    ...(opts.previewHash ? { previewHash: opts.previewHash } : {})
  });
  await opts.refreshGit(opts.cwd);
  if (typeof opts.refreshFileTree === "function") {
    await opts.refreshFileTree(opts.cwd);
  }
  if (opts.mode === "code_and_chat") {
    if (opts.onRestoreWithConversation) {
      await opts.onRestoreWithConversation(opts.checkpoint);
    } else if (opts.activeSessionId) {
      const cutoffMs = Date.parse(opts.checkpoint.createdAt);
      if (Number.isFinite(cutoffMs)) {
        const rewindRes =
          typeof opts.api.sessionRewind === "function"
            ? await opts.api.sessionRewind({
                sessionId: opts.activeSessionId,
                sessionPath: opts.activeSessionPath ?? undefined,
                cwd: opts.cwd,
                beforeTimestampMs: cutoffMs,
                checkpointId: opts.checkpoint.id
              })
            : null;
        applySessionRewindResultToStore(opts.activeSessionId, rewindRes, cutoffMs, opts.syncSessionStore);
      }
    }
  }
  return result;
}

/** 格式化影子快照时间标签 */
export function formatCheckpointTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso.slice(0, 19);
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

export type DiffLayoutMode = "unified" | "split";
export type DiffScopeMode = "unstaged" | "staged";
export type FileListPosition = "auto" | "left" | "right";

/** 按当前作用域（未暂存 / 已暂存）解析应展示的权威 Diff 快照（staged 视图在权威结果返回前返回空列表并标记 pending，绝不以混合 HEAD..worktree 冒充已暂存变更） */
export function resolveActiveScopedDiff(params: {
  cwd: string;
  diffScope: DiffScopeMode;
  gitDiff: GitDiffResult | null;
  gitStatus: GitStatusResult | null;
  scopedDiff: { cwd: string; scope: DiffScopeMode; result: GitDiffResult } | null;
  scopeLoading?: boolean;
}): { activeDiff: GitDiffResult | null; hasMatchingScopedDiff: boolean; pending: boolean } {
  const { cwd, diffScope, gitDiff, gitStatus, scopedDiff, scopeLoading } = params;
  const hasMatchingScopedDiff = Boolean(
    scopedDiff && scopedDiff.cwd === cwd && scopedDiff.scope === diffScope
  );
  if (hasMatchingScopedDiff && scopedDiff) {
    return { activeDiff: scopedDiff.result, hasMatchingScopedDiff: true, pending: false };
  }
  if (!gitDiff) {
    return {
      activeDiff: null,
      hasMatchingScopedDiff: false,
      pending: Boolean(scopeLoading)
    };
  }
  const hasStagedFiles = (gitStatus?.files ?? []).some((f) => f.staged);
  if (diffScope === "staged") {
    const pending = scopeLoading !== undefined ? Boolean(scopeLoading) : hasStagedFiles;
    return {
      hasMatchingScopedDiff: false,
      pending,
      activeDiff: {
        ...gitDiff,
        files: [],
        added: 0,
        removed: 0
      }
    };
  }
  const pending = Boolean(scopeLoading || hasStagedFiles);
  return {
    activeDiff: pending
      ? {
          ...gitDiff,
          files: [],
          added: 0,
          removed: 0
        }
      : gitDiff,
    hasMatchingScopedDiff: false,
    pending
  };
}

export interface SplitRow {
  left: GitDiffLine | null;
  right: GitDiffLine | null;
}

export interface ActiveDraft {
  filePath: string;
  side: "old" | "new";
  line: number;
  codeSnippet: string;
}

export type ProcessedDiffHunk = GitDiffHunk & { rawHunkIndex: number };
export type ProcessedDiffFile = Omit<GitDiffFile, "hunks"> & { hunks: ProcessedDiffHunk[] };

/** 将统一 Diff 行序列对齐拆分为左右并排对比行 */
export function buildSplitRows(lines: GitDiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.type === "context") {
      rows.push({ left: line, right: line });
      i += 1;
      continue;
    }

    const dels: GitDiffLine[] = [];
    const adds: GitDiffLine[] = [];
    while (i < lines.length && lines[i].type === "del") {
      dels.push(lines[i]);
      i += 1;
    }
    while (i < lines.length && lines[i].type === "add") {
      adds.push(lines[i]);
      i += 1;
    }

    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k += 1) {
      rows.push({
        left: dels[k] ?? null,
        right: adds[k] ?? null
      });
    }
  }
  return rows;
}

/** 结合关键字与空白过滤条件预处理 Diff 文件与 Hunk 索引 */
export function filterProcessedDiffFiles(
  rawFiles: readonly GitDiffFile[],
  findQuery: string,
  hideWhitespace: boolean
): ProcessedDiffFile[] {
  const q = findQuery.trim().toLowerCase();
  return rawFiles
    .map((file) => {
      const hunks: ProcessedDiffHunk[] = file.hunks
        .map((hunk, rawHunkIndex) => {
          const filteredLines = hunk.lines.filter((line) => {
            if (hideWhitespace && line.type !== "context" && line.content.trim() === "") {
              return false;
            }
            return true;
          });
          return { ...hunk, rawHunkIndex, lines: filteredLines };
        })
        .filter((hunk) => {
          if (!q) return hunk.lines.length > 0 || file.binary;
          if (file.path.toLowerCase().includes(q)) return true;
          return hunk.lines.some((l) => l.content.toLowerCase().includes(q));
        });
      return { ...file, hunks };
    })
    .filter((file) => {
      if (!q) return true;
      return file.path.toLowerCase().includes(q) || file.hunks.length > 0;
    });
}

/** 收集初始化时需要自动折叠的大 Diff 文件映射 */
export function collectInitialCollapsedFiles(files: readonly GitDiffFile[]): Record<string, boolean> {
  const initial: Record<string, boolean> = {};
  for (const file of files) {
    if (shouldAutoCollapseDiffFile(file)) {
      initial[file.path] = true;
    }
  }
  return initial;
}

/** 按当前窗格宽度计算文件侧栏实际停靠位置 */
export function resolveEffectiveFileListPosition(
  fileListPos: FileListPosition,
  paneWidth: number
): "left" | "right" | "top" {
  if (fileListPos === "right") return "right";
  if (fileListPos === "left") return "left";
  return paneWidth >= 560 ? "left" : "top";
}

/** 格式化文件列表位置标签文本 */
export function formatFileListPosLabel(fileListPos: FileListPosition, isZh: boolean): string {
  let locale: Locale = "en";
  if (isZh) locale = "zh";
  if (fileListPos === "auto") return translate(locale, "vm.diffHelper.posAuto");
  if (fileListPos === "left") return translate(locale, "vm.diffHelper.posLeft");
  return translate(locale, "vm.diffHelper.posRight");
}

/** 提取 Diff 文件中首个新增行或首个 Hunk 起始行，用于外部 IDE 精准跳转 */
export function resolveFirstDiffFileLine(file: Pick<GitDiffFile, "hunks">): number | undefined {
  const firstHunk = file.hunks?.[0];
  if (!firstHunk) return undefined;
  return firstHunk.lines.find((line) => line.type === "add" && line.newLine)?.newLine ?? firstHunk.newStart ?? undefined;
}

/** 从 gitStatus 中收集未跟踪文件（untracked）的规范化路径集合 */
export function collectUntrackedPathSet(gitStatus: GitStatusResult | null | undefined): Set<string> {
  const set = new Set<string>();
  if (!gitStatus?.files) return set;
  for (const item of gitStatus.files) {
    if (item.status === "untracked" && item.path) {
      set.add(item.path.replace(/\\/g, "/"));
    }
  }
  return set;
}

/** 仅统计已跟踪文件（排除未跟踪新建/未忽略文件）的增删行数，避免未忽略产物虚高撑爆统计 */
export function summarizeTrackedDiff(
  gitDiff: GitDiffResult | null | undefined,
  gitStatus: GitStatusResult | null | undefined
): { added: number; removed: number; trackedFilesCount: number; untrackedFilesCount: number } {
  const untracked = collectUntrackedPathSet(gitStatus);
  if (gitDiff?.files) {
    let added = 0;
    let removed = 0;
    let trackedFilesCount = 0;
    let untrackedFilesCount = 0;
    for (const file of gitDiff.files) {
      if (untracked.has(file.path.replace(/\\/g, "/"))) {
        untrackedFilesCount += 1;
      } else {
        trackedFilesCount += 1;
        added += file.added;
        removed += file.removed;
      }
    }
    return { added, removed, trackedFilesCount, untrackedFilesCount };
  }
  if (gitStatus?.files) {
    let added = 0;
    let removed = 0;
    let trackedFilesCount = 0;
    let untrackedFilesCount = 0;
    for (const file of gitStatus.files) {
      if (file.status === "untracked") {
        untrackedFilesCount += 1;
      } else {
        trackedFilesCount += 1;
        added += file.added;
        removed += file.removed;
      }
    }
    return { added, removed, trackedFilesCount, untrackedFilesCount };
  }
  return { added: 0, removed: 0, trackedFilesCount: 0, untrackedFilesCount: 0 };
}
