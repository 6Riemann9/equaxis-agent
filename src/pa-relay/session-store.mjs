import fs from "node:fs";
import path from "node:path";
import { resolveEquaxisAgentDir, resolveUserHomeDir } from "#protocol/equaxis-paths";
import { isSameOrInside } from "#protocol/path-safety";
import { redactSecretText } from "#protocol/secrets";
import { createVerificationProjection, isReviewMessage } from "#protocol/verification";
import { MAX_PA_FRAME_BYTES, truncateUtf8ToByteLimit } from "./protocol.mjs";

const MAX_ITEM_TEXT_BYTES = 16 * 1024;
const EQUAXIS_PAIRED_TAG_RE = /<(equaxis_[a-z0-9_]+)\b[^>]*>[\s\S]*?<\/\1>[ \t]*(?:\r?\n)*/gi;
const EQUAXIS_STRAY_TAG_RE = /<\/?equaxis_[a-z0-9_]+\b[^>]*>/gi;
const ATTACHED_FOLDER_RE = /<attached_folder\s+path="([^"]*)"\s*\/>[ \t]*(?:\r?\n)*/gi;
const ATTACHED_FILE_SELF_RE = /<attached_file\s+[^>]*?\/>[ \t]*(?:\r?\n)*/gi;
const ATTACHED_FILE_PAIRED_RE = /<attached_file\s+[^>]*>[\s\S]*?<\/attached_file>[ \t]*(?:\r?\n)*/gi;
const ANSI_ESCAPE_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]|\x1B\][^\x07]*(?:\x07|\x1B\\)|\x1B[@-Z\\-_]/g;
const PLACEHOLDER_HEX_ID_RE = /^Session [0-9a-f]{8}$/i;
const PLACEHOLDER_BRANCH_RE = /^Session \([^)]+\)$/;

function stripWinExtendedPrefix(p) {
  const str = String(p ?? "");
  if (str.slice(0, 8).toLowerCase() === "\\\\?\\unc\\") return `\\\\${str.slice(8)}`;
  if (str.startsWith("\\\\?\\")) return str.slice(4);
  return str;
}

function sameFsPath(a, b) {
  const pa = path.resolve(stripWinExtendedPrefix(a));
  const pb = path.resolve(stripWinExtendedPrefix(b));
  return process.platform === "win32" ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

function resolveNearestReal(targetPath) {
  const resolved = path.resolve(stripWinExtendedPrefix(targetPath));
  const trailing = [];
  let probe = resolved;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) return resolved;
    trailing.unshift(path.basename(probe));
    probe = parent;
  }
  try {
    const realBase = stripWinExtendedPrefix(fs.realpathSync.native(probe));
    return trailing.length > 0 ? path.join(realBase, ...trailing) : realBase;
  } catch {
    // catch-ok: 探测最深有效祖先真实路径失败时回退到绝对路径
    return resolved;
  }
}

/**
 * 解析当前环境授权访问的会话根目录列表：
 * 主路径为 `<equaxisAgentDir>/sessions`，未显式覆盖环境变量时兼容只读 `~/.pi/agent/sessions`。
 */
export function resolveAuthorizedSessionRoots(env = process.env) {
  const primary = resolveNearestReal(path.join(resolveEquaxisAgentDir(undefined, env), "sessions"));
  const roots = [primary];
  const hasExplicitOverride = Boolean(
    (typeof env?.EQUAXIS_AGENT_DIR === "string" && env.EQUAXIS_AGENT_DIR.trim()) ||
      (typeof env?.PI_CODING_AGENT_DIR === "string" && env.PI_CODING_AGENT_DIR.trim())
  );
  if (!hasExplicitOverride) {
    const legacy = resolveNearestReal(
      path.join(resolveUserHomeDir(undefined, env), ".pi", "agent", "sessions")
    );
    if (!roots.some((root) => sameFsPath(root, legacy))) {
      roots.push(legacy);
    }
  }
  return roots;
}

/**
 * 强校验目标会话文件确实存在、为 `.jsonl` 普通文件且真实路径位于授权会话根目录内。
 */
