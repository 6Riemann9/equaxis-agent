import { BellRing, Check, CheckCheck, Clock, Inbox, MessageSquare, RefreshCw, ShieldOff, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { PaPersonalSnapshot } from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { useT } from "../../lib/i18n";
import { isImeComposingKeyEvent } from "../../lib/useImeSafeEnter";
import { useDesktopStore } from "../../store/useDesktopStore";
import { PersonalEcosystemSection } from "./PersonalEcosystemSection";

const CARD_CLS =
  "rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3";
const INPUT_CLS =
  "rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-primary)] focus:outline-none";
const BTN_SECONDARY_CLS =
  "inline-flex items-center gap-1.5 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]";
const BTN_PRIMARY_CLS =
  "inline-flex items-center gap-1.5 rounded-[6px] bg-[var(--accent-primary)] px-3 py-1.5 text-[12px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50";

export function PersonalHomePanel() {
  const locale = useDesktopStore((s) => s.locale);
  const switchWorkspace = useDesktopStore((s) => s.switchWorkspace);
  const setTopMode = useDesktopStore((s) => s.setTopMode);
  const setSidebarView = useDesktopStore((s) => s.setSidebarView);
  const t = useT(locale);

  const [snapshot, setSnapshot] = useState<PaPersonalSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [subTab, setSubTab] = useState<"overview" | "ecosystem">("overview");
  const [todoTitle, setTodoTitle] = useState("");
  const [remTitle, setRemTitle] = useState("");
  const [remWhen, setRemWhen] = useState("in 15m");

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await getDesktopClient().paPersonalSnapshot({});
      setSnapshot(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("vm.personal.loadError"));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const openPersonalChat = async () => {
    if (!snapshot?.layout?.workspaceDir) return;
    await switchWorkspace(snapshot.layout.workspaceDir);
    setTopMode("chat");
    setSidebarView("sessions");
  };

  const handleAddTodo = async () => {
    const clean = todoTitle.trim();
    if (!clean) return;
    setError(null);
    try {
      await getDesktopClient().paPersonalTodoAction({ action: "create", title: clean });
      setTodoTitle("");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("vm.personal.loadError"));
    }
  };

  const handleAddReminder = async () => {
    const cleanTitle = remTitle.trim();
    const cleanWhen = remWhen.trim();
    if (!cleanTitle || !cleanWhen) return;
    setError(null);
    try {
      await getDesktopClient().paPersonalReminderAction({
        action: "create",
        title: cleanTitle,
        schedule: cleanWhen
      });
      setRemTitle("");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("vm.personal.loadError"));
    }
  };

  return (
    <div data-testid="personal-home-panel" className="space-y-4">
      <section className={CARD_CLS}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">{t("vm.personal.title")}</h2>
              {snapshot && (
                <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                  {snapshot.profile.nodeRole === "primary"
                    ? t("vm.personal.rolePrimary")
                    : t("vm.personal.roleExecutor")}
                </span>
              )}
            </div>
            <p className="text-[12.5px] text-[var(--text-secondary)]">{t("vm.personal.subtitle")}</p>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" className={BTN_PRIMARY_CLS} onClick={() => void openPersonalChat()} disabled={!snapshot}>
              <MessageSquare aria-hidden className="h-3.5 w-3.5" />
              <span>{t("vm.personal.openChat")}</span>
            </button>
            <button
              type="button"
              className={BTN_SECONDARY_CLS}
              aria-label={t("vm.personal.refresh")}
              onClick={() => void refresh()}
              disabled={loading}
            >
              <RefreshCw aria-hidden className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </button>
          </div>
        </div>
        {error && (
          <div className="rounded-[6px] border border-[var(--status-error)]/35 bg-[var(--status-error-soft)] px-3 py-2 text-[12px] text-[var(--status-error)]">
            {error}
          </div>
        )}
        <div className="flex items-center gap-1.5 border-t border-[var(--border-subtle)] pt-2.5">
          <button
            type="button"
            className={subTab === "overview" ? BTN_PRIMARY_CLS : BTN_SECONDARY_CLS}
            onClick={() => setSubTab("overview")}
          >
            {t("vm.personal.tabOverview")}
          </button>
          <button
            type="button"
            className={subTab === "ecosystem" ? BTN_PRIMARY_CLS : BTN_SECONDARY_CLS}
            onClick={() => setSubTab("ecosystem")}
          >
            {t("vm.personal.tabEcosystem")}
          </button>
        </div>
      </section>

      {subTab === "ecosystem" ? (
        <PersonalEcosystemSection onChanged={() => void refresh()} />
      ) : (
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className={CARD_CLS}>
          <h3 className="text-[13.5px] font-semibold text-[var(--text-primary)]">{t("vm.personal.todosTitle")}</h3>
          <div className="flex gap-2">
            <input
              type="text"
              value={todoTitle}
              onChange={(e) => setTodoTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isImeComposingKeyEvent(e)) void handleAddTodo();
              }}
              placeholder={t("vm.personal.todoPlaceholder")}
              className={`${INPUT_CLS} flex-1`}
            />
            <button type="button" className={BTN_PRIMARY_CLS} onClick={() => void handleAddTodo()} disabled={!todoTitle.trim()}>
              {t("vm.personal.add")}
            </button>
          </div>
          <div className="space-y-1.5">
            {!snapshot?.todos?.length ? (
              <p className="text-[12px] text-[var(--text-muted)]">{t("vm.personal.emptyTodos")}</p>
            ) : (
              snapshot.todos.map((todo) => (
                <div
                  key={todo.id}
                  className="flex items-center justify-between gap-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-2 text-[12.5px]"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-[var(--text-primary)]">{todo.title}</div>
                    {todo.waitCondition && (
                      <div className="truncate text-[11px] text-[var(--text-muted)]">{todo.waitCondition}</div>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      className={BTN_SECONDARY_CLS}
                      aria-label={t("vm.personal.markDone")}
                      onClick={() =>
                        void getDesktopClient()
                          .paPersonalTodoAction({ action: "update", id: todo.id, lifecycle: "done" })
                          .then(refresh)
                      }
                    >
                      <Check aria-hidden className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      className={BTN_SECONDARY_CLS}
                      aria-label={t("vm.personal.deleteTodo")}
                      onClick={() =>
                        void getDesktopClient()
                          .paPersonalTodoAction({ action: "delete", id: todo.id })
                          .then(refresh)
                      }
                    >
                      <Trash2 aria-hidden className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>

        <section className={CARD_CLS}>
          <h3 className="flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--text-primary)]">
            <BellRing aria-hidden className="h-4 w-4 text-[var(--accent-primary)]" />
            <span>{t("vm.personal.remindersTitle")}</span>
          </h3>
          <div className="flex flex-wrap gap-2">
            <input
              type="text"
              value={remTitle}
              onChange={(e) => setRemTitle(e.target.value)}
              placeholder={t("vm.personal.reminderTitlePlaceholder")}
              className={`${INPUT_CLS} min-w-[140px] flex-1`}
            />
            <input
              type="text"
              value={remWhen}
              onChange={(e) => setRemWhen(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isImeComposingKeyEvent(e)) void handleAddReminder();
              }}
              placeholder={t("vm.personal.reminderWhenPlaceholder")}
              className={`${INPUT_CLS} w-36 font-mono text-[12px]`}
            />
            <button
              type="button"
              className={BTN_PRIMARY_CLS}
              onClick={() => void handleAddReminder()}
              disabled={!remTitle.trim() || !remWhen.trim()}
            >
              {t("vm.personal.add")}
            </button>
          </div>
          <div className="space-y-1.5">
            {!snapshot?.reminders?.length ? (
              <p className="text-[12px] text-[var(--text-muted)]">{t("vm.personal.emptyReminders")}</p>
            ) : (
              snapshot.reminders.map((rem) => (
                <div
                  key={rem.id}
                  className="flex items-center justify-between gap-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-2 text-[12.5px]"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-[var(--text-primary)]">{rem.title}</div>
                    <div className="truncate font-mono text-[11px] text-[var(--text-muted)]">
                      {rem.dueAt} · {rem.status}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      className={BTN_SECONDARY_CLS}
                      onClick={() =>
                        void getDesktopClient()
                          .paPersonalReminderAction({ action: "snooze", id: rem.id, delay: "in 15m" })
                          .then(refresh)
                      }
                    >
                      <Clock aria-hidden className="h-3 w-3" />
                      <span>{t("vm.personal.snooze15m")}</span>
                    </button>
                    <button
                      type="button"
                      className={BTN_SECONDARY_CLS}
                      aria-label={t("vm.personal.ack")}
                      onClick={() =>
                        void getDesktopClient()
                          .paPersonalReminderAction({ action: "ack", id: rem.id })
                          .then(refresh)
                      }
                    >
                      <Check aria-hidden className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      className={BTN_SECONDARY_CLS}
                      aria-label={t("vm.personal.cancelReminder")}
                      onClick={() =>
                        void getDesktopClient()
                          .paPersonalReminderAction({ action: "cancel", id: rem.id })
                          .then(refresh)
                      }
                    >
                      <X aria-hidden className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>

        <section className={CARD_CLS}>
          <div className="flex items-center justify-between gap-2">
            <h3 className="flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--text-primary)]">
              <Inbox aria-hidden className="h-4 w-4 text-[var(--accent-primary)]" />
              <span>{t("vm.personal.inboxTitle")}</span>
            </h3>
            {Boolean(snapshot?.inbox?.some((item) => !item.read)) && (
              <button
                type="button"
                className={BTN_SECONDARY_CLS}
                onClick={() =>
                  void getDesktopClient()
                    .paPersonalInboxAction({ action: "mark_read", all: true })
                    .then(refresh)
                }
              >
                <CheckCheck aria-hidden className="h-3.5 w-3.5" />
                <span>{t("vm.personal.markAllRead")}</span>
              </button>
            )}
          </div>
          <div className="space-y-1.5">
            {!snapshot?.inbox?.length ? (
              <p className="text-[12px] text-[var(--text-muted)]">{t("vm.personal.emptyInbox")}</p>
            ) : (
              snapshot.inbox.slice(0, 12).map((item) => (
                <div
                  key={item.id}
                  className={`rounded-[6px] border border-[var(--border-subtle)] px-2.5 py-2 text-[12.5px] ${
                    item.read ? "bg-[var(--bg-canvas)]/60 text-[var(--text-muted)]" : "bg-[var(--bg-canvas)] text-[var(--text-primary)]"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium">{item.title}</span>
                    <span className="shrink-0 font-mono text-[10.5px] text-[var(--text-muted)]">{item.kind}</span>
                  </div>
                  {item.body && <p className="mt-0.5 line-clamp-2 text-[11.5px] text-[var(--text-secondary)]">{item.body}</p>}
                </div>
              ))
            )}
          </div>
        </section>

        <section className={CARD_CLS}>
          <h3 className="flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--text-primary)]">
            <ShieldOff aria-hidden className="h-4 w-4 text-[var(--accent-primary)]" />
            <span>{t("vm.personal.grantsTitle")}</span>
          </h3>
          <div className="space-y-1.5">
            {!snapshot?.standingGrants?.length ? (
              <p className="text-[12px] text-[var(--text-muted)]">{t("vm.personal.emptyGrants")}</p>
            ) : (
              snapshot.standingGrants.map((grant) => (
                <div
                  key={grant.id}
                  className="flex items-center justify-between gap-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-2 text-[12px]"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-[var(--text-primary)]">{grant.taskId}</div>
                    <div className="truncate font-mono text-[11px] text-[var(--text-muted)]">
                      {grant.allowedTools.join(", ")} · ≤${grant.maxRunBudgetUsd}/${grant.maxTotalBudgetUsd}
                    </div>
                  </div>
                  <button
                    type="button"
                    className={BTN_SECONDARY_CLS}
                    onClick={() =>
                      void getDesktopClient()
                        .paPersonalGrantRevoke({ id: grant.id, reason: "desktop_ui_revoke" })
                        .then(refresh)
                    }
                  >
                    {t("vm.personal.revokeGrant")}
                  </button>
                </div>
              ))
            )}
          </div>
        </section>
      </div>
      )}
    </div>
  );
}
