import fs from "node:fs";
import path from "node:path";
import type {
  TraceTranscriptInput,
  TraceTranscriptMessage,
  TraceTranscriptResult,
  TraceTranscriptToolCall,
  TraceTranscriptTurnOutput
} from "../../shared/protocol.js";
import { stripEquaxisControlBlocks } from "../../shared/session-naming.js";
import { importRepoModule } from "../paths.js";
import {
  encodeSessionDirName,
  resolveDesktopProjectConfigWritePath,
  resolveEquaxisUserHomeDir,
  resolvePiAgentDir,
  resolveReadableSessionsDir
} from "../settings/shared.js";
import {
  type ObservabilityPkgModule,
  type EquaxisConfigPkgModule,
  type ObservabilityServiceContext,
  parseTimestampMs,
  globalConfigPathFromContext,
  readJsonObjectOrEmpty,
  MAX_TRANSCRIPT_TEXT_CHARS,
  MAX_TRANSCRIPT_ARGS_CHARS,
  clipTranscriptText
} from "./shared.js";
import { verifyProjectTraceAuxiliaryAccess } from "./ownership.js";

function extractMessageContentParts(content: unknown): {
  text: string;
  thinking: string;
  toolCalls: TraceTranscriptToolCall[];
} {
  if (typeof content === "string") {
    return { text: content, thinking: "", toolCalls: [] };
  }
  if (!Array.isArray(content)) {
    return { text: "", thinking: "", toolCalls: [] };
  }
  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  const toolCalls: TraceTranscriptToolCall[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const rec = block as Record<string, any>;
    if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
      textParts.push(rec.text);
    } else if (rec.type === "thinking" && typeof rec.thinking === "string" && rec.thinking.trim()) {
      thinkingParts.push(rec.thinking);
    } else if (rec.type === "toolCall" && typeof rec.name === "string") {
      let argsText = "";
      try {
        argsText =
          typeof rec.arguments === "string"
            ? rec.arguments
            : JSON.stringify(rec.arguments ?? {}, null, 2);
      } catch {
        argsText = String(rec.arguments ?? "");
      }
      toolCalls.push({
        id: typeof rec.id === "string" ? rec.id : `tc-${toolCalls.length + 1}`,
        name: rec.name,
        argumentsText: clipTranscriptText(argsText, MAX_TRANSCRIPT_ARGS_CHARS)
      });
    }
  }
  return {
    text: textParts.join("\n").trim(),
    thinking: thinkingParts.join("\n\n").trim(),
    toolCalls
  };
}

