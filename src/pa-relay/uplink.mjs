import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { assertPathInsideBase, isSameOrInside } from "#protocol/path-safety";
import { PA_PERSONAL_SYNC_CAPABILITY } from "#protocol/pa-personal-sync";
import { createPrimaryPersonalSyncController } from "../personal/sync-controller.mjs";
import {
  NON_SECRET_TOKEN_COUNT_KEY_RE,
  SENSITIVE_KEY_RE,
  STRUCTURAL_METADATA_KEYS,
  redactSecretText
} from "#protocol/secrets";
import { hasCredentials, loadModelCatalog, resolveDefaultMainModel } from "../model-slots.mjs";
import {
  collectReadableAgentDirs,
  readEquaxisMagpieConfig,
  readPiSettingsSafe,
  resolveEffectiveHome
} from "../model-slots-paths.mjs";
import { buildNodeWsUrl, discoverLocalProjects } from "./config.mjs";
import { listNodeWorkspaceFiles, readNodeWorkspaceFile } from "./files-ops.mjs";
import {
  DEFAULT_COALESCE_MS,
  MAX_PA_FRAME_BYTES,
  computeDispatchPayloadHash,
  createEventCoalescer,
  normalizeNodeHello,
  normalizeNodeSnapshot,
  safeParseJsonFrame,
  truncateUtf8ToByteLimit,
  verifyApprovalAction
} from "./protocol.mjs";
import {
  assertSafeSessionFile,
  listDiskSessions,
  readDiskSessionHistory,
  readSessionHeaderId
} from "./session-store.mjs";

const execFileAsync = promisify(execFile);
const MAX_DIFF_PATCH_BYTES = 384 * 1024;
const UPLINK_CAPABILITIES = Object.freeze([
  "dispatch_ack_v1",
  "turn_bound_v1",
  "dispatch_dedup_v1",
  "pair_v1",
  PA_PERSONAL_SYNC_CAPABILITY
]);
const ALL_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const DEFAULT_REASONING_LEVELS = ["off", "minimal", "low", "medium", "high"];
const PROVIDER_API_KEY_ENV = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  google: "GEMINI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  groq: "GROQ_API_KEY",
  xai: "XAI_API_KEY",
  mistral: "MISTRAL_API_KEY",
  "azure-openai-responses": "AZURE_OPENAI_API_KEY",
  cerebras: "CEREBRAS_API_KEY",
  fireworks: "FIREWORKS_API_KEY",
  huggingface: "HF_TOKEN",
  "kimi-coding": "MOONSHOT_API_KEY",
  "moonshotai-cn": "MOONSHOT_API_KEY",
  minimax: "MINIMAX_API_KEY",
  "minimax-cn": "MINIMAX_API_KEY"
};

function scrubOutboundValue(
  value,
  extraSecrets = [],
  depth = 0,
  structuralKey = false,
  seen = new WeakSet()
) {
  if (value === null || value === undefined) return value;
  const secrets = Array.isArray(extraSecrets)
    ? extraSecrets.filter((item) => typeof item === "string" && item.length >= 8)
    : [];
  if (typeof value === "string") {
    let out = redactSecretText(value, { mode: "full", structuralKey });
    for (const secret of secrets) {
      out = out.split(secret).join("[REDACTED:pa_token]");
    }
    return out;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "object") {
    // 超过最大嵌套深度或存在循环引用时强制 fail-closed 截断，绝不原样放行未脱敏对象
    if (depth >= 8 || seen.has(value)) return "[TRUNCATED]";
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value
          .slice(0, 200)
          .map((item) => scrubOutboundValue(item, secrets, depth + 1, false, seen));
      }
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        const isStructural = STRUCTURAL_METADATA_KEYS.has(k);
        if (!isStructural && !NON_SECRET_TOKEN_COUNT_KEY_RE.test(k) && SENSITIVE_KEY_RE.test(k)) {
          out[k] = "[REDACTED]";
        } else {
          out[k] = scrubOutboundValue(v, secrets, depth + 1, isStructural, seen);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return String(value);
}

function sanitizeOutboundError(err, extraSecrets = []) {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  return String(scrubOutboundValue(raw, extraSecrets)).slice(0, 600);
}

function resolveRealBestEffort(targetPath) {
  const resolved = path.resolve(String(targetPath ?? ""));
  const trailing = [];
  let probe = resolved;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) return resolved;
    trailing.unshift(path.basename(probe));
    probe = parent;
  }
  try {
    const realBase = fs.realpathSync.native(probe);
    return trailing.length > 0 ? path.join(realBase, ...trailing) : realBase;
  } catch {
    // catch-ok: realpath 解析失败时回退词法绝对路径
    return resolved;
  }
}

/** 通过本机 Hub Daemon HTTP 控制面发起请求（强制携带 X-Equaxis-Token） */
async function callLocalHub(hubUrl, hubToken, routePath, { method = "GET", body } = {}) {
  const url = `${hubUrl.replace(/\/+$/, "")}${routePath}`;
  const headers = {
    "X-Equaxis-Token": hubToken,
    ...(body !== undefined ? { "Content-Type": "application/json" } : {})
  };
  const res = await fetch(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // catch-ok: 非 JSON 响应按原始文本错误兜底包装
    json = { ok: false, raw: text };
  }
  if (!res.ok) {
    throw new Error(json?.error || json?.message || `Hub HTTP ${res.status}`);
  }
  return json;
}

function mapGitStatusCode(xy) {
  if (xy === "??") return "untracked";
  if (xy.includes("D")) return "deleted";
  if (xy.includes("R")) return "renamed";
  if (xy.includes("A") || xy.includes("C")) return "added";
  return "modified";
}

function parseGitNumstat(stdout, targetMap) {
  for (const rawLine of String(stdout ?? "").replace(/\r\n/g, "\n").split("\n")) {
    if (!rawLine) continue;
    const parts = rawLine.split("\t");
    if (parts.length < 3) continue;
    const added = parts[0] === "-" ? 0 : Number.parseInt(parts[0], 10) || 0;
    const removed = parts[1] === "-" ? 0 : Number.parseInt(parts[1], 10) || 0;
    const filePath = parts.slice(2).join("\t").replace(/\\/g, "/").trim();
    if (!filePath) continue;
    const prev = targetMap.get(filePath) ?? { added: 0, removed: 0 };
    targetMap.set(filePath, { added: prev.added + added, removed: prev.removed + removed });
  }
}

