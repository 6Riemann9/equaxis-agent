/**
 * Remote skill install (google/skills "skills add <owner>/<repo>" pattern).
 *
 * Fetches a SKILL.md package from a GitHub repository (raw.githubusercontent,
 * branch-agnostic with main→master fallback), normalizes it into a skill
 * candidate, and pushes it through the existing versioned lifecycle
 * (createSkillCandidate → delete-only review gate → apply), so remote
 * installs get the same audit/rollback trail as locally learned skills.
 *
 * The ref grammar is `owner/repo[/path/to/skill-dir]` or a full
 * github.com URL. A bare `owner/repo` without a path is rejected: locating
 * SKILL.md without a path needs the GitHub API (rate-limited) — the path
 * form is deterministic and sufficient (google/skills layout is
 * skills/<category>/<skill-name>/SKILL.md).
 */

import fs from "node:fs";
import path from "node:path";
import { createSkillCandidate, applySkillCandidateGuarded } from "./skill-lifecycle.mjs";
import { parseSkillFile } from "./skill-store.mjs";

const RAW_BASE = "https://raw.githubusercontent.com";
const ALLOWED_RAW_ORIGINS = Object.freeze([RAW_BASE]);
const GITHUB_WEB_RE = /^https:\/\/github\.com\/([^/]+)\/([^/]+)(?:\/(tree|blob)\/([^/]+))?(?:\/(.+))?$/i;
const MAX_DEFAULT_BYTES = 512 * 1024;
const TIMEOUT_DEFAULT_MS = 15000;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const OWNER_OR_REPO_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const BRANCH_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

function hasUnsafeRefChars(value) {
  const text = String(value ?? "");
  return !text ||
    CONTROL_CHARS_RE.test(text) ||
    text.includes("\\") ||
    text.includes("?") ||
    text.includes("#") ||
    text.includes("%");
}

function validateIdentifier(value, pattern, label) {
  const text = String(value ?? "");
  if (hasUnsafeRefChars(text) || text.startsWith("-") || text.startsWith(".") || text.includes("..") || !pattern.test(text)) {
    throw new Error(`invalid ${label}: ${value}`);
  }
  return text;
}

function normalizeSafeSkillPath(rawPath) {
  const trimmed = String(rawPath ?? "").replace(/^\/+|\/+$/g, "");
  if (!trimmed) return null;
  if (hasUnsafeRefChars(trimmed)) {
    throw new Error(`invalid skill path: ${rawPath}`);
  }
  const segments = trimmed.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === ".." || seg.includes("..") || seg.startsWith("-"))) {
    throw new Error(`unsafe skill path segment: ${rawPath}`);
  }
  return segments.join("/");
}

/**
 * Parse a skill install ref into { owner, repo, path }.
 * Accepts `owner/repo`, `owner/repo/path/to/skill`, and https://github.com URLs.
 * Rejects `-`-prefixed option injection, traversal, backslashes, URL encodings,
 * and control characters. Returns null for anything malformed.
 */
export function parseGitHubSkillRef(ref) {
  const raw = String(ref ?? "").trim();
  if (!raw || CONTROL_CHARS_RE.test(raw) || raw.includes("\\") || raw.includes("?") || raw.includes("#") || raw.includes("%")) {
    return null;
  }
  try {
    const webMatch = GITHUB_WEB_RE.exec(raw);
    if (webMatch) {
      const owner = validateIdentifier(webMatch[1], OWNER_OR_REPO_RE, "owner");
      const repo = validateIdentifier(webMatch[2].replace(/\.git$/i, ""), OWNER_OR_REPO_RE, "repo");
      const action = webMatch[3]?.toLowerCase() ?? null;
      const branch = webMatch[4] !== undefined ? validateIdentifier(webMatch[4], BRANCH_RE, "branch") : null;
      let rawSkillPath = webMatch[5] ?? "";
      if (action === "blob") {
        rawSkillPath = rawSkillPath.replace(/(?:^|\/)SKILL\.md$/i, "");
      }
      const skillPath = normalizeSafeSkillPath(rawSkillPath);
      return { owner, repo, path: skillPath, ...(branch ? { branch } : {}) };
    }
    if (/^https?:/i.test(raw) || raw.includes("://")) return null;
    const parts = raw.split("/").filter(Boolean);
    if (parts.length < 2) return null;
    const [rawOwner, rawRepo, ...rest] = parts;
    const owner = validateIdentifier(rawOwner, OWNER_OR_REPO_RE, "owner");
    const repo = validateIdentifier(rawRepo, OWNER_OR_REPO_RE, "repo");
    const skillPath = rest.length ? normalizeSafeSkillPath(rest.join("/")) : null;
    return { owner, repo, path: skillPath };
  } catch {
    return null;
  }
}