function projectActiveBranchEntries(
  rawEntries: Array<Record<string, any>>,
  targetEntryIds: Set<string>
): Array<Record<string, any>> {
  const nonHeader = rawEntries.filter(
    (entry) => entry && typeof entry === "object" && entry.type !== "session"
  );
  if (nonHeader.length === 0) return [];

  const hasParentLinks = nonHeader.some(
    (entry) => typeof entry.parentId === "string" || entry.parentId === null
  );

  let branch: Array<Record<string, any>>;
  const detachedContextEdits: Array<Record<string, any>> = [];

  if (!hasParentLinks) {
    branch = nonHeader;
  } else {
    const byId = new Map<string, Record<string, any>>();
    const orderById = new Map<string, number>();
    const childrenByParent = new Map<string, Array<Record<string, any>>>();
    let latestLeafId: string | null = null;

    for (let i = 0; i < nonHeader.length; i += 1) {
      const entry = nonHeader[i];
      const hasParentField = typeof entry.parentId === "string" || entry.parentId === null;
      if (entry.type === "context_edit" && !hasParentField) {
        detachedContextEdits.push(entry);
        continue;
      }
      const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : "";
      if (!id) continue;
      byId.set(id, entry);
      orderById.set(id, i);
      if (hasParentField || latestLeafId === null) {
        latestLeafId = id;
      }
      const parentId =
        typeof entry.parentId === "string" && entry.parentId.trim() ? entry.parentId.trim() : "";
      if (parentId) {
        let kids = childrenByParent.get(parentId);
        if (!kids) {
          kids = [];
          childrenByParent.set(parentId, kids);
        }
        kids.push(entry);
      }
    }

    const traceUpFrom = (leafId: string): Array<Record<string, any>> => {
      const out: Array<Record<string, any>> = [];
      const visited = new Set<string>();
      let cur = byId.get(leafId);
      while (cur) {
        const curId = typeof cur.id === "string" ? cur.id.trim() : "";
        if (!curId || visited.has(curId)) break;
        visited.add(curId);
        out.push(cur);
        const parentId = typeof cur.parentId === "string" ? cur.parentId.trim() : "";
        cur = parentId ? byId.get(parentId) : undefined;
      }
      out.reverse();
      return out;
    };

    const latestBranch = latestLeafId ? traceUpFrom(latestLeafId) : nonHeader;
    const latestBranchIds = new Set(
      latestBranch
        .map((e) => (typeof e.id === "string" ? e.id.trim() : ""))
        .filter(Boolean)
    );

    const matchedTargets = [...targetEntryIds].filter((id) => byId.has(id));
    if (matchedTargets.length > 0 && !matchedTargets.every((id) => latestBranchIds.has(id))) {
      // 目标 Trace 指针位于历史分支（如 /tree 切走前）：沿最深目标节点回溯主干并补齐直属线性 toolResult / context_edit
      matchedTargets.sort((a, b) => (orderById.get(b) ?? -1) - (orderById.get(a) ?? -1));
      const anchorId = matchedTargets[0];
      branch = traceUpFrom(anchorId);
      const seenInBranch = new Set(branch.map((e) => String(e.id ?? "").trim()));
      let cursorId = anchorId;
      while (true) {
        const kids = (childrenByParent.get(cursorId) ?? []).filter(
          (k) =>
            (k.type === "message" && k.message?.role === "toolResult") ||
            k.type === "context_edit"
        );
        if (kids.length !== 1) break;
        const next = kids[0];
        const nextId = typeof next.id === "string" ? next.id.trim() : "";
        if (!nextId || seenInBranch.has(nextId)) break;
        seenInBranch.add(nextId);
        branch.push(next);
        cursorId = nextId;
      }
    } else {
      branch = latestBranch;
    }
  }

  // 应用活动分支及独立 context_edit（支持 replacement === null 擦除、内容替换及批量废弃列表）
  const editsByTarget = new Map<string, Record<string, any>>();
  const erasedIds = new Set<string>();
  const collectContextEdit = (entry: Record<string, any>): void => {
    if (entry.type !== "context_edit") return;
    const targetId = typeof entry.targetId === "string" ? entry.targetId.trim() : "";
    if (targetId) {
      editsByTarget.set(targetId, entry);
      if (
        entry.replacement === null ||
        entry.deleted === true ||
        entry.erased === true ||
        entry.action === "delete" ||
        entry.action === "erase" ||
        entry.action === "discard"
      ) {
        erasedIds.add(targetId);
      } else {
        erasedIds.delete(targetId);
      }
    }
    for (const listKey of ["discardedIds", "removedIds", "erasedIds", "targetIds"]) {
      const list = entry[listKey];
      if (Array.isArray(list)) {
        for (const item of list) {
          if (typeof item === "string" && item.trim()) erasedIds.add(item.trim());
        }
      }
    }
  };

  for (const entry of branch) collectContextEdit(entry);
  for (const entry of detachedContextEdits) collectContextEdit(entry);

  const projected: Array<Record<string, any>> = [];
  for (const entry of branch) {
    if (entry.type === "context_edit") continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (id && erasedIds.has(id)) continue;

    const edit = id ? editsByTarget.get(id) : undefined;
    if (
      edit?.replacement &&
      typeof edit.replacement === "object" &&
      entry.type === "message" &&
      entry.message &&
      "content" in edit.replacement
    ) {
      const role = String(entry.message.role ?? "");
      const repContent = (edit.replacement as Record<string, any>).content;
      const nextContent =
        (role === "assistant" || role === "toolResult") && typeof repContent === "string"
          ? [{ type: "text", text: repContent }]
          : repContent;
      projected.push({
        ...entry,
        message: { ...entry.message, content: nextContent }
      });
      continue;
    }
    projected.push(entry);
  }

  return projected;
}

