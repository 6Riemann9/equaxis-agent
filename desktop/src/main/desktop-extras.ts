import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ConnectorPolicyMap,
  ExecutionEnv,
  GitStatusResult,
  HarnessSnapshotData,
  ScheduledTaskItem,
  SessionMetaOverride,
  SshHostEntry,
  ToolPolicyDecision
} from "../shared/protocol.js";
import type { EquaxisServices } from "./equaxis-services.js";
import type { NativeClient } from "./native-client.js";
import { killProcessTreeSafe } from "./paths.js";

const VALID_EXECUTION_ENVS = new Set<ExecutionEnv>(["local", "cloud", "ssh"]);
const VALID_TOOL_POLICY_DECISIONS = new Set<ToolPolicyDecision>(["allow", "ask", "block"]);
const MAX_SSH_CONFIG_BYTES = 1024 * 1024;
const SIDE_CHAT_CLI_TIMEOUT_MS = 15_000;
const scheduleWriteLocks = new Map<string, Promise<unknown>>();

function withScheduleWriteLock<T>(schedulesFile: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(schedulesFile);
  const prev = scheduleWriteLocks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  scheduleWriteLocks.set(key, next);
  const cleanup = () => {
    if (scheduleWriteLocks.get(key) === next) {
      scheduleWriteLocks.delete(key);
    }
  };
  next.then(cleanup, cleanup);
  return next;
}

function sameResolvedPath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

const PROVIDER_ENV_VARS: ReadonlyArray<readonly [string, string]> = [
  ["anthropic", "ANTHROPIC_API_KEY"],
  ["openai", "OPENAI_API_KEY"],
  ["deepseek", "DEEPSEEK_API_KEY"],
  ["google", "GEMINI_API_KEY"],
  ["openrouter", "OPENROUTER_API_KEY"],
  ["groq", "GROQ_API_KEY"],
  ["xai", "XAI_API_KEY"],
  ["mistral", "MISTRAL_API_KEY"]
];

export interface PersistedUiStateDoc {
  version: number;
  sessionMeta: Record<string, SessionMetaOverride>;
  [extraKey: string]: unknown;
}

export interface ScheduleOverrideEntry {
  enabled?: boolean;
  hidden?: boolean;
  isolatedWorktree?: boolean;
  enforceIsolatedWorktree?: boolean;
  maxBudgetUsd?: number | null;
  lastRunAt?: string;
  lastStatus?: "ok" | "error" | "running";
  lastError?: string;
  nextRunAt?: string;
  totalCostUsd?: number;
  runCount?: number;
  lastCostUsd?: number;
  lastWorktreeBranch?: string;
}

export interface PersistedSchedulesDoc {
  version: number;
  tasks: ScheduledTaskItem[];
  overrides: Record<string, ScheduleOverrideEntry>;
}

export interface SideChatCliRunnerOptions {
  cwd: string;
  prompt: string;
  args: string[];
  timeoutMs: number;
}

export type SideChatCliRunner = (
  cliPath: string,
  options: SideChatCliRunnerOptions
) => Promise<string | null>;

export function defaultUiStatePath(): string {
  return path.join(os.homedir(), ".equaxis", "desktop-ui-state.json");
}

export function defaultSshConfigPath(): string {
  return path.join(os.homedir(), ".ssh", "config");
}

export function defaultSchedulesPath(): string {
  return path.join(os.homedir(), ".equaxis", "desktop-schedules.json");
}

export function defaultConnectorPoliciesPath(): string {
  return path.join(os.homedir(), ".equaxis", "desktop-connector-policies.json");
}

const MAX_CONNECTOR_POLICY_KEY_LENGTH = 140;
// 允许安全的一级键（如 web-crawler、github、mcp__github__create_issue）
// 以及安全两级键（如 github:create_issue、github/create_issue、github:*）
const SAFE_CONNECTOR_POLICY_KEY_RE =
  /^[A-Za-z0-9_][A-Za-z0-9._-]*(?:[:/](?:\*|[A-Za-z0-9_][A-Za-z0-9._-]*))?$/;

/**
 * 校验连接器 / MCP 权限策略键名是否安全合法：
 * - 允许安全一级键与两级键（`<server>:<tool>`、`<server>/<tool>`、`<server>:*`），长度 <= 140；
 * - 严格拒绝 `..`、任何空白字符、控制字符、空键、多级路径与通配符滥用。
 */
export function isValidConnectorPolicyKey(key: unknown): key is string {
  if (typeof key !== "string" || key.length === 0 || key.length > MAX_CONNECTOR_POLICY_KEY_LENGTH) {
    return false;
  }
  if (key.includes("..") || /[\s\u0000-\u001f\u007f]/.test(key)) {
    return false;
  }
  return SAFE_CONNECTOR_POLICY_KEY_RE.test(key);
}

/**
 * 读取全局服务端 Connector 治理策略配置（缺失或损坏时安全回退空对象，并过滤不安全键名）。
 */
export function readConnectorPolicies(
  filePath: string = defaultConnectorPoliciesPath()
): ConnectorPolicyMap {
  const parsed = readJsonObjectSafe(filePath);
  if (!parsed) return {};

  const source =
    parsed.policies && typeof parsed.policies === "object" && !Array.isArray(parsed.policies)
      ? (parsed.policies as Record<string, unknown>)
      : parsed;

  const result: ConnectorPolicyMap = {};
  for (const [rawKey, rawVal] of Object.entries(source)) {
    if (rawKey === "version") continue;
    if (!isValidConnectorPolicyKey(rawKey)) continue;
    if (typeof rawVal === "string" && VALID_TOOL_POLICY_DECISIONS.has(rawVal as ToolPolicyDecision)) {
      result[rawKey] = rawVal as ToolPolicyDecision;
    }
  }
  return result;
}

/**
 * 校验并原子持久化 Connector 治理策略至 `~/.equaxis/desktop-connector-policies.json`。
 */
export function writeConnectorPolicies(
  policies: unknown,
  filePath: string = defaultConnectorPoliciesPath()
): ConnectorPolicyMap {
  if (!policies || typeof policies !== "object" || Array.isArray(policies)) {
    throw new Error("Connector policies payload must be a JSON object");
  }

  const sanitized: ConnectorPolicyMap = {};
  for (const [rawKey, rawVal] of Object.entries(policies as Record<string, unknown>)) {
    if (!isValidConnectorPolicyKey(rawKey)) {
      throw new Error(`Invalid connector policy key: "${rawKey}"`);
    }
    if (
      typeof rawVal !== "string" ||
      !VALID_TOOL_POLICY_DECISIONS.has(rawVal as ToolPolicyDecision)
    ) {
      throw new Error(
        `Invalid connector policy decision for "${rawKey}": expected allow | ask | block`
      );
    }
    sanitized[rawKey] = rawVal as ToolPolicyDecision;
  }

  atomicWriteJsonFile(filePath, {
    version: 1,
    policies: sanitized
  });
  return sanitized;
}

/**
 * 原子写入 JSON 文件（写入同目录临时文件后 rename 覆盖目标文件）。
 */
