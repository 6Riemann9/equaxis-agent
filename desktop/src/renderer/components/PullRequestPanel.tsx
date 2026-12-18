import React from "react";
import { CheckCircle2, Clock, ExternalLink, Loader2, RefreshCw, ShieldCheck, Sparkles, XCircle } from "lucide-react";
import { EqIcon } from "./EquaxisIcons";
import type { PrAutoMergeResult, PrAutofixResult, PrCheckItem, PrStatusSnapshot } from "@shared/protocol";
import { getDesktopClient } from "../lib/client";
import type { useT } from "../lib/i18n";

function renderCheckStatusIcon(status: PrCheckItem["status"], className = "h-3.5 w-3.5") {
  switch (status) {
    case "pass":
      return <CheckCircle2 className={`${className} shrink-0 text-[var(--status-ok)]`} />;
    case "fail":
      return <XCircle className={`${className} shrink-0 text-[var(--status-danger)]`} />;
    case "pending":
      return <Clock className={`${className} shrink-0 text-[var(--status-warn)]`} />;
    default:
      return <Clock className={`${className} shrink-0 text-[var(--text-muted)]`} />;
  }
}

interface PullRequestPanelProps {
  t: ReturnType<typeof useT>;
  prStatus: PrStatusSnapshot;
  prLoading: boolean;
  ciTone: string;
  equaxisGatePassed: boolean;
  autofixLoading: boolean;
  autofixResult: PrAutofixResult | null;
  draftInserted: boolean;
  autoMergeEnabled: boolean;
  autoMergeLoading: boolean;
  autoMergeResult: PrAutoMergeResult | null;
  onRefresh: () => void;
  onTriggerAutofix: () => void;
  onInsertDraft: (prompt: string) => void;
  onToggleAutoMerge: () => void;
  onExecuteAutoMerge: () => void;
}