/**
 * 纯函数从本地会话 JSONL 条目中先执行 `parentId` 树形活动分支投影与 `context_edit` 过滤，
 * 再优先按精确 `entryIds` 指针（否则平滑回落到时间窗 + 目标匹配）提取单轮用户输入、模型思考/回复、每轮 `turnOutputs` 与工具 I/O。
 */
export function extractTraceTranscriptFromEntries(
  entries: Array<Record<string, any>>,
  opts: {
    sessionId: string;
    startedAt?: string;
    endedAt?: string;
    objective?: string;
    entryIds?: string[];
  }
): TraceTranscriptResult {
  interface RoundBucket {
    startMs: number;
    endMs: number;
    userPrompt: string;
    messages: TraceTranscriptMessage[];
    entryIdSet: Set<string>;
  }

  const targetEntryIds = new Set(
    (opts.entryIds ?? [])
      .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
      .map((id) => id.trim())
  );

  const activeEntries = projectActiveBranchEntries(entries, targetEntryIds);
  const rounds: RoundBucket[] = [];
  let current: RoundBucket | null = null;
  let seq = 0;

  for (const entry of activeEntries) {
    const entryId = typeof entry?.id === "string" && entry.id.trim() ? entry.id.trim() : "";
    if (entry?.type === "compaction") {
      if (entryId && current) current.entryIdSet.add(entryId);
      continue;
    }
    if (!entry || entry.type !== "message" || !entry.message || typeof entry.message !== "object") {
      continue;
    }
    const msg = entry.message as Record<string, any>;
    const role = String(msg.role ?? "");
    if (role !== "user" && role !== "assistant" && role !== "toolResult") continue;

    seq += 1;
    const ts = typeof entry.timestamp === "string" ? entry.timestamp : "";
    const tsMs = parseTimestampMs(ts);
    const parts = extractMessageContentParts(msg.content);

    if (role === "user") {
      const cleanedPrompt = parts.text.includes("<equaxis_")
        ? stripEquaxisControlBlocks(parts.text) || parts.text
        : parts.text;
      current = {
        startMs: tsMs,
        endMs: tsMs,
        userPrompt: cleanedPrompt,
        messages: [],
        entryIdSet: new Set<string>()
      };
      if (entryId) current.entryIdSet.add(entryId);
      rounds.push(current);
      current.messages.push({
        id: entryId || `m-${seq}`,
        role: "user",
        timestamp: ts,
        ...(cleanedPrompt ? { text: clipTranscriptText(cleanedPrompt, MAX_TRANSCRIPT_TEXT_CHARS) } : {})
      });
      continue;
    }

    if (!current) {
      current = {
        startMs: tsMs,
        endMs: tsMs,
        userPrompt: "",
        messages: [],
        entryIdSet: new Set<string>()
      };
      rounds.push(current);
    }
    if (entryId) current.entryIdSet.add(entryId);
    if (tsMs > 0) {
      if (current.startMs === 0 || tsMs < current.startMs) current.startMs = tsMs;
      if (tsMs > current.endMs) current.endMs = tsMs;
    }

    if (role === "assistant") {
      const modelLabel =
        typeof msg.provider === "string" && typeof msg.model === "string"
          ? `${msg.provider}/${msg.model}`
          : typeof msg.model === "string"
            ? msg.model
            : undefined;
      current.messages.push({
        id: entryId || `m-${seq}`,
        role: "assistant",
        timestamp: ts,
        ...(parts.text ? { text: clipTranscriptText(parts.text, MAX_TRANSCRIPT_TEXT_CHARS) } : {}),
        ...(parts.thinking ? { thinking: clipTranscriptText(parts.thinking, MAX_TRANSCRIPT_TEXT_CHARS) } : {}),
        ...(parts.toolCalls.length > 0 ? { toolCalls: parts.toolCalls } : {}),
        ...(modelLabel ? { model: modelLabel } : {})
      });
    } else if (role === "toolResult") {
      const toolCallId = typeof msg.toolCallId === "string" ? msg.toolCallId : undefined;
      const toolName = typeof msg.toolName === "string" ? msg.toolName : undefined;
      current.messages.push({
        id: entryId || `m-${seq}`,
        role: "toolResult",
        timestamp: ts,
        ...(parts.text ? { text: clipTranscriptText(parts.text, MAX_TRANSCRIPT_TEXT_CHARS) } : {}),
        ...(toolCallId ? { toolCallId } : {}),
        ...(toolName ? { toolName } : {}),
        isError: Boolean(msg.isError)
      });
    }
  }

  if (rounds.length === 0) {
    return { found: false, sessionId: opts.sessionId, messages: [], toolIoByCallId: {} };
  }

  const targetStartMs = parseTimestampMs(opts.startedAt);
  const targetEndMs = parseTimestampMs(opts.endedAt) || targetStartMs;
  const targetObj = String(opts.objective ?? "").trim();

  const matchesObjective = (prompt: string): boolean => {
    if (!targetObj || !prompt) return false;
    const p = prompt.trim();
    return p === targetObj || p.startsWith(targetObj) || targetObj.startsWith(p.slice(0, 60));
  };

  let bestRound: RoundBucket | null = null;
  let matchMode: "pointer" | "tree-window" = "tree-window";

  // 优先按精确 entryIds 指针匹配
  if (targetEntryIds.size > 0) {
    const pointerHits: Array<{ round: RoundBucket; hitCount: number; idx: number }> = [];
    for (let i = 0; i < rounds.length; i += 1) {
      const round = rounds[i];
      let hitCount = 0;
      for (const id of targetEntryIds) {
        if (round.entryIdSet.has(id)) hitCount += 1;
      }
      if (hitCount > 0) {
        pointerHits.push({ round, hitCount, idx: i });
      }
    }
    if (pointerHits.length === 1) {
      bestRound = pointerHits[0].round;
      matchMode = "pointer";
    } else if (pointerHits.length > 1) {
      // 单次 Run 跨越中间 steer user 消息时，若命中轮次连续则合并，否则选命中数最高者
      const firstIdx = pointerHits[0].idx;
      const lastIdx = pointerHits[pointerHits.length - 1].idx;
      const isContiguous = lastIdx - firstIdx + 1 === pointerHits.length;
      if (isContiguous) {
        const mergedMessages = pointerHits.flatMap((h) => h.round.messages);
        const mergedEntryIds = new Set<string>();
        for (const h of pointerHits) {
          for (const id of h.round.entryIdSet) mergedEntryIds.add(id);
        }
        bestRound = {
          startMs: pointerHits[0].round.startMs,
          endMs: pointerHits[pointerHits.length - 1].round.endMs,
          userPrompt: pointerHits[0].round.userPrompt,
          messages: mergedMessages,
          entryIdSet: mergedEntryIds
        };
      } else {
        pointerHits.sort((a, b) => b.hitCount - a.hitCount || b.idx - a.idx);
        bestRound = pointerHits[0].round;
      }
      matchMode = "pointer";
    }
  }

  // 历史无指针日志平滑回落到树形活动分支 + 时间窗 + 目标匹配
  if (!bestRound) {
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const round of rounds) {
      let score = 0;
      const objMatched = matchesObjective(round.userPrompt);
      if (objMatched) score += 1000;

      if (targetStartMs > 0 && round.startMs > 0) {
        const windowStart = targetStartMs - 6_000;
        const windowEnd = Math.max(targetEndMs, targetStartMs) + 6_000;
        const overlaps = round.startMs <= windowEnd && (round.endMs || round.startMs) >= windowStart;
        if (overlaps) {
          score += 500;
          const deltaSec = Math.abs(round.startMs - targetStartMs) / 1000;
          score += Math.max(0, 200 - deltaSec);
        } else if (!objMatched) {
          continue;
        }
      } else if (!objMatched && rounds.length > 1) {
        continue;
      }

      if (score > bestScore) {
        bestScore = score;
        bestRound = round;
      }
    }

    if (!bestRound && rounds.length === 1) {
      bestRound = rounds[0];
    }
  }

  if (!bestRound) {
    return { found: false, sessionId: opts.sessionId, messages: [], toolIoByCallId: {} };
  }

  const toolIoByCallId: TraceTranscriptResult["toolIoByCallId"] = {};
  for (const msg of bestRound.messages) {
    if (msg.role === "assistant" && msg.toolCalls) {
      for (const tc of msg.toolCalls) {
        toolIoByCallId[tc.id] = {
          ...(toolIoByCallId[tc.id] ?? {}),
          argumentsText: tc.argumentsText
        };
      }
    } else if (msg.role === "toolResult" && msg.toolCallId) {
      toolIoByCallId[msg.toolCallId] = {
        ...(toolIoByCallId[msg.toolCallId] ?? {}),
        resultText: msg.text ?? "",
        isError: Boolean(msg.isError)
      };
    }
  }

  // 把 toolResult 顺手回填到对应 assistant.toolCalls 上，方便界面展开单条工具调用时一次看到入参+返回
  for (const msg of bestRound.messages) {
    if (msg.role === "assistant" && msg.toolCalls) {
      for (const tc of msg.toolCalls) {
        const io = toolIoByCallId[tc.id];
        if (io?.resultText !== undefined) tc.resultText = io.resultText;
        if (io?.isError !== undefined) tc.isError = io.isError;
      }
    }
  }

  // 构建每轮模型输出数组，供前端内联到 Span 时间线的 provider_response / turn_end 节点
  const turnOutputs: TraceTranscriptTurnOutput[] = [];
  let turnIdx = 0;
  for (const msg of bestRound.messages) {
    if (msg.role !== "assistant") continue;
    turnOutputs.push({
      turnIndex: turnIdx,
      timestamp: msg.timestamp,
      ...(msg.id ? { entryId: msg.id } : {}),
      ...(msg.thinking ? { thinking: msg.thinking } : {}),
      ...(msg.text ? { text: msg.text } : {}),
      ...(msg.model ? { model: msg.model } : {}),
      toolCallIds: (msg.toolCalls ?? []).map((tc) => tc.id).filter(Boolean)
    });
    turnIdx += 1;
  }

  const assistantTexts = bestRound.messages
    .filter((m) => m.role === "assistant" && Boolean(m.text))
    .map((m) => m.text!);
  const finalReply = assistantTexts.at(-1);

  return {
    found: true,
    sessionId: opts.sessionId,
    source: "session",
    matchMode,
    ...(bestRound.userPrompt ? { userPrompt: clipTranscriptText(bestRound.userPrompt, MAX_TRANSCRIPT_TEXT_CHARS) } : {}),
    ...(finalReply ? { finalReply } : {}),
    messages: bestRound.messages,
    turnOutputs,
    toolIoByCallId
  };
}

