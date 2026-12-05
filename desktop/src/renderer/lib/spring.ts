import { useEffect, useLayoutEffect, useRef, type DependencyList, type RefObject } from "react";
import type { BrandThemeId } from "@shared/protocol";

export interface SpringParams {
  stiffness: number;
  damping: number;
  mass: number;
}

export interface BrandThemeMeta {
  id: BrandThemeId;
  order: "01" | "02" | "03";
  shortZh: string;
  shortEn: string;
  nameZh: string;
  nameEn: string;
  descZh: string;
  descEn: string;
  isDark: boolean;
  swatchHex: string;
  bgHex: string;
  cardHex: string;
  accentHex: string;
  signalHex: string;
  springs: {
    primary: SpringParams;
    flow: SpringParams;
  };
}

export const BRAND_THEME_META: Record<BrandThemeId, BrandThemeMeta> = {
  obsidian: {
    id: "obsidian",
    order: "01",
    shortZh: "暮墨",
    shortEn: "Twilight",
    nameZh: "01 暮墨温玉",
    nameEn: "Twilight Ink",
    descZh: "暮靛层墨柔和暗色 · 温玉青主控 × 暖朱微印",
    descEn: "Layered twilight slate · Warm jade accent",
    isDark: true,
    swatchHex: "#7DCFB6",
    bgHex: "#1C202C",
    cardHex: "#232836",
    accentHex: "#7DCFB6",
    signalHex: "#E87D7B",
    springs: {
      primary: { stiffness: 380, damping: 32, mass: 0.90 },
      flow: { stiffness: 460, damping: 34, mass: 0.72 }
    }
  },
  celadon: {
    id: "celadon",
    order: "02",
    shortZh: "瓷青",
    shortEn: "Celadon",
    nameZh: "02 汝窑瓷青",
    nameEn: "Ru Celadon",
    descZh: "雨过天青清冷青白釉 · 宋瓷石青 × 朱砂锚点",
    descEn: "Crisp celadon porcelain glaze · Song azure accent",
    isDark: false,
    swatchHex: "#2E6485",
    bgHex: "#F2F6F8",
    cardHex: "#FAFDFE",
    accentHex: "#2E6485",
    signalHex: "#C44536",
    springs: {
      primary: { stiffness: 310, damping: 31, mass: 0.96 },
      flow: { stiffness: 420, damping: 35, mass: 0.78 }
    }
  },
  atelier: {
    id: "atelier",
    order: "03",
    shortZh: "宣纸",
    shortEn: "Atelier",
    nameZh: "03 宣纸墨石",
    nameEn: "Atelier Stone",
    descZh: "温润手工棉纸护眼浅色 · 赤陶暖红 × 松烟墨",
    descEn: "Warm cotton paper daylight · Terracotta accent",
    isDark: false,
    swatchHex: "#C85A32",
    bgHex: "#F7F5EF",
    cardHex: "#FCFBF8",
    accentHex: "#C85A32",
    signalHex: "#C85A32",
    springs: {
      primary: { stiffness: 230, damping: 28, mass: 1.10 },
      flow: { stiffness: 300, damping: 31, mass: 0.96 }
    }
  }
};

export const BRAND_THEME_ORDER: readonly BrandThemeId[] = [
  "obsidian",
  "celadon",
  "atelier"
];

/** 判断是否应降级为无动画瞬时跳变（响应应用内设置或系统减弱动态效果） */
export function isReducedMotionActive(): boolean {
  if (typeof document !== "undefined") {
    const motionAttr = document.documentElement.dataset.motion;
    if (motionAttr === "reduced") return true;
    if (motionAttr === "full") return false;
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }
  return false;
}

export interface SpringController {
  config: (params: SpringParams) => void;
  to: (target: number, instant?: boolean) => void;
  destroy: () => void;
}

/**
 * 120fps 二阶物理阻尼弹簧引擎：仅更新 GPU transform，收敛后自动停帧消除空闲能耗。
 */
export function createSpring(
  onUpdate: (value: number) => void,
  initialParams: SpringParams = BRAND_THEME_META.obsidian.springs.primary
): SpringController {
  let cur = 0;
  let target = 0;
  let vel = 0;
  let raf: number | null = null;
  let last = 0;
  let k = initialParams.stiffness;
  let c = initialParams.damping;
  let m = initialParams.mass;

  const stop = () => {
    if (raf !== null) {
      cancelAnimationFrame(raf);
      raf = null;
    }
    last = 0;
  };

  const tick = (now: number) => {
    if (!last) last = now;
    const dt = Math.min((now - last) / 1000, 0.032);
    last = now;

    const acc = (-k * (cur - target) - c * vel) / m;
    vel += acc * dt;
    cur += vel * dt;
    onUpdate(cur);

    if (Math.abs(target - cur) < 0.05 && Math.abs(vel) < 0.05) {
      cur = target;
      vel = 0;
      onUpdate(cur);
      stop();
      return;
    }

    raf = requestAnimationFrame(tick);
  };

  return {
    config(params) {
      k = params.stiffness;
      c = params.damping;
      m = params.mass;
    },
    to(nextTarget, instant = false) {
      target = nextTarget;
      if (instant || isReducedMotionActive()) {
        stop();
        cur = target;
        vel = 0;
        onUpdate(cur);
        return;
      }
      if (raf === null) {
        last = 0;
        raf = requestAnimationFrame(tick);
      }
    },
    destroy() {
      stop();
    }
  };
}

