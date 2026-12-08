import React from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ExternalLink,
  Radar,
  Settings,
  ShieldCheck,
  TerminalSquare,
  Trash2
} from "lucide-react";
import type { PreviewScriptOption } from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { useT } from "../../lib/i18n";
import type { PreviewSurfaceMode } from "./preview-constants";

export const PreviewGlobeMenu: React.FC<{
  scripts: PreviewScriptOption[];
  selectedScript: string;
  isRunning: boolean;
  showLogs: boolean;
  hasVisibleLogs: boolean;
  hasUrl: boolean;
  previewUrl?: string;
  surfaceMode: PreviewSurfaceMode;
  onSelectScript: (scriptName: string) => void;
  onDetectServer: () => void;
  onToggleLogs: () => void;
  onClearLogs: () => void;
  onToggleSurfaceMode: () => void;
  onOpenSettings: () => void;
  onCloseMenu: () => void;
  anchorPos?: { left: number; top: number } | null;
  menuPanelRef?: React.Ref<HTMLDivElement>;
}> = ({
  scripts,
  selectedScript,
  isRunning,
  showLogs,
  hasVisibleLogs,
  hasUrl,
  previewUrl,
  surfaceMode,
  onSelectScript,
  onDetectServer,
  onToggleLogs,
  onClearLogs,
  onToggleSurfaceMode,
  onOpenSettings,
  onCloseMenu,
  anchorPos,
  menuPanelRef
}) => {
  const t = useT();

  const menuBody = (
    <div
      ref={menuPanelRef}
      data-testid="preview-globe-menu"
      style={{
        boxShadow: "var(--shadow-popover)",
        ...(anchorPos ? { position: "fixed", left: anchorPos.left, top: anchorPos.top, zIndex: 60 } : {})
      }}
      className={`eq-modal-enter max-h-[calc(100vh-80px)] w-60 overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-1.5 ${
        anchorPos ? "" : "absolute left-0 top-8 z-40"
      }`}
    >
      {scripts.length > 0 ? (
        <>
          <div className="px-2 py-1 text-[10.5px] font-medium text-[var(--text-muted)]">
            {t("preview.devScriptHeader")}
          </div>
          <div className="max-h-36 overflow-y-auto">
            {scripts.map((item) => {
              const active = selectedScript === item.name;
              return (
                <button
                  key={item.name}
                  type="button"
                  onClick={() => {
                    onSelectScript(item.name);
                    onCloseMenu();
                  }}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
                >
                  <div className="min-w-0">
                    <div className="truncate font-medium">{item.name}</div>
                    <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                      {item.command}
                    </div>
                  </div>
                  {active ? (
                    <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                  ) : null}
                </button>
              );
            })}
          </div>
          <div className="my-1 h-px bg-[var(--border-subtle)]" />
        </>
      ) : null}

      <button
        type="button"
        onClick={() => {
          onCloseMenu();
          onDetectServer();
        }}
        className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
      >
        <Radar className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
        <span>{t("preview.detectDevServer")}</span>
      </button>

      <button
        type="button"
        onClick={() => {
          onToggleLogs();
          onCloseMenu();
        }}
        className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
      >
        <span className="flex items-center gap-2">
          <TerminalSquare className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
          <span>{t("preview.showLogs")}</span>
        </span>
        {showLogs ? <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" /> : null}
      </button>

      <button
        type="button"
        onClick={() => {
          onClearLogs();
          onCloseMenu();
        }}
        disabled={!hasVisibleLogs}
        className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)] disabled:opacity-40"
      >
        <Trash2 className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
        <span>{t("preview.clearVisibleLogs")}</span>
      </button>

      <button
        type="button"
        onClick={() => {
          onCloseMenu();
          if (previewUrl) {
            void getDesktopClient().openExternal?.(previewUrl)?.catch(() => undefined);
          }
        }}
        disabled={!hasUrl || !isRunning}
        className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)] disabled:opacity-40"
      >
        <ExternalLink className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
        <span>{t("preview.openInExternalBrowser")}</span>
      </button>

      <div className="my-1 h-px bg-[var(--border-subtle)]" />

      <button
        type="button"
        onClick={() => {
          onToggleSurfaceMode();
          onCloseMenu();
        }}
        className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
      >
        <span className="flex items-center gap-2">
          <ShieldCheck className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          <span>{t("preview.mcpAppSandboxMenu")}</span>
        </span>
        {surfaceMode === "mcp-app" ? (
          <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
        ) : null}
      </button>

      <div className="my-1 h-px bg-[var(--border-subtle)]" />

      <button
        type="button"
        onClick={() => {
          onCloseMenu();
          onOpenSettings();
        }}
        className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
      >
        <Settings className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
        <span>{t("preview.moreSettings")}</span>
      </button>
    </div>
  );

  if (anchorPos && typeof document !== "undefined") {
    return createPortal(menuBody, document.body);
  }
  return menuBody;
};
