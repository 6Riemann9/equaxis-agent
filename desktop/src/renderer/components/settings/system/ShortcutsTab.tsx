import React, { useEffect, useState } from "react";
import { AlertTriangle, Keyboard, RotateCcw, X } from "lucide-react";
import type { QuickEntryReport, WorkbenchShortcutActionId } from "@shared/protocol";
import {
  ALL_WORKBENCH_SHORTCUT_ACTIONS,
  buildShortcutCatalog,
  DEFAULT_WORKBENCH_SHORTCUTS,
  findAllShortcutConflicts,
  formatShortcutForDisplay,
  keyEventToShortcutCombo,
  normalizeShortcutCombo,
  shortcutConflictPeers,
  type ShortcutConflictTargetId
} from "@shared/shortcuts";
import { selectByLocale, useT } from "../../../lib/i18n";
import { getDesktopClient } from "../../../lib/client";
import { sanitizeUserFacingError } from "../../../lib/sanitize-notice";
import { isImeComposingKeyEvent } from "../../../lib/useImeSafeEnter";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { SettingRow, SettingSection } from "../SettingsPrimitives";
import { QuickEntryFeedback } from "./QuickEntryFeedback";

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
  const [report, setReport] = useState<QuickEntryReport | null>(null);
  const [rejected, setRejected] = useState<string>();
  const [attempt, setAttempt] = useState<{ target: ShortcutConflictTargetId; combo: string }>();
  const quickStatus = report?.state;
  const [quickHint, setQuickHint] = useState<string | null>(null);
  const [savingQuickEntry, setSavingQuickEntry] = useState(false);
  const [recordingActionId, setRecordingActionId] = useState<WorkbenchShortcutActionId | null>(null);
  const [recorderHint, setRecorderHint] = useState<string | null>(null);

  const conflicts = findAllShortcutConflicts(
    settings.shortcuts,
    settings.system.quickEntryShortcut
  );
  const conflictEntries = Object.entries(conflicts);
  const quickCombo = settings.system.quickEntryShortcut;
  const targetLabelById = new Map(buildShortcutCatalog(settings.shortcuts, quickCombo)
    .flatMap((group) => group.items)
    .map((item) => [item.conflictId, selectByLocale(locale, item.labelZh, item.labelEn)] as const));
  const peersFor = (target: ShortcutConflictTargetId, combo: string) => shortcutConflictPeers(
    target === "__quickEntry__"
      ? findAllShortcutConflicts(settings.shortcuts, combo)
      : findAllShortcutConflicts({ ...settings.shortcuts, [target]: combo }, quickCombo),
    target
  );
  const rejectConflict = (target: ShortcutConflictTargetId, combo: string) => {
    if (!combo || !peersFor(target, combo).length) return false;
    setAttempt({ target, combo });
    return true;
  };
  const conflictNotice = (target: ShortcutConflictTargetId) => {
    const tried = attempt?.target === target ? attempt.combo : undefined;
    const rejectedPeers = tried ? peersFor(target, tried) : [];
    const peers = rejectedPeers.length ? rejectedPeers : shortcutConflictPeers(conflicts, target);
    if (!peers.length) return null;
    return (
      <span data-testid={`shortcut-conflict-${target}`} className="block text-[12px] text-[var(--status-warn)]">
        {tried && rejectedPeers.length
          ? t("shortcuts.conflictRejected", { combo: formatShortcutForDisplay(tried) })
          : t("shortcuts.conflictWith")}{" "}
        {peers.map((peer, index) => (
          <React.Fragment key={peer}>
            {index > 0 && " / "}
            {peer.startsWith("builtin:") ? targetLabelById.get(peer) : (
              <button type="button" className="font-medium underline underline-offset-2" onClick={() => {
                const button = document.getElementById(`shortcut-${peer}`);
                button?.scrollIntoView({ block: "center" });
                button?.focus({ preventScroll: true });
              }}>{targetLabelById.get(peer)}</button>
            )}
          </React.Fragment>
        ))}
        {rejectedPeers.length > 0 && t("shortcuts.conflictKept")}
      </span>
    );
  };
  const quickConflict = conflictNotice("__quickEntry__");
  // The OS consumes a registered accelerator before the recorder gets a keydown.
  useEffect(() => {
    if (!recordingActionId && !recordingShortcut) return;
    return getDesktopClient().onAppAction?.((action) => {
      if (action.type !== "quick_entry") return;
      if (recordingActionId) setAttempt({ target: recordingActionId, combo: quickCombo });
      setRecordingActionId(null);
      setRecordingShortcut(false);
    });
  }, [quickCombo, recordingActionId, recordingShortcut]);

  useEffect(() => {
    if (savingQuickEntry) return;
    let current = true;
    const readStatus = async () => {
      const api = getDesktopClient();
      try {
        const result = await api.quickEntryStatus?.(rejected);
        if (current) setReport(result ?? { state: "unsupported" });
      } catch {
        if (current) setQuickHint(t("shortcuts.quickStatusFailed"));
      }
    };
    void readStatus();
    window.addEventListener("focus", readStatus);
    return () => {
      current = false;
      window.removeEventListener("focus", readStatus);
    };
  }, [quickCombo, rejected, savingQuickEntry, settings.shortcuts, t]);

  const saveQuickEntry = async (combo: string) => {
    setRecordingShortcut(false);
    setQuickHint(null);
    setRejected(undefined);
    setAttempt(undefined);
    if (rejectConflict("__quickEntry__", combo)) return;
    setSavingQuickEntry(true);
    try {
      await updateSettings({ system: { quickEntryShortcut: combo } }, { throwOnError: true });
    } catch (err) {
      const message = String(err);
      if (message.includes("QUICK_ENTRY_UNAVAILABLE")) {
        if (combo !== quickCombo) setRejected(combo);
      } else {
        setQuickHint(message.includes("QUICK_ENTRY_INVALID") ? t("shortcuts.invalidComboHint") : t("shortcuts.quickSaveFailed"));
      }
    } finally {
      setSavingQuickEntry(false);
    }
  };
  const statusText = {
    active: t("shortcuts.quickActive"),
    unavailable: report?.otherEquaxisPid
      ? t("shortcuts.quickOtherInstance", { pid: report.otherEquaxisPid }) : t("shortcuts.quickUnavailable"),
    disabled: t("shortcuts.unbound"),
    unsupported: t("shortcuts.quickDesktopOnly"),
    invalid: t("shortcuts.invalidComboHint")
  };
  const unavailable = quickStatus === "unavailable" || quickStatus === "invalid";
  const failedCombo = rejected || (quickStatus === "unavailable" ? quickCombo : undefined);
  const blocked = savingQuickEntry || quickStatus === "unsupported";
  const leaveQuickRecorder = (e: React.FocusEvent) => {
    if (!e.relatedTarget?.closest?.("#shortcut-__quickEntry__, [data-manual-shortcut]")) {
      setRecordingShortcut(false);
    }
  };
  const cancelManualKey = (e: React.KeyboardEvent) => {
    if (e.key !== "Escape" || isImeComposingKeyEvent(e)) return;
    e.preventDefault();
    e.stopPropagation();
    setRecordingShortcut(false);
    setQuickHint(null);
    document.getElementById("shortcut-__quickEntry__")?.focus();
  };
  const statusMessage = () => {
    if (quickHint) return quickHint;
    if (savingQuickEntry || !quickStatus) return t("shortcuts.quickChecking");
    if (rejected) {
      const reason = report?.otherEquaxisPid ? t("shortcuts.quickOtherInstance", { pid: report.otherEquaxisPid })
        : t("shortcuts.quickUnknown");
      return t("shortcuts.quickRejected", { combo: formatShortcutForDisplay(rejected) }) + " " + reason;
    }
    if ((recordingShortcut || quickConflict) && quickStatus === "active") return null;
    return statusText[quickStatus];
  };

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
        id="quick-entry"
        title={t("shortcuts.globalTrigger")}
        description={t("shortcuts.globalTriggerDesc")}
      >
        <SettingRow
          title={t("shortcuts.quickEntry")}
          description={
            <span
              data-testid="quick-entry-status"
              data-state={savingQuickEntry ? "saving" : quickStatus}
              role="status"
              className={quickHint || unavailable || rejected ? "text-[var(--status-warn)]" : quickStatus === "active" ? "text-[var(--status-ok)]" : undefined}
            >
              {statusMessage()}
              {quickConflict}
            </span>
          }
          control={
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              {quickStatus === "unavailable" && quickCombo && !recordingShortcut && (
                <button type="button" data-testid="quick-entry-retry" disabled={savingQuickEntry}
                  onClick={() => void saveQuickEntry(quickCombo)}
                  className="rounded-md px-2 py-1 text-[12px] text-[var(--accent-primary)] hover:bg-[var(--accent-soft)]">
                  {t("shortcuts.quickRetry")}
                </button>
              )}
              <button
                type="button"
                id="shortcut-__quickEntry__"
                data-testid="quick-entry-record"
                disabled={blocked}
                data-shortcut-recorder={recordingShortcut ? "true" : undefined}
                onClick={() => {
                  setRecordingActionId(null);
                  setRecorderHint(null);
                  setQuickHint(null);
                  setAttempt(undefined);
                  setRejected(undefined);
                  setRecordingShortcut(true);
                }}
                onBlur={leaveQuickRecorder}
                onKeyDown={(e) => {
                  if (!recordingShortcut || isImeComposingKeyEvent(e)) return;
                  if (e.key === "Tab" && !e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) return;
                  e.preventDefault();
                  e.stopPropagation();
                  const combo = keyEventToGlobalAccelerator(e);
                  if (combo === "__CANCEL__") {
                    setRecordingShortcut(false);
                    setQuickHint(null);
                    return;
                  }
                  if (!combo) {
                    if (
                      e.key !== "Control" &&
                      e.key !== "Shift" &&
                      e.key !== "Alt" &&
                      e.key !== "Meta"
                    ) {
                      setQuickHint(t("shortcuts.invalidComboHint"));
                    }
                    return;
                  }
                  void saveQuickEntry(combo);
                }}
                className={`flex h-8 min-w-[152px] items-center justify-center rounded-lg border px-3 font-mono text-[12px] transition-colors focus:ring-2 focus:ring-[var(--accent-primary)] ${
                  recordingShortcut
                    ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                    : quickConflict || unavailable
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
              {quickCombo && !recordingShortcut && (
                <button
                  type="button"
                  data-testid="quick-entry-clear"
                  disabled={blocked}
                  title={t("shortcuts.clearShortcut")}
                  aria-label={t("shortcuts.clearShortcut")}
                  onClick={() => void saveQuickEntry("")}
                  className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          }
        />
        {recordingShortcut && (
          <form data-manual-shortcut data-shortcut-recorder="true"
            className="flex flex-wrap items-center gap-2 px-4 py-2 text-[12px]"
            onSubmit={(e) => {
              e.preventDefault();
              const value = String(new FormData(e.currentTarget).get("combo") ?? "");
              const combo = normalizeShortcutCombo(value);
              if (!combo) return setQuickHint(t("shortcuts.invalidComboHint"));
              void saveQuickEntry(combo);
            }}>
            <label htmlFor="manual-quick-entry" className="text-[var(--text-secondary)]">{t("shortcuts.quickManual")}</label>
            <input name="combo" id="manual-quick-entry" maxLength={48} autoComplete="off" spellCheck={false}
              onKeyDown={cancelManualKey} onBlur={leaveQuickRecorder}
              placeholder="Ctrl+Alt+Space" className="h-8 w-48 rounded-md border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-2 font-mono" />
            <button type="submit" onKeyDown={cancelManualKey} onBlur={leaveQuickRecorder}
              className="h-8 px-2 text-[var(--accent-primary)] hover:underline">{t("common.save")}</button>
          </form>
        )}
        {failedCombo && !savingQuickEntry && !recordingShortcut && !quickConflict && (
          <QuickEntryFeedback key={failedCombo} combo={failedCombo} alternative={report?.alternative}
            ownerKnown={Boolean(report?.otherEquaxisPid)} onUse={saveQuickEntry} />
        )}
      </SettingSection>

      <SettingSection
        id="sys-shortcuts"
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
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--accent-primary)]/45 bg-[var(--accent-soft)] px-2.5 text-[12px] font-medium text-[var(--accent-primary)] hover:bg-[var(--accent-primary)]/15"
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
                setAttempt(undefined);
                void updateSettings(
                  { shortcuts: { ...DEFAULT_WORKBENCH_SHORTCUTS } },
                  { throwOnError: true }
                ).catch((err) => {
                  setRecorderHint(sanitizeUserFacingError(err));
                });
              }}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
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
            className="flex items-start gap-2 bg-[var(--status-warn-soft)] px-4 py-2.5 text-[13px] text-[var(--status-warn)]"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="space-y-0.5">
              <div className="font-medium">
                {t("shortcuts.conflictDetected")}
              </div>
              {conflictEntries.map(([combo, ids]) => (
                <div key={combo} className="text-[12px]">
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
          <div role="alert" className="bg-[var(--bg-canvas)]/50 px-4 py-2 text-[12px] text-[var(--status-warn)]">
            {recorderHint}
          </div>
        )}

        {ALL_WORKBENCH_SHORTCUT_ACTIONS.map((action) => {
          const isRecording = recordingActionId === action.id;
          const combo = settings.shortcuts[action.id] ?? "";
          const display = formatShortcutForDisplay(combo);
          const isCustom = combo !== action.defaultCombo;
          const hasConflict = conflictNotice(action.id);

          return (
            <div
              key={action.id}
              className={`flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-[13px] ${
                hasConflict ? "bg-[var(--status-warn-soft)]/50" : ""
              }`}
            >
              <div className="min-w-0 flex-[1_1_192px]">
                <div className="flex items-center gap-2 font-medium text-[var(--text-primary)]">
                  <span>{selectByLocale(t.locale, action.labelZh, action.labelEn)}</span>
                </div>
                <div className="text-[12px] text-[var(--text-secondary)]">
                  {selectByLocale(t.locale, action.descZh, action.descEn)}
                </div>
                {hasConflict && <div role="status">{hasConflict}</div>}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  id={`shortcut-${action.id}`}
                  data-testid={`shortcut-record-${action.id}`}
                  data-shortcut-recorder={isRecording ? "true" : undefined}
                  onClick={() => {
                    setRecordingShortcut(false);
                    setAttempt(undefined);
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
                    if (rejectConflict(action.id, recorded)) return;
                    void updateSettings({ shortcuts: { [action.id]: recorded } }, { throwOnError: true }).catch(
                      (err) => {
                        setRecorderHint(sanitizeUserFacingError(err));
                      }
                    );
                  }}
                  className={`flex h-8 min-w-[126px] items-center justify-center rounded-lg border px-2.5 font-mono text-[12px] transition-colors focus:ring-2 focus:ring-[var(--accent-primary)] ${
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
                      setRecorderHint(null);
                      setAttempt(undefined);
                      void updateSettings(
                        { shortcuts: { [action.id]: "" } },
                        { throwOnError: true }
                      ).catch((err) => {
                        setRecorderHint(sanitizeUserFacingError(err));
                      });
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
                      setRecorderHint(null);
                      setAttempt(undefined);
                      if (rejectConflict(action.id, action.defaultCombo)) return;
                      void updateSettings(
                        { shortcuts: { [action.id]: action.defaultCombo } },
                        { throwOnError: true }
                      ).catch((err) => {
                        setRecorderHint(sanitizeUserFacingError(err));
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
            className="flex items-center justify-between gap-4 px-4 py-2.5 text-[13px]"
          >
            <span className="text-[var(--text-primary)]">{item.desc}</span>
            <kbd className="shrink-0 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[12px] text-[var(--text-secondary)]">
              {item.keys}
            </kbd>
          </div>
        ))}
      </SettingSection>
    </div>
  );
};