function listCandidateSessionsRoots(
  piAgentHomeDir?: string,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  const addRoot = (dir: string): void => {
    if (!dir) return;
    const resolved = path.resolve(dir);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    seen.add(key);
    if (fs.existsSync(resolved)) roots.push(resolved);
  };

  addRoot(path.join(resolvePiAgentDir(piAgentHomeDir, env), "sessions"));
  addRoot(resolveReadableSessionsDir(piAgentHomeDir, env));

  const explicitOverride =
    !piAgentHomeDir?.trim() &&
    Boolean(env.EQUAXIS_AGENT_DIR?.trim() || env.PI_CODING_AGENT_DIR?.trim());
  if (!explicitOverride) {
    addRoot(path.join(resolveEquaxisUserHomeDir(piAgentHomeDir, env), ".pi", "agent", "sessions"));
  }
  return roots;
}

function findLocalSessionFile(
  resolvedCwd: string,
  sessionId: string,
  piAgentHomeDir?: string,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const sessionsRoots = listCandidateSessionsRoots(piAgentHomeDir, env);
  if (sessionsRoots.length === 0) return null;

  const encoded = encodeSessionDirName(resolvedCwd);
  const prefixNoTail = encoded.endsWith("--") ? encoded.slice(0, -2) : encoded;
  const worktreePrefixes = [
    `${prefixNoTail}-.pi-runtime-worktrees-`,
    `${prefixNoTail}-.equaxis-runtime-worktrees-`
  ];
  const isWin = process.platform === "win32";
  const encodedLower = encoded.toLowerCase();
  const worktreePrefixesLower = worktreePrefixes.map((p) => p.toLowerCase());

  const candidateDirs: string[] = [];
  const seenDirs = new Set<string>();
  const pushDir = (dir: string): void => {
    const resolved = path.resolve(dir);
    const key = isWin ? resolved.toLowerCase() : resolved;
    if (seenDirs.has(key)) return;
    seenDirs.add(key);
    candidateDirs.push(resolved);
  };

  for (const sessionsRoot of sessionsRoots) {
    const exactDir = path.join(sessionsRoot, encoded);
    if (fs.existsSync(exactDir)) pushDir(exactDir);

    // 仅扫描精确目录 + 当前项目专属 worktree 子目录，严禁前缀误撞兄弟项目目录
    try {
      for (const entry of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const nameCmp = isWin ? entry.name.toLowerCase() : entry.name;
        if (nameCmp === (isWin ? encodedLower : encoded)) {
          pushDir(path.join(sessionsRoot, entry.name));
          continue;
        }
        const prefixes = isWin ? worktreePrefixesLower : worktreePrefixes;
        if (prefixes.some((prefix) => nameCmp.startsWith(prefix))) {
          pushDir(path.join(sessionsRoot, entry.name));
        }
      }
    } catch {
      // catch-ok: ignore readdir errors
    }
  }

  const suffixWithUnderscore = `_${sessionId}.jsonl`;
  const exactName = `${sessionId}.jsonl`;
  for (const dir of candidateDirs) {
    try {
      for (const file of fs.readdirSync(dir)) {
        if (file === exactName || file.endsWith(suffixWithUnderscore)) {
          return path.join(dir, file);
        }
      }
    } catch {
      // catch-ok: ignore single dir error
    }
  }
  return null;
}