/** raw.githubusercontent URL for <path>/SKILL.md on the given branch. */
export function skillRawUrl({ owner, repo, path: skillPath, branch = "main" }) {
  if (!owner || !repo) throw new Error("owner and repo are required");
  if (!skillPath) throw new Error("a skill directory path is required (ref form: owner/repo/path/to/skill)");
  const safeOwner = validateIdentifier(owner, OWNER_OR_REPO_RE, "owner");
  const safeRepo = validateIdentifier(repo, OWNER_OR_REPO_RE, "repo");
  const safeBranch = validateIdentifier(branch, BRANCH_RE, "branch");
  const safePath = normalizeSafeSkillPath(skillPath);
  if (!safePath) throw new Error("a skill directory path is required (ref form: owner/repo/path/to/skill)");
  return `${RAW_BASE}/${encodeURIComponent(safeOwner)}/${encodeURIComponent(safeRepo)}/${encodeURIComponent(safeBranch)}/${safePath.split("/").map(encodeURIComponent).join("/")}/SKILL.md`;
}

function assertAllowedSkillSourceUrl(rawUrl, allowedOrigins = ALLOWED_RAW_ORIGINS) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    throw new Error(`invalid skill URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`skill URL must use HTTPS: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("skill URL must not include embedded credentials");
  }
  if (Array.isArray(allowedOrigins) && !allowedOrigins.includes(parsed.origin)) {
    throw new Error(`skill URL origin is not allowed: ${parsed.origin}`);
  }
  return parsed;
}

/**
 * Fetch a SKILL.md over HTTPS from raw.githubusercontent.com with timeout,
 * streaming size caps, and redirect blocking. Injectable fetchImpl for tests.
 */
export async function fetchSkillMarkdown(url, { fetchImpl = fetch, timeoutMs = TIMEOUT_DEFAULT_MS, maxBytes = MAX_DEFAULT_BYTES, allowedOrigins = ALLOWED_RAW_ORIGINS } = {}) {
  const parsedUrl = assertAllowedSkillSourceUrl(url, allowedOrigins);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response;
    try {
      response = await fetchImpl(parsedUrl.href, { signal: controller.signal, redirect: "manual" });
    } catch (error) {
      throw new Error(`skill fetch failed: ${String(error?.message ?? error)}`);
    }
    if ([301, 302, 303, 307, 308].includes(Number(response.status)) || response.redirected) {
      await response.body?.cancel?.();
      throw new Error(`skill fetch refused redirect from ${parsedUrl.href}`);
    }
    if (response.url) {
      assertAllowedSkillSourceUrl(response.url, allowedOrigins);
    }
    if (!response.ok) {
      const error = new Error(`skill fetch failed: HTTP ${response.status} for ${parsedUrl.href}`);
      error.status = Number(response.status);
      throw error;
    }
    const declared = Number(response.headers?.get?.("content-length") ?? 0);
    if (declared > maxBytes) {
      await response.body?.cancel?.();
      throw new Error(`skill too large: ${declared} bytes > ${maxBytes}`);
    }
    let text;
    if (response.body?.getReader) {
      const reader = response.body.getReader();
      const chunks = [];
      let totalBytes = 0;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value) continue;
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel?.().catch(() => {
              // catch-ok: 超限时终止响应流，忽略取消阶段的底层断开错误
            });
            throw new Error(`skill too large: > ${maxBytes} bytes`);
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock?.();
      }
      const merged = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      text = new TextDecoder("utf-8", { fatal: false }).decode(merged);
    } else {
      text = await response.text();
      if (Buffer.byteLength(text, "utf8") > maxBytes) {
        throw new Error(`skill too large: ${Buffer.byteLength(text, "utf8")} bytes > ${maxBytes}`);
      }
    }
    if (!text.trim()) throw new Error(`skill fetch returned empty content for ${parsedUrl.href}`);
    return text;
  } finally {
    clearTimeout(timer);
  }
}

export function safeSkillName(value) {
  const cleaned = String(value ?? "skill")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.includes("..") || /[\\/\0]/.test(cleaned)) {
    return "skill";
  }
  return cleaned;
}

function assertPathStrictlyInside(parentDir, targetPath, label) {
  const resolvedParent = path.resolve(parentDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedParent, resolvedTarget);
  if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`${label} escapes target directory: ${rel}`);
  }
  const realParent = fs.existsSync(resolvedParent) ? fs.realpathSync.native(resolvedParent) : resolvedParent;
  if (fs.existsSync(resolvedTarget)) {
    const realTarget = fs.realpathSync.native(resolvedTarget);
    const realRel = path.relative(realParent, realTarget);
    if (!realRel || realRel === "." || realRel.startsWith("..") || path.isAbsolute(realRel)) {
      throw new Error(`${label} escapes target directory via symlink: ${realRel}`);
    }
  }
  return resolvedTarget;
}

