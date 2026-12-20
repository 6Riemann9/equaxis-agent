import React from "react";
import { Loader2, Send, Square } from "lucide-react";
import type { PaRemoteModelDescriptor, PermissionMode } from "@shared/protocol";
import type { Locale, TranslatorFn } from "../../../lib/i18n";
import { isImeComposingKeyEvent } from "../../../lib/useImeSafeEnter";
import { EquaxisSelect } from "../../ui/EquaxisSelect";
import type { RemoteSelectOption } from "./remote-workspace-helpers";

export interface RemoteNodeComposerProps {
  t: TranslatorFn<Locale>;
  widthClass: string;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  nodeDisplayName: string;
  draftText: string;
  isOnline: boolean;
  isRunning: boolean;
  sending: boolean;
  activeSessionId: string;
  permissionMode: PermissionMode | string;
  selectedModelKey: string;
  matchedModelDesc?: PaRemoteModelDescriptor;
  modelsCount: number;
  thinkingLevel: string;
  modeOptions: RemoteSelectOption[];
  modelOptions: RemoteSelectOption[];
  thinkingOptions: RemoteSelectOption[];
  onDraftChange: (value: string) => void;
  onModeChange: (nextMode: string) => void;
  onModelChange: (nextKey: string) => void;
  onThinkingChange: (nextLevel: string) => void;
  onAbort: () => void;
  onSubmit: () => Promise<void>;
}

/** 底部远程派单 / 续聊输入区与模式、模型、思考强度控制条 */
export const RemoteNodeComposer: React.FC<RemoteNodeComposerProps> = ({
  t,
  widthClass,
  textareaRef,
  nodeDisplayName,
  draftText,
  isOnline,
  isRunning,
  sending,
  activeSessionId,
  permissionMode,
  selectedModelKey,
  matchedModelDesc,
  modelsCount,
  thinkingLevel,
  modeOptions,
  modelOptions,
  thinkingOptions,
  onDraftChange,
  onModeChange,
  onModelChange,
  onThinkingChange,
  onAbort,
  onSubmit
}) => {
  return (
    <div className="shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 pt-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-4 sm:py-3">
      <div className={`mx-auto w-full ${widthClass} space-y-2`}>
        {permissionMode === "plan" && (
          <div className="rounded-lg border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-3 py-1.5 text-[11.5px] text-[var(--accent-primary)]">
            {t("pa.workspace.planBanner")}
          </div>
        )}

        <div className="rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2.5 focus-within:border-[var(--accent-primary)]">
          <textarea
            ref={textareaRef}
            data-testid="remote-composer-input"
            rows={2}
            value={draftText}
            onChange={(e) => {
              onDraftChange(e.target.value);
              e.target.style.height = "auto";
              e.target.style.height = `${Math.min(160, e.target.scrollHeight)}px`;
            }}
            onKeyDown={(e) => {
              if (isImeComposingKeyEvent(e)) return;
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void onSubmit();
              }
            }}
            placeholder={
              isRunning
                ? t("pa.workspace.placeholderRunning")
                : t("pa.workspace.placeholderIdle", { name: nodeDisplayName })
            }
            className="w-full resize-none bg-transparent text-[16px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none sm:text-[13.5px]"
          />

          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)]/70 pt-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <EquaxisSelect<string>
                size="sm"
                ariaLabel={t("pa.workspace.modeLabel")}
                value={String(permissionMode || "default")}
                options={modeOptions}
                onChange={onModeChange}
              />
              <EquaxisSelect<string>
                size="sm"
                searchable={modelsCount > 8}
                ariaLabel={t("pa.workspace.modelLabel")}
                className="max-w-[200px]"
                value={selectedModelKey || "__default__"}
                options={modelOptions}
                onChange={onModelChange}
              />
              {(matchedModelDesc?.reasoning || matchedModelDesc?.thinkingLevels?.length) && (
                <EquaxisSelect<string>
                  size="sm"
                  ariaLabel={t("pa.workspace.thinkingLabel")}
                  value={thinkingLevel}
                  options={thinkingOptions}
                  onChange={onThinkingChange}
                />
              )}
            </div>

            <div className="flex items-center gap-1.5">
              {isRunning && activeSessionId && (
                <button
                  type="button"
                  data-testid="remote-abort-btn"
                  aria-label={t("pa.workspace.abortAria")}
                  onClick={onAbort}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-2.5 text-[11.5px] font-medium text-[var(--status-danger)] hover:bg-[var(--status-danger)]/20"
                >
                  <Square className="h-3 w-3" />
                  <span>{t("pa.workspace.abort")}</span>
                </button>
              )}

              <button
                type="button"
                data-testid="remote-send-btn"
                disabled={!draftText.trim() || sending}
                onClick={() => void onSubmit()}
                className="inline-flex h-7 items-center gap-1.5 rounded-md bg-[var(--accent-primary)] px-3 text-[12px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:opacity-45"
              >
                {sending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Send className="h-3.5 w-3.5" />
                )}
                <span>
                  {!isOnline
                    ? t("pa.workspace.queueOffline")
                    : isRunning
                      ? t("pa.workspace.steer")
                      : t("pa.workspace.send")}
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
