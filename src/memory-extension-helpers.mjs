import { stripEquaxisControlBlocks } from "./pi-event-utils.mjs";

const MUTATING_TOOLS = new Set(["write", "edit", "multi_edit", "apply_patch", "ast_rename", "checkpoint_undo"]);

/**
 * Extract plain text content from string or Pi content block array.
 * @param {unknown} content
 * @returns {string}
 */
export function extractTextContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && typeof block === "object" && block.type === "text")
    .map((block) => String(block.text ?? ""))
    .join("\n")
    .trim();
}

/**
 * Summarize user prompt, assistant reply, tools used, and touched files from turn messages.
 * @param {unknown[]} messages
 * @param {string} fallbackPrompt
 */
export function extractTurnSummary(messages, fallbackPrompt) {
  let userPrompt = fallbackPrompt;
  let assistantSummary = "";
  const toolsUsed = [];
  const filesTouched = new Set();

  for (const item of messages) {
    if (!item || typeof item !== "object") continue;
    const msg = /** @type {{ role?: unknown; content?: unknown }} */ (item);
    if (msg.role === "user") {
      const text = stripEquaxisControlBlocks(extractTextContent(msg.content));
      if (text) userPrompt = text;
    } else if (msg.role === "assistant") {
      const text = extractTextContent(msg.content);
      if (text) assistantSummary = text;
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!block || typeof block !== "object") continue;
          const b = /** @type {{ type?: unknown; name?: unknown; arguments?: Record<string, any>; input?: Record<string, any> }} */ (block);
          if ((b.type === "toolCall" || b.type === "tool_use") && typeof b.name === "string" && b.name.trim()) {
            const name = b.name.trim();
            toolsUsed.push(name);
            if (MUTATING_TOOLS.has(name)) {
              const args = b.arguments ?? b.input ?? {};
              if (typeof args.path === "string" && args.path.trim()) filesTouched.add(args.path.trim());
              if (Array.isArray(args.files)) {
                for (const f of args.files) {
                  if (typeof f?.path === "string" && f.path.trim()) filesTouched.add(f.path.trim());
                }
              }
            }
          }
        }
      }
    }
  }

  const touchedList = [...filesTouched].slice(0, 20);
  const enrichedSummary =
    touchedList.length > 0 && assistantSummary
      ? `${assistantSummary.trim()}\n[Files touched: ${touchedList.join(", ")}]`
      : assistantSummary.trim();

  return {
    userPrompt: userPrompt.trim(),
    assistantSummary: enrichedSummary,
    toolsUsed: [...new Set(toolsUsed)]
  };
}

/**
 * Parse raw JSON or fenced JSON block from model output.
 * @param {string} rawText
 * @returns {unknown}
 */
export function parseJsonBlock(rawText) {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    // catch-ok: LLM output is not valid JSON; return null to trigger deterministic fallback
    return null;
  }
}

const isPlainTextBlock = (b) =>
  Boolean(b && typeof b === "object" && b.type === "text" && typeof b.text === "string" && !b.textSignature);

function normalizeMemoryBlocks(content) {
  if (typeof content === "string") return content.trim() ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  return content.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const b = item;
    return b.type !== "text" ? [{ ...b }] : typeof b.text === "string" && b.text.trim() ? [{ ...b, type: "text", text: b.text }] : [];
  });
}

function mergeUserWithMemory(userMsg, memMsgs) {
  const memBlocks = memMsgs.flatMap((m) => normalizeMemoryBlocks(m.content));
  if (!memBlocks.length) return userMsg;
  const plain = memBlocks.every(isPlainTextBlock);
  const memText = plain ? memBlocks.map((b) => b.text).join("\n\n") : "";
  const prefix = plain ? [{ type: "text", text: memText }] : memBlocks;
  if (typeof userMsg.content === "string") {
    return plain
      ? { ...userMsg, content: userMsg.content ? `${memText}\n\n${userMsg.content}` : memText }
      : { ...userMsg, content: [...memBlocks, ...(userMsg.content ? [{ type: "text", text: userMsg.content }] : [])] };
  }
  if (!Array.isArray(userMsg.content)) return { ...userMsg, content: prefix };
  const blocks = userMsg.content;
  if (plain && blocks.length > 0 && isPlainTextBlock(blocks[0])) {
    return {
      ...userMsg,
      content: [{ ...blocks[0], type: "text", text: blocks[0].text ? `${memText}\n\n${blocks[0].text}` : memText }, ...blocks.slice(1)]
    };
  }
  return { ...userMsg, content: [...prefix, ...blocks] };
}

/**
 * 投影合并紧邻 `[user, custom(equaxis-memory)]` 为单条 `user`（记忆在前、提问在后），保持多轮前缀逐字节一致。
 * @template T
 * @param {T[]} messages
 * @returns {T[]}
 */