export function atomicWriteJsonFile(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // 尽力清理临时文件
    }
    throw err;
  }
}

function readJsonObjectSafe(filePath: string): Record<string, unknown> | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function sanitizeSessionMetaEntry(raw: unknown): SessionMetaOverride | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const out: SessionMetaOverride = {};

  if (typeof rec.pinned === "boolean") {
    out.pinned = rec.pinned;
  }
  if (typeof rec.archived === "boolean") {
    out.archived = rec.archived;
  }
  if (typeof rec.customName === "string" && rec.customName.trim().length > 0) {
    out.customName = rec.customName.trim();
  }
  if (typeof rec.env === "string" && VALID_EXECUTION_ENVS.has(rec.env as ExecutionEnv)) {
    out.env = rec.env as ExecutionEnv;
  }
  if (typeof rec.sshHost === "string" && rec.sshHost.trim().length > 0) {
    out.sshHost = rec.sshHost.trim();
  }

  return Object.keys(out).length > 0 ? out : null;
}

function readUiStateDoc(filePath: string): PersistedUiStateDoc {
  const rawDoc = readJsonObjectSafe(filePath);
  if (!rawDoc) {
    return { version: 1, sessionMeta: {} };
  }

  let candidateMap: Record<string, unknown> = {};
  if (rawDoc.sessionMeta && typeof rawDoc.sessionMeta === "object" && !Array.isArray(rawDoc.sessionMeta)) {
    candidateMap = rawDoc.sessionMeta as Record<string, unknown>;
  } else if (rawDoc.sessions && typeof rawDoc.sessions === "object" && !Array.isArray(rawDoc.sessions)) {
    candidateMap = rawDoc.sessions as Record<string, unknown>;
  } else if (!("version" in rawDoc)) {
    candidateMap = rawDoc;
  }

  const sessionMeta: Record<string, SessionMetaOverride> = {};
  for (const [id, entry] of Object.entries(candidateMap)) {
    const cleanId = id.trim();
    if (!cleanId) continue;
    const sanitized = sanitizeSessionMetaEntry(entry);
    if (sanitized) {
      sessionMeta[cleanId] = sanitized;
    }
  }

  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawDoc)) {
    if (k === "version" || k === "sessionMeta" || k === "sessions") continue;
    if ("version" in rawDoc || "sessionMeta" in rawDoc || "sessions" in rawDoc) {
      extra[k] = v;
    }
  }

  return {
    ...extra,
    version: 1,
    sessionMeta
  };
}

export function listSessionMeta(filePath: string = defaultUiStatePath()): Record<string, SessionMetaOverride> {
  const doc = readUiStateDoc(filePath);
  const clone: Record<string, SessionMetaOverride> = {};
  for (const [k, v] of Object.entries(doc.sessionMeta)) {
    clone[k] = { ...v };
  }
  return clone;
}

export function updateSessionMeta(
  params: { sessionId: string; patch: SessionMetaOverride },
  filePath: string = defaultUiStatePath()
): Record<string, SessionMetaOverride> {
  const sessionId = String(params?.sessionId ?? "").trim();
  if (!sessionId) {
    throw new Error("sessionId is required");
  }

  const patch = (params?.patch && typeof params.patch === "object" ? params.patch : {}) as Record<
    string,
    unknown
  >;
  const doc = readUiStateDoc(filePath);
  const current: SessionMetaOverride = { ...(doc.sessionMeta[sessionId] ?? {}) };

  if ("pinned" in patch) {
    if (typeof patch.pinned === "boolean") {
      current.pinned = patch.pinned;
    } else if (patch.pinned === null) {
      delete current.pinned;
    }
  }

  if ("archived" in patch) {
    if (typeof patch.archived === "boolean") {
      current.archived = patch.archived;
    } else if (patch.archived === null) {
      delete current.archived;
    }
  }

  if ("customName" in patch) {
    if (patch.customName === null) {
      delete current.customName;
    } else if (typeof patch.customName === "string") {
      const trimmed = patch.customName.trim();
      if (trimmed) {
        current.customName = trimmed;
      } else {
        delete current.customName;
      }
    }
  }

  if ("env" in patch) {
    if (patch.env === null || patch.env === "") {
      delete current.env;
    } else if (typeof patch.env === "string") {
      if (!VALID_EXECUTION_ENVS.has(patch.env as ExecutionEnv)) {
        throw new Error(`Invalid execution environment: "${patch.env}"`);
      }
      current.env = patch.env as ExecutionEnv;
    }
  }

  if ("sshHost" in patch) {
    if (patch.sshHost === null) {
      delete current.sshHost;
    } else if (typeof patch.sshHost === "string") {
      const trimmed = patch.sshHost.trim();
      if (trimmed) {
        current.sshHost = trimmed;
      } else {
        delete current.sshHost;
      }
    }
  }

  if (Object.keys(current).length === 0) {
    delete doc.sessionMeta[sessionId];
  } else {
    doc.sessionMeta[sessionId] = current;
  }

  atomicWriteJsonFile(filePath, doc);
  return listSessionMeta(filePath);
}

/**
 * 在永久删除会话后清理 ui-state 中的关联元数据条目。
 */
export function removeSessionMetaEntries(
  sessionIds: string[],
  filePath: string = defaultUiStatePath()
): Record<string, SessionMetaOverride> {
  if (!Array.isArray(sessionIds) || sessionIds.length === 0) {
    return listSessionMeta(filePath);
  }
  const doc = readUiStateDoc(filePath);
  let changed = false;
  for (const rawId of sessionIds) {
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (id && id in doc.sessionMeta) {
      delete doc.sessionMeta[id];
      changed = true;
    }
  }
  if (changed) {
    atomicWriteJsonFile(filePath, doc);
  }
  return listSessionMeta(filePath);
}

/**
 * 解析单行 SSH 配置文本，保留引号内的空格与字面值，并在引号外遇到 `#` 时截断注释。
 */
function tokenizeSshConfigLine(rawLine: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let hasToken = false;

  for (let i = 0; i < rawLine.length; i += 1) {
    const ch = rawLine[i];

    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "#") {
      break;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }

    if (ch === " " || ch === "\t") {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }

    current += ch;
    hasToken = true;
  }

  if (hasToken) {
    tokens.push(current);
  }

  return tokens;
}

function isConcreteSshAlias(pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("!")) return false;
  if (trimmed.includes("*") || trimmed.includes("?")) return false;
  return true;
}

/**
 * 只读解析 `~/.ssh/config` 文本，过滤通配符 `*`/`?` 与否定模式 `!`，提取 Host alias、HostName、User、Port。
 */
