import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TRUST_SCHEMA_VERSION = 1;
const BUILTIN_EXTENSION_NAMES = new Set([
  "companion.ts",
  "equaxis-tui.ts",
  "reliability-harness.ts",
  "sandbox.ts",
  "settings-panel.ts",
  "skills.ts",
  "contracts.json",
  "equaxis-event-router.mjs"
]);

function resolveEffectiveHomeDir({ homeDir, env } = {}) {
  if (typeof homeDir === "string" && homeDir.trim()) {
    return path.resolve(homeDir.trim());
  }
  const activeEnv = env ?? process.env;
  if (typeof activeEnv?.EQUAXIS_HOME === "string" && activeEnv.EQUAXIS_HOME.trim()) {
    return path.resolve(activeEnv.EQUAXIS_HOME.trim());
  }
  return os.homedir();
}

/**
 * 解析全局工作区信任清单文件路径（默认 `~/.equaxis/trust.json`）。
 *
 * @param {{ homeDir?: string; env?: Record<string, string | undefined>; trustFile?: string }} [options]
 */
export function resolveTrustStorePath(options = {}) {
  if (typeof options.trustFile === "string" && options.trustFile.trim()) {
    return path.resolve(options.trustFile.trim());
  }
  const homeDir = resolveEffectiveHomeDir(options);
  return path.join(homeDir, ".equaxis", "trust.json");
}

/**
 * 规范化工作区路径以便跨符号链接/大小写稳健匹配。
 *
 * @param {string} cwd
 * @returns {{ canonicalPath: string; storageKey: string }}
 */
export function normalizeWorkspaceTrustPath(cwd) {
  const resolved = path.resolve(String(cwd || process.cwd()));
  let canonicalPath = resolved;
  try {
    canonicalPath = fs.realpathSync.native(resolved);
  } catch {
    // catch-ok: 目录尚未创建或无法解析真实路径时回退至 path.resolve。
    canonicalPath = resolved;
  }
  const slashNormalized = canonicalPath.replace(/\\/g, "/");
  const storageKey = process.platform === "win32" ? slashNormalized.toLowerCase() : slashNormalized;
  return { canonicalPath, storageKey };
}

function runGitReadOnly(cwd, args) {
  try {
    const res = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"]
    });
    if (res.status === 0 && typeof res.stdout === "string") {
      return res.stdout.trim();
    }
  } catch {
    // catch-ok: 未安装 git 或非 git 仓库时忽略并回退为空指纹。
  }
  return "";
}

/**
 * 计算工作区 Git 仓库指纹（origin URL + 首个根提交哈希的 SHA-256 摘要）。
 *
 * @param {string} cwd
 * @returns {string | null}
 */
export function computeWorkspaceGitFingerprint(cwd) {
  const { canonicalPath } = normalizeWorkspaceTrustPath(cwd);
  if (!fs.existsSync(canonicalPath)) return null;
  const topLevel = runGitReadOnly(canonicalPath, ["rev-parse", "--show-toplevel"]);
  if (!topLevel) return null;
  const { storageKey: repoKey } = normalizeWorkspaceTrustPath(topLevel);
  const { storageKey: cwdKey } = normalizeWorkspaceTrustPath(canonicalPath);
  if (cwdKey !== repoKey && !cwdKey.startsWith(`${repoKey}/`)) {
    return null;
  }
  const originUrl = runGitReadOnly(canonicalPath, ["remote", "get-url", "origin"]);
  const rootCommitsRaw = runGitReadOnly(canonicalPath, ["rev-list", "--max-parents=0", "HEAD"]);
  const firstRootCommit = rootCommitsRaw ? rootCommitsRaw.split(/\r?\n/)[0].trim() : "";
  if (!originUrl && !firstRootCommit) return null;
  return crypto
    .createHash("sha256")
    .update(`${originUrl}|${firstRootCommit}`)
    .digest("hex");
}

/**
 * 扫描工作区内潜在可执行扩展/钩子/MCP 风险配置清单。
 *
 * @param {string} cwd
 * @returns {{ hasExecutableConfig: boolean; riskItems: string[] }}
 */
export function inspectWorkspaceExecutableRisks(cwd) {
  const { canonicalPath } = normalizeWorkspaceTrustPath(cwd);
  const riskItems = [];

  const candidateFiles = [
    ".pi/hooks.json",
    ".pi/mcp.json",
    ".mcp.json"
  ];
  for (const rel of candidateFiles) {
    const abs = path.join(canonicalPath, rel);
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        riskItems.push(rel);
      }
    } catch {
      // catch-ok: 单文件探测失败时跳过，不影响其他风险项枚举。
    }
  }

  const extDir = path.join(canonicalPath, ".pi", "extensions");
  try {
    if (fs.existsSync(extDir) && fs.statSync(extDir).isDirectory()) {
      for (const entry of fs.readdirSync(extDir, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) continue;
        if (entry.name === "vendor") continue;
        if (BUILTIN_EXTENSION_NAMES.has(entry.name)) continue;
        if (entry.isDirectory() || /\.(?:ts|tsx|js|mjs|cjs)$/i.test(entry.name)) {
          riskItems.push(`.pi/extensions/${entry.name}`);
        }
      }
    }
  } catch {
    // catch-ok: .pi/extensions 读取异常时安全忽略。
  }

  return {
    hasExecutableConfig: riskItems.length > 0,
    riskItems
  };
}

