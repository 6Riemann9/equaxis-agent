import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  DesktopSessionInfo,
  DesktopSettings,
  ExecutionEnv,
  InlineReviewComment,
  PermissionMode,
  SessionDetailPayload
} from "../../shared/protocol.js";
import {
  deriveSessionTitleFromMessage,
  isPlaceholderSessionName,
  stripEquaxisControlBlocks
} from "../../shared/session-naming.js";
import { isSameFsPath, normalizeFsPath } from "../../shared/path-utils.js";
import type { AgentBackendKind } from "../agent-backend.js";
import type { HubDaemonClient, HubSessionSummary } from "../hub-daemon-client.js";
import { readDefaultMainModel } from "../model-config-service.js";
import type { NativeClient } from "../native-client.js";
import {
  buildPlanModeSystemConstraint,
  formatInlineReviewCommentsForPrompt,
  validatePermissionModeChange
} from "../permission-modes.js";
import { readDesktopSettings } from "../desktop-settings.js";
import type { ProjectRuntimeOverrides } from "../projects-service.js";
import type { EquaxisServices } from "../equaxis-services.js";
import {
  encodeSessionDirName,
  ensureDesktopGitInfoExcludeRules,
  resolveEquaxisUserHomeDir,
  resolvePiAgentDir
} from "../settings/shared.js";
import { buildMissingWorkspaceError, isExistingDirectory } from "../pi-rpc-transport.js";
import { validateExecutionEnv, validateSshHost } from "./config-signature.js";
import {
  extractProjectionMessagesWithEntryId,
  mapSessionMessagesToChat,
  type SessionProjectionWithEntries
} from "./message-mapper.js";
import type {
  InMemorySessionRecord,
  ManagedSessionRuntime,
  PiCodingAgentWithSessions,
  PiSessionInfoRaw
} from "./types.js";

const execFileAsync = promisify(execFile);

export function sanitizeBranchSegment(raw: string): string {
  return raw
    .trim()
    .replace(/[^A-Za-z0-9._/-]+/g, "-")
    .replace(/^\/+|\/+$/g, "");
}

export function isSameOrInsidePath(rootDir: string, candidatePath: string): boolean {
  const normRoot = normalizeFsPath(rootDir);
  const normCandidate = normalizeFsPath(candidatePath);
  const rel = path.relative(normRoot, normCandidate);
  if (rel === "") return true;
  if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
  return true;
}