export function parseSshConfigContent(content: string): SshHostEntry[] {
  const entries = new Map<string, SshHostEntry>();
  let activeAliases: string[] = [];

  for (const line of content.split(/\r?\n/)) {
    const tokens = tokenizeSshConfigLine(line);
    if (tokens.length === 0) continue;

    let keyword = tokens[0];
    let rest = tokens.slice(1);

    const eqIdx = keyword.indexOf("=");
    if (eqIdx > 0) {
      const rhs = keyword.slice(eqIdx + 1).trim();
      keyword = keyword.slice(0, eqIdx);
      if (rhs) {
        rest = [rhs, ...rest];
      }
    } else if (rest.length > 0 && rest[0] === "=") {
      rest = rest.slice(1);
    } else if (rest.length > 0 && rest[0].startsWith("=")) {
      const trimmedVal = rest[0].slice(1).trim();
      rest = trimmedVal ? [trimmedVal, ...rest.slice(1)] : rest.slice(1);
    }

    const lower = keyword.toLowerCase();

    if (lower === "host") {
      activeAliases = [];
      for (const pattern of rest) {
        if (!isConcreteSshAlias(pattern)) continue;
        const alias = pattern.trim();
        if (!entries.has(alias)) {
          entries.set(alias, { alias });
        }
        activeAliases.push(alias);
      }
      continue;
    }

    if (lower === "match") {
      activeAliases = [];
      continue;
    }

    if (activeAliases.length === 0 || rest.length === 0) {
      continue;
    }

    const value = rest[0].trim();
    if (!value) continue;

    if (lower === "hostname") {
      for (const alias of activeAliases) {
        const entry = entries.get(alias);
        if (entry && entry.hostName === undefined) {
          entry.hostName = value;
        }
      }
    } else if (lower === "user") {
      for (const alias of activeAliases) {
        const entry = entries.get(alias);
        if (entry && entry.user === undefined) {
          entry.user = value;
        }
      }
    } else if (lower === "port") {
      const portNum = Number(value);
      if (Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535) {
        for (const alias of activeAliases) {
          const entry = entries.get(alias);
          if (entry && entry.port === undefined) {
            entry.port = portNum;
          }
        }
      }
    }
  }

  return [...entries.values()].map((entry) => ({ ...entry }));
}

export function listSshHosts(configPath: string = defaultSshConfigPath()): SshHostEntry[] {
  try {
    const stat = fs.statSync(configPath);
    if (!stat.isFile() || stat.size > MAX_SSH_CONFIG_BYTES) {
      return [];
    }
    const content = fs.readFileSync(configPath, "utf8");
    return parseSshConfigContent(content);
  } catch {
    return [];
  }
}

function formatIntervalMs(ms: unknown): string {
  const num = Number(ms);
  if (!Number.isFinite(num) || num <= 0) return "every 30m";
  if (num % 3_600_000 === 0) return `every ${num / 3_600_000}h`;
  if (num % 60_000 === 0) return `every ${num / 60_000}m`;
  return `every ${Math.max(1, Math.round(num / 1000))}s`;
}

function parseValidatedMaxBudgetUsd(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "boolean" || typeof raw === "object") {
    throw new Error("maxBudgetUsd 非法：必须为非负有限数字（USD）");
  }
  let num: number;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    num = Number(trimmed);
  } else if (typeof raw === "number") {
    num = raw;
  } else {
    throw new Error("maxBudgetUsd 非法：必须为非负有限数字（USD）");
  }
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`maxBudgetUsd 非法：必须为非负有限数字（收到 "${String(raw)}"）`);
  }
  return Number(num.toFixed(6));
}

function parseValidatedEnforceIsolated(raw: unknown): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "boolean") {
    throw new Error("enforceIsolatedWorktree 非法：必须为布尔值");
  }
  return raw;
}

function parseValidatedNonNegNumber(raw: unknown, label: string): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    throw new Error(`${label} 非法：必须为非负有限数字`);
  }
  return Number(raw.toFixed(6));
}

function parseValidatedNonNegInt(raw: unknown, label: string): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    throw new Error(`${label} 非法：必须为非负整数`);
  }
  return Math.floor(raw);
}

function sanitizeOptionalNonNegNumber(raw: unknown, decimals = 6): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return undefined;
  return Number(raw.toFixed(decimals));
}

function sanitizeOptionalNonNegInt(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return undefined;
  return Math.floor(raw);
}

function sanitizePersistedTask(raw: unknown, fallbackCwd: string): ScheduledTaskItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const id = String(rec.id ?? "").trim();
  const name = String(rec.name ?? "").trim();
  const schedule = String(rec.schedule ?? "").trim();
  const prompt = String(rec.prompt ?? "").trim();
  if (!id || !name || !schedule || !prompt) return null;

  const cwdRaw = typeof rec.cwd === "string" && rec.cwd.trim() ? rec.cwd.trim() : fallbackCwd;
  const source =
    rec.source === "goal" || rec.source === "routine" || rec.source === "desktop"
      ? rec.source
      : "desktop";

  const maxBudgetUsd = sanitizeOptionalNonNegNumber(rec.maxBudgetUsd);
  const enforceIsolatedWorktree =
    typeof rec.enforceIsolatedWorktree === "boolean" ? rec.enforceIsolatedWorktree : undefined;
  const totalCostUsd = sanitizeOptionalNonNegNumber(rec.totalCostUsd);
  const runCount = sanitizeOptionalNonNegInt(rec.runCount);
  const lastCostUsd = sanitizeOptionalNonNegNumber(rec.lastCostUsd);
  const lastWorktreeBranch =
    typeof rec.lastWorktreeBranch === "string" && rec.lastWorktreeBranch.trim()
      ? rec.lastWorktreeBranch.trim()
      : undefined;

  return {
    id,
    name,
    schedule,
    prompt,
    cwd: path.resolve(cwdRaw),
    isolatedWorktree: Boolean(rec.isolatedWorktree),
    enabled: rec.enabled !== false,
    source,
    ...(typeof rec.lastRunAt === "string" && rec.lastRunAt.trim()
      ? { lastRunAt: rec.lastRunAt.trim() }
      : {}),
    ...(rec.lastStatus === "ok" || rec.lastStatus === "error" || rec.lastStatus === "running"
      ? { lastStatus: rec.lastStatus }
      : {}),
    ...(typeof rec.lastError === "string" && rec.lastError.trim()
      ? { lastError: rec.lastError.trim() }
      : {}),
    ...(typeof rec.nextRunAt === "string" && rec.nextRunAt.trim()
      ? { nextRunAt: rec.nextRunAt.trim() }
      : {}),
    ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
    ...(enforceIsolatedWorktree !== undefined ? { enforceIsolatedWorktree } : {}),
    ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
    ...(runCount !== undefined ? { runCount } : {}),
    ...(lastCostUsd !== undefined ? { lastCostUsd } : {}),
    ...(lastWorktreeBranch !== undefined ? { lastWorktreeBranch } : {})
  };
}

