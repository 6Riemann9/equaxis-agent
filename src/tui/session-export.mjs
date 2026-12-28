/**
 * Equaxis 会话安全脱敏导出模块（/export [md|json|html]）：
 * - 支持 Markdown / JSON / 自包含 HTML 三种格式导出当前会话或指定 JSONL 文件
 * - 导出前强制调用 `#observability` 与 `#protocol/secrets` 对 `sk-` / Bearer / Token / 私钥等凭据脱敏
 * - 兼容 TUI 格式选择浮层（适配 68–80 列）与非 TUI 命令参数导出
 */
import fs from "node:fs";
import path from "node:path";
import { matchesKey } from "@earendil-works/pi-tui";
import { redactWithStats } from "#observability";
import { redactSecretText } from "#protocol/secrets";
import { resolveProjectBucketSubdir } from "#protocol/equaxis-paths";
import { defaultThemeAdapter, truncateAnsiWidth } from "./equaxis-tui-view.mjs";
import { fitOverlayWidth, renderActiveAnchorRow, renderMetricBadge, renderOverlayBox } from "./overlay-frame.mjs";

export const EXPORT_FORMATS = Object.freeze([
  { id: "md", ext: ".md", label: "Markdown (.md)", desc: "人类可读会话文档，适合归档与评审" },
  { id: "json", ext: ".json", label: "结构化 JSON (.json)", desc: "完整脱敏条目快照，适合审计与自动化" },
  { id: "html", ext: ".html", label: "独立网页报告 (.html)", desc: "双色自适应自包含单文件，浏览器即开即看" }
]);

const FORMAT_ALIASES = new Map([
  ["md", "md"],
  ["markdown", "md"],
  ["json", "json"],
  ["html", "html"],
  ["htm", "html"]
]);

