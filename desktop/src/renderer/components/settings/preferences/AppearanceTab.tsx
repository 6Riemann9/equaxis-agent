import React, { useEffect, useRef, useState } from "react";
import { Check, Minus, Monitor, Plus } from "lucide-react";
import type {
  AccentColorOption,
  DesktopSettingsPatch,
  MotionPreference,
  TranscriptTextSize
} from "@shared/protocol";
import { selectByLocale, useT, type I18nKey } from "../../../lib/i18n";
import { sanitizeUserFacingError } from "../../../lib/sanitize-notice";
import { BRAND_THEME_META, BRAND_THEME_ORDER } from "../../../lib/spring";
import {
  formatZoomPercent, getCurrentAppZoomFactor, resetAppZoom, zoomInApp, zoomOutApp,
  MAX_ZOOM_FACTOR, MIN_ZOOM_FACTOR, ZOOM_CHANGED_EVENT
} from "../../../lib/window-zoom";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { FontPicker, useFontCatalog } from "./FontPicker";
import { SelectControl, SettingRow, SettingSection } from "../SettingsPrimitives";

const ACCENT_PRESETS: Array<{
  id: AccentColorOption;
  titleKey: I18nKey;
  shortKey: I18nKey;
  swatch?: string;
}> = [
  { id: "teal", titleKey: "prefs.accent.tealFull", shortKey: "prefs.accent.tealShort" },
  { id: "cobalt", titleKey: "prefs.accent.cobalt", shortKey: "prefs.accent.cobalt", swatch: "#4B82C8" },
  { id: "emerald", titleKey: "prefs.accent.emerald", shortKey: "prefs.accent.emerald", swatch: "#2A986E" },
  { id: "amber", titleKey: "prefs.accent.amber", shortKey: "prefs.accent.amber", swatch: "#C88435" }
];

function subscribeZoom(refresh: () => void) {
  window.addEventListener(ZOOM_CHANGED_EVENT, refresh);
  return () => window.removeEventListener(ZOOM_CHANGED_EVENT, refresh);
}

const ZoomRow: React.FC = () => {
  const t = useT(useDesktopStore((s) => s.settings.appearance.locale));
  const zoom = React.useSyncExternalStore(subscribeZoom, getCurrentAppZoomFactor, () => 1);
  const percent = formatZoomPercent(zoom);
  const button = "flex h-8 min-w-8 items-center justify-center rounded-md hover:bg-[var(--bg-hover)] disabled:opacity-40";
  return (
    <SettingRow id="interface-zoom" title={t("brandMenu.zoom")} description={t("prefs.appearance.zoomDesc")}
      control={
        <div className="inline-flex items-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)]">
          <button type="button" className={button} disabled={zoom <= MIN_ZOOM_FACTOR}
            aria-label={t("brandMenu.zoomOut")} onClick={() => zoomOutApp()}>
            <Minus size={16} />
          </button>
          <button type="button" className={`${button} w-16 text-[13px] font-medium tabular-nums`}
            title={t("brandMenu.zoomReset")} aria-label={`${t("brandMenu.zoomReset")} (${percent})`}
            onClick={() => resetAppZoom()}>
            {percent}
          </button>
          <button type="button" className={button} disabled={zoom >= MAX_ZOOM_FACTOR}
            aria-label={t("brandMenu.zoomIn")} onClick={() => zoomInApp()}>
            <Plus size={16} />
          </button>
        </div>
      }
    />
  );
};

