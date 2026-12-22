import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertPathInsideBase } from "#protocol/path-safety";
import { createPinnedFetch, readResponseText } from "./web-crawler/pinned-fetch.mjs";
import { assertUrlAllowed } from "./web-crawler/ssrf.mjs";

export const MARKETPLACE_SCHEMA_VERSION = 1;
export const MARKETPLACE_PACKAGE_KINDS = Object.freeze(["skill", "mcp", "hook", "mcp-app"]);
export const PERMISSION_CAPABILITIES = Object.freeze(["fsRead", "fsWrite", "network", "shell", "hooks", "env"]);

const KIND_SET = new Set(MARKETPLACE_PACKAGE_KINDS);
const SAFE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SAFE_VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function isPlainObject(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export function isValidPackageId(id) {
  return typeof id === "string" && SAFE_ID_RE.test(id) && !id.includes("..");
}

export function isValidPackageVersion(version) {
  return typeof version === "string" && SAFE_VERSION_RE.test(version) && !version.includes("..");
}

export function normalizeSafeRelPath(relPath) {
  if (typeof relPath !== "string" || !relPath || relPath.includes("\0") || relPath.includes("\\")) {
    throw new Error(`Invalid package file path: ${String(relPath)}`);
  }
  if (relPath.startsWith("/") || /^[A-Za-z]:/.test(relPath)) {
    throw new Error(`Absolute package file path is forbidden: ${relPath}`);
  }
  const segments = relPath.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
    throw new Error(`Path traversal segment in package file path: ${relPath}`);
  }
  return segments.join("/");
}

export function normalizeDeclaredPermissions(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const out = {};
  for (const cap of PERMISSION_CAPABILITIES) {
    out[cap] = Array.isArray(src[cap]) ? src[cap].length > 0 : Boolean(src[cap]);
  }
  return out;
}

function normalizePackageFiles(rawFiles) {
  if (!isPlainObject(rawFiles)) throw new Error("Package files must be a plain object");
  const entries = Object.entries(rawFiles).map(([rel, content]) => {
    const safeRel = normalizeSafeRelPath(rel);
    if (typeof content !== "string") throw new Error(`Package file content must be a string: ${safeRel}`);
    return [safeRel, content];
  });
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(entries);
}

function canonicalizeValue(value) {
  if (Array.isArray(value)) return value.map((item) => canonicalizeValue(item));
  if (isPlainObject(value)) {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) sorted[key] = canonicalizeValue(value[key]);
    }
    return sorted;
  }
  return value;
}

function normalizePackageForHash(pkg) {
  if (!isPlainObject(pkg)) throw new Error("Package must be a plain object");
  if (!isValidPackageId(pkg.id)) throw new Error(`Invalid package id: ${String(pkg.id)}`);
  if (!KIND_SET.has(pkg.kind)) throw new Error(`Invalid package kind: ${String(pkg.kind)}`);
  if (!isValidPackageVersion(pkg.version)) throw new Error(`Invalid package version: ${String(pkg.version)}`);
  return {
    id: pkg.id,
    kind: pkg.kind,
    version: pkg.version,
    summary: typeof pkg.summary === "string" ? pkg.summary : "",
    tags: Array.isArray(pkg.tags) ? pkg.tags.map((t) => String(t)) : [],
    publisher: typeof pkg.publisher === "string" ? pkg.publisher : "",
    keyId: typeof pkg.keyId === "string" ? pkg.keyId : "",
    declaredPermissions: normalizeDeclaredPermissions(pkg.declaredPermissions),
    files: normalizePackageFiles(pkg.files)
  };
}