export function resolveExistingOrNearestReal(targetPath: string): string {
  try {
    return fs.realpathSync.native(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export function getPiSessionsRootDir(piAgentHomeDir?: string): string {
  return resolveExistingOrNearestReal(path.join(resolvePiAgentDir(piAgentHomeDir), "sessions"));
}

export { encodeSessionDirName };

export function getEncodedSessionDirForCwd(cwd: string, piAgentHomeDir?: string): string {
  return path.join(getPiSessionsRootDir(piAgentHomeDir), encodeSessionDirName(cwd));
}

function deduplicateAndSortSessions(items: PiSessionInfoRaw[]): PiSessionInfoRaw[] {
  const seen = new Map<string, PiSessionInfoRaw>();
  for (const item of items) {
    const key = item.id || path.resolve(item.path);
    if (!seen.has(key)) {
      seen.set(key, item);
    }
  }
  return [...seen.values()].sort((a, b) => {
    const ta = a.modified instanceof Date ? a.modified.getTime() : Date.parse(String(a.modified ?? "")) || 0;
    const tb = b.modified instanceof Date ? b.modified.getTime() : Date.parse(String(b.modified ?? "")) || 0;
    return tb - ta;
  });
}

/** 按指定 Agent 主目录安全枚举单工作区持久化会话，绝不静默回落到宿主 `~/.pi/agent/sessions`。 */
export async function listSessionsForCwdSafe(
  SessionManager: PiCodingAgentWithSessions["SessionManager"],
  cwd: string,
  piAgentHomeDir?: string
): Promise<PiSessionInfoRaw[]> {
  const resolvedCwd = path.resolve(cwd);
  if (typeof SessionManager.list === "function" && SessionManager.list.length < 2) {
    return await SessionManager.list(resolvedCwd);
  }
  const encoded = encodeSessionDirName(resolvedCwd);
  const roots = listAuthorizedPiSessionsRootDirs(piAgentHomeDir);
  const collected: PiSessionInfoRaw[] = [];
  for (const rootDir of roots) {
    const candidateDir = path.join(rootDir, encoded);
    if (!fs.existsSync(candidateDir)) continue;
    const batch = await SessionManager.list(resolvedCwd, candidateDir);
    collected.push(...batch);
  }
  return deduplicateAndSortSessions(collected);
}

/** 按指定 Agent 主目录安全枚举全部工作区持久化会话（显式按子目录调用，彻底避免回落宿主 `~/.pi/agent/sessions`）。 */
export async function listAllSessionsSafe(
  SessionManager: PiCodingAgentWithSessions["SessionManager"],
  piAgentHomeDir?: string
): Promise<PiSessionInfoRaw[]> {
  if (typeof SessionManager.listAll === "function" && SessionManager.listAll.length === 0) {
    return await SessionManager.listAll();
  }
  const roots = listAuthorizedPiSessionsRootDirs(piAgentHomeDir);
  const subDirs: string[] = [];
  const seenSubDirs = new Set<string>();
  for (const rootDir of roots) {
    if (!fs.existsSync(rootDir)) continue;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {
      // catch-ok: 不可读会话根目录时跳过当前根目录
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const fullDir = path.join(rootDir, entry.name);
      const normKey = normalizeFsPath(fullDir);
      if (seenSubDirs.has(normKey)) continue;
      seenSubDirs.add(normKey);
      subDirs.push(fullDir);
    }
  }
  if (subDirs.length === 0) return [];
  const collected: PiSessionInfoRaw[] = [];
  for (const dir of subDirs) {
    try {
      const batch = await SessionManager.listAll(dir);
      collected.push(...batch);
    } catch {
      // catch-ok: 单个项目会话子目录损坏或不可读时不中断全量扫描
    }
  }
  return deduplicateAndSortSessions(collected);
}

/** 返回授权访问的会话目录根列表（含新 `~/.equaxis/agent/sessions` 与未覆盖环境变量时的遗留 `~/.pi/agent/sessions`）。 */
export function listAuthorizedPiSessionsRootDirs(piAgentHomeDir?: string): string[] {
  const primary = getPiSessionsRootDir(piAgentHomeDir);
  const roots = [primary];
  const explicitOverride =
    !piAgentHomeDir?.trim() &&
    Boolean(process.env.EQUAXIS_AGENT_DIR?.trim() || process.env.PI_CODING_AGENT_DIR?.trim());
  if (!explicitOverride) {
    const legacy = resolveExistingOrNearestReal(
      path.join(resolveEquaxisUserHomeDir(piAgentHomeDir), ".pi", "agent", "sessions")
    );
    if (!roots.some((r) => isSameFsPath(r, legacy))) {
      roots.push(legacy);
    }
  }
  return roots;
}

export function isInsideAuthorizedSessionsRoot(targetPath: string, piAgentHomeDir?: string): boolean {
  return listAuthorizedPiSessionsRootDirs(piAgentHomeDir).some((root) =>
    isSameOrInsidePath(root, targetPath)
  );
}

async function readNativeGitStatusSafe(nativeClient: NativeClient, cwd: string) {
  try {
    return await nativeClient.gitStatus({ cwd });
  } catch {
    return null;
  }
}

export async function resolveBranchSafe(
  nativeClient: NativeClient,
  cwd: string
): Promise<string | undefined> {
  const status = await readNativeGitStatusSafe(nativeClient, cwd);
  if (status) {
    if (!status.isRepo) return undefined;
    if (status.branch) return status.branch;
  }
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      windowsHide: true,
      timeout: 2000
    });
    const branch = stdout.trim();
    return branch && branch !== "HEAD" ? branch : undefined;
  } catch {
    return undefined;
  }
}

async function readNativeGitDiffSummary(
  nativeClient: NativeClient,
  cwd: string
): Promise<string | null> {
  try {
    const diff = await nativeClient.gitDiff({ cwd });
    const lines: string[] = [];
    for (const file of diff.files.slice(0, 20)) {
      lines.push(`File: ${file.path} (${file.status}, +${file.added} -${file.removed})`);
      for (const hunk of file.hunks.slice(0, 8)) {
        lines.push(hunk.header);
        for (const line of hunk.lines.slice(0, 60)) {
          const prefix = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
          lines.push(`${prefix}${line.content}`);
        }
      }
    }
    return lines.join("\n").slice(0, 18000);
  } catch {
    return null;
  }
}

