import React from "react";
import { ChevronDown, CircleX, Clock3, GitPullRequest, ShieldCheck } from "lucide-react";
import type { ChatVerification } from "@shared/protocol";
import { type Locale, useT } from "../../lib/i18n";

const states = {
  passed: { icon: ShieldCheck, label: "ccs.verify.passed", color: "text-[var(--status-ok)]" },
  failed: { icon: CircleX, label: "ccs.verify.failed", color: "text-[var(--status-danger)]" },
  revise: { icon: GitPullRequest, label: "ccs.verify.revise", color: "text-[var(--status-warn)]" },
  pending: { icon: Clock3, label: "ccs.verify.pending", color: "text-[var(--text-secondary)]" }
} as const;

export function VerificationCard({ verification, locale, active, children }: {
  verification: ChatVerification;
  locale: Locale;
  active?: boolean;
  children?: React.ReactNode;
}) {
  const t = useT(locale);
  const { status, mode, sha256, criticModel, challengeModel, criticRoute, challengeRoute } = verification;
  const { icon: Icon, label, color } = states[status] ?? states.pending;
  const modelLabel = (model: string, route: ChatVerification["criticRoute"], reason: ChatVerification["criticReason"]) => {
    if (!route) return model;
    const label = t(route === "user" ? "ccs.verify.user" : route === "dynamic" ? "ccs.verify.dynamic" : "ccs.verify.session");
    const detail = reason ? " · " + t(reason.metric === "files" ? "ccs.verify.files" : "ccs.verify.lines") +
      " " + reason.actual + (reason.actual >= reason.threshold ? " ≥ " : " < ") + reason.threshold : "";
    return model + " · " + label + detail;
  };
  return (
    <details open={active || undefined} className="group rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[12.5px] text-[var(--text-primary)]">
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-xl px-3.5 py-2.5 hover:bg-[var(--bg-hover)] focus-visible:outline-[var(--accent-primary)] [&::-webkit-details-marker]:hidden">
        <Icon aria-hidden className={`h-4 w-4 shrink-0 ${color}`} />
        <span>{t(mode === "double-blind" ? "ccs.verify.blind" : "ccs.verify.independent")}</span>
        <strong className={color}>{t(label)}</strong>
        <ChevronDown aria-hidden className="ml-auto h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)] group-open:rotate-180" />
      </summary>
      <div className="space-y-2 border-t border-[var(--border-subtle)] px-3.5 py-2.5 leading-relaxed [overflow-wrap:anywhere]">
        {verification.checks && <ul className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,175px),1fr))] gap-x-4 gap-y-1">
          {(["project","review","oracle","execution"] as const).map(name=>{
            const step = states[verification.checks![name]] ?? states.pending;
            return <li key={name} className="flex items-start justify-between gap-2">
              <span>{t(`ccs.verify.${name}` as const)}</span><span className={step.color}>{t(step.label)}</span>
            </li>;
          })}
        </ul>}
        {children && <div className="whitespace-pre-wrap">{children}</div>}
        {mode === "independent" && <p className="text-[var(--text-secondary)]">{t("ccs.verify.advisory")}</p>}
        {mode === "double-blind" && status === "pending" && !children && (
          <p className="text-[var(--text-secondary)]">{t("ccs.verify.noReceipt")}</p>
        )}
        {status === "passed" && <p className="text-[var(--text-secondary)]">{t("ccs.verify.scope")}</p>}
        {(criticModel || challengeModel || sha256) && (
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs text-[var(--text-secondary)]">
            {criticModel && <><dt>{t("ccs.verify.critic")}</dt><dd>{modelLabel(criticModel, criticRoute,verification.criticReason)}</dd></>}
            {challengeModel && <><dt>{t("ccs.verify.challenge")}</dt><dd>{modelLabel(challengeModel, challengeRoute,verification.challengeReason)}</dd></>}
            {sha256 && <><dt>{t("ccs.verify.digest")}</dt><dd><code>{sha256}</code></dd></>}
          </dl>
        )}
      </div>
    </details>
  );
}