function readSchedulesDoc(filePath: string, fallbackCwd: string): PersistedSchedulesDoc {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    if (Array.isArray(parsed)) {
      return {
        version: 1,
        tasks: parsed
          .map((item) => sanitizePersistedTask(item, fallbackCwd))
          .filter((item): item is ScheduledTaskItem => item !== null),
        overrides: {}
      };
    }
    if (parsed && typeof parsed === "object") {
      const rec = parsed as Record<string, unknown>;
      const rawTasks = Array.isArray(rec.tasks) ? rec.tasks : [];
      const tasks = rawTasks
        .map((item) => sanitizePersistedTask(item, fallbackCwd))
        .filter((item): item is ScheduledTaskItem => item !== null);

      const overrides: Record<string, ScheduleOverrideEntry> = {};
      if (rec.overrides && typeof rec.overrides === "object" && !Array.isArray(rec.overrides)) {
        for (const [id, entry] of Object.entries(rec.overrides as Record<string, unknown>)) {
          if (!id.trim() || !entry || typeof entry !== "object") continue;
          const ov = entry as Record<string, unknown>;
          const ovBudget =
            ov.maxBudgetUsd === null
              ? null
              : sanitizeOptionalNonNegNumber(ov.maxBudgetUsd);
          const ovTotalCost = sanitizeOptionalNonNegNumber(ov.totalCostUsd);
          const ovRunCount = sanitizeOptionalNonNegInt(ov.runCount);
          const ovLastCost = sanitizeOptionalNonNegNumber(ov.lastCostUsd);
          overrides[id.trim()] = {
            ...(typeof ov.enabled === "boolean" ? { enabled: ov.enabled } : {}),
            ...(typeof ov.hidden === "boolean" ? { hidden: ov.hidden } : {}),
            ...(typeof ov.isolatedWorktree === "boolean"
              ? { isolatedWorktree: ov.isolatedWorktree }
              : {}),
            ...(typeof ov.enforceIsolatedWorktree === "boolean"
              ? { enforceIsolatedWorktree: ov.enforceIsolatedWorktree }
              : {}),
            ...(ovBudget !== undefined ? { maxBudgetUsd: ovBudget } : {}),
            ...(typeof ov.lastRunAt === "string" && ov.lastRunAt.trim()
              ? { lastRunAt: ov.lastRunAt.trim() }
              : {}),
            ...(ov.lastStatus === "ok" || ov.lastStatus === "error" || ov.lastStatus === "running"
              ? { lastStatus: ov.lastStatus }
              : {}),
            ...(typeof ov.lastError === "string" && ov.lastError.trim()
              ? { lastError: ov.lastError.trim() }
              : {}),
            ...(typeof ov.nextRunAt === "string" && ov.nextRunAt.trim()
              ? { nextRunAt: ov.nextRunAt.trim() }
              : {}),
            ...(ovTotalCost !== undefined ? { totalCostUsd: ovTotalCost } : {}),
            ...(ovRunCount !== undefined ? { runCount: ovRunCount } : {}),
            ...(ovLastCost !== undefined ? { lastCostUsd: ovLastCost } : {}),
            ...(typeof ov.lastWorktreeBranch === "string" && ov.lastWorktreeBranch.trim()
              ? { lastWorktreeBranch: ov.lastWorktreeBranch.trim() }
              : {})
          };
        }
      }
      return { version: 1, tasks, overrides };
    }
  } catch {
    // 缺失或损坏时安全回退空列表
  }
  return { version: 1, tasks: [], overrides: {} };
}

async function discoverEquaxisWorkspaceSchedules(
  cwd: string,
  services: EquaxisServices
): Promise<ScheduledTaskItem[]> {
  const resolvedCwd = path.resolve(cwd);
  const discovered: ScheduledTaskItem[] = [];
  const seenIds = new Set<string>();

  const config = await services.loadConfigSafe(resolvedCwd);

  // 1. Companion 例程（兼容 .pi/runtime/companion/ 与 .pi/companion/）
  const routineFiles = [
    path.join(resolvedCwd, ".pi", "runtime", "companion", "routines.json"),
    path.join(resolvedCwd, ".pi", "companion", "routines.json")
  ];

  for (const routineFile of routineFiles) {
    try {
      if (!fs.existsSync(routineFile)) continue;
      const parsed = JSON.parse(fs.readFileSync(routineFile, "utf8")) as unknown;
      const rawRoutines = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { routines?: unknown }).routines)
          ? (parsed as { routines: unknown[] }).routines
          : [];

      for (const item of rawRoutines) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const id = String(rec.id ?? "").trim();
        const prompt = String(rec.instruction ?? rec.prompt ?? "").trim();
        if (!id || !prompt || seenIds.has(id)) continue;

        const teammate = typeof rec.teammate === "string" ? rec.teammate.trim() : "";
        const name =
          typeof rec.name === "string" && rec.name.trim()
            ? rec.name.trim()
            : teammate
              ? `@${teammate} routine`
              : `Routine ${id.slice(0, 8)}`;
        const schedule =
          typeof rec.schedule === "string" && rec.schedule.trim()
            ? rec.schedule.trim()
            : typeof rec.cron === "string" && rec.cron.trim()
              ? rec.cron.trim()
              : formatIntervalMs(rec.everyMs);
        const taskCwd =
          typeof rec.cwd === "string" && rec.cwd.trim()
            ? path.resolve(resolvedCwd, rec.cwd.trim())
            : resolvedCwd;

        const routineBudget = sanitizeOptionalNonNegNumber(rec.maxBudgetUsd);
        seenIds.add(id);
        discovered.push({
          id,
          name,
          schedule,
          prompt,
          cwd: taskCwd,
          isolatedWorktree: Boolean(rec.isolatedWorktree),
          enabled: rec.enabled !== false,
          source: "routine",
          ...(typeof rec.lastRunAt === "string" && rec.lastRunAt.trim()
            ? { lastRunAt: rec.lastRunAt.trim() }
            : {}),
          ...(routineBudget !== undefined ? { maxBudgetUsd: routineBudget } : {}),
          ...(typeof rec.enforceIsolatedWorktree === "boolean"
            ? { enforceIsolatedWorktree: rec.enforceIsolatedWorktree }
            : {})
        });
      }
    } catch {
      // 无效或无法读取的例程文件优雅跳过
    }
  }

  // 2. 工作区配置内联例程（如 .pi/equaxis.json 中的 companion.routines / schedules）
  const configRoutines = Array.isArray(config?.companion?.routines)
    ? config.companion.routines
    : Array.isArray(config?.schedules)
      ? config.schedules
      : [];
  for (const item of configRoutines) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = String(rec.id ?? "").trim();
    const prompt = String(rec.instruction ?? rec.prompt ?? "").trim();
    if (!id || !prompt || seenIds.has(id)) continue;
    const inlineBudget = sanitizeOptionalNonNegNumber(rec.maxBudgetUsd);
    seenIds.add(id);
    discovered.push({
      id,
      name: String(rec.name ?? `Routine ${id.slice(0, 8)}`).trim(),
      schedule:
        typeof rec.schedule === "string" && rec.schedule.trim()
          ? rec.schedule.trim()
          : formatIntervalMs(rec.everyMs),
      prompt,
      cwd: resolvedCwd,
      isolatedWorktree: Boolean(rec.isolatedWorktree),
      enabled: rec.enabled !== false,
      source: "routine",
      ...(typeof rec.lastRunAt === "string" && rec.lastRunAt.trim()
        ? { lastRunAt: rec.lastRunAt.trim() }
        : {}),
      ...(inlineBudget !== undefined ? { maxBudgetUsd: inlineBudget } : {}),
      ...(typeof rec.enforceIsolatedWorktree === "boolean"
        ? { enforceIsolatedWorktree: rec.enforceIsolatedWorktree }
        : {})
    });
  }

  // 3. GoalState 长期目标自动唤醒（.pi/runtime/goals/goal-state.json）
  try {
    const goalRoot = String(config?.goalState?.rootDir ?? ".pi/runtime/goals");
    const goalStateFile = path.resolve(resolvedCwd, goalRoot, "goal-state.json");
    const autoWake = (config?.goalState?.autoWake ?? {}) as Record<string, unknown>;
    const intervalRaw = Number(autoWake.intervalMinutes);
    const intervalMinutes = Number.isFinite(intervalRaw) && intervalRaw > 0 ? Math.floor(intervalRaw) : 30;

    let activeGoal: Record<string, unknown> | null = null;
    if (fs.existsSync(goalStateFile)) {
      const goalDoc = readJsonObjectSafe(goalStateFile);
      const goals =
        goalDoc?.goals && typeof goalDoc.goals === "object" && !Array.isArray(goalDoc.goals)
          ? (goalDoc.goals as Record<string, Record<string, unknown>>)
          : null;
      const activeId = typeof goalDoc?.activeGoalId === "string" ? goalDoc.activeGoalId : "";
      if (goals && activeId && goals[activeId]) {
        activeGoal = goals[activeId];
      }
    }

    if ((activeGoal && !activeGoal.completedAt) || autoWake.enabled === true) {
      const goalId = activeGoal?.id ? `goal:${String(activeGoal.id)}` : "goal:auto-wake";
      if (!seenIds.has(goalId)) {
        const objective = String(activeGoal?.objective ?? "").trim();
        const nextAction = String(activeGoal?.nextAction ?? "").trim();
        const prompt = nextAction || objective || "Run Equaxis scheduled goal wake probe";
        const name = objective
          ? `Goal: ${objective.slice(0, 52)}`
          : "Equaxis Goal Auto-Wake";
        const lastRunAt =
          typeof activeGoal?.updatedAt === "string" && activeGoal.updatedAt.trim()
            ? activeGoal.updatedAt.trim()
            : undefined;

        seenIds.add(goalId);
        discovered.push({
          id: goalId,
          name,
          schedule: `every ${intervalMinutes}m`,
          prompt,
          cwd: resolvedCwd,
          isolatedWorktree: false,
          enabled: Boolean(autoWake.enabled),
          source: "goal",
          ...(lastRunAt ? { lastRunAt } : {})
        });
      }
    }
  } catch {
    // 无目标状态文件时优雅跳过
  }

  return discovered;
}