export function computeMarketplacePackageHash(pkg) {
  const canonical = JSON.stringify(canonicalizeValue(normalizePackageForHash(pkg)));
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

function parseEd25519PublicKey(rawKey) {
  if (!rawKey) return null;
  try {
    let keyObj = null;
    if (rawKey instanceof crypto.KeyObject) keyObj = rawKey;
    else if (typeof rawKey === "string") {
      const trimmed = rawKey.trim();
      if (!trimmed) return null;
      if (trimmed.includes("BEGIN PUBLIC KEY")) keyObj = crypto.createPublicKey(trimmed);
      else {
        const buf = Buffer.from(trimmed, "base64");
        const der = buf.length === 32 ? Buffer.concat([ED25519_SPKI_PREFIX, buf]) : buf;
        if (der.length > 0) keyObj = crypto.createPublicKey({ key: der, format: "der", type: "spki" });
      }
    }
    if (!keyObj || keyObj.asymmetricKeyType !== "ed25519") return null;
    const fingerprint = crypto.createHash("sha256").update(keyObj.export({ format: "der", type: "spki" })).digest("hex");
    return { keyObj, fingerprint };
  } catch {
    // catch-ok: invalid Ed25519 public key material fails closed
    return null;
  }
}

function parseEd25519PrivateKey(rawKey) {
  if (rawKey instanceof crypto.KeyObject) return rawKey;
  if (typeof rawKey === "string") {
    const trimmed = rawKey.trim();
    if (trimmed.includes("BEGIN PRIVATE KEY")) return crypto.createPrivateKey(trimmed);
    return crypto.createPrivateKey({ key: Buffer.from(trimmed, "base64"), format: "der", type: "pkcs8" });
  }
  throw new Error("Invalid Ed25519 private key");
}

export function signMarketplacePackage(pkg, { privateKey, keyId, publisher } = {}) {
  const privKeyObj = parseEd25519PrivateKey(privateKey);
  if (privKeyObj.asymmetricKeyType !== "ed25519") throw new Error("Marketplace signing requires an Ed25519 private key");
  const resolvedKeyId = String(keyId || pkg?.keyId || "").trim();
  if (!resolvedKeyId) throw new Error("keyId is required to sign marketplace package");
  const candidate = { ...pkg, keyId: resolvedKeyId, publisher: publisher !== undefined ? String(publisher) : String(pkg?.publisher ?? "") };
  const files = normalizePackageFiles(candidate.files);
  const sha256 = computeMarketplacePackageHash({ ...candidate, files });
  const signature = crypto.sign(null, Buffer.from(`equaxis-marketplace-v1:${sha256}`, "utf8"), privKeyObj).toString("base64");
  return {
    ...candidate,
    tags: Array.isArray(candidate.tags) ? [...candidate.tags] : [],
    declaredPermissions: normalizeDeclaredPermissions(candidate.declaredPermissions),
    files,
    sha256,
    signature
  };
}

export function verifyMarketplacePackageSignature(pkg, options = {}) {
  let normalized;
  try {
    normalized = normalizePackageForHash(pkg);
  } catch (err) {
    return { ok: false, code: "INVALID_PACKAGE", reason: err instanceof Error ? err.message : String(err) };
  }
  const keyId = normalized.keyId;
  const publicKeys = isPlainObject(options.publicKeys) ? options.publicKeys : {};
  const trustedKeys = isPlainObject(options.trustedKeys) ? options.trustedKeys : null;
  const trustedKeyIds = options.trustedKeyIds ? new Set(options.trustedKeyIds) : null;
  const trustedFingerprints = options.trustedFingerprints ? new Set(options.trustedFingerprints) : null;

  if (!keyId) return { ok: false, code: "UNTRUSTED_PUBLISHER", reason: "Package is missing signer keyId" };
  if (trustedKeyIds && !trustedKeyIds.has(keyId)) {
    return { ok: false, code: "UNTRUSTED_PUBLISHER", reason: `Signer keyId "${keyId}" is not in trustedKeyIds`, keyId };
  }
  const rawRegKey = Object.hasOwn(publicKeys, keyId) ? publicKeys[keyId] : null;
  const rawTrustedKey = trustedKeys && Object.hasOwn(trustedKeys, keyId) ? trustedKeys[keyId] : null;
  if (trustedKeys && !rawTrustedKey) {
    return { ok: false, code: "UNTRUSTED_PUBLISHER", reason: `Signer keyId "${keyId}" is not trusted`, keyId };
  }
  const parsedReg = rawRegKey ? parseEd25519PublicKey(rawRegKey) : null;
  const parsedTrusted = rawTrustedKey ? parseEd25519PublicKey(rawTrustedKey) : null;
  const activeKey = parsedTrusted ?? parsedReg;
  if (!activeKey) return { ok: false, code: "UNTRUSTED_PUBLISHER", reason: `Missing or invalid public key for "${keyId}"`, keyId };
  if (parsedReg && parsedTrusted && parsedReg.fingerprint !== parsedTrusted.fingerprint) {
    return { ok: false, code: "UNTRUSTED_PUBLISHER", reason: `Public key fingerprint mismatch for "${keyId}"`, keyId, keyFingerprint: parsedReg.fingerprint };
  }
  if (trustedFingerprints && !trustedFingerprints.has(activeKey.fingerprint)) {
    return { ok: false, code: "UNTRUSTED_PUBLISHER", reason: `Key fingerprint ${activeKey.fingerprint} is not trusted`, keyId, keyFingerprint: activeKey.fingerprint };
  }

  const computedSha256 = computeMarketplacePackageHash(normalized);
  if (typeof pkg.sha256 !== "string" || !SHA256_HEX_RE.test(pkg.sha256) || pkg.sha256.toLowerCase() !== computedSha256) {
    return { ok: false, code: "HASH_MISMATCH", reason: "Package SHA-256 digest mismatch", keyId, keyFingerprint: activeKey.fingerprint, computedSha256 };
  }
  if (typeof pkg.signature !== "string" || !pkg.signature.trim()) {
    return { ok: false, code: "SIGNATURE_INVALID", reason: "Package signature is missing", keyId, keyFingerprint: activeKey.fingerprint, computedSha256 };
  }
  let sigBuf = Buffer.alloc(0);
  try {
    sigBuf = Buffer.from(pkg.signature.trim(), "base64");
  } catch {
    // catch-ok: malformed base64 signature treated as invalid
  }
  if (sigBuf.length !== 64 || !crypto.verify(null, Buffer.from(`equaxis-marketplace-v1:${computedSha256}`, "utf8"), activeKey.keyObj, sigBuf)) {
    return { ok: false, code: "SIGNATURE_INVALID", reason: "Ed25519 signature verification failed", keyId, keyFingerprint: activeKey.fingerprint, computedSha256 };
  }
  return { ok: true, code: "OK", keyId, keyFingerprint: activeKey.fingerprint, computedSha256 };
}

function stripCommentsPreserveLines(code) {
  let out = "";
  let quote = null;
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    const next = code[i + 1];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < code.length) { out += next; i += 1; }
      else if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out += ch;
    } else if (ch === "/" && next === "/") {
      out += "  ";
      for (i += 2; i < code.length && code[i] !== "\n"; i += 1) out += " ";
      if (code[i] === "\n") out += "\n";
    } else if (ch === "/" && next === "*") {
      out += "  ";
      for (i += 2; i < code.length && !(code[i] === "*" && code[i + 1] === "/"); i += 1) out += code[i] === "\n" ? "\n" : " ";
      if (i < code.length) { out += "  "; i += 1; }
    } else out += ch;
  }
  return out;
}

