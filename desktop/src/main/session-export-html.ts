import { redactSecretText } from "#protocol/secrets";
import type { ChatMessage, SessionDetailPayload, SessionExportResult, ToolExecutionCard } from "../shared/protocol.js";

/**
 * 规范化会话导出文件名的安全 slug。
 */
export function sanitizeExportFileSlug(raw: string): string {
  const slug = raw
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
  return slug || "session";
}

function redact(value: unknown): string {
  return redactSecretText(value ?? "", { mode: "full" });
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatPlainEmphasis(text: string): string {
  let out = escapeHtml(text);
  out = out.replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/~~([^~\n]+?)~~/g, "<del>$1</del>");
  out = out.replace(/(^|[^\w*])\*([^*\n]+?)\*(?!\*)/g, "$1<em>$2</em>");
  return out;
}

function renderInlineMarkdown(raw: string): string {
  const tokenRe = /`([^`\n]+)`|\[([^\]\n]+)\]\(([^)\s\n]+)\)/g;
  let result = "";
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(raw)) !== null) {
    if (match.index > lastIdx) {
      result += formatPlainEmphasis(raw.slice(lastIdx, match.index));
    }
    if (match[1] !== undefined) {
      result += `<code class="inline-code">${escapeHtml(match[1])}</code>`;
    } else {
      const label = match[2] ?? "";
      const url = match[3] ?? "";
      if (/^https?:\/\/[^\s<>"')]+$/i.test(url)) {
        result += `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${formatPlainEmphasis(label)}</a>`;
      } else {
        result += `${formatPlainEmphasis(label)} (${escapeHtml(url)})`;
      }
    }
    lastIdx = tokenRe.lastIndex;
  }
  if (lastIdx < raw.length) {
    result += formatPlainEmphasis(raw.slice(lastIdx));
  }
  return result;
}

function renderMarkdownBlocks(rawText: string): string {
  const safeText = redact(rawText).trim();
  if (!safeText) return "";
  const lines = safeText.split(/\r?\n/);
  const html: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const fenceMatch = /^(```|~~~)([^\n`]*)$/.exec(line.trim());
    if (fenceMatch) {
      const fenceChar = fenceMatch[1].charAt(0);
      const lang = fenceMatch[2].trim();
      const closeRe = new RegExp(`^${fenceChar}{3,}\\s*$`);
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !closeRe.test((lines[i] ?? "").trim())) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      if (i < lines.length) i += 1;
      const langHeader = lang ? `<div class="code-lang">${escapeHtml(lang)}</div>` : "";
      html.push(
        `<div class="code-wrap">${langHeader}<pre class="code-block"><code>${escapeHtml(codeLines.join("\n"))}</code></pre></div>`
      );
      continue;
    }

    if (!line.trim()) {
      i += 1;
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(line);
    if (headingMatch) {
      const level = Math.min(6, Math.max(1, headingMatch[1].length));
      html.push(`<h${level} class="md-h">${renderInlineMarkdown(headingMatch[2])}</h${level}>`);
      i += 1;
      continue;
    }

    if (/^(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line.trim())) {
      html.push("<hr />");
      i += 1;
      continue;
    }

    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i] ?? "")) {
        quoteLines.push(renderInlineMarkdown((lines[i] ?? "").replace(/^>\s?/, "")));
        i += 1;
      }
      html.push(`<blockquote><p>${quoteLines.join("<br />")}</p></blockquote>`);
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? "")) {
        items.push(`<li>${renderInlineMarkdown((lines[i] ?? "").replace(/^\s*[-*+]\s+/, ""))}</li>`);
        i += 1;
      }
      html.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? "")) {
        items.push(`<li>${renderInlineMarkdown((lines[i] ?? "").replace(/^\s*\d+\.\s+/, ""))}</li>`);
        i += 1;
      }
      html.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i] ?? "";
      if (
        !cur.trim() ||
        /^(```|~~~)/.test(cur.trim()) ||
        /^(#{1,6})\s+/.test(cur) ||
        /^(?:-{3,}|\*{3,}|_{3,})\s*$/.test(cur.trim()) ||
        /^>\s?/.test(cur) ||
        /^\s*(?:[-*+]|\d+\.)\s+/.test(cur)
      ) {
        break;
      }
      paraLines.push(renderInlineMarkdown(cur));
      i += 1;
    }
    if (paraLines.length > 0) {
      html.push(`<p>${paraLines.join("<br />")}</p>`);
    }
  }

  return html.join("\n");
}