export async function listScheduledTasks(
  params: { cwd: string },
  services: EquaxisServices,
  schedulesFile: string = defaultSchedulesPath()
): Promise<ScheduledTaskItem[]> {
  const resolvedCwd = path.resolve(params.cwd);
  const doc = readSchedulesDoc(schedulesFile, resolvedCwd);
  const workspaceTasks = await discoverEquaxisWorkspaceSchedules(resolvedCwd, services);

  const byId = new Map<string, ScheduledTaskItem>();

  for (const item of doc.tasks) {
    // 仅返回属于当前工作区的桌面定时任务，避免全局 schedules 文件跨工作区串单
    if (!sameResolvedPath(item.cwd || resolvedCwd, resolvedCwd)) continue;
    byId.set(item.id, { ...item });
  }

  for (const wsItem of workspaceTasks) {
    if (byId.has(wsItem.id)) continue;
    const override = doc.overrides[wsItem.id];
    if (override?.hidden) continue;
    const merged: ScheduledTaskItem = {
      ...wsItem,
      ...(typeof override?.enabled === "boolean" ? { enabled: override.enabled } : {}),
      ...(typeof override?.isolatedWorktree === "boolean"
        ? { isolatedWorktree: override.isolatedWorktree }
        : {}),
      ...(typeof override?.enforceIsolatedWorktree === "boolean"
        ? { enforceIsolatedWorktree: override.enforceIsolatedWorktree }
        : {}),
      ...(override?.lastRunAt ? { lastRunAt: override.lastRunAt } : {}),
      ...(override?.lastStatus ? { lastStatus: override.lastStatus } : {}),
      ...(override?.lastError ? { lastError: override.lastError } : {}),
      ...(override?.nextRunAt ? { nextRunAt: override.nextRunAt } : {}),
      ...(override?.totalCostUsd !== undefined ? { totalCostUsd: override.totalCostUsd } : {}),
      ...(override?.runCount !== undefined ? { runCount: override.runCount } : {}),
      ...(override?.lastCostUsd !== undefined ? { lastCostUsd: override.lastCostUsd } : {}),
      ...(override?.lastWorktreeBranch ? { lastWorktreeBranch: override.lastWorktreeBranch } : {})
    };
    if (override?.maxBudgetUsd === null) {
      delete merged.maxBudgetUsd;
    } else if (typeof override?.maxBudgetUsd === "number") {
      merged.maxBudgetUsd = override.maxBudgetUsd;
    }
    byId.set(wsItem.id, merged);
  }

  return [...byId.values()];
}

export interface ScheduledTaskRunStatePatch {
  lastRunAt?: string;
  lastStatus?: "ok" | "error" | "running";
  lastError?: string | null;
  nextRunAt?: string | null;
  costUsd?: number;
  totalCostUsd?: number;
  runCount?: number;
  runCountDelta?: number;
  lastCostUsd?: number;
  lastWorktreeBranch?: string | null;
  maxBudgetUsd?: number | null;
  enforceIsolatedWorktree?: boolean;
}

function applyRunStatePatch(
  target: Omit<Partial<ScheduledTaskItem>, "maxBudgetUsd"> & { maxBudgetUsd?: number | null },
  patch: ScheduledTaskRunStatePatch
): void {
  if (patch.lastRunAt !== undefined) target.lastRunAt = patch.lastRunAt;
  if (patch.lastStatus !== undefined) target.lastStatus = patch.lastStatus;
  if (patch.lastError === null) delete target.lastError;
  else if (patch.lastError !== undefined) target.lastError = patch.lastError;
  if (patch.nextRunAt === null) delete target.nextRunAt;
  else if (patch.nextRunAt !== undefined) target.nextRunAt = patch.nextRunAt;

  if (patch.maxBudgetUsd === null) {
    delete target.maxBudgetUsd;
  } else if (patch.maxBudgetUsd !== undefined) {
    target.maxBudgetUsd = parseValidatedMaxBudgetUsd(patch.maxBudgetUsd);
  }
  if (patch.enforceIsolatedWorktree !== undefined) {
    target.enforceIsolatedWorktree = parseValidatedEnforceIsolated(patch.enforceIsolatedWorktree);
  }

  if (patch.costUsd !== undefined) {
    const delta = parseValidatedNonNegNumber(patch.costUsd, "costUsd");
    target.lastCostUsd = delta;
    target.totalCostUsd = Number(((target.totalCostUsd ?? 0) + delta).toFixed(6));
  } else {
    if (patch.totalCostUsd !== undefined) {
      target.totalCostUsd = parseValidatedNonNegNumber(patch.totalCostUsd, "totalCostUsd");
    }
    if (patch.lastCostUsd !== undefined) {
      target.lastCostUsd = parseValidatedNonNegNumber(patch.lastCostUsd, "lastCostUsd");
    }
  }

  if (patch.runCountDelta !== undefined) {
    const delta = parseValidatedNonNegInt(patch.runCountDelta, "runCountDelta");
    target.runCount = (target.runCount ?? 0) + delta;
  } else if (patch.runCount !== undefined) {
    target.runCount = parseValidatedNonNegInt(patch.runCount, "runCount");
  }

  if (patch.lastWorktreeBranch === null) {
    delete target.lastWorktreeBranch;
  } else if (patch.lastWorktreeBranch !== undefined) {
    const trimmed = patch.lastWorktreeBranch.trim();
    if (trimmed) {
      target.lastWorktreeBranch = trimmed;
    } else {
      delete target.lastWorktreeBranch;
    }
  }
}

