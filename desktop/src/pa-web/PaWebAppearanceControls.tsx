import React from "react";
import { selectByLocale } from "@/lib/i18n";
import { useDesktopStore } from "@/store/useDesktopStore";
import type { BrandThemeId, ThemePreference } from "@shared/protocol";

export interface BrandThemePreset {
  id: BrandThemeId;
  theme: Exclude<ThemePreference, "system">;
  dotColor: string;
  metaThemeColor: string;
  labelZh: string;
  labelEn: string;
}

export const PA_WEB_THEME_PRESETS: readonly BrandThemePreset[] = [
  {
    id: "obsidian",
    theme: "dark",
    dotColor: "#7DCFB6",
    metaThemeColor: "#15181D",
    labelZh: "暮墨",
    labelEn: "Obsidian"
  },
  {
    id: "celadon",
    theme: "light",
    dotColor: "#2A6756",
    metaThemeColor: "#F5F6F8",
    labelZh: "瓷青",
    labelEn: "Celadon"
  },
  {
    id: "atelier",
    theme: "light",
    dotColor: "#A8411D",
    metaThemeColor: "#EFECE4",
    labelZh: "宣纸",
    labelEn: "Atelier"
  }
] as const;

export function syncThemeColorMeta(brand: BrandThemeId): void {
  if (typeof document === "undefined") return;
  const preset = PA_WEB_THEME_PRESETS.find((item) => item.id === brand) ?? PA_WEB_THEME_PRESETS[0];
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute("content", preset.metaThemeColor);
  }
}

export interface PaWebAppearanceControlsProps {
  compact?: boolean;
}

/** 三套桌面级品牌主题（暮墨 / 瓷青 / 宣纸）与界面语言切换条 */
export const PaWebAppearanceControls: React.FC<PaWebAppearanceControlsProps> = ({
  compact = false
}) => {
  const brandTheme = useDesktopStore((s) => s.brandTheme);
  const locale = useDesktopStore((s) => s.locale);
  const updateSettings = useDesktopStore((s) => s.updateSettings);

  const handleSelectTheme = (preset: BrandThemePreset) => {
    syncThemeColorMeta(preset.id);
    void updateSettings({
      appearance: {
        theme: preset.theme,
        brandTheme: preset.id
      }
    });
  };

  const handleToggleLocale = () => {
    const nextLocale: "zh" | "en" = locale === "en" ? "zh" : "en";
    void updateSettings({
      appearance: {
        locale: nextLocale
      }
    });
  };

  return (
    <div className="flex flex-wrap items-center justify-end gap-1.5">
      <div
        role="group"
        aria-label={selectByLocale(locale, "切换品牌主题", "Switch brand theme")}
        className="inline-flex shrink-0 items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5"
      >
        {PA_WEB_THEME_PRESETS.map((preset) => {
          const active = brandTheme === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              data-testid={`web-theme-${preset.id}`}
              aria-pressed={active}
              onClick={() => handleSelectTheme(preset)}
              className={`inline-flex items-center gap-1 whitespace-nowrap rounded-[5px] transition-colors ${
                compact ? "px-1.5 py-1 text-[11px] sm:px-2" : "px-2.5 py-1 text-[11.5px]"
              } font-medium ${
                active
                  ? "bg-[var(--bg-active)] text-[var(--text-strong)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
            >
              <span
                className="h-2 w-2 shrink-0 rounded-full"
                style={{ backgroundColor: preset.dotColor }}
              />
              <span>{selectByLocale(locale, preset.labelZh, preset.labelEn)}</span>
            </button>
          );
        })}
      </div>

      <button
        type="button"
        data-testid="web-locale-toggle"
        aria-label={selectByLocale(locale, "切换界面语言", "Switch language")}
        onClick={handleToggleLocale}
        className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] ${
          compact ? "px-1.5 py-1 text-[11px] sm:px-2" : "px-2.5 py-1 text-[11.5px]"
        }`}
      >
        {selectByLocale(locale, "EN", "中文")}
      </button>
    </div>
  );
};