function renderToolHtml(tool: ToolExecutionCard): string {
  const safeName = escapeHtml(redact(tool.name));
  const safeStatus = escapeHtml(redact(tool.status));
  const safeArgs = escapeHtml(redact(tool.argsSummary));
  const rawOutput = redact(tool.output ?? "").trim();
  const cappedOutput = rawOutput.length > 16000 ? `${rawOutput.slice(0, 16000)}\n…[truncated]` : rawOutput;
  const durationBadge =
    typeof tool.durationMs === "number" ? `<span class="meta-pill">${tool.durationMs}ms</span>` : "";
  const summaryHtml =
    `<summary><span class="fold-kind">Tool</span><code>${safeName}</code>` +
    `<span class="status-pill status-${safeStatus}">${safeStatus}</span>${durationBadge}` +
    (safeArgs ? `<span class="tool-args">${safeArgs}</span>` : "") +
    `</summary>`;
  const bodyHtml = cappedOutput
    ? `<pre class="fold-pre">${escapeHtml(cappedOutput)}</pre>`
    : `<div class="fold-empty">(no output)</div>`;
  return `<details class="fold tool-fold">${summaryHtml}${bodyHtml}</details>`;
}

function renderMessageHtml(msg: ChatMessage): string {
  const role = msg.role === "user" ? "user" : msg.role === "assistant" ? "assistant" : "system";
  const roleLabel = role === "user" ? "User" : role === "assistant" ? "Assistant" : "System";
  const modelHtml = msg.modelLabel ? `<span class="meta-pill">${escapeHtml(redact(msg.modelLabel))}</span>` : "";
  const timeStr = Number.isFinite(msg.timestamp) ? new Date(msg.timestamp).toISOString() : "";
  const timeHtml = timeStr ? `<time class="msg-time" datetime="${escapeHtml(timeStr)}">${escapeHtml(timeStr)}</time>` : "";

  const thinkingText = redact(msg.thinking ?? "").trim();
  const thinkingHtml = thinkingText
    ? `<details class="fold thinking-fold"><summary><span class="fold-kind">Thinking</span><span class="meta-pill">${thinkingText.length} chars</span></summary><pre class="fold-pre">${escapeHtml(thinkingText)}</pre></details>`
    : "";

  const toolsHtml = Array.isArray(msg.tools) && msg.tools.length > 0
    ? `<div class="tools-list">${msg.tools.map(renderToolHtml).join("\n")}</div>`
    : "";

  const quoteAttachments = Array.isArray(msg.attachments)
    ? msg.attachments.filter((att) => att.kind === "quote" && att.content?.trim())
    : [];
  const otherAttachments = Array.isArray(msg.attachments)
    ? msg.attachments.filter((att) => att.kind !== "quote")
    : [];
  const quoteHtml =
    quoteAttachments.length > 0
      ? quoteAttachments
          .map(
            (att) =>
              `<div class="msg-body"><blockquote class="msg-quote">${escapeHtml(redact(att.content ?? "")).replace(/\r?\n/g, "<br />")}</blockquote></div>`
          )
          .join("\n")
      : "";
  const bodyHtml = msg.text?.trim() ? `<div class="msg-body">${renderMarkdownBlocks(msg.text)}</div>` : "";
  const attachHtml = otherAttachments.length > 0
    ? `<div class="attachments-list">${otherAttachments
        .map((att) => `<span class="meta-pill">${escapeHtml(redact(att.name))}</span>`)
        .join("")}</div>`
    : "";

  return `<article class="msg msg-${role}"><header class="msg-head"><div class="msg-author"><span class="role-badge role-${role}">${roleLabel}</span>${modelHtml}</div>${timeHtml}</header>${thinkingHtml}${toolsHtml}${quoteHtml}${bodyHtml}${attachHtml}</article>`;
}

