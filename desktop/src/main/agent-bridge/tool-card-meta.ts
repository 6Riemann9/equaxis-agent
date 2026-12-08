import type { AskUserToolData } from "../../shared/protocol.js";

/**
 * 从工具入参提取目标文件路径（供 Diff 统计与多文件变更去重使用）。
 */
export function extractToolFilePath(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const rec = args as Record<string, unknown>;
  for (const key of ["path", "filePath", "file_path", "targetPath"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return undefined;
}

/**
 * 统计 unified diff 或 Pi `generateEditDiff` 输出文本中的新增/删除行数。
 */
export function countDiffLines(diffText: string): { added: number; removed: number } {
  if (!diffText || typeof diffText !== "string") {
    return { added: 0, removed: 0 };
  }
  let added = 0;
  let removed = 0;
  const lines = diffText.split(/\r?\n/);
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@")) {
      continue;
    }
    if (line.startsWith("+")) {
      added += 1;
    } else if (line.startsWith("-")) {
      removed += 1;
    }
  }
  return { added, removed };
}

/**
 * 为 `write` / `write_file` / `create_file` 类工具估算写入内容的新增行数。
 */
export function extractWriteAddedLines(toolName: string, args: unknown): number | undefined {
  if (!/^(?:write|write_file|create_file)$/i.test(toolName)) return undefined;
  if (!args || typeof args !== "object") return undefined;
  const content = (args as Record<string, unknown>).content;
  if (typeof content !== "string") return undefined;
  if (content.length === 0) return 0;
  return content.split(/\r?\n/).length;
}

/**
 * 从 `ask_user` 工具入参提取初始问答骨架（供执行态或兜底展示使用）。
 */
export function extractAskUserSkeleton(args: unknown): AskUserToolData | undefined {
  if (!args || typeof args !== "object") return undefined;
  const rec = args as Record<string, unknown>;
  const question = typeof rec.question === "string" ? rec.question.trim() : "";
  if (!question) return undefined;
  const rawOptions = Array.isArray(rec.options) ? rec.options : [];
  const options = rawOptions
    .map((item) => {
      if (typeof item === "string") return item.trim();
      if (item && typeof item === "object" && typeof (item as { label?: unknown }).label === "string") {
        return String((item as { label: string }).label).trim();
      }
      return "";
    })
    .filter(Boolean);
  return {
    question,
    options,
    answer: null
  };
}

/**
 * 提取并归一化 `ask_user` 工具完成的问答结构数据：
 * 优先读取工具返回的 `details`，缺失时从初始 `args` 与结果文本兜底解析。
 */
export function extractAskUserToolData(
  argsOrSkeleton: unknown,
  details: unknown,
  output?: string
): AskUserToolData | undefined {
  const skeleton =
    argsOrSkeleton &&
    typeof argsOrSkeleton === "object" &&
    "question" in argsOrSkeleton &&
    Array.isArray((argsOrSkeleton as { options?: unknown }).options)
      ? (argsOrSkeleton as AskUserToolData)
      : extractAskUserSkeleton(argsOrSkeleton);

  const det = details && typeof details === "object" ? (details as Record<string, unknown>) : null;
  const question =
    (det && typeof det.question === "string" && det.question.trim()) ||
    skeleton?.question ||
    "";
  if (!question) return undefined;

  const options =
    det && Array.isArray(det.options)
      ? det.options.map((o) => String(o).trim()).filter(Boolean)
      : skeleton?.options ?? [];

  if (det && ("answer" in det || "cancelled" in det)) {
    const answer = typeof det.answer === "string" && det.answer.trim() ? det.answer.trim() : null;
    return {
      question,
      options,
      answer,
      wasCustom: det.wasCustom === true,
      cancelled: det.cancelled === true || answer === null
    };
  }

  const trimmedOut = typeof output === "string" ? output.trim() : "";
  const selectedMatch = /^User selected option \d+:\s*(.+)$/i.exec(trimmedOut);
  if (selectedMatch?.[1]) {
    return {
      question,
      options,
      answer: selectedMatch[1].trim(),
      wasCustom: false,
      cancelled: false
    };
  }
  const customMatch = /^User wrote their own answer:\s*(.+)$/i.exec(trimmedOut);
  if (customMatch?.[1]) {
    return {
      question,
      options,
      answer: customMatch[1].trim(),
      wasCustom: true,
      cancelled: false
    };
  }
  if (/User dismissed|Cancelled/i.test(trimmedOut)) {
    return {
      question,
      options,
      answer: null,
      wasCustom: false,
      cancelled: true
    };
  }

  return skeleton;
}