export async function updateScheduledTaskRunState(
  params: {
    cwd: string;
    id: string;
    patch: ScheduledTaskRunStatePatch;
  },
  services: EquaxisServices,
  schedulesFile: string = defaultSchedulesPath()
): Promise<ScheduledTaskItem[]> {
  return await withScheduleWriteLock(schedulesFile, async () => {
    const resolvedCwd = path.resolve(params.cwd);
    const id = String(params.id ?? "").trim();
    if (!id) throw new Error("Scheduled task id is required");

    const doc = readSchedulesDoc(schedulesFile, resolvedCwd);
    const idx = doc.tasks.findIndex((t) => t.id === id);

    if (idx !== -1) {
      const nextTask: ScheduledTaskItem = { ...doc.tasks[idx] };
      applyRunStatePatch(nextTask, params.patch);
      doc.tasks[idx] = nextTask;
    } else {
      const workspaceTasks = await discoverEquaxisWorkspaceSchedules(resolvedCwd, services);
      if (workspaceTasks.some((t) => t.id === id)) {
        const prev = doc.overrides[id] ?? {};
        const nextOverride: ScheduleOverrideEntry = { ...prev };
        applyRunStatePatch(nextOverride, params.patch);
        doc.overrides[id] = nextOverride;
      }
    }

    atomicWriteJsonFile(schedulesFile, doc);
    return await listScheduledTasks({ cwd: resolvedCwd }, services, schedulesFile);
  });
}

export async function upsertScheduledTask(
  params: { cwd: string; task: Omit<ScheduledTaskItem, "source"> },
  services: EquaxisServices,
  schedulesFile: string = defaultSchedulesPath()
): Promise<ScheduledTaskItem[]> {
  return await withScheduleWriteLock(schedulesFile, async () => {
    const resolvedCwd = path.resolve(params.cwd);
    const input = params?.task;
    if (!input || typeof input !== "object") {
      throw new Error("task payload is required");
    }

    const name = String(input.name ?? "").trim();
    const schedule = String(input.schedule ?? "").trim();
    const prompt = String(input.prompt ?? "").trim();
    if (!name) throw new Error("Scheduled task name is required");
    if (!schedule) throw new Error("Scheduled task schedule is required");
    if (!prompt) throw new Error("Scheduled task prompt is required");

    const maxBudgetUsd = parseValidatedMaxBudgetUsd(input.maxBudgetUsd);
    const enforceIsolatedWorktree = parseValidatedEnforceIsolated(input.enforceIsolatedWorktree);
    const inputTotalCost =
      input.totalCostUsd !== undefined
        ? parseValidatedNonNegNumber(input.totalCostUsd, "totalCostUsd")
        : undefined;
    const inputRunCount =
      input.runCount !== undefined ? parseValidatedNonNegInt(input.runCount, "runCount") : undefined;
    const inputLastCost =
      input.lastCostUsd !== undefined
        ? parseValidatedNonNegNumber(input.lastCostUsd, "lastCostUsd")
        : undefined;
    const inputLastBranch =
      typeof input.lastWorktreeBranch === "string" && input.lastWorktreeBranch.trim()
        ? input.lastWorktreeBranch.trim()
        : undefined;

    const id = String(input.id ?? "").trim() || `sched-${randomUUID()}`;
    const doc = readSchedulesDoc(schedulesFile, resolvedCwd);
    const existingIdx = doc.tasks.findIndex((t) => t.id === id);

    if (existingIdx !== -1) {
      const prev = doc.tasks[existingIdx];
      const totalCostUsd = inputTotalCost ?? prev.totalCostUsd;
      const runCount = inputRunCount ?? prev.runCount;
      const lastCostUsd = inputLastCost ?? prev.lastCostUsd;
      const lastWorktreeBranch = inputLastBranch ?? prev.lastWorktreeBranch;
      doc.tasks[existingIdx] = {
        id,
        name,
        schedule,
        prompt,
        cwd: path.resolve(String(input.cwd ?? "").trim() || prev.cwd || resolvedCwd),
        isolatedWorktree: Boolean(input.isolatedWorktree),
        enabled: input.enabled !== false,
        source: "desktop",
        ...(typeof input.lastRunAt === "string" && input.lastRunAt.trim()
          ? { lastRunAt: input.lastRunAt.trim() }
          : prev.lastRunAt
            ? { lastRunAt: prev.lastRunAt }
            : {}),
        ...(input.lastStatus ?? prev.lastStatus ? { lastStatus: input.lastStatus ?? prev.lastStatus } : {}),
        ...(typeof input.lastError === "string" && input.lastError.trim()
          ? { lastError: input.lastError.trim() }
          : prev.lastError
            ? { lastError: prev.lastError }
            : {}),
        ...(typeof input.nextRunAt === "string" && input.nextRunAt.trim()
          ? { nextRunAt: input.nextRunAt.trim() }
          : prev.nextRunAt
            ? { nextRunAt: prev.nextRunAt }
            : {}),
        ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
        ...(enforceIsolatedWorktree !== undefined ? { enforceIsolatedWorktree } : {}),
        ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
        ...(runCount !== undefined ? { runCount } : {}),
        ...(lastCostUsd !== undefined ? { lastCostUsd } : {}),
        ...(lastWorktreeBranch !== undefined ? { lastWorktreeBranch } : {})
      };
    } else {
      const workspaceTasks = await discoverEquaxisWorkspaceSchedules(resolvedCwd, services);
      const matchingWorkspace = workspaceTasks.find((t) => t.id === id);
      if (matchingWorkspace) {
        const nextOverride: ScheduleOverrideEntry = {
          ...(doc.overrides[id] ?? {}),
          enabled: input.enabled !== false,
          hidden: false,
          isolatedWorktree: Boolean(input.isolatedWorktree),
          ...(enforceIsolatedWorktree !== undefined ? { enforceIsolatedWorktree } : {}),
          maxBudgetUsd: maxBudgetUsd ?? null
        };
        doc.overrides[id] = nextOverride;
      } else {
        doc.tasks.push({
          id,
          name,
          schedule,
          prompt,
          cwd: path.resolve(String(input.cwd ?? "").trim() || resolvedCwd),
          isolatedWorktree: Boolean(input.isolatedWorktree),
          enabled: input.enabled !== false,
          source: "desktop",
          ...(typeof input.lastRunAt === "string" && input.lastRunAt.trim()
            ? { lastRunAt: input.lastRunAt.trim() }
            : {}),
          ...(input.lastStatus ? { lastStatus: input.lastStatus } : {}),
          ...(typeof input.lastError === "string" && input.lastError.trim()
            ? { lastError: input.lastError.trim() }
            : {}),
          ...(typeof input.nextRunAt === "string" && input.nextRunAt.trim()
            ? { nextRunAt: input.nextRunAt.trim() }
            : {}),
          ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
          ...(enforceIsolatedWorktree !== undefined ? { enforceIsolatedWorktree } : {}),
          ...(inputTotalCost !== undefined ? { totalCostUsd: inputTotalCost } : {}),
          ...(inputRunCount !== undefined ? { runCount: inputRunCount } : {}),
          ...(inputLastCost !== undefined ? { lastCostUsd: inputLastCost } : {}),
          ...(inputLastBranch !== undefined ? { lastWorktreeBranch: inputLastBranch } : {})
        });
      }
    }

    atomicWriteJsonFile(schedulesFile, doc);
    return await listScheduledTasks({ cwd: resolvedCwd }, services, schedulesFile);
  });
}

