import React, { useEffect, useRef, useState } from "react";
import { ShieldAlert } from "lucide-react";
import type { GoalGateItem, GoalStateSnapshot } from "@shared/protocol";
import { getDesktopClient } from "../lib/client";
import { useT, type Locale } from "../lib/i18n";
import { isImeComposingKeyEvent } from "../lib/useImeSafeEnter";

interface OpenGateView {
  goalObjective: string;
  gate: GoalGateItem;
}

function findOpenUserGate(snapshot: GoalStateSnapshot | null): OpenGateView | null {
  const active = snapshot?.active;
  if (!active || active.completedAt) return null;
  const gate = active.gates.find(
    (g) => g.kind === "user_gate" && (g.status === "open" || g.status === "blocked")
  );
  if (!gate) return null;
  return { goalObjective: active.objective, gate };
}

/** 运行时活跃长程目标的阻塞人机解门条（仅在存在待确认 user_gate 时呈现） */
export const GoalGateInlineBar: React.FC<{
  cwd: string;
  locale: Locale;
  widthClass: string;
  className?: string;
}> = ({ cwd, locale, widthClass, className = "" }) => {
  const t = useT(locale);
  const [openGate, setOpenGate] = useState<OpenGateView | null>(null);
  const [answer, setAnswer] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const seqRef = useRef(0);
  const activeCwdRef = useRef(cwd);
  activeCwdRef.current = cwd;

  useEffect(() => {
    if (!cwd) {
      setOpenGate(null);
      return;
    }
    const targetCwd = cwd;
    const seq = ++seqRef.current;
    void getDesktopClient()
      .goalGet({ cwd: targetCwd })
      .then((snap) => {
        if (seqRef.current !== seq || activeCwdRef.current !== targetCwd) return;
        setOpenGate(findOpenUserGate(snap));
      })
      .catch(() => {
        // catch-ok: goal gate lookup is best-effort for workspaces without active goal state
      });
  }, [cwd]);

  if (!openGate) return null;

  const submitResolution = async () => {
    const resolution = answer.trim();
    if (!resolution || submitting || !cwd) return;
    const targetCwd = cwd;
    setSubmitting(true);
    try {
      const snap = await getDesktopClient().goalUpdate({
        cwd: targetCwd,
        action: "gate",
        gateName: openGate.gate.name,
        gateStatus: "satisfied",
        resolution
      });
      if (activeCwdRef.current !== targetCwd) return;
      setAnswer("");
      setOpenGate(findOpenUserGate(snap));
    } catch {
      // catch-ok: keep form visible so the user can retry if RPC fails
    } finally {
      if (activeCwdRef.current === targetCwd) setSubmitting(false);
    }
  };

  return (
    <div
      data-testid="goal-gate-inline-bar"
      className={`mx-auto w-full ${widthClass} rounded-xl border border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)]/55 px-3 py-2 text-[11.5px] ${className}`}
    >
      <div className="flex flex-wrap items-center gap-1.5 text-[var(--text-primary)]">
        <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-[var(--status-warn)]" />
        <span className="rounded bg-[var(--status-warn-soft)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--status-warn)]">
          {t("vm.todo.goalGateBadge")}
        </span>
        <span className="truncate font-medium">{openGate.gate.question || openGate.gate.name}</span>
      </div>
      <div className="mt-1.5 flex items-center gap-1.5">
        <input
          value={answer}
          onChange={(e) => setAnswer(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposingKeyEvent(e)) return;
            if (e.key === "Enter") {
              e.preventDefault();
              void submitResolution();
            }
          }}
          placeholder={t("vm.todo.goalGatePlaceholder")}
          className="min-w-0 flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 py-1 text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
        />
        <button
          type="button"
          disabled={submitting || !answer.trim()}
          onClick={() => void submitResolution()}
          className="shrink-0 rounded-lg bg-[var(--accent-primary)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
        >
          {t("vm.todo.goalGateResolve")}
        </button>
      </div>
    </div>
  );
};
