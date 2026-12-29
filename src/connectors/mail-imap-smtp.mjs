import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { resolvePersonalDataPath } from "#protocol/equaxis-paths";
import { scanPromptInjection } from "#protocol/prompt-injection";
import { redactSecretText } from "#protocol/secrets";
import { atomicWriteText } from "../hub-daemon/security-utils.mjs";
import { getPersonalVaultSecret } from "../personal/credential-vault.mjs";

export const MAIL_PROVIDER_PRESETS = Object.freeze({
  // --- 国内主流邮箱 ---
  qq: Object.freeze({
    provider: "qq",
    label: "QQ 邮箱",
    region: "cn",
    imapHost: "imap.qq.com",
    imapPort: 993,
    smtpHost: "smtp.qq.com",
    smtpPort: 465,
    tls: true,
    authType: "password",
    requiresImapId: false,
    vaultSecretName: "mail.qq.authCode"
  }),
  foxmail: Object.freeze({
    provider: "foxmail",
    label: "Foxmail 邮箱",
    region: "cn",
    imapHost: "imap.qq.com",
    imapPort: 993,
    smtpHost: "smtp.qq.com",
    smtpPort: 465,
    tls: true,
    authType: "password",
    requiresImapId: false,
    vaultSecretName: "mail.foxmail.authCode"
  }),
  exmail_qq: Object.freeze({
    provider: "exmail_qq",
    label: "腾讯企业邮",
    region: "cn",
    imapHost: "imap.exmail.qq.com",
    imapPort: 993,
    smtpHost: "smtp.exmail.qq.com",
    smtpPort: 465,
    tls: true,
    authType: "password",
    requiresImapId: false,
    vaultSecretName: "mail.exmail_qq.authCode"
  }),
  netease_163: Object.freeze({
    provider: "netease_163",
    label: "网易 163 邮箱",
    region: "cn",
    imapHost: "imap.163.com",
    imapPort: 993,
    smtpHost: "smtp.163.com",
    smtpPort: 465,
    tls: true,
    authType: "password",
    requiresImapId: true,
    vaultSecretName: "mail.netease_163.authCode"
  }),
  netease_126: Object.freeze({
    provider: "netease_126",
    label: "网易 126 邮箱",
    region: "cn",
    imapHost: "imap.126.com",
    imapPort: 993,
    smtpHost: "smtp.126.com",
    smtpPort: 465,
    tls: true,
    authType: "password",
    requiresImapId: true,
    vaultSecretName: "mail.netease_126.authCode"
  }),
  netease_yeah: Object.freeze({
    provider: "netease_yeah",
    label: "网易 yeah.net 邮箱",
    region: "cn",
    imapHost: "imap.yeah.net",
    imapPort: 993,
    smtpHost: "smtp.yeah.net",
    smtpPort: 465,
    tls: true,
    authType: "password",
    requiresImapId: true,
    vaultSecretName: "mail.netease_yeah.authCode"
  }),
  aliyun: Object.freeze({
    provider: "aliyun",
    label: "阿里云个人邮箱",
    region: "cn",
    imapHost: "imap.aliyun.com",
    imapPort: 993,
    smtpHost: "smtp.aliyun.com",
    smtpPort: 465,
    tls: true,
    authType: "password",
    requiresImapId: false,
    vaultSecretName: "mail.aliyun.authCode"
  }),
  alimail: Object.freeze({
    provider: "alimail",
    label: "阿里企业邮箱",
    region: "cn",
    imapHost: "imap.qiye.aliyun.com",
    imapPort: 993,
    smtpHost: "smtp.qiye.aliyun.com",
    smtpPort: 465,
    tls: true,
    authType: "password",
    requiresImapId: false,
    vaultSecretName: "mail.alimail.authCode"
  }),
  feishu_mail: Object.freeze({
    provider: "feishu_mail",
    label: "飞书邮箱",
    region: "cn",
    imapHost: "imap.feishu.cn",
    imapPort: 993,
    smtpHost: "smtp.feishu.cn",
    smtpPort: 465,
    tls: true,
    authType: "password",
    requiresImapId: false,
    vaultSecretName: "mail.feishu_mail.authCode"
  }),
  sina: Object.freeze({
    provider: "sina",
    label: "新浪邮箱",
    region: "cn",
    imapHost: "imap.sina.com",
    imapPort: 993,
    smtpHost: "smtp.sina.com",
    smtpPort: 465,
    tls: true,
    authType: "password",
    requiresImapId: false,
    vaultSecretName: "mail.sina.authCode"
  }),
  // --- 海外主流邮箱 ---
  gmail: Object.freeze({
    provider: "gmail",
    label: "Google Gmail",
    region: "global",
    imapHost: "imap.gmail.com",
    imapPort: 993,
    smtpHost: "smtp.gmail.com",
    smtpPort: 465,
    tls: true,
    authType: "xoauth2",
    requiresImapId: false,
    supportsRestApi: true,
    vaultSecretName: "mail.gmail.accessToken"
  }),
  outlook: Object.freeze({
    provider: "outlook",
    label: "Outlook / Microsoft 365",
    region: "global",
    imapHost: "outlook.office365.com",
    imapPort: 993,
    smtpHost: "smtp.office365.com",
    smtpPort: 587,
    tls: true,
    startTls: true,
    authType: "xoauth2",
    requiresImapId: false,
    supportsRestApi: true,
    vaultSecretName: "mail.outlook.accessToken"
  }),
  icloud: Object.freeze({
    provider: "icloud",
    label: "Apple iCloud Mail",
    region: "global",
    imapHost: "imap.mail.me.com",
    imapPort: 993,
    smtpHost: "smtp.mail.me.com",
    smtpPort: 587,
    tls: true,
    startTls: true,
    authType: "password",
    requiresImapId: false,
    vaultSecretName: "mail.icloud.appPassword"
  }),
  fastmail: Object.freeze({
    provider: "fastmail",
    label: "Fastmail",
    region: "global",
    imapHost: "imap.fastmail.com",
    imapPort: 993,
    smtpHost: "smtp.fastmail.com",
    smtpPort: 465,
    tls: true,
    authType: "password",
    requiresImapId: false,
    vaultSecretName: "mail.fastmail.appPassword"
  }),
  yahoo: Object.freeze({
    provider: "yahoo",
    label: "Yahoo Mail",
    region: "global",
    imapHost: "imap.mail.yahoo.com",
    imapPort: 993,
    smtpHost: "smtp.mail.yahoo.com",
    smtpPort: 465,
    tls: true,
    authType: "password",
    requiresImapId: false,
    vaultSecretName: "mail.yahoo.appPassword"
  }),
  zoho: Object.freeze({
    provider: "zoho",
    label: "Zoho Mail",
    region: "global",
    imapHost: "imap.zoho.com",
    imapPort: 993,
    smtpHost: "smtp.zoho.com",
    smtpPort: 465,
    tls: true,
    authType: "password",
    requiresImapId: false,
    vaultSecretName: "mail.zoho.appPassword"
  }),
  proton_bridge: Object.freeze({
    provider: "proton_bridge",
    label: "Proton Mail Bridge (Local)",
    region: "global",
    imapHost: "127.0.0.1",
    imapPort: 1143,
    smtpHost: "127.0.0.1",
    smtpPort: 1025,
    tls: false,
    authType: "password",
    requiresImapId: false,
    vaultSecretName: "mail.proton_bridge.password"
  })
});