function countUntrackedLinesSafe(cwd, relPath) {
  try {
    const abs = assertPathInsideBase(path.join(cwd, relPath), cwd);
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size > 256 * 1024) return 0;
    const buf = fs.readFileSync(abs);
    if (buf.subarray(0, 8192).includes(0)) return 0;
    const txt = buf.toString("utf8");
    return txt.length === 0 ? 0 : txt.split(/\r?\n/).length;
  } catch {
    // catch-ok: 未跟踪文件行数统计失败或越界时返回 0
    return 0;
  }
}

async function readGitDiffSummary(cwd) {
  const execOpts = { cwd, timeout: 6000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 };
  try {
    const [branchRes, statusRes, statRes, cachedStatRes, numRes, cachedNumRes] = await Promise.all([
      execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], execOpts).catch(() => ({ stdout: "" })),
      execFileAsync("git", ["-c", "core.quotepath=false", "status", "--short"], execOpts),
      execFileAsync("git", ["diff", "--stat"], execOpts).catch(() => ({ stdout: "" })),
      execFileAsync("git", ["diff", "--cached", "--stat"], execOpts).catch(() => ({ stdout: "" })),
      execFileAsync("git", ["-c", "core.quotepath=false", "diff", "--numstat"], execOpts).catch(() => ({
        stdout: ""
      })),
      execFileAsync("git", ["-c", "core.quotepath=false", "diff", "--cached", "--numstat"], execOpts).catch(
        () => ({ stdout: "" })
      )
    ]);

    const numstat = new Map();
    parseGitNumstat(numRes.stdout, numstat);
    parseGitNumstat(cachedNumRes.stdout, numstat);

    const files = [];
    const seen = new Set();
    for (const line of statusRes.stdout.replace(/\r\n/g, "\n").split("\n")) {
      if (line.length < 4) continue;
      const xy = line.slice(0, 2);
      let rawPath = line.slice(3).trim();
      if (rawPath.includes(" -> ")) {
        const arrowParts = rawPath.split(" -> ");
        rawPath = arrowParts[arrowParts.length - 1].trim();
      }
      if (rawPath.startsWith('"') && rawPath.endsWith('"')) {
        rawPath = rawPath.slice(1, -1);
      }
      const normPath = rawPath.replace(/\\/g, "/");
      if (!normPath || seen.has(normPath)) continue;
      seen.add(normPath);
      const status = mapGitStatusCode(xy);
      const counts = numstat.get(normPath);
      const added =
        counts?.added ?? (status === "untracked" ? countUntrackedLinesSafe(cwd, normPath) : 0);
      const removed = counts?.removed ?? 0;
      files.push({ path: normPath, status, added, removed });
    }

    for (const [filePath, counts] of numstat.entries()) {
      if (seen.has(filePath)) continue;
      seen.add(filePath);
      files.push({ path: filePath, status: "modified", added: counts.added, removed: counts.removed });
    }

    const diffStat = [statRes.stdout.trim(), cachedStatRes.stdout.trim()].filter(Boolean).join("\n");
    const rawBranch = branchRes.stdout.trim();
    return {
      ok: true,
      branch: redactSecretText(rawBranch === "HEAD" ? "" : rawBranch, { mode: "full" }),
      status: redactSecretText(statusRes.stdout.trimEnd(), { mode: "full" }),
      diffStat: redactSecretText(diffStat, { mode: "full" }),
      files
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function readGitDiffFile(cwd, rawFilePath, staged = false) {
  if (typeof rawFilePath !== "string" || !rawFilePath.trim()) {
    throw new Error("filePath is required");
  }
  const checked = assertPathInsideBase(rawFilePath.trim(), cwd, { allowAbsolute: true });
  const relPath = checked.relPath.replace(/\\/g, "/");
  if (!relPath || relPath === ".") {
    throw new Error("filePath must reference a file inside cwd");
  }

  const execOpts = { cwd, timeout: 6000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 };
  const diffArgs = staged ? ["diff", "--cached", "--", relPath] : ["diff", "--", relPath];
  const { stdout } = await execFileAsync("git", diffArgs, execOpts);
  let rawPatch = stdout;

  if (!staged && !rawPatch) {
    const statusRes = await execFileAsync(
      "git",
      ["-c", "core.quotepath=false", "status", "--short", "--", relPath],
      execOpts
    ).catch(() => ({ stdout: "" }));
    if (statusRes.stdout.startsWith("??") && fs.existsSync(checked.realPath)) {
      const st = fs.statSync(checked.realPath);
      if (st.isFile() && st.size <= 512 * 1024) {
        const buf = fs.readFileSync(checked.realPath);
        if (!buf.subarray(0, 8192).includes(0)) {
          const lines = buf.toString("utf8").replace(/\r\n/g, "\n").split("\n");
          rawPatch = [
            `diff --git a/${relPath} b/${relPath}`,
            "new file mode 100644",
            "--- /dev/null",
            `+++ b/${relPath}`,
            `@@ -0,0 +1,${lines.length} @@`,
            ...lines.map((l) => `+${l}`)
          ].join("\n");
        }
      }
    }
  }

  const redacted = redactSecretText(rawPatch, { mode: "full" });
  const totalBytes = Buffer.byteLength(redacted, "utf8");
  const capped = truncateUtf8ToByteLimit(redacted, MAX_DIFF_PATCH_BYTES);
  return {
    ok: true,
    filePath: relPath,
    patch: capped.text,
    truncated: capped.truncated,
    totalBytes
  };
}

function resolveModelThinkingLevels(info) {
  if (info?.reasoning === false) return ["off"];
  if (info?.thinkingLevelMap && typeof info.thinkingLevelMap === "object") {
    const supported = ALL_THINKING_LEVELS.filter((level) => {
      const mapped = info.thinkingLevelMap[level];
      if (mapped === null) return false;
      if (level === "xhigh" || level === "max") return mapped !== undefined;
      return true;
    });
    return supported.length > 0 ? supported : ["off"];
  }
  return [...DEFAULT_REASONING_LEVELS];
}

function readModelsContextWindowsAndProviders(env) {
  const contextWindows = new Map();
  const configuredProviders = new Set();
  const { agentDir, hasFallback, legacyDir } = collectReadableAgentDirs(undefined, env);
  const dirs = hasFallback ? [legacyDir, agentDir] : [agentDir];

  for (const dir of dirs) {
    const modelsDoc = readPiSettingsSafe(path.join(dir, "models.json"));
    const providers = modelsDoc?.providers;
    if (!providers || typeof providers !== "object") continue;
    for (const [providerId, entry] of Object.entries(providers)) {
      if (!entry || typeof entry !== "object") continue;
      configuredProviders.add(providerId);
      if (!Array.isArray(entry.models)) continue;
      for (const m of entry.models) {
        if (m && typeof m.id === "string" && typeof m.contextWindow === "number" && m.contextWindow > 0) {
          contextWindows.set(`${providerId}::${m.id}`, Math.round(m.contextWindow));
        }
      }
    }
  }

  const magpie = readEquaxisMagpieConfig(undefined, env);
  if (magpie) {
    configuredProviders.add(magpie.providerId);
    for (const m of magpie.models ?? []) {
      if (m && typeof m.id === "string" && typeof m.contextWindow === "number" && m.contextWindow > 0) {
        contextWindows.set(`${magpie.providerId}::${m.id}`, Math.round(m.contextWindow));
      }
    }
  }
  return { contextWindows, configuredProviders };
}

function buildAvailableModelsPayload(targetCwd, env) {
  const catalog = loadModelCatalog(undefined, env);
  const { contextWindows, configuredProviders } = readModelsContextWindowsAndProviders(env);
  const mainDefault = resolveDefaultMainModel({
    cwd: targetCwd,
    homeDir: resolveEffectiveHome(undefined, env),
    env
  });

  const providerConfiguredCache = new Map();
  const isProviderConfigured = (provider) => {
    if (providerConfiguredCache.has(provider)) return providerConfiguredCache.get(provider);
    let ok = configuredProviders.has(provider) || hasCredentials(provider, undefined, env).ok;
    if (!ok) {
      const envKey = PROVIDER_API_KEY_ENV[provider];
      if (envKey && typeof env?.[envKey] === "string" && env[envKey].trim()) ok = true;
    }
    providerConfiguredCache.set(provider, ok);
    return ok;
  };

  const models = [];
  for (const [provider, providerModels] of catalog.entries()) {
    const configured = isProviderConfigured(provider);
    for (const [id, info] of providerModels.entries()) {
      const cw = contextWindows.get(`${provider}::${id}`);
      models.push({
        provider,
        id,
        name: info?.name || id,
        reasoning: info?.reasoning !== false,
        thinkingLevels: resolveModelThinkingLevels(info),
        ...(cw ? { contextWindow: cw } : {}),
        configured
      });
    }
  }

  models.sort((a, b) => {
    const aDef = mainDefault?.provider === a.provider && mainDefault?.model === a.id;
    const bDef = mainDefault?.provider === b.provider && mainDefault?.model === b.id;
    if (aDef !== bDef) return aDef ? -1 : 1;
    if (a.configured !== b.configured) return a.configured ? -1 : 1;
    return a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id);
  });

  return {
    models,
    ...(mainDefault?.provider ? { defaultProvider: mainDefault.provider } : {}),
    ...(mainDefault?.model ? { defaultModel: mainDefault.model } : {})
  };
}