/**
 * Normalize fetched SKILL.md into an installable skill. The frontmatter is
 * parsed with the standard parser (metadata passthrough), the name is
 * sanitized to the on-disk convention, and provenance pins the source repo.
 */
export function buildInstallSkill({ raw, ref }) {
  if (hasUnsafeRefChars(ref) || String(ref).includes("..")) {
    throw new Error(`unsafe skill ref: ${ref}`);
  }
  const cleanLine = (v) =>
    String(v ?? "")
      .replace(/[\r\n\0\u2028\u2029]+/g, " ")
      .replace(/---+/g, " ")
      .trim();
  const cleanList = (arr) =>
    Array.isArray(arr)
      ? arr
          .map((item) =>
            String(item ?? "")
              .replace(/[\r\n\0\u2028\u2029]+/g, " ")
              .replace(/[\[\],]+/g, " ")
              .replace(/---+/g, " ")
              .trim()
          )
          .filter(Boolean)
      : [];
  const cleanRef = cleanLine(ref);
  const parsed = parseSkillFile(raw, "remote/SKILL.md");
  const name = safeSkillName(parsed.name);
  if (!name || name === "." || name === ".." || name.includes("..") || /[\\/\0]/.test(name)) {
    throw new Error("remote SKILL.md has no usable name");
  }
  return {
    name,
    description: cleanLine(parsed.description),
    triggers: cleanList(parsed.triggers),
    body: String(parsed.body ?? ""),
    category: cleanLine(parsed.category),
    dontUse: cleanLine(parsed.dontUse),
    related: cleanList(parsed.related),
    source: `github:${cleanRef}`,
    evidence: [`github:${cleanRef}`]
  };
}

/**
 * Install a skill from GitHub through the versioned lifecycle:
 * fetch → normalize → candidate → delete-only review gate → deploy.
 * Returns the applied artifact plus the fetched URL.
 */
export async function installSkillFromGithub({ projectRoot, skillsDir = ".equaxis/skills", ref, branch, fetchImpl = fetch, timeoutMs = TIMEOUT_DEFAULT_MS }) {
  if (!projectRoot || String(projectRoot).includes("\0") || !skillsDir || String(skillsDir).includes("\0")) {
    throw new Error("projectRoot and skillsDir must be valid paths");
  }
  const resolvedRoot = path.resolve(projectRoot);
  const resolvedSkillsDir = assertPathStrictlyInside(resolvedRoot, path.resolve(resolvedRoot, skillsDir), "skillsDir");

  const parsed = parseGitHubSkillRef(ref);
  if (!parsed) throw new Error(`invalid skill ref: ${ref} (expected owner/repo/path/to/skill)`);
  const branches = [];
  const addBranch = (b) => {
    if (b && !branches.includes(b)) branches.push(b);
  };
  if (parsed.branch) addBranch(parsed.branch);
  if (branch) addBranch(branch);
  addBranch("main");
  addBranch("master");

  let lastError;
  for (let i = 0; i < branches.length; i += 1) {
    const candidateBranch = branches[i];
    const url = skillRawUrl({ ...parsed, branch: candidateBranch });
    try {
      const raw = await fetchSkillMarkdown(url, { fetchImpl, timeoutMs });
      return finish(parsed, raw, url);
    } catch (error) {
      lastError = error;
      if (error?.status === 404 && i < branches.length - 1) {
        continue;
      }
      throw error;
    }
  }
  throw lastError ?? new Error(`skill fetch failed for ${ref}`);

  function finish(refParts, markdown, sourceUrl) {
    assertAllowedSkillSourceUrl(sourceUrl, ALLOWED_RAW_ORIGINS);
    const skill = buildInstallSkill({ raw: markdown, ref: `${refParts.owner}/${refParts.repo}/${refParts.path}` });
    const targetSkillDir = assertPathStrictlyInside(resolvedSkillsDir, path.join(resolvedSkillsDir, skill.name), "skill directory");
    const skillPath = assertPathStrictlyInside(targetSkillDir, path.join(targetSkillDir, "SKILL.md"), "SKILL.md");

    const candidate = createSkillCandidate({
      projectRoot: resolvedRoot,
      skillsDir,
      skill,
      provenance: { source: skill.source },
      evidence: [sourceUrl]
    });
    const applied = applySkillCandidateGuarded({ projectRoot: resolvedRoot, skillsDir, id: candidate.id });
    return { name: skill.name, candidateId: candidate.id, status: applied.status, path: skillPath, sourceUrl };
  }
}
