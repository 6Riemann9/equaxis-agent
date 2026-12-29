import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WorkspaceTrustStatus } from "../shared/protocol.js";
import { renameSyncWithRetry } from "./extras/shared.js";
import { resolveRepoRoot } from "./paths.js";

const TRUST_SCHEMA_VERSION = 1;
const BUILTIN_EXTENSION_NAMES = new Set([
  "ask-user",
  "ast-tools.ts",
  "browser.ts",
  "code-graph.ts",
  "code-intelligence.ts",
  "companion.ts",
  "context-hygiene.ts",
  "automation-tools.ts",
  "checkpoint-tools.ts",
  "contracts.json",
  "dashboard-command.ts",
  "desktop.ts",
  "doc-wiki.ts",
  "document-tools.ts",
  "equaxis-event-router.mjs",
  "equaxis-tui.ts",
  "goal-state.ts",
  "harness-panel.ts",
  "intent-gate.ts",
  "memory.ts",
  "personal-assistant.ts",
  "personal-connectors.ts",
  "desktop-sense.ts",
  "ecosystem-apps.ts",
  "prefix-stability.ts",
  "protocol-tools.ts",
  "provider.ts",
  "refine.ts",
  "reliability-harness.ts",
  "sandbox.ts",
  "settings-panel.ts",
  "skills.ts",
  "subagent-engine.ts",
  "swarm.ts",
  "task-todos.ts",
  "tool-catalog.ts",
  "tool-scheduler.ts",
  "web-crawler.ts"
]);

interface TrustRecord {
  path: string;
  gitFingerprint: string | null;
  trustedAt: string;
  source?: string;
}

function resolveDefaultHomeDir(): string {
  const custom = process.env.EQUAXIS_HOME?.trim();
  return custom ? path.resolve(custom) : os.homedir();
}

export function resolveDesktopTrustFilePath(settingsFile?: string): string {
  const envHome = process.env.EQUAXIS_HOME?.trim();
  if (envHome) {
    return path.join(path.resolve(envHome), ".equaxis", "trust.json");
  }
  if (settingsFile && settingsFile.trim()) {
    const dir = path.dirname(path.resolve(settingsFile));
    if (path.basename(dir) === ".equaxis") {
      return path.join(dir, "trust.json");
    }
  }
  return path.join(resolveDefaultHomeDir(), ".equaxis", "trust.json");
}

function normalizeTrustPath(cwd: string): { canonicalPath: string; storageKey: string } {
  const resolved = path.resolve(cwd || process.cwd());
  let canonicalPath = resolved;
  try {
    canonicalPath = fs.realpathSync.native(resolved);
  } catch {
    // catch-ok: 目录尚不存在时回退至 path.resolve。
    canonicalPath = resolved;
  }
  const slashNormalized = canonicalPath.replace(/\\/g, "/");
  const storageKey = process.platform === "win32" ? slashNormalized.toLowerCase() : slashNormalized;
  return { canonicalPath, storageKey };
}

function runGitReadOnly(cwd: string, args: readonly string[]): string {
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
    // catch-ok: git 未安装或非仓库环境安全回退为空。
  }
  return "";
}

function computeGitFingerprint(cwd: string): string | null {
  const { canonicalPath } = normalizeTrustPath(cwd);
  if (!fs.existsSync(canonicalPath)) return null;
  const topLevel = runGitReadOnly(canonicalPath, ["rev-parse", "--show-toplevel"]);
  if (!topLevel) return null;
  const repoKey = normalizeTrustPath(topLevel).storageKey;
  const cwdKey = normalizeTrustPath(canonicalPath).storageKey;
  if (cwdKey !== repoKey && !cwdKey.startsWith(`${repoKey}/`)) return null;
  const origin = runGitReadOnly(canonicalPath, ["remote", "get-url", "origin"]);
  const rootCommits = runGitReadOnly(canonicalPath, ["rev-list", "--max-parents=0", "HEAD"]);
  const firstCommit = rootCommits ? rootCommits.split(/\r?\n/)[0].trim() : "";
  if (!origin && !firstCommit) return null;
  return crypto.createHash("sha256").update(`${origin}|${firstCommit}`).digest("hex");
}

