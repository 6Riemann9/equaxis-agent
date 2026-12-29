import React, { useState } from "react";
import { BellRing, Check, CloudOff, Inbox, KeyRound, Lock, RefreshCw, ShieldAlert, Wifi } from "lucide-react";
import type { PaNodeSummary } from "@shared/protocol";
import { selectByLocale } from "@/lib/i18n";
import type { PaPersonalSyncClient, PaWebPersonalSyncState } from "./pa-personal-sync-client";

interface PaWebInboxPaneProps {
  locale: "zh" | "en";
  nodes: PaNodeSummary[];
  personalState: PaWebPersonalSyncState;
  personalClient: PaPersonalSyncClient;
  onJumpToNodeChat: (nodeId: string) => void;
}

const CARD_CLS =
  "rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3";
const INPUT_CLS =
  "rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-primary)] focus:outline-none";

/** PA Web 统一收件箱与个人管家视图（支持主节点离线降级提示、端到端解密快照与低风险离线待办入队） */
export const PaWebInboxPane: React.FC<PaWebInboxPaneProps> = ({
  locale,
  nodes,
  personalState,
  personalClient,
  onJumpToNodeChat
}) => {
  const [keyInput, setKeyInput] = useState("");
  const [todoText, setTodoText] = useState("");
  const [remTitle, setRemTitle] = useState("");
  const [remWhen, setRemWhen] = useState("in 15m");
  const [actionErr, setActionErr] = useState<string | null>(null);

  const primaryNode = personalState.primaryNodeId
    ? nodes.find((n) => n.nodeId === personalState.primaryNodeId)
    : nodes.find((n) => n.online) ?? nodes[0];
  const primaryOnline = Boolean(primaryNode?.online);
  const pendingApprovalNodes = nodes.filter((n) => (n.pendingApprovalCount ?? 0) > 0);

  const handleSaveKey = async () => {
    setActionErr(null);
    try {
      await personalClient.setSyncKey(keyInput);
      setKeyInput("");
    } catch (err) {
      setActionErr(err instanceof Error ? err.message : "Invalid key");
    }
  };

  const handleQueueTodo = async () => {
    const title = todoText.trim();
    if (!title) return;
    setActionErr(null);
    try {
      await personalClient.enqueueLowRiskOp("todo_create", { title, priority: "normal" });
      setTodoText("");
    } catch (err) {
      setActionErr(err instanceof Error ? err.message : "Failed to queue todo");
    }
  };

  const handleQueueReminder = async () => {
    const title = remTitle.trim();
    const schedule = remWhen.trim();
    if (!title || !schedule) return;
    setActionErr(null);
    try {
      await personalClient.enqueueLowRiskOp("reminder_create", { title, schedule });
      setRemTitle("");
    } catch (err) {
      setActionErr(err instanceof Error ? err.message : "Failed to queue reminder");
    }
  };

  return (
    <div data-testid="pa-web-inbox-pane" className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
      <div className="mx-auto max-w-4xl space-y-4">
        <section className={CARD_CLS}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {primaryOnline ? (
                <Wifi aria-hidden className="h-4 w-4 text-[var(--status-ok)]" />
              ) : (
                <CloudOff aria-hidden className="h-4 w-4 text-[var(--status-warn)]" />
              )}
              <span className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                {primaryOnline
                  ? selectByLocale(locale, "主节点在线 · 实时执行与同步可用", "Primary node online · live sync active")
                  : selectByLocale(
                      locale,
                      "主节点离线 · 仅可查看缓存并暂存低风险待办/提醒，高危审批需在线确认",
                      "Primary node offline · cached view & low-risk outbox only; approvals require online node"
                    )}
              </span>
            </div>
            <button
              type="button"
              aria-label={selectByLocale(locale, "刷新个人加密快照", "Refresh encrypted personal snapshot")}
              onClick={() => personalClient.requestSnapshot()}
              className="inline-flex h-8 items-center gap-1.5 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              <RefreshCw aria-hidden className="h-3.5 w-3.5" />
              <span>{selectByLocale(locale, "刷新同步", "Sync")}</span>
            </button>
          </div>

          {!personalState.hasKey && (
            <div className="flex flex-wrap items-center gap-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5">
              <KeyRound aria-hidden className="h-4 w-4 text-[var(--accent-primary)]" />
              <input
                type="password"
                value={keyInput}
                onChange={(e) => setKeyInput(e.target.value)}
                placeholder={selectByLocale(locale, "粘贴本机 AES-256 个人同步密钥（仅保存在当前浏览器）", "Paste Base64 AES-256 personal sync key (stored locally only)")}
                className={`${INPUT_CLS} min-w-[220px] flex-1`}
              />
              <button
                type="button"
                disabled={!keyInput.trim()}
                onClick={() => void handleSaveKey()}
                className="rounded-[6px] bg-[var(--accent-primary)] px-3 py-1.5 text-[12px] font-medium text-white disabled:opacity-50"
              >
                {selectByLocale(locale, "解锁加密快照", "Unlock")}
              </button>
            </div>
          )}

          {(actionErr || personalState.lastError) && (
            <div className="rounded-[6px] border border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] px-3 py-2 text-[12px] text-[var(--status-warn)]">
              {actionErr || personalState.lastError}
            </div>
          )}
        </section>

        {pendingApprovalNodes.length > 0 && (
          <section className={CARD_CLS}>
            <h3 className="flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--status-warn)]">
              <ShieldAlert aria-hidden className="h-4 w-4" />
              <span>{selectByLocale(locale, "待在线确认的高危审批", "Pending online approvals")}</span>
            </h3>
            <div className="space-y-1.5">
              {pendingApprovalNodes.map((node) => (
                <div
                  key={node.nodeId}
                  className="flex items-center justify-between gap-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[12.5px]"
                >
                  <span>
                    {node.name} · {node.pendingApprovalCount}{" "}
                    {selectByLocale(locale, "项待审批", "pending")}
                  </span>
                  <button
                    type="button"
                    onClick={() => onJumpToNodeChat(node.nodeId)}
                    className="rounded-[6px] bg-[var(--accent-primary)] px-2.5 py-1 text-[12px] font-medium text-white"
                  >
                    {selectByLocale(locale, "前往处理", "Review")}
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}

        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <section className={CARD_CLS}>
            <h3 className="flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--text-primary)]">
              <Lock aria-hidden className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span>{selectByLocale(locale, "个人待办（加密同步）", "Personal todos (E2E encrypted)")}</span>
            </h3>
            <div className="flex gap-2">
              <input
                type="text"
                value={todoText}
                onChange={(e) => setTodoText(e.target.value)}
                placeholder={selectByLocale(locale, "快速记一条待办（离线可排队）...", "Quick todo (queues offline)...")}
                className={`${INPUT_CLS} flex-1`}
              />
              <button
                type="button"
                disabled={!todoText.trim() || !personalState.hasKey}
                onClick={() => void handleQueueTodo()}
                className="rounded-[6px] bg-[var(--accent-primary)] px-3 py-1.5 text-[12px] font-medium text-white disabled:opacity-50"
              >
                {selectByLocale(locale, "记录", "Add")}
              </button>
            </div>
            <div className="space-y-1.5">
              {!personalState.payload?.todos?.length ? (
                <p className="text-[12px] text-[var(--text-muted)]">
                  {selectByLocale(locale, "暂无已同步的个人待办", "No synced personal todos yet")}
                </p>
              ) : (
                personalState.payload.todos.map((todo) => (
                  <div
                    key={todo.id}
                    className="flex items-center justify-between gap-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-2 text-[12.5px]"
                  >
                    <span className="truncate">{todo.title}</span>
                    <button
                      type="button"
                      aria-label={selectByLocale(locale, "标记待办完成", "Mark todo done")}
                      onClick={() =>
                        void personalClient.enqueueLowRiskOp("todo_update", { id: todo.id, lifecycle: "done" })
                      }
                      className="rounded-[6px] border border-[var(--border-subtle)] p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      <Check aria-hidden className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))
              )}
            </div>
          </section>

          <section className={CARD_CLS}>
            <h3 className="flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--text-primary)]">
              <BellRing aria-hidden className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span>{selectByLocale(locale, "零 LLM 独立提醒", "Deterministic reminders")}</span>
            </h3>
            <div className="flex flex-wrap gap-2">
              <input
                type="text"
                value={remTitle}
                onChange={(e) => setRemTitle(e.target.value)}
                placeholder={selectByLocale(locale, "提醒内容...", "Reminder...")}
                className={`${INPUT_CLS} min-w-[120px] flex-1`}
              />
              <input
                type="text"
                value={remWhen}
                onChange={(e) => setRemWhen(e.target.value)}
                className={`${INPUT_CLS} w-28 font-mono text-[12px]`}
              />
              <button
                type="button"
                disabled={!remTitle.trim() || !personalState.hasKey}
                onClick={() => void handleQueueReminder()}
                className="rounded-[6px] bg-[var(--accent-primary)] px-3 py-1.5 text-[12px] font-medium text-white disabled:opacity-50"
              >
                {selectByLocale(locale, "设定", "Set")}
              </button>
            </div>
            <div className="space-y-1.5">
              {!personalState.payload?.reminders?.length ? (
                <p className="text-[12px] text-[var(--text-muted)]">
                  {selectByLocale(locale, "暂无待触发提醒", "No pending reminders")}
                </p>
              ) : (
                personalState.payload.reminders.map((rem) => (
                  <div
                    key={rem.id}
                    className="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-2 text-[12px]"
                  >
                    <div className="truncate font-medium">{rem.title}</div>
                    <div className="truncate font-mono text-[11px] text-[var(--text-muted)]">{rem.dueAt}</div>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>

        <section className={CARD_CLS}>
          <h3 className="flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--text-primary)]">
            <Inbox aria-hidden className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            <span>
              {selectByLocale(locale, "PA 统一收件箱", "PA Inbox")}
              {personalState.outbox.length > 0
                ? ` · ${personalState.outbox.length} ${selectByLocale(locale, "条待同步", "queued")}`
                : ""}
            </span>
          </h3>
          <div className="space-y-1.5">
            {!personalState.payload?.inbox?.length ? (
              <p className="text-[12px] text-[var(--text-muted)]">
                {selectByLocale(locale, "暂无收件箱简报或提醒记录", "No inbox digests or alerts yet")}
              </p>
            ) : (
              personalState.payload.inbox.slice(0, 15).map((item) => (
                <div
                  key={item.id}
                  className="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-2 text-[12.5px]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium">{item.title}</span>
                    <span className="shrink-0 font-mono text-[10.5px] text-[var(--text-muted)]">{item.kind}</span>
                  </div>
                  {item.body && <p className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">{item.body}</p>}
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  );
};
