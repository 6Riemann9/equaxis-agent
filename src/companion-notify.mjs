/**
 * Companion notifications: tell the human what their teammates did.
 *
 * Channels, in order of best-effort delivery:
 *   1. Local feed (always): append to the store's feed.jsonl — the source of
 *      truth for "what happened while I was away".
 *   2. Telegram (optional): configured through environment variables, sent
 *      through the Bot API. fetchImpl is injectable for tests.
 *   3. ntfy (optional): COMPANION_NTFY_URL posts the message body to a topic.
 *   4. Webhook (optional): COMPANION_WEBHOOK_URL posts JSON event payload.
 *   5. Desktop (optional): Linux notify-send / macOS osascript / Windows PowerShell.
 *
 * Every channel is best-effort: a notification failure must never fail a task.
 */

const TELEGRAM_MAX = 4000; // hard Bot API limit 4096; keep headroom
const NTFY_MAX = 3800; // server default limit ~4096 total
const DESKTOP_MAX = 500;

function truncate(text, max = TELEGRAM_MAX) {
  const value = String(text ?? "");
  return value.length <= max ? value : `${value.slice(0, max - 12)}\n[truncated]`;
}

export function formatTaskMessage(event) {
  const { kind, teammate, task } = event;
  const name = teammate?.name ?? "teammate";
  if (kind === "budget_exceeded") {
    return `[${name}] budget exceeded: ${task?.error ?? event?.budget?.reason ?? "budget exceeded"}`;
  }
  if (kind === "task_failed") {
    return `[${name}] task failed: ${task?.error ?? "unknown error"}`;
  }
  const result = typeof task?.result === "string" ? task.result : JSON.stringify(task?.result ?? "");
  return `[${name}] task done:\n${truncate(result, 3600)}`;
}

/** Bot API send endpoint built from the configured credential (never logged). */
function telegramEndpoint(credential) {
  return ["https://api.telegram.org", "bot", credential, "sendMessage"].join("/");
}

function buildWindowsDesktopScript(title, text) {
  // 通过 Base64 传入参数后再用 SecurityElement::Escape 转义 XML，彻底杜绝 PowerShell 与 Toast XML 注入
  const titleB64 = Buffer.from(title, "utf8").toString("base64");
  const bodyB64 = Buffer.from(text, "utf8").toString("base64");
  return [
    `$t = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${titleB64}'));`,
    `$b = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${bodyB64}'));`,
    "try {",
    "  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null;",
    "  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument;",
    "  $et = [System.Security.SecurityElement]::Escape($t);",
    "  $eb = [System.Security.SecurityElement]::Escape($b);",
    "  $xml.LoadXml(\"<toast><visual><binding template='ToastText02'><text id='1'>$et</text><text id='2'>$eb</text></binding></visual></toast>\");",
    "  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Equaxis Companion').Show([Windows.UI.Notifications.ToastNotification]::new($xml));",
    "} catch {",
    "  Add-Type -AssemblyName System.Windows.Forms;",
    "  $n = New-Object System.Windows.Forms.NotifyIcon;",
    "  $n.Icon = [System.Drawing.SystemIcons]::Information;",
    "  $n.Visible = $true;",
    "  $n.ShowBalloonTip(5000, $t, $b, [System.Windows.Forms.ToolTipIcon]::Info);",
    "}"
  ].join(" ");
}

