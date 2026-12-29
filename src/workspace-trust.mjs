import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveUserHomeDir } from "#protocol/equaxis-paths";
import { renameSyncWithRetry } from "#sandbox/workspace-guard";

const TRUST_SCHEMA_VERSION = 1;
const OWN_PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUILTIN_EXTENSION_NAMES = new Set([
  "ask-user",
  "ast-tools.ts",
  "automation-tools.ts",
  "browser.ts",
  "checkpoint-tools.ts",
  "code-graph.ts",
  "code-intelligence.ts",
  "companion.ts",
  "context-hygiene.ts",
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

function resolveEffectiveHomeDir({ homeDir, env } = {}) {
  return resolveUserHomeDir(homeDir, env ?? process.env);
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

const MAX_TRUST_CACHE_ENTRIES = 128;
const gitFingerprintCache = new Map();
const rootCommitCache = new Map();
const trustStoreCache = new Map();
const globalGitConfigCache = new Map();
const smallTextCache = new Map();
const workspaceTrustResultCache = new Map();

function setBoundedCacheEntry(cache, key, value) {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= MAX_TRUST_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, value);
}

function statSignature(filePath) {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
  } catch {
    return "missing";
  }
}

function readSmallTextCached(filePath, maxBytes = 65536) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) {
      smallTextCache.delete(filePath);
      return { exists: st.isFile(), sig: `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`, text: null };
    }
    const sig = `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
    const cached = smallTextCache.get(filePath);
    if (cached && cached.sig === sig) {
      return { exists: true, sig, text: cached.text };
    }
    const text = fs.readFileSync(filePath, "utf8");
    setBoundedCacheEntry(smallTextCache, filePath, { sig, text });
    return { exists: true, sig, text };
  } catch {
    smallTextCache.delete(filePath);
    return { exists: false, sig: "missing", text: null };
  }
}

function resolveGitDirectories(canonicalPath) {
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
        const { storageKey: repoKey } = normalizeWorkspaceTrustPath(cursor);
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

function readPackedRefSha(packedRefsPath, refName) {
  const info = readSmallTextCached(packedRefsPath, 512 * 1024);
  if (!info.exists || typeof info.text !== "string") return "";
  const suffix = ` ${refName}`;
  for (const line of info.text.split(/\r?\n/)) {
    if (!line || line.startsWith("#") || line.startsWith("^")) continue;
    if (line.endsWith(suffix)) {
      const spaceIdx = line.indexOf(" ");
      if (spaceIdx > 0) return line.slice(0, spaceIdx).trim().toLowerCase();
    }
  }
  return "";
}

function resolveGitHeadState(gitDir, commonDir) {
  const headInfo = readSmallTextCached(path.join(gitDir, "HEAD"), 4096);
  if (!headInfo.exists || typeof headInfo.text !== "string") {
    return { valid: false, headRaw: "", headTipSha: "", headSig: headInfo.sig };
  }
  const headRaw = headInfo.text.trim();
  if (/^[0-9a-f]{40,64}$/i.test(headRaw)) {
    return { valid: true, headRaw, headTipSha: headRaw.toLowerCase(), headSig: headInfo.sig };
  }
  if (!headRaw.startsWith("ref:")) {
    return { valid: false, headRaw, headTipSha: "", headSig: headInfo.sig };
  }
  const refName = headRaw.slice(4).trim();
  const relParts = refName.split("/").filter(Boolean);
  for (const baseDir of gitDir === commonDir ? [gitDir] : [gitDir, commonDir]) {
    const refInfo = readSmallTextCached(path.join(baseDir, ...relParts), 4096);
    if (refInfo.exists && typeof refInfo.text === "string") {
      const sha = refInfo.text.trim().toLowerCase();
      if (/^[0-9a-f]{40,64}$/i.test(sha)) {
        return { valid: true, headRaw, headTipSha: sha, headSig: `${headInfo.sig}|${refInfo.sig}` };
      }
    }
  }
  const packedCandidates = gitDir === commonDir ? [path.join(commonDir, "packed-refs")] : [path.join(gitDir, "packed-refs"), path.join(commonDir, "packed-refs")];
  for (const packedPath of packedCandidates) {
    const packedSha = readPackedRefSha(packedPath, refName);
    if (packedSha) {
      return { valid: true, headRaw, headTipSha: packedSha, headSig: `${headInfo.sig}|packed:${packedSha}` };
    }
  }
  return { valid: true, headRaw, headTipSha: "", headSig: `${headInfo.sig}|unborn` };
}

function hasComplexGlobalGitDirectives(env = process.env) {
  const activeEnv = env ?? process.env;
  if (activeEnv.GIT_CONFIG_COUNT || activeEnv.GIT_CONFIG_PARAMETERS) {
    return { complex: true, sig: `env:${activeEnv.GIT_CONFIG_COUNT ?? ""}:${activeEnv.GIT_CONFIG_PARAMETERS ?? ""}` };
  }
  const home = resolveUserHomeDir(undefined, activeEnv);
  const xdgConfig = activeEnv.XDG_CONFIG_HOME || path.join(home, ".config");
  const candidates = [
    activeEnv.GIT_CONFIG_GLOBAL || path.join(home, ".gitconfig"),
    path.join(xdgConfig, "git", "config")
  ];
  const sigParts = [];
  for (const filePath of candidates) {
    const sig = statSignature(filePath);
    sigParts.push(`${filePath}=${sig}`);
    if (sig === "missing") continue;
    const cached = globalGitConfigCache.get(filePath);
    if (cached && cached.sig === sig) {
      if (cached.complex) return { complex: true, sig: sigParts.join(";") };
      continue;
    }
    const info = readSmallTextCached(filePath, 256 * 1024);
    const complex =
      !info.text ||
      /^\s*\[\s*(?:url|include|includeif)\b/im.test(info.text) ||
      /^\s*\[\s*remote\s+"origin"\s*\]/im.test(info.text);
    setBoundedCacheEntry(globalGitConfigCache, filePath, { sig, complex });
    if (complex) return { complex: true, sig: sigParts.join(";") };
  }
  return { complex: false, sig: sigParts.join(";") };
}

function parseOriginUrlFromGitConfig(configText) {
  let inRemoteOrigin = false;
  let foundUrl = "";
  for (const rawLine of configText.split(/\r?\n/)) {
    const stripped = rawLine.replace(/^\s+/, "");
    if (!stripped || stripped.startsWith("#") || stripped.startsWith(";")) continue;
    const secMatch = stripped.match(/^\[([^\]]+)\]/);
    if (secMatch) {
      const inner = secMatch[1].trim();
      const parts = inner.match(/^([a-z0-9-]+)(?:\s+"(.*)")?$/i);
      const sectionName = parts?.[1]?.toLowerCase() ?? "";
      if (sectionName === "include" || sectionName === "includeif" || sectionName === "url") {
        return { complex: true, url: "" };
      }
      inRemoteOrigin = sectionName === "remote" && parts?.[2] === "origin";
      continue;
    }
    if (!inRemoteOrigin || foundUrl) continue;
    const kvMatch = stripped.match(/^url\s*=\s*(.+)$/i);
    if (!kvMatch) continue;
    let rawVal = kvMatch[1].trim();
    if (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) {
      rawVal = rawVal.slice(1, -1).replace(/\\(.)/g, "$1");
    } else {
      rawVal = rawVal.replace(/\s+[#;].*$/, "").trim();
    }
    foundUrl = rawVal;
  }
  return { complex: false, url: foundUrl };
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
 * 清空工作区信任与 Git 指纹内存缓存（供写操作或测试调用）。
 */
export function clearWorkspaceTrustCaches() {
  gitFingerprintCache.clear();
  rootCommitCache.clear();
  trustStoreCache.clear();
  globalGitConfigCache.clear();
  smallTextCache.clear();
  workspaceTrustResultCache.clear();
}

/**
 * 计算工作区 Git 仓库指纹（origin URL + 首个根提交哈希的 SHA-256 摘要）。
 * 优先直接读取 `.git` 元数据并使用带校验的轻量缓存，避免热路径反复 spawn `git`。
 *
 * @param {string} cwd
 * @returns {string | null}
 */
export function computeWorkspaceGitFingerprint(cwd, options = {}) {
  const { canonicalPath, storageKey: cwdKey } = normalizeWorkspaceTrustPath(cwd);
  if (!fs.existsSync(canonicalPath)) return null;

  const gitDirs = resolveGitDirectories(canonicalPath);
  if (!gitDirs) return null;
  if (cwdKey !== gitDirs.repoKey && !cwdKey.startsWith(`${gitDirs.repoKey}/`)) {
    return null;
  }

  const configPath = path.join(gitDirs.commonDir, "config");
  const configInfo = readSmallTextCached(configPath, 128 * 1024);
  const headState = resolveGitHeadState(gitDirs.gitDir, gitDirs.commonDir);
  const globalCheck = hasComplexGlobalGitDirectives(options?.env);
  const configHash =
    typeof configInfo.text === "string"
      ? crypto.createHash("sha1").update(configInfo.text).digest("hex")
      : configInfo.sig;
  const metaKey = `${gitDirs.repoKey}|${gitDirs.commonDir}|${headState.headRaw}|${headState.headTipSha}|${configHash}|${globalCheck.sig}`;

  const cachedFp = gitFingerprintCache.get(metaKey);
  if (cachedFp !== undefined) {
    setBoundedCacheEntry(gitFingerprintCache, metaKey, cachedFp);
    return cachedFp;
  }

  let originUrl = "";
  let usedConfigFallback = globalCheck.complex || typeof configInfo.text !== "string";
  if (!usedConfigFallback) {
    const parsed = parseOriginUrlFromGitConfig(configInfo.text);
    if (parsed.complex) {
      usedConfigFallback = true;
    } else {
      originUrl = parsed.url;
    }
  }
  if (usedConfigFallback) {
    originUrl = runGitReadOnly(canonicalPath, ["remote", "get-url", "origin"]);
  }

  let firstRootCommit = "";
  if (!headState.valid) {
    const rootCommitsRaw = runGitReadOnly(canonicalPath, ["rev-list", "--max-parents=0", "HEAD"]);
    firstRootCommit = rootCommitsRaw ? rootCommitsRaw.split(/\r?\n/)[0].trim() : "";
  } else if (headState.headTipSha) {
    const rootKey = `${gitDirs.commonDir}|${headState.headTipSha}`;
    if (rootCommitCache.has(rootKey)) {
      firstRootCommit = rootCommitCache.get(rootKey);
      setBoundedCacheEntry(rootCommitCache, rootKey, firstRootCommit);
    } else {
      const rootCommitsRaw = runGitReadOnly(canonicalPath, ["rev-list", "--max-parents=0", headState.headTipSha]);
      firstRootCommit = rootCommitsRaw ? rootCommitsRaw.split(/\r?\n/)[0].trim() : "";
      if (firstRootCommit) {
        setBoundedCacheEntry(rootCommitCache, rootKey, firstRootCommit);
      }
    }
  }

  const fingerprint =
    !originUrl && !firstRootCommit
      ? null
      : crypto.createHash("sha256").update(`${originUrl}|${firstRootCommit}`).digest("hex");

  setBoundedCacheEntry(gitFingerprintCache, metaKey, fingerprint);
  return fingerprint;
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
    ".equaxis/hooks.json",
    ".equaxis/mcp.json",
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

  const ownPkgStorageKey = normalizeWorkspaceTrustPath(OWN_PACKAGE_ROOT).storageKey;
  const isOwnPackageRoot = normalizeWorkspaceTrustPath(canonicalPath).storageKey === ownPkgStorageKey;
  for (const configDirName of [".equaxis", ".pi"]) {
    const extDir = path.join(canonicalPath, configDirName, "extensions");
    try {
      if (fs.existsSync(extDir) && fs.statSync(extDir).isDirectory()) {
        for (const entry of fs.readdirSync(extDir, { withFileTypes: true })) {
          if (entry.name.startsWith(".")) continue;
          if (entry.name === "vendor") continue;
          if (isOwnPackageRoot && configDirName === ".pi" && BUILTIN_EXTENSION_NAMES.has(entry.name)) continue;
          if (entry.isDirectory() || /\.(?:ts|tsx|js|mjs|cjs)$/i.test(entry.name)) {
            riskItems.push(`${configDirName}/extensions/${entry.name}`);
          }
        }
      }
    } catch {
      // catch-ok: extensions 目录读取异常时安全忽略。
    }
  }

  return {
    hasExecutableConfig: riskItems.length > 0,
    riskItems
  };
}

function readTrustStore(storePath) {
  const resolved = path.resolve(storePath);
  const info = readSmallTextCached(resolved, 512 * 1024);
  if (!info.exists) {
    trustStoreCache.delete(resolved);
    return { schemaVersion: TRUST_SCHEMA_VERSION, entries: {} };
  }
  try {
    const rawText =
      typeof info.text === "string"
        ? info.text
        : fs.readFileSync(resolved, "utf8");
    const raw = rawText.replace(/^\uFEFF/, "");
    const cached = trustStoreCache.get(resolved);
    if (cached && cached.raw === raw) {
      return { schemaVersion: TRUST_SCHEMA_VERSION, entries: { ...cached.entries } };
    }
    const parsed = JSON.parse(raw);
    const entries =
      parsed && typeof parsed === "object" && parsed.entries && typeof parsed.entries === "object" && !Array.isArray(parsed.entries)
        ? { ...parsed.entries }
        : {};
    setBoundedCacheEntry(trustStoreCache, resolved, { raw, entries });
    return { schemaVersion: TRUST_SCHEMA_VERSION, entries: { ...entries } };
  } catch {
    // catch-ok: 信任清单损坏时 Fail-Closed 视为空信任集，避免放行不可信仓库。
    trustStoreCache.delete(resolved);
    return { schemaVersion: TRUST_SCHEMA_VERSION, entries: {} };
  }
}

function writeTrustStoreAtomic(storePath, doc) {
  const resolved = path.resolve(storePath);
  trustStoreCache.delete(resolved);
  smallTextCache.delete(resolved);
  workspaceTrustResultCache.clear();
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.trust-tmp-${process.pid}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.json`);
  const payload = `${JSON.stringify({ schemaVersion: TRUST_SCHEMA_VERSION, entries: doc.entries ?? {} }, null, 2)}\n`;
  try {
    fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    renameSyncWithRetry(tmpPath, resolved);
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

function collectGitWatchedPaths(cwd) {
  const { canonicalPath, storageKey: cwdKey } = normalizeWorkspaceTrustPath(cwd);
  const gitDirs = fs.existsSync(canonicalPath) ? resolveGitDirectories(canonicalPath) : null;
  if (!gitDirs || (cwdKey !== gitDirs.repoKey && !cwdKey.startsWith(`${gitDirs.repoKey}/`))) {
    return [[path.join(canonicalPath, ".git", "HEAD"), "missing"]];
  }
  const watched = [
    [path.join(gitDirs.commonDir, "config"), statSignature(path.join(gitDirs.commonDir, "config"))],
    [path.join(gitDirs.gitDir, "HEAD"), statSignature(path.join(gitDirs.gitDir, "HEAD"))]
  ];
  const headInfo = readSmallTextCached(path.join(gitDirs.gitDir, "HEAD"), 4096);
  const headRaw = typeof headInfo.text === "string" ? headInfo.text.trim() : "";
  if (headRaw.startsWith("ref:")) {
    const refParts = headRaw.slice(4).trim().split("/").filter(Boolean);
    const refPath = path.join(gitDirs.commonDir, ...refParts);
    watched.push([refPath, statSignature(refPath)]);
    if (gitDirs.gitDir !== gitDirs.commonDir) {
      const wtRefPath = path.join(gitDirs.gitDir, ...refParts);
      watched.push([wtRefPath, statSignature(wtRefPath)]);
    }
    const packedPath = path.join(gitDirs.commonDir, "packed-refs");
    watched.push([packedPath, statSignature(packedPath)]);
  }
  return watched;
}

function resolveLinkedWorktreeMainRoot(canonicalPath, storageKey) {
  if (!canonicalPath || !fs.existsSync(canonicalPath)) return null;
  const gitDirs = resolveGitDirectories(canonicalPath);
  if (!gitDirs || gitDirs.repoKey !== storageKey || gitDirs.gitDir === gitDirs.commonDir) {
    return null;
  }
  if (path.basename(gitDirs.commonDir).toLowerCase() !== ".git") {
    return null;
  }
  const backlinkInfo = readSmallTextCached(path.join(gitDirs.gitDir, "gitdir"), 4096);
  const backlinkRaw = typeof backlinkInfo.text === "string" ? backlinkInfo.text.trim() : "";
  if (!backlinkInfo.exists || !backlinkRaw) {
    return null;
  }
  const resolvedBacklink = path.resolve(gitDirs.gitDir, backlinkRaw);
  const expectedDotGit = path.join(canonicalPath, ".git");
  if (
    normalizeWorkspaceTrustPath(resolvedBacklink).storageKey !==
    normalizeWorkspaceTrustPath(expectedDotGit).storageKey
  ) {
    return null;
  }
  return normalizeWorkspaceTrustPath(path.dirname(gitDirs.commonDir));
}

/**
 * 检查工作区是否已获用户显式信任，并校核 Git 指纹一致性。
 *
 * @param {string} cwd
 * @param {{ homeDir?: string; env?: Record<string, string | undefined>; trustFile?: string; gitFingerprint?: string | null }} [options]
 */
export function isWorkspaceTrusted(cwd, options = {}) {
  const storePath = resolveTrustStorePath(options);
  const rawCwdKey = `${path.resolve(storePath)}|${String(cwd || "")}`;

  if (options.gitFingerprint === undefined) {
    const cachedEntry = workspaceTrustResultCache.get(rawCwdKey);
    if (cachedEntry) {
      const storeSigNow = statSignature(storePath);
      if (storeSigNow === cachedEntry.storeSig && cachedEntry.watched.every(([p, sig]) => statSignature(p) === sig)) {
        setBoundedCacheEntry(workspaceTrustResultCache, rawCwdKey, cachedEntry);
        return cachedEntry.result;
      }
    }
  }

  const { canonicalPath, storageKey } = normalizeWorkspaceTrustPath(cwd);
  const currentFingerprint =
    options.gitFingerprint !== undefined ? options.gitFingerprint : computeWorkspaceGitFingerprint(canonicalPath, { env: options.env });
  const store = readTrustStore(storePath);
  let record = store.entries[storageKey] ?? null;
  let inheritedFrom = null;
  if (!record || typeof record !== "object") {
    const linkedMain = resolveLinkedWorktreeMainRoot(canonicalPath, storageKey);
    const mainRecord = linkedMain ? store.entries[linkedMain.storageKey] : null;
    if (mainRecord && typeof mainRecord === "object") {
      record = mainRecord;
      inheritedFrom = linkedMain.canonicalPath;
    }
  }

  let result;
  if (!record || typeof record !== "object") {
    result = {
      trusted: false,
      reason: "untrusted",
      canonicalPath,
      storageKey,
      trustFile: storePath,
      gitFingerprint: currentFingerprint,
      record: null
    };
  } else if (record.gitFingerprint && currentFingerprint !== record.gitFingerprint) {
    result = {
      trusted: false,
      reason: "git_fingerprint_changed",
      canonicalPath,
      storageKey,
      trustFile: storePath,
      gitFingerprint: currentFingerprint,
      record
    };
  } else {
    result = {
      trusted: true,
      reason: inheritedFrom ? "trusted_via_main_worktree" : "trusted",
      canonicalPath,
      storageKey,
      trustFile: storePath,
      gitFingerprint: currentFingerprint,
      ...(inheritedFrom ? { inheritedFrom } : {}),
      record
    };
  }

  if (options.gitFingerprint === undefined) {
    setBoundedCacheEntry(workspaceTrustResultCache, rawCwdKey, {
      storeSig: statSignature(storePath),
      watched: collectGitWatchedPaths(canonicalPath),
      result
    });
  }
  return result;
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
