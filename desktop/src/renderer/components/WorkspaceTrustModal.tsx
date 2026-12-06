import React from "react";
import { ShieldAlert, ShieldCheck, X } from "lucide-react";
import type { WorkspaceTrustStatus } from "@shared/protocol";

export interface WorkspaceTrustModalProps {
  locale: "zh" | "en";
  status: WorkspaceTrustStatus;
  submitting: boolean;
  onTrust: () => void;
  onKeepRestricted: () => void;
}

/**
 * 工作区可执行配置信任拦截对话框：
 * 当切入包含 `.pi/hooks.json` / `.pi/mcp.json` / 自定义 `.pi/extensions` 的未受信目录时阻塞提示。
 */
export const WorkspaceTrustModal: React.FC<WorkspaceTrustModalProps> = ({
  locale,
  status,
  submitting,
  onTrust,
  onKeepRestricted
}) => {
  const isZh = locale === "zh";
  const fingerprintChanged = status.reason === "git_fingerprint_changed";

  return (
    <div
      data-testid="workspace-trust-modal"
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
    >
      <div className="w-full max-w-lg rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-5 text-[var(--text-primary)] shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5 text-[var(--status-warn)]">
            <ShieldAlert className="h-5 w-5 shrink-0" />
            <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">
              {isZh
                ? fingerprintChanged
                  ? "检测到工作区仓库来源变更，需重新确认信任"
                  : "工作区包含可执行项目配置，需确认是否信任"
                : fingerprintChanged
                  ? "Workspace Git Origin Changed — Re-confirm Trust"
                  : "Trust This Workspace?"}
            </h2>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onKeepRestricted}
            aria-label={isZh ? "保持受限并关闭" : "Keep restricted and close"}
            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="mt-2.5 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
          {isZh
            ? "Equaxis 在当前工作区检测到可自动执行外部命令或工具的项目级配置文件。在您显式信任前，项目级 Hooks 将保持拦截跳过；若来源可疑，请保持受限。"
            : "Equaxis detected executable project-level configuration in this workspace. Project hooks remain blocked until you explicitly trust this folder."}
        </p>

        <div className="mt-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3 text-[11.5px]">
          <div className="truncate font-mono text-[var(--text-primary)]" title={status.cwd}>
            {status.cwd}
          </div>
          {status.riskItems.length > 0 && (
            <ul className="mt-2 flex flex-wrap gap-1.5">
              {status.riskItems.map((item) => (
                <li
                  key={item}
                  className="rounded-md border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--status-warn)]"
                >
                  {item}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-end gap-2.5">
          <button
            type="button"
            data-testid="workspace-trust-restrict-btn"
            disabled={submitting}
            onClick={onKeepRestricted}
            className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            {isZh ? "保持受限（跳过项目钩子）" : "Keep restricted (skip hooks)"}
          </button>
          <button
            type="button"
            data-testid="workspace-trust-approve-btn"
            disabled={submitting}
            onClick={onTrust}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            <span>{isZh ? "信任此工作区" : "Trust workspace"}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