export function assertSafeSessionFile(filePath, env = process.env) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new Error("sessionFile is required");
  }
  if (filePath.includes("\0") || /[\r\n]/.test(filePath)) {
    throw new Error("Refusing sessionFile containing control characters");
  }
  const resolved = path.resolve(stripWinExtendedPrefix(filePath.trim()));
  if (path.extname(resolved).toLowerCase() !== ".jsonl") {
    throw new Error(`Refusing non-jsonl sessionFile: ${filePath}`);
  }
  let realPath;
  try {
    realPath = stripWinExtendedPrefix(fs.realpathSync.native(resolved));
  } catch (err) {
    throw new Error(
      `Session file does not exist or cannot be resolved: ${filePath} (${err instanceof Error ? err.message : String(err)})`
    );
  }
  if (path.extname(realPath).toLowerCase() !== ".jsonl") {
    throw new Error(`Refusing symlinked non-jsonl sessionFile: ${filePath}`);
  }
  let st;
  try {
    st = fs.statSync(realPath);
  } catch (err) {
    throw new Error(
      `Session file cannot be accessed: ${filePath} (${err instanceof Error ? err.message : String(err)})`
    );
  }
  if (!st.isFile()) {
    throw new Error(`Session file target is not a regular file: ${filePath}`);
  }
  const roots = resolveAuthorizedSessionRoots(env);
  if (!roots.some((root) => isSameOrInside(root, realPath))) {
    throw new Error(`Refusing to access session outside authorized Equaxis storage: ${filePath}`);
  }
  return realPath;
}