function sanitizeMemoryTranscriptSessionId(sessionId: string): string {
  const cleaned = String(sessionId ?? "default")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  return cleaned || "default";
}

function listMemoryTranscriptCandidateDirs(
  resolvedCwd: string,
  obsCfg: Record<string, any>,
  memCfg: Record<string, any>,
  telemetryDir: string
): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const isWin = process.platform === "win32";
  const addDir = (dir: string): void => {
    if (!dir) return;
    const resolved = path.resolve(dir);
    const key = isWin ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(resolved);
  };

  const memRootCfg = typeof memCfg?.rootDir === "string" ? memCfg.rootDir.trim() : "";
  const isWorkspaceStorage = obsCfg?.storage === "workspace" || memCfg?.storage === "workspace";
  if (isWorkspaceStorage) {
    if (memRootCfg) {
      addDir(path.join(path.resolve(resolvedCwd, memRootCfg), "transcripts"));
    }
    addDir(path.join(resolvedCwd, ".equaxis", "memory", "transcripts"));
    addDir(path.join(resolvedCwd, ".pi", "memory", "transcripts"));
  }

  // project-global 模式：<telemetryDir父目录>/memory/transcripts/
  if (telemetryDir) {
    addDir(path.join(path.dirname(telemetryDir), "memory", "transcripts"));
  }

  // 兜底兼容：即便观测为 project-global，若工作区内存在 .equaxis/memory/transcripts 也允许只读回落
  if (memRootCfg && path.isAbsolute(memRootCfg)) {
    addDir(path.join(memRootCfg, "transcripts"));
  }
  addDir(path.join(resolvedCwd, ".equaxis", "memory", "transcripts"));
  addDir(path.join(resolvedCwd, ".pi", "memory", "transcripts"));
  return dirs;
}

