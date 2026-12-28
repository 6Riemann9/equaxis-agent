/**
 * Companion notifications: tell the human what their teammates did.
 *
 * Channels, in order of best-effort delivery:
 *   1. Local feed (always unless filtered/skipFeed): append to feed.jsonl.
 *   2. Telegram (optional): Bot API via fetchImpl.
 *   3. ntfy (optional): COMPANION_NTFY_URL posts the message body to a topic.
 *   4. Webhook (optional): COMPANION_WEBHOOK_URL / policy.webhooks posts JSON payload with retries & HMAC signing.
 *   5. Desktop (optional): Linux notify-send / macOS osascript / Windows PowerShell.
 *
 * M18-7:
 *   - Event severity levels (critical / action_required / info / debug) + subscription routing with quiet filter & urgent bypass.
 *   - Non-repudiable sanitized audit trail (auditId, redacted targetUrl, severity, httpStatus, retries, digest, timestamp, hash chain) + query/filter API.
 */

import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { createHmac } from "node:crypto";
import {
  EVENT_SEVERITIES,
  MAX_WEBHOOK_RETRIES,
  SEVERITY_RANK,
  appendChainedNotificationAudit,
  computePayloadDigest,
  createAuditEntry,
  evaluateSubscriptionRoute,
  inferEventSeverity,
  loadAuditEntriesFromFile,
  normalizeRoutingPolicy,
  normalizeSeverity,
  queryNotificationAudit,
  readLastAuditHash,
  redactTargetUrl,
  resolveAuditFilePath,
  sanitizeAuditText,
  sanitizeRoutingPolicyForDisplay,
  verifyNotificationAuditChain
} from "./companion-notify/audit.mjs";
import { atomicWriteJson } from "./companion-store/records.mjs";

export {
  EVENT_SEVERITIES,
  MAX_WEBHOOK_RETRIES,
  SEVERITY_RANK,
  computePayloadDigest,
  evaluateSubscriptionRoute,
  inferEventSeverity,
  normalizeRoutingPolicy,
  normalizeSeverity,
  queryNotificationAudit,
  redactTargetUrl,
  sanitizeRoutingPolicyForDisplay,
  verifyNotificationAuditChain
};

const TELEGRAM_MAX = 4000; // hard Bot API limit 4096; keep headroom
const NTFY_MAX = 3800; // server default limit ~4096 total
const DESKTOP_MAX = 500;
const MAX_IN_MEMORY_AUDIT = 1000;
const MAX_RETRY_DELAY_MS = 30_000;
const BLOCKED_METADATA_HOSTS = new Set(["metadata", "metadata.google.internal", "metadata.goog"]);

function parseIpv4Octets(ip) {
  if (!net.isIPv4(ip)) return null;
  return ip.split(".").map(Number);
}

