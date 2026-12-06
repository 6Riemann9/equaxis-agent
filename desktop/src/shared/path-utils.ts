/**
 * 跨平台文件系统路径规范化与等价比较工具。
 * Windows 下忽略盘符及路径大小写差异，统一分隔符并去除尾随分隔符。
 */

export function normalizeFsPath(rawPath: string | null | undefined, platform: string = typeof process !== "undefined" ? process.platform : "linux"): string {
  const input = String(rawPath ?? "").trim();
  if (!input) return "";
  const unified = input.replace(/\\/g, "/");
  // 保留根目录 "/" 与 Windows 盘符根 "C:/"
  const trimmed = /^([A-Za-z]:)?\/+$/.test(unified)
    ? (unified.startsWith("/") ? "/" : `${unified.slice(0, 2)}/`)
    : unified.replace(/\/+$/, "");
  return platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

export function isSameFsPath(a: string | null | undefined, b: string | null | undefined, platform?: string): boolean {
  const na = normalizeFsPath(a, platform);
  const nb = normalizeFsPath(b, platform);
  return Boolean(na) && na === nb;
}