const EMAIL_DOMAIN_PRESET_MAP = Object.freeze({
  "qq.com": "qq",
  "vip.qq.com": "qq",
  "foxmail.com": "foxmail",
  "163.com": "netease_163",
  "vip.163.com": "netease_163",
  "126.com": "netease_126",
  "yeah.net": "netease_yeah",
  "aliyun.com": "aliyun",
  "sina.com": "sina",
  "sina.cn": "sina",
  "gmail.com": "gmail",
  "googlemail.com": "gmail",
  "outlook.com": "outlook",
  "hotmail.com": "outlook",
  "live.com": "outlook",
  "icloud.com": "icloud",
  "me.com": "icloud",
  "mac.com": "icloud",
  "fastmail.com": "fastmail",
  "yahoo.com": "yahoo",
  "zoho.com": "zoho"
});

/** 按邮箱域名自动推断国内外邮箱服务商预设。 */
export function detectMailProviderFromEmail(email) {
  const domain = String(email ?? "").trim().toLowerCase().split("@")[1] ?? "";
  return EMAIL_DOMAIN_PRESET_MAP[domain] ?? "custom";
}

/** 构造 RFC 7628 XOAUTH2 SASL 认证串（Base64）。 */
export function buildXoauth2SaslToken(email, accessToken) {
  return Buffer.from(`user=${email}\x01auth=Bearer ${accessToken}\x01\x01`, "utf8").toString("base64");
}