export function projectMemoryContextMessages(messages) {
  if (!Array.isArray(messages) || messages.length < 2) return messages;
  let changed = false;
  const out = [];
  for (let i = 0; i < messages.length; i += 1) {
    const cur = /** @type {any} */ (messages[i]);
    const mems = [];
    if (cur && typeof cur === "object" && cur.role === "user") {
      while (i + 1 < messages.length) {
        const next = /** @type {any} */ (messages[i + 1]);
        if (!next || typeof next !== "object" || next.role !== "custom" || next.customType !== "equaxis-memory") break;
        mems.push(next);
        i += 1;
      }
    }
    if (mems.length > 0) {
      out.push(mergeUserWithMemory(cur, mems));
      changed = true;
    } else out.push(messages[i]);
  }
  return changed ? out : messages;
}

/**
 * Collect current session id and branch entry ids for branch-aware memory filtering.
 * @param {any} ctx
 * @returns {{ sessionId: string; branchEntryIds: string[] | null }}
 */
export function collectBranchLineageContext(ctx) {
  const sessionId = ctx?.sessionManager?.getSessionId?.() ?? "";
  const entries = ctx?.sessionManager?.getBranch?.();
  const ids = Array.isArray(entries)
    ? entries
        .map((entry) => entry?.id)
        .filter((id) => typeof id === "string" && id.length > 0)
    : [];
  return {
    sessionId,
    branchEntryIds: ids.length > 0 ? ids : null
  };
}

/**
 * Format memory status and health snapshot for `/memory` text notification.
 * @param {Record<string, unknown>} status
 * @param {Record<string, unknown>} health
 * @returns {string}
 */
export function formatMemoryTextSummary(status, health) {
  const warnings = Array.isArray(health.warnings) ? health.warnings : [];
  const lines = [
    `Equaxis 记忆系统 (${String(status.backend ?? "file")} · ${health.initialized ? "已初始化" : "未初始化"})`,
    `笔记: ${Number(status.notesCount ?? 0)} · Wiki: ${Number(status.wikiCount ?? 0)} · 实体: ${Number(status.totalEntities ?? 0)} · 关系: ${Number(status.totalFacts ?? 0)}`,
    `索引 MEMORY.md: ${Number(health.indexLines ?? 0)} 行 / ${Number(health.indexBytes ?? 0)} B${health.indexTruncated ? " (已截断)" : ""}`,
    `Dream 状态: 最近整理 ${String(status.lastDreamAt ?? "暂无")} · 待整理新会话 ${Number(status.newSessionsSinceDream ?? 0)}`
  ];
  if (warnings.length > 0) lines.push(`健康告警: ${warnings.join("；")}`);
  return lines.join("\n");
}

/**
 * Format `/memory-dream history` entries into a human-readable notification string.
 * @param {Array<Record<string, unknown>>} entries
 * @returns {string}
 */
export function formatDreamHistorySummary(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return "No Dream history recorded yet.";
  }
  const lines = entries.map((entry) => {
    const ts = String(entry.timestamp ?? "unknown");
    if (entry.kind === "dream_rollback") {
      const restored = Array.isArray(entry.restoredFiles) ? entry.restoredFiles.length : 0;
      const removed = Array.isArray(entry.removedFiles) ? entry.removedFiles.length : 0;
      return `- [rollback] cycle #${String(entry.rolledBackCycleId ?? "?")} @ ${ts} (restored=${restored}, removed=${removed})`;
    }
    const applied = Array.isArray(entry.appliedCommands) ? entry.appliedCommands.length : 0;
    const rejected = Array.isArray(entry.rejectedCommands) ? entry.rejectedCommands.length : 0;
    const created = Array.isArray(entry.createdPaths) ? entry.createdPaths.length : 0;
    return `- [cycle #${String(entry.cycleId ?? "?")}] @ ${ts} (applied=${applied}, rejected=${rejected}, created=${created})`;
  });
  return `Dream history (latest ${lines.length}):\n${lines.join("\n")}`;
}

/**
 * Format `/memory-dream rollback` result into notification message and severity level.
 * @param {{ ok?: boolean; rolledBackCycleId?: number; restoredFiles?: string[]; removedFiles?: string[]; error?: string } | null | undefined} rollback
 * @returns {{ message: string; level: "info" | "warning" }}
 */
export function formatDreamRollbackOutcome(rollback) {
  if (rollback?.ok) {
    const restored = Array.isArray(rollback.restoredFiles) ? rollback.restoredFiles.length : 0;
    const removed = Array.isArray(rollback.removedFiles) ? rollback.removedFiles.length : 0;
    return {
      message: `Rolled back Dream cycle #${rollback.rolledBackCycleId ?? "?"}: restored ${restored} file(s), removed ${removed} created file(s).`,
      level: "info"
    };
  }
  return {
    message: `Dream rollback failed: ${rollback?.error ?? "unknown error"}`,
    level: "warning"
  };
}