function readTrustStore(storePath) {
  if (!fs.existsSync(storePath)) {
    return { schemaVersion: TRUST_SCHEMA_VERSION, entries: {} };
  }
  try {
    const raw = fs.readFileSync(storePath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    const entries =
      parsed && typeof parsed === "object" && parsed.entries && typeof parsed.entries === "object" && !Array.isArray(parsed.entries)
        ? { ...parsed.entries }
        : {};
    return { schemaVersion: TRUST_SCHEMA_VERSION, entries };
  } catch {
    // catch-ok: 信任清单损坏时 Fail-Closed 视为空信任集，避免放行不可信仓库。
    return { schemaVersion: TRUST_SCHEMA_VERSION, entries: {} };
  }
}

function writeTrustStoreAtomic(storePath, doc) {
  const resolved = path.resolve(storePath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.trust-tmp-${process.pid}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.json`);
  const payload = `${JSON.stringify({ schemaVersion: TRUST_SCHEMA_VERSION, entries: doc.entries ?? {} }, null, 2)}\n`;
  try {
    fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, resolved);
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(resolved, 0o600);
      } catch {
        // catch-ok: 部分虚拟挂载忽略 POSIX chmod。
      }
    }
  } finally {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // catch-ok: 清理临时信任文件失败不影响主流程。
      }
    }
  }
}

/**
 * 检查工作区是否已获用户显式信任，并校核 Git 指纹一致性。
 *
 * @param {string} cwd
 * @param {{ homeDir?: string; env?: Record<string, string | undefined>; trustFile?: string; gitFingerprint?: string | null }} [options]
 */
export function isWorkspaceTrusted(cwd, options = {}) {
  const storePath = resolveTrustStorePath(options);
  const { canonicalPath, storageKey } = normalizeWorkspaceTrustPath(cwd);
  const currentFingerprint =
    options.gitFingerprint !== undefined ? options.gitFingerprint : computeWorkspaceGitFingerprint(canonicalPath);
  const store = readTrustStore(storePath);
  const record = store.entries[storageKey] ?? null;

  if (!record || typeof record !== "object") {
    return {
      trusted: false,
      reason: "untrusted",
      canonicalPath,
      storageKey,
      trustFile: storePath,
      gitFingerprint: currentFingerprint,
      record: null
    };
  }

  if (record.gitFingerprint && currentFingerprint !== record.gitFingerprint) {
    return {
      trusted: false,
      reason: "git_fingerprint_changed",
      canonicalPath,
      storageKey,
      trustFile: storePath,
      gitFingerprint: currentFingerprint,
      record
    };
  }

  return {
    trusted: true,
    reason: "trusted",
    canonicalPath,
    storageKey,
    trustFile: storePath,
    gitFingerprint: currentFingerprint,
    record
  };
}

/**
 * 将工作区持久化写入用户信任清单，绑定规范路径与当前 Git 指纹。
 *
 * @param {string} cwd
 * @param {{ homeDir?: string; env?: Record<string, string | undefined>; trustFile?: string; source?: string; gitFingerprint?: string | null }} [options]
 */
export function trustWorkspace(cwd, options = {}) {
  const storePath = resolveTrustStorePath(options);
  const { canonicalPath, storageKey } = normalizeWorkspaceTrustPath(cwd);
  const gitFingerprint =
    options.gitFingerprint !== undefined ? options.gitFingerprint : computeWorkspaceGitFingerprint(canonicalPath);
  const store = readTrustStore(storePath);
  const record = {
    path: canonicalPath,
    gitFingerprint,
    trustedAt: new Date().toISOString(),
    source: String(options.source || "user")
  };
  store.entries[storageKey] = record;
  writeTrustStoreAtomic(storePath, store);
  return {
    trusted: true,
    reason: "trusted",
    canonicalPath,
    storageKey,
    trustFile: storePath,
    gitFingerprint,
    record
  };
}

/**
 * 从信任清单移除指定工作区记录。
 *
 * @param {string} cwd
 * @param {{ homeDir?: string; env?: Record<string, string | undefined>; trustFile?: string }} [options]
 */
export function revokeWorkspaceTrust(cwd, options = {}) {
  const storePath = resolveTrustStorePath(options);
  const { canonicalPath, storageKey } = normalizeWorkspaceTrustPath(cwd);
  const store = readTrustStore(storePath);
  const existed = Object.hasOwn(store.entries, storageKey);
  if (existed) {
    delete store.entries[storageKey];
    writeTrustStoreAtomic(storePath, store);
  }
  return {
    trusted: false,
    revoked: existed,
    canonicalPath,
    storageKey,
    trustFile: storePath
  };
}

/**
 * 列出当前信任清单内全部工作区条目。
 *
 * @param {{ homeDir?: string; env?: Record<string, string | undefined>; trustFile?: string }} [options]
 */
export function listTrustedWorkspaces(options = {}) {
  const storePath = resolveTrustStorePath(options);
  const store = readTrustStore(storePath);
  return Object.entries(store.entries).map(([storageKey, record]) => ({
    storageKey,
    ...(record && typeof record === "object" ? record : {})
  }));
}