const EXPORT_HTML_STYLES = `
:root{color-scheme:light dark;--bg:#f8fafc;--surface:#ffffff;--muted-bg:#f1f5f9;--text:#0f172a;--muted:#475569;--border:#e2e8f0;--accent:#2563eb;--user-bg:#eff6ff;--sys-bg:#fefce8;--code-bg:#0f172a;--code-fg:#e2e8f0;--ok:#15803d;--err:#b91c1c;--warn:#b45309;}
@media (prefers-color-scheme:dark){:root{--bg:#0b1120;--surface:#111827;--muted-bg:#1e293b;--text:#e2e8f0;--muted:#94a3b8;--border:#263248;--accent:#60a5fa;--user-bg:#172554;--sys-bg:#2d2308;--code-bg:#020617;--code-fg:#e2e8f0;--ok:#4ade80;--err:#f87171;--warn:#fbbf24;}}
*{box-sizing:border-box;}
body{margin:0;padding:24px 16px 56px;background:var(--bg);color:var(--text);font:14px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;}
.wrap{max-width:860px;margin:0 auto;}
.hero{background:var(--surface);border:1px solid var(--border);border-radius:14px;padding:20px 22px;margin-bottom:20px;}
.hero h1{margin:0 0 10px;font-size:20px;line-height:1.35;}
.meta-grid{display:flex;flex-wrap:wrap;gap:8px 16px;font-size:12px;color:var(--muted);}
.meta-pill{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;background:var(--muted-bg);color:var(--muted);font-size:11px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;}
.msg{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:14px 18px;margin-bottom:14px;}
.msg-user{background:var(--user-bg);}
.msg-system{background:var(--sys-bg);}
.msg-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:8px;}
.msg-author{display:flex;align-items:center;gap:8px;}
.msg-time{font-size:11px;color:var(--muted);font-family:ui-monospace,SFMono-Regular,Consolas,monospace;}
.role-badge{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;padding:2px 8px;border-radius:6px;background:var(--muted-bg);}
.role-assistant{color:var(--accent);}
.role-user{color:var(--ok);}
.fold{border:1px solid var(--border);border-radius:9px;background:var(--muted-bg);margin:8px 0;padding:6px 10px;}
.fold summary{cursor:pointer;display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:12px;font-weight:600;}
.fold-kind{color:var(--muted);text-transform:uppercase;font-size:10px;letter-spacing:.05em;}
.tool-args{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-weight:400;color:var(--muted);word-break:break-all;}
.status-pill{font-size:10px;padding:1px 6px;border-radius:5px;background:var(--surface);border:1px solid var(--border);}
.status-done{color:var(--ok);}
.status-error{color:var(--err);}
.status-running{color:var(--warn);}
.fold-pre{margin:8px 0 2px;padding:10px;border-radius:7px;background:var(--surface);border:1px solid var(--border);overflow-x:auto;font:12px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace;white-space:pre-wrap;word-break:break-word;}
.fold-empty{font-size:11px;color:var(--muted);padding:4px 2px;}
.msg-body p{margin:8px 0;}
.msg-body .md-h{margin:14px 0 6px;line-height:1.3;}
.msg-body ul,.msg-body ol{margin:8px 0;padding-left:22px;}
.msg-body blockquote{margin:8px 0;padding:4px 12px;border-left:3px solid var(--accent);color:var(--muted);}
.msg-body hr{border:0;border-top:1px solid var(--border);margin:12px 0;}
.inline-code{padding:1px 5px;border-radius:5px;background:var(--muted-bg);font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:0.9em;}
.code-wrap{margin:10px 0;border-radius:9px;overflow:hidden;background:var(--code-bg);color:var(--code-fg);}
.code-lang{padding:4px 12px;font:10px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;text-transform:uppercase;opacity:.7;border-bottom:1px solid rgba(148,163,184,.2);}
.code-block{margin:0;padding:12px;overflow-x:auto;font:12px/1.55 ui-monospace,SFMono-Regular,Consolas,monospace;}
.attachments-list{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;}
a{color:var(--accent);}`.trim();

/**
 * 导出离线单文件脱敏 HTML 会话记录（强制经过 `#protocol/secrets` full 脱敏）。
 */
export function formatSessionHtmlExport(detail: SessionDetailPayload): SessionExportResult {
  const rawTitle = detail.session.name || detail.session.firstMessage || detail.session.id;
  const safeTitle = redact(rawTitle);
  const slug = sanitizeExportFileSlug(safeTitle);
  const safeId = escapeHtml(redact(detail.session.id));
  const safeCwd = escapeHtml(redact(detail.session.cwd || "(none)"));
  const safeBranch = detail.session.branch ? escapeHtml(redact(detail.session.branch)) : "";
  const safeModel = detail.model
    ? escapeHtml(redact(`${detail.model.provider}/${detail.model.id}`))
    : "";
  const safeCreated = escapeHtml(redact(detail.session.createdAt));
  const safeUpdated = escapeHtml(redact(detail.session.updatedAt));
  const exportedAt = new Date().toISOString();
  const messagesHtml = detail.messages.map(renderMessageHtml).join("\n");

  const metaParts = [
    `<span><strong>Session ID:</strong> <code>${safeId}</code></span>`,
    `<span><strong>Workspace:</strong> <code>${safeCwd}</code></span>`,
    safeBranch ? `<span><strong>Branch:</strong> <code>${safeBranch}</code></span>` : "",
    safeModel ? `<span><strong>Model:</strong> <code>${safeModel}</code></span>` : "",
    `<span><strong>Created:</strong> ${safeCreated}</span>`,
    `<span><strong>Updated:</strong> ${safeUpdated}</span>`,
    `<span><strong>Exported (Redacted):</strong> ${escapeHtml(exportedAt)}</span>`
  ].filter(Boolean);

  const content =
    `<!DOCTYPE html>\n` +
    `<html lang="en">\n<head>\n<meta charset="utf-8" />\n` +
    `<meta name="viewport" content="width=device-width, initial-scale=1" />\n` +
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;" />\n` +
    `<title>${escapeHtml(safeTitle)} — Equaxis Session</title>\n` +
    `<style>${EXPORT_HTML_STYLES}</style>\n` +
    `</head>\n<body>\n<main class="wrap">\n` +
    `<header class="hero"><h1>${escapeHtml(safeTitle)}</h1><div class="meta-grid">${metaParts.join("")}</div></header>\n` +
    `<section class="transcript">${messagesHtml}</section>\n` +
    `</main>\n</body>\n</html>\n`;

  return {
    format: "html",
    fileName: `equaxis-${slug}.html`,
    content
  };
}