export const AppearanceTab: React.FC = () => {
  const settings = useDesktopStore((s) => s.settings);
  const fonts = useFontCatalog();
  const brandTheme = useDesktopStore((s) => s.brandTheme);
  const updateSettings = useDesktopStore((s) => s.updateSettings);
  const t = useT(settings.appearance.locale);
  const [appearanceError, setAppearanceError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const saveAppearance = (patch: NonNullable<DesktopSettingsPatch["appearance"]>) => {
    setAppearanceError(null);
    void updateSettings({ appearance: patch }, { throwOnError: true }).catch((err) => {
      if (mountedRef.current) setAppearanceError(sanitizeUserFacingError(err));
    });
  };

  return (
    <div className="space-y-6">
      {appearanceError && (
        <div
          role="alert"
          data-testid="appearance-save-error"
          className="rounded-xl border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3.5 py-2.5 text-[13px] text-[var(--status-danger)]"
        >
          {appearanceError}
        </div>
      )}
      <SettingSection id="theme" title={t("prefs.appearance.section")}>
        <div className="space-y-3 px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-[14px] font-medium text-[var(--text-primary)]">
              {t("prefs.appearance.themeMood")}
            </div>
            <button
              type="button"
              aria-pressed={settings.appearance.theme === "system"}
              onClick={() =>
                saveAppearance({
                  theme:
                    settings.appearance.theme === "system"
                      ? brandTheme === "obsidian"
                        ? "dark"
                        : "light"
                      : "system"
                })
              }
              className={`inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-[13px] font-medium transition-colors ${
                settings.appearance.theme === "system"
                  ? "border-[var(--accent-primary)] bg-[var(--bg-active)] text-[var(--text-primary)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
              }`}
            >
              <Monitor className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span>{t("prefs.appearance.followOs")}</span>
            </button>
          </div>

          <div className="grid grid-cols-1 gap-3 @[500px]:grid-cols-3">
            {BRAND_THEME_ORDER.map((id) => {
              const meta = BRAND_THEME_META[id];
              const active = brandTheme === id;
              return (
                <button
                  key={id}
                  type="button"
                  aria-pressed={active}
                  onClick={() =>
                    saveAppearance({
                      brandTheme: id,
                      theme: id === "obsidian" ? "dark" : "light"
                    })
                  }
                  className={`group flex flex-col gap-2.5 rounded-xl p-3 text-left transition-all active:scale-[0.985] ${
                    active
                      ? "bg-[var(--bg-active)] ring-2 ring-[var(--accent-primary)]"
                      : "bg-[var(--bg-canvas)] ring-1 ring-[var(--border-subtle)] hover:bg-[var(--bg-hover)] hover:ring-[var(--border-strong)]"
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

                  <div className="flex w-full items-start justify-between gap-1.5">
                    <div className="min-w-0">
                      <div className="text-[14px] font-medium text-[var(--text-primary)]">
                        {selectByLocale(t.locale, meta.nameZh, meta.nameEn)}
                      </div>
                      <div className="mt-0.5 text-[12px] leading-5 text-[var(--text-secondary)]">
                        {selectByLocale(t.locale, meta.descZh, meta.descEn)}
                      </div>
                    </div>
                    {active && (
                      <Check className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent-primary)]" />
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <SettingRow
          id="accent"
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
                    aria-pressed={active}
                    title={t(preset.titleKey)}
                    onClick={() => saveAppearance({ accentColor: preset.id })}
                    className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[13px] font-medium transition-colors ${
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

        <ZoomRow />
      </SettingSection>

      <SettingSection id="fonts" title={t("prefs.appearance.typography")}>
        <SettingRow
          title={t("prefs.appearance.interfaceFont")}
          description={t("prefs.appearance.interfaceFontDesc")}
          control={
            <FontPicker kind="interface" catalog={fonts}
              label={t("prefs.appearance.interfaceFont")}
              value={settings.appearance.interfaceFont}
              onChange={(interfaceFont) => saveAppearance({ interfaceFont })}
            />
          }
        />

        <SettingRow
          title={t("prefs.appearance.responseFont")}
          description={t("prefs.appearance.responseFontDesc")}
          control={
            <FontPicker kind="response" catalog={fonts}
              label={t("prefs.appearance.responseFont")}
              value={settings.appearance.responseFont}
              onChange={(responseFont) => saveAppearance({ responseFont })}
            />
          }
        />

        <SettingRow
          title={t("prefs.appearance.transcriptSize")}
          control={
            <SelectControl<TranscriptTextSize>
              value={settings.appearance.transcriptTextSize}
              onChange={(transcriptTextSize) => saveAppearance({ transcriptTextSize })}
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
              onChange={(motion) => saveAppearance({ motion })}
              options={[
                { value: "system", label: t("prefs.appearance.motionSystem") },
                { value: "full", label: t("prefs.appearance.motionFull") },
                { value: "reduced", label: t("prefs.appearance.motionReduced") }
              ]}
            />
          }
        />
      </SettingSection>

      <SettingSection
        title={t("prefs.appearance.specimenTitle")}
        description={t("prefs.appearance.specimenDesc")}
      >
        <div className="flex flex-wrap items-baseline gap-x-5 gap-y-2 px-4 py-3.5">
          <span className="w-24 text-[13px] text-[var(--text-muted)]">{t("prefs.appearance.interfaceFont")}</span>
          <span data-testid="interface-font-preview" className="text-[14px]">{t("prefs.appearance.interfaceSample")}</span>
        </div>
        <div className="flex flex-wrap items-baseline gap-x-5 gap-y-2 px-4 py-3.5">
          <span className="w-24 text-[13px] text-[var(--text-muted)]">{t("prefs.appearance.responseFont")}</span>
          <div
            data-testid="response-font-preview"
            className="equaxis-markdown min-w-0 flex-[1_1_260px] text-[var(--text-primary)]"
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
        </div>
      </SettingSection>
    </div>
  );
};