const EXTRA_SECRET_PATTERNS = [
  { rule: "short_sk_key", pattern: /\bsk-[A-Za-z0-9_-]{6,}\b/g, replace: () => "[REDACTED]" },
  { rule: "auth_token_header", pattern: /\b(Authorization\s*:\s*(?:Bearer|Token|Basic)\s+)([^\s'"]+)/gi, replace: (_m, p) => `${p}[REDACTED]` },
  { rule: "x_api_key_header", pattern: /\b(x-api-key\s*:\s*)([^\s'"]+)/gi, replace: (_m, p) => `${p}[REDACTED]` }
];

/** 解析 `/export` 命令参数（支持 `/export md`, `/export json out.json`, `/export out.html` 等）。 */
export function parseExportArgs(rawArgs = "") {
  const tokens = String(rawArgs ?? "").trim().split(/\s+/).filter(Boolean);
  let format = null;
  let outputPath = null;
  let jsonSummary = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === "--json-summary") { jsonSummary = true; continue; }
    if ((tok === "--format" || tok === "-f") && tokens[i + 1]) {
      const norm = FORMAT_ALIASES.get(tokens[++i].toLowerCase());
      if (!norm) return { error: `不支持的导出格式: ${tokens[i]}（可选: md | json | html）` };
      format = norm;
      continue;
    }
    if (tok.startsWith("--format=")) {
      const val = tok.slice("--format=".length);
      const norm = FORMAT_ALIASES.get(val.toLowerCase());
      if (!norm) return { error: `不支持的导出格式: ${val}（可选: md | json | html）` };
      format = norm;
      continue;
    }
    if ((tok === "--out" || tok === "-o") && tokens[i + 1]) {
      outputPath = tokens[++i];
      continue;
    }
    const lower = tok.toLowerCase();
    if (!format && FORMAT_ALIASES.has(lower)) {
      format = FORMAT_ALIASES.get(lower);
    } else if (!outputPath && !tok.startsWith("-")) {
      outputPath = tok;
    } else if (tok.startsWith("-")) {
      return { error: `未知参数: ${tok}` };
    }
  }

  if (!format && outputPath) {
    const ext = path.extname(outputPath).toLowerCase().replace(/^\./, "");
    if (FORMAT_ALIASES.has(ext)) format = FORMAT_ALIASES.get(ext);
  }
  return { format, outputPath, jsonSummary, error: null };
}

function scrubExtraSecrets(text, stats) {
  let out = redactSecretText(String(text ?? ""), { mode: "full" });
  for (const item of EXTRA_SECRET_PATTERNS) {
    const re = new RegExp(item.pattern.source, item.pattern.flags);
    out = out.replace(re, (...args) => {
      const match = args[0];
      if (String(match).includes("[REDACTED")) return match;
      stats.total += 1;
      stats.byRule[item.rule] = (stats.byRule[item.rule] ?? 0) + 1;
      return item.replace(...args);
    });
  }
  return out;
}

function deepScrubExtra(value, stats, depth = 0) {
  if (value === null || value === undefined || depth > 12) return value;
  if (typeof value === "string") return scrubExtraSecrets(value, stats);
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => deepScrubExtra(item, stats, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = deepScrubExtra(v, stats, depth + 1);
  return out;
}

/** 对会话数据对象执行全量凭据脱敏并返回 `{ value, stats }`。 */
export function redactSessionData(payload) {
  const base = redactWithStats(payload, { mode: "full" });
  const extraStats = { total: base.stats?.total ?? 0, byRule: { ...(base.stats?.byRule ?? {}) } };
  const value = deepScrubExtra(base.value, extraStats, 0);
  return { value, stats: extraStats };
}

function formatMessageBlocks(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content ? JSON.stringify(content, null, 2) : "";
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && block.text) parts.push(String(block.text));
    else if (block.type === "thinking" && block.thinking) parts.push(`[思考过程]\n${block.thinking}`);
    else if (block.type === "toolCall") parts.push(`[工具调用 ${block.name ?? "tool"}]\n${JSON.stringify(block.arguments ?? {}, null, 2)}`);
    else if (block.type === "image") parts.push(`[图片: ${block.mimeType ?? "image"}]`);
  }
  return parts.join("\n\n");
}

function readEntriesFromJsonlFile(sessionFile) {
  const resolved = path.resolve(sessionFile);
  if (fs.lstatSync(resolved).isSymbolicLink()) {
    throw new Error(`拒绝从符号链接会话文件导出: ${resolved}`);
  }
  const raw = fs.readFileSync(resolved, "utf8").replace(/^\uFEFF/, "");
  let header = null;
  let sessionName = "";
  const entries = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      // catch-ok: 跳过 JSONL 中损坏的单行记录，尽量保全其余可导出内容
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    if (obj.type === "session") { header = obj; continue; }
    if (obj.type === "session_info" && typeof obj.name === "string") sessionName = obj.name.trim();
    entries.push(obj);
  }
  return { header, sessionName, entries };
}

/** 提取待导出会话快照，并标准化为统一消息时间线与脱敏结构。 */
export function extractSessionSnapshot({ sessionManager, sessionFile, cwd = process.cwd() } = {}) {
  let sessionId = "session";
  let sessionCwd = cwd;
  let sessionName = "";
  let createdAt = new Date().toISOString();
  let rawEntries = [];

  if (sessionManager && typeof sessionManager.getEntries === "function") {
    sessionId = sessionManager.getSessionId?.() || sessionId;
    sessionCwd = sessionManager.getCwd?.() || sessionCwd;
    sessionName = sessionManager.getSessionName?.() || "";
    const hdr = sessionManager.getHeader?.();
    if (hdr?.timestamp) createdAt = hdr.timestamp;
    rawEntries = (sessionManager.getBranch?.() ?? sessionManager.getEntries?.() ?? []).slice();
  } else if (sessionFile) {
    const parsed = readEntriesFromJsonlFile(sessionFile);
    sessionId = parsed.header?.id || path.basename(sessionFile, ".jsonl");
    sessionCwd = parsed.header?.cwd || sessionCwd;
    sessionName = parsed.sessionName || "";
    createdAt = parsed.header?.timestamp || createdAt;
    rawEntries = parsed.entries;
  }

  const messages = [];
  for (const entry of rawEntries) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "message" && entry.message) {
      const msg = entry.message;
      const ts = typeof msg.timestamp === "number" ? new Date(msg.timestamp).toISOString() : (entry.timestamp ?? "");
      messages.push({
        id: entry.id ?? null,
        role: String(msg.role ?? "unknown"),
        timestamp: ts,
        toolName: msg.toolName ?? undefined,
        isError: msg.isError ?? undefined,
        text: formatMessageBlocks(msg.content)
      });
    } else if (entry.type === "compaction" || entry.type === "branch_summary") {
      messages.push({
        id: entry.id ?? null,
        role: entry.type,
        timestamp: entry.timestamp ?? "",
        text: String(entry.summary ?? "")
      });
    } else if (entry.type === "custom_message" && entry.display !== false) {
      messages.push({
        id: entry.id ?? null,
        role: `custom:${entry.customType ?? "note"}`,
        timestamp: entry.timestamp ?? "",
        text: formatMessageBlocks(entry.content)
      });
    }
  }

  const rawSnapshot = {
    session: {
      id: sessionId,
      name: sessionName || `Session ${String(sessionId).slice(0, 8)}`,
      cwd: sessionCwd,
      createdAt
    },
    messages,
    entries: rawEntries
  };

  const { value: redactedSnapshot, stats } = redactSessionData(rawSnapshot);
  return {
    ...redactedSnapshot,
    redacted: true,
    redactionCount: stats.total,
    redactionsByRule: stats.byRule
  };
}

