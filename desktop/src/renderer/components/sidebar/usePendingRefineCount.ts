import { useEffect, useState } from "react";
import { getDesktopClient } from "../../lib/client";

/** 轻量订阅当前工作区待审核 RSI 提案数量（侧栏徽章感知，异常静默降级为 0） */
export function usePendingRefineCount(cwd: string): number {
  const [count, setCount] = useState(0);

  useEffect(() => {
    if (!cwd) {
      setCount(0);
      return;
    }
    let cancelled = false;
    const refresh = () => {
      void getDesktopClient()
        .refineList({ cwd })
        .then((list) => {
          if (!cancelled) {
            setCount(list.filter((item) => item.status === "pending").length);
          }
        })
        .catch(() => {
          // catch-ok: sidebar pending proposal badge is best-effort
        });
    };
    refresh();
    const onUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent<{ cwd?: string; pendingCount?: number }>).detail;
      if (detail && detail.cwd === cwd && typeof detail.pendingCount === "number") {
        setCount(detail.pendingCount);
      } else {
        refresh();
      }
    };
    window.addEventListener("equaxis:refine-updated", onUpdated);
    return () => {
      cancelled = true;
      window.removeEventListener("equaxis:refine-updated", onUpdated);
    };
  }, [cwd]);

  return count;
}
