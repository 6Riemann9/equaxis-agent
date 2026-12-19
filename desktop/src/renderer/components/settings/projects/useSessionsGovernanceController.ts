import { useCallback, useEffect, useMemo, useState } from "react";
import type { GlobalSessionEntry } from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { useT } from "../../../lib/i18n";
import { useDesktopStore } from "../../../store/useDesktopStore";
import {
  filterVisibleSelectedIds,
  isSameWorkspacePath,
  pruneSelectedIdsByVisible
} from "../project-config-helpers";
import {
  countGovernanceEntries,
  filterGovernanceEntries,
  resolveDefaultReassignTarget,
  triggerBrowserDownload,
  triggerStoreSessionsRefresh,
  type SessionGovernanceFilter
} from "./sessions-governance-helpers";

export function useSessionsGovernanceController() {
  const t = useT();
  const registeredProjects = useDesktopStore((s) => s.registeredProjects);
  const selectSession = useDesktopStore((s) => s.selectSession);
  const archiveSession = useDesktopStore((s) => s.archiveSession);
  const deleteSession = useDesktopStore((s) => s.deleteSession);
  const reassignSession = useDesktopStore((s) => s.reassignSession);
  const createUnassignedSession = useDesktopStore((s) => s.createUnassignedSession);
  const addProject = useDesktopStore((s) => s.addProject);
  const refreshProjects = useDesktopStore((s) => s.refreshProjects);
  const setOpen = useDesktopStore((s) => s.setSettingsOpen);

  const [allEntries, setAllEntries] = useState<GlobalSessionEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [filter, setFilter] = useState<SessionGovernanceFilter>("all");
  const [query, setQuery] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);
  const [reassignTargets, setReassignTargets] = useState<Record<string, string>>({});

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await getDesktopClient().sessionsListAll();
      setAllEntries(list);
      setSelectedIds((prev) => {
        const valid = new Set(list.map((s) => s.id));
        const next = new Set<string>();
        for (const id of prev) {
          if (valid.has(id)) next.add(id);
        }
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const counts = useMemo(() => countGovernanceEntries(allEntries), [allEntries]);

  const visibleEntries = useMemo(
    () => filterGovernanceEntries(allEntries, filter, query),
    [allEntries, filter, query]
  );

  const availableTargetProjects = useMemo(
    () => registeredProjects.filter((p) => p.exists),
    [registeredProjects]
  );

  const visibleIdSet = useMemo(
    () => new Set(visibleEntries.map((item) => item.id)),
    [visibleEntries]
  );

  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const next = pruneSelectedIdsByVisible(prev, visibleIdSet);
      if (next.size === prev.size) return prev;
      if (next.size === 0) setConfirmBatchDelete(false);
      return next;
    });
  }, [visibleIdSet]);

  const visibleSelectedCount = useMemo(
    () => filterVisibleSelectedIds(selectedIds, visibleEntries).length,
    [selectedIds, visibleEntries]
  );

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleOpenSession = async (entry: GlobalSessionEntry) => {
    await selectSession(entry, {
      keepWorkspace: entry.isScratchSession || !entry.cwdExists
    });
    setOpen(false);
  };

  const handleRestoreProject = async (entry: GlobalSessionEntry) => {
    const targetPath = entry.cwd?.trim();
    if (!targetPath || busyId) return;
    setBusyId(entry.id);
    setError(null);
    setNotice(null);
    try {
      const project = await addProject(targetPath);
      await Promise.all([loadAll(), refreshProjects(), triggerStoreSessionsRefresh()]);
      setNotice(t("sessionsGov.projectRestored", { target: project?.name || targetPath }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleCreateUnassigned = async () => {
    setBusyId("__new_unassigned__");
    setError(null);
    try {
      await createUnassignedSession();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteOne = async (sessionId: string) => {
    setBusyId(sessionId);
    setError(null);
    setNotice(null);
    try {
      await deleteSession(sessionId);
      setConfirmDeleteId(null);
      await loadAll();
      setNotice(t("sessionsGov.deletedOne"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleBatchDelete = async () => {
    const ids = filterVisibleSelectedIds(selectedIds, visibleEntries);
    if (ids.length === 0) return;
    setBusyId("__batch__");
    setError(null);
    setNotice(null);
    const errors: Array<{ sessionId: string; error: string }> = [];
    let deletedCount = 0;
    try {
      for (const id of ids) {
        try {
          await deleteSession(id);
          deletedCount += 1;
        } catch (err) {
          errors.push({
            sessionId: id,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }
      setConfirmBatchDelete(false);
      await Promise.all([loadAll(), refreshProjects(), triggerStoreSessionsRefresh()]);
      if (errors.length > 0) {
        setError(errors.map((e) => `${e.sessionId}: ${e.error}`).join("; "));
      }
      if (deletedCount > 0) {
        setNotice(t("sessionsGov.deletedBatch", { count: deletedCount }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleBatchArchive = async (archived: boolean) => {
    const ids = filterVisibleSelectedIds(selectedIds, visibleEntries);
    if (ids.length === 0) return;
    setBusyId("__batch__");
    setError(null);
    try {
      for (const id of ids) {
        await archiveSession(id, archived);
      }
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleArchiveOne = async (entry: GlobalSessionEntry) => {
    if (busyId) return;
    setBusyId(entry.id);
    setError(null);
    setNotice(null);
    try {
      await archiveSession(entry.id, !entry.archived);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleReassign = async (entry: GlobalSessionEntry) => {
    const defaultTarget = resolveDefaultReassignTarget(availableTargetProjects, entry.cwd);
    const targetCwd = reassignTargets[entry.id] || defaultTarget;
    if (!targetCwd) return;
    setBusyId(entry.id);
    setError(null);
    setNotice(null);
    try {
      await reassignSession(entry.id, targetCwd);
      await Promise.all([loadAll(), refreshProjects(), triggerStoreSessionsRefresh()]);
      const targetName =
        availableTargetProjects.find((p) => isSameWorkspacePath(p.path, targetCwd))?.name ||
        targetCwd;
      setNotice(t("sessionsGov.reassigned", { target: targetName }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleExport = async (entry: GlobalSessionEntry, format: "json" | "markdown") => {
    setBusyId(entry.id);
    setError(null);
    try {
      const res = await getDesktopClient().sessionsExport({
        sessionId: entry.id,
        format
      });
      triggerBrowserDownload(res.fileName, res.content, format);
      setNotice(t("sessionsGov.exported", { fileName: res.fileName }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return {
    t,
    registeredProjects,
    allEntries,
    loading,
    busyId,
    error,
    notice,
    filter,
    setFilter,
    query,
    setQuery,
    selectedIds,
    setSelectedIds,
    confirmDeleteId,
    setConfirmDeleteId,
    confirmBatchDelete,
    setConfirmBatchDelete,
    reassignTargets,
    setReassignTargets,
    counts,
    visibleEntries,
    availableTargetProjects,
    visibleSelectedCount,
    loadAll,
    toggleSelect,
    handleOpenSession,
    handleRestoreProject,
    handleCreateUnassigned,
    handleDeleteOne,
    handleBatchDelete,
    handleBatchArchive,
    handleArchiveOne,
    handleReassign,
    handleExport
  };
}