export async function buildCodeReviewPrompt(
  nativeClient: NativeClient,
  cwd: string,
  extraInstructions: string
): Promise<string> {
  let diffSummary = await readNativeGitDiffSummary(nativeClient, cwd);
  if (diffSummary === null) {
    try {
      const { stdout } = await execFileAsync("git", ["diff", "--stat"], {
        cwd,
        windowsHide: true,
        timeout: 3000
      });
      diffSummary = stdout.trim().slice(0, 12000);
    } catch {
      diffSummary = "";
    }
  }

  return [
    "Perform a focused senior-engineer code review of the current workspace changes.",
    "Check correctness, edge cases, security boundaries, resource lifecycle, and missing tests.",
    "Cite exact file paths and line numbers for every finding, ranked by severity (P0/P1/P2).",
    extraInstructions ? `Additional user focus:\n${extraInstructions}` : "",
    diffSummary
      ? `Current diff context:\n\`\`\`diff\n${diffSummary}\n\`\`\``
      : "Inspect `git status` and `git diff` in the workspace first."
  ]
    .filter(Boolean)
    .join("\n\n");
}

const USER_PREFERENCES_BLOCK_RE =
  /<equaxis_user_preferences>\r?\n[\s\S]*?\r?\n<\/equaxis_user_preferences>/gi;

/**
 * 基于当前桌面设置与项目覆盖规则构建 `<equaxis_user_preferences>` 块；全部为默认值时返回空串。
 */
export function buildUserPreferencesBlock(params: {
  desktopSettings: DesktopSettings;
  projectOverrides: ProjectRuntimeOverrides;
}): string {
  const prefParts: string[] = [];
  const workRole = params.desktopSettings.profile.workRole?.trim();
  if (workRole) {
    prefParts.push(`User role: ${workRole}`);
  }
  if (params.desktopSettings.profile.globalInstructions.trim()) {
    prefParts.push(`User instructions:\n${params.desktopSettings.profile.globalInstructions.trim()}`);
  }
  if (params.desktopSettings.cowork.globalInstructions.trim()) {
    prefParts.push(`Cowork instructions:\n${params.desktopSettings.cowork.globalInstructions.trim()}`);
  }
  if (params.projectOverrides.instructions) {
    prefParts.push(`Project instructions:\n${params.projectOverrides.instructions}`);
  }
  if (params.desktopSettings.code.outputStyle !== "default") {
    const styleGuide: Record<string, string> = {
      concise: "Keep responses terse, direct, and minimal.",
      detailed: "Provide thorough explanations, edge cases, and structured rationale.",
      technical: "Use precise engineering terminology, symbols, and verification commands."
    };
    prefParts.push(
      `Preferred output style (${params.desktopSettings.code.outputStyle}): ${styleGuide[params.desktopSettings.code.outputStyle] ?? ""}`
    );
  }
  if (!params.desktopSettings.code.summaryAndNextSteps) {
    prefParts.push("Do not append a trailing summary or suggested next steps section.");
  }
  if (prefParts.length === 0) return "";
  return `<equaxis_user_preferences>\n${prefParts.join("\n\n")}\n</equaxis_user_preferences>`;
}

/**
 * 从持久化会话 JSONL 最近一次压缩点（compaction）之后的分支末尾恢复最后注入的用户偏好块。
 * 未找到有效偏好块返回 `""`；文件缺失或不可读返回 `null`。
 */