/**
 * 按需只读关联本地会话记录（不改变遥测 metadata-only 安全原则），返回该条 Trace 对应的用户输入、模型思考/回复与工具入参/输出。
 */
export async function getTraceTranscript(
  ctx: ObservabilityServiceContext,
  input: TraceTranscriptInput
): Promise<TraceTranscriptResult> {
  const resolvedCwd = path.resolve(input.cwd);
  const env = ctx.env ?? process.env;
  const sessionId = String(input.sessionId ?? "").trim();
  if (!sessionId || sessionId.includes("/") || sessionId.includes("\\") || sessionId.includes("..")) {
    return { found: false, sessionId, messages: [], toolIoByCallId: {} };
  }

  // 尊重项目生效的 observability.localContentLink 隐私策略（默认 true）
  let effectiveObsCfg: Record<string, any> = {};
  let effectiveMemCfg: Record<string, any> = {};
  let obsModRef: ObservabilityPkgModule | null = null;
  try {
    const configMod = await importRepoModule<EquaxisConfigPkgModule>("src/equaxis-config.mjs", ctx.repoRoot);
    const layers = configMod.loadEquaxisConfigLayers(resolvedCwd, {
      globalConfigPath: globalConfigPathFromContext(ctx)
    });
    effectiveObsCfg = layers.effective?.observability ?? {};
    effectiveMemCfg = layers.effective?.memory ?? {};
  } catch {
    // 配置文件异常时回退直接探测原始配置，避免绕过显式关闭的 localContentLink
    try {
      const globalRaw = readJsonObjectOrEmpty(globalConfigPathFromContext(ctx));
      const projectRaw = readJsonObjectOrEmpty(resolveDesktopProjectConfigWritePath(resolvedCwd, "equaxis.json"));
      effectiveObsCfg = {
        ...(globalRaw.observability && typeof globalRaw.observability === "object" ? globalRaw.observability : {}),
        ...(projectRaw.observability && typeof projectRaw.observability === "object" ? projectRaw.observability : {})
      };
      effectiveMemCfg = {
        ...(globalRaw.memory && typeof globalRaw.memory === "object" ? globalRaw.memory : {}),
        ...(projectRaw.memory && typeof projectRaw.memory === "object" ? projectRaw.memory : {})
      };
    } catch {
      // catch-ok: ignore fallback error
    }
  }

  if (effectiveObsCfg.localContentLink === false) {
    return {
      found: false,
      disabledByPolicy: true,
      sessionId,
      messages: [],
      toolIoByCallId: {}
    };
  }

  let auxAccess: ReturnType<typeof verifyProjectTraceAuxiliaryAccess> | null = null;
  try {
    obsModRef = await importRepoModule<ObservabilityPkgModule>("packages/observability/index.mjs", ctx.repoRoot);
    auxAccess = verifyProjectTraceAuxiliaryAccess({
      cwd: resolvedCwd,
      obsCfg: effectiveObsCfg,
      memCfg: effectiveMemCfg,
      obsMod: obsModRef,
      env,
      sessionId
    });
    const sessState = auxAccess.sessionMap.get(sessionId);
    if (
      sessState &&
      (sessState.status === "conflict" || sessState.cwdNorm !== auxAccess.targetCwdNorm)
    ) {
      return { found: false, sessionId, messages: [], toolIoByCallId: {} };
    }
  } catch {
    // catch-ok: fallback check continues safely if obsMod fails to load
  }

  const sessionFile = findLocalSessionFile(resolvedCwd, sessionId, ctx.piAgentHomeDir, env);
  if (sessionFile && fs.existsSync(sessionFile)) {
    try {
      const raw = fs.readFileSync(sessionFile, "utf8");
      const entries: Array<Record<string, any>> = [];
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === "object") entries.push(parsed);
        } catch {
          // catch-ok: 跳过损坏行
        }
      }
      const extracted = extractTraceTranscriptFromEntries(entries, {
        sessionId,
        startedAt: input.startedAt,
        endedAt: input.endedAt,
        objective: input.objective,
        entryIds: input.entryIds
      });
      if (extracted.found) return extracted;
    } catch {
      // catch-ok: 回落到 memory transcript
    }
  }

  // 次级回落：项目记忆目录 memory/transcripts/<sessionId>.jsonl 及 .jsonl.1 归档
  try {
    if (!obsModRef) {
      obsModRef = await importRepoModule<ObservabilityPkgModule>("packages/observability/index.mjs", ctx.repoRoot);
    }
    if (!auxAccess) {
      auxAccess = verifyProjectTraceAuxiliaryAccess({
        cwd: resolvedCwd,
        obsCfg: effectiveObsCfg,
        memCfg: effectiveMemCfg,
        obsMod: obsModRef,
        env,
        sessionId
      });
    }
    if (!auxAccess.allowed) {
      return { found: false, sessionId, messages: [], toolIoByCallId: {} };
    }
    const snapDir = auxAccess.telemetryDir;
    const candidateDirs = listMemoryTranscriptCandidateDirs(
      resolvedCwd,
      effectiveObsCfg,
      effectiveMemCfg,
      snapDir
    );
    const sanitizedId = sanitizeMemoryTranscriptSessionId(sessionId);
    const idCandidates = sanitizedId !== sessionId ? [sessionId, sanitizedId] : [sessionId];

    const targetStartMs = parseTimestampMs(input.startedAt);
    const targetEndMs = parseTimestampMs(input.endedAt) || targetStartMs;
    const targetObj = String(input.objective ?? "").trim();

    let matched = null as Record<string, any> | null;
    let bestScore = Number.NEGATIVE_INFINITY;

    for (const dir of candidateDirs) {
      if (!fs.existsSync(dir)) continue;
      for (const sid of idCandidates) {
        const activeFile = path.join(dir, `${sid}.jsonl`);
        const archiveFile = path.join(dir, `${sid}.jsonl.1`);
        const filesToRead = [archiveFile, activeFile].filter((f) => fs.existsSync(f));
        if (filesToRead.length === 0) continue;

        for (const filePath of filesToRead) {
          const raw = fs.readFileSync(filePath, "utf8");
          for (const line of raw.split(/\r?\n/)) {
            if (!line.trim()) continue;
            try {
              const row = JSON.parse(line) as Record<string, any>;
              const tsMs = parseTimestampMs(row.timestamp);
              const prompt = String(row.userPrompt ?? "").trim();
              const objMatch = Boolean(
                targetObj &&
                  prompt &&
                  (prompt === targetObj || prompt.startsWith(targetObj) || targetObj.startsWith(prompt.slice(0, 60)))
              );
              const delta = targetEndMs > 0 && tsMs > 0 ? Math.abs(tsMs - targetEndMs) : Number.POSITIVE_INFINITY;
              let score = Number.NEGATIVE_INFINITY;
              if (objMatch) {
                score = 1000 + (Number.isFinite(delta) ? Math.max(0, 200 - delta / 1000) : 0);
              } else if (delta <= 10_000) {
                score = 500 + Math.max(0, 200 - delta / 1000);
              } else if (!targetObj && !targetEndMs) {
                score = 100;
              }
              if (score > bestScore) {
                bestScore = score;
                matched = row;
              }
            } catch {
              // catch-ok: skip malformed line
            }
          }
        }
        if (matched) break;
      }
      if (matched) break;
    }

    if (matched) {
      const userPrompt = clipTranscriptText(String(matched.userPrompt ?? ""), MAX_TRANSCRIPT_TEXT_CHARS);
      const finalReply = clipTranscriptText(String(matched.assistantSummary ?? ""), MAX_TRANSCRIPT_TEXT_CHARS);
      const ts = String(matched.timestamp ?? input.endedAt ?? "");
      const messages: TraceTranscriptMessage[] = [];
      if (userPrompt) messages.push({ id: "mem-user", role: "user", timestamp: ts, text: userPrompt });
      if (finalReply) messages.push({ id: "mem-assistant", role: "assistant", timestamp: ts, text: finalReply });
      return {
        found: true,
        sessionId,
        source: "memory-transcript",
        matchMode: "memory-transcript",
        ...(userPrompt ? { userPrompt } : {}),
        ...(finalReply ? { finalReply } : {}),
        messages,
        ...(finalReply
          ? {
              turnOutputs: [
                {
                  turnIndex: 0,
                  timestamp: ts,
                  text: finalReply,
                  toolCallIds: []
                }
              ]
            }
          : {}),
        toolIoByCallId: {}
      };
    }
  } catch {
    // catch-ok: ignore fallback error
  }

  return { found: false, sessionId, messages: [], toolIoByCallId: {} };
}
