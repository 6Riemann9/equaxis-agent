import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ScheduledRunHistoryResult, ScheduledTaskItem } from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { useT } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";
import {
  buildToggleEnabledPayload,
  countEnabledScheduledTasks,
  createEditTaskDraft,
  createEmptyTaskDraft,
  filterScheduledTasks,
  validateAndBuildUpsertPayload,
  type ScheduledTaskFilter,
  type ScheduledTaskFormDraft
} from "./scheduled-tasks-helpers";

/** 定时任务视图状态、CRUD 动作与运行历史异步拉取控制器 */
export function useScheduledTasksController() {
  const locale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const recentWorkspaces = useDesktopStore((s) => s.recentWorkspaces);
  const scheduledTasks = useDesktopStore((s) => s.scheduledTasks);

  const refreshScheduled = useDesktopStore((s) => s.refreshScheduled);
  const upsertScheduledTask = useDesktopStore((s) => s.upsertScheduledTask);
  const deleteScheduledTask = useDesktopStore((s) => s.deleteScheduledTask);
  const runScheduledNow = useDesktopStore((s) => s.runScheduledNow);
  const t = useT(locale);

  const [formOpen, setFormOpen] = useState(false);
  const [draft, setDraft] = useState<ScheduledTaskFormDraft>(() => createEmptyTaskDraft(cwd));

  const [filter, setFilter] = useState<ScheduledTaskFilter>("all");
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [expandedHistoryIds, setExpandedHistoryIds] = useState<Record<string, boolean>>({});
  const [historyByTaskId, setHistoryByTaskId] = useState<
    Record<string, ScheduledRunHistoryResult | undefined>
  >({});
  const [historyLoadingIds, setHistoryLoadingIds] = useState<Record<string, boolean>>({});
  const [historyErrors, setHistoryErrors] = useState<Record<string, string | undefined>>({});
  const [expandedPatchRunIds, setExpandedPatchRunIds] = useState<Record<string, boolean>>({});

  const mountedRef = useRef(true);
  const historyReqSeqRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (cwd) {
      setDraft((prev) => (prev.targetCwd ? prev : { ...prev, targetCwd: cwd }));
      void refreshScheduled(cwd);
    }
  }, [cwd, refreshScheduled]);

  const updateDraft = useCallback(
    (patch: Partial<ScheduledTaskFormDraft>) => {
      setDraft((prev) => ({ ...prev, ...patch }));
    },
    []
  );

  const resetForm = useCallback(() => {
    setDraft(createEmptyTaskDraft(cwd));
    setErrorMsg(null);
  }, [cwd]);

  const openNewForm = useCallback(() => {
    resetForm();
    setFormOpen(true);
  }, [resetForm]);

  const closeForm = useCallback(() => {
    resetForm();
    setFormOpen(false);
  }, [resetForm]);

  const openEditForm = useCallback(
    (task: ScheduledTaskItem) => {
      setDraft(createEditTaskDraft(task, cwd));
      setErrorMsg(null);
      setFormOpen(true);
    },
    [cwd]
  );

  const handleToggleNewForm = useCallback(() => {
    if (formOpen && !draft.editingId) {
      setFormOpen(false);
    } else {
      openNewForm();
    }
  }, [formOpen, draft.editingId, openNewForm]);

  const loadTaskHistory = useCallback(
    async (task: ScheduledTaskItem) => {
      const taskCwd = task.cwd?.trim() || cwd;
      if (!taskCwd) return;
      const reqSeq = (historyReqSeqRef.current.get(task.id) ?? 0) + 1;
      historyReqSeqRef.current.set(task.id, reqSeq);
      setHistoryLoadingIds((prev) => ({ ...prev, [task.id]: true }));
      setHistoryErrors((prev) => ({ ...prev, [task.id]: undefined }));
      try {
        const result = await getDesktopClient().scheduledRunHistory({
          cwd: taskCwd,
          taskId: task.id,
          limit: 20
        });
        if (!mountedRef.current || historyReqSeqRef.current.get(task.id) !== reqSeq) return;
        setHistoryByTaskId((prev) => ({ ...prev, [task.id]: result }));
      } catch (err) {
        if (!mountedRef.current || historyReqSeqRef.current.get(task.id) !== reqSeq) return;
        setHistoryErrors((prev) => ({
          ...prev,
          [task.id]: err instanceof Error ? err.message : String(err)
        }));
      } finally {
        if (mountedRef.current && historyReqSeqRef.current.get(task.id) === reqSeq) {
          setHistoryLoadingIds((prev) => ({ ...prev, [task.id]: false }));
        }
      }
    },
    [cwd]
  );

  const toggleHistoryPanel = useCallback(
    (task: ScheduledTaskItem) => {
      const nextOpen = !expandedHistoryIds[task.id];
      setExpandedHistoryIds((prev) => ({ ...prev, [task.id]: nextOpen }));
      if (nextOpen) {
        void loadTaskHistory(task);
      }
    },
    [expandedHistoryIds, loadTaskHistory]
  );

  const togglePatchRun = useCallback((runId: string) => {
    setExpandedPatchRunIds((prev) => ({
      ...prev,
      [runId]: !prev[runId]
    }));
  }, []);

  const handlePickDirectory = useCallback(async () => {
    try {
      const picked = await getDesktopClient().pickDirectory();
      if (picked && mountedRef.current) {
        setDraft((prev) => ({ ...prev, targetCwd: picked }));
      }
    } catch {
      // catch-ok: 用户取消目录选择对话框或探测异常时保留原路径
    }
  }, []);

  const handleSave = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      const existing = draft.editingId
        ? scheduledTasks.find((task) => task.id === draft.editingId)
        : undefined;
      const validated = validateAndBuildUpsertPayload(draft, cwd, existing);
      if (!validated.ok) {
        setErrorMsg(t(validated.errorKey));
        return;
      }

      setSaving(true);
      setErrorMsg(null);
      try {
        await upsertScheduledTask(validated.payload);
        if (!mountedRef.current) return;
        resetForm();
        setFormOpen(false);
      } catch (err) {
        if (!mountedRef.current) return;
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        if (mountedRef.current) {
          setSaving(false);
        }
      }
    },
    [draft, scheduledTasks, cwd, t, upsertScheduledTask, resetForm]
  );

  const handleToggleEnabled = useCallback(
    async (task: ScheduledTaskItem) => {
      if (busyId) return;
      setBusyId(task.id);
      setErrorMsg(null);
      try {
        await upsertScheduledTask(buildToggleEnabledPayload(task));
      } catch (err) {
        if (!mountedRef.current) return;
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        if (mountedRef.current) {
          setBusyId(null);
        }
      }
    },
    [busyId, upsertScheduledTask]
  );

  const handleDelete = useCallback(
    async (id: string) => {
      if (busyId) return;
      setBusyId(id);
      setErrorMsg(null);
      try {
        const targetTask = scheduledTasks.find((task) => task.id === id);
        await deleteScheduledTask(id, targetTask?.cwd);
        if (!mountedRef.current) return;
        if (draft.editingId === id) {
          resetForm();
          setFormOpen(false);
        }
        setConfirmDeleteId(null);
      } catch (err) {
        if (!mountedRef.current) return;
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        if (mountedRef.current) {
          setBusyId(null);
        }
      }
    },
    [busyId, scheduledTasks, deleteScheduledTask, draft.editingId, resetForm]
  );

  const handleRunNow = useCallback(
    async (task: ScheduledTaskItem) => {
      if (busyId) return;
      setBusyId(task.id);
      setErrorMsg(null);
      try {
        const target = task.cwd?.trim() || cwd;
        const res = await runScheduledNow(task.id, target);
        if (!mountedRef.current) return;
        if (res && !res.ok && res.task.lastError) {
          setErrorMsg(res.task.lastError);
        }
        if (expandedHistoryIds[task.id] || historyByTaskId[task.id]) {
          void loadTaskHistory(res?.task ?? task);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        if (mountedRef.current) {
          setBusyId(null);
        }
      }
    },
    [busyId, cwd, runScheduledNow, expandedHistoryIds, historyByTaskId, loadTaskHistory]
  );

  const handleRefresh = useCallback(async () => {
    if (!cwd || refreshing) return;
    setRefreshing(true);
    try {
      await refreshScheduled(cwd);
    } finally {
      if (mountedRef.current) {
        setRefreshing(false);
      }
    }
  }, [cwd, refreshing, refreshScheduled]);

  const filteredTasks = useMemo(
    () => filterScheduledTasks(scheduledTasks, filter),
    [scheduledTasks, filter]
  );
  const enabledCount = useMemo(
    () => countEnabledScheduledTasks(scheduledTasks),
    [scheduledTasks]
  );

  return {
    locale,
    t,
    cwd,
    recentWorkspaces,
    scheduledTasks,
    filteredTasks,
    enabledCount,
    formOpen,
    draft,
    filter,
    saving,
    refreshing,
    busyId,
    confirmDeleteId,
    errorMsg,
    expandedHistoryIds,
    historyByTaskId,
    historyLoadingIds,
    historyErrors,
    expandedPatchRunIds,
    setFilter,
    setConfirmDeleteId,
    setErrorMsg,
    updateDraft,
    openNewForm,
    closeForm,
    openEditForm,
    handleToggleNewForm,
    loadTaskHistory,
    toggleHistoryPanel,
    togglePatchRun,
    handlePickDirectory,
    handleSave,
    handleToggleEnabled,
    handleDelete,
    handleRunNow,
    handleRefresh
  };
}
