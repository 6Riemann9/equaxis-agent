import { useEffect, useState } from "react";
import { redactSessionPreview } from "@shared/session-naming";
import type { ChatMessage } from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { isAskUserApprovalItem } from "../../lib/approval-display";
import { useT, type I18nKey } from "../../lib/i18n";
import { hasLocalHistory, matchingSession, matchesHistory, taskSummary, type CenterAction, type TaskRow } from "../../lib/task-center";
import { useDesktopStore } from "../../store/useDesktopStore";
import { VerificationCard } from "../chat/VerificationCard";

const control = "rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 text-xs hover:bg-[var(--bg-hover)] disabled:opacity-50";

export function ActivityDetails({ row, busy, request }: {
  row: TaskRow; busy: boolean; request: (action: CenterAction) => void
}) {
  const t = useT();
  const {id, path, cwd} = row;
  const owned = useDesktopStore(s => hasLocalHistory(s, row));
  const cached = useDesktopStore(s => owned ? s.messagesBySession[id] : undefined);
  const oldWindow = useDesktopStore(s => owned && s.messageWindowBySession[id]?.hasMoreAfter);
  const graph = useDesktopStore(s => owned && s.taskGraphsBySession[id]?.sessionId === id
    ? s.taskGraphsBySession[id] : undefined);
  const [latest, setLatest] = useState<ChatMessage[]>();
  const [error, setError] = useState(false);
  const loadHistory = owned && !!path && (!cached?.length || !!oldWindow);
  useEffect(() => {
    const state = useDesktopStore.getState();
    if (path && cwd && matchingSession(state, {id, path, cwd})) void state.loadSessionTasks(id, cwd);
  }, [id, path, cwd]);
  useEffect(() => {
    if (!loadHistory || !path) return;
    let current = true;
    setError(false);
    const target = {id, path, cwd};
    // Reading the newest page must not select the session, start a runner or replace a scrolled window.
    void (async () => {
      try {
        const page = await getDesktopClient().sessionsReadRange({
          sessionId: id, sessionPath: path, beforeIndex: Number.MAX_SAFE_INTEGER, limit: 80
        });
        if (!current || !matchingSession(useDesktopStore.getState(), target)) return;
        if (matchesHistory(target, page)) setLatest(page.messages);
        else setError(true);
      } catch { if (current) setError(true); }
    })();
    return () => { current = false; };
  }, [id, path, cwd, loadHistory]);
  const messages = (loadHistory ? latest : cached) ?? [];
  const summary = taskSummary(messages, graph);
  const verification = summary.verification;
  const count = Math.max(row.approvals.length, row.background?.pendingApprovalCount ?? 0);
  return (
    <>
      {row.status === "waiting" && (
        <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3">
          <strong>{count ? t("vm.center.pending", { count }) : t("vm.center.check")}</strong>
          {row.approvals.map(item => (
            <div key={item.id} className="space-y-1.5">
              <p className="font-medium">{item.toolName} · {item.risk}</p>
              <div className="whitespace-pre-wrap">{redactSessionPreview(item.summary)}</div>
              {isAskUserApprovalItem(item) || !item.cwd || !item.sessionId
                ? <p>{t("vm.center.check")}</p> :
                <div className="flex flex-wrap gap-2">
                  <button type="button" className={control} disabled={busy}
                    onClick={() => request({type:"deny", approval:item})}>{t("vm.center.deny")}</button>
                  <button type="button" className={control} disabled={busy || item.risk.trim().toLowerCase() === "blocked"}
                    onClick={() => request({type:"approve", approval:item})}>{t("vm.center.approve")}</button>
                </div>}
            </div>
          ))}
        </div>
      )}
      {loadHistory && !latest && <p>{t(error ? "vm.center.readFailed" : "vm.center.loading")}</p>}
      {summary.last && <div><span className="mr-2 text-[var(--text-secondary)]">{t("vm.center.activity")}</span>{summary.last}</div>}
      {summary.tokens !== undefined && (
        <div className="flex flex-wrap gap-2 text-[var(--text-secondary)]">
          {t("vm.center.usage", {count: Math.min(messages.length, 80)})}
          <span className="font-mono text-[var(--text-primary)]">{summary.tokens.toLocaleString()} tokens</span>
          {summary.cost !== undefined && <span className="font-mono">$ {summary.cost.toFixed(5)}</span>}
        </div>
      )}
      {graph && summary.count > 0 && <div className="space-y-1">
        <strong>{t("vm.center.progress", {done:summary.completed, total:summary.count})}</strong>
        {graph.items.map(item => (
          <div key={item.id}>
            <span className="mr-2 font-medium text-[var(--text-secondary)]">{t(("vm.center.status_" + item.status) as I18nKey)}</span>
            {redactSessionPreview(item.title)}
            {item.evidence && <p className="whitespace-pre-wrap text-[var(--text-secondary)]">{redactSessionPreview(item.evidence)}</p>}
          </div>
        ))}
      </div>}
      {verification && <VerificationCard locale={t.locale} verification={verification}>
        {messages.findLast(message => message.verification === verification)?.text}
      </VerificationCard>}
    </>
  );
}
