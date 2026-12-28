import React, { useEffect, useRef, useState } from "react";
import { Check, Trash2, Upload, User } from "lucide-react";
import { compressAvatarFileToDataUrl, isAvatarImageDataUrl } from "../../../lib/avatar";
import { useT } from "../../../lib/i18n";
import { sanitizeUserFacingError } from "../../../lib/sanitize-notice";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { UserAvatar } from "../../UserAvatar";
import { SegmentedControl, SelectControl, SettingRow, SettingSection } from "../SettingsPrimitives";

export const GeneralTab: React.FC<{ highlightTerm?: string }> = () => {
  const settings = useDesktopStore((s) => s.settings);
  const updateSettings = useDesktopStore((s) => s.updateSettings);
  const t = useT(settings.appearance.locale);

  const toAvatarTextInput = (raw: string): string => (isAvatarImageDataUrl(raw) ? "" : raw);

  const [displayName, setDisplayName] = useState(settings.profile.displayName);
  const [avatar, setAvatar] = useState(() => toAvatarTextInput(settings.profile.avatar));
  const [globalInstructions, setGlobalInstructions] = useState(settings.profile.globalInstructions);
  const [savedFlag, setSavedFlag] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [avatarUploading, setAvatarUploading] = useState(false);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const avatarFileInputRef = useRef<HTMLInputElement | null>(null);
  const savingInstrRef = useRef(false);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    setDisplayName(settings.profile.displayName);
  }, [settings.profile.displayName]);

  useEffect(() => {
    setAvatar(toAvatarTextInput(settings.profile.avatar));
  }, [settings.profile.avatar]);

  useEffect(() => {
    setGlobalInstructions(settings.profile.globalInstructions);
  }, [settings.profile.globalInstructions]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    };
  }, []);

  const flashSaved = () => {
    if (!mountedRef.current) return;
    setSavedFlag(true);
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    savedTimerRef.current = setTimeout(() => {
      savedTimerRef.current = null;
      if (mountedRef.current) setSavedFlag(false);
    }, 1500);
  };

  const commitProfilePatch = async (patch: Partial<typeof settings.profile>): Promise<boolean> => {
    setProfileError(null);
    setSavedFlag(false);
    try {
      await updateSettings({ profile: patch }, { throwOnError: true });
      flashSaved();
      return true;
    } catch (err) {
      if (mountedRef.current) {
        setProfileError(sanitizeUserFacingError(err));
      }
      return false;
    }
  };

  const handleSaveInstructions = async () => {
    if (savingInstrRef.current || globalInstructions === settings.profile.globalInstructions) {
      return;
    }
    savingInstrRef.current = true;
    try {
      await commitProfilePatch({ globalInstructions });
    } finally {
      savingInstrRef.current = false;
    }
  };

  const handleAvatarFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setAvatarError(null);
    setAvatarUploading(true);
    try {
      const dataUrl = await compressAvatarFileToDataUrl(file, 128);
      await commitProfilePatch({ avatar: dataUrl });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setAvatarError(t("prefs.general.avatarUploadFailed", { msg }));
    } finally {
      setAvatarUploading(false);
    }
  };

  const hasImageAvatar = isAvatarImageDataUrl(settings.profile.avatar);

  return (
    <div className="space-y-6">
      {profileError && (
        <div
          role="alert"
          data-testid="general-profile-error"
          className="rounded-xl border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-4 py-2.5 text-[12px] text-[var(--status-danger)]"
        >
          {profileError}
        </div>
      )}
      <SettingSection
        title={t("prefs.general.profileSection")}
        action={
          savedFlag ? (
            <span className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--status-ok)]">
              <Check className="h-4 w-4" />
              {t("prefs.general.saved")}
            </span>
          ) : null
        }
      >
        <SettingRow
          id="avatar"
          title={t("prefs.general.avatarTitle")}
          description={t("prefs.general.avatarDesc")}
          control={
            <div className="flex flex-col items-end gap-1.5">
              <div className="flex flex-wrap items-center justify-end gap-2">
                <input
                  ref={avatarFileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  onChange={(e) => void handleAvatarFileChange(e)}
                  aria-label={t("prefs.general.uploadAvatarAria")}
                  className="hidden"
                />
                <button
                  type="button"
                  disabled={avatarUploading}
                  onClick={() => avatarFileInputRef.current?.click()}
                  aria-label={t("prefs.general.clickChangeAvatarAria")}
                  title={t("prefs.general.uploadAvatarTitle")}
                  className="group relative flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:cursor-wait disabled:opacity-60"
                >
                  <UserAvatar
                    avatar={settings.profile.avatar}
                    displayName={displayName}
                    sizeClass="h-10 w-10"
                    fallbackIcon={<User className="h-4.5 w-4.5" />}
                  />
                  <span className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-full bg-black/50 text-white opacity-0 transition-opacity group-hover:opacity-100">
                    <Upload className="h-4 w-4" />
                  </span>
                </button>
                <button
                  type="button"
                  disabled={avatarUploading}
                  onClick={() => avatarFileInputRef.current?.click()}
                  className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 text-[13px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent-primary)] hover:bg-[var(--bg-hover)] disabled:cursor-wait disabled:opacity-50"
                >
                  <Upload className="h-4 w-4 text-[var(--text-secondary)]" />
                  {avatarUploading ? t("prefs.general.processing") : t("prefs.general.changeAvatar")}
                </button>
                {hasImageAvatar && (
                  <button
                    type="button"
                    disabled={avatarUploading}
                    onClick={() => {
                      setAvatarError(null);
                      void commitProfilePatch({ avatar: "" });
                    }}
                    title={t("prefs.general.clearAvatarTitle")}
                    className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-transparent px-2 text-[12px] text-[var(--text-secondary)] transition-colors hover:border-[var(--status-danger)]/50 hover:text-[var(--status-danger)] disabled:opacity-50"
                  >
                    <Trash2 className="h-4 w-4" />
                    {t("prefs.general.removeAvatar")}
                  </button>
                )}
                <input
                  value={avatar}
                  maxLength={4}
                  onChange={(e) => setAvatar(e.target.value)}
                  onBlur={() => {
                    const currentTextValue = toAvatarTextInput(settings.profile.avatar);
                    if (avatar !== currentTextValue) {
                      setAvatarError(null);
                      void commitProfilePatch({ avatar });
                    }
                  }}
                  placeholder="EQ"
                  aria-label="Avatar"
                  className="h-8 w-16 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2 text-center font-mono text-[13px] text-[var(--text-primary)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
                />
                <input
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  onBlur={() => {
                    if (displayName !== settings.profile.displayName) {
                      void commitProfilePatch({ displayName });
                    }
                  }}
                  placeholder={t("prefs.general.displayNamePlaceholder")}
                  aria-label="Display name"
                  className="h-8 w-36 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 text-[13px] text-[var(--text-primary)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
                />
              </div>
              {avatarError && (
                <div role="alert" className="text-[12px] text-[var(--status-danger)]">
                  {avatarError}
                </div>
              )}
            </div>
          }
        />

        <SettingRow
          id="work-role"
          title={t("prefs.general.workRole")}
          control={
            <SelectControl
              value={settings.profile.workRole}
              onChange={(val) => void commitProfilePatch({ workRole: val })}
              options={[
                { value: "", label: t("prefs.general.workRoleUnset") },
                { value: "software-engineering", label: t("prefs.general.workRoleSoftware") },
                { value: "architecture", label: t("prefs.general.workRoleArchitecture") },
                { value: "ai-data", label: t("prefs.general.workRoleAiData") },
                { value: "product-design", label: t("prefs.general.workRoleDesign") },
                { value: "devops-security", label: t("prefs.general.workRoleDevops") },
                { value: "research", label: t("prefs.general.workRoleResearch") },
                { value: "other", label: t("prefs.general.workRoleOther") }
              ]}
            />
          }
        />

        <div id="global-instr" className="space-y-2 px-4 py-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="text-[14px] font-medium text-[var(--text-primary)]">
              {t("prefs.general.globalInstructions")}
            </div>
            {globalInstructions !== settings.profile.globalInstructions && (
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void handleSaveInstructions()}
                className="rounded-lg bg-[var(--accent-primary)] px-2.5 py-1 text-[12px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
              >
                {t("prefs.general.saveInstructions")}
              </button>
            )}
          </div>
          <textarea
            rows={3}
            value={globalInstructions}
            onChange={(e) => setGlobalInstructions(e.target.value)}
            onBlur={() => void handleSaveInstructions()}
            placeholder={t("prefs.general.globalInstructionsPlaceholder")}
            className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-input)] px-3 py-2 text-[14px] leading-relaxed text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
          />
        </div>
      </SettingSection>

      <SettingSection title={t("prefs.general.languageRegion")}>
        <SettingRow
          id="language"
          title={t("settingsLanguage")}
          control={
            <SegmentedControl<"zh" | "en">
              value={settings.appearance.locale}
              onChange={(locale) => {
                setProfileError(null);
                void updateSettings({ appearance: { locale } }, { throwOnError: true }).catch((err) => {
                  if (mountedRef.current) setProfileError(sanitizeUserFacingError(err));
                });
              }}
              options={[
                { value: "zh", label: "简体中文" },
                { value: "en", label: "English" }
              ]}
            />
          }
        />
      </SettingSection>
    </div>
  );
};
