import { mergeTreeChildren } from "../../components/files/EditorSelectionActions";
import { getDesktopClient } from "../../lib/client";
import { sanitizeUserFacingError } from "../../lib/sanitize-notice";
import { emptyFilesState, makePaDiffKey } from "./pa-slice-helpers";
import type { DesktopStoreState, PaRemoteFilesState } from "./types";

export interface PaFilesRuntimeContext {
  set: (
    partial:
      | Partial<DesktopStoreState>
      | ((state: DesktopStoreState) => Partial<DesktopStoreState>)
  ) => void;
  get: () => DesktopStoreState;
}

const filesEpochByKey = new WeakMap<() => DesktopStoreState, Map<string, number>>();
const dirExpandEpochByKey = new WeakMap<() => DesktopStoreState, Map<string, number>>();
const fileOpenEpochByKey = new WeakMap<() => DesktopStoreState, Map<string, number>>();

function getEpochMap(
  storeMap: WeakMap<() => DesktopStoreState, Map<string, number>>,
  get: () => DesktopStoreState
): Map<string, number> {
  let map = storeMap.get(get);
  if (!map) {
    map = new Map<string, number>();
    storeMap.set(get, map);
  }
  return map;
}

export function resolveRemoteFilesCwd(
  state: DesktopStoreState,
  nodeId: string,
  explicitCwd?: string
): string {
  if (typeof explicitCwd === "string" && explicitCwd.trim()) return explicitCwd.trim();
  const selected = state.paSelectedProjectByNode[nodeId];
  if (selected) return selected;
  const activeSession = state.paActiveSessionByNode[nodeId];
  if (activeSession?.cwd) return activeSession.cwd;
  const node = state.paState?.fleet.nodes.find((n) => n.nodeId === nodeId);
  return node?.projects?.[0]?.path ?? "";
}

/** 拉取远程工作区目录树（`dirPath` 非空时仅懒展开并合并对应子目录） */
export async function paLoadRemoteFilesOp(
  ctx: PaFilesRuntimeContext,
  nodeId: string,
  cwd?: string,
  dirPath?: string
): Promise<void> {
  const { set, get } = ctx;
  const api = getDesktopClient();
  if (typeof api.paRemoteListFiles !== "function" || !nodeId || nodeId === "local") return;

  const effectiveCwd = resolveRemoteFilesCwd(get(), nodeId, cwd);
  const key = makePaDiffKey(nodeId, effectiveCwd);
  const cleanDir = String(dirPath ?? "").trim();

  if (!cleanDir) {
    const epochs = getEpochMap(filesEpochByKey, get);
    const epoch = (epochs.get(key) ?? 0) + 1;
    epochs.set(key, epoch);

    set((state) => {
      const prev = state.paFilesByKey[key] ?? emptyFilesState();
      return {
        paFilesByKey: {
          ...state.paFilesByKey,
          [key]: { ...prev, loading: true, error: null }
        }
      };
    });

    try {
      const res = await api.paRemoteListFiles({
        nodeId,
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        maxDepth: 2
      });
      if (getEpochMap(filesEpochByKey, get).get(key) !== epoch) return;
      set((state) => {
        const prev = state.paFilesByKey[key] ?? emptyFilesState();
        return {
          paFilesByKey: {
            ...state.paFilesByKey,
            [key]: {
              ...prev,
              root: res.root ?? effectiveCwd,
              nodes: res.ok ? res.nodes : prev.nodes,
              truncated: Boolean(res.truncated),
              loading: false,
              error: res.ok ? null : res.error ?? "Failed to load remote file tree"
            }
          }
        };
      });
    } catch (err) {
      if (getEpochMap(filesEpochByKey, get).get(key) !== epoch) return;
      const msg = sanitizeUserFacingError(err);
      set((state) => {
        const prev = state.paFilesByKey[key] ?? emptyFilesState();
        return {
          paFilesByKey: {
            ...state.paFilesByKey,
            [key]: { ...prev, loading: false, error: msg }
          }
        };
      });
    }
    return;
  }

  const rootEpoch = getEpochMap(filesEpochByKey, get).get(key) ?? 0;
  const expandKey = `${key}::${cleanDir}`;
  const expandEpochs = getEpochMap(dirExpandEpochByKey, get);
  const expandEpoch = (expandEpochs.get(expandKey) ?? 0) + 1;
  expandEpochs.set(expandKey, expandEpoch);
  const isStale = () =>
    (getEpochMap(filesEpochByKey, get).get(key) ?? 0) !== rootEpoch ||
    getEpochMap(dirExpandEpochByKey, get).get(expandKey) !== expandEpoch;

  try {
    const res = await api.paRemoteListFiles({
      nodeId,
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      dirPath: cleanDir,
      maxDepth: 2
    });
    if (isStale() || !res.ok) return;
    set((state) => {
      const prev: PaRemoteFilesState = state.paFilesByKey[key] ?? emptyFilesState();
      return {
        paFilesByKey: {
          ...state.paFilesByKey,
          [key]: {
            ...prev,
            nodes: mergeTreeChildren(prev.nodes, cleanDir, res.nodes)
          }
        }
      };
    });
  } catch (err) {
    if (isStale()) return;
    const msg = sanitizeUserFacingError(err);
    set((state) => {
      const prev = state.paFilesByKey[key] ?? emptyFilesState();
      return {
        paFilesByKey: {
          ...state.paFilesByKey,
          [key]: { ...prev, error: msg }
        }
      };
    });
  }
}

