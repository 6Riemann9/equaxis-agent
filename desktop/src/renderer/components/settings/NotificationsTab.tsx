import React, { useEffect, useState } from "react";
import { EqIcon } from "../EquaxisIcons";
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  Loader2,
  Play,
  Send,
  Volume2,
  Webhook
} from "lucide-react";
import type { NotificationDispatchResult, NotificationSoundPreset } from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { useT } from "../../lib/i18n";
import { playNotificationSound } from "../../lib/sound";
import { useDesktopStore } from "../../store/useDesktopStore";
import {
  SegmentedControl,
  SettingRow,
  SettingSection,
  ToggleSwitch
} from "./SettingsPrimitives";

type TestTarget = "all" | "webhook" | "ntfy" | "telegram";

function isValidHttpEndpointUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export const NotificationsTab: React.FC = () => {
  const settings = useDesktopStore((s) => s.settings);
  const updateSettings = useDesktopStore((s) => s.updateSettings);
  const locale = settings.appearance.locale;
  const t = useT(locale);
  const notif = settings.notifications;

  const [webhookUrl, setWebhookUrl] = useState(notif.channels.webhookUrl);
  const [ntfyUrl, setNtfyUrl] = useState(notif.channels.ntfyUrl);
  const [telegramBotToken, setTelegramBotToken] = useState(notif.channels.telegramBotToken);
  const [telegramChatId, setTelegramChatId] = useState(notif.channels.telegramChatId);
  const [showTelegramToken, setShowTelegramToken] = useState(false);

  const [savingChannels, setSavingChannels] = useState(false);
  const [channelError, setChannelError] = useState<string | null>(null);
  const [channelSaved, setChannelSaved] = useState(false);

  const [testingTarget, setTestingTarget] = useState<TestTarget | null>(null);
  const [testResult, setTestResult] = useState<NotificationDispatchResult | null>(null);

  const hasElectronBridge =
    typeof window !== "undefined" &&
    Boolean(window.equaxis);

  const [browserPerm, setBrowserPerm] = useState<string>(() => {
    if (typeof window !== "undefined" && typeof window.Notification === "function") {
      return window.Notification.permission;
    }
    return "unsupported";
  });

  useEffect(() => {
    setWebhookUrl(notif.channels.webhookUrl);
    setNtfyUrl(notif.channels.ntfyUrl);
    setTelegramBotToken(notif.channels.telegramBotToken);
    setTelegramChatId(notif.channels.telegramChatId);
  }, [
    notif.channels.webhookUrl,
    notif.channels.ntfyUrl,
    notif.channels.telegramBotToken,
    notif.channels.telegramChatId
  ]);

  const channelsDirty =
    webhookUrl.trim() !== notif.channels.webhookUrl ||
    ntfyUrl.trim() !== notif.channels.ntfyUrl ||
    telegramBotToken.trim() !== notif.channels.telegramBotToken ||
    telegramChatId.trim() !== notif.channels.telegramChatId;

  const persistChannels = async (): Promise<boolean> => {
    const nextWebhook = webhookUrl.trim();
    const nextNtfy = ntfyUrl.trim();
    if (!isValidHttpEndpointUrl(nextWebhook)) {
      setChannelError(t("sx.notif.invalidUrl", { field: "Webhook URL" }));
      return false;
    }
    if (!isValidHttpEndpointUrl(nextNtfy)) {
      setChannelError(t("sx.notif.invalidUrl", { field: "ntfy Topic URL" }));
      return false;
    }

    setSavingChannels(true);
    setChannelError(null);
    setChannelSaved(false);
    try {
      await updateSettings(
        {
          notifications: {
            channels: {
              webhookUrl: nextWebhook,
              ntfyUrl: nextNtfy,
              telegramBotToken: telegramBotToken.trim(),
              telegramChatId: telegramChatId.trim()
            }
          }
        },
        { throwOnError: true }
      );
      setChannelSaved(true);
      setTimeout(() => setChannelSaved(false), 2000);
      return true;
    } catch (err) {
      setChannelError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setSavingChannels(false);
    }
  };

  const runNotificationTest = async (target: TestTarget) => {
    if (!notif.enabled || testingTarget !== null) return;
    if (channelsDirty) {
      const ok = await persistChannels();
      if (!ok) return;
    }
    setTestingTarget(target);
    setTestResult(null);

    if (target === "all" && notif.soundEnabled && notif.soundPreset !== "none") {
      playNotificationSound(notif.soundPreset);
    }

    let webBannerSent = false;
    if (
      target === "all" &&
      !hasElectronBridge &&
      notif.nativeBanner &&
      typeof window !== "undefined" &&
      typeof window.Notification === "function"
    ) {
      let perm = window.Notification.permission;
      if (perm === "default") {
        perm = await window.Notification.requestPermission().catch(() => perm);
        setBrowserPerm(perm);
      }
      if (perm === "granted") {
        try {
          new window.Notification(t("sx.notif.webTestTitle"), {
            body: t("sx.notif.webTestBody")
          });
          webBannerSent = true;
        } catch {
          // catch-ok: 浏览器桌面 Notification 权限受限或不支持时跳过网页端测试横幅
        }
      }
    }

    try {
      const res = await getDesktopClient().notificationsTest({ channel: target });
      setTestResult({
        ...res,
        delivered: res.delivered || webBannerSent,
        channels: {
          ...res.channels,
          native: res.channels.native || webBannerSent
        }
      });
    } catch (err) {
      setTestResult({
        delivered: webBannerSent,
        channels: {
          native: webBannerSent,
          flash: false,
          webhook: null,
          ntfy: null,
          telegram: null
        },
        errors: [err instanceof Error ? err.message : String(err)]
      });
    } finally {
      setTestingTarget(null);
    }
  };

  const requestBrowserPermission = async () => {
    if (typeof window === "undefined" || typeof window.Notification !== "function") return;
    const next = await window.Notification.requestPermission().catch(() => browserPerm);
    setBrowserPerm(next);
  };

  const masterDisabled = !notif.enabled;

  return (
    <div className="space-y-6">
      <SettingSection
        id="notify-attention"
        title={t("sx.notif.sectionTitle")}
        description={t("sx.notif.sectionDesc")}
        action={
          <button
            type="button"
            data-testid="notifications-test-btn"
            disabled={masterDisabled || testingTarget !== null}
            onClick={() => void runNotificationTest("all")}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-3 text-[12px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)]/15 disabled:opacity-50"
          >
            {testingTarget === "all" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Send className="h-3.5 w-3.5" />
            )}
            <span>{t("sx.notif.sendTest")}</span>
          </button>
        }
      >
        <SettingRow
          icon={<Bell className="h-4 w-4 text-[var(--accent-primary)]" />}
          title={t("sx.notif.enableTitle")}
          description={t("sx.notif.enableDesc")}
          control={
            <ToggleSwitch
              checked={notif.enabled}
              label="Enable notifications"
              onChange={(enabled) => void updateSettings({ notifications: { enabled } })}
            />
          }
        />

        <SettingRow
          indented
          title={t("sx.notif.nativeTitle")}
          description={
            hasElectronBridge
              ? t("sx.notif.nativeDescElectron")
              : t("sx.notif.nativeDescWebBridge", { perm: browserPerm })
          }
          control={
            <div className="flex items-center gap-2">
              {!hasElectronBridge && browserPerm === "default" && (
                <button
                  type="button"
                  onClick={() => void requestBrowserPermission()}
                  className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
                >
                  {t("sx.notif.allowBrowser")}
                </button>
              )}
              <ToggleSwitch
                checked={notif.nativeBanner}
                disabled={masterDisabled}
                label="Native OS notifications"
                onChange={(nativeBanner) =>
                  void updateSettings({ notifications: { nativeBanner } })
                }
              />
            </div>
          }
        />

        <SettingRow
          icon={<Volume2 className="h-4 w-4" />}
          indented
          title={t("sx.notif.soundTitle")}
          description={t("sx.notif.soundDesc")}
          control={
            <ToggleSwitch
              checked={notif.soundEnabled}
              disabled={masterDisabled}
              label="Play sound cues"
              onChange={(soundEnabled) =>
                void updateSettings({ notifications: { soundEnabled } })
              }
            />
          }
        />

        <SettingRow
          indented
          title={t("sx.notif.presetTitle")}
          description={t("sx.notif.presetDesc")}
          control={
            <div className="flex flex-wrap items-center justify-end gap-2">
              <SegmentedControl<NotificationSoundPreset>
                value={notif.soundPreset}
                disabled={masterDisabled || !notif.soundEnabled}
                onChange={(soundPreset) => {
                  void updateSettings({ notifications: { soundPreset } });
                  if (soundPreset !== "none") {
                    playNotificationSound(soundPreset);
                  }
                }}
                options={[
                  { value: "subtle", label: t("sx.notif.presetSubtle") },
                  { value: "bell", label: t("sx.notif.presetBell") },
                  { value: "none", label: t("sx.notif.presetNone") }
                ]}
              />
              <button
                type="button"
                disabled={
                  masterDisabled || !notif.soundEnabled || notif.soundPreset === "none"
                }
                onClick={() => playNotificationSound(notif.soundPreset)}
                title={t("sx.notif.previewSoundTitle")}
                className="inline-flex h-8 items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-40"
              >
                <Play className="h-3 w-3" />
                <span>{t("sx.notif.previewSoundBtn")}</span>
              </button>
            </div>
          }
        />

        <SettingRow
          indented
          title={t("sx.notif.unfocusedTitle")}
          description={t("sx.notif.unfocusedDesc")}
          control={
            <ToggleSwitch
              checked={notif.onlyWhenUnfocused}
              disabled={masterDisabled}
              label="Only when unfocused"
              onChange={(onlyWhenUnfocused) =>
                void updateSettings({ notifications: { onlyWhenUnfocused } })
              }
            />
          }
        />

        <SettingRow
          indented
          title={t("sx.notif.flashTitle")}
          description={t("sx.notif.flashDesc")}
          control={
            <ToggleSwitch
              checked={notif.flashTaskbar}
              disabled={masterDisabled}
              label="Flash taskbar on attention"
              onChange={(flashTaskbar) =>
                void updateSettings({ notifications: { flashTaskbar } })
              }
            />
          }
        />
      </SettingSection>

      {testResult && (
        <div
          data-testid="notifications-test-result"
          className={`flex items-start gap-2.5 rounded-xl border px-4 py-3 text-[12px] ${
            testResult.errors.length > 0 && !testResult.delivered
              ? "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
              : testResult.errors.length > 0
                ? "border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] text-[var(--text-primary)]"
                : "border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
          }`}
        >
          {testResult.errors.length > 0 && !testResult.delivered ? (
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          ) : (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
          )}
          <div className="min-w-0 flex-1 space-y-1">
            <div className="font-medium">
              {testResult.delivered
                ? t("sx.notif.testDispatched")
                : t("sx.notif.testNoChannel")}
            </div>
            <div className="flex flex-wrap gap-2 font-mono text-[11px] opacity-90">
              <span>native:{String(testResult.channels.native)}</span>
              <span>flash:{String(testResult.channels.flash)}</span>
              {testResult.channels.webhook !== null && (
                <span>webhook:{String(testResult.channels.webhook)}</span>
              )}
              {testResult.channels.ntfy !== null && (
                <span>ntfy:{String(testResult.channels.ntfy)}</span>
              )}
              {testResult.channels.telegram !== null && (
                <span>telegram:{String(testResult.channels.telegram)}</span>
              )}
            </div>
            {testResult.errors.length > 0 && (
              <ul className="list-disc space-y-0.5 pl-4 text-[11px]">
                {testResult.errors.map((msg, idx) => (
                  <li key={idx}>{msg}</li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      <SettingSection
        id="notify-events"
        title={t("sx.notif.eventsTitle")}
        description={t("sx.notif.eventsDesc")}
      >
        <SettingRow
          title={t("sx.notif.eventCompletedTitle")}
          description={t("sx.notif.eventCompletedDesc")}
          control={
            <ToggleSwitch
              checked={notif.events.agentCompleted}
              disabled={masterDisabled}
              label="Notify agent completed"
              onChange={(agentCompleted) =>
                void updateSettings({ notifications: { events: { agentCompleted } } })
              }
            />
          }
        />
        <SettingRow
          title={t("sx.notif.eventApprovalTitle")}
          description={t("sx.notif.eventApprovalDesc")}
          control={
            <ToggleSwitch
              checked={notif.events.approvalRequested}
              disabled={masterDisabled}
              label="Notify approval requested"
              onChange={(approvalRequested) =>
                void updateSettings({ notifications: { events: { approvalRequested } } })
              }
            />
          }
        />
        <SettingRow
          title={t("sx.notif.eventErrorTitle")}
          description={t("sx.notif.eventErrorDesc")}
          control={
            <ToggleSwitch
              checked={notif.events.agentError}
              disabled={masterDisabled}
              label="Notify agent error"
              onChange={(agentError) =>
                void updateSettings({ notifications: { events: { agentError } } })
              }
            />
          }
        />
        <SettingRow
          title={t("sx.notif.eventScheduleTitle")}
          description={t("sx.notif.eventScheduleDesc")}
          control={
            <ToggleSwitch
              checked={notif.events.scheduleCompleted}
              disabled={masterDisabled}
              label="Notify schedule completed"
              onChange={(scheduleCompleted) =>
                void updateSettings({ notifications: { events: { scheduleCompleted } } })
              }
            />
          }
        />
      </SettingSection>

      <SettingSection
        id="notify-channels"
        title={t("sx.notif.channelsTitle")}
        description={t("sx.notif.channelsDesc")}
        action={
          <button
            type="button"
            disabled={savingChannels || !channelsDirty}
            onClick={() => void persistChannels()}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-50"
          >
            {savingChannels && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>
              {channelSaved
                ? t("sx.notif.channelsSaved")
                : t("sx.notif.channelsSaveBtn")}
            </span>
          </button>
        }
      >
        <div className="space-y-4 px-4 py-3.5">
          {channelError && (
            <div className="rounded-lg border border-[var(--status-danger)]/40 bg-[var(--status-danger)]/10 px-3 py-2 text-[12px] text-[var(--status-danger)]">
              {channelError}
            </div>
          )}

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label
                htmlFor="notif-webhook-url"
                className="flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--text-primary)]"
              >
                <Webhook className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                <span>Webhook URL</span>
              </label>
              <button
                type="button"
                disabled={masterDisabled || !webhookUrl.trim() || testingTarget !== null}
                onClick={() => void runNotificationTest("webhook")}
                className="text-[11px] font-medium text-[var(--accent-primary)] hover:underline disabled:opacity-40"
              >
                {t("sx.notif.testWebhook")}
              </button>
            </div>
            <input
              id="notif-webhook-url"
              type="url"
              value={webhookUrl}
              onChange={(e) => setWebhookUrl(e.target.value)}
              placeholder="https://example.com/hooks/equaxis"
              className="h-8 w-full rounded-lg border border-[var(--border-strong)]/80 bg-[var(--bg-input)] px-3 font-mono text-[12px] text-[var(--text-primary)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label
                htmlFor="notif-ntfy-url"
                className="text-[12.5px] font-medium text-[var(--text-primary)]"
              >
                ntfy Topic URL
              </label>
              <button
                type="button"
                disabled={masterDisabled || !ntfyUrl.trim() || testingTarget !== null}
                onClick={() => void runNotificationTest("ntfy")}
                className="text-[11px] font-medium text-[var(--accent-primary)] hover:underline disabled:opacity-40"
              >
                {t("sx.notif.testNtfy")}
              </button>
            </div>
            <input
              id="notif-ntfy-url"
              type="url"
              value={ntfyUrl}
              onChange={(e) => setNtfyUrl(e.target.value)}
              placeholder="https://ntfy.sh/equaxis-alerts"
              className="h-8 w-full rounded-lg border border-[var(--border-strong)]/80 bg-[var(--bg-input)] px-3 font-mono text-[12px] text-[var(--text-primary)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
            />
          </div>

          <div className="grid gap-3 @[540px]:grid-cols-2">
            <div className="min-w-0 space-y-1.5">
              <label
                htmlFor="notif-telegram-bot-token"
                className="text-[12.5px] font-medium text-[var(--text-primary)]"
              >
                Telegram Bot Token
              </label>
              <div className="relative">
                <input
                  id="notif-telegram-bot-token"
                  type={showTelegramToken ? "text" : "password"}
                  value={telegramBotToken}
                  onChange={(e) => setTelegramBotToken(e.target.value)}
                  placeholder="123456:ABC-..."
                  autoComplete="off"
                  className="h-8 w-full rounded-lg border border-[var(--border-strong)]/80 bg-[var(--bg-input)] pr-9 pl-3 font-mono text-[12px] text-[var(--text-primary)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
                />
                <button
                  type="button"
                  onClick={() => setShowTelegramToken((v) => !v)}
                  aria-label={showTelegramToken ? t("a11y.hideToken") : t("a11y.showToken")}
                  title={showTelegramToken ? t("sx.notif.hide") : t("sx.notif.show")}
                  className="absolute top-1 right-2 rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  {showTelegramToken ? (
                    <EqIcon name="eye-off" size={14} className="h-3.5 w-3.5" />
                  ) : (
                    <EqIcon name="eye" size={14} className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>
            </div>

            <div className="min-w-0 space-y-1.5">
              <div className="flex items-center justify-between">
                <label
                  htmlFor="notif-telegram-chat-id"
                  className="text-[12.5px] font-medium text-[var(--text-primary)]"
                >
                  Telegram Chat ID
                </label>
                <button
                  type="button"
                  disabled={
                    masterDisabled ||
                    !telegramBotToken.trim() ||
                    !telegramChatId.trim() ||
                    testingTarget !== null
                  }
                  onClick={() => void runNotificationTest("telegram")}
                  className="text-[11px] font-medium text-[var(--accent-primary)] hover:underline disabled:opacity-40"
                >
                  {t("sx.notif.testTelegram")}
                </button>
              </div>
              <input
                id="notif-telegram-chat-id"
                type="text"
                value={telegramChatId}
                onChange={(e) => setTelegramChatId(e.target.value)}
                placeholder="-1001234567890"
                className="h-8 w-full rounded-lg border border-[var(--border-strong)]/80 bg-[var(--bg-input)] px-3 font-mono text-[12px] text-[var(--text-primary)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
              />
            </div>
          </div>
        </div>
      </SettingSection>
    </div>
  );
};