export default function PullRequestPanel({
  t, prStatus, prLoading, ciTone, equaxisGatePassed,
  autofixLoading, autofixResult, draftInserted,
  autoMergeEnabled, autoMergeLoading, autoMergeResult,
  onRefresh, onTriggerAutofix, onInsertDraft, onToggleAutoMerge, onExecuteAutoMerge
}: PullRequestPanelProps) {
  const api = getDesktopClient();
  return (
    <>
      {/* PR Header */}
      <div className="flex items-start justify-between gap-2 border-b border-[var(--border-subtle)] pb-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="font-mono text-[11px] font-semibold text-[var(--accent-primary)]">
              #{prStatus.number}
            </span>
            <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
              {prStatus.isDraft ? "DRAFT" : prStatus.state}
            </span>
            <span className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
              {prStatus.headRefName || prStatus.branch} → {prStatus.baseRefName || "main"}
            </span>
          </div>
          <button
            type="button"
            onClick={() => {
              if (prStatus.url && /^https?:\/\//i.test(prStatus.url)) {
                void api.openExternal?.(prStatus.url);
              }
            }}
            className="mt-1 flex w-full items-center gap-1 text-left text-[12.5px] font-medium text-[var(--text-primary)] hover:text-[var(--accent-primary)]"
            title={prStatus.title || prStatus.url}
          >
            <span className="truncate">{prStatus.title || `PR #${prStatus.number}`}</span>
            {prStatus.url && <ExternalLink className="h-3 w-3 shrink-0 opacity-70" />}
          </button>
        </div>
        <button
          type="button"
          onClick={onRefresh}
          disabled={prLoading}
          title={t("vm.topNav.refreshPr")}
          aria-label={t("vm.topNav.refreshPr")}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${prLoading ? "animate-spin" : ""}`} />
        </button>
      </div>

      {/* 4-Gate Status Strip */}
      <div className="mt-2.5 grid grid-cols-2 gap-1.5 text-[11px]">
        <div className="flex items-center justify-between rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 py-1">
          <span className="text-[var(--text-muted)]">CI</span>
          <span className={`font-medium ${ciTone}`}>
            {prStatus.ciStatus === "pass"
              ? t("vm.topNav.ciPassed")
              : prStatus.ciStatus === "fail"
                ? t("vm.topNav.ciFailed", { count: prStatus.checksSummary.failed })
                : prStatus.ciStatus === "pending"
                  ? t("vm.topNav.ciPending")
                  : t("vm.topNav.ciNone")}
          </span>
        </div>
        <div className="flex items-center justify-between rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 py-1">
          <span className="text-[var(--text-muted)]">{t("vm.topNav.reviewLabel")}</span>
          <span
            className={`font-medium ${
              prStatus.reviewDecision === "APPROVED" &&
              prStatus.unresolvedCommentCount === 0
                ? "text-[var(--status-ok)]"
                : prStatus.reviewDecision === "CHANGES_REQUESTED" ||
                    prStatus.unresolvedCommentCount > 0
                  ? "text-[var(--status-warn)]"
                  : "text-[var(--text-secondary)]"
            }`}
          >
            {prStatus.reviewDecision}
          </span>
        </div>
        <div className="flex items-center justify-between rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 py-1">
          <span className="text-[var(--text-muted)]">{t("vm.topNav.mergeLabel")}</span>
          <span
            className={`font-medium ${
              prStatus.mergeable === "MERGEABLE"
                ? "text-[var(--status-ok)]"
                : prStatus.mergeable === "CONFLICTING"
                  ? "text-[var(--status-danger)]"
                  : "text-[var(--text-muted)]"
            }`}
          >
            {prStatus.mergeable}
          </span>
        </div>
        <div className="flex items-center justify-between rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 py-1">
          <span className="text-[var(--text-muted)]">Equaxis</span>
          <span
            className={`font-medium ${
              equaxisGatePassed
                ? "text-[var(--status-ok)]"
                : "text-[var(--status-warn)]"
            }`}
          >
            {equaxisGatePassed
              ? t("vm.topNav.gateOk")
              : t("vm.topNav.gateNotReady")}
          </span>
        </div>
      </div>

      {/* Checks List */}
      <div className="mt-2.5">
        <div className="mb-1 flex items-center justify-between text-[11px] text-[var(--text-muted)]">
          <span>
            {t("vm.topNav.checksCount", {
              passed: prStatus.checksSummary.passed,
              total: prStatus.checksSummary.total
            })}
          </span>
          <span>
            {t("vm.topNav.unresolvedCount", { count: prStatus.unresolvedCommentCount })}
          </span>
        </div>
        {prStatus.checks.length > 0 ? (
          <div className="max-h-[120px] space-y-1 overflow-y-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 p-1.5">
            {prStatus.checks.map((item, idx) => (
              <div
                key={`${item.name}-${idx}`}
                className="flex items-center justify-between gap-2 rounded px-1.5 py-0.5 text-[11px] hover:bg-[var(--bg-hover)]"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  {renderCheckStatusIcon(item.status, "h-3 w-3")}
                  <span className="truncate text-[var(--text-primary)]">{item.name}</span>
                </div>
                <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                  {item.conclusion || item.status}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 px-2.5 py-2 text-[11px] text-[var(--text-muted)]">
            {t("vm.topNav.noCiChecks")}
          </div>
        )}
      </div>

      {/* /autofix-pr 诊断修复 */}
      <div className="mt-2.5 border-t border-[var(--border-subtle)] pt-2.5">
        <button
          type="button"
          data-testid="pr-autofix-btn"
          onClick={onTriggerAutofix}
          disabled={autofixLoading}
          className="flex w-full items-center justify-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] transition-all hover:bg-[var(--bg-active)] active:scale-[0.98] disabled:opacity-60"
        >
          {autofixLoading ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Sparkles className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          )}
          <span>
            {t("vm.topNav.runAutofix")}
          </span>
        </button>

        {autofixResult && (
          <div
            data-testid="pr-autofix-summary"
            className={`mt-2 rounded-md border p-2 text-[11px] ${
              autofixResult.blocked
                ? "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70"
            }`}
          >
            <div className="font-medium text-[var(--text-primary)]">
              {autofixResult.summary}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
              <span>Worktree: {autofixResult.worktreeBranch}</span>
              <span>
                Rounds: {autofixResult.currentRound}/{autofixResult.maxRounds}
              </span>
              <span>
                Budget: ${autofixResult.costBrake.spentUsd.toFixed(2)}/
                ${autofixResult.costBrake.maxCostUsd.toFixed(2)}
              </span>
            </div>
            {autofixResult.steps.length > 0 && (
              <ul className="mt-1.5 space-y-0.5 text-[10.5px] text-[var(--text-secondary)]">
                {autofixResult.steps.slice(0, 3).map((step, i) => (
                  <li key={step.id} className="truncate">
                    {i + 1}. {step.title}
                  </li>
                ))}
              </ul>
            )}
            {autofixResult.prompt && !autofixResult.blocked && (
              <div className="mt-1.5 flex items-center justify-between gap-2">
                <span className="text-[10.5px] text-[var(--status-ok)]">
                  {draftInserted
                    ? t("vm.topNav.insertedComposer")
                    : t("vm.topNav.planReady")}
                </span>
                <button
                  type="button"
                  onClick={() => onInsertDraft(autofixResult.prompt)}
                  className="rounded border border-[var(--border-strong)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  {t("vm.topNav.openInComposer")}
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 受控 Auto-Merge 门禁（默认关闭） */}
      <div className="mt-2.5 border-t border-[var(--border-subtle)] pt-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <ShieldCheck className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            <span className="text-[11.5px] font-medium">
              {t("vm.topNav.autoMergeTitle")}
            </span>
            <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
              {autoMergeEnabled
                ? t("vm.topNav.autoMergeEnabled")
                : t("vm.topNav.autoMergeOff")}
            </span>
          </div>
          <button
            type="button"
            role="switch"
            data-testid="pr-automerge-switch"
            aria-checked={autoMergeEnabled}
            aria-label={t("vm.topNav.autoMergeSwitchAria")}
            onClick={onToggleAutoMerge}
            className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors ${
              autoMergeEnabled
                ? "border-[var(--status-ok)] bg-[var(--status-ok)]/85"
                : "border-[var(--border-strong)] bg-[var(--bg-elevated)]"
            }`}
          >
            <span
              className={`inline-block h-3.5 w-3.5 transform rounded-full shadow-sm transition-transform ${
                autoMergeEnabled
                  ? "translate-x-4 bg-white"
                  : "translate-x-0.5 bg-[var(--text-primary)]"
              }`}
            />
          </button>
        </div>

        {autoMergeEnabled && (
          <div className="mt-2 space-y-1.5">
            <div className="grid grid-cols-2 gap-1 text-[10.5px] text-[var(--text-secondary)]">
              <span>
                {prStatus.ciStatus === "pass" ? "✓" : "✕"} {t("vm.topNav.ciGreen")}
              </span>
              <span>
                {prStatus.reviewDecision === "APPROVED" &&
                prStatus.unresolvedCommentCount === 0
                  ? "✓"
                  : "✕"}{" "}
                {t("vm.topNav.approvedClean")}
              </span>
              <span>
                {equaxisGatePassed ? "✓" : "✕"}{" "}
                {t("vm.topNav.equaxisGate")}
              </span>
              <span>
                {prStatus.mergeable === "MERGEABLE" ? "✓" : "✕"}{" "}
                {t("vm.topNav.mergeable")}
              </span>
            </div>

            <button
              type="button"
              data-testid="pr-automerge-exec-btn"
              onClick={onExecuteAutoMerge}
              disabled={autoMergeLoading}
              className="flex w-full items-center justify-center gap-1.5 rounded-md bg-[var(--accent-primary)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--accent-ink)] transition-opacity hover:opacity-90 disabled:opacity-60"
            >
              {autoMergeLoading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <EqIcon name="git-merge" size={14} className="h-3.5 w-3.5" />
              )}
              <span>
                {t("vm.topNav.verifyAutoMerge")}
              </span>
            </button>
          </div>
        )}

        {autoMergeResult && (
          <div
            data-testid="pr-automerge-result"
            className={`mt-2 rounded-md border p-2 text-[11px] ${
              autoMergeResult.merged
                ? "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                : "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
            }`}
          >
            {autoMergeResult.merged ? (
              <div>
                {t("vm.topNav.mergedPr", { number: autoMergeResult.prNumber ?? "" })}
              </div>
            ) : (
              <div className="space-y-0.5">
                <div className="font-medium">
                  {t("vm.topNav.autoMergeBlocked")}
                </div>
                {autoMergeResult.reasons.map((reason, idx) => (
                  <div key={idx} className="text-[10.5px]">
                    • {reason}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </>
  );
}