export function extractLatestInjectedPreferencesBlock(sessionFile?: string): string | null {
  const trimmed = typeof sessionFile === "string" ? sessionFile.trim() : "";
  if (!trimmed || !fs.existsSync(trimmed)) return null;
  try {
    const raw = fs.readFileSync(trimmed, "utf8");
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const parsedEntries: Array<Record<string, any>> = [];
    let startIdx = 0;
    for (const line of lines) {
      try {
        const entry = JSON.parse(line) as Record<string, any>;
        parsedEntries.push(entry);
        if (entry?.type === "compaction") {
          startIdx = parsedEntries.length;
        }
      } catch {
        // catch-ok: 忽略末尾尚未落盘完整的半行 JSONL 记录
      }
    }

    for (let i = parsedEntries.length - 1; i >= startIdx; i -= 1) {
      const entry = parsedEntries[i];
      if (entry?.type !== "message" || entry?.message?.role !== "user") continue;
      const rawContent = entry.message.content;
      const text =
        typeof rawContent === "string"
          ? rawContent
          : Array.isArray(rawContent)
            ? rawContent
                .filter((b: any) => b?.type === "text" && typeof b?.text === "string")
                .map((b: any) => b.text)
                .join("\n")
            : "";
      if (!text) continue;
      USER_PREFERENCES_BLOCK_RE.lastIndex = 0;
      const matches = text.match(USER_PREFERENCES_BLOCK_RE);
      if (matches && matches.length > 0) {
        return matches[matches.length - 1].replace(/\r\n/g, "\n");
      }
    }
    return "";
  } catch {
    // catch-ok: 读取历史会话偏好快照失败时不阻断正常发包，回退为首轮注入
    return null;
  }
}

export async function composeAgentPromptMessage(params: {
  nativeClient: NativeClient;
  cwd: string;
  message: string;
  permissionMode: PermissionMode;
  reviewComments?: InlineReviewComment[];
  desktopSettings: DesktopSettings;
  projectOverrides: ProjectRuntimeOverrides;
  backendKind?: string;
  lastInjectedPreferencesBlock?: string;
}): Promise<string> {
  const trimmed = params.message.trim();
  let outgoing = params.message;
  if (trimmed === "/code-review" || trimmed.startsWith("/code-review ")) {
    const rest = trimmed.slice("/code-review".length).trim();
    outgoing = await buildCodeReviewPrompt(params.nativeClient, params.cwd, rest);
  }

  const reviewBlock = formatInlineReviewCommentsForPrompt(params.reviewComments);
  if (reviewBlock) {
    outgoing = `${outgoing}\n\n${reviewBlock}`;
  }

  const prefBlock = buildUserPreferencesBlock({
    desktopSettings: params.desktopSettings,
    projectOverrides: params.projectOverrides
  });
  if (prefBlock && prefBlock !== params.lastInjectedPreferencesBlock) {
    outgoing = `${prefBlock}\n\n${outgoing}`;
  }

  if (params.permissionMode === "plan" && params.backendKind !== "pi" && params.backendKind !== "hub") {
    outgoing = `${buildPlanModeSystemConstraint()}\n\nUser request:\n${outgoing}`;
  }

  return outgoing;
}

async function listHubRunningSessionsSafe(params: {
  includeHub: boolean;
  hubEnabled: boolean;
  hasHubClient: boolean;
  getOrCreateHubClient: () => HubDaemonClient;
  targetCwd?: string;
}): Promise<Map<string, HubSessionSummary>> {
  const hubRunningSessions = new Map<string, HubSessionSummary>();
  if (!params.includeHub || (!params.hubEnabled && !params.hasHubClient)) {
    return hubRunningSessions;
  }
  try {
    const client = params.getOrCreateHubClient();
    if (params.hasHubClient || (await client.isRunning())) {
      const hubSessions = await client.listSessions({ cwd: params.targetCwd });
      for (const hs of hubSessions) {
        if (hs.isRunning) {
          hubRunningSessions.set(hs.sessionId, hs);
        }
      }
    }
  } catch {
    return hubRunningSessions;
  }
  return hubRunningSessions;
}

