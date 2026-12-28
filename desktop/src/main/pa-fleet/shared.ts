import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  NON_SECRET_TOKEN_COUNT_KEY_RE,
  SENSITIVE_KEY_RE,
  STRUCTURAL_METADATA_KEYS,
  redactSecretText
} from "#protocol/secrets";
import { WebSocket } from "ws";
import { isSameFsPath, normalizeFsPath } from "../../shared/path-utils.js";
export { isSameFsPath };
import type {
  AgentStreamEvent,
  ApprovalDecision,
  ApprovalItem,
  BackgroundTasksSnapshot,
  ChatMessage,
  DesktopSessionInfo,
  DesktopSettings,
  GlobalSessionEntry,
  ModelDescriptor,
  PaNodeProject,
  PaRemoteChatMessage,
  PaRemoteHistoryResult,
  PermissionCheckResult,
  PermissionMode,
  RegisteredProjectItem,
  SessionDetailPayload,
  SessionReadRangeParams,
  SessionReadRangeResult,
  ToolExecutionCard
} from "../../shared/protocol.js";
import { resolveEquaxisUserHomeDir } from "../settings/shared.js";

export const execFileAsync = promisify(execFile);

export const MAX_CMD_RESULT_BYTES = 512 * 1024;
export const MAX_MESSAGE_FIELD_BYTES = 16 * 1024;
export const MAX_DIFF_FILE_BYTES = 384 * 1024;
export const REMOTE_CMD_TIMEOUT_MS = 30_000;
export const SNAPSHOT_INTERVAL_MS = 5_000;
export const PING_INTERVAL_MS = 20_000;
export const COALESCE_FLUSH_MS = 35;
export const INDEX_SYNC_DEBOUNCE_MS = 450;
export const LIFECYCLE_EVENT_DEBOUNCE_MS = 200;
export const CONNECT_WAIT_TIMEOUT_MS = 10_000;
export const VALID_PERMISSION_MODES = new Set<PermissionMode>([
  "default",
  "acceptEdits",
  "plan",
  "auto",
  "dontAsk",
  "bypass",
  "zen"
]);

export interface PaRelayConfigModule {
  resolvePaHomeDir: (env?: NodeJS.ProcessEnv) => string;
  resolvePaConfigPath: (env?: NodeJS.ProcessEnv) => string;
  readPaNodeConfig: (env?: NodeJS.ProcessEnv) => PaRawNodeConfig | null;
  writePaNodeConfig: (
    config: Partial<PaRawNodeConfig>,
    env?: NodeJS.ProcessEnv
  ) => { file: string; config: PaRawNodeConfig };
  discoverLocalProjects: (opts?: {
    cwd?: string;
    extraProjects?: unknown[];
    env?: NodeJS.ProcessEnv;
  }) => PaNodeProject[];
  buildNodeWsUrl: (relayUrl: string, nodeId: string, token: string, deviceId?: string) => string;
}

export interface PaRelayProtocolModule {
  PA_NODE_CAPABILITIES?: string[];
  PA_RELAY_CAPABILITIES?: string[];
  verifyApprovalAction: (
    secret: string,
    payload: {
      nodeId: string;
      sessionId: string;
      approvalId: string;
      decision: string;
      responseValue?: string;
      exp: unknown;
      sig: unknown;
    },
    nowMs?: number
  ) => { ok: boolean; reason?: string };
  normalizeNodeHello: (raw?: Record<string, unknown>) => Record<string, unknown>;
  normalizeNodeSnapshot: (raw?: Record<string, unknown>) => Record<string, unknown>;
  createEventCoalescer: (opts: {
    flushMs?: number;
    immediateFirstText?: boolean;
    onFlush: (events: Array<Record<string, unknown>>) => void;
  }) => {
    push: (event: Record<string, unknown>) => void;
    flush: () => void;
    dispose: () => void;
  };
  safeParseJsonFrame: (raw: unknown) => Record<string, unknown> | null;
  computeDispatchPayloadHash?: (action: string, payload: unknown) => string;
}

export interface PaRawNodeConfig {
  nodeId: string;
  nodeName: string;
  relayUrl: string;
  token: string;
  deviceId?: string;
  approvalSecret?: string;
  projects: PaNodeProject[];
  updatedAt?: string;
}

export interface PaDesktopSettingsFile {
  version: number;
  autoConnectNode: boolean;
  autoConnectClient: boolean;
  rtcDirectEnabled?: boolean;
  updatedAt?: string;
}

