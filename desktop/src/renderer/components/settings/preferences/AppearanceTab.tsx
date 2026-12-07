import React from "react";
import { Check, Monitor } from "lucide-react";
import type {
  AccentColorOption,
  InterfaceFontOption,
  MotionPreference,
  ResponseFontOption,
  TranscriptTextSize
} from "@shared/protocol";
import { selectByLocale, useT, type I18nKey } from "../../../lib/i18n";
import { BRAND_THEME_META, BRAND_THEME_ORDER } from "../../../lib/spring";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { SelectControl, SettingRow, SettingSection } from "../SettingsPrimitives";

const ACCENT_PRESETS: Array<{
  id: AccentColorOption;
  titleKey: I18nKey;
  shortKey: I18nKey;
  swatch?: string;
}> = [
  { id: "teal", titleKey: "prefs.accent.tealFull", shortKey: "prefs.accent.tealShort" },
  { id: "cobalt", titleKey: "prefs.accent.cobalt", shortKey: "prefs.accent.cobalt", swatch: "#3B82F6" },
  { id: "emerald", titleKey: "prefs.accent.emerald", shortKey: "prefs.accent.emerald", swatch: "#10B981" },
  { id: "amber", titleKey: "prefs.accent.amber", shortKey: "prefs.accent.amber", swatch: "#F59E0B" }
];

