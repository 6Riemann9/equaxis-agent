import { autoAnchor, cleanAnchors, detectMemoryDrift } from "./drift.mjs";
export { isMemoryExpired, parseFrontmatter } from "./scanner.mjs";
export { resolveCrossProjectMemoryRoot, resolveMemoryProjectRoot } from "./paths.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  DREAM_DEFAULTS,
  MEMORY_LIMITS,
  MEMORY_PORT_VERSION,
  MEMORY_TYPES,
  assertMemoryPort,
  createEmptyMemoryStats,
  isValidMemoryType
} from "#protocol/memory-port";
import {
  BRANCH_LINEAGE_FILE,
  REWIND_QUARANTINE_DIR,
  clearNoteProvenance,
  computeBranchVisibility,
  moveNoteProvenance,
  promoteNoteToProject,
  readBranchLineage,
  recordNoteProvenance,
  recordSessionFork,
  rollbackSessionMemoryTail,
  syncSessionMemoryFork,
  syncSessionMemoryRewind as syncSessionMemoryRewindRaw
} from "./branch-lineage.mjs";
import {
  buildMemoryIndexContent,
  checkDreamGates,
  listDreamHistory,
  rollbackDreamCycle,
  runDreamCycle,
  validateDreamCommand
} from "./dreamer.mjs";
import { assertMemoryPathInside, projectSlugForRoot, resolveGitCommonRoot, resolveMemoryRoot } from "./paths.mjs";
import { findRelevantMemories, searchMemories } from "./retriever.mjs";
import { describeMemoryAge, isMemoryExpired, readMemoryIndex, scanMemoryFiles } from "./scanner.mjs";
import { containsSecretText, redactSecretText } from "./secrets.mjs";
import {
  atomicWriteFile,
  checkMemoryFileByteLimit,
  checkMemoryTargetSafety,
  countMemoryFiles,
  ensureMemoryLayout,
  executeMemoryCommand,
  isCountedMemoryPath,
  isProtectedMemoryTarget,
  withMemoryWriteLock
} from "./store.mjs";
import {
  appendTranscriptTurn,
  forkTranscriptTurns,
  listTranscriptSessions,
  readRecentTranscripts,
  rewindTranscriptTurns
} from "./transcripts.mjs";
import { buildWikiGraph, queryWikiEntity } from "./wiki-graph.mjs";

function rebuildMemoryIndexLocked(memoryRoot, nowMs = Date.now()) {
  return withMemoryWriteLock(memoryRoot, () => {
    const files = scanMemoryFiles(memoryRoot, {
      maxFiles: Infinity,
      includeWiki: true,
      now: nowMs
    });
    const existingIdx = readMemoryIndex(memoryRoot);
    const nextIndex = buildMemoryIndexContent({
      existingIndexRaw: existingIdx.content,
      files
    });
    atomicWriteFile(path.join(memoryRoot, "MEMORY.md"), nextIndex);
    return nextIndex;
  });
}

/**
 * Resolve project memory root and synchronize a session rewind (rebuilding `MEMORY.md` by default when notes are rolled back).
 */
export function syncSessionMemoryRewind(opts = {}) {
  const { rebuildIndex, now, ...rest } = opts ?? {};
  const effectiveNow = typeof now === "function" ? now : () => (now ?? Date.now());
  const effectiveRebuild =
    rebuildIndex === undefined
      ? (root) => rebuildMemoryIndexLocked(root, Number(effectiveNow()))
      : rebuildIndex;
  return syncSessionMemoryRewindRaw({
    ...rest,
    now: effectiveNow,
    rebuildIndex: effectiveRebuild
  });
}

export {
  BRANCH_LINEAGE_FILE,
  REWIND_QUARANTINE_DIR,
  appendTranscriptTurn,
  assertMemoryPathInside,
  buildMemoryIndexContent,
  buildWikiGraph,
  checkDreamGates,
  computeBranchVisibility,
  containsSecretText,
  describeMemoryAge,
  detectMemoryDrift,
  executeMemoryCommand,
  findRelevantMemories,
  forkTranscriptTurns,
  listDreamHistory,
  listTranscriptSessions,
  projectSlugForRoot,
  promoteNoteToProject,
  queryWikiEntity,
  readBranchLineage,
  readMemoryIndex,
  readRecentTranscripts,
  recordNoteProvenance,
  recordSessionFork,
  redactSecretText,
  resolveGitCommonRoot,
  resolveMemoryRoot,
  rewindTranscriptTurns,
  rollbackDreamCycle,
  rollbackSessionMemoryTail,
  runDreamCycle,
  scanMemoryFiles,
  searchMemories,
  syncSessionMemoryFork,
  validateDreamCommand
};