/** 按 Pi SessionManager 约定将 cwd 编码为 `--<resolved>--` 目录名 */
export function encodeSessionDirName(cwd) {
  const resolved = path.resolve(stripWinExtendedPrefix(String(cwd || process.cwd())));
  return `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

function stripEquaxisControlBlocks(raw) {
  if (typeof raw !== "string" || !raw) return "";
  let text = raw
    .replace(ATTACHED_FOLDER_RE, " ")
    .replace(ATTACHED_FILE_SELF_RE, " ")
    .replace(ATTACHED_FILE_PAIRED_RE, " ");
  let stripped = false;
  while (true) {
    EQUAXIS_PAIRED_TAG_RE.lastIndex = 0;
    const next = text.replace(EQUAXIS_PAIRED_TAG_RE, () => {
      stripped = true;
      return " ";
    });
    if (next === text) break;
    text = next;
  }
  if (EQUAXIS_STRAY_TAG_RE.test(text)) {
    stripped = true;
    EQUAXIS_STRAY_TAG_RE.lastIndex = 0;
    text = text.replace(EQUAXIS_STRAY_TAG_RE, " ");
  }
  if (stripped) {
    text = text.replace(/^\s*User request:\s*/i, "");
  }
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized === "(no messages)" ? "" : normalized;
}

function parsePersistedUserText(raw) {
  if (typeof raw !== "string" || !raw) return "";
  let text = raw
    .replace(ATTACHED_FOLDER_RE, "")
    .replace(ATTACHED_FILE_SELF_RE, "")
    .replace(ATTACHED_FILE_PAIRED_RE, "");
  let stripped = false;
  while (true) {
    EQUAXIS_PAIRED_TAG_RE.lastIndex = 0;
    const next = text.replace(EQUAXIS_PAIRED_TAG_RE, (_full, tag, ...rest) => {
      if (String(tag).toLowerCase() === "equaxis_quote") {
        return "";
      }
      stripped = true;
      return "";
    });
    if (next === text) break;
    text = next;
  }
  if (stripped) {
    text = text.replace(/^\s*User request:[ \t]*(?:\r?\n)*/i, "");
  }
  const trimmed = text.trim();
  return trimmed === "(no messages)" ? "" : trimmed;
}

function redactPreview(raw) {
  if (!raw) return "";
  const clean = String(raw)
    .replace(ANSI_ESCAPE_RE, "")
    .replace(/\b(Bearer\s+)[a-z0-9._~+/-]+=*/gi, "$1•••")
    .replace(/((?:\b|_)api[-_ ]?key["']?\s*[:=：]\s*["']?)[a-z0-9._~+/-]+=*/gi, "$1•••")
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[a-z0-9_-]*/gi, "•••");
  return redactSecretText(clean, { mode: "full" }).replace(/\[REDACTED\]/g, "•••");
}

function isPlaceholderName(name, sessionId) {
  if (typeof name !== "string") return true;
  const trimmed = name.trim();
  if (!trimmed || trimmed === "(no messages)") return true;
  if (typeof sessionId === "string" && sessionId.trim()) {
    const cleanId = sessionId.trim();
    if (trimmed === `Session ${cleanId.slice(0, 8)}` || trimmed === `Session ${cleanId}`) return true;
  }
  return PLACEHOLDER_HEX_ID_RE.test(trimmed) || PLACEHOLDER_BRANCH_RE.test(trimmed);
}

function extractTextFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      block && typeof block === "object" && block.type === "text" ? String(block.text ?? "") : ""
    )
    .filter(Boolean)
    .join("\n");
}

function extractThinkingFromContent(content) {
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      block && typeof block === "object" && block.type === "thinking"
        ? String(block.thinking ?? "")
        : ""
    )
    .filter(Boolean)
    .join("\n\n");
}

function summarizeToolArgs(args) {
  if (!args || typeof args !== "object") return "";
  if (typeof args.path === "string") return args.path;
  if (typeof args.filePath === "string") return args.filePath;
  if (typeof args.command === "string") return args.command.slice(0, 120);
  if (typeof args.query === "string") return args.query.slice(0, 100);
  if (typeof args.url === "string") return args.url.slice(0, 120);
  try {
    return JSON.stringify(args).slice(0, 140);
  } catch {
    // catch-ok: 工具参数无法序列化时返回空摘要
    return "";
  }
}

function extractToolFilePath(args) {
  if (!args || typeof args !== "object") return undefined;
  for (const key of ["path", "filePath", "file_path", "targetPath"]) {
    if (typeof args[key] === "string" && args[key].trim()) return args[key].trim();
  }
  return undefined;
}

function countDiffLines(diffText) {
  if (!diffText || typeof diffText !== "string") return { added: 0, removed: 0 };
  let added = 0;
  let removed = 0;
  for (const line of diffText.split(/\r?\n/)) {
    if (!line || line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@")) continue;
    if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) removed += 1;
  }
  return { added, removed };
}

function extractWriteAddedLines(toolName, args) {
  if (!/^(?:write|write_file|create_file)$/i.test(String(toolName ?? ""))) return undefined;
  if (!args || typeof args !== "object" || typeof args.content !== "string") return undefined;
  return args.content.length === 0 ? 0 : args.content.split(/\r?\n/).length;
}

function parseEntryTimestampMs(entry, msg) {
  const msgTs = msg?.timestamp;
  if (typeof msgTs === "number" && Number.isFinite(msgTs)) return msgTs;
  if (typeof msgTs === "string" && msgTs.trim()) {
    const parsed = Date.parse(msgTs);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof entry?.timestamp === "string" && entry.timestamp.trim()) {
    const parsed = Date.parse(entry.timestamp);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function parseJsonlRecords(rawContent) {
  const lines = rawContent.split(/\r?\n/);
  let header = null;
  const entries = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // catch-ok: 跳过末尾未落盘完整或损坏的 JSONL 行
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    if (!header) {
      if (parsed.type !== "session" || typeof parsed.id !== "string" || !parsed.id) {
        throw new Error("Invalid session JSONL: missing session header");
      }
      header = parsed;
      continue;
    }
    if (parsed.type === "session") continue;
    entries.push(parsed);
  }
  if (!header) {
    throw new Error("Invalid session JSONL: missing session header");
  }
  return { header, entries };
}

/**
 * 读取指定安全会话文件中的 header `id`（用于无 sessionId 恢复会话时对齐会话标识）。
 */
export function readSessionHeaderId(sessionFile, env = process.env) {
  const safeFile = assertSafeSessionFile(sessionFile, env);
  const content = fs.readFileSync(safeFile, "utf8");
  const { header } = parseJsonlRecords(content);
  return header.id;
}

function summarizeSessionFile(safeFile, targetCwd) {
  let stat;
  let content;
  try {
    stat = fs.statSync(safeFile);
    content = fs.readFileSync(safeFile, "utf8");
  } catch {
    // catch-ok: 并发删除或不可读的会话文件在列表枚举中安全跳过
    return null;
  }
  let parsed;
  try {
    parsed = parseJsonlRecords(content);
  } catch {
    // catch-ok: 损坏或缺少合法 header 的会话文件在列表枚举中安全跳过
    return null;
  }

  const { header, entries } = parsed;
  const sessionCwd = typeof header.cwd === "string" && header.cwd.trim() ? header.cwd.trim() : targetCwd || "";
  if (targetCwd && sessionCwd && !sameFsPath(sessionCwd, targetCwd)) {
    return null;
  }

  let explicitName = "";
  let firstUserText = "";
  let lastPreviewText = "";
  let modelLabel;
  let messageCount = 0;
  let lastActivityMs = 0;

  for (const entry of entries) {
    if (entry.type === "session_info") {
      explicitName = typeof entry.name === "string" ? entry.name.trim() : "";
      continue;
    }
    if (entry.type === "model_change" && entry.provider && entry.modelId) {
      modelLabel = `${entry.provider}/${entry.modelId}`;
      continue;
    }
    if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") {
      continue;
    }
    const msg = entry.message;
    const role = String(msg.role ?? "");
    if (role === "user" || role === "assistant" || role === "bashExecution") {
      messageCount += 1;
    }
    const ts = parseEntryTimestampMs(entry, msg);
    if (ts > lastActivityMs) lastActivityMs = ts;

    if (role === "user") {
      const clean = stripEquaxisControlBlocks(extractTextFromContent(msg.content));
      if (clean) {
        if (!firstUserText) firstUserText = clean;
        lastPreviewText = clean;
      }
    } else if (role === "assistant") {
      if (msg.provider && msg.model) {
        modelLabel = `${msg.provider}/${msg.model}`;
      }
      const clean = stripEquaxisControlBlocks(extractTextFromContent(msg.content));
      if (clean) lastPreviewText = clean;
    }
  }

  const headerMs = typeof header.timestamp === "string" ? Date.parse(header.timestamp) : NaN;
  const updatedMs =
    lastActivityMs > 0
      ? lastActivityMs
      : Number.isFinite(headerMs) && headerMs > 0
        ? headerMs
        : stat.mtimeMs;
  const updatedAt = new Date(updatedMs).toISOString();

  const rawTitle = !isPlaceholderName(explicitName, header.id)
    ? explicitName
    : firstUserText || `Session ${header.id.slice(0, 8)}`;
  const title = redactPreview(rawTitle).slice(0, 80) || `Session ${header.id.slice(0, 8)}`;
  const preview = redactPreview(lastPreviewText || firstUserText || "").slice(0, 160);

  return {
    sessionId: header.id,
    sessionFile: safeFile,
    cwd: sessionCwd,
    title,
    preview,
    messageCount,
    updatedAt,
    ...(modelLabel ? { modelLabel } : {})
  };
}

function collectSessionDirectories(roots, cwd) {
  const dirs = [];
  const seen = new Set();
  const pushDir = (dirPath) => {
    const norm = process.platform === "win32" ? path.resolve(dirPath).toLowerCase() : path.resolve(dirPath);
    if (seen.has(norm)) return;
    seen.add(norm);
    dirs.push(dirPath);
  };

  if (cwd) {
    const resolved = path.resolve(stripWinExtendedPrefix(cwd));
    const candidates = new Set([encodeSessionDirName(resolved)]);
    if (fs.existsSync(resolved)) {
      try {
        candidates.add(encodeSessionDirName(fs.realpathSync.native(resolved)));
      } catch {
        // catch-ok: realpath 解析失败时保留词法编码目录名
      }
    }
    const candidateLowers = new Set([...candidates].map((c) => c.toLowerCase()));
    for (const rootDir of roots) {
      if (!fs.existsSync(rootDir)) continue;
      let entries = [];
      try {
        entries = fs.readdirSync(rootDir, { withFileTypes: true });
      } catch {
        // catch-ok: 不可读的会话根目录跳过
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const matched =
          process.platform === "win32"
            ? candidateLowers.has(entry.name.toLowerCase())
            : candidates.has(entry.name);
        if (matched) pushDir(path.join(rootDir, entry.name));
      }
    }
    return dirs;
  }

  for (const rootDir of roots) {
    if (!fs.existsSync(rootDir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {
      // catch-ok: 不可读的会话根目录跳过
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      pushDir(path.join(rootDir, entry.name));
    }
  }
  return dirs;
}

/**
 * 枚举授权会话根目录中落盘的历史 `.jsonl` 会话（支持 cwd 过滤、关键词搜索与分页）。
 */
export function listDiskSessions({ cwd, limit = 30, offset = 0, query, env = process.env } = {}) {
  const roots = resolveAuthorizedSessionRoots(env);
  const targetCwd = typeof cwd === "string" && cwd.trim() ? path.resolve(stripWinExtendedPrefix(cwd.trim())) : "";
  const dirs = collectSessionDirectories(roots, targetCwd);

  const bySessionId = new Map();
  for (const dir of dirs) {
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((name) => name.toLowerCase().endsWith(".jsonl"));
    } catch {
      // catch-ok: 单个项目会话子目录不可读时不阻断其余目录扫描
      continue;
    }
    for (const name of files) {
      const candidate = path.join(dir, name);
      let safeFile;
      try {
        safeFile = assertSafeSessionFile(candidate, env);
      } catch {
        // catch-ok: 忽略越界符号链接或非普通文件
        continue;
      }
      const summary = summarizeSessionFile(safeFile, targetCwd);
      if (!summary) continue;
      const existing = bySessionId.get(summary.sessionId);
      if (!existing || Date.parse(summary.updatedAt) > Date.parse(existing.updatedAt)) {
        bySessionId.set(summary.sessionId, summary);
      }
    }
  }

  let list = [...bySessionId.values()];
  const needle = typeof query === "string" ? query.trim().toLowerCase() : "";
  if (needle) {
    list = list.filter((item) =>
      [item.sessionId, item.title, item.preview, item.cwd]
        .filter(Boolean)
        .some((field) => String(field).toLowerCase().includes(needle))
    );
  }

  list.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const total = list.length;
  const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
  const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 30)));
  return {
    sessions: list.slice(safeOffset, safeOffset + safeLimit),
    total
  };
}

function buildActiveBranchEntries(header, rawEntries) {
  const version = Number(header?.version ?? 1);
  const normalized = [];
  let prevId = null;
  for (let i = 0; i < rawEntries.length; i += 1) {
    const entry = { ...rawEntries[i] };
    if (version < 2 || typeof entry.id !== "string" || !entry.id) {
      entry.id = entry.id || `v1_${i}`;
      if (entry.parentId === undefined) entry.parentId = prevId;
    }
    prevId = entry.id;
    normalized.push(entry);
  }

  const byId = new Map();
  let leafId = null;
  for (const entry of normalized) {
    byId.set(entry.id, entry);
    leafId = entry.id;
  }
  if (!leafId) return [];

  const branch = [];
  const visited = new Set();
  let cur = byId.get(leafId);
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id);
    branch.push(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  branch.reverse();
  return branch;
}

function extractContextEntriesFromBranch(branch) {
  let latestCompactionIdx = -1;
  for (let i = 0; i < branch.length; i += 1) {
    if (branch[i].type === "compaction") latestCompactionIdx = i;
  }
  if (latestCompactionIdx < 0) return branch;
  const compaction = branch[latestCompactionIdx];
  const kept = [compaction];
  let foundFirstKept = false;
  for (let i = 0; i < latestCompactionIdx; i += 1) {
    const entry = branch[i];
    if (entry.id === compaction.firstKeptEntryId) foundFirstKept = true;
    if (foundFirstKept && !(entry.type === "message" && entry.message?.role === "system")) {
      kept.push(entry);
    }
  }
  for (let i = latestCompactionIdx + 1; i < branch.length; i += 1) {
    kept.push(branch[i]);
  }
  return kept;
}

function applyContextEdit(msg, edit) {
  if (!edit) return msg;
  if (edit.replacement === null) return null;
  const rep = edit.replacement;
  if (!rep || typeof rep !== "object") return msg;
  if (msg.role === "user" || msg.role === "assistant" || msg.role === "toolResult" || msg.role === "custom") {
    const content =
      (msg.role === "assistant" || msg.role === "toolResult") && typeof rep.content === "string"
        ? [{ type: "text", text: rep.content }]
        : rep.content;
    return { ...msg, content };
  }
  return msg;
}

function projectEntriesToChatMessages(contextEntries) {
  const edits = new Map();
  for (const entry of contextEntries) {
    if (entry.type === "context_edit" && entry.targetId) {
      edits.set(entry.targetId, entry);
    }
  }

  const messages = [];
  const reviews = createVerificationProjection();
  const checkTools = new Set();
  const toolByCallId = new Map();
  const toolAbortedOwner = new Map();

  const addVerification = (item) => {
    if (!item) return;
    messages.push({
      id: `hist_${item.entryId}`,
      role: "system",
      text: redactSecretText(item.text, { mode: "full" }),
      timestamp: Number(item.at) || 0
    });
  };

  for (let idx = 0; idx < contextEntries.length; idx += 1) {
    const entry = contextEntries[idx];
    const edit = edits.get(entry.id);
    if (edit?.replacement === null) continue;

    if (entry.type === "compaction") {
      // 仅保留最新 compaction，避免历史保留区内嵌旧 compaction 重复显示
      const isLatest = contextEntries[0]?.id === entry.id;
      if (!isLatest) continue;
      const ts = parseEntryTimestampMs(entry, null);
      messages.push({
        id: entry.id ? `hist_${entry.id}` : `hist_${idx}_${ts}`,
        role: "system",
        text: redactSecretText(
          `[Context Compacted (${Number(entry.tokensBefore ?? 0)} tokens)]\n${String(entry.summary ?? "")}`,
          { mode: "full" }
        ),
        timestamp: ts
      });
      continue;
    }

    if (entry.type === "branch_summary" && entry.summary) {
      const ts = parseEntryTimestampMs(entry, null);
      messages.push({
        id: entry.id ? `hist_${entry.id}` : `hist_${idx}_${ts}`,
        role: "system",
        text: redactSecretText(`[Branch Summary]\n${String(entry.summary ?? "")}`, { mode: "full" }),
        timestamp: ts
      });
      continue;
    }

    if (entry.type === "custom_message" && entry.display !== false) {
      const ts = parseEntryTimestampMs(entry, null);
      const customMsg = applyContextEdit(
        {
          role: "custom",
          customType: entry.customType,
          content: entry.content ?? [],
          display: entry.display,
          details: entry.details
        },
        edit
      );
      if (!customMsg) continue;
      if (isReviewMessage(customMsg)) {
        addVerification(reviews.accept(customMsg, entry.id ?? String(idx), ts));
        continue;
      }
      const text = redactSecretText(extractTextFromContent(customMsg.content), { mode: "full" });
      if (text) {
        messages.push({
          id: entry.id ? `hist_${entry.id}` : `hist_${idx}_${ts}`,
          role: "system",
          text,
          timestamp: ts
        });
      }
      continue;
    }

    if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") continue;
    const msg = applyContextEdit(entry.message, edit);
    if (!msg) continue;

    const role = String(msg.role ?? "");
    const timestamp = parseEntryTimestampMs(entry, msg);
    const id = entry.id ? `hist_${entry.id}` : `hist_${idx}_${timestamp}`;

    if (role === "user") {
      addVerification(reviews.flush());
      const rawText = extractTextFromContent(msg.content);
      const text = redactSecretText(parsePersistedUserText(rawText), { mode: "full" });
      messages.push({ id, role: "user", text, timestamp });
      continue;
    }

    if (role === "assistant") {
      const contentArr = Array.isArray(msg.content) ? msg.content : [];
      const text = redactSecretText(reviews.redactCheckText(extractTextFromContent(contentArr)), {
        mode: "full"
      });
      const thinking = redactSecretText(reviews.redactCheckText(extractThinkingFromContent(contentArr)), {
        mode: "full"
      });
      const stopReason = String(msg.stopReason ?? "");
      const isAborted = stopReason === "aborted";
      const tools = [];

      for (const block of contentArr) {
        if (!block || typeof block !== "object" || block.type !== "toolCall") continue;
        const toolName = String(block.name ?? "tool");
        const isCheck = reviews.isCheckTool(toolName, block.arguments);
        const filePath = isCheck ? undefined : extractToolFilePath(block.arguments);
        const writeAdded = isCheck ? undefined : extractWriteAddedLines(toolName, block.arguments);
        const card = {
          id: String(block.id ?? `tool_${idx}_${tools.length}`),
          name: toolName,
          argsSummary: isCheck
            ? "test-catalog"
            : redactSecretText(summarizeToolArgs(block.arguments), { mode: "full" }),
          status: isAborted ? "aborted" : "done",
          ...(filePath ? { filePath } : {}),
          ...(writeAdded !== undefined ? { diffAdded: writeAdded } : {})
        };
        tools.push(card);
        if (isCheck) checkTools.add(card.id);
        toolByCallId.set(card.id, card);
        toolAbortedOwner.set(card.id, isAborted);
      }

      if (isAborted && !text && !thinking && tools.length === 0) continue;

      const modelLabel = msg.provider && msg.model ? `${msg.provider}/${msg.model}` : undefined;
      const rawErr = msg.errorMessage ? reviews.redactCheckText(String(msg.errorMessage)) : "";
      const fallbackErr =
        !text && rawErr && !(isAborted && /\babort/i.test(rawErr))
          ? redactSecretText(`Error: ${rawErr}`, { mode: "full" })
          : "";

      messages.push({
        id,
        role: "assistant",
        text: text || fallbackErr,
        ...(thinking ? { thinking } : {}),
        ...(tools.length > 0 ? { tools } : {}),
        timestamp,
        ...(modelLabel ? { modelLabel } : {})
      });
      continue;
    }

    if (role === "toolResult") {
      const callId = String(msg.toolCallId ?? "");
      const card = toolByCallId.get(callId);
      if (!card) continue;
      const output = extractTextFromContent(msg.content);
      const resultAborted =
        msg.details?.aborted === true ||
        msg.stopReason === "aborted" ||
        (Boolean(msg.isError) &&
          (Boolean(toolAbortedOwner.get(callId)) ||
            /\b(?:command aborted|tool execution was aborted)\b/i.test(output)));
      card.status = resultAborted ? "aborted" : msg.isError ? "error" : "done";
      if (checkTools.delete(callId)) continue;
      card.output = redactSecretText(output, { mode: "full" });
      if (typeof msg.details?.diff === "string" && msg.details.diff.length > 0) {
        const counted = countDiffLines(msg.details.diff);
        card.diffAdded = counted.added;
        card.diffRemoved = counted.removed;
      }
      continue;
    }

    if (role === "bashExecution") {
      messages.push({
        id,
        role: "system",
        text: redactSecretText(`\`$ ${String(msg.command ?? "")}\`\n${String(msg.output ?? "")}`.trim(), {
          mode: "full"
        }),
        timestamp
      });
      continue;
    }

    if (role === "custom" && isReviewMessage(msg)) {
      addVerification(reviews.accept(msg, entry.id ?? String(idx), timestamp));
      continue;
    }

    if (role === "custom" && msg.display !== false) {
      const text = redactSecretText(extractTextFromContent(msg.content), { mode: "full" });
      if (text) {
        messages.push({ id, role: "system", text, timestamp });
      }
    }
  }

  addVerification(reviews.flush());
  return messages;
}

