import { scanPromptInjection } from "#protocol/prompt-injection";
import { getPersonalVaultSecret } from "../personal/credential-vault.mjs";

const DEFAULT_GMAIL_API_BASE = "https://gmail.googleapis.com/gmail/v1";
const DEFAULT_GRAPH_API_BASE = "https://graph.microsoft.com/v1.0";

function assertSingleLine(label, value) {
  const clean = String(value ?? "").trim();
  if (!clean || /[\r\n\0]/.test(clean)) {
    throw new Error(`Invalid mail header "${label}" (CRLF injection rejected)`);
  }
  return clean;
}

function resolveBearerToken({ accessToken, secretVaultName, homeDir }) {
  if (typeof accessToken === "string" && accessToken.trim()) return accessToken.trim();
  const fromVault = getPersonalVaultSecret(secretVaultName, { homeDir });
  if (!fromVault) throw new Error(`OAuth2 mail access token missing (vault key: ${secretVaultName})`);
  return fromVault;
}

function decorateScannedMessage(msg) {
  const scan = scanPromptInjection(`${msg.subject ?? ""}\n${msg.body ?? msg.snippet ?? ""}`, {
    toolName: "mail_read"
  });
  return {
    ...msg,
    untrustedExternalContent: true,
    injectionScan: {
      detected: Boolean(scan.suspicious),
      suspicious: Boolean(scan.suspicious),
      severity: scan.severity ?? "none",
      score: scan.score ?? 0
    }
  };
}

// --- Google Gmail REST API v1 ---

export async function listGmailMessages(
  { accessToken, secretVaultName = "mail.gmail.accessToken", homeDir, apiBaseUrl = DEFAULT_GMAIL_API_BASE, fetchImpl = fetch } = {},
  { query = "", limit = 10 } = {}
) {
  const token = resolveBearerToken({ accessToken, secretVaultName, homeDir });
  const base = String(apiBaseUrl || DEFAULT_GMAIL_API_BASE).replace(/\/+$/, "");
  const maxResults = Math.max(1, Math.min(Number(limit) || 10, 50));
  const qs = new URLSearchParams({ maxResults: String(maxResults), ...(query ? { q: String(query) } : {}) });

  const listRes = await fetchImpl(`${base}/users/me/messages?${qs}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` }
  });
  const listData = await listRes.json();
  if (!listRes.ok) throw new Error(`Gmail list failed (${listRes.status})`);

  const items = [];
  for (const stub of (listData.messages ?? []).slice(0, maxResults)) {
    const detailRes = await fetchImpl(
      `${base}/users/me/messages/${encodeURIComponent(stub.id)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date`,
      { method: "GET", headers: { Authorization: `Bearer ${token}` } }
    );
    const detail = await detailRes.json();
    if (!detailRes.ok) continue;
    const hdrMap = Object.fromEntries(
      (detail?.payload?.headers ?? []).map((h) => [String(h.name ?? "").toLowerCase(), String(h.value ?? "")])
    );
    items.push(
      decorateScannedMessage({
        id: String(detail.id ?? stub.id),
        provider: "gmail",
        from: hdrMap.from ?? "",
        to: hdrMap.to ?? "",
        subject: hdrMap.subject ?? "(无主题)",
        date: hdrMap.date ?? "",
        snippet: String(detail.snippet ?? ""),
        body: String(detail.snippet ?? "")
      })
    );
  }
  return { ok: true, provider: "gmail", messages: items };
}

export async function sendGmailMessage(
  { accessToken, secretVaultName = "mail.gmail.accessToken", homeDir, apiBaseUrl = DEFAULT_GMAIL_API_BASE, fetchImpl = fetch } = {},
  { to, subject, body } = {}
) {
  const token = resolveBearerToken({ accessToken, secretVaultName, homeDir });
  const base = String(apiBaseUrl || DEFAULT_GMAIL_API_BASE).replace(/\/+$/, "");
  const safeTo = assertSingleLine("to", to);
  const safeSubject = assertSingleLine("subject", subject);
  const rawMime = [
    `To: ${safeTo}`,
    `Subject: =?UTF-8?B?${Buffer.from(safeSubject, "utf8").toString("base64")}?=`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "",
    String(body ?? "")
  ].join("\r\n");

  const res = await fetchImpl(`${base}/users/me/messages/send`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=utf-8"
    },
    body: JSON.stringify({ raw: Buffer.from(rawMime, "utf8").toString("base64url") })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Gmail send failed (${res.status})`);
  return { ok: true, provider: "gmail", id: String(data.id ?? ""), to: safeTo, subject: safeSubject };
}

// --- Microsoft Graph Mail REST API v1.0 (Outlook / Microsoft 365) ---

export async function listOutlookGraphMessages(
  { accessToken, secretVaultName = "mail.outlook.accessToken", homeDir, apiBaseUrl = DEFAULT_GRAPH_API_BASE, fetchImpl = fetch } = {},
  { query = "", limit = 10 } = {}
) {
  const token = resolveBearerToken({ accessToken, secretVaultName, homeDir });
  const base = String(apiBaseUrl || DEFAULT_GRAPH_API_BASE).replace(/\/+$/, "");
  const top = Math.max(1, Math.min(Number(limit) || 10, 50));
  const qs = new URLSearchParams({
    $top: String(top),
    $select: "id,subject,from,receivedDateTime,bodyPreview,isRead",
    ...(query ? { $search: `"${String(query).replace(/"/g, "")}"` } : {})
  });
  const res = await fetchImpl(`${base}/me/messages?${qs}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` }
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Outlook Graph list failed (${res.status})`);
  const messages = (data.value ?? []).map((m) =>
    decorateScannedMessage({
      id: String(m.id ?? ""),
      provider: "outlook",
      from: String(m?.from?.emailAddress?.address ?? ""),
      subject: String(m.subject ?? "(无主题)"),
      date: String(m.receivedDateTime ?? ""),
      isRead: Boolean(m.isRead),
      snippet: String(m.bodyPreview ?? ""),
      body: String(m.bodyPreview ?? "")
    })
  );
  return { ok: true, provider: "outlook", messages };
}

export async function sendOutlookGraphMessage(
  { accessToken, secretVaultName = "mail.outlook.accessToken", homeDir, apiBaseUrl = DEFAULT_GRAPH_API_BASE, fetchImpl = fetch } = {},
  { to, subject, body } = {}
) {
  const token = resolveBearerToken({ accessToken, secretVaultName, homeDir });
  const base = String(apiBaseUrl || DEFAULT_GRAPH_API_BASE).replace(/\/+$/, "");
  const safeTo = assertSingleLine("to", to);
  const safeSubject = assertSingleLine("subject", subject);

  const res = await fetchImpl(`${base}/me/sendMail`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=utf-8"
    },
    body: JSON.stringify({
      message: {
        subject: safeSubject,
        body: { contentType: "Text", content: String(body ?? "") },
        toRecipients: [{ emailAddress: { address: safeTo } }]
      },
      saveToSentItems: true
    })
  });
  if (!res.ok) throw new Error(`Outlook Graph sendMail failed (${res.status})`);
  return { ok: true, provider: "outlook", to: safeTo, subject: safeSubject };
}