export async function sessionsListOperation(
  ctx: {
    loadPiModule: () => Promise<PiCodingAgentWithSessions>;
    piAgentHomeDir?: string;
    nativeClient: NativeClient;
    runtimes: Map<string, ManagedSessionRuntime>;
    inMemorySessions: Map<string, InMemorySessionRecord>;
    authorizedSessionPaths: Set<string>;
    getSessionPermissionMode: (
      sessionId: string,
      cwd?: string,
      cache?: Map<string, PermissionMode>
    ) => PermissionMode;
    resolveManagedHubConfig: () => { enabled: boolean; detachOnQuit: boolean };
    hasHubClient: () => boolean;
    getOrCreateHubClient: () => HubDaemonClient;
  },
  params?: { cwd?: string; includeBranch?: boolean; includeHub?: boolean }
): Promise<DesktopSessionInfo[]> {
  const { SessionManager } = await ctx.loadPiModule();
  const targetCwd = params?.cwd ? path.resolve(params.cwd) : undefined;
  const includeBranch = params?.includeBranch !== false;
  const includeHub = params?.includeHub !== false;

  let persisted: PiSessionInfoRaw[] = [];
  try {
    persisted = targetCwd
      ? await listSessionsForCwdSafe(SessionManager, targetCwd, ctx.piAgentHomeDir)
      : await listAllSessionsSafe(SessionManager, ctx.piAgentHomeDir);
  } catch (err) {
    console.warn(
      "[agent-bridge] SessionManager.list failed:",
      err instanceof Error ? err.message : String(err)
    );
    persisted = [];
  }

  const hubConfig = ctx.resolveManagedHubConfig();
  const hubRunningSessions = await listHubRunningSessionsSafe({
    includeHub,
    hubEnabled: hubConfig.enabled,
    hasHubClient: ctx.hasHubClient(),
    getOrCreateHubClient: ctx.getOrCreateHubClient,
    targetCwd
  });

  const defaultModeCache = new Map<string, PermissionMode>();
  const byId = new Map<string, DesktopSessionInfo>();

  for (const item of persisted) {
    ctx.authorizedSessionPaths.add(path.resolve(item.path));
    const runtime = ctx.runtimes.get(item.id);
    const createdAt =
      item.created instanceof Date ? item.created.toISOString() : String(item.created);
    const updatedAt =
      item.modified instanceof Date ? item.modified.toISOString() : String(item.modified);
    const itemCwd = item.cwd || targetCwd || process.cwd();
    const cleanFirst = stripEquaxisControlBlocks(item.firstMessage);
    const mem = ctx.inMemorySessions.get(item.id);
    const explicitItemName = !isPlaceholderSessionName(item.name, item.id) ? item.name!.trim() : "";
    const memExplicitName = mem && !isPlaceholderSessionName(mem.name, item.id) ? mem.name.trim() : "";
    const resolvedName =
      explicitItemName ||
      deriveSessionTitleFromMessage(cleanFirst) ||
      memExplicitName ||
      mem?.name ||
      `Session ${item.id.slice(0, 8)}`;
    if (mem && !isPlaceholderSessionName(resolvedName, item.id)) {
      mem.name = resolvedName;
    }

    byId.set(item.id, {
      id: item.id,
      path: item.path,
      cwd: itemCwd,
      name: resolvedName,
      createdAt,
      updatedAt,
      messageCount: item.messageCount ?? 0,
      firstMessage: cleanFirst,
      isRunning: Boolean(runtime?.isRunning || hubRunningSessions.has(item.id)),
      permissionMode: ctx.getSessionPermissionMode(item.id, itemCwd, defaultModeCache)
    });
  }

  for (const mem of ctx.inMemorySessions.values()) {
    if (targetCwd && !isSameFsPath(mem.cwd, targetCwd)) continue;
    if (byId.has(mem.id)) {
      const existing = byId.get(mem.id)!;
      if (mem.branch && !existing.branch) existing.branch = mem.branch;
      continue;
    }
    const runtime = ctx.runtimes.get(mem.id);
    byId.set(mem.id, {
      id: mem.id,
      path: mem.path,
      cwd: mem.cwd,
      name: mem.name,
      branch: mem.branch,
      createdAt: mem.createdAt,
      updatedAt: mem.updatedAt,
      messageCount: 0,
      firstMessage: "",
      isRunning: Boolean(runtime?.isRunning || hubRunningSessions.has(mem.id)),
      permissionMode: ctx.getSessionPermissionMode(mem.id, mem.cwd, defaultModeCache)
    });
  }

  // 兜底补齐仍在运行中的本地 runtime 或 Hub 托管会话，防止磁盘扫描异常或未索引时导致前端 30s 流式看门狗误杀长任务
  for (const runtime of ctx.runtimes.values()) {
    if (byId.has(runtime.sessionId)) continue;
    if (!runtime.isRunning && !hubRunningSessions.has(runtime.sessionId)) continue;
    if (targetCwd && !isSameFsPath(runtime.cwd, targetCwd)) continue;
    const nowIso = new Date(runtime.lastActiveAtMs || Date.now()).toISOString();
    byId.set(runtime.sessionId, {
      id: runtime.sessionId,
      path: runtime.sessionFile ?? "",
      cwd: runtime.cwd,
      name: `Session ${runtime.sessionId.slice(0, 8)}`,
      createdAt: runtime.startedAt || nowIso,
      updatedAt: nowIso,
      messageCount: 0,
      firstMessage: "",
      isRunning: true,
      permissionMode: ctx.getSessionPermissionMode(runtime.sessionId, runtime.cwd, defaultModeCache)
    });
  }

  for (const hs of hubRunningSessions.values()) {
    if (byId.has(hs.sessionId)) continue;
    const hsCwd = hs.cwd || targetCwd || process.cwd();
    if (targetCwd && !isSameFsPath(hsCwd, targetCwd)) continue;
    const startedAt = hs.startedAt || new Date().toISOString();
    byId.set(hs.sessionId, {
      id: hs.sessionId,
      path: hs.sessionFile ?? "",
      cwd: hsCwd,
      name: `Session ${hs.sessionId.slice(0, 8)}`,
      createdAt: startedAt,
      updatedAt: startedAt,
      messageCount: 0,
      firstMessage: "",
      isRunning: true,
      permissionMode: ctx.getSessionPermissionMode(hs.sessionId, hsCwd, defaultModeCache)
    });
  }

  const list = [...byId.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  if (!includeBranch) {
    return list;
  }

  const uniqueCwds = [...new Set(list.map((s) => s.cwd).filter(Boolean))];
  const branchCache = new Map<string, string | undefined>();
  await Promise.all(
    uniqueCwds.map(async (dir) => {
      if (!fs.existsSync(dir)) return;
      branchCache.set(dir, await resolveBranchSafe(ctx.nativeClient, dir));
    })
  );

  for (const session of list) {
    if (!session.branch) {
      session.branch = branchCache.get(session.cwd);
    }
  }

  return list;
}

export async function sessionsReadOperation(
  ctx: {
    loadPiModule: () => Promise<PiCodingAgentWithSessions>;
    piAgentHomeDir?: string;
    nativeClient: NativeClient;
    runtimes: Map<string, ManagedSessionRuntime>;
    inMemorySessions: Map<string, InMemorySessionRecord>;
    authorizedSessionPaths: Set<string>;
    sessionModels: Map<string, { provider: string; modelId: string }>;
    sessionThinkingLevels?: Map<string, string>;
    getSessionPermissionMode: (
      sessionId: string,
      cwd?: string,
      cache?: Map<string, PermissionMode>
    ) => PermissionMode;
    setPermissionMode: (params: {
      sessionId: string;
      cwd: string;
      mode: PermissionMode;
    }) => Promise<unknown>;
  },
  params: { sessionPath: string; permissionMode?: PermissionMode }
): Promise<SessionDetailPayload> {
  const { SessionManager } = await ctx.loadPiModule();
  const resolvedPath = path.resolve(params.sessionPath);

  const inMem = [...ctx.inMemorySessions.values()].find((s) =>
    isSameFsPath(s.path, resolvedPath)
  );

  const realTarget = resolveExistingOrNearestReal(resolvedPath);
  const isUnderPiRoot = isInsideAuthorizedSessionsRoot(realTarget, ctx.piAgentHomeDir);
  const isAuthorizedPath =
    Boolean(inMem) ||
    ctx.authorizedSessionPaths.has(resolvedPath) ||
    [...ctx.authorizedSessionPaths].some((p) => isSameFsPath(p, resolvedPath)) ||
    isUnderPiRoot;

  if (!isAuthorizedPath || path.extname(resolvedPath).toLowerCase() !== ".jsonl") {
    throw new Error(`Refusing to read session outside authorized Equaxis storage: ${params.sessionPath}`);
  }

  if (!fs.existsSync(resolvedPath) && inMem) {
    if (params.permissionMode) {
      await ctx.setPermissionMode({
        sessionId: inMem.id,
        cwd: inMem.cwd,
        mode: params.permissionMode
      });
    }
    const runtime = ctx.runtimes.get(inMem.id);
    const rememberedModel = ctx.sessionModels.get(inMem.id);
    return {
      session: {
        id: inMem.id,
        path: inMem.path,
        cwd: inMem.cwd,
        name: inMem.name,
        branch: inMem.branch,
        createdAt: inMem.createdAt,
        updatedAt: inMem.updatedAt,
        messageCount: 0,
        firstMessage: "",
        isRunning: Boolean(runtime?.isRunning),
        permissionMode: ctx.getSessionPermissionMode(inMem.id, inMem.cwd)
      },
      messages: [],
      ...(rememberedModel
        ? { model: { provider: rememberedModel.provider, id: rememberedModel.modelId } }
        : {})
    };
  }

  const sm = SessionManager.open(resolvedPath);
  const id = sm.getSessionId();
  const cwd = sm.getCwd();
  const header = sm.getHeader();
  const projection = sm.buildSessionProjection() as SessionProjectionWithEntries;
  const messages = mapSessionMessagesToChat(extractProjectionMessagesWithEntryId(projection));
  const firstUser = stripEquaxisControlBlocks(messages.find((m) => m.role === "user")?.text ?? "");

  if (params.permissionMode) {
    await ctx.setPermissionMode({
      sessionId: id,
      cwd,
      mode: params.permissionMode
    });
  }

  let updatedAt = header?.timestamp ?? new Date().toISOString();
  try {
    updatedAt = fs.statSync(resolvedPath).mtime.toISOString();
  } catch {
    updatedAt = header?.timestamp ?? updatedAt;
  }

  const runtime = ctx.runtimes.get(id);
  const branch = await resolveBranchSafe(ctx.nativeClient, cwd);
  const rememberedModel = !projection.model ? ctx.sessionModels.get(id) : undefined;
  const resolvedModel = projection.model
    ? { provider: projection.model.provider, id: projection.model.modelId }
    : rememberedModel
      ? { provider: rememberedModel.provider, id: rememberedModel.modelId }
      : undefined;
  if (projection.model?.provider && projection.model?.modelId && !ctx.sessionModels.has(id)) {
    ctx.sessionModels.set(id, {
      provider: projection.model.provider,
      modelId: projection.model.modelId
    });
  }
  if (projection.thinkingLevel && ctx.sessionThinkingLevels && !ctx.sessionThinkingLevels.has(id)) {
    ctx.sessionThinkingLevels.set(id, projection.thinkingLevel);
  }

  const rawSmName = sm.getSessionName();
  const explicitSmName = !isPlaceholderSessionName(rawSmName, id) ? rawSmName!.trim() : "";

  return {
    session: {
      id,
      path: resolvedPath,
      cwd,
      name: explicitSmName || deriveSessionTitleFromMessage(firstUser) || `Session ${id.slice(0, 8)}`,
      branch,
      createdAt: header?.timestamp ?? updatedAt,
      updatedAt,
      messageCount: messages.length,
      firstMessage: firstUser,
      isRunning: Boolean(runtime?.isRunning),
      permissionMode: ctx.getSessionPermissionMode(id, cwd)
    },
    messages,
    model: resolvedModel,
    thinkingLevel: projection.thinkingLevel
  };
}

/**
 * 将 `git.worktree.create` 的底层异常转换为可读错误并保持 Fail-Closed 抛出。
 */
function formatIsolatedWorktreeError(err: unknown, targetCwd: string): Error {
  const message = err instanceof Error ? err.message : String(err);
  if (/not a git repository/i.test(message)) {
    return new Error(
      `Cannot create isolated Git worktree: "${targetCwd}" is not a Git repository (initialize Git with an initial commit, or create a standard session).`
    );
  }
  if (/invalid reference:\s*HEAD|not a valid object name|unborn|does not have any commits/i.test(message)) {
    return new Error(
      `Cannot create isolated Git worktree: Git repository "${targetCwd}" has no commits yet (create an initial commit first, or create a standard session).`
    );
  }
  return err instanceof Error ? err : new Error(message);
}

export async function sessionsCreateOperation(
  ctx: {
    repoRoot: string;
    piAgentHomeDir?: string;
    settingsFile?: string;
    nativeClient: NativeClient;
    services: EquaxisServices;
    loadPiModule: () => Promise<PiCodingAgentWithSessions>;
    inMemorySessions: Map<string, InMemorySessionRecord>;
    authorizedSessionPaths: Set<string>;
    sessionModes: Map<string, PermissionMode>;
    sessionModels: Map<string, { provider: string; modelId: string }>;
    sessionExecutionEnvs: Map<string, ExecutionEnv>;
    sessionSshHosts: Map<string, string | undefined>;
    sessionBackendKinds: Map<string, string>;
    resolveDefaultPermissionMode?: (cwd?: string) => PermissionMode;
  },
  params: {
    cwd: string;
    isolatedWorktree?: boolean;
    branchName?: string;
    permissionMode?: PermissionMode;
    executionEnv?: ExecutionEnv;
    sshHost?: string;
    backendKind?: AgentBackendKind | string;
  }
): Promise<SessionDetailPayload> {
  let targetCwd = path.resolve(params.cwd);
  if (!isExistingDirectory(targetCwd)) {
    throw buildMissingWorkspaceError(targetCwd);
  }
  const requestedMode = params.permissionMode ?? ctx.resolveDefaultPermissionMode?.(targetCwd) ?? "default";
  const executionEnv = validateExecutionEnv(params.executionEnv);
  const sshHost = validateSshHost(params.sshHost);

  const modeCheck = await validatePermissionModeChange({
    requestedMode,
    currentMode: "default",
    reliabilityConfig: (await ctx.services.loadConfigSafe(targetCwd))?.reliability ?? {},
    sandboxed: ctx.services.isSandboxed(),
    repoRoot: ctx.repoRoot
  });
  if (!modeCheck.ok) {
    throw new Error(modeCheck.reason ?? `Permission mode "${requestedMode}" is not allowed`);
  }
  if (requestedMode === "bypass") {
    const settings = readDesktopSettings(ctx.settingsFile);
    if (!settings.code.allowBypassInSandbox) {
      throw new Error(
        "Bypass permissions mode is disabled in Code Settings (allowBypassInSandbox = false)."
      );
    }
  }

  let branch: string | undefined;
  if (params.isolatedWorktree) {
    const rawBranch =
      params.branchName?.trim() ||
      `equaxis/wt-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`;
    const safeBranch = sanitizeBranchSegment(rawBranch) || `equaxis/wt-${Date.now()}`;
    let wtResult: Awaited<ReturnType<NativeClient["gitWorktreeCreate"]>>;
    try {
      wtResult = await ctx.nativeClient.gitWorktreeCreate({
        cwd: targetCwd,
        branch: safeBranch,
        includeSync: true
      });
    } catch (err) {
      throw formatIsolatedWorktreeError(err, targetCwd);
    }
    if (!wtResult.ok) {
      throw new Error(`Failed to create isolated worktree for branch "${safeBranch}"`);
    }
    targetCwd = wtResult.path;
    branch = wtResult.branch;
  } else {
    branch = await resolveBranchSafe(ctx.nativeClient, targetCwd);
  }
  ensureDesktopGitInfoExcludeRules(targetCwd, { ownPackageRoot: ctx.repoRoot });

  const { SessionManager } = await ctx.loadPiModule();
  const targetSessionDir = getEncodedSessionDirForCwd(targetCwd, ctx.piAgentHomeDir);
  const sm = SessionManager.create(targetCwd, targetSessionDir);
  const id = sm.getSessionId();
  const sessionPath =
    sm.getSessionFile() ?? path.join(os.tmpdir(), `equaxis-session-${id}.jsonl`);
  const now = new Date().toISOString();
  const name = branch ? `Session (${branch})` : `Session ${id.slice(0, 8)}`;

  ctx.sessionModes.set(id, modeCheck.mode);
  ctx.sessionExecutionEnvs.set(id, executionEnv);
  if (sshHost !== undefined) {
    ctx.sessionSshHosts.set(id, sshHost);
  }
  if (params.backendKind) {
    ctx.sessionBackendKinds.set(id, params.backendKind);
  }

  const record: InMemorySessionRecord = {
    id,
    path: sessionPath,
    cwd: targetCwd,
    name,
    branch,
    createdAt: now,
    updatedAt: now,
    permissionMode: modeCheck.mode
  };
  ctx.authorizedSessionPaths.add(path.resolve(sessionPath));
  ctx.inMemorySessions.set(id, record);

  const defaultMain = readDefaultMainModel(targetCwd, ctx.piAgentHomeDir);
  if (defaultMain) {
    ctx.sessionModels.set(id, {
      provider: defaultMain.provider,
      modelId: defaultMain.id
    });
  }

  return {
    session: {
      ...record,
      messageCount: 0,
      firstMessage: "",
      isRunning: false
    },
    messages: [],
    ...(defaultMain ? { model: { provider: defaultMain.provider, id: defaultMain.id } } : {})
  };
}