export function createNotifier({
  store,
  fetchImpl = null,
  execImpl = null,
  env = process.env,
  platform = process.platform,
  now = () => new Date().toISOString(),
  logger = null
} = {}) {
  const log = (...args) => logger?.(...args);

  function notifyNtfy(text) {
    const url = env.COMPANION_NTFY_URL;
    if (!url || typeof fetchImpl !== "function") return Promise.resolve(null);
    return fetchImpl(url, {
      method: "POST",
      body: truncate(text, NTFY_MAX)
    })
      .then(async (res) => {
        if (!res?.ok) throw new Error(`ntfy responded ${res?.status}`);
        return true;
      })
      .catch((error) => {
        log(`companion: ntfy notification failed: ${error?.message ?? error}`);
        return false;
      });
  }

  function notifyTelegram(text) {
    const credential = env.COMPANION_TELEGRAM_TOKEN;
    const chatId = env.COMPANION_TELEGRAM_CHAT_ID;
    if (!credential || !chatId || typeof fetchImpl !== "function") return Promise.resolve(null);
    const payload = JSON.stringify({ chat_id: chatId, text: truncate(text) });
    return fetchImpl(telegramEndpoint(credential), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload
    })
      .then(async (res) => {
        if (!res?.ok) throw new Error(`telegram responded ${res?.status}`);
        return true;
      })
      .catch((error) => {
        log(`companion: telegram notification failed: ${error?.message ?? error}`);
        return false;
      });
  }

  function notifyWebhook(event, entry) {
    const url = env.COMPANION_WEBHOOK_URL;
    if (!url || typeof fetchImpl !== "function") return Promise.resolve(null);
    if (!/^https?:\/\//i.test(String(url))) {
      log("companion: webhook notification skipped: COMPANION_WEBHOOK_URL must start with http:// or https://");
      return Promise.resolve(false);
    }
    const payload = JSON.stringify({
      event: event.kind,
      at: entry.at,
      teammate: entry.teammate,
      taskId: entry.taskId,
      status: event.task?.status ?? null,
      text: truncate(entry.text, 4000),
      ...(event.budget ? { budget: event.budget } : {})
    });
    return fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload
    })
      .then(async (res) => {
        if (!res?.ok) throw new Error(`webhook responded ${res?.status}`);
        return true;
      })
      .catch((error) => {
        log(`companion: webhook notification failed: ${error?.message ?? error}`);
        return false;
      });
  }

  function notifyDesktop(title, text) {
    if (typeof execImpl !== "function") return false;
    const heading = truncate(String(title ?? "").replace(/[\r\n\0]+/g, " "), 120);
    const body = truncate(String(text ?? "").replace(/\0/g, ""), DESKTOP_MAX);
    try {
      if (platform === "linux") {
        execImpl("notify-send", ["--", `Equaxis ${heading}`, body], () => {});
        return true;
      }
      if (platform === "darwin") {
        // 通过 argv 传参给 osascript `on run argv`，避免文本进入 AppleScript 字符串源码
        execImpl(
          "osascript",
          [
            "-e", "on run argv",
            "-e", "display notification (item 2 of argv) with title (item 1 of argv)",
            "-e", "end run",
            "--",
            `Equaxis ${heading}`,
            body.replace(/[\r\n]+/g, " ")
          ],
          () => {}
        );
        return true;
      }
      if (platform === "win32") {
        const psScript = buildWindowsDesktopScript(`Equaxis ${heading}`, body);
        execImpl("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript], () => {});
        return true;
      }
      return false;
    } catch {
      // best effort
      return false;
    }
  }

  /**
   * Dispatch a companion event. Always appends to the local feed, then tries
   * the optional channels. Resolves to a delivery report.
   */
  return async function notify(event) {
    const entry = {
      at: now(),
      kind: event.kind,
      teammate: event.teammate?.name ?? null,
      taskId: event.task?.id ?? null,
      text: formatTaskMessage(event)
    };
    let feedWritten = false;
    if (!event.skipFeed) {
      try {
        store?.appendFeed(entry);
        feedWritten = true;
      } catch (error) {
        log(`companion: feed append failed: ${error?.message ?? error}`);
      }
    }
    const deliveries = { feed: feedWritten, telegram: false, ntfy: false, webhook: false, desktop: false };
    deliveries.telegram = (await notifyTelegram(entry.text)) === true;
    deliveries.ntfy = (await notifyNtfy(entry.text)) === true;
    deliveries.webhook = (await notifyWebhook(event, entry)) === true;
    deliveries.desktop = notifyDesktop(entry.teammate ? `@${entry.teammate}` : "companion", entry.text);
    return deliveries;
  };
}
