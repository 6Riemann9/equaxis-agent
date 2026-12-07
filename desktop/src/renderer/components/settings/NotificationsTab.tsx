import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  Play,
  Send,
  Volume2,
  Webhook
} from "lucide-react";
import type { NotificationDispatchResult, NotificationSoundPreset } from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { translate } from "../../lib/i18n";
import { playNotificationSound } from "../../lib/sound";
import { useDesktopStore } from "../../store/useDesktopStore";
import {
  SegmentedControl,
  SettingRow,
  SettingSection,
  ToggleSwitch
} from "./SettingsPrimitives";

type TestTarget = "all" | "webhook" | "ntfy" | "telegram";

export const NotificationsTab: React.FC = () => {
  const settings = useDesktopStore((s) => s.settings);
  const updateSettings = useDesktopStore((s) => s.updateSettings);
  const locale = settings.appearance.locale;
  const isZh = locale === "zh";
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
    setSavingChannels(true);
    setChannelError(null);
    setChannelSaved(false);
    try {
      await updateSettings(
        {
          notifications: {
            channels: {
              webhookUrl: webhookUrl.trim(),
              ntfyUrl: ntfyUrl.trim(),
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
          new window.Notification("Equaxis Desktop · 测试通知", {
            body: isZh
              ? "浏览器通知横幅与提示音已响应。"
              : "Browser notification banner and chime verified."
          });
          webBannerSent = true;
        } catch {
          // ignore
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
        title={isZh ? "通知策略与提示音" : "Delivery & sound cues"}
        description={
          isZh
            ? "配置系统横幅、Web Audio 合成提示音与任务栏注意力提醒"
            : "Configure OS banners, synthesized chimes, focus gating, and taskbar attention"
        }
        action={
          <button
            type="button"
            data-testid="notifications-test-btn"
            disabled={testingTarget !== null}
            onClick={() => void runNotificationTest("all")}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-3 text-[12px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)]/15 disabled:opacity-50"
          >
            {testingTarget === "all" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Send className="h-3.5 w-3.5" />
            )}
            <span>{isZh ? "发送测试通知" : "Send test notification"}</span>
          </button>
        }
      >
        <SettingRow
          icon={<Bell className="h-4 w-4 text-[var(--accent-primary)]" />}
          title={isZh ? "开启桌面端通知" : "Enable notifications"}
          description={
            isZh
              ? "关闭后将暂停所有事件通知、提示音及远端推送渠道"
              : "Master switch for all desktop banners, sound cues, and remote channels"
          }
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
          title={isZh ? "系统原生横幅通知" : "Native OS notifications"}
          description={
            hasElectronBridge
              ? isZh
                ? "通过系统通知中心弹窗提示；在 Web 模式下自动降级为浏览器 Notification"
                : "Show desktop banners via OS notification center (or Web Notifications fallback)"
              : isZh
                ? `当前运行于 Web Bridge，浏览器权限：${browserPerm}`
                : `Running in Web Bridge; browser permission: ${browserPerm}`
          }
          control={
            <div className="flex items-center gap-2">
              {!hasElectronBridge && browserPerm === "default" && (
                <button
                  type="button"
                  onClick={() => void requestBrowserPermission()}
                  className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
                >
                  {isZh ? "授权浏览器" : "Allow"}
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
          title={isZh ? "播放完成与提醒提示音" : "Play sound cues"}
          description={
            isZh
              ? "内置柔和音频合成器，无需联网或外部音频文件"
              : "Synthesized via Web Audio API with zero external audio assets"
          }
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
          title={isZh ? "提示音风格" : "Sound preset"}
          description={
            isZh
              ? "选择温和提示音、清脆铃声或仅保持视觉提醒"
              : "Pick subtle chime, crisp bell, or silent visual alerts"
          }
          control={
            <div className="flex items-center gap-2">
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
                  { value: "subtle", label: isZh ? "柔和" : "Subtle" },
                  { value: "bell", label: isZh ? "铃声" : "Bell" },
                  { value: "none", label: isZh ? "静音" : "None" }
                ]}
              />
              <button
                type="button"
                disabled={
                  masterDisabled || !notif.soundEnabled || notif.soundPreset === "none"
                }
                onClick={() => playNotificationSound(notif.soundPreset)}
                title={isZh ? "试听当前提示音" : "Preview sound"}
                className="inline-flex h-8 items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-40"
              >
                <Play className="h-3 w-3" />
                <span>{isZh ? "试听" : "Play"}</span>
              </button>
            </div>
          }
        />

        <SettingRow
          indented
          title={isZh ? "仅窗口失焦或最小化时触发" : "Only when window is unfocused"}
          description={
            isZh
              ? "避免你在当前窗口紧盯输出时频繁弹出重复提醒"
              : "Suppress alerts while Equaxis is actively focused in the foreground"
          }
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
          title={isZh ? "需要关注时任务栏闪烁" : "Flash taskbar on attention"}
          description={
            isZh
              ? "会话完成或触发高风险审批时闪烁窗口任务栏图标（与旧版 Code 设置双向同步）"
              : "Highlight taskbar icon when turn finishes or approval awaits"
          }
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
                ? isZh
                  ? "测试通知已发送"
                  : "Test notification dispatched"
                : isZh
                  ? "未能通过可用通道投递测试通知"
                  : "No active notification channel delivered"}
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
        title={isZh ? "按事件粒度订阅" : "Event subscriptions"}
        description={
          isZh
            ? "精细控制哪些运行时事件需要触发提醒与推送"
            : "Choose which agent and scheduler events emit notifications"
        }
      >
        <SettingRow
          title={isZh ? "Agent 单轮执行完成" : "Agent turn completed"}
          description={
            isZh
              ? "长耗时任务生成最终答复并进入等待输入状态时提醒"
              : "Notify when an agent run finishes and awaits next prompt"
          }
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
          title={isZh ? "需要人工审批工具调用" : "Approval requested"}
          description={
            isZh
              ? "触发危险 Shell 命令或高权限操作弹窗等待确认时立即提醒"
              : "Notify immediately when a tool execution asks for approval"
          }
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
          title={isZh ? "执行异常或中断报错" : "Agent error or failure"}
          description={
            isZh
              ? "模型接口报错、进程异常退出或上下文运行失败时提醒（自动 5s 去重）"
              : "Notify when an agent turn fails or reports a runtime error"
          }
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
          title={isZh ? "定时任务执行结束" : "Scheduled task completed"}
          description={
            isZh
              ? "后台定时巡检或自动化流水线跑完后汇总推送通知"
              : "Notify when a background scheduled workflow finishes"
          }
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
        title={isZh ? "远程推送通道（可选）" : "Remote push channels (optional)"}
        description={
          isZh
            ? "离开电脑时把任务状态同步至手机或团队群；导出配置时会自动剔除 Bot Token"
            : "Forward events via Webhook, ntfy, or Telegram; Bot tokens are redacted on export"
        }
        action={
          <button
            type="button"
            disabled={savingChannels || (!channelsDirty && !channelSaved)}
            onClick={() => void persistChannels()}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-50"
          >
            {savingChannels && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>
              {channelSaved
                ? isZh
                  ? "已保存"
                  : "Saved"
                : isZh
                  ? "保存渠道配置"
                  : "Save channels"}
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
              <label className="flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--text-primary)]">
                <Webhook className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                <span>Webhook URL</span>
              </label>
              <button
                type="button"
                disabled={!webhookUrl.trim() || testingTarget !== null}
                onClick={() => void runNotificationTest("webhook")}
                className="text-[11px] font-medium text-[var(--accent-primary)] hover:underline disabled:opacity-40"
              >
                {isZh ? "测试 Webhook" : "Test Webhook"}
              </button>
            </div>
            <input
              type="url"
              value={webhookUrl}
              onChange={(e) => setWebhookUrl(e.target.value)}
              placeholder="https://example.com/hooks/equaxis"
              className="h-8 w-full rounded-lg border border-[var(--border-strong)]/80 bg-[var(--bg-input)] px-3 font-mono text-[12px] text-[var(--text-primary)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label className="text-[12.5px] font-medium text-[var(--text-primary)]">
                ntfy Topic URL
              </label>
              <button
                type="button"
                disabled={!ntfyUrl.trim() || testingTarget !== null}
                onClick={() => void runNotificationTest("ntfy")}
                className="text-[11px] font-medium text-[var(--accent-primary)] hover:underline disabled:opacity-40"
              >
                {isZh ? "测试 ntfy" : "Test ntfy"}
              </button>
            </div>
            <input
              type="url"
              value={ntfyUrl}
              onChange={(e) => setNtfyUrl(e.target.value)}
              placeholder="https://ntfy.sh/equaxis-alerts"
              className="h-8 w-full rounded-lg border border-[var(--border-strong)]/80 bg-[var(--bg-input)] px-3 font-mono text-[12px] text-[var(--text-primary)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label className="text-[12.5px] font-medium text-[var(--text-primary)]">
                Telegram Bot Token
              </label>
              <div className="relative">
                <input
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
                  aria-label={showTelegramToken ? translate(locale, "a11y.hideToken") : translate(locale, "a11y.showToken")}
                  title={showTelegramToken ? (isZh ? "隐藏" : "Hide") : isZh ? "显示" : "Show"}
                  className="absolute top-1 right-2 rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  {showTelegramToken ? (
                    <EyeOff className="h-3.5 w-3.5" />
                  ) : (
                    <Eye className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="text-[12.5px] font-medium text-[var(--text-primary)]">
                  Telegram Chat ID
                </label>
                <button
                  type="button"
                  disabled={
                    !telegramBotToken.trim() || !telegramChatId.trim() || testingTarget !== null
                  }
                  onClick={() => void runNotificationTest("telegram")}
                  className="text-[11px] font-medium text-[var(--accent-primary)] hover:underline disabled:opacity-40"
                >
                  {isZh ? "测试 Telegram" : "Test Telegram"}
                </button>
              </div>
              <input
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
