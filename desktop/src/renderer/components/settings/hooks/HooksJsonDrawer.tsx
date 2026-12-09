import React from "react";
import { Check, Copy, Download, Upload } from "lucide-react";
import { useT } from "../../../lib/i18n";
import { SettingSection } from "../SettingsPrimitives";

export const HooksJsonDrawer: React.FC<{
  localeOverride?: "zh" | "en";
  exportedJson: string;
  importText: string;
  importErrors: string[];
  importNotice: string | null;
  copiedJson: boolean;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  onCopyExportJson: () => void;
  onDownloadJson: () => void;
  onChangeImportText: (value: string) => void;
  onImportFile: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onApplyImport: () => void;
  onClose: () => void;
}> = ({
  localeOverride,
  exportedJson,
  importText,
  importErrors,
  importNotice,
  copiedJson,
  fileInputRef,
  onCopyExportJson,
  onDownloadJson,
  onChangeImportText,
  onImportFile,
  onApplyImport,
  onClose
}) => {
  const t = useT(localeOverride);

  return (
    <SettingSection
      title={t("hooks.jsonDrawerTitle")}
      description={t("hooks.jsonDrawerDesc")}
      action={
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={onCopyExportJson}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            {copiedJson ? <Check className="h-3 w-3 text-[var(--status-ok)]" /> : <Copy className="h-3 w-3" />}
            <span>{copiedJson ? t("common.copied") : t("hooks.copyJson")}</span>
          </button>
          <button
            type="button"
            onClick={onDownloadJson}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            <Download className="h-3 w-3" />
            <span>{t("hooks.downloadJson")}</span>
          </button>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            <Upload className="h-3 w-3" />
            <span>{t("hooks.loadFile")}</span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            onChange={onImportFile}
            className="hidden"
          />
        </div>
      }
    >
      <div className="space-y-3 p-4">
        <div className="grid grid-cols-1 gap-3 @[680px]:grid-cols-2">
          <div className="min-w-0 space-y-1.5">
            <div className="text-[11px] font-medium text-[var(--text-secondary)]">
              {t("hooks.exportedPreview")}
            </div>
            <pre className="max-h-48 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 font-mono text-[11px] leading-relaxed text-[var(--text-secondary)]">
              {exportedJson}
            </pre>
          </div>
          <div className="min-w-0 space-y-1.5">
            <div className="flex items-center justify-between text-[11px] font-medium text-[var(--text-secondary)]">
              <span>{t("hooks.pasteImportLabel")}</span>
              <button
                type="button"
                onClick={() => onChangeImportText(exportedJson)}
                className="text-[10.5px] text-[var(--accent-primary)] hover:underline"
              >
                {t("hooks.useCurrentTemplate")}
              </button>
            </div>
            <textarea
              rows={8}
              value={importText}
              onChange={(e) => onChangeImportText(e.target.value)}
              placeholder='{"version": 1, "hooks": [...]}'
              className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] p-2.5 font-mono text-[11px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
            />
          </div>
        </div>

        {importErrors.length > 0 && (
          <div className="space-y-1 rounded-lg border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-3 py-2 text-[11.5px] text-[var(--status-danger)]">
            {importErrors.map((err, idx) => (
              <div key={idx}>• {err}</div>
            ))}
          </div>
        )}
        {importNotice && (
          <div className="rounded-lg border border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] px-3 py-2 text-[11.5px] text-[var(--status-ok)]">
            {importNotice}
          </div>
        )}

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-[var(--border-subtle)] px-3 py-1 text-[11.5px] text-[var(--text-secondary)]"
          >
            {t("hooks.collapse")}
          </button>
          <button
            type="button"
            disabled={!importText.trim()}
            onClick={onApplyImport}
            className="rounded-lg bg-[var(--accent-primary)] px-3.5 py-1 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-45"
          >
            {t("hooks.validateAndImport")}
          </button>
        </div>
      </div>
    </SettingSection>
  );
};
