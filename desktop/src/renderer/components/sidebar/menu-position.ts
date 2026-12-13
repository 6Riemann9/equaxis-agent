/**
 * 计算弹出菜单在当前视口内的安全定位坐标，防止溢出屏幕边界。
 */
export function clampPopoverPosition(
  triggerRect: DOMRect,
  menuWidth: number,
  menuHeight: number,
  preferRightEdge = false
): { top: number; left: number } {
  const margin = 8;
  const maxLeft = Math.max(margin, window.innerWidth - menuWidth - margin);
  const maxTop = Math.max(margin, window.innerHeight - menuHeight - margin);
  const rawLeft = preferRightEdge ? triggerRect.right + 6 : triggerRect.left;
  const rawTop = preferRightEdge ? triggerRect.top : triggerRect.bottom + 4;
  return {
    left: Math.min(maxLeft, Math.max(margin, Math.round(rawLeft))),
    top: Math.min(maxTop, Math.max(margin, Math.round(rawTop)))
  };
}
