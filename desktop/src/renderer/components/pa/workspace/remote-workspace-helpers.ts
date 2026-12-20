import {
  PERMISSION_MODES,
  type ApprovalItem,
  type PaNodeApprovalSnapshot,
  type PaNodeProject,
  type PaRemoteModelDescriptor,
  type PaWarmPoolStatus
} from "@shared/protocol";
import { selectByLocale, type Locale } from "../../../lib/i18n";
import { normalizeClientPath } from "../../../store/slices/types";

export const APPROVAL_DEBOUNCE_WINDOW_MS = 6_000;
export const DEFAULT_REMOTE_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high"] as const;

export interface RemoteSelectOption {
  value: string;
  label: string;
  description?: string;
}

export function extractBasename(rawPath: string): string {
  const clean = rawPath.trim().replace(/[\\/]+$/, "");
  if (!clean) return "";
  const parts = clean.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? clean;
}

export function formatMessageTime(ts: number): string {
  if (!ts || !Number.isFinite(ts)) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function toApprovalItem(item: PaNodeApprovalSnapshot): ApprovalItem {
  return {
    id: item.id,
    sessionId: item.sessionId,
    cwd: item.cwd,
    toolName: item.toolName,
    risk: item.risk,
    summary: item.summary,
    createdAt: item.createdAt,
    status: "pending",
    ...(item.interactionKind ? { interactionKind: item.interactionKind } : {}),
    ...(item.dialogMethod ? { dialogMethod: item.dialogMethod } : {}),
    ...(item.options ? { options: item.options } : {}),
    ...(item.placeholder ? { placeholder: item.placeholder } : {}),
    ...(item.reason ? { reason: item.reason } : {}),
    ...(item.timeoutMs !== undefined ? { timeoutMs: item.timeoutMs } : {})
  };
}

export function isWarmPoolReadyForCwd(
  warmPool: PaWarmPoolStatus | undefined,
  activeCwd: string
): boolean {
  return Boolean(
    warmPool?.ready &&
      (!warmPool.cwd ||
        !activeCwd ||
        normalizeClientPath(warmPool.cwd) === normalizeClientPath(activeCwd))
  );
}

export function collectVisibleApprovals(params: {
  isOnline: boolean;
  pendingApprovals?: PaNodeApprovalSnapshot[];
  liveApprovals?: Record<string, PaNodeApprovalSnapshot>;
  recentlyResolvedApprovals: Record<string, number>;
  activeSessionId: string;
  nowMs?: number;
}): PaNodeApprovalSnapshot[] {
  if (!params.isOnline) return [];
  const nowMs = params.nowMs ?? Date.now();
  const map = new Map<string, PaNodeApprovalSnapshot>();
  const addIfVisible = (item: PaNodeApprovalSnapshot) => {
    const resolvedAt = params.recentlyResolvedApprovals[item.id];
    if (resolvedAt && nowMs - resolvedAt <= APPROVAL_DEBOUNCE_WINDOW_MS) return;
    if (!map.has(item.id)) map.set(item.id, item);
  };
  for (const item of params.pendingApprovals ?? []) addIfVisible(item);
  for (const item of Object.values(params.liveApprovals ?? {})) addIfVisible(item);

  const all = [...map.values()];
  if (!params.activeSessionId) return all;
  const forActive = all.filter((a) => !a.sessionId || a.sessionId === params.activeSessionId);
  return forActive.length > 0 ? forActive : all;
}

export function parseRemoteModelSelectionKey(
  nextKey: string
): { provider: string; modelId: string } | null {
  if (!nextKey || nextKey === "__default__") return null;
  const idx = nextKey.indexOf("::");
  if (idx <= 0) return null;
  const provider = nextKey.slice(0, idx);
  const modelId = nextKey.slice(idx + 2);
  if (!modelId) return null;
  return { provider, modelId };
}

export function buildRemoteProjectOptions(projects: PaNodeProject[]): RemoteSelectOption[] {
  return projects.map((p) => ({
    value: p.path,
    label: p.name || extractBasename(p.path) || p.path,
    description: p.path
  }));
}

export function buildRemoteModeOptions(locale: Locale): RemoteSelectOption[] {
  return PERMISSION_MODES.map((m) => ({
    value: m.id,
    label: selectByLocale(locale, m.labelZh, m.label)
  }));
}

export function buildRemoteModelOptions(
  models: PaRemoteModelDescriptor[],
  defaultLabel: string
): RemoteSelectOption[] {
  return [
    { value: "__default__", label: defaultLabel },
    ...models.map((m) => ({
      value: `${m.provider}::${m.id}`,
      label: m.name || m.id,
      description: m.provider
    }))
  ];
}

export function buildRemoteThinkingOptions(thinkingLevels?: string[]): RemoteSelectOption[] {
  const levels = thinkingLevels?.length ? thinkingLevels : DEFAULT_REMOTE_THINKING_LEVELS;
  return levels.map((lv) => ({ value: lv, label: lv }));
}

export function resolveRemoteDiffStatusClass(status: string): string {
  if (status.includes("D")) {
    return "bg-[var(--status-danger-soft)] text-[var(--status-danger)]";
  }
  if (status.includes("A") || status === "??") {
    return "bg-[var(--status-ok-soft)] text-[var(--status-ok)]";
  }
  return "bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
}

export function resolveRemoteDiffLineClass(line: string): string {
  if (line.startsWith("+") && !line.startsWith("+++")) {
    return "bg-[var(--diff-add-bg)] text-[var(--diff-add-text)]";
  }
  if (line.startsWith("-") && !line.startsWith("---")) {
    return "bg-[var(--diff-del-bg)] text-[var(--diff-del-text)]";
  }
  if (line.startsWith("@@")) {
    return "bg-[var(--accent-soft)]/50 text-[var(--accent-primary)]";
  }
  return "text-[var(--text-secondary)]";
}
