import type { EquaxisDesktopApi, GitDiffFile, GitDiffHunk, GitDiffLine } from "@shared/protocol";
import type {
  ShadowCheckpointDiffResult,
  ShadowCheckpointListResult,
  ShadowCheckpointMeta,
  ShadowCheckpointRestoreResult
} from "@shared/rpc/domains/git";
import { shouldAutoCollapseDiffFile } from "../../lib/diff-limits";
import { useDesktopStore } from "../../store/useDesktopStore";

/** 因 registry.ts 尚未注册 checkpoint RPC 方法，局部扩展 EquaxisDesktopApi 保证编译期安全 */
export interface CheckpointCapableApi extends EquaxisDesktopApi {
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
    shadowDir?: string;
  }) => Promise<ShadowCheckpointRestoreResult>;
  sessionRewind?: (params: {
    sessionId: string;
    cwd: string;
    beforeTimestampMs: number;
    checkpointId: string;
  }) => Promise<{ ok: boolean }>;
}

/** 执行「仅回滚代码」或「代码+对话同步回滚」动作 */
export async function executeCheckpointRestore(opts: {
  mode: "code_only" | "code_and_chat";
  cwd: string;
  checkpoint: ShadowCheckpointMeta;
  api: CheckpointCapableApi;
  activeSessionId?: string | null;
  refreshGit: (cwd?: string) => Promise<void>;
  refreshFileTree?: (cwd?: string) => Promise<void>;
  onRestoreWithConversation?: (checkpoint: ShadowCheckpointMeta) => Promise<void> | void;
}): Promise<ShadowCheckpointRestoreResult> {
  if (typeof opts.api.checkpointRestore !== "function") {
    throw new Error("checkpointRestore RPC is unavailable");
  }
  const result = await opts.api.checkpointRestore({ cwd: opts.cwd, id: opts.checkpoint.id, dryRun: false });
  await opts.refreshGit(opts.cwd);
  if (typeof opts.refreshFileTree === "function") {
    await opts.refreshFileTree(opts.cwd);
  }
  if (opts.mode === "code_and_chat") {
    if (opts.onRestoreWithConversation) {
      await opts.onRestoreWithConversation(opts.checkpoint);
    } else if (opts.activeSessionId) {
      const cutoffMs = Date.parse(opts.checkpoint.createdAt);
      if (typeof opts.api.sessionRewind === "function" && Number.isFinite(cutoffMs)) {
        await opts.api.sessionRewind({
          sessionId: opts.activeSessionId,
          cwd: opts.cwd,
          beforeTimestampMs: cutoffMs,
          checkpointId: opts.checkpoint.id
        });
      }
      if (Number.isFinite(cutoffMs)) {
        useDesktopStore.setState((state) => {
          const prevList = state.messagesBySession[opts.activeSessionId!] ?? [];
          const trimmed = prevList.filter((msg) => !Number.isFinite(msg.timestamp) || msg.timestamp <= cutoffMs);
          return {
            messagesBySession: { ...state.messagesBySession, [opts.activeSessionId!]: trimmed }
          };
        });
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
export type FileListPosition = "auto" | "left" | "right";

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
  if (fileListPos === "auto") return isZh ? "自动" : "Automatic";
  if (fileListPos === "left") return isZh ? "左侧" : "Left";
  return isZh ? "右侧" : "Right";
}