/** 渲染已脱敏会话为 Markdown 文本。 */
export function renderSessionMarkdown(snapshot, exportedAt = new Date().toISOString()) {
  const s = snapshot.session ?? {};
  const lines = [
    `# Equaxis 会话导出：${s.name ?? s.id ?? "Session"}`,
    "",
    `- **会话 ID**: \`${s.id ?? ""}\``,
    `- **工作区**: \`${s.cwd ?? ""}\``,
    `- **创建时间**: ${s.createdAt ?? ""}`,
    `- **导出时间**: ${exportedAt}`,
    `- **消息条数**: ${snapshot.messages?.length ?? 0}`,
    `- **安全脱敏**: 已强制脱敏 ${snapshot.redactionCount ?? 0} 处敏感凭据`,
    "",
    "---",
    ""
  ];
  for (const msg of snapshot.messages ?? []) {
    const roleMap = { user: "User", assistant: "Assistant", toolResult: `Tool Result (${msg.toolName ?? "tool"})`, bashExecution: "Bash" };
    const label = roleMap[msg.role] ?? msg.role;
    const ts = msg.timestamp ? ` · ${msg.timestamp}` : "";
    lines.push(`## ${label}${ts}`, "", String(msg.text || "(空)"), "");
  }
  return lines.join("\n");
}

/** 渲染已脱敏会话为结构化 JSON 文本。 */
export function renderSessionJson(snapshot, exportedAt = new Date().toISOString()) {
  return `${JSON.stringify({
    schemaVersion: 1,
    exportedAt,
    redacted: true,
    redactionCount: snapshot.redactionCount ?? 0,
    redactionsByRule: snapshot.redactionsByRule ?? {},
    session: snapshot.session,
    messages: snapshot.messages,
    entries: snapshot.entries
  }, null, 2)}\n`;
}