function resolveGitDirectories(
  canonicalPath: string
): { repoRoot: string; repoKey: string; gitDir: string; commonDir: string } | null {
  let cursor = canonicalPath;
  while (true) {
    const dotGit = path.join(cursor, ".git");
    try {
      const st = fs.lstatSync(dotGit);
      let gitDir = "";
      if (st.isDirectory() || st.isSymbolicLink()) {
        const resolved = st.isSymbolicLink() ? fs.realpathSync.native(dotGit) : dotGit;
        if (fs.existsSync(path.join(resolved, "HEAD"))) {
          gitDir = resolved;
        }
      } else if (st.isFile()) {
        const raw = fs.readFileSync(dotGit, "utf8");
        const match = raw.match(/^\s*gitdir:\s*(.+?)\s*$/im);
        if (match?.[1]) {
          const candidate = path.resolve(cursor, match[1]);
          if (fs.existsSync(path.join(candidate, "HEAD"))) {
            gitDir = candidate;
          }
        }
      }
      if (gitDir) {
        let commonDir = gitDir;
        const commonDirFile = path.join(gitDir, "commondir");
        if (fs.existsSync(commonDirFile)) {
          const rel = fs.readFileSync(commonDirFile, "utf8").trim();
          if (rel) {
            commonDir = path.resolve(gitDir, rel);
          }
        }
        const { storageKey: repoKey } = normalizeTrustPath(cursor);
        return { repoRoot: cursor, repoKey, gitDir, commonDir };
      }
    } catch {
      // catch-ok: 无权访问或不存在 .git 时继续向父目录探测。
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return null;
}

function resolveLinkedWorktreeMainRoot(
  canonicalPath: string,
  storageKey: string
): { canonicalPath: string; storageKey: string } | null {
  if (!canonicalPath || !fs.existsSync(canonicalPath)) return null;
  const gitDirs = resolveGitDirectories(canonicalPath);
  if (!gitDirs || gitDirs.repoKey !== storageKey || gitDirs.gitDir === gitDirs.commonDir) {
    return null;
  }
  if (path.basename(gitDirs.commonDir).toLowerCase() !== ".git") {
    return null;
  }
  try {
    const backlinkPath = path.join(gitDirs.gitDir, "gitdir");
    if (!fs.existsSync(backlinkPath)) return null;
    const st = fs.statSync(backlinkPath);
    if (!st.isFile() || st.size > 4096) return null;
    const backlinkRaw = fs.readFileSync(backlinkPath, "utf8").trim();
    if (!backlinkRaw) return null;
    const resolvedBacklink = path.resolve(gitDirs.gitDir, backlinkRaw);
    const expectedDotGit = path.join(canonicalPath, ".git");
    if (
      normalizeTrustPath(resolvedBacklink).storageKey !==
      normalizeTrustPath(expectedDotGit).storageKey
    ) {
      return null;
    }
    return normalizeTrustPath(path.dirname(gitDirs.commonDir));
  } catch {
    // catch-ok: worktree backlink 不可读时按未继承处理（Fail-Closed）。
    return null;
  }
}

function inspectExecutableRisks(cwd: string): { hasExecutableConfig: boolean; riskItems: string[] } {
  const { canonicalPath } = normalizeTrustPath(cwd);
  const riskItems: string[] = [];
  for (const rel of [".equaxis/hooks.json", ".equaxis/mcp.json", ".pi/hooks.json", ".pi/mcp.json", ".mcp.json"]) {
    const abs = path.join(canonicalPath, rel);
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        riskItems.push(rel);
      }
    } catch {
      // catch-ok: 单文件探测失败跳过，不影响其余风险检查。
    }
  }
  const ownPkgStorageKey = normalizeTrustPath(resolveRepoRoot(import.meta.url)).storageKey;
  const isOwnPackageRoot = normalizeTrustPath(canonicalPath).storageKey === ownPkgStorageKey;
  for (const dirName of [".equaxis", ".pi"]) {
    const extDir = path.join(canonicalPath, dirName, "extensions");
    try {
      if (fs.existsSync(extDir) && fs.statSync(extDir).isDirectory()) {
        for (const entry of fs.readdirSync(extDir, { withFileTypes: true })) {
          if (entry.name.startsWith(".") || entry.name === "vendor") {
            continue;
          }
          if (isOwnPackageRoot && dirName === ".pi" && BUILTIN_EXTENSION_NAMES.has(entry.name)) {
            continue;
          }
          if (entry.isDirectory() || /\.(?:ts|tsx|js|mjs|cjs)$/i.test(entry.name)) {
            riskItems.push(`${dirName}/extensions/${entry.name}`);
          }
        }
      }
    } catch {
      // catch-ok: 读取扩展目录失败安全跳过。
    }
  }
  return { hasExecutableConfig: riskItems.length > 0, riskItems };
}

