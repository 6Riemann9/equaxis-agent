export const FONT_PRESETS = ["sans", "system", "serif", "mono"] as const;
export type FontPreset = (typeof FONT_PRESETS)[number];
export type DesktopFontChoice = FontPreset | `local:${string}`;

/** Only a single font family may be interpolated into the quoted CSS name. */
export function isFontFamily(name: string): boolean {
  return name.length > 0 && name.length <= 120 && name.trim() === name &&
    !/[\p{Cc}\p{Cf}"\\;{}<>]/u.test(name) && !name.startsWith("@");
}

export function isDesktopFontChoice(value: unknown): value is DesktopFontChoice {
  if (typeof value !== "string") return false;
  if (value.startsWith("local:")) return isFontFamily(value.slice(6));
  return FONT_PRESETS.some((preset) => preset === value);
}
