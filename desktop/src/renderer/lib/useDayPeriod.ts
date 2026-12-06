import { useEffect, useState } from "react";
import { DAY_PERIOD_REFRESH_MS, type DayPeriod, resolveDayPeriod } from "./welcome-copy";

/**
 * 订阅本地昼夜时段变化；仅在跨越早/午/晚/深夜边界时更新 React 状态。
 */
export function useDayPeriod(): DayPeriod {
  const [period, setPeriod] = useState<DayPeriod>(() => resolveDayPeriod());

  useEffect(() => {
    const syncPeriod = () => {
      const next = resolveDayPeriod();
      setPeriod((prev) => (prev === next ? prev : next));
    };
    const timer = window.setInterval(syncPeriod, DAY_PERIOD_REFRESH_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, []);

  return period;
}