export interface UseSpringIndicatorOptions<T extends string> {
  containerRef: RefObject<HTMLElement | null>;
  activeKey: T | null | undefined;
  itemSelector: (key: T) => string;
  axis: "x" | "y";
  brandTheme: BrandThemeId;
  enabled?: boolean;
  layoutDeps?: DependencyList;
}

/**
 * 为分段胶囊或垂直导航提供零抖动、独立 ResizeObserver 保护的二阶物理弹簧滑块。
 */
export function useSpringIndicator<T extends string>({
  containerRef,
  activeKey,
  itemSelector,
  axis,
  brandTheme,
  enabled = true,
  layoutDeps = []
}: UseSpringIndicatorOptions<T>) {
  const pillRef = useRef<HTMLDivElement>(null);
  const springRef = useRef<SpringController | null>(null);
  const hasAlignedRef = useRef(false);
  const lastEnabledRef = useRef(enabled);
  const activeKeyRef = useRef(activeKey);
  const enabledRef = useRef(enabled);
  activeKeyRef.current = activeKey;
  enabledRef.current = enabled;

  const selectorRef = useRef(itemSelector);
  selectorRef.current = itemSelector;

  if (!springRef.current) {
    springRef.current = createSpring((val) => {
      const pill = pillRef.current;
      if (!pill) return;
      pill.style.transform =
        axis === "x"
          ? `translate3d(${val.toFixed(2)}px, 0, 0)`
          : `translate3d(0, ${val.toFixed(2)}px, 0)`;
    }, BRAND_THEME_META[brandTheme]?.springs.primary);
  }

  useEffect(() => {
    const meta = BRAND_THEME_META[brandTheme] ?? BRAND_THEME_META.obsidian;
    springRef.current?.config(meta.springs.primary);
  }, [brandTheme]);

  useEffect(() => {
    return () => {
      springRef.current?.destroy();
    };
  }, []);

  const sync = (instant: boolean) => {
    const container = containerRef.current;
    const pill = pillRef.current;
    const key = activeKeyRef.current;
    if (!container || !pill) return;

    if (!enabledRef.current || !key) {
      pill.style.opacity = "0";
      return;
    }

    const target = container.querySelector<HTMLElement>(selectorRef.current(key));
    if (!target || target.offsetWidth === 0 || target.offsetHeight === 0) {
      pill.style.opacity = "0";
      return;
    }

    pill.style.opacity = "1";
    if (axis === "x") {
      pill.style.width = `${target.offsetWidth}px`;
      springRef.current?.to(target.offsetLeft, instant);
    } else {
      pill.style.height = `${target.offsetHeight}px`;
      springRef.current?.to(target.offsetTop, instant);
    }
    hasAlignedRef.current = true;
  };

  // 独立 ResizeObserver：仅监听自身容器且宽高实际变化时才瞬时校准，不打断切换弹簧
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let lastBox: { w: number; h: number } | null = null;
    const ro = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          const w = container.offsetWidth;
          const h = container.offsetHeight;
          if (w <= 0 || h <= 0) return;
          if (!lastBox) {
            lastBox = { w, h };
            return;
          }
          if (lastBox.w !== w || lastBox.h !== h) {
            lastBox = { w, h };
            sync(true);
          }
        })
      : null;

    ro?.observe(container);
    const onResize = () => sync(true);
    window.addEventListener("resize", onResize);

    // 字体异步加载完成时瞬时校准一次宽度
    let cancelled = false;
    if (typeof document !== "undefined" && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (!cancelled) sync(true);
      });
    }

    return () => {
      cancelled = true;
      ro?.disconnect();
      window.removeEventListener("resize", onResize);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [axis]);

  // 切换激活项时触发物理弹簧，从隐藏恢复显示或首次挂载时瞬时落位
  useLayoutEffect(() => {
    const justReEnabled = !lastEnabledRef.current && enabled;
    lastEnabledRef.current = enabled;
    const shouldInstant = !hasAlignedRef.current || justReEnabled;
    sync(shouldInstant);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKey, enabled]);

  // 语言或文本宽度变动时瞬时重校准
  useLayoutEffect(() => {
    if (hasAlignedRef.current) {
      sync(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, layoutDeps);

  return pillRef;
}