function fitCmdResultWithinBudget(frame, maxBytes = MAX_PA_FRAME_BYTES) {
  if (Buffer.byteLength(JSON.stringify(frame), "utf8") <= maxBytes) {
    return frame;
  }
  const cloned = structuredClone(frame);
  const data = cloned.data;

  if (data && typeof data === "object") {
    if (Array.isArray(data.messages)) {
      while (data.messages.length > 1 && Buffer.byteLength(JSON.stringify(cloned), "utf8") > maxBytes) {
        data.messages.shift();
        data.hasMore = true;
      }
      if (data.messages.length === 1 && Buffer.byteLength(JSON.stringify(cloned), "utf8") > maxBytes) {
        const msg = data.messages[0];
        if (Array.isArray(msg.tools)) {
          for (const tool of msg.tools) {
            if (tool.output) {
              tool.output = truncateUtf8ToByteLimit(tool.output, 256).text;
              tool.truncated = true;
            }
          }
        }
        msg.text = truncateUtf8ToByteLimit(msg.text ?? "", 2048).text;
        if (msg.thinking) msg.thinking = truncateUtf8ToByteLimit(msg.thinking, 512).text;
        msg.truncated = true;
      }
    }
    if (Array.isArray(data.sessions)) {
      while (data.sessions.length > 0 && Buffer.byteLength(JSON.stringify(cloned), "utf8") > maxBytes) {
        data.sessions.pop();
      }
    }
    if (Array.isArray(data.models)) {
      while (data.models.length > 0 && Buffer.byteLength(JSON.stringify(cloned), "utf8") > maxBytes) {
        data.models.pop();
      }
    }
    if (typeof data.patch === "string" && Buffer.byteLength(JSON.stringify(cloned), "utf8") > maxBytes) {
      const overhead = Buffer.byteLength(JSON.stringify({ ...cloned, data: { ...data, patch: "" } }), "utf8");
      const room = Math.max(512, maxBytes - overhead - 64);
      const capped = truncateUtf8ToByteLimit(data.patch, room);
      data.patch = capped.text;
      data.truncated = capped.truncated;
    }
    if (Array.isArray(data.files)) {
      while (data.files.length > 0 && Buffer.byteLength(JSON.stringify(cloned), "utf8") > maxBytes) {
        data.files.pop();
        data.truncated = true;
      }
    }
    if (data.file && typeof data.file === "object" && Buffer.byteLength(JSON.stringify(cloned), "utf8") > maxBytes) {
      if (typeof data.file.dataUrl === "string" && data.file.dataUrl) {
        data.file.dataUrl = "";
        data.file.truncated = true;
      } else if (typeof data.file.content === "string") {
        const overhead = Buffer.byteLength(JSON.stringify({ ...cloned, data: { ...data, file: { ...data.file, content: "" } } }), "utf8");
        const room = Math.max(512, maxBytes - overhead - 64);
        const capped = truncateUtf8ToByteLimit(data.file.content, room);
        data.file.content = capped.text;
        data.file.truncated = true;
      }
    }
  }

  if (Buffer.byteLength(JSON.stringify(cloned), "utf8") <= maxBytes) {
    return cloned;
  }

  return {
    type: "cmd_result",
    nodeId: cloned.nodeId,
    cmdId: cloned.cmdId,
    action: cloned.action,
    ...(cloned.requestClientId ? { requestClientId: cloned.requestClientId } : {}),
    ok: false,
    error: "cmd_result exceeded 512 KiB frame budget"
  };
}