function escapeHtml(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** 渲染已脱敏会话为自包含响应式 HTML 报告（全量转义防 XSS）。 */
export function renderSessionHtml(snapshot, exportedAt = new Date().toISOString()) {
  const s = snapshot.session ?? {};
  const cards = (snapshot.messages ?? []).map((msg) => {
    const role = escapeHtml(msg.role);
    const ts = msg.timestamp ? `<span class="ts">${escapeHtml(msg.timestamp)}</span>` : "";
    const tool = msg.toolName ? `<span class="badge">${escapeHtml(msg.toolName)}</span>` : "";
    return `<article class="msg msg-${role.replace(/[^a-zA-Z0-9_-]/g, "")}"><header><strong>${role}</strong>${tool}${ts}</header><pre>${escapeHtml(msg.text || "(空)")}</pre></article>`;
  }).join("\n");
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Equaxis Session Export - ${escapeHtml(s.name ?? s.id ?? "Session")}</title>
<style>
  :root { --bg:#181c1c; --card:#212526; --fg:#e3e7e7; --muted:#9ca5a6; --accent:#7bd1be; --border:#2d3334; }
  @media (prefers-color-scheme: light) { :root { --bg:#f7f5ef; --card:#fcfbf8; --fg:#1f1d19; --muted:#524e48; --accent:#9d4219; --border:#dfd9cc; } }
  body { margin:0; padding:24px; background:var(--bg); color:var(--fg); font:14px/1.6 system-ui,-apple-system,sans-serif; }
  main { max-width:920px; margin:0 auto; }
  .meta,.msg { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:16px; margin-bottom:14px; }
  .meta h1 { margin:0 0 8px; font-size:18px; color:var(--accent); }
  .grid { display:flex; flex-wrap:wrap; gap:12px; color:var(--muted); font-size:12px; }
  .msg header { display:flex; gap:10px; align-items:center; margin-bottom:8px; color:var(--accent); }
  .ts,.badge { font-size:12px; color:var(--muted); }
  pre { margin:0; white-space:pre-wrap; word-break:break-word; font-family:ui-monospace,Consolas,monospace; font-size:13px; }
</style>
</head>
<body>
<main>
  <section class="meta">
    <h1>Equaxis 会话导出：${escapeHtml(s.name ?? s.id ?? "Session")}</h1>
    <div class="grid">
      <span>ID: ${escapeHtml(s.id ?? "")}</span>
      <span>工作区: ${escapeHtml(s.cwd ?? "")}</span>
      <span>导出时间: ${escapeHtml(exportedAt)}</span>
      <span>消息数: ${snapshot.messages?.length ?? 0}</span>
      <span>已脱敏凭据: ${snapshot.redactionCount ?? 0} 处</span>
    </div>
  </section>
  ${cards || '<p class="meta">当前会话暂无可导出消息。</p>'}
</main>
</body>
</html>\n`;
}

/**
 * 脱敏并写入导出文件（支持 `md` / `json` / `html`）。
 */
export function exportSession({
  sessionManager,
  sessionFile,
  cwd = process.cwd(),
  format = "md",
  outputPath,
  now = () => new Date()
} = {}) {
  const normFormat = FORMAT_ALIASES.get(String(format || "md").toLowerCase());
  if (!normFormat) throw new Error(`不支持的导出格式: ${format}`);

  const snapshot = extractSessionSnapshot({ sessionManager, sessionFile, cwd });
  const exportedAt = now().toISOString();
  const content = normFormat === "json"
    ? renderSessionJson(snapshot, exportedAt)
    : normFormat === "html"
      ? renderSessionHtml(snapshot, exportedAt)
      : renderSessionMarkdown(snapshot, exportedAt);

  const safeId = String(snapshot.session?.id ?? "session").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 16) || "session";
  const stamp = exportedAt.replace(/[:.]/g, "-").slice(0, 19);
  const ext = `.${normFormat}`;
  const resolvedCwd = path.resolve(cwd);
  const targetPath = outputPath
    ? (path.isAbsolute(outputPath) ? path.resolve(outputPath) : path.resolve(resolvedCwd, outputPath))
    : path.join(resolveProjectBucketSubdir(resolvedCwd, "exports"), `session-${safeId}-${stamp}${ext}`);

  if (targetPath.includes("\0")) throw new Error("导出路径包含非法 NUL 字节");
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, content, "utf8");

  return {
    ok: true,
    format: normFormat,
    filePath: targetPath,
    bytes: Buffer.byteLength(content, "utf8"),
    messageCount: snapshot.messages?.length ?? 0,
    redactionCount: snapshot.redactionCount ?? 0,
    redactionsByRule: snapshot.redactionsByRule ?? {},
    content
  };
}

/** 纯函数渲染 `/export` 格式选择圆角浮层（兼容 68–80 列）。 */
export function renderExportOverlayLines({
  selectedIndex = 0,
  messageCount = 0,
  redactionCount = 0,
  feedback = null,
  width = 72,
  theme
} = {}) {
  const t = defaultThemeAdapter(theme);
  const safeWidth = Math.max(16, Math.floor(width));
  const innerWidth = Math.max(1, safeWidth - 4);
  const bodyLines = [
    fitOverlayWidth(
      [
        renderMetricBadge("消息", messageCount, "accent", t),
        renderMetricBadge("预检敏感脱敏", `${redactionCount} 处`, redactionCount > 0 ? "warning" : "success", t)
      ].join(t.fg("dim", " · ")),
      innerWidth
    ),
    fitOverlayWidth(t.fg("dim", "导出前将自动对 sk- / Bearer / Token / 私钥等凭据执行不可逆脱敏"), innerWidth),
    fitOverlayWidth(t.fg("borderMuted", "─".repeat(innerWidth)), innerWidth)
  ];
  EXPORT_FORMATS.forEach((fmt, idx) => {
    bodyLines.push(
      renderActiveAnchorRow({
        text: `${t.bold(fmt.label)} ${t.fg("dim", truncateAnsiWidth(fmt.desc, Math.max(8, innerWidth - 28)))}`,
        rightText: t.fg("accent", `/export ${fmt.id}`),
        selected: idx === selectedIndex,
        width: innerWidth,
        theme: t
      })
    );
  });
  if (feedback) {
    bodyLines.push(fitOverlayWidth(truncateAnsiWidth(t.fg(feedback.tone ?? "muted", feedback.text), innerWidth), innerWidth));
  }
  return renderOverlayBox({
    width: safeWidth,
    title: "Equaxis 安全会话导出",
    subtitle: "/export",
    badge: t.fg("success", "已启用脱敏"),
    bodyLines,
    footerHint: "↑↓ 选择格式 · Enter 立即导出 · Esc/Q 关闭",
    theme: t
  }).map((line) => truncateAnsiWidth(line, safeWidth));
}

/** 打开 TUI 格式选择导出浮层。 */
export async function openSessionExportOverlay(ctx, options = {}) {
  if (!ctx?.hasUI || typeof ctx.ui?.custom !== "function") return undefined;
  const cwd = options.cwd ?? ctx.cwd ?? process.cwd();
  const preview = extractSessionSnapshot({ sessionManager: ctx.sessionManager, cwd });
  const chosenFormat = await ctx.ui.custom(
    (tui, theme, kb, done) => {
      let cursor = 0;
      const move = (d) => { cursor = (cursor + d + EXPORT_FORMATS.length) % EXPORT_FORMATS.length; tui.requestRender(); };
      return {
        invalidate() {},
        handleInput(data) {
          if (kb?.matches?.(data, "tui.select.cancel") || matchesKey(data, "escape") || data === "q" || data === "Q") { done(undefined); return; }
          if (kb?.matches?.(data, "tui.select.up") || data === "k") { move(-1); return; }
          if (kb?.matches?.(data, "tui.select.down") || data === "j") { move(1); return; }
          if (kb?.matches?.(data, "tui.select.confirm") || matchesKey(data, "enter")) { done(EXPORT_FORMATS[cursor]?.id); return; }
        },
        render: (width) =>
          renderExportOverlayLines({
            selectedIndex: cursor,
            messageCount: preview.messages?.length ?? 0,
            redactionCount: preview.redactionCount ?? 0,
            width: Math.min(width, 76),
            theme: ctx.ui.theme ?? theme
          })
      };
    },
    { overlay: true, overlayOptions: { anchor: "center", width: 76, maxHeight: "80%" } }
  );
  if (!chosenFormat) return undefined;
  try {
    const res = exportSession({ sessionManager: ctx.sessionManager, cwd, format: chosenFormat });
    ctx.ui.notify(`已脱敏导出 (${res.format.toUpperCase()}): ${res.filePath}（${res.messageCount} 条消息，脱敏 ${res.redactionCount} 处凭据）`, "info");
    return res;
  } catch (err) {
    ctx.ui.notify(`导出失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    return undefined;
  }
}

/** `/export` 统一命令入口（支持 `/export [md|json|html]` 与无参浮层/非 TUI 回退）。 */
export async function handleExportCommand(rawArgs, ctx, options = {}) {
  const parsed = parseExportArgs(rawArgs);
  if (parsed.error) {
    ctx?.ui?.notify?.(parsed.error, "error");
    return null;
  }
  const cwd = options.cwd ?? ctx?.cwd ?? process.cwd();
  if (!parsed.format && !parsed.outputPath && ctx?.mode === "tui" && ctx?.hasUI && typeof ctx.ui?.custom === "function") {
    return await openSessionExportOverlay(ctx, { ...options, cwd });
  }
  const format = parsed.format ?? "md";
  try {
    const res = exportSession({
      sessionManager: ctx?.sessionManager,
      sessionFile: options.sessionFile,
      cwd,
      format,
      outputPath: parsed.outputPath ?? options.outputPath
    });
    const msg = parsed.jsonSummary
      ? JSON.stringify({ ok: res.ok, format: res.format, filePath: res.filePath, messageCount: res.messageCount, redactionCount: res.redactionCount }, null, 2)
      : `已脱敏导出 (${res.format.toUpperCase()}): ${res.filePath}（${res.messageCount} 条消息，脱敏 ${res.redactionCount} 处凭据）`;
    ctx?.ui?.notify?.(msg, "info");
    return res;
  } catch (err) {
    ctx?.ui?.notify?.(`导出失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    return null;
  }
}
