import React, { useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { getDesktopClient } from "../lib/client";
import { useT } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";

/**
 * 顶部导航栏智能刷新/重载按钮：
 * - 单击：若仅前端更新则原地清缓存重载页面；若检测到主进程有新构建则自动优雅重启；
 * - Shift+单击：强制重启整个桌面端应用，加载最新主进程与后端模块。
 */
export const AppReloadButton: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const t = useT(locale);
  const api = getDesktopClient();

  const [reloading, setReloading] = useState(false);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        clearTimeout(resetTimerRef.current);
        resetTimerRef.current = null;
      }
    };
  }, []);

  const handleClick = async (event: React.MouseEvent<HTMLButtonElement>) => {
    if (reloading) return;
    setReloading(true);
    if (resetTimerRef.current !== null) {
      clearTimeout(resetTimerRef.current);
    }
    resetTimerRef.current = setTimeout(() => {
      resetTimerRef.current = null;
      setReloading(false);
    }, 2000);

    const mode = event.shiftKey ? "relaunch" : "smart";
    try {
      if (typeof api.systemReload === "function") {
        await api.systemReload({ mode });
      } else if (typeof window !== "undefined") {
        window.location.reload();
      }
    } catch {
      if (typeof window !== "undefined") {
        window.location.reload();
      }
    }
  };

  return (
    <button
      type="button"
      data-testid="topbar-reload-btn"
      disabled={reloading}
      onClick={(e) => void handleClick(e)}
      title={t("vm.topNav.reloadAppTitle")}
      aria-label={t("vm.topNav.reloadAppAria")}
      className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] transition-all hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.96] disabled:opacity-50"
    >
      <RefreshCw className={`h-3.5 w-3.5 ${reloading ? "animate-spin" : ""}`} />
    </button>
  );
};
