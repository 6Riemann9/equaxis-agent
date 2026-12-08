import React, { useState } from "react";
import { AlertTriangle, Keyboard, RotateCcw, X } from "lucide-react";
import type { WorkbenchShortcutActionId } from "@shared/protocol";
import {
  ALL_WORKBENCH_SHORTCUT_ACTIONS,
  DEFAULT_WORKBENCH_SHORTCUTS,
  findAllShortcutConflicts,
  formatShortcutForDisplay,
  keyEventToShortcutCombo,
  normalizeShortcutCombo,
  type ShortcutConflictTargetId
} from "@shared/shortcuts";
import { selectByLocale, useT } from "../../../lib/i18n";
import { isImeComposingKeyEvent } from "../../../lib/useImeSafeEnter";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { SettingRow, SettingSection } from "../SettingsPrimitives";

function keyEventToGlobalAccelerator(e: React.KeyboardEvent): string | null {
  const normalized = keyEventToShortcutCombo(e);
  if (!normalized || normalized === "__CANCEL__") return normalized;
  if (!normalized.startsWith("Mod+")) return normalized;
  const modToken = e.metaKey && !e.ctrlKey ? "CommandOrControl" : "Ctrl";
  return `${modToken}+${normalized.slice(4)}`;
}

export const ShortcutsTab: React.FC = () => {
  const settings = useDesktopStore((s) => s.settings);
  const updateSettings = useDesktopStore((s) => s.updateSettings);
  const setSettingsOpen = useDesktopStore((s) => s.setSettingsOpen);
  const setShortcutCheatsheetOpen = useDesktopStore((s) => s.setShortcutCheatsheetOpen);

  const locale = settings.appearance.locale;
  const t = useT(locale);
  const [recordingShortcut, setRecordingShortcut] = useState(false);
  const [recordingActionId, setRecordingActionId] = useState<WorkbenchShortcutActionId | null>(null);
  const [recorderHint, setRecorderHint] = useState<string | null>(null);

  const conflicts = findAllShortcutConflicts(
    settings.shortcuts,
    settings.system.quickEntryShortcut
  );
  const conflictEntries = Object.entries(conflicts);
  const targetLabelById = new Map<ShortcutConflictTargetId, string>([
    ...ALL_WORKBENCH_SHORTCUT_ACTIONS.map(
      (a) => [a.id, selectByLocale(t.locale, a.labelZh, a.labelEn)] as [ShortcutConflictTargetId, string]
    ),
    ["__quickEntry__", t("shortcuts.quickEntry")],
    ["builtin:saveFile", `${t("shortcuts.builtinPrefix")}: ${t("shortcuts.builtin.saveFile")}`],
    ["builtin:attachFile", `${t("shortcuts.builtinPrefix")}: ${t("shortcuts.builtin.attachFile")}`],
    ["builtin:quickSwitch", `${t("shortcuts.builtinPrefix")}: ${t("shortcuts.builtin.quickSwitch")}`]
  ]);
  const conflictingTargetSet = new Set<ShortcutConflictTargetId>(
    conflictEntries.flatMap(([, ids]) => ids)
  );
  const quickEntryHasConflict = conflictingTargetSet.has("__quickEntry__");

  const builtinLocalShortcuts: Array<{ keys: string; desc: string }> = [
    {
      keys: (formatShortcutForDisplay("Mod+Alt+1") || "Ctrl+Alt+1").replace(/1$/, "1–9"),
      desc: t("shortcuts.builtin.quickSwitch")
    },
    { keys: formatShortcutForDisplay("Mod+S") || "Ctrl+S", desc: t("shortcuts.builtin.saveFile") },
    { keys: formatShortcutForDisplay("Mod+U") || "Ctrl+U", desc: t("shortcuts.builtin.attachFile") },
    { keys: `${formatShortcutForDisplay("Mod") === "⌘" ? "⌘" : "Ctrl"}+Click`, desc: t("shortcuts.builtin.splitCompare") },
    { keys: "Enter / Shift+Enter", desc: t("shortcuts.builtin.sendMessage") }
  ];

  return (
    <div className="space-y-6">
      <SettingSection
        title={t("shortcuts.globalTrigger")}
        description={t("shortcuts.globalTriggerDesc")}
      >
        <SettingRow
          title={t("shortcuts.quickEntry")}
          control={
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                data-shortcut-recorder={recordingShortcut ? "true" : undefined}
                onClick={() => {
                  setRecordingActionId(null);
                  setRecorderHint(null);
                  setRecordingShortcut(true);
                }}
                onBlur={() => setRecordingShortcut(false)}
                onKeyDown={(e) => {
                  if (!recordingShortcut || isImeComposingKeyEvent(e)) return;
                  e.preventDefault();
                  e.stopPropagation();
                  const combo = keyEventToGlobalAccelerator(e);
                  if (combo === "__CANCEL__") {
                    setRecordingShortcut(false);
                    setRecorderHint(null);
                    return;
                  }
                  if (!combo) {
                    if (
                      e.key !== "Control" &&
                      e.key !== "Shift" &&
                      e.key !== "Alt" &&
                      e.key !== "Meta"
                    ) {
                      setRecorderHint(t("shortcuts.invalidComboHint"));
                    }
                    return;
                  }
                  setRecordingShortcut(false);
                  setRecorderHint(null);
                  void updateSettings({ system: { quickEntryShortcut: combo } }, { throwOnError: true }).catch(
                    (err) => {
                      setRecorderHint(err instanceof Error ? err.message : String(err));
                    }
                  );
                }}
                className={`flex h-8 min-w-[152px] items-center justify-center rounded-lg border px-3 font-mono text-[12px] transition-colors ${
                  recordingShortcut
                    ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                    : quickEntryHasConflict
                      ? "border-[var(--status-warn)]/60 bg-[var(--bg-surface)] text-[var(--status-warn)]"
                      : "border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:border-[var(--accent-primary)]/60"
                }`}
              >
                {recordingShortcut
                  ? t("shortcuts.pressShortcut")
                  : normalizeShortcutCombo(settings.system.quickEntryShortcut)
                    ? formatShortcutForDisplay(settings.system.quickEntryShortcut)
                    : settings.system.quickEntryShortcut || t("shortcuts.recordShortcut")}
              </button>
              {settings.system.quickEntryShortcut && (
                <button
                  type="button"
                  title={t("shortcuts.clearShortcut")}
                  aria-label={t("shortcuts.clearShortcut")}
                  onClick={() => void updateSettings({ system: { quickEntryShortcut: "" } })}
                  className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          }
        />
      </SettingSection>

      <SettingSection
        title={t("shortcuts.workbenchTitle")}
        description={t("shortcuts.workbenchDesc")}
        action={
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="shortcuts-open-cheatsheet-btn"
              onClick={() => {
                setSettingsOpen(false);
                setShortcutCheatsheetOpen(true);
              }}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--accent-primary)]/45 bg-[var(--accent-soft)] px-2.5 text-[11.5px] font-medium text-[var(--accent-primary)] hover:bg-[var(--accent-primary)]/15"
            >
              <Keyboard className="h-3.5 w-3.5" />
              <span>{t("shortcuts.openCheatsheet")}</span>
            </button>
            <button
              type="button"
              data-testid="shortcuts-reset-all-btn"
              onClick={() => {
                setRecordingActionId(null);
                setRecorderHint(null);
                void updateSettings({ shortcuts: { ...DEFAULT_WORKBENCH_SHORTCUTS } });
              }}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>{t("shortcuts.resetAll")}</span>
            </button>
          </div>
        }
      >
        {conflictEntries.length > 0 && (
          <div
            data-testid="shortcuts-conflict-banner"
            className="flex items-start gap-2 bg-[var(--status-warn-soft)] px-4 py-2.5 text-[12px] text-[var(--status-warn)]"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="space-y-0.5">
              <div className="font-medium">
                {t("shortcuts.conflictDetected")}
              </div>
              {conflictEntries.map(([combo, ids]) => (
                <div key={combo} className="text-[11.5px]">
                  <span className="font-mono font-semibold">
                    {formatShortcutForDisplay(combo)}
                  </span>{" "}
                  → {ids.map((id) => targetLabelById.get(id) ?? id).join(" / ")}
                </div>
              ))}
            </div>
          </div>
        )}

        {recorderHint && (
          <div className="bg-[var(--bg-canvas)]/50 px-4 py-2 text-[11.5px] text-[var(--status-warn)]">
            {recorderHint}
          </div>
        )}

        {ALL_WORKBENCH_SHORTCUT_ACTIONS.map((action) => {
          const isRecording = recordingActionId === action.id;
          const combo = settings.shortcuts[action.id] ?? "";
          const display = formatShortcutForDisplay(combo);
          const isCustom = combo !== action.defaultCombo;
          const hasConflict = conflictingTargetSet.has(action.id);

          return (
            <div
              key={action.id}
              className={`flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-[12px] ${
                hasConflict ? "bg-[var(--status-warn-soft)]/50" : ""
              }`}
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 font-medium text-[var(--text-primary)]">
                  <span>{selectByLocale(t.locale, action.labelZh, action.labelEn)}</span>
                  {hasConflict && (
                    <span className="rounded bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--status-warn)]">
                      {t("shortcuts.conflictBadge")}
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-[var(--text-secondary)]">
                  {selectByLocale(t.locale, action.descZh, action.descEn)}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  data-testid={`shortcut-record-${action.id}`}
                  data-shortcut-recorder={isRecording ? "true" : undefined}
                  onClick={() => {
                    setRecordingShortcut(false);
                    setRecorderHint(null);
                    setRecordingActionId(action.id);
                  }}
                  onBlur={() => {
                    if (isRecording) {
                      setRecordingActionId(null);
                      setRecorderHint(null);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (!isRecording || isImeComposingKeyEvent(e)) return;
                    e.preventDefault();
                    e.stopPropagation();
                    const recorded = keyEventToShortcutCombo(e);
                    if (recorded === "__CANCEL__") {
                      setRecordingActionId(null);
                      setRecorderHint(null);
                      return;
                    }
                    if (!recorded) {
                      if (
                        e.key !== "Control" &&
                        e.key !== "Shift" &&
                        e.key !== "Alt" &&
                        e.key !== "Meta"
                      ) {
                        setRecorderHint(t("shortcuts.invalidComboHint"));
                      }
                      return;
                    }
                    setRecordingActionId(null);
                    setRecorderHint(null);
                    void updateSettings({ shortcuts: { [action.id]: recorded } }, { throwOnError: true }).catch(
                      (err) => {
                        setRecorderHint(err instanceof Error ? err.message : String(err));
                      }
                    );
                  }}
                  className={`flex h-8 min-w-[126px] items-center justify-center rounded-lg border px-2.5 font-mono text-[11.5px] transition-colors ${
                    isRecording
                      ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                      : hasConflict
                        ? "border-[var(--status-warn)]/60 bg-[var(--bg-surface)] text-[var(--status-warn)]"
                        : "border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--accent-primary)] hover:border-[var(--accent-primary)]/70"
                  }`}
                >
                  {isRecording
                    ? t("shortcuts.pressNewKeys")
                    : display || t("shortcuts.unbound")}
                </button>

                {combo && (
                  <button
                    type="button"
                    data-testid={`shortcut-clear-${action.id}`}
                    title={t("shortcuts.unbindShortcut")}
                    aria-label={t("shortcuts.unbindShortcut")}
                    onClick={() => {
                      setRecordingActionId(null);
                      void updateSettings({ shortcuts: { [action.id]: "" } });
                    }}
                    className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}

                {isCustom && (
                  <button
                    type="button"
                    data-testid={`shortcut-reset-${action.id}`}
                    title={t("shortcuts.resetToDefault", { combo: formatShortcutForDisplay(action.defaultCombo) })}
                    aria-label={t("shortcuts.resetToDefault", { combo: formatShortcutForDisplay(action.defaultCombo) })}
                    onClick={() => {
                      setRecordingActionId(null);
                      void updateSettings({
                        shortcuts: { [action.id]: action.defaultCombo }
                      });
                    }}
                    className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:border-[var(--accent-primary)] hover:text-[var(--text-primary)]"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </SettingSection>

      <SettingSection title={t("shortcuts.builtinTitle")}>
        {builtinLocalShortcuts.map((item) => (
          <div
            key={item.keys}
            className="flex items-center justify-between gap-4 px-4 py-2.5 text-[12px]"
          >
            <span className="text-[var(--text-primary)]">{item.desc}</span>
            <kbd className="shrink-0 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
              {item.keys}
            </kbd>
          </div>
        ))}
      </SettingSection>
    </div>
  );
};