function capMessageItemSizes(message) {
  let msgTruncated = false;
  const textCap = truncateUtf8ToByteLimit(message.text ?? "", MAX_ITEM_TEXT_BYTES);
  if (textCap.truncated) msgTruncated = true;

  let thinking = message.thinking;
  if (typeof thinking === "string" && thinking.length > 0) {
    const thinkCap = truncateUtf8ToByteLimit(thinking, MAX_ITEM_TEXT_BYTES);
    thinking = thinkCap.text;
    if (thinkCap.truncated) msgTruncated = true;
  }

  let tools = message.tools;
  if (Array.isArray(tools) && tools.length > 0) {
    tools = tools.map((tool) => {
      if (typeof tool.output !== "string") return tool;
      const outCap = truncateUtf8ToByteLimit(tool.output, MAX_ITEM_TEXT_BYTES);
      if (!outCap.truncated) return tool;
      msgTruncated = true;
      return { ...tool, output: outCap.text, truncated: true };
    });
  }

  return {
    ...message,
    text: textCap.text,
    ...(thinking !== undefined ? { thinking } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(msgTruncated ? { truncated: true } : {})
  };
}

function shrinkSingleMessageToBudget(payload, budget) {
  const msg = payload.messages[0];
  if (!msg) return;
  if (Array.isArray(msg.tools)) {
    for (let i = msg.tools.length - 1; i >= 0; i -= 1) {
      if (Buffer.byteLength(JSON.stringify(payload), "utf8") <= budget) return;
      if (msg.tools[i].output) {
        msg.tools[i].output = truncateUtf8ToByteLimit(msg.tools[i].output, 256).text;
        msg.tools[i].truncated = true;
        msg.truncated = true;
      }
    }
  }
  if (Buffer.byteLength(JSON.stringify(payload), "utf8") > budget && typeof msg.thinking === "string") {
    msg.thinking = truncateUtf8ToByteLimit(msg.thinking, 512).text;
    msg.truncated = true;
  }
  let cap = 8192;
  while (Buffer.byteLength(JSON.stringify(payload), "utf8") > budget && cap >= 64) {
    msg.text = truncateUtf8ToByteLimit(msg.text ?? "", cap).text;
    msg.truncated = true;
    cap = Math.floor(cap / 2);
  }
  if (Buffer.byteLength(JSON.stringify(payload), "utf8") > budget) {
    msg.tools = undefined;
    msg.thinking = undefined;
    msg.text = "[truncated to fit frame budget]";
    msg.truncated = true;
  }
}

/**
 * 解析授权范围内的 JSONL 会话树，提取当前活跃分支的 ChatMessage[] 并执行脱敏、单项 16KiB 截断与总字节预算控制。
 */
export function readDiskSessionHistory({
  sessionFile,
  limit = 40,
  beforeIndex,
  maxBytes = MAX_PA_FRAME_BYTES,
  env = process.env
} = {}) {
  const safeFile = assertSafeSessionFile(sessionFile, env);
  const content = fs.readFileSync(safeFile, "utf8");
  const { header, entries } = parseJsonlRecords(content);

  const branch = buildActiveBranchEntries(header, entries);
  let thinkingLevel;
  let model;
  for (const entry of branch) {
    if (entry.type === "thinking_level_change" && typeof entry.thinkingLevel === "string" && entry.thinkingLevel) {
      thinkingLevel = entry.thinkingLevel;
    } else if (entry.type === "model_change" && entry.provider && entry.modelId) {
      const modelId = String(entry.modelId);
      model = { provider: String(entry.provider), id: modelId, modelId };
    } else if (
      entry.type === "message" &&
      entry.message?.role === "assistant" &&
      entry.message.provider &&
      entry.message.model
    ) {
      const modelId = String(entry.message.model);
      model = { provider: String(entry.message.provider), id: modelId, modelId };
    }
  }

  const contextEntries = extractContextEntriesFromBranch(branch);
  const allMessages = projectEntriesToChatMessages(contextEntries).map(capMessageItemSizes);
  const total = allMessages.length;

  const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 40)));
  const hasBefore =
    beforeIndex !== undefined && beforeIndex !== null && Number.isFinite(Number(beforeIndex));
  const end = hasBefore ? Math.max(0, Math.min(total, Math.floor(Number(beforeIndex)))) : total;
  const start = Math.max(0, end - safeLimit);
  const page = allMessages.slice(start, end);

  const payload = {
    sessionId: header.id,
    sessionFile: safeFile,
    cwd: typeof header.cwd === "string" ? header.cwd : "",
    messages: page,
    total,
    hasMore: start > 0,
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {})
  };

  const budget = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : MAX_PA_FRAME_BYTES;
  while (payload.messages.length > 1 && Buffer.byteLength(JSON.stringify(payload), "utf8") > budget) {
    payload.messages.shift();
    payload.hasMore = true;
  }
  if (payload.messages.length === 1 && Buffer.byteLength(JSON.stringify(payload), "utf8") > budget) {
    shrinkSingleMessageToBudget(payload, budget);
  }

  return payload;
}
