import React from "react";
import { Code2, ShieldCheck, X } from "lucide-react";
import { selectByLocale, useT } from "../../lib/i18n";
import {
  BUILTIN_MCP_APP_SAMPLES,
  formatMcpAppBytes,
  MCP_APP_ALLOWED_MIME_TYPES,
  MCP_APP_MAX_HTML_BYTES,
  type McpAppResourceInput,
  type McpAppSampleResource,
  type McpAppValidationResult
} from "../../lib/mcp-apps";
import { EquaxisSelect } from "../ui/EquaxisSelect";
import type { McpAppSourceKind } from "./preview-constants";

export const PreviewMcpSourceBar: React.FC<{
  mcpSourceKind: McpAppSourceKind;
  activeSample: McpAppSampleResource;
  activePreviewMcpApp: McpAppResourceInput | null;
  customEditorExpanded: boolean;
  customUri: string;
  customMimeChoice: string;
  customMimeText: string;
  customHtml: string;
  draftCustomValidation: McpAppValidationResult;
  onSelectSampleKind: () => void;
  onSelectCustomKind: () => void;
  onSelectSampleId: (id: string) => void;
  onCloneSampleToCustom: () => void;
  onClearPreviewMcpApp?: () => void;
  onToggleEditorExpanded: () => void;
  onChangeCustomUri: (uri: string) => void;
  onChangeCustomMimeChoice: (choice: string) => void;
  onChangeCustomMimeText: (mime: string) => void;
  onChangeCustomHtml: (html: string) => void;
  onApplyCustom: (e: React.FormEvent) => void;
}> = ({
  mcpSourceKind,
  activeSample,
  activePreviewMcpApp,
  customEditorExpanded,
  customUri,
  customMimeChoice,
  customMimeText,
  customHtml,
  draftCustomValidation,
  onSelectSampleKind,
  onSelectCustomKind,
  onSelectSampleId,
  onCloneSampleToCustom,
  onClearPreviewMcpApp,
  onToggleEditorExpanded,
  onChangeCustomUri,
  onChangeCustomMimeChoice,
  onChangeCustomMimeText,
  onChangeCustomHtml,
  onApplyCustom
}) => {
  const t = useT();
  const locale = t.locale;

  return (
    <div className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/80 px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            data-testid="mcp-app-source-sample-btn"
            onClick={onSelectSampleKind}
            className={`rounded-md border px-2 py-1 text-[11px] font-medium transition ${
              mcpSourceKind === "sample"
                ? "border-[var(--accent-primary)]/45 bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            {t("preview.mcpSourceSample")}
          </button>
          <button
            type="button"
            data-testid="mcp-app-source-custom-btn"
            onClick={onSelectCustomKind}
            className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition ${
              mcpSourceKind === "custom"
                ? "border-[var(--accent-primary)]/45 bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Code2 className="h-3 w-3" />
            <span>{t("preview.mcpSourceCustom")}</span>
          </button>
        </div>

        {mcpSourceKind === "sample" ? (
          <button
            type="button"
            onClick={onCloneSampleToCustom}
            className="text-[11px] text-[var(--accent-primary)] hover:underline"
          >
            {t("preview.cloneSampleToCustom")}
          </button>
        ) : (
          <div className="flex items-center gap-2">
            {activePreviewMcpApp ? (
              <span className="inline-flex items-center gap-1 rounded-md border border-[var(--status-ok)]/30 bg-[var(--status-ok-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--status-ok)]">
                <span>{t("preview.fromChat")}</span>
                {onClearPreviewMcpApp ? (
                  <button
                    type="button"
                    data-testid="mcp-app-clear-preview-btn"
                    onClick={onClearPreviewMcpApp}
                    title={t("preview.clearChatLink")}
                    aria-label={t("preview.clearChatLink")}
                    className="rounded p-0.5 opacity-80 transition hover:opacity-100"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                ) : null}
              </span>
            ) : null}
            <button
              type="button"
              onClick={onToggleEditorExpanded}
              className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              {customEditorExpanded
                ? t("preview.collapseEditor")
                : t("preview.expandEditor")}
            </button>
          </div>
        )}
      </div>

      {mcpSourceKind === "sample" ? (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {BUILTIN_MCP_APP_SAMPLES.map((sample) => {
            const active = sample.id === activeSample.id;
            return (
              <button
                key={sample.id}
                type="button"
                data-testid={`mcp-app-sample-${sample.id}`}
                onClick={() => onSelectSampleId(sample.id)}
                title={selectByLocale(locale, sample.descriptionZh, sample.description)}
                className={`rounded-md border px-2.5 py-1 text-left text-[11px] transition ${
                  active
                    ? "border-[var(--accent-primary)]/50 bg-[var(--accent-soft)] text-[var(--text-primary)]"
                    : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                }`}
              >
                <span className="font-medium">
                  {selectByLocale(locale, sample.titleZh, sample.title)}
                </span>
                <span className="ml-1.5 font-mono text-[10px] text-[var(--text-muted)]">
                  {sample.mimeType}
                </span>
              </button>
            );
          })}
        </div>
      ) : customEditorExpanded ? (
        <form onSubmit={onApplyCustom} className="mt-2 space-y-2">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <input
                type="text"
                data-testid="mcp-app-uri-input"
                value={customUri}
                onChange={(e) => onChangeCustomUri(e.target.value)}
                placeholder="ui://server/tool-view"
                className="h-7 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]/60"
              />
            </div>
            <div className="flex gap-1.5">
              <EquaxisSelect
                size="sm"
                mono
                dataTestId="mcp-app-mime-select"
                ariaLabel="MCP App MIME type"
                value={customMimeChoice}
                onChange={onChangeCustomMimeChoice}
                className="min-w-0 flex-1"
                options={[
                  ...MCP_APP_ALLOWED_MIME_TYPES.map((mime) => ({
                    value: mime,
                    label: mime
                  })),
                  {
                    value: "__custom__",
                    label: t("preview.customMimeOption")
                  }
                ]}
              />
            </div>
          </div>

          {customMimeChoice === "__custom__" ? (
            <input
              type="text"
              data-testid="mcp-app-mime-custom-input"
              value={customMimeText}
              onChange={(e) => onChangeCustomMimeText(e.target.value)}
              placeholder="text/html+mcp"
              className="h-7 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]/60"
            />
          ) : null}

          <textarea
            data-testid="mcp-app-html-input"
            rows={5}
            value={customHtml}
            onChange={(e) => onChangeCustomHtml(e.target.value)}
            spellCheck={false}
            placeholder={t("preview.htmlPayloadPlaceholder")}
            className="w-full resize-y rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 font-mono text-[11px] leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]/60"
          />

          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <div className="flex min-w-0 items-center gap-2">
              <span
                className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                  draftCustomValidation.valid
                    ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                    : "bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
                }`}
              >
                {draftCustomValidation.valid
                  ? t("preview.validationPassed")
                  : t("preview.validationBlocked")}
              </span>
              <span className="font-mono text-[10px] text-[var(--text-muted)]">
                {formatMcpAppBytes(draftCustomValidation.byteLength)} /{" "}
                {formatMcpAppBytes(MCP_APP_MAX_HTML_BYTES)}
              </span>
            </div>

            <button
              type="submit"
              data-testid="mcp-app-apply-custom-btn"
              className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-primary)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-ink)] transition hover:bg-[var(--accent-hover)]"
            >
              <ShieldCheck className="h-3 w-3" />
              <span>{t("preview.renderInSandbox")}</span>
            </button>
          </div>
        </form>
      ) : null}
    </div>
  );
};
