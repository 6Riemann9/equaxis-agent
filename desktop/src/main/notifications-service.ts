import { resolveNetworkProfilePolicy } from "../shared/network-profile.js";
import type {
  DesktopSettings,
  NetworkProfile,
  NotificationDispatchInput,
  NotificationDispatchResult,
  NotificationEventType,
  UpdateCheckResult
} from "../shared/protocol.js";
import { encodeRfc2047Header } from "./window-shell-helpers.js";
import { compareSemVer, parseStrictSemVer } from "./updater/semver.js";

export type NotificationTestTarget = "all" | "native" | "webhook" | "ntfy" | "telegram";

export interface NotificationDispatchDeps {
  isWindowFocused?: () => boolean;
  showNativeNotification?: (payload: {
    title: string;
    body: string;
    event: NotificationEventType;
    sessionId?: string;
  }) => boolean | void;
  flashAttention?: () => void;
  fetchImpl?: typeof fetch;
}

const REMOTE_TIMEOUT_MS = 6_000;
const UPDATE_CHECK_TIMEOUT_MS = 5_000;
const LATEST_RELEASE_URL =
  "https://api.github.com/repos/6Riemann9/equaxis-agent/releases/latest";

function cleanText(raw: unknown, maxLen: number): string {
  return String(raw ?? "")
    .replace(/\0/g, "")
    .trim()
    .slice(0, maxLen);
}

function redactSecret(message: string, secret: string): string {
  if (!secret) return message;
  return message.split(secret).join("[REDACTED]");
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function sendWebhook(
  url: string,
  payload: Record<string, unknown>,
  fetchImpl: typeof fetch
): Promise<{ ok: boolean; error?: string }> {
  if (!/^https?:\/\//i.test(url)) {
    return { ok: false, error: "Webhook URL must use http:// or https://" };
  }
  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      },
      REMOTE_TIMEOUT_MS
    );
    if (!res.ok) {
      return { ok: false, error: `Webhook responded HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: `Webhook failed: ${err instanceof Error ? err.message : String(err)}`
    };
  }
}

async function sendNtfy(
  url: string,
  title: string,
  body: string,
  fetchImpl: typeof fetch
): Promise<{ ok: boolean; error?: string }> {
  if (!/^https?:\/\//i.test(url)) {
    return { ok: false, error: "ntfy URL must use http:// or https://" };
  }
  const safeTitleHeader = encodeRfc2047Header(title, 120);
  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          Title: safeTitleHeader || "Equaxis Desktop"
        },
        body: body.slice(0, 3800)
      },
      REMOTE_TIMEOUT_MS
    );
    if (!res.ok) {
      return { ok: false, error: `ntfy responded HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: `ntfy failed: ${err instanceof Error ? err.message : String(err)}`
    };
  }
}

