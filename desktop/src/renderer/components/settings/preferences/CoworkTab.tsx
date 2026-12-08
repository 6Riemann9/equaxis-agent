import React, { useEffect, useRef, useState } from "react";
import { Check, FolderCheck, FolderOpen, FolderPlus, Trash2 } from "lucide-react";
import { getDesktopClient } from "../../../lib/client";
import { useT } from "../../../lib/i18n";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { SettingRow, SettingSection } from "../SettingsPrimitives";

export const CoworkTab: React.FC = () => {
  const settings = useDesktopStore((s) => s.settings);
  const updateSettings = useDesktopStore((s) => s.updateSettings);
  const t = useT(settings.appearance.locale);

  const [coworkInstr, setCoworkInstr] = useState(settings.cowork.globalInstructions);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [savedFlag, setSavedFlag] = useState(false);
  const savingInstrRef = useRef(false);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setCoworkInstr(settings.cowork.globalInstructions);
  }, [settings.cowork.globalInstructions]);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    };
  }, []);

  const flashSaved = () => {
    setSavedFlag(true);
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    savedTimerRef.current = setTimeout(() => setSavedFlag(false), 1500);
  };

  const api = getDesktopClient();
  const artifactsDirTrimmed = settings.cowork.artifactsDir.trim();
  const hasArtifactsDir = artifactsDirTrimmed.length > 0;

  const handleChangeArtifactsDir = async () => {
    setErrorMsg(null);
    const chosen = await api.pickDirectory();
    if (!chosen) return;
    try {
      await updateSettings({ cowork: { artifactsDir: chosen } }, { throwOnError: true });
      flashSaved();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAddTrustedFolder = async () => {
    setErrorMsg(null);
    const chosen = await api.pickDirectory();
    if (!chosen) return;
    if (settings.cowork.trustedFolders.includes(chosen)) return;
    try {
      await updateSettings(
        {
          cowork: { trustedFolders: [...settings.cowork.trustedFolders, chosen] }
        },
        { throwOnError: true }
      );
      flashSaved();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRemoveTrustedFolder = async (folder: string) => {
    setErrorMsg(null);
    try {
      await updateSettings(
        {
          cowork: {
            trustedFolders: settings.cowork.trustedFolders.filter((f) => f !== folder)
          }
        },
        { throwOnError: true }
      );
      flashSaved();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveInstructions = async () => {
    if (savingInstrRef.current || coworkInstr === settings.cowork.globalInstructions) return;
    savingInstrRef.current = true;
    setErrorMsg(null);
    try {
      await updateSettings(
        { cowork: { globalInstructions: coworkInstr } },
        { throwOnError: true }
      );
      flashSaved();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      savingInstrRef.current = false;
    }
  };

  return (
    <div className="space-y-6">
      {errorMsg && (
        <div className="rounded-xl border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-3.5 py-2 text-[12px] text-[var(--status-danger)]">
          {errorMsg}
        </div>
      )}

      <SettingSection
        title={t("prefs.cowork.section")}
        action={
          savedFlag ? (
            <span className="inline-flex items-center gap-1 text-[11.5px] text-[var(--status-ok)]">
              <Check className="h-3.5 w-3.5" />
              {t("prefs.cowork.saved")}
            </span>
          ) : null
        }
      >
        <SettingRow
          title={t("prefs.cowork.filesTitle")}
          description={
            <span>
              {t("prefs.cowork.filesDescPrefix")}
              {api.isElectron && typeof api.openPath === "function" && hasArtifactsDir ? (
                <button
                  type="button"
                  onClick={() => void api.openPath?.(artifactsDirTrimmed)}
                  className="font-mono text-[var(--accent-primary)] underline underline-offset-2 hover:text-[var(--accent-hover)]"
                >
                  {artifactsDirTrimmed}
                </button>
              ) : (
                <span className="font-mono text-[var(--text-secondary)]">
                  {artifactsDirTrimmed || "~/.equaxis/cowork"}
                </span>
              )}
            </span>
          }
          control={
            <div className="flex items-center gap-1.5">
              {api.isElectron && typeof api.openPath === "function" && (
                <button
                  type="button"
                  disabled={!hasArtifactsDir}
                  onClick={() => {
                    if (hasArtifactsDir) void api.openPath?.(artifactsDirTrimmed);
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <FolderOpen className="h-3.5 w-3.5" /><span>{t("prefs.cowork.open")}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleChangeArtifactsDir()}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
              >
                <span>{t("prefs.cowork.change")}</span>
              </button>
            </div>
          }
        />

        <div className="space-y-3 px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-[13px] font-medium text-[var(--text-primary)]">
              {t("prefs.cowork.trustedFolders")}
            </div>
            <button
              type="button"
              onClick={() => void handleAddTrustedFolder()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
            >
              <FolderPlus className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span>{t("prefs.cowork.addFolder")}</span>
            </button>
          </div>

          {settings.cowork.trustedFolders.length === 0 ? (
            <div className="rounded-lg border border-dashed border-[var(--border-subtle)]/80 bg-[var(--bg-canvas)]/40 px-3 py-4 text-center text-[11.5px] text-[var(--text-muted)]">
              {t("prefs.cowork.noTrustedFolders")}
            </div>
          ) : (
            <div className="space-y-1.5">
              {settings.cowork.trustedFolders.map((folder) => (
                <div
                  key={folder}
                  className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-canvas)]/65 px-3 py-2 text-[12px] ring-1 ring-[var(--border-subtle)]/65"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <FolderCheck className="h-3.5 w-3.5 shrink-0 text-[var(--status-ok)]" />
                    <span className="truncate font-mono text-[var(--text-primary)]">{folder}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {api.isElectron && typeof api.openPath === "function" && (
                      <button type="button" onClick={() => void api.openPath?.(folder)} title={t("prefs.cowork.openFolder")} aria-label={t("prefs.cowork.openFolder")} className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]">
                        <FolderOpen className="h-3.5 w-3.5" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleRemoveTrustedFolder(folder)}
                      title={t("prefs.cowork.removeFolder")}
                      aria-label={t("prefs.cowork.removeFolder")}
                      className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)]"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="space-y-2 px-4 py-3.5">
          <div className="flex items-center justify-between">
            <div className="text-[13px] font-medium text-[var(--text-primary)]">
              {t("prefs.cowork.globalInstructions")}
            </div>
            {coworkInstr !== settings.cowork.globalInstructions && (
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void handleSaveInstructions()}
                className="rounded-lg bg-[var(--accent-primary)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
              >
                {t("prefs.cowork.save")}
              </button>
            )}
          </div>
          <textarea
            rows={4}
            value={coworkInstr}
            onChange={(e) => setCoworkInstr(e.target.value)}
            onBlur={() => void handleSaveInstructions()}
            placeholder={t("prefs.cowork.placeholder")}
            className="w-full rounded-xl border border-[var(--border-strong)]/80 bg-[var(--bg-input)] px-3 py-2 text-[12.5px] leading-relaxed text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
          />
        </div>
      </SettingSection>
    </div>
  );
};
