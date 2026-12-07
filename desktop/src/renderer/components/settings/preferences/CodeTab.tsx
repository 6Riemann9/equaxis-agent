import React, { useEffect, useState } from "react";
import type {
  CodeThemeDark,
  CodeThemeLight,
  DefaultTranscriptView,
  InactiveArchivePolicy,
  OutputStyleOption,
  TranscriptWidthOption,
  WorktreeLocationOption
} from "@shared/protocol";
import { useT } from "../../../lib/i18n";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { MidTurnSendModeSetting } from "../MidTurnSendModeSetting";
import {
  SegmentedControl,
  SelectControl,
  SettingRow,
  SettingSection,
  ToggleSwitch
} from "../SettingsPrimitives";
import { CodeDiffPreview } from "./CodeDiffPreview";

const LIGHT_CODE_THEMES: Array<{ value: CodeThemeLight; label: string }> = [
  { value: "github-light-default", label: "GitHub Light" },
  { value: "vitesse-light", label: "Vitesse Light" },
  { value: "one-light", label: "One Light" },
  { value: "catppuccin-latte", label: "Catppuccin Latte" },
  { value: "min-light", label: "Min Light" }
];

const DARK_CODE_THEMES: Array<{ value: CodeThemeDark; label: string }> = [
  { value: "github-dark-default", label: "GitHub Dark" },
  { value: "vitesse-dark", label: "Vitesse Dark" },
  { value: "one-dark-pro", label: "One Dark Pro" },
  { value: "tokyo-night", label: "Tokyo Night" },
  { value: "catppuccin-mocha", label: "Catppuccin Mocha" }
];