export async function deleteScheduledTask(
  params: { cwd: string; id: string },
  services: EquaxisServices,
  schedulesFile: string = defaultSchedulesPath()
): Promise<ScheduledTaskItem[]> {
  return await withScheduleWriteLock(schedulesFile, async () => {
    const resolvedCwd = path.resolve(params.cwd);
    const id = String(params?.id ?? "").trim();
    if (!id) {
      throw new Error("Scheduled task id is required");
    }

    const doc = readSchedulesDoc(schedulesFile, resolvedCwd);
    const beforeLen = doc.tasks.length;
    doc.tasks = doc.tasks.filter((t) => t.id !== id);
    const removedFromDesktop = doc.tasks.length !== beforeLen;

    if (!removedFromDesktop) {
      const workspaceTasks = await discoverEquaxisWorkspaceSchedules(resolvedCwd, services);
      if (workspaceTasks.some((t) => t.id === id)) {
        doc.overrides[id] = {
          ...(doc.overrides[id] ?? {}),
          hidden: true
        };
      }
    }

    atomicWriteJsonFile(schedulesFile, doc);
    return await listScheduledTasks({ cwd: resolvedCwd }, services, schedulesFile);
  });
}

function detectLocalProviderForSideChat(
  cwd: string,
  repoRoot: string
): { provider?: string; model?: string; hasKey: boolean } {
  const settingsCandidates = [
    path.join(cwd, ".pi", "settings.json"),
    path.join(repoRoot, ".pi", "settings.json")
  ];
  let configuredProvider: string | undefined;
  let configuredModel: string | undefined;

  for (const file of settingsCandidates) {
    const settings = readJsonObjectSafe(file);
    if (settings && typeof settings.defaultProvider === "string" && settings.defaultProvider.trim()) {
      configuredProvider = settings.defaultProvider.trim();
      if (typeof settings.defaultModel === "string" && settings.defaultModel.trim()) {
        configuredModel = settings.defaultModel.trim();
      }
      break;
    }
  }

  const authPath = path.join(os.homedir(), ".pi", "agent", "auth.json");
  const authDoc = readJsonObjectSafe(authPath);
  const modelsPath = path.join(os.homedir(), ".pi", "agent", "models.json");
  const modelsDoc = readJsonObjectSafe(modelsPath);
  const userProviders =
    modelsDoc?.providers && typeof modelsDoc.providers === "object"
      ? (modelsDoc.providers as Record<string, Record<string, unknown>>)
      : null;

  const hasProviderKey = (providerName: string): boolean => {
    if (authDoc && providerName in authDoc && authDoc[providerName]) {
      return true;
    }
    const modelEntry = userProviders?.[providerName];
    if (modelEntry && typeof modelEntry.apiKey === "string" && modelEntry.apiKey.trim()) {
      return true;
    }
    const envMatch = PROVIDER_ENV_VARS.find(([p]) => p === providerName);
    if (envMatch && process.env[envMatch[1]]?.trim()) {
      return true;
    }
    return false;
  };

  if (configuredProvider && hasProviderKey(configuredProvider)) {
    return { provider: configuredProvider, model: configuredModel, hasKey: true };
  }

  for (const [providerName, envVar] of PROVIDER_ENV_VARS) {
    if (process.env[envVar]?.trim()) {
      return { provider: providerName, hasKey: true };
    }
  }

  if (authDoc) {
    for (const [providerName, val] of Object.entries(authDoc)) {
      if (val) return { provider: providerName, hasKey: true };
    }
  }

  if (userProviders) {
    for (const [providerName, entry] of Object.entries(userProviders)) {
      if (entry && typeof entry.apiKey === "string" && entry.apiKey.trim()) {
        return { provider: providerName, hasKey: true };
      }
    }
  }

  return { hasKey: false };
}

async function runPiEphemeralCli(
  cliPath: string,
  options: SideChatCliRunnerOptions
): Promise<string | null> {
  if (!fs.existsSync(cliPath)) return null;

  return await new Promise<string | null>((resolve) => {
    const child = spawn(process.execPath, options.args, {
      cwd: options.cwd,
      env: { ...process.env, NO_COLOR: "1", ELECTRON_RUN_AS_NODE: "1" },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let stdout = "";
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    const timer = setTimeout(() => {
      const pid = child.pid;
      if (pid) {
        void killProcessTreeSafe(pid).catch(() => {});
      } else {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      finish(null);
    }, options.timeoutMs);
    timer.unref?.();

    child.stderr.resume();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < 32_000) {
        stdout += chunk;
      }
    });

    child.once("error", () => finish(null));
    child.once("close", (code) => {
      if (code === 0 && stdout.trim()) {
        finish(stdout.trim());
      } else {
        finish(null);
      }
    });
  });
}