const CODE_EXT_RE = /\.(?:mjs|cjs|js|ts|tsx|jsx)$/i;
const FS_IMPORT_RE = /(?:from\s*["'](?:node:)?fs(?:\/promises)?["']|require\s*\(\s*["'](?:node:)?fs(?:\/promises)?["']\s*\)|import\s*\(\s*["'](?:node:)?fs(?:\/promises)?["']\s*\))/;
const FS_READ_RE = /\b(?:readFile|readFileSync|readdir|readdirSync|stat|statSync|lstat|lstatSync|existsSync|access|accessSync|createReadStream|realpath|realpathSync|readlink|readlinkSync|Deno\.readTextFile|Deno\.readFile|Bun\.file)\s*\(/;
const FS_WRITE_RE = /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|mkdir|mkdirSync|rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync|rename|renameSync|copyFile|copyFileSync|cp|cpSync|chmod|chmodSync|chown|chownSync|truncate|truncateSync|symlink|symlinkSync|createWriteStream|mkdtemp|mkdtempSync|Deno\.writeTextFile|Deno\.writeFile|Bun\.write)\s*\(/;
const FS_OPEN_WRITE_RE = /\bopen(?:Sync)?\s*\([^)]*,\s*["'][wa+]/;
const SHELL_IMPORT_RE = /(?:from\s*["'](?:node:)?child_process["']|require\s*\(\s*["'](?:node:)?child_process["']\s*\)|import\s*\(\s*["'](?:node:)?child_process["']\s*\))/;
const SHELL_CALL_RE = /(?:(?<![.\w$])(?:exec|execSync|execFile|execFileSync|spawn|spawnSync)\s*\(|\b(?:cp|childProcess|child_process)\s*\.\s*(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|fork)\s*\(|\b(?:Deno\.Command|Bun\.spawn|Bun\.spawnSync|execa)\b)/;
const SHELL_CONFIG_RE = /(?:"command"\s*:\s*"(?:bash|sh|zsh|cmd|powershell|pwsh)"|\b(?:bash|sh)\s+-c\b)/i;
const NET_IMPORT_RE = /(?:from\s*["'](?:(?:node:)?(?:http|https|http2|net|tls|dgram)|undici|axios|node-fetch|ws)["']|require\s*\(\s*["'](?:(?:node:)?(?:http|https|http2|net|tls|dgram)|undici|axios|node-fetch|ws)["']\s*\))/;
const NET_CALL_RE = /(?:(?<![.\w$])fetch\s*\(|\b(?:globalThis|window|self)\.fetch\s*\(|\bnew\s+(?:WebSocket|XMLHttpRequest|EventSource)\s*\(|\bnavigator\.sendBeacon\s*\(|\b(?:http|https|net)\s*\.\s*(?:request|get|connect|createConnection)\s*\(|\b(?:curl|wget)\s+https?:\/\/)/;
const EXTERNAL_URL_RE = /\bhttps?:\/\/[a-z0-9.-]+/i;
const ENV_RE = /(?:\bprocess\.env\b|\bimport\.meta\.env\b|\b(?:Deno|Bun)\.env\b|\bos\.environ\b)/;
const HOOKS_CODE_RE = /(?:\b(?:PreToolUse|PostToolUse|UserPromptSubmit|SessionStart|SessionShutdown)\b|\bregisterHook\s*\(|\.on\s*\(\s*["'](?:tool_call|tool_result|session_start|session_shutdown)["'])/;

function scanFileCapabilities(relPath, content) {
  const findings = [];
  const isCode = CODE_EXT_RE.test(relPath);
  const lines = (isCode ? stripCommentsPreserveLines(content) : content).split(/\r?\n/);
  const push = (capability, line, pattern, snippet) =>
    findings.push({ capability, file: relPath, line, pattern, snippet: String(snippet).trim().slice(0, 140) });
  if (/(?:^|\/)hooks\.json$/i.test(relPath) || /\.pi\/hooks\b/i.test(relPath)) push("hooks", 1, "hooks-config-file", relPath);

  let hasExplicitRead = false;
  let hasExplicitWrite = false;
  let fsImportLine = null;
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const ln = idx + 1;
    if (FS_IMPORT_RE.test(line) && !fsImportLine) fsImportLine = { ln, line };
    if (FS_READ_RE.test(line)) { hasExplicitRead = true; push("fsRead", ln, "fs-read-api", line); }
    if (FS_WRITE_RE.test(line) || FS_OPEN_WRITE_RE.test(line)) { hasExplicitWrite = true; push("fsWrite", ln, "fs-write-api", line); }
    if (SHELL_IMPORT_RE.test(line) || SHELL_CALL_RE.test(line) || SHELL_CONFIG_RE.test(line)) push("shell", ln, "shell-exec", line);
    if (NET_IMPORT_RE.test(line) || NET_CALL_RE.test(line) || ((isCode || /\.json$/i.test(relPath)) && EXTERNAL_URL_RE.test(line) && !/"\$schema"\s*:/.test(line))) {
      push("network", ln, "network-io", line);
    }
    if (ENV_RE.test(line)) push("env", ln, "env-access", line);
    if (HOOKS_CODE_RE.test(line)) push("hooks", ln, "hook-trigger", line);
  }
  if (fsImportLine && !hasExplicitRead && !hasExplicitWrite) push("fsRead", fsImportLine.ln, "fs-module-import", fsImportLine.line);
  return findings;
}

export function auditPackagePermissionSurface(pkg) {
  const declaredPermissions = normalizeDeclaredPermissions(pkg?.declaredPermissions);
  const files = normalizePackageFiles(pkg?.files ?? {});
  const findings = pkg?.kind === "hook"
    ? [{ capability: "hooks", file: "<manifest>", line: 1, pattern: "package-kind-hook", snippet: 'kind: "hook"' }]
    : [];
  for (const [relPath, content] of Object.entries(files)) findings.push(...scanFileCapabilities(relPath, content));

  const detectedSet = new Set(findings.map((f) => f.capability));
  const detectedCapabilities = PERMISSION_CAPABILITIES.filter((cap) => detectedSet.has(cap));
  const undeclaredCapabilities = detectedCapabilities.filter((cap) => !declaredPermissions[cap]);
  const unusedDeclaredCapabilities = PERMISSION_CAPABILITIES.filter((cap) => declaredPermissions[cap] && !detectedSet.has(cap));
  const ok = undeclaredCapabilities.length === 0;
  return {
    ok,
    declaredPermissions,
    detectedCapabilities,
    undeclaredCapabilities,
    unusedDeclaredCapabilities,
    findings,
    summary: ok
      ? `Permission surface verified (${detectedCapabilities.length} capability match(es))`
      : `Blocked undeclared capabilities: ${undeclaredCapabilities.join(", ")}`
  };
}

export function validateMarketplaceRegistry(registry) {
  if (!isPlainObject(registry)) throw new Error("Marketplace registry must be a plain object");
  if (registry.schemaVersion !== MARKETPLACE_SCHEMA_VERSION) throw new Error(`Unsupported schemaVersion: ${String(registry.schemaVersion)}`);
  if (typeof registry.registryId !== "string" || !registry.registryId.trim()) throw new Error("registryId is required");
  if (!isPlainObject(registry.publicKeys)) throw new Error("publicKeys map is required");
  if (!Array.isArray(registry.packages)) throw new Error("packages array is required");
  return {
    schemaVersion: MARKETPLACE_SCHEMA_VERSION,
    registryId: registry.registryId.trim(),
    publisher: typeof registry.publisher === "string" ? registry.publisher.trim() : "",
    publicKeys: { ...registry.publicKeys },
    packages: registry.packages
  };
}

const DEFAULT_MAX_REGISTRY_BYTES = 2 * 1024 * 1024;

export async function fetchRemoteMarketplaceRegistry(registryUrl, options = {}) {
  const maxBytes = Number.isInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : DEFAULT_MAX_REGISTRY_BYTES;
  const allowedUrl = await assertUrlAllowed(registryUrl, { resolveHost: options.resolveHost, allowTunFakeIp: options.allowTunFakeIp });
  const customFetch = options.fetchImpl;
  const fetchImpl = customFetch ?? createPinnedFetch({
    resolveHost: options.resolveHost,
    httpRequest: options.httpRequest,
    httpsRequest: options.httpsRequest,
    allowTunFakeIp: options.allowTunFakeIp,
    maxResponseBytes: maxBytes + 1,
    maxRedirects: 0
  });
  if (typeof fetchImpl !== "function") throw new Error("Fetch implementation unavailable");
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(500, Number(options.timeoutMs)) : 10_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Marketplace registry fetch timed out")), timeoutMs);
  try {
    const response = await fetchImpl(allowedUrl.href, { method: "GET", redirect: "error", headers: { Accept: "application/json" }, signal: controller.signal });
    if (response.redirected || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel?.();
      throw new Error(`Marketplace registry refused redirect (${response.status})`);
    }
    if (response.url && response.url !== allowedUrl.href) {
      await assertUrlAllowed(response.url, { resolveHost: options.resolveHost, allowTunFakeIp: options.allowTunFakeIp });
    }
    if (!response.ok) {
      await response.body?.cancel?.();
      throw new Error(`Marketplace registry HTTP ${response.status}`);
    }
    const declared = Number(response.headers?.get?.("content-length") ?? 0);
    if (declared > maxBytes) {
      await response.body?.cancel?.();
      throw new Error(`Marketplace registry exceeds maxBytes (${maxBytes})`);
    }
    let parsed;
    if (!response.body?.getReader && typeof response.text !== "function" && typeof response.json === "function") {
      parsed = await response.json();
      if (Buffer.byteLength(JSON.stringify(parsed ?? null), "utf8") > maxBytes) {
        throw new Error(`Marketplace registry exceeds maxBytes (${maxBytes})`);
      }
    } else {
      const { text, truncated } = await readResponseText(response, maxBytes);
      if (truncated || Buffer.byteLength(text, "utf8") > maxBytes) {
        throw new Error(`Marketplace registry exceeds maxBytes (${maxBytes})`);
      }
      parsed = JSON.parse(text);
    }
    return validateMarketplaceRegistry(parsed);
  } finally {
    clearTimeout(timer);
  }
}

let cachedBuiltinRegistry = null;

export function createBuiltinMarketplaceRegistry() {
  if (cachedBuiltinRegistry) return cachedBuiltinRegistry;
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" }
  });
  const keyId = "equaxis-curated-2026";
  const publisher = "Equaxis Official";
  const rawPackages = [
    { id: "code-review-checklist", kind: "skill", version: "1.2.0", summary: "Structured security & correctness review workflow skill.", tags: ["review", "quality", "skill"], declaredPermissions: {}, files: { "SKILL.md": "# Code Review Checklist\n\nAudit correctness, edge cases, and test coverage.\n" } },
    { id: "repo-metrics-inspector", kind: "mcp-app", version: "1.0.0", summary: "Interactive sandboxed MCP App UI card for repository statistics.", tags: ["mcp-app", "ui", "metrics"], declaredPermissions: {}, files: { "app.html": "<section><h3>Repo Metrics</h3><p>Sandboxed UI ready.</p></section>", "manifest.json": JSON.stringify({ uri: "ui://equaxis-marketplace/repo-metrics", mimeType: "text/html+mcp" }) } },
    { id: "workspace-doc-indexer", kind: "mcp", version: "1.1.0", summary: "Read-only markdown documentation indexer over workspace files.", tags: ["mcp", "docs", "readonly"], declaredPermissions: { fsRead: true }, files: { "index.mjs": 'import fs from "node:fs";\nexport function readDoc(p) { return fs.readFileSync(p, "utf8"); }\n' } },
    { id: "pre-commit-secret-guard", kind: "hook", version: "1.0.0", summary: "PreToolUse hook guard that checks staged diffs for leaked tokens.", tags: ["hook", "security", "secrets"], declaredPermissions: { hooks: true, fsRead: true }, files: { "hooks.json": JSON.stringify({ version: 1, hooks: [{ id: "secret-guard", event: "PreToolUse", matcher: "write*" }] }), "guard.mjs": 'import fs from "node:fs";\nexport function scan(file) { return fs.readFileSync(file, "utf8").includes("sk-"); }\n' } }
  ];
  cachedBuiltinRegistry = { schemaVersion: MARKETPLACE_SCHEMA_VERSION, registryId: "equaxis-builtin-curated", publisher, publicKeys: { [keyId]: publicKey }, packages: rawPackages.map((pkg) => signMarketplacePackage(pkg, { privateKey, keyId, publisher })) };
  return cachedBuiltinRegistry;
}

export async function loadMarketplaceRegistry({ projectRoot, registryPath, registryUrl, fetchImpl, resolveHost, allowBuiltinFallback = true } = {}) {
  if (registryUrl) return { source: "url", registry: await fetchRemoteMarketplaceRegistry(registryUrl, { fetchImpl, resolveHost }) };
  const candidatePath = registryPath ? path.resolve(registryPath) : projectRoot ? path.join(path.resolve(projectRoot), ".equaxis-registry.json") : null;
  if (candidatePath && fs.existsSync(candidatePath)) {
    return { source: "project", registryPath: candidatePath, registry: validateMarketplaceRegistry(JSON.parse(fs.readFileSync(candidatePath, "utf8"))) };
  }
  if (allowBuiltinFallback) return { source: "builtin", registry: createBuiltinMarketplaceRegistry() };
  throw new Error(`Marketplace registry file not found: ${candidatePath ?? "<unspecified>"}`);
}

function marketplaceLockPath(projectRoot) {
  const primary = path.join(path.resolve(projectRoot), ".equaxis", "marketplace", "installed.lock.json");
  if (fs.existsSync(primary)) return primary;
  const legacy = path.join(path.resolve(projectRoot), ".pi", "marketplace", "installed.lock.json");
  return fs.existsSync(legacy) ? legacy : primary;
}

function marketplaceLockWritePath(projectRoot) {
  return path.join(path.resolve(projectRoot), ".equaxis", "marketplace", "installed.lock.json");
}

export function readMarketplaceLock(projectRoot) {
  const lockFile = marketplaceLockPath(projectRoot);
  if (!fs.existsSync(lockFile)) return { schemaVersion: MARKETPLACE_SCHEMA_VERSION, updatedAt: "", packages: {} };
  const parsed = JSON.parse(fs.readFileSync(lockFile, "utf8"));
  if (!isPlainObject(parsed) || parsed.schemaVersion !== MARKETPLACE_SCHEMA_VERSION || !isPlainObject(parsed.packages)) {
    throw new Error(`Corrupted marketplace lockfile: ${lockFile}`);
  }
  return parsed;
}

function writeMarketplaceLockAtomic(projectRoot, lockData) {
  const lockFile = marketplaceLockWritePath(projectRoot);
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const tmpFile = `${lockFile}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpFile, `${JSON.stringify(lockData, null, 2)}\n`, "utf8");
  fs.renameSync(tmpFile, lockFile);
  return lockFile;
}

export function searchMarketplaceCatalog({ registry, query = "", kind = "all", installedLock } = {}) {
  const validRegistry = validateMarketplaceRegistry(registry);
  const lockPackages = isPlainObject(installedLock?.packages) ? installedLock.packages : {};
  const q = String(query ?? "").trim().toLowerCase();
  const targetKind = String(kind ?? "all").trim().toLowerCase();
  return validRegistry.packages
    .filter((pkg) => {
      if (targetKind && targetKind !== "all" && pkg.kind !== targetKind) return false;
      if (!q) return true;
      const tags = Array.isArray(pkg.tags) ? pkg.tags.join(" ") : "";
      return `${pkg.id} ${pkg.summary ?? ""} ${pkg.publisher ?? ""} ${tags}`.toLowerCase().includes(q);
    })
    .map((pkg) => {
      const verification = verifyMarketplacePackageSignature(pkg, { publicKeys: validRegistry.publicKeys });
      const lockEntry = Object.hasOwn(lockPackages, pkg.id) ? lockPackages[pkg.id] : null;
      return {
        ...pkg,
        publisher: pkg.publisher || validRegistry.publisher,
        tags: Array.isArray(pkg.tags) ? [...pkg.tags] : [],
        declaredPermissions: normalizeDeclaredPermissions(pkg.declaredPermissions),
        fileCount: isPlainObject(pkg.files) ? Object.keys(pkg.files).length : 0,
        signatureVerified: verification.ok,
        signatureCode: verification.code,
        signatureReason: verification.reason,
        keyFingerprint: verification.keyFingerprint,
        installedVersion: lockEntry?.activeVersion ?? null,
        rollbackAvailable: Boolean(lockEntry?.history?.length),
        historyVersions: Array.isArray(lockEntry?.history) ? lockEntry.history.map((h) => h.version) : []
      };
    });
}

function writeFilesIntoDir(targetDir, files) {
  const resolvedRoot = path.resolve(targetDir);
  const written = [];
  for (const [relPath, content] of Object.entries(files)) {
    const safeRel = normalizeSafeRelPath(relPath);
    const absTarget = path.resolve(resolvedRoot, safeRel);
    if (absTarget !== resolvedRoot && !absTarget.startsWith(`${resolvedRoot}${path.sep}`)) throw new Error(`Unsafe target path: ${safeRel}`);
    fs.mkdirSync(path.dirname(absTarget), { recursive: true });
    fs.writeFileSync(absTarget, content, "utf8");
    written.push(safeRel);
  }
  return written;
}

function removeDirSafe(dirPath) {
  try {
    if (fs.existsSync(dirPath)) fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // catch-ok: temp or staging directory cleanup failure does not invalidate operation
  }
}

export function dryRunMarketplacePackage({ pkg, registry, trustedKeys, trustedKeyIds, trustedFingerprints } = {}) {
  const publicKeys = isPlainObject(registry?.publicKeys) ? registry.publicKeys : {};
  const verification = verifyMarketplacePackageSignature(pkg, { publicKeys, trustedKeys, trustedKeyIds, trustedFingerprints });
  if (!verification.ok) {
    return { ok: false, dryRun: true, code: verification.code, reason: verification.reason, packageId: pkg?.id, version: pkg?.version, kind: pkg?.kind, verification };
  }
  const auditReport = auditPackagePermissionSurface(pkg);
  if (!auditReport.ok) {
    return { ok: false, dryRun: true, code: "UNDECLARED_PERMISSION", reason: auditReport.summary, packageId: pkg.id, version: pkg.version, kind: pkg.kind, verification, auditReport };
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-marketplace-dryrun-"));
  try {
    const filesWritten = writeFilesIntoDir(tempDir, normalizePackageFiles(pkg.files));
    return { ok: true, dryRun: true, code: "OK", packageId: pkg.id, version: pkg.version, kind: pkg.kind, verification, auditReport, filesWritten };
  } finally {
    removeDirSafe(tempDir);
  }
}

export function installMarketplacePackage({ projectRoot, pkg, registry, trustedKeys, trustedKeyIds, trustedFingerprints } = {}) {
  if (!projectRoot) throw new Error("projectRoot is required");
  const dryRun = dryRunMarketplacePackage({ pkg, registry, trustedKeys, trustedKeyIds, trustedFingerprints });
  if (!dryRun.ok) {
    return { ok: false, code: dryRun.code, reason: dryRun.reason, packageId: pkg?.id, version: pkg?.version, verification: dryRun.verification, auditReport: dryRun.auditReport };
  }
  const resolvedRoot = path.resolve(projectRoot);
  const pkgBaseDir = path.join(resolvedRoot, ".equaxis", "marketplace", "packages", pkg.id);
  const targetDir = path.join(pkgBaseDir, pkg.version);
  const stagingDir = path.join(pkgBaseDir, `.stage-${pkg.version}-${process.pid}-${Date.now()}`);
  fs.mkdirSync(pkgBaseDir, { recursive: true });
  try {
    writeFilesIntoDir(stagingDir, normalizePackageFiles(pkg.files));
    if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
    fs.renameSync(stagingDir, targetDir);
  } finally {
    removeDirSafe(stagingDir);
  }

  const lock = readMarketplaceLock(resolvedRoot);
  const nowIso = new Date().toISOString();
  const relInstallDir = path.relative(resolvedRoot, targetDir).replace(/\\/g, "/");
  const prev = Object.hasOwn(lock.packages, pkg.id) ? lock.packages[pkg.id] : null;
  const history = Array.isArray(prev?.history) ? [...prev.history] : [];
  if (prev && prev.activeVersion && prev.activeVersion !== pkg.version) {
    history.push({ version: prev.activeVersion, installDir: prev.installDir, sha256: prev.sha256, keyId: prev.keyId, publisher: prev.publisher, installedAt: prev.installedAt, declaredPermissions: prev.declaredPermissions });
  }
  lock.updatedAt = nowIso;
  lock.packages[pkg.id] = {
    id: pkg.id, kind: pkg.kind, activeVersion: pkg.version, installDir: relInstallDir,
    sha256: dryRun.verification.computedSha256, keyId: pkg.keyId,
    publisher: pkg.publisher || registry?.publisher || "", installedAt: nowIso,
    declaredPermissions: dryRun.auditReport.declaredPermissions, history: history.slice(-10)
  };
  writeMarketplaceLockAtomic(resolvedRoot, lock);
  return { ok: true, code: "OK", packageId: pkg.id, version: pkg.version, installPath: targetDir, verification: dryRun.verification, auditReport: dryRun.auditReport, lock };
}

export function rollbackMarketplacePackage({ projectRoot, packageId, targetVersion } = {}) {
  if (!projectRoot) throw new Error("projectRoot is required");
  if (!isValidPackageId(packageId)) return { ok: false, code: "INVALID_PACKAGE", reason: `Invalid packageId: ${String(packageId)}`, packageId };
  const resolvedRoot = path.resolve(projectRoot);
  const lock = readMarketplaceLock(resolvedRoot);
  const entry = Object.hasOwn(lock.packages, packageId) ? lock.packages[packageId] : null;
  if (!entry) return { ok: false, code: "NOT_INSTALLED", reason: `Package "${packageId}" is not installed`, packageId };
  const history = Array.isArray(entry.history) ? [...entry.history] : [];
  if (history.length === 0) return { ok: false, code: "NO_ROLLBACK_VERSION", reason: `Package "${packageId}" has no previous version`, packageId, activeVersion: entry.activeVersion };
  const idx = targetVersion ? history.findIndex((item) => item.version === targetVersion) : history.length - 1;
  if (idx === -1) return { ok: false, code: "VERSION_NOT_FOUND", reason: `Rollback target "${targetVersion}" not found`, packageId, activeVersion: entry.activeVersion };
  const targetRecord = history.splice(idx, 1)[0];
  let installPath;
  try {
    if (typeof targetRecord?.installDir !== "string" || !targetRecord.installDir.trim()) {
      throw new Error("installDir must be a non-empty relative path");
    }
    installPath = assertPathInsideBase(targetRecord.installDir, resolvedRoot, { allowAbsolute: false }).absPath;
    const primaryPackagesRoot = path.join(resolvedRoot, ".equaxis", "marketplace", "packages");
    const legacyPackagesRoot = path.join(resolvedRoot, ".pi", "marketplace", "packages");
    let insidePackages = false;
    for (const pkgRoot of [primaryPackagesRoot, legacyPackagesRoot]) {
      try {
        assertPathInsideBase(installPath, pkgRoot);
        insidePackages = true;
        break;
      } catch {
        // catch-ok: 回滚目标未落在当前 packages 目录时继续检查 legacy 目录
      }
    }
    if (!insidePackages) {
      throw new Error(`installDir must reside inside marketplace packages directory: ${targetRecord.installDir}`);
    }
  } catch (err) {
    return { ok: false, code: "INVALID_PACKAGE", reason: `Unsafe rollback installDir: ${err instanceof Error ? err.message : String(err)}`, packageId, activeVersion: entry.activeVersion };
  }
  if (!fs.existsSync(installPath)) {
    return { ok: false, code: "MISSING_PACKAGE_FILES", reason: `Missing package files: ${targetRecord.installDir}`, packageId, activeVersion: entry.activeVersion };
  }
  const previousVersion = entry.activeVersion;
  lock.updatedAt = new Date().toISOString();
  lock.packages[packageId] = {
    id: entry.id, kind: entry.kind, activeVersion: targetRecord.version,
    installDir: targetRecord.installDir, sha256: targetRecord.sha256,
    keyId: targetRecord.keyId, publisher: targetRecord.publisher,
    installedAt: targetRecord.installedAt, declaredPermissions: targetRecord.declaredPermissions,
    history
  };
  writeMarketplaceLockAtomic(resolvedRoot, lock);
  return { ok: true, code: "OK", packageId, previousVersion, activeVersion: targetRecord.version, lock };
}