function readTrustStore(trustFile: string): Record<string, TrustRecord> {
  if (!fs.existsSync(trustFile)) return {};
  try {
    const raw = fs.readFileSync(trustFile, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as { entries?: unknown };
    if (parsed && typeof parsed.entries === "object" && parsed.entries && !Array.isArray(parsed.entries)) {
      return { ...(parsed.entries as Record<string, TrustRecord>) };
    }
  } catch {
    // catch-ok: 信任存储损坏时 Fail-Closed 返回空记录集。
  }
  return {};
}

function writeTrustStore(trustFile: string, entries: Record<string, TrustRecord>): void {
  const resolved = path.resolve(trustFile);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(
    dir,
    `.trust-tmp-${process.pid}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.json`
  );
  const payload = `${JSON.stringify({ schemaVersion: TRUST_SCHEMA_VERSION, entries }, null, 2)}\n`;
  try {
    fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    renameSyncWithRetry(tmpPath, resolved);
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(resolved, 0o600);
      } catch {
        // catch-ok: 虚拟文件系统忽略 chmod 时继续。
      }
    }
  } finally {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // catch-ok: 清理临时文件失败不影响写入结果。
      }
    }
  }
}

/** 查询桌面工作区当前信任状态与潜在可执行项目风险 */
export function getDesktopWorkspaceTrustStatus(
  cwd: string,
  options: { settingsFile?: string; trustFile?: string } = {}
): WorkspaceTrustStatus {
  const trustFile = options.trustFile ? path.resolve(options.trustFile) : resolveDesktopTrustFilePath(options.settingsFile);
  const { canonicalPath, storageKey } = normalizeTrustPath(cwd);
  const { hasExecutableConfig, riskItems } = inspectExecutableRisks(canonicalPath);
  const gitFingerprint = computeGitFingerprint(canonicalPath);
  const entries = readTrustStore(trustFile);
  let record = entries[storageKey] ?? null;
  if (!record || typeof record !== "object") {
    const linkedMain = resolveLinkedWorktreeMainRoot(canonicalPath, storageKey);
    const mainRecord = linkedMain ? entries[linkedMain.storageKey] : null;
    if (mainRecord && typeof mainRecord === "object") {
      record = mainRecord;
    }
  }

  let trusted = false;
  let reason: WorkspaceTrustStatus["reason"] = "untrusted";
  if (record && typeof record === "object") {
    if (record.gitFingerprint && gitFingerprint !== record.gitFingerprint) {
      trusted = false;
      reason = "git_fingerprint_changed";
    } else {
      trusted = true;
      reason = "trusted";
    }
  }

  return {
    cwd: canonicalPath,
    trusted,
    reason,
    hasExecutableConfig,
    riskItems,
    gitFingerprint,
    trustedAt: record?.trustedAt ?? null
  };
}

/** 授予或撤销指定工作区的持久信任记录 */
export function setDesktopWorkspaceTrust(
  cwd: string,
  trusted: boolean,
  options: { settingsFile?: string; trustFile?: string } = {}
): WorkspaceTrustStatus {
  const trustFile = options.trustFile ? path.resolve(options.trustFile) : resolveDesktopTrustFilePath(options.settingsFile);
  const { canonicalPath, storageKey } = normalizeTrustPath(cwd);
  const entries = readTrustStore(trustFile);

  if (trusted) {
    entries[storageKey] = {
      path: canonicalPath,
      gitFingerprint: computeGitFingerprint(canonicalPath),
      trustedAt: new Date().toISOString(),
      source: "desktop"
    };
  } else {
    delete entries[storageKey];
  }

  writeTrustStore(trustFile, entries);
  return getDesktopWorkspaceTrustStatus(canonicalPath, { trustFile });
}
