import React from "react";
import { AlertCircle, Check, MessageSquarePlus, RefreshCw, Search, Trash2 } from "lucide-react";
import type { TranslatorFn } from "../../../lib/i18n";
import { SegmentedControl, SettingSection } from "../SettingsPrimitives";
import type { SessionGovernanceCounts, SessionGovernanceFilter } from "./sessions-governance-helpers";

interface SessionsBatchToolbarProps {
  t: TranslatorFn;
  loading: boolean;
  busyId: string | null;
  error: string | null;
  notice: string | null;
  query: string;
  filter: SessionGovernanceFilter;
  counts: SessionGovernanceCounts;
  visibleSelectedCount: number;
  confirmBatchDelete: boolean;
  onRefresh: () => void;
  onCreateUnassigned: () => void;
  onChangeQuery: (value: string) => void;
  onChangeFilter: (value: SessionGovernanceFilter) => void;
  onSelectAllVisible: () => void;
  onClearSelection: () => void;
  onBatchArchive: (archived: boolean) => void;
  onConfirmBatchDeleteChange: (value: boolean) => void;
  onBatchDelete: () => void;
}

export const SessionsBatchToolbar: React.FC<SessionsBatchToolbarProps> = ({
  t,
  loading,
  busyId,
  error,
  notice,
  query,
  filter,
  counts,
  visibleSelectedCount,
  confirmBatchDelete,
  onRefresh,
  onCreateUnassigned,
  onChangeQuery,
  onChangeFilter,
  onSelectAllVisible,
  onClearSelection,
  onBatchArchive,
  onConfirmBatchDeleteChange,
  onBatchDelete
}) => (
  <>
    <SettingSection
      id="unassigned-sessions"
      title={t("sessionsGov.title")}
      description={t("sessionsGov.desc")}
      action={
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>{t("sessionsGov.refresh")}</span>
          </button>
          <button
            type="button"
            data-testid="create-unassigned-session-btn"
            disabled={busyId === "__new_unassigned__"}
            onClick={onCreateUnassigned}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[12px] font-semibold text-[var(--accent-ink)] disabled:opacity-50"
          >
            <MessageSquarePlus className="h-3.5 w-3.5" />
            <span>{t("sessionsGov.newUnassigned")}</span>
          </button>
        </div>
      }
    >
      <div className="flex flex-col gap-3 px-4 py-3 @[620px]:flex-row @[620px]:items-center @[620px]:justify-between">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
          <input
            value={query}
            onChange={(e) => onChangeQuery(e.target.value)}
            placeholder={t("sessionsGov.searchPlaceholder")}
            className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-3 pl-8 text-[12px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
          />
        </div>
        <SegmentedControl<SessionGovernanceFilter>
          value={filter}
          options={[
            { value: "all", label: `${t("sessionsGov.filterAll")} (${counts.all})` },
            {
              value: "unassigned",
              label: `${t("sessionsGov.filterUnassigned")} (${counts.unassigned})`
            },
            { value: "archived", label: `${t("sessionsGov.filterArchived")} (${counts.archived})` }
          ]}
          onChange={onChangeFilter}
        />
      </div>
    </SettingSection>

    {error && (
      <div className="flex items-start gap-2 rounded-xl border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3.5 py-2.5 text-[12px] text-[var(--status-danger)]">
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
        <span className="flex-1 break-all">{error}</span>
      </div>
    )}

    {notice && (
      <div className="flex items-center gap-2 rounded-xl border border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] px-3.5 py-2 text-[12px] text-[var(--status-ok)]">
        <Check className="h-4 w-4 shrink-0" />
        <span>{notice}</span>
      </div>
    )}

    {visibleSelectedCount > 0 && (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)]/35 px-3.5 py-2.5">
        <div className="flex items-center gap-3 text-[12px]">
          <span className="font-semibold text-[var(--text-primary)]">
            {t("sessionsGov.selectedCount", { count: visibleSelectedCount })}
          </span>
          <button
            type="button"
            onClick={onSelectAllVisible}
            className="text-[var(--accent-primary)] hover:underline"
          >
            {t("sessionsGov.selectAll")}
          </button>
          <button
            type="button"
            onClick={onClearSelection}
            className="text-[var(--text-secondary)] hover:underline"
          >
            {t("sessionsGov.clearSelection")}
          </button>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={busyId === "__batch__"}
            onClick={() => onBatchArchive(true)}
            className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] text-[var(--text-primary)]"
          >
            {t("sessionsGov.batchArchive")}
          </button>
          <button
            type="button"
            disabled={busyId === "__batch__"}
            onClick={() => onBatchArchive(false)}
            className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)]"
          >
            {t("sessionsGov.unarchive")}
          </button>
          {confirmBatchDelete ? (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={busyId === "__batch__"}
                onClick={onBatchDelete}
                className="rounded-md bg-[var(--status-danger)] px-2.5 py-1 text-[11.5px] font-semibold text-[var(--status-danger-ink)]"
              >
                {t("sessionsGov.confirmBatchDelete")}
              </button>
              <button
                type="button"
                onClick={() => onConfirmBatchDeleteChange(false)}
                className="rounded-md border border-[var(--border-subtle)] px-2 py-1 text-[11.5px] text-[var(--text-secondary)]"
              >
                {t("sessionsGov.cancel")}
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => onConfirmBatchDeleteChange(true)}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--status-danger)]"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>{t("sessionsGov.batchDelete")}</span>
            </button>
          )}
        </div>
      </div>
    )}
  </>
);