/** 打开并预加载远程工作区单个文件（代码/Markdown/SVG/CSV/图片/PDF），同步打开右侧预览抽屉 */
export async function paOpenRemoteFileOp(
  ctx: PaFilesRuntimeContext,
  nodeId: string,
  filePath: string,
  opts?: { cwd?: string; line?: number }
): Promise<void> {
  const { set, get } = ctx;
  const api = getDesktopClient();
  const cleanFile = String(filePath ?? "").trim();
  if (!cleanFile || !nodeId || nodeId === "local" || typeof api.paRemoteReadFile !== "function") {
    return;
  }

  const effectiveCwd = resolveRemoteFilesCwd(get(), nodeId, opts?.cwd);
  const key = makePaDiffKey(nodeId, effectiveCwd);
  const targetLine =
    typeof opts?.line === "number" && Number.isFinite(opts.line) && opts.line > 0
      ? Math.floor(opts.line)
      : null;

  const epochs = getEpochMap(fileOpenEpochByKey, get);
  const epoch = (epochs.get(key) ?? 0) + 1;
  epochs.set(key, epoch);

  const curEntry = get().paFilesByKey[key];
  const shouldLoadTree = !curEntry || (curEntry.nodes.length === 0 && !curEntry.loading);

  set((state) => {
    const prev = state.paFilesByKey[key] ?? emptyFilesState();
    return {
      paFilesOpen: true,
      paDiffOpen: false,
      paFilesByKey: {
        ...state.paFilesByKey,
        [key]: {
          ...prev,
          selectedPath: cleanFile,
          targetLine,
          loadingFile: true,
          fileError: null
        }
      }
    };
  });

  if (shouldLoadTree) {
    void paLoadRemoteFilesOp(ctx, nodeId, effectiveCwd);
  }

  try {
    const res = await api.paRemoteReadFile({
      nodeId,
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      filePath: cleanFile
    });
    if (getEpochMap(fileOpenEpochByKey, get).get(key) !== epoch) return;

    if (!res.ok || !res.file) {
      set((state) => {
        const prev = state.paFilesByKey[key] ?? emptyFilesState();
        return {
          paFilesByKey: {
            ...state.paFilesByKey,
            [key]: {
              ...prev,
              loadingFile: false,
              fileError: res.error ?? "Failed to read remote file"
            }
          }
        };
      });
      return;
    }

    const loaded = res.file;
    const resolvedRel = loaded.relPath || cleanFile;
    set((state) => {
      const prev = state.paFilesByKey[key] ?? emptyFilesState();
      return {
        paFilesByKey: {
          ...state.paFilesByKey,
          [key]: {
            ...prev,
            selectedPath: resolvedRel,
            loadingFile: false,
            fileError: null,
            filesByPath: {
              ...prev.filesByPath,
              [resolvedRel]: loaded,
              ...(cleanFile !== resolvedRel ? { [cleanFile]: loaded } : {})
            }
          }
        }
      };
    });
  } catch (err) {
    if (getEpochMap(fileOpenEpochByKey, get).get(key) !== epoch) return;
    const msg = sanitizeUserFacingError(err);
    set((state) => {
      const prev = state.paFilesByKey[key] ?? emptyFilesState();
      return {
        paFilesByKey: {
          ...state.paFilesByKey,
          [key]: {
            ...prev,
            loadingFile: false,
            fileError: msg
          }
        }
      };
    });
  }
}