function redactExportJsonPayload(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactExportJsonPayload(item));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactExportJsonPayload(v);
    }
    return out;
  }
  return value;
}

/**
 * 导出离线脱敏 JSON / Markdown / HTML 会话记录，统一执行 `#protocol/secrets` full 脱敏。
 */
export function formatSessionExportDocument(
  detail: SessionDetailPayload,
  format: "json" | "markdown" | "html"
): SessionExportResult {
  if (format === "html") {
    return formatSessionHtmlExport(detail);
  }
  const rawTitle = detail.session.name || detail.session.firstMessage || detail.session.id;
  const title = redact(rawTitle);
  const slug = sanitizeExportFileSlug(title);
  if (format === "json") {
    const redactedPayload = redactExportJsonPayload({
      exportedAt: new Date().toISOString(),
      session: detail.session,
      model: detail.model ?? null,
      thinkingLevel: detail.thinkingLevel ?? null,
      messages: detail.messages
    });
    return {
      format: "json",
      fileName: `equaxis-${slug}.json`,
      content: `${JSON.stringify(redactedPayload, null, 2)}\n`
    };
  }

  const lines: string[] = [
    `# ${title}`,
    "",
    `- **Session ID**: \`${redact(detail.session.id)}\``,
    `- **Workspace**: \`${redact(detail.session.cwd || "(none)")}\``,
    `- **Created**: ${redact(detail.session.createdAt)}`,
    `- **Updated**: ${redact(detail.session.updatedAt)}`
  ];
  if (detail.model) {
    lines.push(`- **Model**: \`${redact(`${detail.model.provider}/${detail.model.id}`)}\``);
  }
  lines.push("", "---", "");

  for (const msg of detail.messages) {
    const roleLabel =
      msg.role === "user" ? "User" : msg.role === "assistant" ? "Assistant" : "System";
    lines.push(`## ${roleLabel}`);
    const safeThinking = msg.thinking?.trim() ? redact(msg.thinking).trim() : "";
    if (safeThinking) {
      lines.push("", "<details><summary>Thinking</summary>", "", safeThinking, "", "</details>");
    }
    const quoteAttachments = Array.isArray(msg.attachments)
      ? msg.attachments.filter((att) => att.kind === "quote" && att.content?.trim())
      : [];
    for (const q of quoteAttachments) {
      const quoted = redact(q.content ?? "")
        .replace(/\r\n/g, "\n")
        .trim()
        .split("\n")
        .map((line) => (line.trim() ? `> ${line}` : ">"))
        .join("\n");
      if (quoted) lines.push("", quoted);
    }
    const safeText = msg.text?.trim() ? redact(msg.text).trim() : "";
    if (safeText) {
      lines.push("", safeText);
    }
    if (Array.isArray(msg.tools) && msg.tools.length > 0) {
      lines.push("");
      for (const tool of msg.tools) {
        lines.push(`- Tool \`${redact(tool.name)}\` (${tool.status}): ${redact(tool.argsSummary)}`);
        if (tool.output?.trim()) {
          const safeOut = redact(tool.output).trim().slice(0, 4000);
          if (safeOut) {
            lines.push("  ```text", safeOut, "  ```");
          }
        }
      }
    }
    lines.push("");
  }

  return {
    format: "markdown",
    fileName: `equaxis-${slug}.md`,
    content: redact(`${lines.join("\n").trimEnd()}\n`)
  };
}