const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_BODY_CHARS = 32_000;

export function resolveMailAccountConfig(raw = {}, { homeDir } = {}) {
  const email = String(raw.email ?? raw.user ?? "").trim();
  if (!email || /[\r\n\0]/.test(email)) {
    throw new Error("Valid mail account email is required");
  }
  const inferred = detectMailProviderFromEmail(email);
  const presetName = String(raw.provider ?? (inferred !== "custom" ? inferred : "qq")).trim().toLowerCase();
  const preset = MAIL_PROVIDER_PRESETS[presetName] ?? null;
  const secretVaultName = String(raw.secretVaultName ?? preset?.vaultSecretName ?? `mail.${presetName}.authCode`).trim();
  const password =
    typeof raw.password === "string" && raw.password.trim()
      ? raw.password.trim()
      : getPersonalVaultSecret(secretVaultName, { homeDir });
  if (!password) {
    throw new Error(`Mail credential missing in Personal Credential Vault (key: ${secretVaultName})`);
  }
  return {
    provider: preset?.provider ?? presetName,
    email,
    password,
    authType: String(raw.authType ?? preset?.authType ?? "password").trim().toLowerCase(),
    requiresImapId: raw.requiresImapId !== undefined ? Boolean(raw.requiresImapId) : Boolean(preset?.requiresImapId),
    imapHost: String(raw.imapHost ?? preset?.imapHost ?? "").trim(),
    imapPort: Number(raw.imapPort ?? preset?.imapPort ?? 993),
    smtpHost: String(raw.smtpHost ?? preset?.smtpHost ?? "").trim(),
    smtpPort: Number(raw.smtpPort ?? preset?.smtpPort ?? 465),
    useTls: raw.useTls !== undefined ? Boolean(raw.useTls) : (preset?.tls ?? true),
    rejectUnauthorized: raw.rejectUnauthorized !== false,
    timeoutMs: Math.max(1000, Math.min(Number(raw.timeoutMs) || DEFAULT_TIMEOUT_MS, 60_000))
  };
}

function assertSingleLineHeader(label, value) {
  const clean = String(value ?? "").trim();
  if (!clean || /[\r\n\0]/.test(clean)) {
    throw new Error(`Invalid mail header "${label}" (CRLF injection rejected)`);
  }
  return clean;
}

/** 解码 RFC 2047 `=?UTF-8?B?...?=` / `=?UTF-8?Q?...?=` 邮件主题。 */
export function decodeMimeHeaderValue(raw) {
  const input = String(raw ?? "");
  return input.replace(/=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi, (_, charset, enc, payload) => {
    try {
      const mode = String(enc).toUpperCase();
      if (mode === "B") {
        return Buffer.from(payload, "base64").toString("utf8");
      }
      const bytes = [];
      const text = payload.replace(/_/g, " ");
      for (let i = 0; i < text.length; i += 1) {
        if (text[i] === "=" && /^[0-9a-f]{2}$/i.test(text.slice(i + 1, i + 3))) {
          bytes.push(Number.parseInt(text.slice(i + 1, i + 3), 16));
          i += 2;
        } else {
          bytes.push(text.charCodeAt(i));
        }
      }
      return Buffer.from(bytes).toString("utf8");
    } catch {
      // catch-ok: malformed encoded word falls back to original header text
      return payload;
    }
  });
}

