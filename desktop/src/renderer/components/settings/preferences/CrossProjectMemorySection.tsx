import React, { useMemo, useState } from "react";
import { AlertCircle, FolderPlus, Search, X } from "lucide-react";
import { getDesktopClient } from "../../../lib/client";
import { useT } from "../../../lib/i18n";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { useCrossProjectMemory } from "../ProjectCrossProjectMemoryRow";
import { isSameWorkspacePath } from "../project-config-helpers";
import { SettingRow, SettingSection, ToggleSwitch } from "../SettingsPrimitives";

const button =
  "inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-1.5 text-[13px] text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-40";

type CategoryFilter = "all" | "team_preference" | "architecture_constraint" | "failure_cause";

const CATEGORIES: readonly CategoryFilter[] = [
  "all",
  "team_preference",
  "architecture_constraint",
  "failure_cause"
];

function statusToneClass(status: string): string {
  if (status === "active") {
    return "border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] text-[var(--status-ok)]";
  }
  if (status === "stale") {
    return "border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
  }
  return "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]";
}

export function CrossProjectMemorySection() {
  const t = useT(useDesktopStore((s) => s.locale));
  const projects = useDesktopStore((s) => s.registeredProjects);
  const { data, error, busy, change, run } = useCrossProjectMemory();
  const [query, setQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>("all");
  const [forget, setForget] = useState("");

  const roots = data?.authorizedProjects ?? [];
  const choices = [
    ...roots,
    ...projects
      .filter((p) => p.exists && !roots.some((r) => isSameWorkspacePath(p.path, r)))
      .map((p) => p.path)
  ];

  const entries = useMemo(() => data?.entries ?? [], [data?.entries]);

  const categoryCounts = useMemo(() => {
    const counts: Record<CategoryFilter, number> = {
      all: entries.length,
      team_preference: 0,
      architecture_constraint: 0,
      failure_cause: 0
    };
    for (const row of entries) {
      if (row.category === "team_preference") counts.team_preference += 1;
      else if (row.category === "architecture_constraint") counts.architecture_constraint += 1;
      else counts.failure_cause += 1;
    }
    return counts;
  }, [entries]);

  const hits = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter((row) => {
      if (categoryFilter !== "all") {
        const normalizedCategory =
          row.category === "team_preference"
            ? "team_preference"
            : row.category === "architecture_constraint"
              ? "architecture_constraint"
              : "failure_cause";
        if (normalizedCategory !== categoryFilter) return false;
      }
      if (!q) return true;
      return [row.title, row.content, row.premise, row.category, row.projectRoot]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [entries, query, categoryFilter]);

  const add = () =>
    run(async () => {
      const client = getDesktopClient();
      const project = await client.pickDirectory();
      return project ? client.crossProjectMemoryUpdate({ project, authorized: true }) : null;
    });

  const handleConfirmForget = async (id: string) => {
    await run(() => getDesktopClient().crossProjectMemoryForget({ id }));
    setForget("");
  };

  return (
    <SettingSection id="cross-project-memory" title={t("sx.cross.title")} description={t("sx.cross.scope")}>
      <SettingRow
        title={t("sx.cross.enable")}
        description={t("sx.cross.revoke")}
        control={
          <ToggleSwitch
            checked={!!data?.enabled}
            label={t("sx.cross.enable")}
            disabled={busy || !data}
            onChange={(enabled) => void change({ enabled })}
          />
        }
      />
      {error && (
        <div
          role="alert"
          className="mx-4 mt-3 flex items-start gap-2 rounded-lg border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-3 py-2 text-[13px] text-[var(--status-danger)]"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
        </div>
      )}
      <div className="p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <strong className="text-[14px] text-[var(--text-primary)]">
            {t("sx.cross.projects", { count: roots.length })}
          </strong>
          <button type="button" disabled={busy || !data} className={button} onClick={() => void add()}>
            <FolderPlus size={15} />
            <span>{t("sx.cross.add")}</span>
          </button>
        </div>
        {!data?.enabled && (
          <div className="mt-2 text-[13px] text-[var(--text-secondary)]">{t("sx.cross.inactive")}</div>
        )}
        <div className="mt-2 max-h-60 divide-y divide-[var(--border-subtle)]/60 overflow-y-auto">
          {choices.map((project) => (
            <div key={project} className="flex items-center justify-between gap-4 py-2">
              <span className="min-w-0 break-all font-mono text-[12.5px] text-[var(--text-primary)]">
                {project}
              </span>
              <ToggleSwitch
                checked={roots.includes(project)}
                label={project}
                disabled={busy || !data}
                onChange={(authorized) => void change({ project, authorized })}
              />
            </div>
          ))}
        </div>
      </div>

      {data?.enabled && (
        <div className="space-y-3 border-t border-[var(--border-subtle)] p-4">
          <div className="flex items-center gap-2 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-3 text-[var(--text-secondary)] focus-within:border-[var(--accent-primary)]">
            <Search size={15} className="shrink-0" />
            <input
              type="text"
              className="h-9 min-w-0 flex-1 bg-transparent text-[13px] text-[var(--text-primary)] outline-none"
              value={query}
              placeholder={t("sx.cross.search")}
              aria-label={t("sx.cross.search")}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button
                type="button"
                aria-label={t("sx.cross.clearSearch")}
                onClick={() => setQuery("")}
                className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X size={14} />
              </button>
            )}
          </div>

          {entries.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {CATEGORIES.map((cat) => {
                const count = categoryCounts[cat];
                const active = categoryFilter === cat;
                if (cat !== "all" && !active && count === 0) return null;
                const labelKey =
                  cat === "all"
                    ? "sx.cross.allCategories"
                    : cat === "team_preference"
                      ? "sx.cross.team"
                      : cat === "architecture_constraint"
                        ? "sx.cross.arch"
                        : "sx.cross.failure";
                return (
                  <button
                    key={cat}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setCategoryFilter(cat)}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11.5px] transition-colors ${
                      active
                        ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] font-medium text-[var(--accent-primary)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
                    }`}
                  >
                    <span>{t(labelKey)}</span>
                    <span className="font-mono text-[10.5px] tabular-nums opacity-80">{count}</span>
                  </button>
                );
              })}
            </div>
          )}

          {!hits.length ? (
            <p className="rounded-lg border border-dashed border-[var(--border-subtle)] py-6 text-center text-[13px] text-[var(--text-secondary)]">
              {t("sx.cross.empty")}
            </p>
          ) : (
            <div className="max-h-96 overflow-auto rounded-lg border border-[var(--border-subtle)]">
              <table className="w-full text-left text-[12px] text-[var(--text-secondary)]">
                <thead className="bg-[var(--bg-canvas)] text-[11px] text-[var(--text-muted)]">
                  <tr>
                    {(["entry", "confidence", "status", "evidence", "action"] as const).map((key) => (
                      <th key={key} scope="col" className="whitespace-nowrap px-3 py-2 font-medium">
                        {t(`sx.cross.${key}`)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {hits.map((row) => {
                    const confidencePct = Math.max(0, Math.min(100, Math.round(row.decayedConfidence * 100)));
                    return (
                      <tr key={row.id} className="bg-[var(--bg-surface)]/40">
                        <td className="min-w-44 px-3 py-3">
                          <details>
                            <summary className="cursor-pointer break-all text-[13px] font-medium text-[var(--text-primary)]">
                              {row.title}
                            </summary>
                            <p className="mt-1 whitespace-pre-wrap break-words">
                              {row.premise} {row.content}
                            </p>
                            <code className="block break-all py-2 text-[11px]">{row.projectRoot}</code>
                          </details>
                          <div title={row.projectRoot} className="mt-1 break-words text-[11.5px]">
                            {row.projectRoot.split(/[\\/]/).pop()} ·{" "}
                            {row.category === "team_preference"
                              ? t("sx.cross.team")
                              : row.category === "architecture_constraint"
                                ? t("sx.cross.arch")
                                : t("sx.cross.failure")}
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-3 tabular-nums">
                          <div className="flex items-center gap-2">
                            <span className="h-1.5 w-12 overflow-hidden rounded-full bg-[var(--bg-elevated)]">
                              <span
                                className="block h-full rounded-full bg-[var(--accent-primary)]"
                                style={{ width: `${confidencePct}%` }}
                              />
                            </span>
                            <span className="font-mono text-[11.5px]">{confidencePct}%</span>
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-3">
                          <span
                            className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-medium ${statusToneClass(row.status)}`}
                          >
                            {row.status === "active"
                              ? t("sx.cross.active")
                              : row.status === "stale"
                                ? t("sx.cross.stale")
                                : t("sx.cross.superseded")}
                          </span>
                        </td>
                        <td className="px-3 font-mono tabular-nums">{row.evidenceCount}</td>
                        <td className="px-3">
                          {forget === row.id ? (
                            <div className="flex gap-1">
                              <button
                                type="button"
                                disabled={busy}
                                className={button}
                                onClick={() => setForget("")}
                              >
                                {t("sx.review.cancel")}
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                className="inline-flex shrink-0 whitespace-nowrap items-center gap-1 rounded-lg bg-[var(--status-danger)] px-3 py-1.5 text-[13px] font-medium text-[var(--status-danger-ink)] hover:opacity-90 disabled:opacity-40"
                                onClick={() => void handleConfirmForget(row.id)}
                              >
                                {t("sx.review.confirm")}
                              </button>
                            </div>
                          ) : (
                            <button type="button" disabled={busy} className={button} onClick={() => setForget(row.id)}>
                              {t("sx.cross.forget")}
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </SettingSection>
  );
}
