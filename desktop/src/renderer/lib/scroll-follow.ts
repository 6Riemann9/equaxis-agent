/**
 * 聊天消息流与思考过程容器的自动跟底判定纯函数（零 DOM/React 依赖）。
 */

export interface ScrollMetrics {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}

/**
 * 计算容器当前距底部的像素距离（非负）。
 */
export function computeDistanceFromBottom(metrics: ScrollMetrics): number {
  return Math.max(0, metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight);
}

/**
 * 判断容器当前是否处于底部阈值范围内。
 */
export function isNearBottom(metrics: ScrollMetrics, thresholdPx = 24): boolean {
  return computeDistanceFromBottom(metrics) <= thresholdPx;
}

/**
 * 根据滚动事件指标与上一次位置，推导下一次自动跟底状态：
 * - 程序触发的跟随滚动（isProgrammatic）不改变既定跟随意图；
 * - 滚回底部阈值以内时自动恢复跟随；
 * - 检测到用户明显向上滚动（scrollTop < prevScrollTop - 1）时立即让位并暂停跟随；
 * - 其余情况（例如流式追加导致 scrollHeight 增长）保持现状，避免强行拉回阅读视口。
 */
export function computeNextAutoFollowState(
  params: ScrollMetrics & {
    currentFollow: boolean;
    prevScrollTop: number;
    thresholdPx?: number;
    isProgrammatic?: boolean;
  }
): boolean {
  const {
    scrollHeight,
    scrollTop,
    clientHeight,
    currentFollow,
    prevScrollTop,
    thresholdPx = 24,
    isProgrammatic = false
  } = params;

  if (isProgrammatic) {
    return currentFollow;
  }

  if (isNearBottom({ scrollHeight, scrollTop, clientHeight }, thresholdPx)) {
    return true;
  }

  if (scrollTop < prevScrollTop - 1) {
    return false;
  }

  return currentFollow;
}