export interface PaFleetRuntimeHost {
  readonly defaultCwd: string;
  readonly repoRoot: string;
  readonly paHomeDir?: string;
  readonly piAgentHomeDir?: string;
  assertAuthorizedWorkspace: (cwd: string | undefined, label?: string) => string;
  getAuthorizedWorkspaceRoots: () => string[];
  projectsList: () => Promise<RegisteredProjectItem[]>;
  sessionsList: (params?: { cwd?: string }) => Promise<DesktopSessionInfo[]>;
  sessionsListAll: (params?: {
    query?: string;
    filter?: "all" | "unassigned" | "archived";
  }) => Promise<GlobalSessionEntry[]>;
  sessionsRead: (params: {
    sessionPath: string;
    permissionMode?: PermissionMode;
  }) => Promise<SessionDetailPayload>;
  sessionsReadRange: (params: SessionReadRangeParams) => Promise<SessionReadRangeResult>;
  sessionsCreate: (params: {
    cwd: string;
    permissionMode?: PermissionMode;
  }) => Promise<SessionDetailPayload>;
  agentSend: (params: {
    sessionId: string;
    cwd: string;
    sessionFile?: string;
    message: string;
    permissionMode: PermissionMode;
    model?: { provider: string; modelId: string };
    thinkingLevel?: string;
    streamingBehavior?: "steer" | "followUp";
  }) => Promise<{ accepted: boolean; disposition?: string }>;
  agentAbort: (params: { sessionId: string }) => Promise<void>;
  agentSetModel: (params: {
    sessionId: string;
    provider: string;
    modelId: string;
  }) => Promise<void>;
  agentSetThinkingLevel: (params: { sessionId: string; level: string }) => Promise<void>;
  setPermissionMode: (params: {
    sessionId: string;
    cwd: string;
    mode: PermissionMode;
  }) => Promise<PermissionCheckResult>;
  modelsList: (opts?: { cwd?: string }) => Promise<ModelDescriptor[]>;
  approvalsList: (params: { cwd: string }) => Promise<ApprovalItem[]>;
  approvalsResolve: (params: {
    cwd: string;
    id: string;
    decision: ApprovalDecision;
    sessionId?: string;
    responseValue?: string;
  }) => Promise<{ ok: boolean }>;
  backgroundTasksSnapshot: (params?: { cwd?: string }) => Promise<BackgroundTasksSnapshot>;
  settingsGet?: () => Promise<DesktopSettings>;
  onAgentEvent: (listener: (event: AgentStreamEvent) => void) => () => void;
  onSessionIndexSynced?: (listener: (stats: unknown) => void) => () => void;
  getPendingApprovalsLive?: () => ApprovalItem[];
}

export interface PaFleetManagerOptions {
  host: PaFleetRuntimeHost;
  repoRoot?: string;
  paHomeDir?: string;
  piAgentHomeDir?: string;
  hubVersion?: string;
  snapshotIntervalMs?: number;
  coalesceMs?: number;
  remoteCommandTimeoutMs?: number;
  wsFactory?: (url: string) => WebSocket;
}

