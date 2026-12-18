/**
 * 终端最小化紧凑预览子组件。
 * 在终端分屏最小化期间轻量订阅 PTY 输出并提供快捷命令下发与展开入口。
 */

import React, { useEffect, useRef, useState } from "react";
import { Plus, Send } from "lucide-react";
import { decodeBase64ToUint8Array, encodeUtf8ToBase64, getDesktopClient } from "../../lib/client";
import { useT, type Locale } from "../../lib/i18n";
import { useImeSafeEnter } from "../../lib/useImeSafeEnter";
import {
  registerMountedPtyConsumer,
  sanitizeTerminalReplayOutput
} from "../../lib/terminal-helpers";
import { useDesktopStore, type TerminalTabItem } from "../../store/useDesktopStore";

export interface TerminalCompactPreviewProps {
  cwd: string;
  tabs: TerminalTabItem[];
  activeTab: TerminalTabItem | null;
  locale: Locale;
  onAddTab: () => void;
  onSendToAgent: () => void;
  onRestore?: () => void;
}

/** 终端侧栏/底栏紧凑预览视图，支持回放尾行查看与快捷命令发送 */
export const TerminalCompactPreview: React.FC<TerminalCompactPreviewProps> = ({
  cwd,
  tabs,
  activeTab,
  locale,
  onAddTab,
  onSendToAgent,
  onRestore
}) => {
  const t = useT(locale);
  const appendTerminalOutput = useDesktopStore((s) => s.appendTerminalOutput);
  const markTerminalTabExited = useDesktopStore((s) => s.markTerminalTabExited);
  const outputRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const [cmdDraft, setCmdDraft] = useState("");

  const compactPtyKey = tabs.map((item) => item.ptyId ?? "").join("|");
  useEffect(() => {
    const releases = tabs.map((item) => registerMountedPtyConsumer(item.ptyId));
    return () => {
      for (const release of releases) release();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [compactPtyKey]);

  // 最小化期间轻量保活 PTY 输出订阅，避免恢复分屏后丢失历史输出
  useEffect(() => {
    const api = getDesktopClient();
    const decoders = new Map<string, TextDecoder>();
    const unsubData = api.onPtyData((ev) => {
      if (!tabsRef.current.some((t) => t.ptyId === ev.id)) return;
      try {
        const bytes = decodeBase64ToUint8Array(ev.dataBase64);
        let decoder = decoders.get(ev.id);
        if (!decoder) {
          decoder = new TextDecoder("utf-8", { fatal: false });
          decoders.set(ev.id, decoder);
        }
        const chunk = sanitizeTerminalReplayOutput(decoder.decode(bytes, { stream: true }));
        if (chunk) {
          appendTerminalOutput(ev.id, chunk);
        }
      } catch {
        // catch-ok: 安全跳过后台缓存回放流中受损的 base64 帧
      }
    });
    const unsubExit = api.onPtyExit((ev) => {
      if (!tabsRef.current.some((t) => t.ptyId === ev.id)) return;
      const decoder = decoders.get(ev.id);
      if (decoder) {
        const tail = sanitizeTerminalReplayOutput(decoder.decode());
        if (tail) appendTerminalOutput(ev.id, tail);
        decoders.delete(ev.id);
      }
      markTerminalTabExited(ev.id, ev.code);
    });
    return () => {
      unsubData();
      unsubExit();
    };
  }, [appendTerminalOutput, markTerminalTabExited]);

  const tailText = React.useMemo(() => {
    if (!activeTab?.recentOutput) return "";
    const lines = sanitizeTerminalReplayOutput(activeTab.recentOutput)
      .replace(/\u001b\[[0-9;]*m/g, "")
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+$/, ""))
      .filter((line) => line.trim().length > 0);
    return lines.slice(-10).join("\n");
  }, [activeTab?.recentOutput]);

  useEffect(() => {
    const el = outputRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [tailText]);

  const handleSendCommand = () => {
    const cmd = cmdDraft.trim();
    if (!cmd || !activeTab?.ptyId || activeTab.status !== "ready") return;
    const ptyId = activeTab.ptyId;
    setCmdDraft("");
    void getDesktopClient()
      .ptyWrite({
        id: ptyId,
        dataBase64: encodeUtf8ToBase64(`${cmd}\r`)
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        appendTerminalOutput(ptyId, `\n[PTY write failed: ${msg}]\n`);
      });
  };

  const cmdIme = useImeSafeEnter<HTMLInputElement>({
    allowShiftEnter: true,
    onEnter: handleSendCommand
  });

  const dirName = cwd ? cwd.split(/[/\\]/).filter(Boolean).pop() || cwd : "~";

  if (tabs.length === 0 || !activeTab) {
    return (
      <div className="flex h-full items-center justify-between gap-2.5 px-3 py-2 text-[11px]">
        <div className="min-w-0">
          <div className="truncate font-mono font-medium text-[var(--text-primary)]">
            $ {dirName}
          </div>
          <div className="mt-0.5 truncate text-[10.5px] text-[var(--text-muted)]">
            {t("vm.terminal.noActiveTerminal")}
          </div>
        </div>
        <button
          type="button"
          onClick={() => {
            onAddTab();
            onRestore?.();
          }}
          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent-primary)]/60"
        >
          <Plus className="h-3 w-3 text-[var(--accent-primary)]" />
          <span>{t("vm.terminal.newTabShort")}</span>
        </button>
      </div>
    );
  }

  const dotClass =
    activeTab.status === "ready"
      ? "bg-[var(--status-ok)]"
      : activeTab.status === "connecting"
        ? "bg-[var(--status-warn)] animate-pulse"
        : "bg-[var(--text-muted)]";

  const hasOutput = Boolean(activeTab.recentOutput.trim());
  const canSendCommand = activeTab.status === "ready" && Boolean(activeTab.ptyId);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="flex h-6 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)]/70 bg-[var(--bg-surface)]/55 px-2.5 text-[10.5px]">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
          <span className="truncate font-mono font-medium text-[var(--text-primary)]">
            {activeTab.title}
          </span>
          {tabs.length > 1 && (
            <span className="rounded bg-[var(--bg-hover)] px-1 font-mono text-[9.5px] text-[var(--text-muted)]">
              {tabs.length}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {hasOutput && (
            <button
              type="button"
              onClick={onSendToAgent}
              aria-label={t("a11y.sendTerminalToAgent")}
              title={t("a11y.sendTerminalToAgent")}
              className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--accent-primary)]"
            >
              <Send className="h-3 w-3" />
            </button>
          )}
          {onRestore && (
            <button
              type="button"
              onClick={onRestore}
              className="shrink-0 text-[10.5px] text-[var(--accent-primary)] hover:underline"
            >
              {t("vm.terminal.expand")}
            </button>
          )}
        </div>
      </div>

      <div
        ref={outputRef}
        className="min-h-0 flex-1 overflow-y-auto px-2.5 py-1.5 font-mono text-[10.5px] leading-[1.4]"
      >
        {tailText ? (
          <pre className="whitespace-pre-wrap break-all text-[var(--text-primary)]">
            {tailText}
          </pre>
        ) : (
          <div className="space-y-1">
            <div className="flex items-center gap-1.5 text-[var(--text-primary)]">
              <span className="text-[var(--accent-primary)]">$</span>
              <span className="truncate">{dirName}</span>
            </div>
            <div className="text-[var(--text-muted)]">
              {activeTab.status === "exited"
                ? t("vm.terminal.processExited", { code: activeTab.exitCode ?? 0 })
                : t("vm.terminal.readyAwaiting")}
            </div>
          </div>
        )}
      </div>

      {canSendCommand && (
        <div className="flex shrink-0 items-center gap-1.5 border-t border-[var(--border-subtle)]/70 bg-[var(--bg-surface)]/55 px-2 py-1">
          <span className="font-mono text-[10.5px] text-[var(--accent-primary)]">$</span>
          <input
            type="text"
            value={cmdDraft}
            onChange={(e) => setCmdDraft(e.target.value)}
            onKeyDown={cmdIme.onKeyDown}
            placeholder={t("vm.terminal.runCommandPlaceholder")}
            className="min-w-0 flex-1 bg-transparent font-mono text-[10.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
        </div>
      )}
    </div>
  );
};