export const CodeTab: React.FC = () => {
  const settings = useDesktopStore((s) => s.settings);
  const updateSettings = useDesktopStore((s) => s.updateSettings);
  const t = useT(settings.appearance.locale);

  const [codeFontInput, setCodeFontInput] = useState(settings.code.codeFont);
  useEffect(() => {
    setCodeFontInput(settings.code.codeFont);
  }, [settings.code.codeFont]);

  return (
    <div className="space-y-6">
      {/* Code appearance with live Shiki Light/Dark diff previews */}
      <SettingSection
        title={t("prefs.code.appearance")}
        description={t("prefs.code.appearanceDesc")}
      >
        <div className="grid grid-cols-1 gap-3.5 p-4 sm:grid-cols-2">
          <div className="space-y-2">
            <SelectControl<CodeThemeLight>
              className="w-full"
              value={settings.code.lightCodeTheme}
              onChange={(lightCodeTheme) => void updateSettings({ code: { lightCodeTheme } })}
              options={LIGHT_CODE_THEMES}
            />
            <CodeDiffPreview
              mode="light"
              themeId={settings.code.lightCodeTheme}
              fontSize={settings.code.codeFontSize}
              fontFamily={codeFontInput}
            />
          </div>
          <div className="space-y-2">
            <SelectControl<CodeThemeDark>
              className="w-full"
              value={settings.code.darkCodeTheme}
              onChange={(darkCodeTheme) => void updateSettings({ code: { darkCodeTheme } })}
              options={DARK_CODE_THEMES}
            />
            <CodeDiffPreview
              mode="dark"
              themeId={settings.code.darkCodeTheme}
              fontSize={settings.code.codeFontSize}
              fontFamily={codeFontInput}
            />
          </div>
        </div>

        <SettingRow
          title={t("prefs.code.codeFont")}
          control={
            <input
              value={codeFontInput}
              onChange={(e) => setCodeFontInput(e.target.value)}
              onBlur={() => {
                if (codeFontInput.trim() !== settings.code.codeFont) {
                  void updateSettings({ code: { codeFont: codeFontInput.trim() } });
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  void updateSettings({ code: { codeFont: codeFontInput.trim() } });
                }
              }}
              placeholder={t("prefs.code.codeFontPlaceholder")}
              className="h-8 w-44 rounded-lg border border-[var(--border-strong)]/80 bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
            />
          }
        />
        <SettingRow
          title={t("prefs.code.codeFontSize")}
          control={
            <SelectControl<string>
              value={String(settings.code.codeFontSize)}
              onChange={(v) => void updateSettings({ code: { codeFontSize: Number(v) } })}
              options={[
                { value: "11", label: "11 px" },
                { value: "12", label: "12 px" },
                { value: "13", label: t("prefs.code.codeFontDefault13") },
                { value: "14", label: "14 px" },
                { value: "15", label: "15 px" },
                { value: "16", label: "16 px" },
                { value: "18", label: "18 px" }
              ]}
            />
          }
        />
      </SettingSection>

      <SettingSection title={t("prefs.code.transcriptLayout")}>
        <SettingRow
          title={t("prefs.code.transcriptWidth")}
          control={
            <SelectControl<TranscriptWidthOption>
              value={settings.code.transcriptWidth}
              onChange={(transcriptWidth) => void updateSettings({ code: { transcriptWidth } })}
              options={[
                { value: "narrow", label: t("prefs.code.widthNarrow") },
                { value: "wide", label: t("prefs.code.widthWide") },
                { value: "full", label: t("prefs.code.widthFull") }
              ]}
            />
          }
        />
        <SettingRow
          title={t("prefs.code.defaultTranscriptView")}
          control={
            <SegmentedControl<DefaultTranscriptView>
              value={settings.code.defaultTranscriptView}
              onChange={(defaultTranscriptView) =>
                void updateSettings({ code: { defaultTranscriptView } })
              }
              options={[
                { value: "normal", label: t("prefs.code.viewNormal") },
                { value: "thinking", label: t("prefs.code.viewThinking") },
                { value: "verbose", label: t("prefs.code.viewVerbose") }
              ]}
            />
          }
        />
      </SettingSection>

      <SettingSection title={t("prefs.code.sessions")}>
        <MidTurnSendModeSetting isZh={t.locale === "zh"} value={settings.code.midTurnSendMode ?? "queue"} onChange={(midTurnSendMode) => void updateSettings({ code: { midTurnSendMode } })} />
        <SettingRow
          title={t("prefs.code.allowBypass")}
          description={t("prefs.code.allowBypassDesc")}
          control={
            <ToggleSwitch
              checked={settings.code.allowBypassInSandbox}
              label="Allow bypass"
              onChange={(allowBypassInSandbox) => void updateSettings({ code: { allowBypassInSandbox } })}
            />
          }
        />
        <SettingRow
          title={t("prefs.code.parallelWorkflows")}
          control={
            <ToggleSwitch
              checked={settings.code.parallelWorkflows}
              label="Parallel workflows"
              onChange={(parallelWorkflows) => void updateSettings({ code: { parallelWorkflows } })}
            />
          }
        />
        <SettingRow
          title={t("prefs.code.notifyAttention")}
          control={
            <ToggleSwitch
              checked={settings.code.notifyAttention}
              label="Notify attention"
              onChange={(notifyAttention) => void updateSettings({ code: { notifyAttention } })}
            />
          }
        />
        <SettingRow
          title={t("prefs.code.keepAwakeWorking")}
          control={
            <ToggleSwitch
              checked={settings.code.keepAwakeWhileWorking}
              label="Keep awake while working"
              onChange={(keepAwakeWhileWorking) => void updateSettings({ code: { keepAwakeWhileWorking } })}
            />
          }
        />
        <SettingRow
          indented
          title={t("prefs.code.keepAwakeBattery")}
          control={
            <ToggleSwitch
              checked={settings.code.keepAwakeOnBattery}
              disabled={!settings.code.keepAwakeWhileWorking}
              label="Keep awake on battery"
              onChange={(keepAwakeOnBattery) => void updateSettings({ code: { keepAwakeOnBattery } })}
            />
          }
        />
        <SettingRow
          title={t("prefs.code.promptSuggestions")}
          control={
            <ToggleSwitch
              checked={settings.code.promptSuggestions}
              label="Prompt suggestions"
              onChange={(promptSuggestions) => void updateSettings({ code: { promptSuggestions } })}
            />
          }
        />
        <SettingRow
          title={t("prefs.code.summaryNextSteps")}
          control={
            <ToggleSwitch
              checked={settings.code.summaryAndNextSteps}
              label="Summary and next steps"
              onChange={(summaryAndNextSteps) => void updateSettings({ code: { summaryAndNextSteps } })}
            />
          }
        />
        <SettingRow
          title={t("prefs.code.archiveInactive")}
          control={
            <SelectControl<InactiveArchivePolicy>
              value={settings.code.archiveInactiveSessions}
              onChange={(archiveInactiveSessions) =>
                void updateSettings({ code: { archiveInactiveSessions } })
              }
              options={[
                { value: "never", label: t("prefs.code.archiveNever") },
                { value: "7d", label: t("prefs.code.archive7d") },
                { value: "14d", label: t("prefs.code.archive14d") },
                { value: "30d", label: t("prefs.code.archive30d") }
              ]}
            />
          }
        />
        <SettingRow
          title={t("prefs.code.worktreeLocation")}
          control={
            <SelectControl<WorktreeLocationOption>
              value={settings.code.worktreeLocation}
              onChange={(worktreeLocation) => void updateSettings({ code: { worktreeLocation } })}
              options={[
                { value: "inside-project", label: t("prefs.code.worktreeInside") },
                { value: "global-equaxis", label: t("prefs.code.worktreeGlobal") }
              ]}
            />
          }
        />
        <SettingRow
          title={t("prefs.code.autoSwitchModels")}
          control={
            <ToggleSwitch
              checked={settings.code.autoSwitchModels}
              label="Auto switch models"
              onChange={(autoSwitchModels) => void updateSettings({ code: { autoSwitchModels } })}
            />
          }
        />
        <SettingRow
          title={t("prefs.code.outputStyle")}
          control={
            <SelectControl<OutputStyleOption>
              value={settings.code.outputStyle}
              onChange={(outputStyle) => void updateSettings({ code: { outputStyle } })}
              options={[
                { value: "default", label: t("prefs.code.styleDefault") },
                { value: "concise", label: t("prefs.code.styleConcise") },
                { value: "detailed", label: t("prefs.code.styleDetailed") },
                { value: "technical", label: t("prefs.code.styleTechnical") }
              ]}
            />
          }
        />
      </SettingSection>
    </div>
  );
};