export {
  cosineSimilarity,
  createHybridMemoryIndex,
  detectSqliteFts5Support,
  embedTextLocal,
  hybridSearchEntries
} from "./hybrid-search.mjs";

export {
  CROSS_PROJECT_CATEGORIES,
  CROSS_PROJECT_GRAPH_FILE,
  CROSS_PROJECT_RELATIONS,
  computeDecayedConfidence,
  consolidateCrossProjectDream,
  forgetEntity,
  forgetSession,
  isProjectAuthorized,
  normalizeAuthorizedProjects,
  readCrossProjectGraph,
  searchCrossProjectMemory,
  upsertCrossProjectEdge,
  upsertCrossProjectNode
} from "./cross-project-graph.mjs";

function mapHallToMemoryType(rawType, rawHall) {
  const candidate = String(rawType ?? "").trim().toLowerCase();
  if (isValidMemoryType(candidate)) return candidate;
  switch (String(rawHall ?? "").trim().toLowerCase()) {
    case "hall_preferences":
      return "user";
    case "hall_advice":
      return "feedback";
    case "hall_events":
      return "reference";
    case "hall_facts":
    case "hall_discoveries":
    case "hall_general":
    default:
      return "project";
  }
}

function slugifyNoteName(raw) {
  const slug = String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (slug) return slug;
  return `note-${crypto.randomBytes(4).toString("hex")}`;
}

function formatRelevantNote(item) {
  const ageLabel = item.age?.label ?? "today";
  const unverifiedLine =
    item.sourceKind === "dream" && item.dreamVerified === false
      ? "\nNote: [dream-unverified] Synthesized during background Dreaming — verify against live code before acting."
      : "";
  const staleLine = (item.warning ? "\nNote: "+item.warning : "") +
    unverifiedLine +
    (item.rationale ? "\nRationale: "+item.rationale : "");
  return `### ${item.name} (${item.path} · type=${item.type} · updated ${ageLabel})${staleLine}\n${item.content}`;
}

/**
 * 极简 MemoryPort 空实现（零磁盘副作用）。
 */
export function createNullMemoryPort({ rootDir = "" } = {}) {
  const port = {
    version: MEMORY_PORT_VERSION,
    backend: "unconfigured",
    rootDir: String(rootDir ?? ""),
    ready: false,
    status() {
      return {
        ...createEmptyMemoryStats("unconfigured"),
        rootDir: port.rootDir,
        note: "Memory subsystem unconfigured"
      };
    },
    inspectHealth() {
      return {
        ok: true,
        initialized: false,
        rootDir: port.rootDir,
        backend: "unconfigured",
        totalMemories: 0,
        notesCount: 0,
        wikiCount: 0,
        totalEntities: 0,
        totalFacts: 0,
        brokenLinks: 0,
        indexExists: false,
        indexLines: 0,
        indexBytes: 0,
        indexTruncated: false,
        indexWarning: "",
        locked: false,
        staleLock: false,
        newSessionsSinceDream: 0,
        lastDreamAt: null,
        warnings: [],
        detail: "backend=unconfigured"
      };
    },
    async recall() {
      return [];
    },
    async remember() {
      return {
        ok: false,
        stored: false,
        reason: "memory_not_configured"
      };
    },
    async search() {
      return [];
    },
    async graphSnapshot() {
      return {
        nodes: [],
        edges: []
      };
    },
    async queryEntity() {
      return null;
    },
    executeToolCommand() {
      return {
        ok: false,
        code: "UNCONFIGURED",
        error: "Memory backend is unconfigured."
      };
    },
    async loadInjectedContext() {
      return {
        empty: true,
        index: { exists: false, content: "", rawLines: 0, rawBytes: 0, truncated: false, truncatedBy: null, warning: "" },
        indexHash: "",
        indexIncluded: false,
        relevant: [],
        text: "",
        truncated: false,
        chars: 0
      };
    },
    recordTurn() {
      return { ok: false, skipped: true, reason: "memory_not_configured" };
    },
    checkDreamGates() {
      return {
        shouldRun: false,
        timeOk: false,
        sessionOk: false,
        lockOk: true,
        reasons: ["memory_not_configured"],
        locked: false,
        staleLock: false,
        newSessions: 0,
        lastDreamAt: null,
        lastDreamMs: 0
      };
    },
    async dream() {
      return { ok: true, ran: false, skippedReason: "memory_not_configured" };
    },
    rollbackDream() {
      return { ok: false, code: "UNCONFIGURED", error: "Memory backend is unconfigured." };
    },
    dreamHistory() {
      return [];
    },
    promoteNote() {
      return { ok: false, code: "UNCONFIGURED", error: "Memory backend is unconfigured." };
    },
    rewindSession() {
      return { ok: true, skipped: true, transcriptsPruned: 0, notesRolledBack: [], quarantineDir: null };
    },
    forkSession() {
      return { ok: true, skipped: true, transcriptsCopied: 0 };
    },
    async dispose() {
      // no-op
    }
  };
  return assertMemoryPort(port);
}