export const AppearanceTab: React.FC = () => {
  const settings = useDesktopStore((s) => s.settings);
  const brandTheme = useDesktopStore((s) => s.brandTheme);
  const setBrandTheme = useDesktopStore((s) => s.setBrandTheme);
  const updateSettings = useDesktopStore((s) => s.updateSettings);
  const t = useT(settings.appearance.locale);

  return (
    <div className="space-y-6">
      <SettingSection title={t("prefs.appearance.section")}>
        <div className="space-y-3 px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-[13px] font-medium text-[var(--text-primary)]">
              {t("prefs.appearance.themeMood")}
            </div>
            <button
              type="button"
              onClick={() =>
                void updateSettings({
                  appearance: {
                    theme:
                      settings.appearance.theme === "system"
                        ? brandTheme === "obsidian"
                          ? "dark"
                          : "light"
                        : "system"
                  }
                })
              }
              className={`inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-[11.5px] font-medium transition-colors ${
                settings.appearance.theme === "system"
                  ? "border-[var(--accent-primary)] bg-[var(--bg-active)] text-[var(--text-primary)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
              }`}
            >
              <Monitor className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span>{t("prefs.appearance.followOs")}</span>
            </button>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {BRAND_THEME_ORDER.map((id) => {
              const meta = BRAND_THEME_META[id];
              const active = brandTheme === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setBrandTheme(id)}
                  className={`group flex flex-col gap-2.5 rounded-xl p-3 text-left transition-all active:scale-[0.985] ${
                    active
                      ? "bg-[var(--bg-active)] ring-1.5 ring-[var(--accent-primary)]"
                      : "bg-[var(--bg-canvas)]/65 ring-1 ring-[var(--border-subtle)]/80 hover:bg-[var(--bg-hover)] hover:ring-[var(--border-strong)]"
                  }`}
                >
                  <div
                    className="flex h-14 w-full overflow-hidden rounded-lg p-1.5"
                    style={{
                      backgroundColor: meta.bgHex,
                      boxShadow: meta.isDark
                        ? "inset 0 0 0 1px rgba(235,232,224,0.10)"
                        : "inset 0 0 0 1px rgba(22,34,46,0.10)"
                    }}
                  >
                    <div
                      className="mr-1.5 flex w-6 shrink-0 flex-col gap-1 rounded-sm p-1 opacity-85"
                      style={{
                        backgroundColor: meta.isDark ? "rgba(255,255,255,0.04)" : "rgba(0,0,0,0.04)"
                      }}
                    >
                      <span
                        className="h-1 w-full rounded-full"
                        style={{ backgroundColor: meta.accentHex }}
                      />
                      <span
                        className="h-1 w-3/4 rounded-full opacity-40"
                        style={{ backgroundColor: meta.isDark ? "#ECE9E2" : "#16222E" }}
                      />
                    </div>
                    <div
                      className="flex flex-1 flex-col justify-between rounded-sm px-2 py-1.5"
                      style={{ backgroundColor: meta.cardHex }}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className="h-1.5 w-10 rounded-full"
                          style={{ backgroundColor: meta.accentHex }}
                        />
                        <span
                          className="h-1.5 w-1.5 rounded-full"
                          style={{ backgroundColor: meta.signalHex }}
                        />
                      </div>
                      <span
                        className="h-1 w-4/5 rounded-full opacity-25"
                        style={{ backgroundColor: meta.isDark ? "#ECE9E2" : "#16222E" }}
                      />
                    </div>
                  </div>

                  <div className="flex items-start justify-between gap-1.5">
                    <div className="min-w-0">
                      <div className="truncate text-[12.5px] font-semibold text-[var(--text-primary)]">
                        {selectByLocale(t.locale, meta.nameZh, meta.nameEn)}
                      </div>
                      <div className="mt-0.5 line-clamp-1 text-[10.5px] text-[var(--text-muted)]">
                        {selectByLocale(t.locale, meta.descZh, meta.descEn)}
                      </div>
                    </div>
                    {active && (
                      <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <SettingRow
          title={t("prefs.appearance.accentColor")}
          control={
            <div className="flex flex-wrap items-center gap-1.5">
              {ACCENT_PRESETS.map((preset) => {
                const active = settings.appearance.accentColor === preset.id;
                const swatchColor = preset.swatch ?? BRAND_THEME_META[brandTheme].swatchHex;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    title={t(preset.titleKey)}
                    onClick={() => void updateSettings({ appearance: { accentColor: preset.id } })}
                    className={`flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[11px] font-medium transition-all ${
                      active
                        ? "bg-[var(--bg-active)] text-[var(--text-primary)] ring-1 ring-[var(--accent-primary)]"
                        : "bg-[var(--bg-input)]/80 text-[var(--text-secondary)] ring-1 ring-[var(--border-subtle)]/75 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <span
                      className="h-2.5 w-2.5 rounded-full"
                      style={{ backgroundColor: swatchColor }}
                    />
                    <span>{t(preset.shortKey)}</span>
                  </button>
                );
              })}
            </div>
          }
        />

        <SettingRow
          title={t("prefs.appearance.interfaceFont")}
          description={t("prefs.appearance.interfaceFontDesc")}
          control={
            <SelectControl<InterfaceFontOption>
              value={settings.appearance.interfaceFont}
              onChange={(interfaceFont) => void updateSettings({ appearance: { interfaceFont } })}
              options={[
                { value: "sans", label: t("prefs.appearance.fontSansDefault") },
                { value: "system", label: t("prefs.appearance.fontSystem") },
                { value: "serif", label: t("prefs.appearance.fontSerif") }
              ]}
            />
          }
        />

        <SettingRow
          title={t("prefs.appearance.responseFont")}
          description={t("prefs.appearance.responseFontDesc")}
          control={
            <SelectControl<ResponseFontOption>
              value={settings.appearance.responseFont}
              onChange={(responseFont) => void updateSettings({ appearance: { responseFont } })}
              options={[
                { value: "sans", label: t("prefs.appearance.fontSansDefault") },
                { value: "serif", label: t("prefs.appearance.fontSerifQuiet") },
                { value: "mono", label: t("prefs.appearance.fontMono") }
              ]}
            />
          }
        />

        <SettingRow
          title={t("prefs.appearance.transcriptSize")}
          control={
            <SelectControl<TranscriptTextSize>
              value={settings.appearance.transcriptTextSize}
              onChange={(transcriptTextSize) =>
                void updateSettings({ appearance: { transcriptTextSize } })
              }
              options={[
                { value: "small", label: t("prefs.appearance.sizeSmall") },
                { value: "medium", label: t("prefs.appearance.sizeMedium") },
                { value: "large", label: t("prefs.appearance.sizeLarge") }
              ]}
            />
          }
        />

        <SettingRow
          title={t("prefs.appearance.motion")}
          control={
            <SelectControl<MotionPreference>
              value={settings.appearance.motion}
              onChange={(motion) => void updateSettings({ appearance: { motion } })}
              options={[
                { value: "system", label: t("prefs.appearance.motionSystem") },
                { value: "full", label: t("prefs.appearance.motionFull") },
                { value: "reduced", label: t("prefs.appearance.motionReduced") }
              ]}
            />
          }
        />
      </SettingSection>

      {/* 实时人文排版预览（随字体、字号与暗亮色实时联动） */}
      <SettingSection
        title={t("prefs.appearance.specimenTitle")}
        description={t("prefs.appearance.specimenDesc")}
      >
        <div className="space-y-2.5 bg-[var(--bg-canvas)]/55 px-4 py-3.5">
          <div
            className="equaxis-markdown text-[var(--text-primary)]"
            style={{
              fontFamily: "var(--font-response)",
              fontSize: "var(--font-transcript-size)"
            }}
          >
            <p className="m-0">
              {t("prefs.appearance.specimenBefore")}
              <code className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[0.88em] text-[var(--accent-primary)]">
                async function renderThread()
              </code>
              {t("prefs.appearance.specimenAfter")}
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 font-mono text-[11px] text-[var(--text-muted)]">
            <span>Recursive Variable · 霞鹜文楷 · Maple Mono</span>
            <span className="tabular-nums">{"0 != 1 => true  // ligatures"}</span>
          </div>
        </div>
      </SettingSection>
    </div>
  );
};