function parseRawRfc822(rawMessage) {
  const normalized = String(rawMessage ?? "").replace(/\r\n/g, "\n");
  const sep = normalized.indexOf("\n\n");
  const headerBlock = sep >= 0 ? normalized.slice(0, sep) : normalized;
  const bodyRaw = sep >= 0 ? normalized.slice(sep + 2) : "";
  const headers = {};
  let lastKey = "";
  for (const line of headerBlock.split("\n")) {
    if (/^[ \t]/.test(line) && lastKey) {
      headers[lastKey] = `${headers[lastKey]} ${line.trim()}`.trim();
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    headers[key] = decodeMimeHeaderValue(val);
    lastKey = key;
  }
  return {
    from: headers.from ?? "",
    to: headers.to ?? "",
    subject: headers.subject ?? "(无主题)",
    date: headers.date ?? "",
    messageId: headers["message-id"] ?? "",
    body: bodyRaw.slice(0, MAX_BODY_CHARS)
  };
}

function openLineSocket({ host, port, useTls, rejectUnauthorized, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const socket = useTls
      ? tls.connect({ host, port, servername: host, rejectUnauthorized })
      : net.connect({ host, port });

    let buffer = "";
    const lineQueue = [];
    const waiters = [];
    let closedErr = null;

    const timer = setTimeout(() => {
      socket.destroy(new Error(`Mail socket timed out connecting to ${host}:${port}`));
    }, timeoutMs);
    timer.unref?.();

    const failAll = (err) => {
      if (!closedErr) closedErr = err;
      clearTimeout(timer);
      while (waiters.length > 0) {
        const w = waiters.shift();
        w.reject(err);
      }
    };

    const flushLines = () => {
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, "");
        buffer = buffer.slice(idx + 1);
        if (waiters.length > 0) {
          const w = waiters.shift();
          w.resolve(line);
        } else {
          lineQueue.push(line);
        }
      }
    };

    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      flushLines();
    });
    socket.on("error", (err) => {
      failAll(err);
      reject(err);
    });
    socket.on("close", () => {
      failAll(new Error("Mail socket closed unexpectedly"));
    });

    const onConnect = () => {
      clearTimeout(timer);
      resolve({
        socket,
        readLine(ms = timeoutMs) {
          if (lineQueue.length > 0) return Promise.resolve(lineQueue.shift());
          if (closedErr) return Promise.reject(closedErr);
          return new Promise((res, rej) => {
            const t = setTimeout(() => rej(new Error("Mail command response timed out")), ms);
            t.unref?.();
            waiters.push({
              resolve: (val) => {
                clearTimeout(t);
                res(val);
              },
              reject: (e) => {
                clearTimeout(t);
                rej(e);
              }
            });
          });
        },
        writeLine(line) {
          socket.write(`${line}\r\n`);
        },
        close() {
          try {
            socket.end();
          } catch {
            // catch-ok: closing already-ended socket is harmless
          }
        }
      });
    };

    if (useTls) {
      socket.once("secureConnect", onConnect);
    } else {
      socket.once("connect", onConnect);
    }
  });
}