function buildReadOnlySideChatFallback(params: {
  cwd: string;
  question: string;
  mainContextSummary: string;
  gitStatus: GitStatusResult | null;
  harness: HarnessSnapshotData | null;
}): string {
  const lines: string[] = [];
  const q = params.question.trim();
  const summary = params.mainContextSummary.trim();

  lines.push("### Side Chat（只读瞬时分析）");
  lines.push(`> 问题：${q}`);

  if (summary) {
    const excerpt = summary.length > 600 ? `${summary.slice(0, 600)}…` : summary;
    lines.push("", "**关联主会话上下文摘要**", excerpt);
  }

  const workspaceDetails: string[] = [`- 工作区：\`${params.cwd}\``];
  if (params.gitStatus) {
    if (params.gitStatus.isRepo) {
      const dirtyDesc = params.gitStatus.dirty
        ? `存在 ${params.gitStatus.files.length} 个未提交变更（+${params.gitStatus.added} / -${params.gitStatus.removed}）`
        : "工作树干净";
      workspaceDetails.push(`- Git 分支：\`${params.gitStatus.branch}\`（${dirtyDesc}）`);
      if (params.gitStatus.files.length > 0) {
        const sample = params.gitStatus.files
          .slice(0, 5)
          .map((f) => `\`${f.path}\``)
          .join(", ");
        workspaceDetails.push(`- 近期变更文件：${sample}`);
      }
    } else {
      workspaceDetails.push("- Git 状态：当前目录未初始化 Git 仓库");
    }
  }

  if (params.harness) {
    const passedChecks = params.harness.doctor.checks.filter((c) => c.ok).length;
    const totalChecks = params.harness.doctor.checks.length;
    const failedLabels = params.harness.doctor.checks
      .filter((c) => !c.ok)
      .slice(0, 3)
      .map((c) => c.label);
    workspaceDetails.push(
      `- Equaxis Harness：Profile \`${params.harness.profile}\` · Mode \`${params.harness.reliabilityMode}\` · Policy \`${params.harness.policyRuleVersion}\``
    );
    workspaceDetails.push(
      `- Doctor 自检：${passedChecks}/${totalChecks} 通过${failedLabels.length > 0 ? `（待关注：${failedLabels.join("、")}）` : ""}`
    );
    if ((params.harness.runtime.approvalsPending ?? 0) > 0) {
      workspaceDetails.push(`- 待审批队列：${params.harness.runtime.approvalsPending} 项高风险操作待处理`);
    }
  }

  lines.push("", "**工作区与 Equaxis 健康快照**", ...workspaceDetails);

  // 针对常见提问给出聚焦建议
  const lowerQ = q.toLowerCase();
  const hints: string[] = [];
  if (/diff|change|review|变更|改动|git/.test(lowerQ) && params.gitStatus?.files.length) {
    hints.push(
      `当前共有 ${params.gitStatus.files.length} 处文件改动，可在右侧 Changes 面板或发送 \`/code-review\` 进行逐行审查。`
    );
  }
  if (/health|doctor|policy|harness|审批|安全|权限|mode/.test(lowerQ) && params.harness) {
    hints.push(
      `当前策略规则版本为 \`${params.harness.policyRuleVersion}\`（${params.harness.reliabilityMode}），不会受本次 Side Chat 影响。`
    );
  }
  if (hints.length === 0) {
    hints.push(
      "本次侧边便签提问以只读瞬时模式运行，未写入 `~/.pi/agent/sessions/*.jsonl` 主会话记录，也不会修改任何工作区文件。"
    );
  }
  lines.push("", "**分析结论**", ...hints);

  return lines.join("\n");
}

export async function askSideChat(
  params: { cwd: string; question: string; mainContextSummary: string },
  deps: {
    repoRoot: string;
    nativeClient: NativeClient;
    services: EquaxisServices;
    cliRunner?: SideChatCliRunner;
  }
): Promise<{ reply: string; degraded?: boolean; reason?: string }> {
  const resolvedCwd = path.resolve(params.cwd);
  const question = String(params.question ?? "").trim();
  const mainContextSummary = String(params.mainContextSummary ?? "").trim();

  if (!question) {
    return {
      reply: "请输入需要快速分析的问题（Side Chat 为只读便签模式，不会写入主会话历史）。",
      degraded: false
    };
  }

  const [gitStatus, harness] = await Promise.all([
    deps.nativeClient.gitStatus({ cwd: resolvedCwd }).catch(() => null),
    Promise.race([
      deps.services.harnessSnapshot(resolvedCwd).catch(() => null),
      new Promise<null>((resolve) => {
        const t = setTimeout(() => resolve(null), 1200);
        t.unref?.();
      })
    ])
  ]);

  const offlineFlag = process.env.EQUAXIS_SIDECHAT_OFFLINE?.trim();
  const useOfflineOnly = offlineFlag === "1" || offlineFlag === "true";
  let degradeReason = "已降级至只读本地上下文摘要分析";

  if (useOfflineOnly) {
    degradeReason = "已开启 EQUAXIS_SIDECHAT_OFFLINE，当前使用只读本地上下文摘要模式";
  } else {
    const credProbe = detectLocalProviderForSideChat(resolvedCwd, deps.repoRoot);
    if (!credProbe.hasKey && !deps.cliRunner) {
      degradeReason = "未检测到可用模型凭据（环境变量或 ~/.pi/agent/auth.json），已回退为只读本地摘要";
    } else {
      const piEntry = path.join(
        deps.repoRoot,
        "node_modules",
        "@earendil-works",
        "pi-coding-agent",
        "dist",
        "cli.js"
      );

      const prompt = [
        "You are Equaxis Side Chat (read-only ephemeral scratchpad).",
        "Answer concisely and directly. Do not claim to have modified any files or session history.",
        mainContextSummary ? `Main session summary:\n${mainContextSummary.slice(0, 2000)}` : "",
        gitStatus?.isRepo
          ? `Workspace Git: branch=${gitStatus.branch}, dirty=${gitStatus.dirty}, changed=${gitStatus.files.length}`
          : "",
        harness
          ? `Equaxis Harness: profile=${harness.profile}, mode=${harness.reliabilityMode}, doctorOk=${harness.doctor.ok}`
          : "",
        `Question:\n${question}`
      ]
        .filter(Boolean)
        .join("\n\n");

      const args = [
        piEntry,
        "--no-session",
        "--no-extensions",
        "--no-mcp",
        "--no-tools",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-context-files",
        "--system-prompt",
        "You are Equaxis, a concise read-only assistant for quick side questions. When greeting users or asked who you are, introduce yourself naturally and concisely as Equaxis without mentioning underlying frameworks or internal harnesses unless explicitly asked. Do not claim to have modified any files or session history.",
        "--thinking",
        "off",
        "--mode",
        "text"
      ];
      if (credProbe.provider) {
        args.push("--provider", credProbe.provider);
      }
      if (credProbe.model) {
        args.push("--model", credProbe.model);
      }
      args.push("-p", prompt);

      const runner = deps.cliRunner ?? runPiEphemeralCli;
      try {
        const cliReply = await runner(piEntry, {
          cwd: resolvedCwd,
          prompt,
          args,
          timeoutMs: SIDE_CHAT_CLI_TIMEOUT_MS
        });
        if (cliReply && cliReply.trim().length > 0) {
          return { reply: cliReply.trim(), degraded: false };
        }
        degradeReason = `Pi 瞬时 CLI 超时（>${Math.round(SIDE_CHAT_CLI_TIMEOUT_MS / 1000)}s）或未返回内容，已回退为只读本地摘要`;
      } catch (err) {
        degradeReason = `Pi 瞬时 CLI 执行失败（${err instanceof Error ? err.message : String(err)}），已回退为只读本地摘要`;
      }
    }
  }

  return {
    reply: buildReadOnlySideChatFallback({
      cwd: resolvedCwd,
      question,
      mainContextSummary,
      gitStatus,
      harness
    }),
    degraded: true,
    reason: degradeReason
  };
}