/**
 * 创建符合 Anthropic Engineering 四层架构的纯文件式 MemoryPort：
 * Layer 1 Transcripts → Layer 2 Notes (YAML frontmatter) → Layer 3 Markdown Wiki → Layer 4 MEMORY.md 索引。
 * 所有只读查询在目录尚未初始化时零磁盘副作用。
 */
export function createFileMemoryPort(options = {}) {
  const {
    cwd = process.cwd(),
    rootDir = "",
    storage = "project-global",
    homeDir,
    env = process.env,
    execFileSyncImpl,
    sideQuery = null,
    consolidateModel = null,
    minIntervalHours = DREAM_DEFAULTS.MIN_INTERVAL_HOURS,
    minNewSessions = DREAM_DEFAULTS.MIN_NEW_SESSIONS,
    staleLockMs = DREAM_DEFAULTS.STALE_LOCK_MS,
    maxFiles = MEMORY_LIMITS.MAX_MEMORY_FILES,
    maxFileBytes = MEMORY_LIMITS.MAX_FILE_BYTES,
    now = () => Date.now()
  } = options;

  const memoryRoot = resolveMemoryRoot({
    cwd,
    rootDir,
    storage,
    homeDir,
    env,
    execFileSyncImpl
  });

  const getNowMs = () => (typeof now === "function" ? Number(now()) : Number(now) || Date.now());

  const scanSnapshot = (nowVal) => scanMemoryFiles(memoryRoot, { maxFiles: Infinity, includeWiki: true, now: nowVal });
  /** 仅对 Top-K 命中结果执行按需代码漂移校验，避免每轮对全量历史笔记运行同步 git diff。 */
  const applyDriftToResults = (items) => {
    if (!Array.isArray(items) || items.length === 0) return items;
    const checked = detectMemoryDrift(items, cwd);
    return checked.map((item) => {
      if (!item.drift) return item;
      return {
        ...item,
        stale: item.drift.stale ?? item.stale,
        warning: item.drift.warning ?? item.warning
      };
    });
  };
  const inspectHealth = () => {
    const nowMs = getNowMs();
    const initialized = fs.existsSync(memoryRoot);
    const index = readMemoryIndex(memoryRoot);
    const files = scanMemoryFiles(memoryRoot, { maxFiles: Infinity, includeWiki: true, now: nowMs });
    const graph = buildWikiGraph(memoryRoot, { limit: 500, maxFiles: Infinity, now: nowMs });
    const gates = checkDreamGates(memoryRoot, {
      minIntervalHours,
      minNewSessions,
      staleLockMs,
      now: nowMs
    });

    const notesCount = files.filter((f) => f.area !== "wiki").length;
    const wikiCount = files.filter((f) => f.area === "wiki").length;
    const warnings = [];
    if (index.truncated) warnings.push(index.warning);
    if (gates.staleLock) warnings.push("stale .dream.lock detected");
    if (graph.brokenLinks.length > 0) warnings.push(`${graph.brokenLinks.length} broken wiki link(s)`);

    return {
      ok: true,
      initialized,
      rootDir: memoryRoot,
      backend: "file",
      totalMemories: files.length,
      notesCount,
      wikiCount,
      totalEntities: graph.nodes.length,
      totalFacts: graph.edges.length,
      brokenLinks: graph.brokenLinks.length,
      indexExists: index.exists,
      indexLines: index.rawLines,
      indexBytes: index.rawBytes,
      indexTruncated: index.truncated,
      indexWarning: index.warning,
      locked: gates.locked,
      staleLock: gates.staleLock,
      newSessionsSinceDream: gates.newSessions,
      lastDreamAt: gates.lastDreamAt,
      warnings,
      detail: initialized
        ? `backend=file · notes=${notesCount} · wiki=${wikiCount} · index=${index.rawLines}L/${index.rawBytes}B`
        : `backend=file · not initialized yet (${memoryRoot})`
    };
  };

  const port = {
    version: MEMORY_PORT_VERSION,
    backend: "file",
    rootDir: memoryRoot,
    ready: true,

    status() {
      const nowMs = getNowMs();
      const initialized = fs.existsSync(memoryRoot);
      const index = readMemoryIndex(memoryRoot);
      const files = scanMemoryFiles(memoryRoot, { maxFiles: Infinity, includeWiki: true, now: nowMs });
      const graph = buildWikiGraph(memoryRoot, { limit: 500, maxFiles: Infinity, now: nowMs });
      const { sessions } = listTranscriptSessions(memoryRoot);
      const gates = checkDreamGates(memoryRoot, {
        minIntervalHours,
        minNewSessions,
        staleLockMs,
        now: nowMs
      });

      const types = new Set(files.map((f) => f.type));
      return {
        ...createEmptyMemoryStats("file"),
        ok: true,
        ready: true,
        rootDir: memoryRoot,
        initialized,
        totalMemories: files.length,
        notesCount: files.filter((f) => f.area !== "wiki").length,
        wikiCount: files.filter((f) => f.area === "wiki").length,
        totalEntities: graph.nodes.length,
        totalFacts: graph.edges.length,
        brokenLinks: graph.brokenLinks.length,
        wings: types.size,
        indexLines: index.rawLines,
        indexBytes: index.rawBytes,
        indexTruncated: index.truncated,
        sessionsCount: sessions.length,
        newSessionsSinceDream: gates.newSessions,
        lastDreamAt: gates.lastDreamAt
      };
    },

    async recall(query, opts = {}) {
      const hits = await findRelevantMemories(memoryRoot, query, {
        files: scanSnapshot(opts.now ?? getNowMs()),
        maxFiles: opts.limit ?? MEMORY_LIMITS.MAX_RELEVANT_FILES,
        sideQuery: opts.sideQuery ?? sideQuery,
        alreadyLoaded: opts.alreadyLoaded,
        now: opts.now ?? getNowMs()
      });
      return applyDriftToResults(hits);
    },

    async search(query, opts = {}) {
      const hits = searchMemories(memoryRoot, query, {
        files: scanSnapshot(opts.now ?? getNowMs()),
        limit: opts.limit ?? 10,
        types: opts.types ?? (opts.wing ? [opts.wing] : null),
        now: opts.now ?? getNowMs()
      });
      return applyDriftToResults(hits);
    },

    async remember(entry = {}) {
      const content = String(entry.content ?? entry.file_text ?? "").trim();
      if (!content) {
        return { ok: false, stored: false, reason: "empty_content" };
      }
      if (containsSecretText(content)) {
        return { ok: false, stored: false, reason: "secret_detected" };
      }

      const type = mapHallToMemoryType(entry.type, entry.hall);
      const title = String(entry.name ?? entry.title ?? content.split(/\r?\n/)[0].slice(0, 64)).trim();
      const description = String(entry.description ?? content.replace(/\s+/g, " ").slice(0, 140)).trim();
      const targetRel = entry.path
        ? String(entry.path)
        : `notes/${slugifyNoteName(title)}.md`;
      const nowIso = new Date(getNowMs()).toISOString().slice(0, 10);

      const prechecked = assertMemoryPathInside(memoryRoot, targetRel);
      const isForbiddenRememberPath = (rel) => {
        const lower = String(rel ?? "").replace(/\\/g, "/").toLowerCase();
        return (
          isProtectedMemoryTarget(rel) ||
          lower === "memory.md" ||
          lower === "transcripts" ||
          lower.startsWith("transcripts/")
        );
      };
      const preSafety = checkMemoryTargetSafety(memoryRoot, prechecked, { rejectSymlinkLeaf: true });
      if (
        !preSafety.ok ||
        isForbiddenRememberPath(prechecked.relPath) ||
        isForbiddenRememberPath(preSafety.realRelPath)
      ) {
        return { ok: false, stored: false, reason: "forbidden_path" };
      }

      const tagsLine = Array.isArray(entry.tags) && entry.tags.length
        ? `\ntags: [${entry.tags.map((t) => JSON.stringify(String(t))).join(", ")}]`
        : "";
      const anchorCommit=entry.anchorCommit??entry.anchor_commit;
      const anchors=cleanAnchors({...entry,anchorCommit:anchorCommit==="auto"?autoAnchor(cwd):anchorCommit},cwd);
      const assertionLine =
        entry.assertionKind === "user_explicit" || entry.assertionKind === "model_inferred"
          ? [`assertionKind: ${entry.assertionKind}`]
          : [];
      const expiresLine =
        typeof entry.expiresAt === "string" && Number.isFinite(Date.parse(entry.expiresAt))
          ? [`expiresAt: ${new Date(Date.parse(entry.expiresAt)).toISOString()}`]
          : [];
      const pinnedLine = typeof entry.pinned === "boolean" ? [`pinned: ${entry.pinned ? "true" : "false"}`] : [];
      const fileText = [
        "---",
        `name: ${JSON.stringify(title)}`,
        `description: ${JSON.stringify(description)}`,
        `type: ${type}`,
        `updatedAt: ${nowIso}${tagsLine}`,
        ...assertionLine,
        ...expiresLine,
        ...pinnedLine,
        ...(anchors.relatedFiles ? ["relatedFiles: "+JSON.stringify(anchors.relatedFiles)] : []),
        ...(anchors.anchorCommit ? ["anchorCommit: "+anchors.anchorCommit] : []),
        ...(anchors.rationale ? ["rationale: "+JSON.stringify(anchors.rationale)] : []),
        "---",
        "",
        content,
        ""
      ].join("\n");
      if (containsSecretText(fileText)) {
        return { ok: false, stored: false, reason: "secret_detected" };
      }

      const byteLimit = Number(entry.maxFileBytes ?? maxFileBytes);
      const byteCheck = checkMemoryFileByteLimit(fileText, byteLimit);
      if (!byteCheck.ok) {
        return { ok: false, stored: false, reason: "file_too_large" };
      }

      const fileLimit = Number(entry.maxFiles ?? maxFiles);
      const checked = withMemoryWriteLock(memoryRoot, () => {
        const lockedPre = assertMemoryPathInside(memoryRoot, prechecked.relPath);
        const lockedPreSafety = checkMemoryTargetSafety(memoryRoot, lockedPre, { rejectSymlinkLeaf: true });
        if (
          !lockedPreSafety.ok ||
          isForbiddenRememberPath(lockedPre.relPath) ||
          isForbiddenRememberPath(lockedPreSafety.realRelPath)
        ) {
          return { forbidden: true };
        }
        const alreadyExists = fs.existsSync(lockedPre.realPath);
        if (!alreadyExists && isCountedMemoryPath(lockedPre.relPath)) {
          if (countMemoryFiles(memoryRoot) >= fileLimit) {
            return { limitExceeded: true };
          }
        }
        ensureMemoryLayout(memoryRoot);
        const targetChecked = assertMemoryPathInside(memoryRoot, lockedPre.relPath);
        const targetSafety = checkMemoryTargetSafety(memoryRoot, targetChecked, { rejectSymlinkLeaf: true });
        if (
          !targetSafety.ok ||
          isForbiddenRememberPath(targetChecked.relPath) ||
          isForbiddenRememberPath(targetSafety.realRelPath)
        ) {
          return { forbidden: true };
        }
        atomicWriteFile(targetChecked.realPath, fileText);
        clearNoteProvenance(memoryRoot, targetChecked.relPath);
        const files = scanMemoryFiles(memoryRoot, { maxFiles: Infinity, includeWiki: true, now: getNowMs() });
        const existingIdx = readMemoryIndex(memoryRoot);
        const nextIndex = buildMemoryIndexContent({
          existingIndexRaw: existingIdx.content,
          files
        });
        atomicWriteFile(path.join(memoryRoot, "MEMORY.md"), nextIndex);
        return targetChecked;
      });
      if (checked?.forbidden) {
        return { ok: false, stored: false, reason: "forbidden_path" };
      }
      if (checked?.limitExceeded) {
        return { ok: false, stored: false, reason: "limit_exceeded" };
      }

      return {
        ok: true,
        stored: true,
        path: `/memories/${checked.relPath}`,
        relPath: checked.relPath,
        type
      };
    },

    async graphSnapshot(opts = {}) {
      return buildWikiGraph(memoryRoot, {
        limit: opts.limit ?? 120,
        maxFiles: opts.maxFiles ?? Infinity,
        now: opts.now ?? getNowMs()
      });
    },

    async queryEntity(name) {
      return queryWikiEntity(memoryRoot, name, { now: getNowMs() });
    },

    executeToolCommand(input, opts = {}) {
      const provenance =
        opts?.provenance && typeof opts.provenance === "object" && !Array.isArray(opts.provenance)
          ? opts.provenance
          : null;
      const res = executeMemoryCommand(memoryRoot, input, {
        cwd,
        now: getNowMs,
        maxFiles,
        maxFileBytes,
        provenance
      });
      if (res?.ok && input?.command === "create" && /^(?:notes|wiki)\/.+\.md$/i.test(res.relPath)) {
        if (typeof provenance?.sourceSession === "string" && provenance.sourceSession.trim()) {
          recordNoteProvenance(memoryRoot, res.relPath, {
            sourceSession: provenance.sourceSession,
            sourceEntryId: provenance.sourceEntryId ?? "",
            createdAtMs: getNowMs(),
            promoted: Boolean(provenance.promoted)
          });
        } else {
          clearNoteProvenance(memoryRoot, res.relPath);
        }
      } else if (res?.ok && input?.command === "delete" && res.relPath) {
        clearNoteProvenance(memoryRoot, res.relPath);
      } else if (res?.ok && input?.command === "rename" && res.oldPath && res.newPath) {
        moveNoteProvenance(memoryRoot, res.oldPath, res.newPath);
      }
      return res;
    },

    async loadInjectedContext({
      prompt = "",
      maxLines = MEMORY_LIMITS.MAX_INDEX_LINES,
      maxBytes = MEMORY_LIMITS.MAX_INDEX_BYTES,
      maxRelevant = MEMORY_LIMITS.MAX_RELEVANT_FILES,
      maxChars = 8000,
      alreadyLoaded = [],
      includeIndex = true,
      previousIndexHash = "",
      crossProjectText = "",
      sessionId = "",
      ancestorSessionIds = [],
      branchEntryIds = null,
      sideQuery: turnSideQuery = sideQuery
    } = {}) {
      const nowMs = getNowMs();
      const budget=Math.max(0,Math.floor(Number(maxChars) || 8000));
      const shared = crossProjectText ? ("\n"+crossProjectText).slice(0,Math.floor(budget*0.3)) : "";
      const index = readMemoryIndex(memoryRoot, { maxLines:Math.min(MEMORY_LIMITS.MAX_INDEX_LINES,maxLines), maxBytes:Math.min(MEMORY_LIMITS.MAX_INDEX_BYTES,maxBytes) });
      const indexContent = index.exists ? index.content.trim() : "";
      const indexHash = indexContent
        ? crypto.createHash("sha256").update(indexContent, "utf8").digest("hex").slice(0, 16)
        : "";
      // 单次轻量扫盘（不做全仓同步 git diff），过滤已过期非 pinned 记忆，仅对 Top-K 做按需漂移校验
      const files = scanSnapshot(nowMs).filter((f) => !isMemoryExpired(f, nowMs));

      if (!shared && !index.exists && files.length === 0) {
        return {
          empty: true,
          index,
          indexHash,
          indexIncluded: false,
          relevant: [],
          text: "",
          truncated: false,
          chars: 0
        };
      }

      const visibility = computeBranchVisibility(memoryRoot, {
        sessionId,
        ancestorSessionIds,
        branchEntryIds,
        files
      });

      const shouldIncludeIndex =
        Boolean(indexContent) &&
        includeIndex !== false &&
        !(
          previousIndexHash &&
          (previousIndexHash === indexHash || previousIndexHash === "__legacy_injected__")
        );

      const rawRelevant = String(prompt ?? "").trim() && files.length > 0
        ? await findRelevantMemories(memoryRoot, prompt, {
            maxFiles: maxRelevant,
            sideQuery: turnSideQuery,
            alreadyLoaded,
            hiddenPaths: visibility.hiddenNotePaths,
            files,
            now: nowMs
          })
        : [];
      const relevant = applyDriftToResults(rawRelevant);

      if (!shared && !shouldIncludeIndex && relevant.length === 0) {
        return {
          empty: true,
          index,
          indexHash,
          indexIncluded: false,
          relevant: [],
          text: "",
          truncated: false,
          chars: 0
        };
      }

      const parts = ["<equaxis_memory>"];
      if (shouldIncludeIndex) {
        parts.push(
          `Persistent project memory lives at ${memoryRoot} (tool path prefix: /memories).`,
          `Note types: ${MEMORY_TYPES.join(" | ")}. Use the \`memory\` tool (view, create, str_replace, insert, delete, rename) to maintain concise notes and cross-linked wiki pages.`,
          "Memory is a hint, not live truth — verify past claims against current files, symbols, and git state before relying on them.",
          "",
          "## MEMORY.md",
          indexContent
        );
        if (index.truncated) {
          parts.push("", index.warning);
        }
        if (relevant.length > 0) {
          parts.push("", "## Relevant Notes", ...relevant.map(formatRelevantNote));
        }
      } else if (relevant.length) {
        parts.push("## Relevant Notes", ...relevant.map(formatRelevantNote));
      }

      const openTag = "<equaxis_memory>";
      const closeTag = "\n</equaxis_memory>";
      const truncNotice = "\n[truncated to memory context budget]";
      const ending = shared + closeTag;
      const body = parts.join("\n");
      const truncatedByBudget = body.length + ending.length > budget;
      let text;
      if (!truncatedByBudget) {
        text = body + ending;
      } else {
        // 截断预算时严格保底闭合 </equaxis_memory> 标签，防止切飞闭合标签导致下游控制块剥离失效
        const effectiveBudget = Math.max(budget, openTag.length + closeTag.length);
        let sharedPart = shared;
        let noticePart = truncNotice;
        if (openTag.length + noticePart.length + sharedPart.length + closeTag.length > effectiveBudget) {
          sharedPart = sharedPart.slice(0, Math.max(0, effectiveBudget - openTag.length - noticePart.length - closeTag.length));
        }
        if (openTag.length + noticePart.length + sharedPart.length + closeTag.length > effectiveBudget) {
          noticePart = "";
        }
        const suffix = noticePart + sharedPart + closeTag;
        const maxBodyLen = Math.max(openTag.length, effectiveBudget - suffix.length);
        text = body.slice(0, maxBodyLen) + suffix;
      }

      return {
        empty: false,
        index,
        indexHash,
        indexIncluded: shouldIncludeIndex,
        relevant,
        text,
        truncated: (shouldIncludeIndex && index.truncated) || truncatedByBudget,
        chars: text.length
      };
    },

    recordTurn(turn) {
      return appendTranscriptTurn(memoryRoot, turn);
    },

    checkDreamGates(opts = {}) {
      return checkDreamGates(memoryRoot, {
        minIntervalHours,
        minNewSessions,
        staleLockMs,
        now: getNowMs(),
        ...opts
      });
    },

    async dream(opts = {}) {
      return await runDreamCycle(memoryRoot, {
        cwd,
        minIntervalHours,
        minNewSessions,
        staleLockMs,
        consolidateModel,
        now: getNowMs,
        ...opts
      });
    },

    rollbackDream(opts = {}) {
      return rollbackDreamCycle(memoryRoot, { now: getNowMs, ...opts });
    },

    dreamHistory(opts = {}) {
      return listDreamHistory(memoryRoot, opts);
    },

    promoteNote(relPath) {
      return promoteNoteToProject(memoryRoot, relPath, { maxFileBytes });
    },

    rewindSession(opts = {}) {
      const { rebuildIndex, now: rewindNow, ...rest } = opts ?? {};
      const effectiveNow = typeof rewindNow === "function" ? rewindNow : () => (rewindNow ?? getNowMs());
      const effectiveRebuild =
        rebuildIndex === undefined
          ? (root) => rebuildMemoryIndexLocked(root, Number(effectiveNow()))
          : rebuildIndex;
      return rollbackSessionMemoryTail(memoryRoot, {
        ...rest,
        rebuildIndex: effectiveRebuild,
        now: effectiveNow
      });
    },

    forkSession(opts = {}) {
      return recordSessionFork(memoryRoot, opts);
    },

    inspectHealth,

    async dispose() {
      // 无常驻后台进程需要释放
    }
  };

  return assertMemoryPort(port);
}