/** 将合法 IPv6 地址展开为 8 个 16-bit 整数组成的数组（支持压缩 :: 及尾部 IPv4 混写）。 */
function expandIpv6Hextets(rawIp) {
  if (!net.isIPv6(rawIp)) return null;
  let ip = rawIp.toLowerCase();
  const lastColon = ip.lastIndexOf(":");
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4Octets(ip.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const groups = [...left, ...Array(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const out = [];
  for (const g of groups) {
    const num = Number.parseInt(g, 16);
    if (!Number.isFinite(num) || num < 0 || num > 0xffff) return null;
    out.push(num);
  }
  return out;
}

function hextetsToIpv4Octets(hi, lo) {
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

function isBlockedIpv4Octets(octets, { allowLoopback = false } = {}) {
  const [a, b] = octets;
  if (a === 127) return !allowLoopback;
  if (a === 0) return true; // unspecified / "this host"
  if (a === 10) return true; // RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

export function validateOutboundNotifyUrl(rawUrl, { allowLoopback = false } = {}) {
  const value = String(rawUrl ?? "").trim();
  if (!value || value.includes("\0") || /[\r\n]/.test(value)) {
    return { ok: false, error: "notification URL must start with http:// or https://" };
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, error: "invalid notification URL" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "notification URL must start with http:// or https://" };
  }
  const rawHost = parsed.hostname.trim().toLowerCase().replace(/\.$/, "");
  const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  if (!host) {
    return { ok: false, error: "notification URL hostname is empty" };
  }
  if (host.includes("%")) {
    return { ok: false, error: `notification URL blocked (IPv6 zone identifier not allowed: ${host})` };
  }
  if (BLOCKED_METADATA_HOSTS.has(host)) {
    return { ok: false, error: `notification URL blocked (metadata host: ${host})` };
  }
  if (host === "localhost" || host.endsWith(".localhost")) {
    return allowLoopback
      ? { ok: true, url: parsed.toString() }
      : { ok: false, error: `notification URL blocked (loopback host: ${host})` };
  }
  const v4 = parseIpv4Octets(host);
  if (v4) {
    if (isBlockedIpv4Octets(v4, { allowLoopback })) {
      return { ok: false, error: `notification URL blocked (restricted IPv4 address: ${host})` };
    }
    return { ok: true, url: parsed.toString() };
  }
  if (net.isIPv6(host)) {
    const h = expandIpv6Hextets(host);
    if (!h) {
      return { ok: false, error: `notification URL blocked (invalid IPv6 address: ${host})` };
    }
    const allZeroPrefix6 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
    const allZeroPrefix5 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
    // :: (unspecified)
    if (allZeroPrefix6 && h[6] === 0 && h[7] === 0) {
      return { ok: false, error: "notification URL blocked (unspecified IPv6 address)" };
    }
    // ::1 (loopback)
    if (allZeroPrefix6 && h[6] === 0 && h[7] === 1) {
      return allowLoopback
        ? { ok: true, url: parsed.toString() }
        : { ok: false, error: "notification URL blocked (IPv6 loopback)" };
    }
    // ::ffff:0:0/96 (IPv4-mapped)
    if (allZeroPrefix5 && h[5] === 0xffff) {
      if (isBlockedIpv4Octets(hextetsToIpv4Octets(h[6], h[7]), { allowLoopback })) {
        return { ok: false, error: `notification URL blocked (restricted IPv4-mapped IPv6 address: ${host})` };
      }
      return { ok: true, url: parsed.toString() };
    }
    // ::ffff:0:0:0/96 (IPv4-translated)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
      if (isBlockedIpv4Octets(hextetsToIpv4Octets(h[6], h[7]), { allowLoopback })) {
        return { ok: false, error: `notification URL blocked (restricted IPv4-translated IPv6 address: ${host})` };
      }
      return { ok: true, url: parsed.toString() };
    }
    // ::/96 (deprecated IPv4-compatible IPv6, e.g. ::7f00:1 / ::169.254.169.254)
    if (allZeroPrefix6) {
      if (isBlockedIpv4Octets(hextetsToIpv4Octets(h[6], h[7]), { allowLoopback })) {
        return { ok: false, error: `notification URL blocked (restricted IPv4-compatible IPv6 address: ${host})` };
      }
      return { ok: true, url: parsed.toString() };
    }
    // NAT64: 64:ff9b::/96 and 64:ff9b:1::/48
    if (h[0] === 0x0064 && h[1] === 0xff9b && (h[2] === 0 || h[2] === 1)) {
      if (h[2] === 1 || isBlockedIpv4Octets(hextetsToIpv4Octets(h[6], h[7]), { allowLoopback })) {
        return { ok: false, error: `notification URL blocked (NAT64 restricted IPv6 address: ${host})` };
      }
    }
    // 6to4: 2002::/16 (embeds IPv4 in h[1], h[2])
    if (h[0] === 0x2002) {
      if (isBlockedIpv4Octets(hextetsToIpv4Octets(h[1], h[2]), { allowLoopback })) {
        return { ok: false, error: `notification URL blocked (6to4 restricted IPv6 address: ${host})` };
      }
    }
    // Teredo: 2001:0000::/32
    if (h[0] === 0x2001 && h[1] === 0x0000) {
      return { ok: false, error: `notification URL blocked (Teredo IPv6 address: ${host})` };
    }
    // fc00::/7 (ULA), fe80::/10 (link-local), ff00::/8 (multicast)
    if ((h[0] & 0xfe00) === 0xfc00 || (h[0] & 0xffc0) === 0xfe80 || (h[0] & 0xff00) === 0xff00) {
      return { ok: false, error: `notification URL blocked (restricted IPv6 address: ${host})` };
    }
  }
  return { ok: true, url: parsed.toString() };
}

function truncate(text, max = TELEGRAM_MAX) {
  const value = String(text ?? "");
  return value.length <= max ? value : `${value.slice(0, max - 12)}\n[truncated]`;
}

export function formatTaskMessage(event) {
  const { kind, teammate, task } = event ?? {};
  const name = teammate?.name ?? "teammate";
  if (kind === "budget_exceeded") {
    return `[${name}] budget exceeded: ${task?.error ?? event?.budget?.reason ?? "budget exceeded"}`;
  }
  if (kind === "task_failed") {
    return `[${name}] task failed: ${task?.error ?? event?.text ?? "unknown error"}`;
  }
  if (kind === "approval_required" || kind === "approval.request" || kind === "sandbox.escalation") {
    const tool = event?.toolName ?? "tool";
    const reason = event?.reason ?? event?.summary ?? event?.text ?? "requires human decision";
    return `[${name}] approval required (${tool}): ${truncate(reason, 1200)}`;
  }
  if (typeof event?.text === "string" && kind !== "task_completed") {
    return `[${name}] ${truncate(event.text, 3600)}`;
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

function scrubKnownSecrets(text, secrets = []) {
  let out = sanitizeAuditText(text);
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 4) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

function isRetryableStatus(status) {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function delayMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function readStoredRouting(store) {
  if (!store?.rootDir) return null;
  const file = path.join(store.rootDir, "notify-routing.json");
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function createNotifier({
  store,
  fetchImpl = null,
  execImpl = null,
  env = process.env,
  platform = process.platform,
  now = () => new Date().toISOString(),
  logger = null,
  routing = null,
  auditFile = null,
  maxRetries = null,
  retryBaseMs = null,
  allowLoopback = false
} = {}) {
  const log = (...args) => logger?.(...args);
  const resolvedAuditFile = auditFile ?? resolveAuditFilePath(store);
  const memoryAudit = resolvedAuditFile ? loadAuditEntriesFromFile(resolvedAuditFile) : [];
  let lastAuditHash = resolvedAuditFile
    ? (memoryAudit.length ? memoryAudit[memoryAudit.length - 1].entryHash : readLastAuditHash(resolvedAuditFile))
    : "genesis";

  let activeRoutingInput = routing ?? readStoredRouting(store) ?? {};
  let activePolicy = normalizeRoutingPolicy(activeRoutingInput, env);

  const defaultMaxRetries = (() => {
    if (maxRetries !== null && maxRetries !== undefined) {
      return Math.min(MAX_WEBHOOK_RETRIES, Math.max(0, Math.floor(Number(maxRetries) || 0)));
    }
    if (env.COMPANION_WEBHOOK_RETRIES !== undefined) {
      return Math.min(MAX_WEBHOOK_RETRIES, Math.max(0, Math.floor(Number(env.COMPANION_WEBHOOK_RETRIES) || 0)));
    }
    return 2;
  })();

  const defaultRetryBaseMs = (() => {
    if (retryBaseMs !== null && retryBaseMs !== undefined) return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, Number(retryBaseMs) || 0));
    if (env.COMPANION_WEBHOOK_RETRY_MS !== undefined) return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, Number(env.COMPANION_WEBHOOK_RETRY_MS) || 0));
    return 15;
  })();

  function knownSecretValues() {
    const vals = [env.COMPANION_WEBHOOK_SECRET, env.COMPANION_TELEGRAM_TOKEN];
    for (const w of activePolicy.webhooks) {
      if (w.secret) vals.push(w.secret);
    }
    return vals;
  }

  function recordAudit(fields) {
    const secrets = knownSecretValues();
    const safeTargetUrl = fields.targetUrl ? scrubKnownSecrets(redactTargetUrl(fields.targetUrl), secrets) : "";
    const buildEntry = (prevHash) => createAuditEntry({
      ...fields,
      targetUrl: safeTargetUrl,
      ...(fields.error ? { error: scrubKnownSecrets(fields.error, secrets) } : {}),
      timestamp: fields.timestamp ?? now(),
      prevHash
    });
    let entry;
    if (resolvedAuditFile) {
      try {
        entry = appendChainedNotificationAudit(resolvedAuditFile, buildEntry);
      } catch (err) {
        log(`companion: notification audit write failed: ${err?.message ?? err}`);
        entry = buildEntry(lastAuditHash);
      }
    } else {
      entry = buildEntry(lastAuditHash);
    }
    lastAuditHash = entry.entryHash;
    memoryAudit.push(entry);
    if (memoryAudit.length > MAX_IN_MEMORY_AUDIT) {
      memoryAudit.splice(0, memoryAudit.length - MAX_IN_MEMORY_AUDIT);
    }
    return entry;
  }

  async function notifyNtfy(text, meta) {
    const url = env.COMPANION_NTFY_URL;
    if (!url || typeof fetchImpl !== "function") return null;
    const route = evaluateSubscriptionRoute(meta.severity, activePolicy.channels.ntfy, meta.event);
    if (!route.deliver) {
      recordAudit({
        channel: "ntfy",
        targetUrl: url,
        eventKind: meta.event.kind,
        severity: meta.severity,
        outcome: "filtered",
        filterReason: route.reason,
        digest: meta.digest,
        teammate: meta.teammate,
        taskId: meta.taskId
      });
      return false;
    }
    const urlCheck = validateOutboundNotifyUrl(url, { allowLoopback });
    if (!urlCheck.ok) {
      log(`companion: ntfy notification skipped: ${urlCheck.error}`);
      recordAudit({
        channel: "ntfy",
        targetUrl: url,
        eventKind: meta.event.kind,
        severity: meta.severity,
        httpStatus: null,
        retries: 0,
        attempts: 0,
        outcome: "failed",
        bypassed: route.bypassed,
        digest: meta.digest,
        teammate: meta.teammate,
        taskId: meta.taskId,
        error: urlCheck.error
      });
      return false;
    }
    let httpStatus = null;
    try {
      const res = await fetchImpl(urlCheck.url, {
        method: "POST",
        redirect: "manual",
        body: truncate(text, NTFY_MAX)
      });
      httpStatus = typeof res?.status === "number" ? res.status : null;
      if (httpStatus !== null && httpStatus >= 300 && httpStatus < 400) {
        throw new Error(`ntfy redirect blocked (${httpStatus})`);
      }
      if (!res?.ok) throw new Error(`ntfy responded ${res?.status}`);
      recordAudit({
        channel: "ntfy",
        targetUrl: url,
        eventKind: meta.event.kind,
        severity: meta.severity,
        httpStatus,
        retries: 0,
        attempts: 1,
        outcome: "delivered",
        bypassed: route.bypassed,
        digest: meta.digest,
        teammate: meta.teammate,
        taskId: meta.taskId
      });
      return true;
    } catch (error) {
      const safeErr = scrubKnownSecrets(error?.message ?? error, knownSecretValues());
      log(`companion: ntfy notification failed: ${safeErr}`);
      recordAudit({
        channel: "ntfy",
        targetUrl: url,
        eventKind: meta.event.kind,
        severity: meta.severity,
        httpStatus,
        retries: 0,
        attempts: 1,
        outcome: "failed",
        bypassed: route.bypassed,
        digest: meta.digest,
        teammate: meta.teammate,
        taskId: meta.taskId,
        error: safeErr
      });
      return false;
    }
  }

  async function notifyTelegram(text, meta) {
    const credential = env.COMPANION_TELEGRAM_TOKEN;
    const chatId = env.COMPANION_TELEGRAM_CHAT_ID;
    if (!credential || !chatId || typeof fetchImpl !== "function") return null;
    const endpoint = telegramEndpoint(credential);
    const route = evaluateSubscriptionRoute(meta.severity, activePolicy.channels.telegram, meta.event);
    if (!route.deliver) {
      recordAudit({
        channel: "telegram",
        targetUrl: endpoint,
        eventKind: meta.event.kind,
        severity: meta.severity,
        outcome: "filtered",
        filterReason: route.reason,
        digest: meta.digest,
        teammate: meta.teammate,
        taskId: meta.taskId
      });
      return false;
    }
    const payload = JSON.stringify({ chat_id: chatId, text: truncate(text) });
    let httpStatus = null;
    try {
      const res = await fetchImpl(endpoint, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/json" },
        body: payload
      });
      httpStatus = typeof res?.status === "number" ? res.status : null;
      if (httpStatus !== null && httpStatus >= 300 && httpStatus < 400) {
        throw new Error(`telegram redirect blocked (${httpStatus})`);
      }
      if (!res?.ok) throw new Error(`telegram responded ${res?.status}`);
      recordAudit({
        channel: "telegram",
        targetUrl: endpoint,
        eventKind: meta.event.kind,
        severity: meta.severity,
        httpStatus,
        retries: 0,
        attempts: 1,
        outcome: "delivered",
        bypassed: route.bypassed,
        digest: meta.digest,
        teammate: meta.teammate,
        taskId: meta.taskId
      });
      return true;
    } catch (error) {
      const safeErr = scrubKnownSecrets(error?.message ?? error, knownSecretValues());
      log(`companion: telegram notification failed: ${safeErr}`);
      recordAudit({
        channel: "telegram",
        targetUrl: endpoint,
        eventKind: meta.event.kind,
        severity: meta.severity,
        httpStatus,
        retries: 0,
        attempts: 1,
        outcome: "failed",
        bypassed: route.bypassed,
        digest: meta.digest,
        teammate: meta.teammate,
        taskId: meta.taskId,
        error: safeErr
      });
      return false;
    }
  }

  async function dispatchOneWebhookTarget(target, meta, entry) {
    const url = target.url;
    if (!url || typeof fetchImpl !== "function") return null;
    const route = evaluateSubscriptionRoute(meta.severity, target.policy, meta.event);
    if (!route.deliver) {
      recordAudit({
        channel: "webhook",
        targetUrl: url,
        eventKind: meta.event.kind,
        severity: meta.severity,
        outcome: "filtered",
        filterReason: route.reason,
        digest: meta.digest,
        teammate: meta.teammate,
        taskId: meta.taskId
      });
      return false;
    }
    const urlCheck = validateOutboundNotifyUrl(url, { allowLoopback });
    if (!urlCheck.ok) {
      const msg = urlCheck.error;
      log(`companion: webhook notification skipped: ${msg}`);
      recordAudit({
        channel: "webhook",
        targetUrl: url,
        eventKind: meta.event.kind,
        severity: meta.severity,
        httpStatus: null,
        retries: 0,
        attempts: 0,
        outcome: "failed",
        bypassed: route.bypassed,
        digest: meta.digest,
        teammate: meta.teammate,
        taskId: meta.taskId,
        error: msg
      });
      return false;
    }

    const bodyObj = {
      event: meta.event.kind,
      severity: meta.severity,
      at: entry.at,
      teammate: entry.teammate,
      taskId: entry.taskId,
      status: meta.event.task?.status ?? null,
      text: truncate(entry.text, 4000),
      digest: meta.digest,
      ...(meta.event.budget ? { budget: meta.event.budget } : {})
    };
    const payload = JSON.stringify(bodyObj);
    const headers = {};
    for (const [k, v] of Object.entries(target.headers ?? {})) {
      const lower = k.toLowerCase();
      if (lower === "content-type" || lower === "x-companion-signature-256") continue;
      headers[k] = v;
    }
    headers["content-type"] = "application/json";
    if (target.secret) {
      const sig = createHmac("sha256", target.secret).update(payload, "utf8").digest("hex");
      headers["x-companion-signature-256"] = `sha256=${sig}`;
    }

    const retriesCap = Math.min(MAX_WEBHOOK_RETRIES, Math.max(0, target.maxRetries ?? defaultMaxRetries));
    let attempt = 0;
    let lastStatus = null;
    let lastErr = null;
    while (attempt <= retriesCap) {
      if (attempt > 0) {
        await delayMs(Math.min(MAX_RETRY_DELAY_MS, defaultRetryBaseMs * Math.pow(2, attempt - 1)));
      }
      try {
        const res = await fetchImpl(urlCheck.url, {
          method: "POST",
          redirect: "manual",
          headers,
          body: payload
        });
        lastStatus = typeof res?.status === "number" ? res.status : null;
        if (lastStatus !== null && lastStatus >= 300 && lastStatus < 400) {
          lastErr = `webhook redirect blocked (${lastStatus})`;
          break;
        }
        if (res?.ok) {
          recordAudit({
            channel: "webhook",
            targetUrl: url,
            eventKind: meta.event.kind,
            severity: meta.severity,
            httpStatus: lastStatus,
            retries: attempt,
            attempts: attempt + 1,
            outcome: "delivered",
            bypassed: route.bypassed,
            digest: meta.digest,
            teammate: meta.teammate,
            taskId: meta.taskId
          });
          return true;
        }
        lastErr = `webhook responded ${lastStatus}`;
        if (lastStatus !== null && !isRetryableStatus(lastStatus)) {
          break;
        }
      } catch (error) {
        lastStatus = null;
        lastErr = sanitizeAuditText(error?.message ?? error);
      }
      attempt += 1;
    }

    const retriesUsed = Math.min(retriesCap, attempt);
    const safeErr = scrubKnownSecrets(lastErr ?? "webhook delivery failed", knownSecretValues());
    log(`companion: webhook notification failed: ${safeErr}`);
    recordAudit({
      channel: "webhook",
      targetUrl: url,
      eventKind: meta.event.kind,
      severity: meta.severity,
      httpStatus: lastStatus,
      retries: retriesUsed,
      attempts: retriesUsed + 1,
      outcome: "failed",
      bypassed: route.bypassed,
      digest: meta.digest,
      teammate: meta.teammate,
      taskId: meta.taskId,
      error: safeErr
    });
    return false;
  }

  async function notifyWebhooks(meta, entry) {
    const targets = [];
    if (env.COMPANION_WEBHOOK_URL) {
      targets.push({
        id: "default",
        url: env.COMPANION_WEBHOOK_URL,
        secret: env.COMPANION_WEBHOOK_SECRET || null,
        policy: activePolicy.channels.webhook,
        maxRetries: defaultMaxRetries
      });
    }
    for (const extra of activePolicy.webhooks) {
      targets.push({
        id: extra.id,
        url: extra.url,
        secret: extra.secret,
        headers: extra.headers,
        policy: extra,
        maxRetries: extra.maxRetries ?? defaultMaxRetries
      });
    }
    if (!targets.length || typeof fetchImpl !== "function") return null;
    const results = [];
    for (const target of targets) {
      results.push(await dispatchOneWebhookTarget(target, meta, entry));
    }
    return results.some((ok) => ok === true);
  }

  function notifyDesktop(title, text, meta) {
    if (typeof execImpl !== "function") return false;
    const route = evaluateSubscriptionRoute(meta.severity, activePolicy.channels.desktop, meta.event);
    if (!route.deliver) {
      recordAudit({
        channel: "desktop",
        targetUrl: `desktop://${platform}`,
        eventKind: meta.event.kind,
        severity: meta.severity,
        outcome: "filtered",
        filterReason: route.reason,
        digest: meta.digest,
        teammate: meta.teammate,
        taskId: meta.taskId
      });
      return false;
    }
    const heading = truncate(String(title ?? "").replace(/[\r\n\0]+/g, " "), 120);
    const body = truncate(String(text ?? "").replace(/\0/g, ""), DESKTOP_MAX);
    try {
      if (platform === "linux") {
        execImpl("notify-send", ["--", `Equaxis ${heading}`, body], () => {});
      } else if (platform === "darwin") {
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
      } else if (platform === "win32") {
        const psScript = buildWindowsDesktopScript(`Equaxis ${heading}`, body);
        execImpl("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript], () => {});
      } else {
        return false;
      }
      recordAudit({
        channel: "desktop",
        targetUrl: `desktop://${platform}`,
        eventKind: meta.event.kind,
        severity: meta.severity,
        outcome: "delivered",
        bypassed: route.bypassed,
        digest: meta.digest,
        teammate: meta.teammate,
        taskId: meta.taskId
      });
      return true;
    } catch (err) {
      recordAudit({
        channel: "desktop",
        targetUrl: `desktop://${platform}`,
        eventKind: meta.event.kind,
        severity: meta.severity,
        outcome: "failed",
        bypassed: route.bypassed,
        digest: meta.digest,
        teammate: meta.teammate,
        taskId: meta.taskId,
        error: err?.message ?? err
      });
      return false;
    }
  }

  /**
   * Dispatch a companion event. Evaluates severity subscription policy per channel
   * and writes non-repudiable sanitized audit entries.
   */
  async function notify(event) {
    const severity = inferEventSeverity(event);
    const entry = {
      at: now(),
      kind: event.kind,
      severity,
      teammate: event.teammate?.name ?? null,
      taskId: event.task?.id ?? null,
      text: formatTaskMessage(event)
    };
    const digest = computePayloadDigest({
      kind: entry.kind,
      severity: entry.severity,
      teammate: entry.teammate,
      taskId: entry.taskId,
      at: entry.at,
      text: entry.text
    });
    const meta = {
      event,
      severity,
      digest,
      teammate: entry.teammate,
      taskId: entry.taskId
    };
    const auditStartIdx = memoryAudit.length;

    let feedWritten = false;
    if (!event.skipFeed) {
      const feedRoute = evaluateSubscriptionRoute(severity, activePolicy.channels.feed, event);
      if (!feedRoute.deliver) {
        recordAudit({
          channel: "feed",
          targetUrl: "local://feed",
          eventKind: event.kind,
          severity,
          outcome: "filtered",
          filterReason: feedRoute.reason,
          digest,
          teammate: entry.teammate,
          taskId: entry.taskId
        });
      } else {
        try {
          store?.appendFeed(entry);
          feedWritten = true;
          recordAudit({
            channel: "feed",
            targetUrl: "local://feed",
            eventKind: event.kind,
            severity,
            outcome: "delivered",
            bypassed: feedRoute.bypassed,
            digest,
            teammate: entry.teammate,
            taskId: entry.taskId
          });
        } catch (error) {
          const safeErr = sanitizeAuditText(error?.message ?? error);
          log(`companion: feed append failed: ${safeErr}`);
          recordAudit({
            channel: "feed",
            targetUrl: "local://feed",
            eventKind: event.kind,
            severity,
            outcome: "failed",
            bypassed: feedRoute.bypassed,
            digest,
            teammate: entry.teammate,
            taskId: entry.taskId,
            error: safeErr
          });
        }
      }
    }

    const deliveries = {
      feed: feedWritten,
      telegram: (await notifyTelegram(entry.text, meta)) === true,
      ntfy: (await notifyNtfy(entry.text, meta)) === true,
      webhook: (await notifyWebhooks(meta, entry)) === true,
      desktop: notifyDesktop(entry.teammate ? `@${entry.teammate}` : "companion", entry.text, meta),
      severity
    };

    const recentAudits = memoryAudit.slice(auditStartIdx);
    deliveries.bypassed = recentAudits.some((a) => a.bypassed);
    deliveries.filtered = recentAudits.length > 0 && recentAudits.every((a) => a.outcome === "filtered");
    deliveries.auditIds = recentAudits.map((a) => a.auditId);
    return deliveries;
  }

  notify.queryAudit = (filter = {}) => {
    if (resolvedAuditFile && fs.existsSync(resolvedAuditFile)) {
      return queryNotificationAudit(resolvedAuditFile, filter);
    }
    return queryNotificationAudit(memoryAudit, filter);
  };

  notify.verifyAuditChain = () => {
    const all = resolvedAuditFile && fs.existsSync(resolvedAuditFile)
      ? loadAuditEntriesFromFile(resolvedAuditFile)
      : memoryAudit;
    return verifyNotificationAuditChain(all);
  };

  notify.getRouting = () => activePolicy;

  notify.setRouting = (nextRouting = {}, { persist = false } = {}) => {
    activeRoutingInput = nextRouting && typeof nextRouting === "object" ? nextRouting : {};
    activePolicy = normalizeRoutingPolicy(activeRoutingInput, env);
    if (persist && store?.rootDir) {
      atomicWriteJson(path.join(store.rootDir, "notify-routing.json"), activeRoutingInput, { mode: 0o600 });
    }
    return activePolicy;
  };

  return notify;
}