function escapeImapQuoted(str) {
  return `"${String(str ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

async function runImapSession(cfg, fn) {
  if (!cfg.imapHost) throw new Error("imapHost is required");
  const conn = await openLineSocket({
    host: cfg.imapHost,
    port: cfg.imapPort,
    useTls: cfg.useTls,
    rejectUnauthorized: cfg.rejectUnauthorized,
    timeoutMs: cfg.timeoutMs
  });
  let tagSeq = 0;

  async function sendCmd(cmd) {
    tagSeq += 1;
    const tag = `A${String(tagSeq).padStart(4, "0")}`;
    conn.writeLine(`${tag} ${cmd}`);
    const lines = [];
    while (true) {
      const line = await conn.readLine();
      if (line.startsWith(`${tag} `)) {
        const rest = line.slice(tag.length + 1);
        if (!/^OK\b/i.test(rest)) {
          throw new Error(`IMAP command failed: ${redactSecretText(rest, { mode: "full" })}`);
        }
        return { statusLine: rest, lines };
      }
      lines.push(line);
    }
  }

  try {
    const greeting = await conn.readLine();
    if (!greeting.startsWith("* ")) {
      throw new Error(`Unexpected IMAP greeting: ${greeting.slice(0, 80)}`);
    }
    if (cfg.authType === "xoauth2") {
      await sendCmd(`AUTHENTICATE XOAUTH2 ${buildXoauth2SaslToken(cfg.email, cfg.password)}`);
    } else {
      await sendCmd(`LOGIN ${escapeImapQuoted(cfg.email)} ${escapeImapQuoted(cfg.password)}`);
    }
    // 网易 163 / 126 / yeah.net 强制要求 RFC 2971 IMAP ID 握手，否则 SELECT 直接报错 Unsafe Login
    if (cfg.requiresImapId) {
      await sendCmd('ID ("name" "Equaxis" "version" "1.5.0" "vendor" "Equaxis-PA")');
    }
    const result = await fn({ sendCmd });
    try {
      await sendCmd("LOGOUT");
    } catch {
      // catch-ok: server may close immediately on LOGOUT
    }
    return result;
  } finally {
    conn.close();
  }
}

function extractFetchedMessages(lines) {
  const messages = [];
  let current = null;
  for (const line of lines) {
    const startMatch = /^\*\s+(\d+)\s+FETCH\s+\((.*)$/i.exec(line);
    if (startMatch) {
      if (current) messages.push(current);
      const seq = Number(startMatch[1]);
      const uidMatch = /\bUID\s+(\d+)/i.exec(startMatch[2]);
      current = {
        seq,
        uid: uidMatch ? Number(uidMatch[1]) : seq,
        rawLines: []
      };
      continue;
    }
    if (!current) continue;
    if (line === ")") {
      messages.push(current);
      current = null;
      continue;
    }
    current.rawLines.push(line);
  }
  if (current) messages.push(current);
  return messages.map((m) => {
    const parsed = parseRawRfc822(m.rawLines.join("\n"));
    const scanText = `${parsed.subject}\n${parsed.body}`;
    const injectionScan = scanPromptInjection(scanText, { toolName: "mail_read" });
    return {
      seq: m.seq,
      uid: m.uid,
      ...parsed,
      untrustedExternalContent: true,
      injectionScan: {
        detected: Boolean(injectionScan.suspicious),
        suspicious: Boolean(injectionScan.suspicious),
        severity: injectionScan.severity ?? "none",
        score: injectionScan.score ?? 0,
        findingCount: Array.isArray(injectionScan.findings) ? injectionScan.findings.length : 0
      }
    };
  });
}

/** 列出指定邮箱目录（默认 INBOX）最新邮件摘要，并附带间接提示词注入扫描结果。 */
export async function listMailboxMessages(accountRaw, { mailbox = "INBOX", limit = 10, homeDir } = {}) {
  const cfg = resolveMailAccountConfig(accountRaw, { homeDir });
  const safeMailbox = assertSingleLineHeader("mailbox", mailbox);
  const maxItems = Math.max(1, Math.min(Number(limit) || 10, 50));

  return await runImapSession(cfg, async ({ sendCmd }) => {
    const sel = await sendCmd(`SELECT ${escapeImapQuoted(safeMailbox)}`);
    let exists = 0;
    for (const line of sel.lines) {
      const m = /^\*\s+(\d+)\s+EXISTS\b/i.exec(line);
      if (m) exists = Number(m[1]);
    }
    if (exists <= 0) {
      return { ok: true, mailbox: safeMailbox, total: 0, messages: [] };
    }
    const startSeq = Math.max(1, exists - maxItems + 1);
    const fetched = await sendCmd(`FETCH ${startSeq}:${exists} (UID BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID)])`);
    const messages = extractFetchedMessages(fetched.lines).reverse();
    return { ok: true, mailbox: safeMailbox, total: exists, messages };
  });
}

/** 读取单封邮件正文（使用 BODY.PEEK 不改变未读标记）并执行 OWASP LLM01 提示词注入扫描。 */
export async function readMailMessage(accountRaw, { mailbox = "INBOX", seq, homeDir } = {}) {
  const cfg = resolveMailAccountConfig(accountRaw, { homeDir });
  const safeMailbox = assertSingleLineHeader("mailbox", mailbox);
  const seqNum = Number(seq);
  if (!Number.isInteger(seqNum) || seqNum < 1) {
    throw new Error("seq must be a positive integer");
  }
  return await runImapSession(cfg, async ({ sendCmd }) => {
    await sendCmd(`SELECT ${escapeImapQuoted(safeMailbox)}`);
    const fetched = await sendCmd(`FETCH ${seqNum} (UID BODY.PEEK[])`);
    const messages = extractFetchedMessages(fetched.lines);
    if (messages.length === 0) {
      return { ok: false, error: `Message seq=${seqNum} not found` };
    }
    return { ok: true, mailbox: safeMailbox, message: messages[0] };
  });
}

/** 按关键词检索邮箱主题/正文。 */
export async function searchMailMessages(accountRaw, { mailbox = "INBOX", query, limit = 10, homeDir } = {}) {
  const cfg = resolveMailAccountConfig(accountRaw, { homeDir });
  const safeMailbox = assertSingleLineHeader("mailbox", mailbox);
  const cleanQuery = assertSingleLineHeader("query", query);
  const maxItems = Math.max(1, Math.min(Number(limit) || 10, 30));

  return await runImapSession(cfg, async ({ sendCmd }) => {
    await sendCmd(`SELECT ${escapeImapQuoted(safeMailbox)}`);
    const res = await sendCmd(`SEARCH TEXT ${escapeImapQuoted(cleanQuery)}`);
    const seqs = [];
    for (const line of res.lines) {
      const m = /^\*\s+SEARCH\s+(.*)$/i.exec(line);
      if (m) {
        for (const tok of m[1].trim().split(/\s+/)) {
          const n = Number(tok);
          if (Number.isInteger(n) && n > 0) seqs.push(n);
        }
      }
    }
    const picked = seqs.slice(-maxItems);
    if (picked.length === 0) {
      return { ok: true, mailbox: safeMailbox, query: cleanQuery, messages: [] };
    }
    const fetched = await sendCmd(`FETCH ${picked.join(",")} (UID BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID)])`);
    return {
      ok: true,
      mailbox: safeMailbox,
      query: cleanQuery,
      messages: extractFetchedMessages(fetched.lines).reverse()
    };
  });
}

/** 保存本地邮件草稿（零外发副作用，供用户确认后再批准发送）。 */
export function saveLocalMailDraft({ to, subject, body, from = "", homeDir } = {}) {
  const safeTo = assertSingleLineHeader("to", to);
  const safeSubject = assertSingleLineHeader("subject", subject);
  const draftId = `draft_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
  const dir = resolvePersonalDataPath("mail-drafts", { homeDir });
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${draftId}.json`);
  const record = {
    id: draftId,
    from: String(from ?? "").trim(),
    to: safeTo,
    subject: safeSubject,
    body: String(body ?? "").slice(0, MAX_BODY_CHARS),
    createdAt: new Date().toISOString()
  };
  atomicWriteText(filePath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  return { ok: true, draft: record, path: filePath };
}

async function readSmtpReply(conn) {
  const lines = [];
  while (true) {
    const line = await conn.readLine();
    lines.push(line);
    if (/^\d{3} /.test(line) || line.length < 4) {
      const code = Number(line.slice(0, 3));
      return { code, lines };
    }
  }
}

/**
 * 通过标准 SMTP（默认 QQ 邮箱 TLS 465）发送邮件；
 * 调用方在 Agent 工具链中必须经由 `personal-safe` 高危审批网关确认后才允许触发。
 */
export async function sendMailMessage(accountRaw, { to, subject, body, homeDir } = {}) {
  const cfg = resolveMailAccountConfig(accountRaw, { homeDir });
  if (!cfg.smtpHost) throw new Error("smtpHost is required");
  const safeTo = assertSingleLineHeader("to", to);
  const safeSubject = assertSingleLineHeader("subject", subject);
  const cleanBody = String(body ?? "").replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");

  const conn = await openLineSocket({
    host: cfg.smtpHost,
    port: cfg.smtpPort,
    useTls: cfg.useTls,
    rejectUnauthorized: cfg.rejectUnauthorized,
    timeoutMs: cfg.timeoutMs
  });

  async function expectCmd(cmd, okCodes) {
    if (cmd !== null) conn.writeLine(cmd);
    const rep = await readSmtpReply(conn);
    if (!okCodes.includes(rep.code)) {
      throw new Error(`SMTP error (${rep.code}): ${redactSecretText(rep.lines.join(" | "), { mode: "full" })}`);
    }
    return rep;
  }

  try {
    await expectCmd(null, [220]);
    await expectCmd("EHLO equaxis.local", [250]);
    if (cfg.authType === "xoauth2") {
      await expectCmd(`AUTH XOAUTH2 ${buildXoauth2SaslToken(cfg.email, cfg.password)}`, [235]);
    } else {
      await expectCmd("AUTH LOGIN", [334]);
      await expectCmd(Buffer.from(cfg.email, "utf8").toString("base64"), [334]);
      await expectCmd(Buffer.from(cfg.password, "utf8").toString("base64"), [235]);
    }
    await expectCmd(`MAIL FROM:<${cfg.email}>`, [250]);
    await expectCmd(`RCPT TO:<${safeTo}>`, [250, 251]);
    await expectCmd("DATA", [354]);
    const mimePayload = [
      `From: ${cfg.email}`,
      `To: ${safeTo}`,
      `Subject: =?UTF-8?B?${Buffer.from(safeSubject, "utf8").toString("base64")}?=`,
      `Date: ${new Date().toUTCString()}`,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=UTF-8",
      "",
      cleanBody,
      "."
    ].join("\r\n");
    await expectCmd(mimePayload, [250]);
    try {
      await expectCmd("QUIT", [221]);
    } catch {
      // catch-ok: SMTP server may close immediately after QUIT
    }
    return { ok: true, from: cfg.email, to: safeTo, subject: safeSubject };
  } finally {
    conn.close();
  }
}
