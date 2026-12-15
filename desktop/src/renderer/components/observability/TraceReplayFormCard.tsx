import React from "react";
import { Loader2, Play, X } from "lucide-react";
import type { ModelDescriptor, PermissionMode, TraceReplayResult } from "@shared/protocol";
import { EquaxisSelect } from "../ui/EquaxisSelect";
import {
  formatCost,
  formatDuration,
  formatTokens,
  type AppTranslator,
  type LockedTraceFormTarget,
  type ObsTranslator
} from "./trace-regression-helpers";

export interface TraceReplayFormCardProps {
  replayOpen: boolean;
  replayTarget: LockedTraceFormTarget | null;
  replayModelKey: string;
  setReplayModelKey: (next: string) => void;
  replayPermission: PermissionMode;
  setReplayPermission: (next: PermissionMode) => void;
  replayPrompt: string;
  setReplayPrompt: (next: string) => void;
  replayError: string | null;
  replaying: boolean;
  replayResult: TraceReplayResult | null;
  hasActiveTrace: boolean;
  models: ModelDescriptor[];
  activeWorkspaceCwd?: string;
  onClose: () => void;
  onSubmit: (e: React.FormEvent) => void;
  ot: ObsTranslator;
  t: AppTranslator;
}

/**
 * 切换模型重跑表单及无活跃 Trace 场景下的独立结果摘要卡片。
 */
export const TraceReplayFormCard: React.FC<TraceReplayFormCardProps> = ({
  replayOpen,
  replayTarget,
  replayModelKey,
  setReplayModelKey,
  replayPermission,
  setReplayPermission,
  replayPrompt,
  setReplayPrompt,
  replayError,
  replaying,
  replayResult,
  hasActiveTrace,
  models,
  activeWorkspaceCwd,
  onClose,
  onSubmit,
  ot,
  t
}) => {
  const isCrossProject = Boolean(
    activeWorkspaceCwd &&
      replayTarget?.cwd &&
      activeWorkspaceCwd.replace(/\\/g, "/").toLowerCase() !== replayTarget.cwd.replace(/\\/g, "/").toLowerCase()
  );

  return (
    <>
      {replayOpen && (
        <form
          onSubmit={onSubmit}
          data-testid="obs-replay-form"
          className="space-y-3 rounded-xl border border-[var(--accent-primary)]/40 bg-[var(--bg-canvas)] p-4"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2 text-[13px] font-semibold text-[var(--text-primary)]">
              <Play className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
              <span>{ot("obs.replay.panelTitle")}</span>
              {replayTarget?.label && (
                <span
                  data-testid="obs-replay-locked-project"
                  title={replayTarget.cwd}
                  className="max-w-[260px] truncate rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10.5px] font-normal text-[var(--text-secondary)]"
                >
                  {replayTarget.unscoped ? `${replayTarget.label} · ${ot("obs.replay.unscopedProject")}` : replayTarget.label}
                </span>
              )}
            </div>
            <button
              type="button"
              aria-label={t("common.close")}
              onClick={onClose}
              className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                {ot("obs.replay.targetModel")}
              </label>
              <EquaxisSelect
                size="sm"
                mono
                ariaLabel={ot("obs.replay.targetModel")}
                value={replayModelKey}
                onChange={(next) => setReplayModelKey(next)}
                className="w-full"
                options={[
                  { value: "", label: ot("obs.replay.defaultModelOption") },
                  ...models.map((item) => ({
                    value: `${item.provider}::${item.id}`,
                    label: `${item.provider} / ${item.id}`
                  }))
                ]}
              />
              {isCrossProject && (
                <p className="mt-1 text-[10.5px] text-[var(--text-muted)]">
                  {ot("obs.replay.crossProjectModelHint")}
                </p>
              )}
            </div>
            <div>
              <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                {ot("obs.replay.permissionMode")}
              </label>
              <EquaxisSelect
                size="sm"
                mono
                ariaLabel={ot("obs.replay.permissionMode")}
                value={replayPermission}
                onChange={(next) => setReplayPermission(next as PermissionMode)}
                className="w-full"
                options={[
                  { value: "plan", label: `plan (${ot("obs.replay.permPlanHint")})` },
                  { value: "dontAsk", label: `dontAsk (${ot("obs.replay.permDontAskHint")})` },
                  { value: "default", label: `default (${ot("obs.replay.permDefaultHint")})` }
                ]}
              />
            </div>
          </div>

          <div>
            <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
              {ot("obs.replay.promptLabel")}
            </label>
            <textarea
              rows={3}
              value={replayPrompt}
              onChange={(e) => setReplayPrompt(e.target.value)}
              placeholder={ot("obs.replay.promptPlaceholder")}
              className="w-full resize-y rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] p-2.5 text-[12.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
            />
          </div>

          {replayError && (
            <div className="rounded-lg border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3 py-2 text-[12px] text-[var(--status-danger)]">
              {replayError}
            </div>
          )}

          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-[var(--text-muted)]">{ot("obs.replay.safetyHint")}</span>
            <button
              type="submit"
              disabled={replaying || !replayPrompt.trim()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
            >
              {replaying ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
              <span>{replaying ? ot("obs.replay.runningBtn") : ot("obs.replay.runBtn")}</span>
            </button>
          </div>
        </form>
      )}

      {!hasActiveTrace && replayResult && (
        <div
          data-testid="obs-standalone-replay-result"
          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 text-[12px] text-[var(--text-secondary)]"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px]">
            <span className={replayResult.ok ? "text-[var(--status-ok)]" : "text-[var(--status-danger)]"}>
              {replayResult.ok ? "OK" : replayResult.error || "ERROR"}
            </span>
            <span className="text-[var(--text-muted)]">
              {formatDuration(replayResult.durationMs)} ·{" "}
              {formatTokens(replayResult.usage.inputTokens + replayResult.usage.outputTokens)} tok ·{" "}
              {formatCost(replayResult.costUsd)}
            </span>
          </div>
          {replayResult.error && (
            <div className="mt-1.5 font-mono text-[11px] text-[var(--status-danger)]">{replayResult.error}</div>
          )}
        </div>
      )}
    </>
  );
};