export interface PendingCommandEntry {
  action: string;
  nodeId: string;
  resolve: (frame: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface OfflineWaiterEntry {
  itemId: string;
  resolve: () => void;
  timer: ReturnType<typeof setTimeout>;
}

export function buildEffectivePaEnv(paHomeDir?: string, piAgentHomeDir?: string): NodeJS.ProcessEnv {
  if (paHomeDir?.trim()) {
    return { ...process.env, EQUAXIS_HOME: path.resolve(paHomeDir) };
  }
  if (piAgentHomeDir?.trim()) {
    return { ...process.env, EQUAXIS_HOME: resolveEquaxisUserHomeDir(piAgentHomeDir) };
  }
  return process.env;
}

const PROJECTS_LIST_CACHE_TTL_MS = 3_000;
const projectsListCache = new WeakMap<
  PaFleetRuntimeHost,
  { ts: number; items: RegisteredProjectItem[]; inflight?: Promise<RegisteredProjectItem[]> }
>();

/** 缓存宿主 projectsList() 3 秒并合并并发请求，消除 PA 高频快照与校验导致的反复全盘扫描开销 */
export async function readRegisteredProjectsCached(
  host: PaFleetRuntimeHost,
  opts?: { allowStaleIfInflight?: boolean }
): Promise<RegisteredProjectItem[]> {
  const now = Date.now();
  const cached = projectsListCache.get(host);
  if (cached && cached.items && now - cached.ts < PROJECTS_LIST_CACHE_TTL_MS) {
    return cached.items;
  }
  if (cached?.inflight) {
    return opts?.allowStaleIfInflight ? cached.items : cached.inflight;
  }
  const inflight = host
    .projectsList()
    .catch(() => [] as RegisteredProjectItem[])
    .then((items) => {
      projectsListCache.set(host, { ts: Date.now(), items });
      return items;
    });
  projectsListCache.set(host, {
    ts: cached?.ts ?? 0,
    items: cached?.items ?? [],
    inflight
  });
  return inflight;
}

export function scrubValueSecrets(
  value: unknown,
  activeToken: string | readonly string[] = "",
  depth = 0,
  structuralKey = false,
  seen: WeakSet<object> = new WeakSet()
): unknown {
  if (value === null || value === undefined) return value;
  const extraSecrets = Array.isArray(activeToken)
    ? activeToken.filter((item): item is string => typeof item === "string" && item.length >= 8)
    : typeof activeToken === "string" && activeToken.length >= 8
      ? [activeToken]
      : [];
  if (typeof value === "string") {
    let out = redactSecretText(value, { mode: "full", structuralKey });
    for (const secret of extraSecrets) {
      out = out.split(secret).join("[REDACTED:pa_token]");
    }
    return out;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "object") {
    // 超过最大深度或循环引用时强制 fail-closed 截断，避免未脱敏嵌套泄漏或 JSON 序列化崩溃
    if (depth >= 8 || seen.has(value)) return "[TRUNCATED]";
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value
          .slice(0, 200)
          .map((item) => scrubValueSecrets(item, activeToken, depth + 1, false, seen));
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        const isStructural = STRUCTURAL_METADATA_KEYS.has(k);
        if (!isStructural && !NON_SECRET_TOKEN_COUNT_KEY_RE.test(k) && SENSITIVE_KEY_RE.test(k)) {
          out[k] = "[REDACTED]";
        } else {
          out[k] = scrubValueSecrets(v, activeToken, depth + 1, isStructural, seen);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return String(value);
}

export function sanitizeErrorText(err: unknown, activeToken: string | readonly string[] = ""): string {
  const raw = err instanceof Error ? err.message : String(err ?? "Unknown error");
  return String(scrubValueSecrets(raw, activeToken, 0, false)).slice(0, 600);
}

export function maskToken(token: string): string | null {
  const clean = token.trim();
  if (!clean) return null;
  if (clean.length <= 10) return "***";
  return `${clean.slice(0, 6)}…${clean.slice(-4)}`;
}

export function normalizeRelayHttpUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/[\r\n\0\s]/.test(trimmed)) {
    throw new Error("PA Relay URL must not contain whitespace or control characters");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("PA Relay URL must be a valid http(s):// or ws(s):// URL");
  }
  if (parsed.username || parsed.password) {
    throw new Error("PA Relay URL must not embed credentials");
  }
  if (parsed.protocol === "ws:") parsed.protocol = "http:";
  else if (parsed.protocol === "wss:") parsed.protocol = "https:";
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported PA Relay protocol: ${parsed.protocol}`);
  }
  return parsed.toString().replace(/\/+$/, "");
}

export function buildClientWsUrl(relayUrl: string, token: string): string {
  const u = new URL(relayUrl);
  u.protocol = u.protocol === "https:" || u.protocol === "wss:" ? "wss:" : "ws:";
  u.pathname = `${u.pathname.replace(/\/+$/, "")}/ws/client`;
  u.searchParams.set("token", token);
  return u.toString();
}

export function quoteCliArg(value: string): string {
  if (!value) return '""';
  if (/^[A-Za-z0-9._:/=?&@-]+$/.test(value)) return value;
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function resolveNearestCanonicalPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    let probe = resolved;
    const tail: string[] = [];
    while (true) {
      const parent = path.dirname(probe);
      tail.unshift(path.basename(probe));
      if (parent === probe) break;
      probe = parent;
      try {
        return path.resolve(fs.realpathSync.native(probe), ...tail);
      } catch {
        // catch-ok: continue walking ancestors until an existing real directory is reached
      }
    }
    return resolved;
  }
}

export function isPathWithinRoot(rootDir: string, candidatePath: string): boolean {
  const normRoot = normalizeFsPath(rootDir);
  const normCandidate = normalizeFsPath(candidatePath);
  const rel = path.relative(normRoot, normCandidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function isFilesystemRootPath(targetPath: string): boolean {
  const resolved = path.resolve(targetPath);
  return isSameFsPath(resolved, path.parse(resolved).root);
}

export function truncateUtf8Bytes(
  text: string,
  maxBytes: number
): { value: string; truncated: boolean; totalBytes: number } {
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= maxBytes) {
    return { value: text, truncated: false, totalBytes };
  }
  const buf = Buffer.from(text, "utf8");
  let end = maxBytes;
  // Walk back past UTF-8 continuation bytes (10xxxxxx) so multi-byte characters stay intact.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return {
    value: `${buf.subarray(0, end).toString("utf8")}\n...[truncated]`,
    truncated: true,
    totalBytes
  };
}

export function normalizeWsMessageData(data: unknown): string | Buffer {
  if (typeof data === "string" || Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  return String(data ?? "");
}

export function truncateChatMessageForRemote(
  msg: ChatMessage,
  activeToken: string
): PaRemoteChatMessage {
  let truncated = false;
  const textRes = truncateUtf8Bytes(String(msg.text ?? ""), MAX_MESSAGE_FIELD_BYTES);
  if (textRes.truncated) truncated = true;

  let thinking: string | undefined;
  if (typeof msg.thinking === "string" && msg.thinking.length > 0) {
    const thinkRes = truncateUtf8Bytes(msg.thinking, MAX_MESSAGE_FIELD_BYTES);
    if (thinkRes.truncated) truncated = true;
    thinking = thinkRes.value;
  }

  let tools: ToolExecutionCard[] | undefined;
  if (Array.isArray(msg.tools) && msg.tools.length > 0) {
    tools = msg.tools.map((tool) => {
      let output = tool.output;
      if (typeof output === "string" && Buffer.byteLength(output, "utf8") > MAX_MESSAGE_FIELD_BYTES) {
        const outRes = truncateUtf8Bytes(output, MAX_MESSAGE_FIELD_BYTES);
        if (outRes.truncated) truncated = true;
        output = outRes.value;
      }
      return {
        ...tool,
        ...(output !== undefined ? { output } : {})
      };
    });
  }

  const base: PaRemoteChatMessage = {
    id: msg.id,
    ...(msg.entryId ? { entryId: msg.entryId } : {}),
    role: msg.role,
    text: textRes.value,
    ...(thinking !== undefined ? { thinking } : {}),
    ...(tools ? { tools } : {}),
    timestamp: msg.timestamp,
    ...(msg.modelLabel ? { modelLabel: msg.modelLabel } : {}),
    ...(msg.aborted ? { aborted: true } : {}),
    ...(msg.planPending ? { planPending: true } : {}),
    ...(truncated ? { truncated: true } : {})
  };
  return scrubValueSecrets(base, activeToken) as PaRemoteChatMessage;
}

export function fitHistoryWithinBudget(
  envelope: Omit<PaRemoteHistoryResult, "messages">,
  messages: PaRemoteChatMessage[]
): PaRemoteHistoryResult {
  const kept = [...messages];
  let hasMore = envelope.hasMore;
  while (
    kept.length > 1 &&
    Buffer.byteLength(JSON.stringify({ ...envelope, hasMore, messages: kept }), "utf8") >
      MAX_CMD_RESULT_BYTES
  ) {
    kept.shift();
    hasMore = true;
  }
  return { ...envelope, hasMore, messages: kept };
}

/** 安全关闭旧 WebSocket，忽略已断开状态异常 */
export function closeWsSafely(ws: WebSocket | null, reason: string): void {
  if (!ws) return;
  try {
    ws.close(1000, reason);
  } catch {
    // catch-ok: WebSocket 可能正处于 closing/closed 态，忽略关闭异常
  }
}

/** 序列化并发送节点 JSON 帧（超 512 KiB cmd_result 自动退化为错误回执） */
export function sendNodeWsJsonFrame(ws: WebSocket, frame: Record<string, unknown>): boolean {
  try {
    const json = JSON.stringify(frame);
    if (frame.type === "cmd_result" && Buffer.byteLength(json, "utf8") > MAX_CMD_RESULT_BYTES) {
      ws.send(
        JSON.stringify({
          type: "cmd_result",
          nodeId: frame.nodeId,
          cmdId: frame.cmdId,
          action: frame.action,
          ...(frame.requestClientId !== undefined ? { requestClientId: frame.requestClientId } : {}),
          ok: false,
          error: "Command result exceeded 512 KiB transport limit"
        })
      );
      return true;
    }
    ws.send(json);
    return true;
  } catch {
    // catch-ok: WebSocket 发送失败由 close 事件及重连逻辑兜底恢复
    return false;
  }
}
