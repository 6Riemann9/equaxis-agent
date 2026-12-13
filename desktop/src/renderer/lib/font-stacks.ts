import { isDesktopFontChoice, type FontPreset } from "../../shared/fonts";

const PRESET_STACKS: Record<FontPreset, string> = {
  sans: "var(--font-desktop-sans)",
  system: 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif',
  serif: '"LXGW WenKai Screen", "LXGW WenKai", "霞鹜文楷", "Iowan Old Style", Georgia, "Noto Serif SC", "Songti SC", serif',
  mono: '"Maple Mono", "Maple Mono NF CN", "LXGW WenKai Screen", ui-monospace, monospace'
};

export function buildTextFontStack(choice: string): string {
  if (!isDesktopFontChoice(choice)) return PRESET_STACKS.sans;
  if (choice in PRESET_STACKS) return PRESET_STACKS[choice as FontPreset];
  return `"${choice.slice(6)}", ${PRESET_STACKS.sans}`;
}

const DEFAULT_CODE_FONT_STACK =
  '"Maple Mono", "Maple Mono NF CN", "LXGW WenKai Screen", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

export function buildCodeFontStack(customFont: string): string {
  const safe = customFont.replace(/["\\;{}]/g, "").trim();
  if (!safe) return DEFAULT_CODE_FONT_STACK;
  return `"${safe}", ${DEFAULT_CODE_FONT_STACK}`;
}