/**
 * 多机出站连网守护客户端（Node Uplink）：
 * 主动出站连入 PA Relay，推送影子状态快照与 80ms 批合并流式事件，
 * 接收手机端派单、纠偏、中止与 HMAC 验签后的确定性审批指令。
 */
export function createNodeUplink({
  relayUrl,
  token,
  approvalSecret = "",
  deviceId = "",
  nodeId,
  nodeName = os.hostname(),
  hubUrl,
  hubToken,
  projects,
  cwd = process.cwd(),
  env,
  hubVersion = "1.5.0",
  coalesceMs = DEFAULT_COALESCE_MS,
  snapshotIntervalMs = 5000,
  eventPollMs = 200,
  personalHomeDir,
  personalSyncEnabled = true,
  personalSyncIntervalMs = 5000,
  wsFactory = (url) => new globalThis.WebSocket(url),
  onLog = () => {}
}) {
  let ws = null;
  let stopped = false;
  let reconnectTimer = null;
  let snapshotTimer = null;
  let eventTimer = null;
  let pingTimer = null;
  let retryDelayMs = 500;
  let lastCursor = 0;
  let lastSnapshotDigest = "";
  let connected = false;
  let pollingEvents = false;

  const activeEnv = () => env ?? process.env;
  const outboundSecrets = [token, approvalSecret, hubToken].filter(
    (s) => typeof s === "string" && s.length >= 8
  );
  const resolvedProjects = () =>
    Array.isArray(projects) && projects.length > 0
      ? projects
      : discoverLocalProjects({ cwd, env: activeEnv() });

  const isFsRoot = (p) => path.dirname(p) === p;

  const assertAuthorizedCwd = (rawCwd) => {
    const projectList = resolvedProjects();
    const defaultCwd = path.resolve(cwd);
    const rawTarget =
      rawCwd === undefined || rawCwd === null || (typeof rawCwd === "string" && !rawCwd.trim())
        ? projectList[0]?.path
          ? path.resolve(projectList[0].path)
          : defaultCwd
        : rawCwd;
    if (typeof rawTarget !== "string" || rawTarget.includes("\0") || /[\r\n]/.test(rawTarget)) {
      throw new Error("Invalid cwd");
    }
    const candidate = path.resolve(rawTarget.trim());
    const realCandidate = resolveRealBestEffort(candidate);
    if (isFsRoot(realCandidate)) {
      throw new Error(`Refusing filesystem root cwd: ${rawTarget}`);
    }
    const realDefault = resolveRealBestEffort(defaultCwd);
    const matchesDefault = !isFsRoot(realDefault) && isSameOrInside(realDefault, realCandidate);
    const matchesProject = projectList.some((p) => {
      if (!p?.path) return false;
      const realBase = resolveRealBestEffort(path.resolve(p.path));
      if (isFsRoot(realBase)) return false;
      return isSameOrInside(realBase, realCandidate);
    });
    if (!matchesDefault && !matchesProject) {
      throw new Error(`Refusing cwd outside authorized projects: ${rawTarget}`);
    }
    // 已按 realCandidate 完成根路径与软链越界校验；返回 candidate 以保留 Windows 8.3 短路径与 warm-pool / session-store 键一致
    return candidate;
  };

  const sendFrame = (obj) => {
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify(obj));
      return true;
    } catch {
      // catch-ok: WebSocket 发送瞬断由 close 事件触发自动重连
      return false;
    }
  };

  const coalescer = createEventCoalescer({
    flushMs: coalesceMs,
    immediateFirstText: true,
    onFlush: (events) => {
      sendFrame({ type: "node_events", nodeId, events });
    }
  });
  const dispatchLedger = new Map();
  const trimDispatchLedger = () => {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const [k, v] of dispatchLedger.entries()) {
      if (v.updatedAtMs < cutoff) dispatchLedger.delete(k);
    }
    while (dispatchLedger.size > 2000) {
      const oldest = dispatchLedger.keys().next().value;
      if (!oldest) break;
      dispatchLedger.delete(oldest);
    }
  };

  const fetchAndPushSnapshot = async (force = false) => {
    if (stopped || !connected) return;
    try {
      const [statusRes, approvalsRes] = await Promise.all([
        callLocalHub(hubUrl, hubToken, "/status"),
        callLocalHub(hubUrl, hubToken, "/approvals").catch(() => ({ approvals: [] }))
      ]);
      const sessionsList = statusRes?.managedSessions ?? statusRes?.sessions ?? [];
      const scrubbedApprovals = scrubOutboundValue(approvalsRes?.approvals ?? [], outboundSecrets);
      const snapshot = normalizeNodeSnapshot({
        nodeId,
        sessions: sessionsList,
        pendingApprovals: Array.isArray(scrubbedApprovals) ? scrubbedApprovals : [],
        warmPool: statusRes?.warmPool
      });
      const digest = JSON.stringify({
        s: snapshot.sessions.map((x) => [
          x.sessionId,
          x.status,
          x.isRunning,
          x.pendingApprovalCount,
          x.sessionFile ?? "",
          x.permissionMode ?? "",
          x.modelLabel ?? "",
          x.thinkingLevel ?? ""
        ]),
        a: snapshot.pendingApprovals.map((x) => [x.id, x.toolName, x.interactionKind ?? ""]),
        w: [snapshot.warmPool?.ready, snapshot.warmPool?.hits, snapshot.warmPool?.cwd]
      });
      if (force || digest !== lastSnapshotDigest) {
        lastSnapshotDigest = digest;
        sendFrame(snapshot);
      }
    } catch (err) {
      onLog("warn", "uplink_snapshot_error", {
        error: err instanceof Error ? err.message : String(err)
      });
    }
  };

  const pollHubEvents = async () => {
    if (stopped || !connected || pollingEvents) return;
    pollingEvents = true;
    try {
      const res = await callLocalHub(hubUrl, hubToken, `/events?since=${lastCursor}&limit=100`);
      const events = Array.isArray(res?.events) ? res.events : [];
      if (typeof res?.latestCursor === "number" && res.latestCursor > lastCursor) {
        lastCursor = res.latestCursor;
      }
      let shouldRefreshSnapshot = false;
      for (const item of events) {
        if (typeof item?.cursor === "number" && item.cursor > lastCursor) {
          lastCursor = item.cursor;
        }
        const ev = item?.event ?? item;
        if (!ev || typeof ev !== "object") continue;
        coalescer.push(
          scrubOutboundValue({ ...ev, cursor: item?.cursor ?? ev.cursor }, outboundSecrets)
        );
        if (
          ev.type === "status" ||
          ev.type === "approval_requested" ||
          ev.type === "approval_resolved" ||
          ev.type === "agent_end"
        ) {
          shouldRefreshSnapshot = true;
        }
      }
      if (shouldRefreshSnapshot) {
        void fetchAndPushSnapshot(true);
      }
    } catch {
      // catch-ok: 本地 Hub 短暂重启或繁忙时等待下次轮询恢复
    } finally {
      pollingEvents = false;
    }
  };

  const handleListSessions = async (payload) => {
    const targetCwd =
      typeof payload.cwd === "string" && payload.cwd.trim() ? assertAuthorizedCwd(payload.cwd) : "";
    const curEnv = activeEnv();
    const [hubRes, diskRes] = await Promise.all([
      callLocalHub(
        hubUrl,
        hubToken,
        targetCwd ? `/sessions?cwd=${encodeURIComponent(targetCwd)}` : "/sessions"
      ).catch(() => ({ sessions: [] })),
      Promise.resolve(listDiskSessions({ cwd: targetCwd || undefined, limit: 1000, offset: 0, env: curEnv }))
    ]);

    const byId = new Map();
    const fileToId = new Map();
    for (const ds of diskRes.sessions) {
      const item = {
        ...ds,
        isRunning: false,
        status: "idle"
      };
      byId.set(item.sessionId, item);
      if (item.sessionFile) fileToId.set(resolveRealBestEffort(item.sessionFile).toLowerCase(), item.sessionId);
    }

    const hubList = Array.isArray(hubRes?.sessions) ? hubRes.sessions : [];
    for (const hs of hubList) {
      if (!hs?.sessionId) continue;
      const hsFileKey = hs.sessionFile ? resolveRealBestEffort(hs.sessionFile).toLowerCase() : "";
      const matchedId = byId.has(hs.sessionId)
        ? hs.sessionId
        : hsFileKey && fileToId.has(hsFileKey)
          ? fileToId.get(hsFileKey)
          : null;
      const existing = matchedId ? byId.get(matchedId) : null;
      if (existing && matchedId !== hs.sessionId) {
        byId.delete(matchedId);
      }
      const nextItem = {
        sessionId: hs.sessionId,
        sessionFile: existing?.sessionFile || hs.sessionFile || "",
        cwd: hs.cwd || existing?.cwd || "",
        title: existing?.title || redactSecretText(hs.sessionId, { mode: "full" }),
        preview: existing?.preview || "",
        messageCount: existing?.messageCount ?? 0,
        updatedAt: hs.isRunning
          ? new Date().toISOString()
          : existing?.updatedAt || hs.startedAt || new Date().toISOString(),
        isRunning: Boolean(hs.isRunning),
        status: String(hs.status || (hs.isRunning ? "running" : "idle")),
        ...(hs.permissionMode ? { permissionMode: String(hs.permissionMode) } : {}),
        ...(hs.modelLabel || existing?.modelLabel
          ? { modelLabel: String(hs.modelLabel || existing.modelLabel) }
          : {})
      };
      byId.set(hs.sessionId, nextItem);
    }

    let merged = [...byId.values()];
    const needle = typeof payload.query === "string" ? payload.query.trim().toLowerCase() : "";
    if (needle) {
      merged = merged.filter((item) =>
        [item.sessionId, item.title, item.preview, item.cwd, item.status]
          .filter(Boolean)
          .some((field) => String(field).toLowerCase().includes(needle))
      );
    }
    merged.sort((a, b) => {
      const diff = (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0);
      if (diff !== 0) return diff;
      return Number(b.isRunning) - Number(a.isRunning);
    });
    const total = merged.length;
    const offset = Math.max(0, Math.floor(Number(payload.offset) || 0));
    const limit = Math.max(1, Math.min(200, Math.floor(Number(payload.limit) || 30)));
    return { sessions: merged.slice(offset, offset + limit), total };
  };

  const handleGetSessionHistory = async (payload) => {
    const curEnv = activeEnv();
    let targetFile = typeof payload.sessionFile === "string" ? payload.sessionFile.trim() : "";
    const reqSessionId = typeof payload.sessionId === "string" ? payload.sessionId.trim() : "";
    if (!targetFile && reqSessionId) {
      const hubRes = await callLocalHub(
        hubUrl,
        hubToken,
        `/sessions?sessionId=${encodeURIComponent(reqSessionId)}`
      ).catch(() => ({ sessions: [] }));
      targetFile = hubRes?.sessions?.[0]?.sessionFile || "";
      if (!targetFile) {
        const found = listDiskSessions({ limit: 500, offset: 0, env: curEnv }).sessions.find(
          (s) => s.sessionId === reqSessionId
        );
        targetFile = found?.sessionFile || "";
      }
    }
    if (!targetFile) {
      throw new Error("sessionFile is required");
    }
    const history = readDiskSessionHistory({
      sessionFile: targetFile,
      limit: payload.limit ?? 40,
      beforeIndex: payload.beforeIndex,
      maxBytes: MAX_PA_FRAME_BYTES - 4096,
      env: curEnv
    });
    const liveRes = await callLocalHub(
      hubUrl,
      hubToken,
      `/sessions?sessionId=${encodeURIComponent(reqSessionId || history.sessionId)}`
    ).catch(() => ({ sessions: [] }));
    const live = liveRes?.sessions?.[0];
    if (live?.permissionMode) history.permissionMode = live.permissionMode;
    if (!history.thinkingLevel && live?.thinkingLevel) history.thinkingLevel = live.thinkingLevel;
    if (!history.model && live?.model?.provider && live?.model?.modelId) {
      history.model = live.model;
    }
    return history;
  };

  /** 执行来自 Relay 的下行远控命令 */
  const handleCommand = async (frame) => {
    const cmdId = String(frame.cmdId ?? "");
    const action = String(frame.action ?? "");
    const payload = frame.payload && typeof frame.payload === "object" ? frame.payload : {};
    const requestClientId =
      typeof frame.requestClientId === "string" && frame.requestClientId.trim()
        ? frame.requestClientId.trim()
        : undefined;

    const reply = (ok, data, error) => {
      const resultFrame = fitCmdResultWithinBudget({
        type: "cmd_result",
        nodeId,
        cmdId,
        action,
        ...(requestClientId ? { requestClientId } : {}),
        ok,
        ...(data !== undefined ? { data } : {}),
        ...(error ? { error: sanitizeOutboundError(error, outboundSecrets) } : {})
      });
      sendFrame(resultFrame);
    };

    try {
      if (action === "get_status") {
        await fetchAndPushSnapshot(true);
        return reply(true, { ok: true });
      }

      if (action === "prewarm") {
        const targetCwd = assertAuthorizedCwd(payload.cwd);
        const res = await callLocalHub(hubUrl, hubToken, "/warm-pool/prewarm", {
          method: "POST",
          body: { cwd: targetCwd }
        });
        await fetchAndPushSnapshot(true);
        return reply(true, res);
      }

      if (action === "list_sessions") {
        return reply(true, await handleListSessions(payload));
      }

      if (action === "get_session_history") {
        return reply(true, await handleGetSessionHistory(payload));
      }

      if (action === "get_models") {
        const targetCwd = assertAuthorizedCwd(payload.cwd);
        return reply(true, buildAvailableModelsPayload(targetCwd, activeEnv()));
      }

      if (action === "dispatch_status") {
        const targetCmdId = String(payload.cmdId ?? "").trim();
        if (!targetCmdId) return reply(false, undefined, "cmdId is required");
        trimDispatchLedger();
        const rec = dispatchLedger.get(targetCmdId);
        if (!rec) {
          return reply(true, { ok: true, cmdId: targetCmdId, status: "unknown" });
        }
        return reply(true, {
          ok: true,
          cmdId: rec.cmdId,
          status: rec.status,
          ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
          ...(rec.turnId ? { turnId: rec.turnId } : {}),
          ...(rec.result ? { result: rec.result } : {}),
          ...(rec.error ? { error: rec.error } : {}),
          updatedAt: new Date(rec.updatedAtMs).toISOString()
        });
      }

      if (action === "dispatch_task" || action === "send_prompt") {
        const message = String(payload.prompt ?? payload.message ?? "").trim();
        if (!message) return reply(false, undefined, "prompt is required");
        const targetCwd = assertAuthorizedCwd(payload.cwd);
        const safeSessionFile =
          typeof payload.sessionFile === "string" && payload.sessionFile.trim()
            ? assertSafeSessionFile(payload.sessionFile.trim(), activeEnv())
            : undefined;
        const model =
          payload.model?.provider && payload.model?.modelId
            ? { provider: String(payload.model.provider).trim(), modelId: String(payload.model.modelId).trim() }
            : undefined;
        const thinkingLevel =
          typeof payload.thinkingLevel === "string" && payload.thinkingLevel.trim()
            ? payload.thinkingLevel.trim()
            : undefined;
        const payloadHash = computeDispatchPayloadHash("dispatch_task", {
          prompt: message,
          cwd: targetCwd,
          sessionId: typeof payload.sessionId === "string" ? payload.sessionId.trim() : "",
          sessionFile: safeSessionFile ?? "",
          permissionMode: typeof payload.permissionMode === "string" ? payload.permissionMode.trim() : "",
          model: model ?? null,
          thinkingLevel: thinkingLevel ?? "",
          streamingBehavior: payload.streamingBehavior ?? ""
        });
        trimDispatchLedger();
        const existingRec = cmdId ? dispatchLedger.get(cmdId) : null;
        if (existingRec) {
          if (existingRec.payloadHash !== payloadHash) {
            return reply(false, undefined, "Conflicting payload for duplicate cmdId");
          }
          if (existingRec.status === "completed" && existingRec.result) {
            return reply(true, existingRec.result);
          }
          if (existingRec.status === "failed") {
            return reply(false, undefined, existingRec.error || "Previous dispatch failed");
          }
          return reply(true, {
            sessionId: existingRec.sessionId,
            ...(existingRec.sessionFile ? { sessionFile: existingRec.sessionFile } : {}),
            cwd: targetCwd,
            deduplicated: true
          });
        }

        const sessionId =
          typeof payload.sessionId === "string" && payload.sessionId.trim()
            ? payload.sessionId.trim()
            : safeSessionFile
              ? readSessionHeaderId(safeSessionFile, activeEnv())
              : `pa-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
        const turnId = `turn_${crypto.randomBytes(6).toString("hex")}`;
        if (cmdId) {
          dispatchLedger.set(cmdId, {
            cmdId,
            payloadHash,
            status: "received",
            sessionId,
            turnId,
            sessionFile: safeSessionFile,
            updatedAtMs: Date.now()
          });
        }
        sendFrame({
          type: "dispatch_ack",
          cmdId,
          nodeId,
          stage: "received",
          ...(requestClientId ? { requestClientId } : {}),
          timestamp: new Date().toISOString()
        });
        if (!payload.sessionId && !safeSessionFile) {
          if (cmdId && dispatchLedger.has(cmdId)) {
            dispatchLedger.get(cmdId).status = "preparing_runtime";
            dispatchLedger.get(cmdId).updatedAtMs = Date.now();
          }
          sendFrame({
            type: "dispatch_ack",
            cmdId,
            nodeId,
            stage: "preparing_runtime",
            ...(requestClientId ? { requestClientId } : {}),
            timestamp: new Date().toISOString()
          });
        }

        try {
          const ensured = await callLocalHub(hubUrl, hubToken, "/sessions/ensure", {
            method: "POST",
            body: {
              sessionId,
              cwd: targetCwd,
              ...(safeSessionFile ? { sessionFile: safeSessionFile } : {}),
              ...(payload.permissionMode ? { permissionMode: payload.permissionMode } : {}),
              ...(model ? { model } : {}),
              ...(thinkingLevel ? { thinkingLevel } : {})
            }
          });
          const returnedSessionFile =
            (typeof ensured?.session?.sessionFile === "string" && ensured.session.sessionFile.trim()) ||
            safeSessionFile ||
            undefined;
          if (cmdId && dispatchLedger.has(cmdId)) {
            const rec = dispatchLedger.get(cmdId);
            rec.status = "running";
            rec.sessionFile = returnedSessionFile;
            rec.updatedAtMs = Date.now();
          }
          sendFrame({
            type: "turn_bound",
            cmdId,
            nodeId,
            sessionId,
            turnId,
            ...(returnedSessionFile ? { sessionFile: returnedSessionFile } : {}),
            cwd: targetCwd,
            ...(requestClientId ? { requestClientId } : {})
          });
          const prompted = await callLocalHub(hubUrl, hubToken, "/sessions/prompt", {
            method: "POST",
            body: {
              sessionId,
              cwd: targetCwd,
              message,
              ...(payload.streamingBehavior ? { streamingBehavior: payload.streamingBehavior } : {})
            }
          });
          await pollHubEvents();
          void fetchAndPushSnapshot(true);
          const resultData = {
            sessionId,
            ...(returnedSessionFile ? { sessionFile: returnedSessionFile } : {}),
            cwd: targetCwd,
            warmHit: Boolean(ensured?.warmHit),
            reused: Boolean(ensured?.reused),
            prompted
          };
          if (cmdId && dispatchLedger.has(cmdId)) {
            const rec = dispatchLedger.get(cmdId);
            rec.status = "completed";
            rec.result = resultData;
            rec.updatedAtMs = Date.now();
          }
          return reply(true, resultData);
        } catch (dispatchErr) {
          if (cmdId && dispatchLedger.has(cmdId)) {
            const rec = dispatchLedger.get(cmdId);
            rec.status = "failed";
            rec.error = sanitizeOutboundError(dispatchErr, outboundSecrets);
            rec.updatedAtMs = Date.now();
          }
          throw dispatchErr;
        }
      }

      if (action === "set_mode") {
        const sessionId = String(payload.sessionId ?? "").trim();
        const permissionMode = String(payload.permissionMode ?? payload.mode ?? "").trim();
        if (!sessionId || !permissionMode) {
          return reply(false, undefined, "sessionId and permissionMode are required");
        }
        const res = await callLocalHub(hubUrl, hubToken, "/sessions/mode", {
          method: "POST",
          body: { sessionId, mode: permissionMode }
        });
        if (res?.ok === false) {
          return reply(false, undefined, res.error || "Failed to switch permissionMode");
        }
        void fetchAndPushSnapshot(true);
        return reply(true, { ok: true, permissionMode: res?.mode ?? permissionMode });
      }

      if (action === "set_model") {
        const sessionId = String(payload.sessionId ?? "").trim();
        const provider = String(payload.provider ?? "").trim();
        const modelId = String(payload.modelId ?? payload.model ?? "").trim();
        if (!sessionId || !provider || !modelId) {
          return reply(false, undefined, "sessionId, provider and modelId are required");
        }
        await callLocalHub(hubUrl, hubToken, "/sessions/model", {
          method: "POST",
          body: { sessionId, provider, modelId }
        });
        void fetchAndPushSnapshot(true);
        return reply(true, { ok: true, provider, modelId });
      }

      if (action === "set_thinking") {
        const sessionId = String(payload.sessionId ?? "").trim();
        const thinkingLevel = String(payload.thinkingLevel ?? payload.level ?? "").trim();
        if (!sessionId || !thinkingLevel) {
          return reply(false, undefined, "sessionId and thinkingLevel are required");
        }
        const res = await callLocalHub(hubUrl, hubToken, "/sessions/thinking", {
          method: "POST",
          body: { sessionId, level: thinkingLevel }
        });
        void fetchAndPushSnapshot(true);
        return reply(true, { ok: true, thinkingLevel: res?.thinkingLevel ?? thinkingLevel });
      }

      if (action === "abort_session") {
        const sessionId = String(payload.sessionId ?? "").trim();
        if (!sessionId) return reply(false, undefined, "sessionId is required");
        const res = await callLocalHub(hubUrl, hubToken, "/sessions/abort", {
          method: "POST",
          body: { sessionId }
        });
        void fetchAndPushSnapshot(true);
        return reply(true, res);
      }

      if (action === "resolve_approval") {
        const responseValue =
          typeof payload.responseValue === "string" ? payload.responseValue : undefined;
        // 严格强校验确定性 HMAC 签名（优先使用每台电脑独立的 approvalSecret，兼容主密钥）
        const verifySecret = approvalSecret || token;
        const verified = verifyApprovalAction(verifySecret, {
          nodeId,
          sessionId: String(payload.sessionId ?? ""),
          approvalId: String(payload.approvalId ?? ""),
          decision: String(payload.decision ?? ""),
          ...(responseValue !== undefined ? { responseValue } : {}),
          exp: payload.exp,
          sig: payload.sig
        });
        if (!verified.ok) {
          return reply(false, undefined, `Approval signature rejected: ${verified.reason}`);
        }
        const res = await callLocalHub(hubUrl, hubToken, "/approvals/resolve", {
          method: "POST",
          body: {
            sessionId: String(payload.sessionId),
            approvalId: String(payload.approvalId),
            decision: String(payload.decision),
            ...(responseValue !== undefined ? { responseValue } : {})
          }
        });
        await pollHubEvents();
        void fetchAndPushSnapshot(true);
        return reply(true, res);
      }

      if (action === "get_diff") {
        const targetCwd = assertAuthorizedCwd(payload.cwd);
        const diff = await readGitDiffSummary(targetCwd);
        return reply(diff.ok, diff, diff.error);
      }

      if (action === "get_diff_file") {
        const targetCwd = assertAuthorizedCwd(payload.cwd);
        const diffFile = await readGitDiffFile(targetCwd, payload.filePath, Boolean(payload.staged));
        return reply(true, diffFile);
      }

      if (action === "list_files") {
        const targetCwd = assertAuthorizedCwd(payload.cwd);
        const filesRes = listNodeWorkspaceFiles(targetCwd, payload);
        return reply(filesRes.ok, filesRes, filesRes.error);
      }

      if (action === "read_file") {
        const targetCwd = assertAuthorizedCwd(payload.cwd);
        const fileRes = readNodeWorkspaceFile(targetCwd, payload.filePath);
        return reply(fileRes.ok, fileRes, fileRes.error);
      }

      return reply(false, undefined, `Unsupported action: ${action}`);
    } catch (err) {
      return reply(false, undefined, err instanceof Error ? err.message : String(err));
    }
  };

  const clearTimers = () => {
    if (snapshotTimer) { clearInterval(snapshotTimer); snapshotTimer = null; }
    if (eventTimer) { clearInterval(eventTimer); eventTimer = null; }
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    personalSync?.stop?.();
  };

  const personalSync = personalSyncEnabled
    ? createPrimaryPersonalSyncController({
        homeDir: personalHomeDir,
        env: activeEnv(),
        sendFrame: (frame) => sendFrame(frame),
        intervalMs: personalSyncIntervalMs,
        onLog
      })
    : null;

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer) return;
    const delay = retryDelayMs;
    retryDelayMs = Math.min(15_000, Math.round(retryDelayMs * 1.8));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  let wsGen = 0;

  const connect = () => {
    if (stopped) return;
    clearTimers();
    const myGen = ++wsGen;
    const prevWs = ws;
    ws = null;
    if (prevWs) {
      try {
        prevWs.close?.(1000, "Reconnect");
      } catch {
        // catch-ok: 重连前关闭旧 socket 忽略已断开异常
      }
    }
    const wsUrl = buildNodeWsUrl(relayUrl, nodeId, token, deviceId);
    let socket;
    try {
      socket = wsFactory(wsUrl);
      ws = socket;
    } catch (err) {
      onLog("warn", "uplink_ws_create_failed", {
        error: err instanceof Error ? err.message : String(err)
      });
      scheduleReconnect();
      return;
    }

    const isCurrent = () => !stopped && myGen === wsGen && ws === socket;

    socket.addEventListener("open", () => {
      if (!isCurrent()) return;
      connected = true;
      retryDelayMs = 500;
      lastSnapshotDigest = "";
      onLog("info", "uplink_connected", { nodeId, relayUrl });

      void callLocalHub(hubUrl, hubToken, "/events?since=0&limit=1")
        .then((res) => {
          if (isCurrent() && typeof res?.latestCursor === "number") {
            lastCursor = res.latestCursor;
          }
        })
        .catch(() => {
          // catch-ok: 初次同步 cursor 失败时从 0 开始追赶事件流
        })
        .finally(() => {
          if (!isCurrent() || !connected) return;
          sendFrame(
            normalizeNodeHello({
              nodeId,
              deviceId: deviceId || nodeId,
              capabilities: [...UPLINK_CAPABILITIES],
              name: nodeName,
              platform: process.platform,
              arch: process.arch,
              hostname: os.hostname(),
              hubVersion,
              projects: resolvedProjects()
            })
          );
          void fetchAndPushSnapshot(true);
          personalSync?.start();
          if (eventTimer) clearInterval(eventTimer);
          eventTimer = setInterval(() => void pollHubEvents(), eventPollMs);
        });

      snapshotTimer = setInterval(() => void fetchAndPushSnapshot(false), snapshotIntervalMs);
      pingTimer = setInterval(() => sendFrame({ type: "ping", ts: Date.now() }), 20_000);
    });

    socket.addEventListener("message", (evt) => {
      if (!isCurrent()) return;
      const frame = safeParseJsonFrame(evt.data);
      if (!frame) return;
      if (frame.type === "cmd_dispatch") {
        void handleCommand(frame);
      } else if (personalSync?.handleFrame(frame)) {
        // handled by primary personal E2E sync controller
      } else if (frame.type === "ping") {
        sendFrame({ type: "pong", ts: frame.ts ?? Date.now() });
      }
    });

    socket.addEventListener("close", (evt) => {
      if (myGen !== wsGen || ws !== socket) return;
      connected = false;
      clearTimers();
      coalescer.flush();
      onLog("info", "uplink_disconnected", { nodeId });
      if (evt?.code === 1008) {
        stopped = true;
        return;
      }
      scheduleReconnect();
    });

    socket.addEventListener("error", () => {
      // catch-ok: 错误后紧随 close 事件处理退避重连
    });
  };

  const start = () => {
    stopped = false;
    connect();
  };

  const stop = async () => {
    stopped = true;
    connected = false;
    wsGen += 1;
    clearTimers();
    coalescer.dispose();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    const oldWs = ws;
    ws = null;
    try {
      oldWs?.close?.();
    } catch {
      // catch-ok: 关闭阶段静默忽略已断开连接错误
    }
  };

  return {
    start,
    stop,
    isConnected: () => connected,
    pushSnapshotNow: () => fetchAndPushSnapshot(true),
    pushPersonalSnapshotNow: () => personalSync ? personalSync.pushNow(true) : Promise.resolve(false),
    getPersonalSyncStatus: () => personalSync ? personalSync.getStatus() : { active: false, keyId: "", lastRev: 0, lastSyncedAt: null, lastError: null }
  };
}
