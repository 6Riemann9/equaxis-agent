import crypto from "node:crypto";
import { scanPromptInjection } from "#protocol/prompt-injection";
import { getPersonalVaultSecret } from "../personal/credential-vault.mjs";

/** 解析标准 iCalendar (RFC 5545) `BEGIN:VEVENT ... END:VEVENT` 日程条目。 */
export function parseICalendarEvents(icsText) {
  const unfolded = String(icsText ?? "").replace(/\r\n[ \t]/g, "").replace(/\r\n/g, "\n");
  const events = [];
  const blockRe = /BEGIN:VEVENT\n([\s\S]*?)END:VEVENT/gi;
  let m;
  while ((m = blockRe.exec(unfolded)) !== null) {
    const lines = m[1].split("\n");
    const fields = {};
    for (const line of lines) {
      const idx = line.indexOf(":");
      if (idx <= 0) continue;
      const rawKey = line.slice(0, idx).split(";")[0].trim().toUpperCase();
      fields[rawKey] = line.slice(idx + 1).trim();
    }
    if (fields.SUMMARY || fields.UID) {
      const scan = scanPromptInjection(`${fields.SUMMARY ?? ""}\n${fields.DESCRIPTION ?? ""}`, { toolName: "calendar_read" });
      events.push({
        uid: fields.UID ?? "",
        summary: fields.SUMMARY ?? "(无标题日程)",
        start: fields.DTSTART ?? "",
        end: fields.DTEND ?? "",
        location: fields.LOCATION ?? "",
        description: fields.DESCRIPTION ?? "",
        injectionScan: { suspicious: Boolean(scan.suspicious), severity: scan.severity ?? "none" }
      });
    }
  }
  return events;
}

function toIcsUtcStamp(iso) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) throw new Error(`Invalid calendar timestamp: ${iso}`);
  return d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function escapeIcsText(str) {
  return String(str ?? "").replace(/\\/g, "\\\\").replace(/\r?\n/g, "\\n").replace(/,/g, "\\,").replace(/;/g, "\\;");
}

/**
 * 标准 CalDAV (RFC 4791) 日历查询：原生兼容 Apple iCloud 日历、飞书 CalDAV、Fastmail、Nextcloud 与滴答清单订阅。
 */
export async function listCalDavEvents({
  calendarUrl,
  username,
  password,
  secretVaultName = "calendar.caldav.password",
  homeDir,
  startIso = new Date().toISOString(),
  endIso = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
  fetchImpl = fetch
} = {}) {
  const url = String(calendarUrl ?? "").trim();
  if (!url) throw new Error("CalDAV calendarUrl is required");
  const pass = (typeof password === "string" && password.trim()) || getPersonalVaultSecret(secretVaultName, { homeDir });
  if (!username || !pass) throw new Error("CalDAV username and password are required");

  const auth = Buffer.from(`${username}:${pass}`, "utf8").toString("base64");
  const body = `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><d:getetag/><c:calendar-data/></d:prop>
  <c:filter>
    <c:comp-filter name="VCALENDAR">
      <c:comp-filter name="VEVENT">
        <c:time-range start="${toIcsUtcStamp(startIso)}" end="${toIcsUtcStamp(endIso)}"/>
      </c:comp-filter>
    </c:comp-filter>
  </c:filter>
</c:calendar-query>`;

  const res = await fetchImpl(url, {
    method: "REPORT",
    headers: {
      Authorization: `Basic ${auth}`,
      Depth: "1",
      "Content-Type": "application/xml; charset=utf-8"
    },
    body
  });
  const xml = await res.text();
  if (!res.ok) throw new Error(`CalDAV REPORT failed (${res.status})`);
  const decodedXml = xml
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
  return { ok: true, provider: "caldav", events: parseICalendarEvents(decodedXml) };
}

/** 通过 CalDAV `PUT` 写入标准 iCalendar 日程事件。 */
export async function createCalDavEvent({
  calendarUrl,
  username,
  password,
  secretVaultName = "calendar.caldav.password",
  homeDir,
  summary,
  startIso,
  endIso,
  location = "",
  description = "",
  fetchImpl = fetch
} = {}) {
  const base = String(calendarUrl ?? "").trim().replace(/\/+$/, "");
  if (!base) throw new Error("CalDAV calendarUrl is required");
  const pass = (typeof password === "string" && password.trim()) || getPersonalVaultSecret(secretVaultName, { homeDir });
  if (!username || !pass) throw new Error("CalDAV username and password are required");

  const uid = `equaxis-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}@equaxis.local`;
  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Equaxis PA//CalDAV//EN",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTAMP:${toIcsUtcStamp(new Date().toISOString())}`,
    `DTSTART:${toIcsUtcStamp(startIso)}`,
    `DTEND:${toIcsUtcStamp(endIso)}`,
    `SUMMARY:${escapeIcsText(summary)}`,
    ...(location ? [`LOCATION:${escapeIcsText(location)}`] : []),
    ...(description ? [`DESCRIPTION:${escapeIcsText(description)}`] : []),
    "END:VEVENT",
    "END:VCALENDAR"
  ].join("\r\n");

  const auth = Buffer.from(`${username}:${pass}`, "utf8").toString("base64");
  const res = await fetchImpl(`${base}/${encodeURIComponent(uid)}.ics`, {
    method: "PUT",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "text/calendar; charset=utf-8"
    },
    body: `${ics}\r\n`
  });
  if (!res.ok) throw new Error(`CalDAV PUT failed (${res.status})`);
  return { ok: true, provider: "caldav", uid, summary };
}

/** Google Calendar REST API v3 查询日程（OAuth2 Bearer Token 托管于 Vault）。 */
export async function listGoogleCalendarEvents({
  calendarId = "primary",
  accessToken,
  secretVaultName = "calendar.google.accessToken",
  homeDir,
  timeMin = new Date().toISOString(),
  timeMax = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
  apiBaseUrl = "https://www.googleapis.com/calendar/v3",
  fetchImpl = fetch
} = {}) {
  const token = (typeof accessToken === "string" && accessToken.trim()) || getPersonalVaultSecret(secretVaultName, { homeDir });
  if (!token) throw new Error(`Google Calendar token missing (vault key: ${secretVaultName})`);
  const qs = new URLSearchParams({ singleEvents: "true", orderBy: "startTime", timeMin, timeMax, maxResults: "30" });
  const base = String(apiBaseUrl).replace(/\/+$/, "");
  const res = await fetchImpl(`${base}/calendars/${encodeURIComponent(calendarId)}/events?${qs}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` }
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Google Calendar list failed (${res.status})`);
  return {
    ok: true,
    provider: "google_calendar",
    events: (data.items ?? []).map((ev) => ({
      uid: ev.id ?? "",
      summary: ev.summary ?? "(无标题日程)",
      start: ev?.start?.dateTime ?? ev?.start?.date ?? "",
      end: ev?.end?.dateTime ?? ev?.end?.date ?? "",
      location: ev.location ?? ""
    }))
  };
}