async function sendTelegram(
  token: string,
  chatId: string,
  text: string,
  fetchImpl: typeof fetch
): Promise<{ ok: boolean; error?: string }> {
  const cleanToken = token.trim();
  const cleanChatId = chatId.trim();
  if (!cleanToken || !cleanChatId) {
    return { ok: false, error: "Telegram token and chat ID are both required" };
  }
  const endpoint = ["https://api.telegram.org", "bot", cleanToken, "sendMessage"].join("/");
  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      endpoint,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: cleanChatId,
          text: text.slice(0, 4000)
        })
      },
      REMOTE_TIMEOUT_MS
    );
    if (!res.ok) {
      return { ok: false, error: `Telegram API responded HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `Telegram failed: ${redactSecret(rawMsg, cleanToken)}`
    };
  }
}

async function dispatchInternal(
  input: NotificationDispatchInput,
  settings: DesktopSettings,
  deps: NotificationDispatchDeps,
  target: NotificationTestTarget
): Promise<NotificationDispatchResult> {
  const emptyChannels = {
    native: false,
    flash: false,
    webhook: null as boolean | null,
    ntfy: null as boolean | null,
    telegram: null as boolean | null
  };

  const notif = settings.notifications;
  if (!input.force) {
    if (!notif.enabled) {
      return { delivered: false, skippedReason: "disabled", channels: emptyChannels, errors: [] };
    }
    if (!notif.events[input.event]) {
      return {
        delivered: false,
        skippedReason: "event_disabled",
        channels: emptyChannels,
        errors: []
      };
    }
    if (notif.onlyWhenUnfocused && deps.isWindowFocused?.() === true) {
      return {
        delivered: false,
        skippedReason: "window_focused",
        channels: emptyChannels,
        errors: []
      };
    }
  }

  const title = cleanText(input.title, 120) || "Equaxis Desktop";
  const body = cleanText(input.body, 2000);
  const errors: string[] = [];
  const channels = { ...emptyChannels };
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;

  const wantAll = target === "all";
  if ((wantAll && notif.nativeBanner) || target === "native") {
    try {
      const ok = deps.showNativeNotification?.({
        title,
        body,
        event: input.event,
        sessionId: input.sessionId
      });
      channels.native = ok !== false && Boolean(deps.showNativeNotification);
    } catch (err) {
      errors.push(`Native banner failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (wantAll && (notif.flashTaskbar || settings.code.notifyAttention)) {
    try {
      if (deps.flashAttention) {
        deps.flashAttention();
        channels.flash = true;
      }
    } catch (err) {
      errors.push(`Taskbar flash failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const remoteJobs: Promise<void>[] = [];
  const { webhookUrl, ntfyUrl, telegramBotToken, telegramChatId } = notif.channels;

  if ((wantAll && webhookUrl) || target === "webhook") {
    if (!webhookUrl) {
      channels.webhook = false;
      errors.push("Webhook URL is not configured");
    } else if (typeof fetchImpl === "function") {
      remoteJobs.push(
        sendWebhook(
          webhookUrl,
          {
            event: input.event,
            title,
            body,
            sessionId: input.sessionId ?? null,
            timestamp: new Date().toISOString()
          },
          fetchImpl
        ).then((r) => {
          channels.webhook = r.ok;
          if (r.error) errors.push(r.error);
        })
      );
    }
  }

  if ((wantAll && ntfyUrl) || target === "ntfy") {
    if (!ntfyUrl) {
      channels.ntfy = false;
      errors.push("ntfy URL is not configured");
    } else if (typeof fetchImpl === "function") {
      remoteJobs.push(
        sendNtfy(ntfyUrl, title, body || title, fetchImpl).then((r) => {
          channels.ntfy = r.ok;
          if (r.error) errors.push(r.error);
        })
      );
    }
  }

  if ((wantAll && telegramBotToken && telegramChatId) || target === "telegram") {
    if (!telegramBotToken || !telegramChatId) {
      channels.telegram = false;
      errors.push("Telegram Bot Token and Chat ID are required");
    } else if (typeof fetchImpl === "function") {
      remoteJobs.push(
        sendTelegram(
          telegramBotToken,
          telegramChatId,
          body ? `${title}\n\n${body}` : title,
          fetchImpl
        ).then((r) => {
          channels.telegram = r.ok;
          if (r.error) errors.push(r.error);
        })
      );
    }
  }

  await Promise.all(remoteJobs);

  const delivered =
    channels.native ||
    channels.flash ||
    channels.webhook === true ||
    channels.ntfy === true ||
    channels.telegram === true;

  return {
    delivered,
    ...(delivered || errors.length > 0 ? {} : { skippedReason: "no_channels_active" }),
    channels,
    errors
  };
}

/**
 * 按桌面端通知策略与通道配置派发系统及远端通知（best-effort，异常不影响主流程）。
 */
export async function dispatchDesktopNotification(
  input: NotificationDispatchInput,
  settings: DesktopSettings,
  deps: NotificationDispatchDeps = {}
): Promise<NotificationDispatchResult> {
  return await dispatchInternal(input, settings, deps, "all");
}

/**
 * 触发测试通知（跳过焦点屏蔽），支持全量或指定单一通道诊断。
 */
export async function testDesktopNotification(
  channel: NotificationTestTarget = "all",
  settings: DesktopSettings,
  deps: NotificationDispatchDeps = {}
): Promise<NotificationDispatchResult> {
  return await dispatchInternal(
    {
      event: "agentCompleted",
      title: "Equaxis Desktop · 测试通知",
      body: "桌面横幅、提示音与远端通知渠道工作正常。",
      force: true
    },
    settings,
    deps,
    channel
  );
}

function tryParseSemver(raw: string) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^V(?=\d)/, "v");
  if (!trimmed) return null;
  try {
    return parseStrictSemVer(trimmed);
  } catch {
    // catch-ok: 非法 SemVer 字符串按非新版本处理，避免更新检查抛错中断
    return null;
  }
}

export function isNewerSemver(candidate: string, current: string): boolean {
  const a = tryParseSemver(candidate);
  const b = tryParseSemver(current);
  if (!a || !b) return false;
  return compareSemVer(a, b) > 0;
}

/**
 * 检查 GitHub Latest Release 版本对比。
 */
export async function checkDesktopUpdates(options: {
  currentVersion: string;
  fetchImpl?: typeof fetch;
  networkProfile?: NetworkProfile;
}): Promise<UpdateCheckResult> {
  const currentVersion = cleanText(options.currentVersion, 32) || "0.0.0";
  const checkedAt = new Date().toISOString();
  if (!resolveNetworkProfilePolicy(options.networkProfile).allowAutoUpdateCheck) {
    return {
      ok: false,
      currentVersion,
      hasUpdate: false,
      checkedAt,
      error: "[ERR_OFFLINE_PROFILE] Auto-update checks are disabled while system.networkProfile is 'offline'"
    };
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  if (typeof fetchImpl !== "function") {
    return {
      ok: false,
      currentVersion,
      hasUpdate: false,
      checkedAt,
      error: "Fetch API unavailable in runtime"
    };
  }

  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      LATEST_RELEASE_URL,
      {
        method: "GET",
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": `equaxis-desktop/${currentVersion}`
        }
      },
      UPDATE_CHECK_TIMEOUT_MS
    );

    if (res.status === 404) {
      return {
        ok: true,
        currentVersion,
        latestVersion: currentVersion,
        hasUpdate: false,
        checkedAt
      };
    }

    if (!res.ok) {
      return {
        ok: false,
        currentVersion,
        hasUpdate: false,
        checkedAt,
        error: `GitHub Releases returned HTTP ${res.status}`
      };
    }

    const json = (await res.json()) as Record<string, unknown>;
    const rawTag = typeof json.tag_name === "string" ? json.tag_name.trim() : "";
    const latestVersion = rawTag.replace(/^v/i, "") || currentVersion;
    const hasUpdate = isNewerSemver(latestVersion, currentVersion);

    return {
      ok: true,
      currentVersion,
      latestVersion,
      hasUpdate,
      ...(typeof json.html_url === "string" ? { releaseUrl: json.html_url } : {}),
      ...(typeof json.published_at === "string" ? { publishedAt: json.published_at } : {}),
      ...(typeof json.body === "string" ? { releaseNotes: json.body.slice(0, 600) } : {}),
      checkedAt
    };
  } catch (err) {
    return {
      ok: false,
      currentVersion,
      hasUpdate: false,
      checkedAt,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}
