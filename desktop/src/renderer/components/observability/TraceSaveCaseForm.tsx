/**
 * 可观测性面板「转为回归用例」表单子组件。
 * 纯受控展示组件，不依赖 Store 或 Bridge 客户端。
 */

import React from "react";
import { X } from "lucide-react";
import type { I18nKey } from "../../lib/locales";
import type { ObsCopyKey } from "./obs-copy";
import type { LockedTraceFormTarget } from "./trace-regression-helpers";

export interface TraceSaveCaseFormProps {
  saveCaseTarget: LockedTraceFormTarget | null;
  caseName: string;
  setCaseName: (val: string) => void;
  caseNotes: string;
  setCaseNotes: (val: string) => void;
  casePrompt: string;
  setCasePrompt: (val: string) => void;
  caseError: string | null;
  savingCase: boolean;
  onClose: () => void;
  onSubmit: (e: React.FormEvent) => void;
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
  ot: (key: ObsCopyKey, vars?: Record<string, string | number>) => string;
}

/** 转为回归用例的内联表单卡片 */
export const TraceSaveCaseForm: React.FC<TraceSaveCaseFormProps> = ({
  saveCaseTarget,
  caseName,
  setCaseName,
  caseNotes,
  setCaseNotes,
  casePrompt,
  setCasePrompt,
  caseError,
  savingCase,
  onClose,
  onSubmit,
  t,
  ot
}) => (
  <form
    onSubmit={onSubmit}
    data-testid="obs-save-case-form"
    className="space-y-3 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] p-4"
  >
    <div className="flex items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-2">
        <span className="text-[13px] font-semibold text-[var(--text-primary)]">
          {ot("obs.cases.formTitle")}
        </span>
        {saveCaseTarget?.label && (
          <span
            data-testid="obs-save-locked-project"
            title={saveCaseTarget.cwd}
            className="max-w-[200px] truncate rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]"
          >
            {saveCaseTarget.label}
          </span>
        )}
      </div>
      <button
        type="button"
        aria-label={t("common.close")}
        onClick={onClose}
        className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <input
        value={caseName}
        onChange={(e) => setCaseName(e.target.value)}
        placeholder={ot("obs.cases.namePlaceholder")}
        className="h-8.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
      />
      <input
        value={caseNotes}
        onChange={(e) => setCaseNotes(e.target.value)}
        placeholder={ot("obs.cases.notesPlaceholder")}
        className="h-8.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
      />
    </div>
    <textarea
      rows={2}
      value={casePrompt}
      onChange={(e) => setCasePrompt(e.target.value)}
      placeholder={ot("obs.replay.promptPlaceholder")}
      className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] p-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
    />
    {caseError && <p className="text-[11.5px] text-[var(--status-danger)]">{caseError}</p>}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-[11px] text-[var(--text-muted)]">
        {ot("obs.cases.saveSnapshotHint")}
      </span>
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg border border-[var(--border-subtle)] px-3 py-1 text-[12px] text-[var(--text-secondary)]"
        >
          {t("common.cancel")}
        </button>
        <button
          type="submit"
          disabled={savingCase}
          className="rounded-lg bg-[var(--accent-primary)] px-3.5 py-1 text-[12px] font-medium text-[var(--accent-ink)] disabled:opacity-50"
        >
          {savingCase ? t("common.loading") : t("common.save")}
        </button>
      </div>
    </div>
  </form>
);
