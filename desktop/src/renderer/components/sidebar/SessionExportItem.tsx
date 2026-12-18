import React, { useState } from "react";
import type { DesktopSessionInfo } from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { translate, type Locale } from "../../lib/i18n";
import { EqIcon } from "../EquaxisIcons";

/** 触发单文件浏览器下载 */
export function triggerTextFileDownload(
  fileName: string,
  content: string,
  mimeType = "text/html;charset=utf-8"
): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

/** 导出脱敏 HTML 会话文件并触发浏览器下载 */
export async function exportSessionHtmlAndDownload(sessionId: string): Promise<void> {
  const res = await getDesktopClient().sessionsExport({
    sessionId,
    format: "html"
  });
  triggerTextFileDownload(res.fileName, res.content, "text/html;charset=utf-8");
}

export interface SessionExportItemProps {
  session: DesktopSessionInfo;
  locale: Locale;
  onExportHtml?: (session: DesktopSessionInfo) => void;
  onClose?: () => void;
}

/** 会话上下文菜单中的「导出 HTML（脱敏）」动作项 */
export const SessionExportItem: React.FC<SessionExportItemProps> = ({
  session,
  locale,
  onExportHtml,
  onClose
}) => {
  const [exporting, setExporting] = useState(false);

  const handleClick = async () => {
    if (exporting) return;
    if (onExportHtml) {
      onExportHtml(session);
      onClose?.();
      return;
    }
    setExporting(true);
    try {
      await exportSessionHtmlAndDownload(session.id);
      onClose?.();
    } catch (err) {
      console.warn(
        "[session-export] html export failed:",
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setExporting(false);
    }
  };

  return (
    <button
      type="button"
      data-testid="row-menu-export-html-btn"
      disabled={exporting}
      onClick={() => void handleClick()}
      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)] disabled:opacity-50"
    >
      <EqIcon name="download" size={14} className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
      <span className="truncate">{translate(locale, "chatTools.exportHtml")}</span>
    </button>
  );
};

export interface SessionNewWindowItemProps {
  session: DesktopSessionInfo;
  locale: Locale;
  onClose?: () => void;
}

/** 会话上下文菜单中的「在新窗口打开」动作项 */
export const SessionNewWindowItem: React.FC<SessionNewWindowItemProps> = ({
  session,
  locale,
  onClose
}) => {
  const [opening, setOpening] = useState(false);

  const handleClick = async () => {
    if (opening) return;
    const opener = getDesktopClient().windowOpenSession;
    if (typeof opener !== "function") {
      onClose?.();
      return;
    }
    setOpening(true);
    try {
      await opener({
        sessionId: session.id,
        projectRoot: session.cwd || undefined,
        compact: true
      });
      onClose?.();
    } catch (err) {
      console.warn(
        "[session-new-window] open failed:",
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setOpening(false);
    }
  };

  return (
    <button
      type="button"
      data-testid="row-menu-open-window-btn"
      disabled={opening}
      onClick={() => void handleClick()}
      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)] disabled:opacity-50"
    >
      <EqIcon name="external-link" size={14} className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
      <span className="truncate">{translate(locale, "diag.openInNewWindow")}</span>
    </button>
  );
};
