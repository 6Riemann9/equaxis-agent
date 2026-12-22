import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import {
  NON_SECRET_TOKEN_COUNT_KEY_RE,
  SENSITIVE_KEY_RE,
  STRUCTURAL_METADATA_KEYS,
  containsSecretInValue,
  redactSecretText
} from "#protocol/secrets";
import { requestJson } from "./hub-daemon/http-utils.mjs";
import { atomicWriteText } from "./hub-daemon/security-utils.mjs";
import { createPinnedFetch, readResponseText } from "./web-crawler/pinned-fetch.mjs";
import { isBlockedIpAddress, resolveAndPinUrl } from "./web-crawler/ssrf.mjs";

const execFileAsync = promisify(execFile);

export const SYNC_VAULT_FORMAT = "equaxis-sync-vault";
export const SYNC_VAULT_VERSION = 1;
export const DEFAULT_SYNC_KDF = "scrypt";
export const DEFAULT_MAX_SYNC_BUNDLE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_SCRYPT_PARAMS = Object.freeze({ N: 16384, r: 8, p: 1 });
export const DEFAULT_PBKDF2_PARAMS = Object.freeze({ iterations: 210_000, digest: "sha256" });

const EXTRA_SENSITIVE_KEY_RE =
  /^(?:auth|oauth|bearer|passphrase|credentials?|signing[-_]?key|encryption[-_]?key|master[-_]?key|access[-_]?key|secret[-_]?key|auth[-_]?(?:data|config|header|headers|info|json|key|secret|state|token|uri|url))$/i;
const EQ_TOKEN_RE = /\beqc1_[A-Za-z0-9_-]{8,}\b/g;
const AUTH_KV_RE = /\b(auth|authorization)(['"]?\s*[:=]\s*)(['"]?)(?:(?:Basic|Bearer)\s+)?([^\s'",;}]{4,})\3/gi;
const BLOCKED_SYNC_HOST_RE =
  /^(?:localhost|localhost\.localdomain|ip6-localhost|ip6-loopback|metadata|metadata\.google\.internal|metadata\.goog|metadata\.tencentyun\.com|instance-data)$|\.(?:localhost|local|localdomain|internal|home\.arpa)$/i;

const isPlainObject = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));

function isSensitiveSyncKey(key) {
  if (!key || STRUCTURAL_METADATA_KEYS.has(key) || NON_SECRET_TOKEN_COUNT_KEY_RE.test(key)) return false;
  return SENSITIVE_KEY_RE.test(key) || EXTRA_SENSITIVE_KEY_RE.test(key);
}

function scrubSyncString(raw, structuralKey = false) {
  let out = redactSecretText(String(raw ?? ""), { mode: "full", structuralKey }).replace(EQ_TOKEN_RE, "[REDACTED]");
  if (!structuralKey) {
    out = out.replace(AUTH_KV_RE, (m, k, sep, q, val) => (String(val).includes("[REDACTED") ? m : `${k}${sep}${q}[REDACTED]${q}`));
  }
  return out;
}

/**
 * 深度脱敏同步载荷：经 `#protocol/secrets` 递归清除凭据文本，并严格剥离 `apiKey`/`token`/`secret`/`auth` 等敏感键。
 */
export function sanitizeSyncValue(value, depth = 0, structuralKey = false, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (depth > 16) return undefined;
  if (typeof value === "string") return scrubSyncString(value, structuralKey);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (typeof value !== "object") return scrubSyncString(String(value), false);
  if (seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.slice(0, 500).map((item) => sanitizeSyncValue(item, depth + 1, false, seen)).filter((x) => x !== undefined);
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (isSensitiveSyncKey(k) || v === undefined) continue;
      const cleaned = sanitizeSyncValue(v, depth + 1, STRUCTURAL_METADATA_KEYS.has(k), seen);
      if (cleaned !== undefined) out[k] = cleaned;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function sanitizeSyncBundlePayload(rawPayload) {
  if (!isPlainObject(rawPayload)) throw new Error("Sync payload must be a JSON object");
  const clean = sanitizeSyncValue(rawPayload);
  const rawSummaries = Array.isArray(clean.sessionSummaries)
    ? clean.sessionSummaries
    : Array.isArray(clean.sessions)
      ? clean.sessions
      : [];
  const bundle = {
    schemaVersion: 1,
    exportedAt: typeof clean.exportedAt === "string" && clean.exportedAt ? clean.exportedAt : new Date().toISOString(),
    ...(isPlainObject(clean.sourceDevice) ? { sourceDevice: clean.sourceDevice } : {}),
    ...(isPlainObject(clean.settings) ? { settings: clean.settings } : {}),
    ...(isPlainObject(clean.preferences) ? { preferences: clean.preferences } : {}),
    ...(clean.shortcuts && typeof clean.shortcuts === "object" ? { shortcuts: clean.shortcuts } : {}),
    ...(clean.commands && typeof clean.commands === "object" ? { commands: clean.commands } : {}),
    ...(isPlainObject(clean.metadata) ? { metadata: clean.metadata } : {}),
    sessionSummaries: rawSummaries.filter((item) => isPlainObject(item)).slice(0, 500)
  };
  if (containsSecretInValue(bundle)) throw new Error("Sync payload failed fail-closed secret verification after sanitization");
  return bundle;
}

function normalizeKdfConfig(kdfRaw, opts = {}) {
  const kdf = String(kdfRaw ?? DEFAULT_SYNC_KDF).toLowerCase();
  if (kdf === "scrypt") {
    const N = Number(opts.N ?? DEFAULT_SCRYPT_PARAMS.N);
    const r = Number(opts.r ?? DEFAULT_SCRYPT_PARAMS.r);
    const p = Number(opts.p ?? DEFAULT_SCRYPT_PARAMS.p);
    if (!Number.isInteger(N) || N < 1024 || N > 1048576 || (N & (N - 1)) !== 0) throw new Error(`Invalid scrypt cost N: ${N}`);
    if (!Number.isInteger(r) || r < 1 || r > 32 || !Number.isInteger(p) || p < 1 || p > 16) throw new Error("Invalid scrypt r/p parameters");
    if (128 * N * r > 128 * 1024 * 1024) throw new Error("scrypt memory parameters exceed 128 MiB safety cap");
    return { kdf: "scrypt", kdfParams: { N, r, p } };
  }
  if (kdf === "pbkdf2") {
    const iterations = Number(opts.iterations ?? DEFAULT_PBKDF2_PARAMS.iterations);
    const digest = String(opts.digest ?? DEFAULT_PBKDF2_PARAMS.digest).toLowerCase();
    if (!Number.isInteger(iterations) || iterations < 10_000 || iterations > 5_000_000) throw new Error(`Invalid pbkdf2 iterations: ${iterations}`);
    if (digest !== "sha256" && digest !== "sha512") throw new Error(`Unsupported pbkdf2 digest: ${digest}`);
    return { kdf: "pbkdf2", kdfParams: { iterations, digest } };
  }
  throw new Error(`Unsupported KDF "${String(kdfRaw)}" (expected scrypt or pbkdf2)`);
}

function deriveVaultKey(passphrase, { kdf, kdfParams, saltBuf }) {
  if (typeof passphrase !== "string" || passphrase.length === 0) throw new Error("Passphrase must be a non-empty string");
  const passBuf = Buffer.from(passphrase, "utf8");
  if (kdf === "scrypt") {
    const maxmem = Math.max(64 * 1024 * 1024, 128 * kdfParams.N * kdfParams.r * 2);
    return crypto.scryptSync(passBuf, saltBuf, 32, { ...kdfParams, maxmem });
  }
  return crypto.pbkdf2Sync(passBuf, saltBuf, kdfParams.iterations, 32, kdfParams.digest);
}

const buildVaultAad = ({ format, version, aadVersion, cipher, kdf, kdfParams, salt, iv }) =>
  Buffer.from(JSON.stringify({ format, version, aadVersion, cipher, kdf, kdfParams, salt, iv }), "utf8");

function decodeBase64Field(value, name, expectedLen = null, minLen = 1) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`Invalid sync envelope field: ${name}`);
  const buf = Buffer.from(value, "base64");
  if (expectedLen !== null && buf.length !== expectedLen) {
    throw new Error(`Invalid ${name} length (expected ${expectedLen} bytes, got ${buf.length})`);
  }
  if (buf.length < minLen) throw new Error(`Invalid ${name} length`);
  return buf;
}

export const isEncryptedSyncEnvelope = (value) =>
  Boolean(isPlainObject(value) && value.format === SYNC_VAULT_FORMAT && typeof value.ciphertext === "string");

/**
 * 校验加密同步信封格式与密码学参数，并在密文外层确认不存在明文凭据。
 */
export function validateEncryptedSyncEnvelope(rawEnvelope) {
  let env = Buffer.isBuffer(rawEnvelope) ? rawEnvelope.toString("utf8") : rawEnvelope;
  if (typeof env === "string") {
    try { env = JSON.parse(env); } catch { throw new Error("Encrypted sync bundle is not valid JSON"); }
  }
  if (!isPlainObject(env)) throw new Error("Encrypted sync bundle must be a JSON object");
  if (env.format !== SYNC_VAULT_FORMAT || env.version !== SYNC_VAULT_VERSION) {
    throw new Error(`Unsupported sync bundle format/version: ${String(env.format)}@${String(env.version)}`);
  }
  if (env.aadVersion !== undefined && env.aadVersion !== SYNC_VAULT_VERSION) {
    throw new Error(`Unsupported sync bundle aadVersion: ${String(env.aadVersion)}`);
  }
  if (env.cipher !== "aes-256-gcm") throw new Error(`Unsupported sync bundle cipher: ${String(env.cipher)}`);
  const { kdf, kdfParams } = normalizeKdfConfig(env.kdf, env.kdfParams ?? {});
  const saltBuf = decodeBase64Field(env.salt, "salt", null, 16);
  const ivBuf = decodeBase64Field(env.iv, "iv", 12, 12);
  const tagBuf = decodeBase64Field(env.tag, "tag", 16, 16);
  const ciphertextBuf = decodeBase64Field(env.ciphertext, "ciphertext", null, 1);
  if (containsSecretInValue(env)) throw new Error("Encrypted sync envelope unexpectedly contains plaintext secret patterns");
  return { env: { ...env, kdf, kdfParams, aadVersion: env.aadVersion ?? SYNC_VAULT_VERSION }, saltBuf, ivBuf, tagBuf, ciphertextBuf };
}

/**
 * 将设置、快捷指令与会话摘要深度脱敏后打包为端到端加密同步信封（scrypt/pbkdf2 + AES-256-GCM + AAD 版本绑定）。
 */
export function packEncryptedSyncBundle(payload, options = {}) {
  const sanitized = sanitizeSyncBundlePayload(payload);
  const { kdf, kdfParams } = normalizeKdfConfig(options.kdf, options.kdfParams ?? options);
  const saltBuf = crypto.randomBytes(16);
  const ivBuf = crypto.randomBytes(12);
  const header = {
    format: SYNC_VAULT_FORMAT,
    version: SYNC_VAULT_VERSION,
    aadVersion: SYNC_VAULT_VERSION,
    cipher: "aes-256-gcm",
    kdf,
    kdfParams,
    salt: saltBuf.toString("base64"),
    iv: ivBuf.toString("base64")
  };
  const key = deriveVaultKey(options.passphrase, { kdf, kdfParams, saltBuf });
  try {
    const cipher = crypto.createCipheriv("aes-256-gcm", key, ivBuf);
    cipher.setAAD(buildVaultAad(header));
    const ciphertext = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(sanitized), "utf8")), cipher.final()]).toString("base64");
    const tag = cipher.getAuthTag().toString("base64");
    return {
      ...header,
      bundleId: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      ...(typeof options.deviceId === "string" && options.deviceId.trim() ? { deviceId: scrubSyncString(options.deviceId.trim()).slice(0, 128) } : {}),
      tag,
      ciphertext
    };
  } finally {
    key.fill(0);
  }
}

/**
 * 校验 AAD 版本绑定与 GCM 认证标签并解密同步信封；口令错误或密文篡改立即 fail-closed 抛错。
 */
export function unpackEncryptedSyncBundle(encryptedInput, options = {}) {
  const { env, saltBuf, ivBuf, tagBuf, ciphertextBuf } = validateEncryptedSyncEnvelope(encryptedInput);
  const key = deriveVaultKey(options.passphrase, { kdf: env.kdf, kdfParams: env.kdfParams, saltBuf });
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, ivBuf);
    decipher.setAAD(buildVaultAad(env));
    decipher.setAuthTag(tagBuf);
    let plainBuf;
    try {
      plainBuf = Buffer.concat([decipher.update(ciphertextBuf), decipher.final()]);
    } catch {
      const err = new Error("Failed to decrypt sync bundle: invalid passphrase or tampered ciphertext");
      err.code = "ESYNCDECRYPT";
      throw err;
    }
    return sanitizeSyncBundlePayload(JSON.parse(plainBuf.toString("utf8")));
  } finally {
    key.fill(0);
  }
}

function mergePreservingLocalSecrets(existing, incoming) {
  if (!isPlainObject(incoming)) return incoming;
  const base = isPlainObject(existing) ? { ...existing } : {};
  for (const [k, v] of Object.entries(incoming)) {
    if (isSensitiveSyncKey(k)) continue;
    base[k] = isPlainObject(v) && isPlainObject(base[k]) ? mergePreservingLocalSecrets(base[k], v) : v;
  }
  return base;
}

function atomicWriteJsonSecure(filePath, value, mode = 0o600) {
  const resolved = path.resolve(filePath);
  if (fs.existsSync(resolved) && fs.lstatSync(resolved).isSymbolicLink()) {
    throw new Error(`Refusing symlink sync target path: ${resolved}`);
  }
  atomicWriteText(resolved, `${JSON.stringify(value, null, 2)}\n`, { mode });
}

function readJsonObjSafe(filePath, fallback) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return fallback;
    if (fs.lstatSync(filePath).isSymbolicLink()) throw new Error(`Refusing symlink path: ${filePath}`);
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    if (err?.code === "ENOENT") return fallback;
    throw err;
  }
}

function applyMergedJsonSection(filePath, incoming, extraMerge = null) {
  if (!filePath || !incoming) return incoming;
  let next = mergePreservingLocalSecrets(readJsonObjSafe(filePath, {}), incoming);
  if (extraMerge) next = extraMerge(next);
  atomicWriteJsonSecure(filePath, next);
  return next;
}

function mergeSessionSummaries(existingList, incomingList) {
  const byId = new Map();
  for (const item of Array.isArray(existingList) ? existingList : []) {
    const id = item?.sessionId ?? item?.id;
    if (id) byId.set(String(id), item);
  }
  for (const item of Array.isArray(incomingList) ? incomingList : []) {
    const id = item?.sessionId ?? item?.id;
    if (!id) continue;
    const prev = byId.get(String(id));
    byId.set(String(id), prev ? mergePreservingLocalSecrets(prev, item) : item);
  }
  return [...byId.values()].sort((a, b) => String(b?.updatedAt ?? "").localeCompare(String(a?.updatedAt ?? ""))).slice(0, 500);
}

/**
 * 将已解密（或传入口令现场解密）的同步包安全恢复至目标设备配置、快捷指令与会话摘要，绝不覆盖本地既有凭据。
 */
export async function applySyncBundleToTarget(bundleOrEnvelope, target = {}) {
  const bundle = isEncryptedSyncEnvelope(bundleOrEnvelope)
    ? unpackEncryptedSyncBundle(bundleOrEnvelope, { passphrase: target.passphrase })
    : sanitizeSyncBundlePayload(bundleOrEnvelope);
  if (typeof target.apply === "function") return await target.apply(bundle);

  const targetDir = target.targetDir ? path.resolve(target.targetDir) : null;
  const settingsPath = target.settingsPath ?? target.configPath ?? (targetDir ? path.join(targetDir, "settings.json") : null);
  const preferencesPath = target.preferencesPath ?? (targetDir && bundle.preferences ? path.join(targetDir, "preferences.json") : null);
  const shortcutsPath = target.shortcutsPath ?? (targetDir && bundle.shortcuts ? path.join(targetDir, "shortcuts.json") : null);
  const summariesPath = target.sessionSummariesPath ?? (targetDir ? path.join(targetDir, "session-summaries.json") : null);
  const filesWritten = [];

  const nextSettings = bundle.settings
    ? applyMergedJsonSection(settingsPath, bundle.settings, (merged) =>
        bundle.shortcuts && isPlainObject(merged) ? { ...merged, shortcuts: mergePreservingLocalSecrets(merged.shortcuts, bundle.shortcuts) } : merged
      )
    : undefined;
  if (settingsPath && bundle.settings) filesWritten.push(settingsPath);

  const nextPreferences = bundle.preferences ? applyMergedJsonSection(preferencesPath, bundle.preferences) : undefined;
  if (preferencesPath && bundle.preferences) filesWritten.push(preferencesPath);

  const nextShortcuts = bundle.shortcuts ? applyMergedJsonSection(shortcutsPath, bundle.shortcuts) : undefined;
  if (shortcutsPath && bundle.shortcuts) filesWritten.push(shortcutsPath);

  let nextSummaries = bundle.sessionSummaries;
  if (summariesPath && Array.isArray(bundle.sessionSummaries)) {
    nextSummaries = mergeSessionSummaries(readJsonObjSafe(summariesPath, []), bundle.sessionSummaries);
    atomicWriteJsonSecure(summariesPath, nextSummaries);
    filesWritten.push(summariesPath);
  }

  return {
    ok: true,
    appliedAt: new Date().toISOString(),
    settingsApplied: Boolean(bundle.settings),
    preferencesApplied: Boolean(bundle.preferences),
    shortcutsApplied: Boolean(bundle.shortcuts),
    sessionSummaryCount: Array.isArray(nextSummaries) ? nextSummaries.length : 0,
    filesWritten,
    restored: { ...bundle, ...(nextSettings ? { settings: nextSettings } : {}), ...(nextPreferences ? { preferences: nextPreferences } : {}), ...(nextShortcuts ? { shortcuts: nextShortcuts } : {}), sessionSummaries: nextSummaries }
  };
}

function resolvePushEnvelope(bundleOrPayload, opts = {}) {
  if (isEncryptedSyncEnvelope(bundleOrPayload)) return validateEncryptedSyncEnvelope(bundleOrPayload).env;
  if (typeof opts.passphrase === "string" && opts.passphrase.length > 0) return packEncryptedSyncBundle(bundleOrPayload, opts);
  throw new Error("Sync targets only accept encrypted equaxis-sync-vault envelopes (or provide passphrase to pack)");
}

async function runGitCmd(execImpl, args, cwd) {
  const runner = execImpl ?? (async (cmd, argv, opts) => execFileAsync(cmd, argv, opts));
  const res = await runner("git", args, { cwd, encoding: "utf8", windowsHide: true, shell: false, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  return { stdout: String(res?.stdout ?? ""), stderr: String(res?.stderr ?? "") };
}

/**
 * 创建基于 Git 仓库的端到端加密同步目标端（仅提交与拉取密文信封，绝不写入明文凭据）。
 */
export function createGitRepoSyncTarget(options = {}) {
  const repoDir = path.resolve(String(options.repoDir ?? ""));
  if (!options.repoDir || !fs.existsSync(repoDir)) throw new Error(`Git repoDir does not exist: ${repoDir}`);
  const rel = String(options.bundleRelPath ?? "equaxis-sync-vault.enc.json").replace(/\\/g, "/").trim();
  if (!rel || rel.includes("\0") || path.isAbsolute(rel) || rel.split("/").some((s) => s === ".." || s === ".git")) {
    throw new Error(`Unsafe bundleRelPath: ${options.bundleRelPath}`);
  }
  const abs = path.resolve(repoDir, rel);
  const relCheck = path.relative(repoDir, abs);
  if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) throw new Error(`bundleRelPath escapes repoDir: ${rel}`);

  const remote = typeof options.remote === "string" ? options.remote.trim() : "";
  const branch = typeof options.branch === "string" ? options.branch.trim() : "";
  if (remote && (remote.startsWith("-") || /\s/.test(remote))) throw new Error(`Invalid git remote: ${remote}`);
  if (branch && (branch.startsWith("-") || /[\s~^:?*[\]\\]|\.\./.test(branch))) throw new Error(`Invalid git branch: ${branch}`);
  const authorName = String(options.authorName ?? "Equaxis Sync");
  const authorEmail = String(options.authorEmail ?? "sync@equaxis.local");
  const commitMessage = String(options.commitMessage ?? "chore(sync): update encrypted equaxis sync vault");

  return {
    kind: "git",
    repoDir,
    bundlePath: abs,
    async push(bundleOrPayload, pushOpts = {}) {
      const envelope = resolvePushEnvelope(bundleOrPayload, pushOpts);
      atomicWriteJsonSecure(abs, envelope);
      await runGitCmd(options.execImpl, ["add", "--", rel], repoDir);
      const st = await runGitCmd(options.execImpl, ["status", "--porcelain", "--", rel], repoDir);
      let committed = false;
      let commitSha = null;
      if (st.stdout.trim()) {
        await runGitCmd(options.execImpl, ["-c", `user.name=${authorName}`, "-c", `user.email=${authorEmail}`, "commit", "-m", commitMessage, "--", rel], repoDir);
        committed = true;
        commitSha = (await runGitCmd(options.execImpl, ["rev-parse", "HEAD"], repoDir)).stdout.trim();
      }
      let pushed = false;
      if (remote && pushOpts.pushToRemote !== false) {
        await runGitCmd(options.execImpl, ["push", remote, branch ? `HEAD:${branch}` : "HEAD"], repoDir);
        pushed = true;
      }
      return { ok: true, kind: "git", committed, pushed, commitSha, path: rel };
    },
    async pull() {
      if (remote) {
        try {
          await runGitCmd(options.execImpl, branch ? ["pull", "--ff-only", remote, branch] : ["pull", "--ff-only", remote], repoDir);
        } catch (err) {
          const msg = String(err?.stderr ?? err?.message ?? "");
          if (!/couldn't find remote ref|no tracking information|does not appear to be a git repository/i.test(msg)) throw err;
        }
      }
      const parsed = readJsonObjSafe(abs, null);
      return parsed ? validateEncryptedSyncEnvelope(parsed).env : null;
    }
  };
}

function validateS3UrlStatic(rawUrl) {
  const parsed = new URL(String(rawUrl));
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error(`SSRF blocked: unsupported protocol ${parsed.protocol}`);
  if (parsed.username || parsed.password) throw new Error("SSRF blocked: URL must not contain embedded credentials");
  const host = parsed.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase().replace(/\.+$/, "");
  if (!host || host.includes("%") || BLOCKED_SYNC_HOST_RE.test(host)) {
    throw new Error(`SSRF blocked: forbidden local/metadata hostname "${parsed.hostname}"`);
  }
  if (net.isIP(host) || /^(?:0x[0-9a-f]+|0[0-7]+|\d+)(?:\.(?:0x[0-9a-f]+|0[0-7]+|\d+)){0,3}$/i.test(host)) {
    if (isBlockedIpAddress(host)) throw new Error(`SSRF blocked: private or reserved address "${host}"`);
  }
  return parsed;
}

/**
 * 创建 S3 兼容对象存储同步目标端（支持注入 `fetch`，执行严格 SSRF URL/IP/DNS 与重定向防护）。
 */
export function createS3CompatibleSyncTarget(options = {}) {
  const customFetch = options.fetch ?? options.fetchImpl;
  const maxBytes = Number.isInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : DEFAULT_MAX_SYNC_BUNDLE_BYTES;
  const fetchFn = customFetch ?? createPinnedFetch({
    resolveHost: options.resolveHost,
    httpRequest: options.httpRequest,
    httpsRequest: options.httpsRequest,
    allowTunFakeIp: options.allowTunFakeIp,
    maxResponseBytes: maxBytes + 1,
    maxRedirects: 0
  });
  if (typeof fetchFn !== "function") throw new Error("fetch implementation is required for S3 sync target");
  const baseRaw = String(options.url ?? options.endpoint ?? "").trim();
  if (!baseRaw) throw new Error("S3 sync target requires url or endpoint");
  const objectUrl = validateS3UrlStatic(baseRaw);
  const bucket = typeof options.bucket === "string" ? options.bucket.trim().replace(/^\/+|\/+$/g, "") : "";
  const rawKey = String(options.key ?? options.objectKey ?? "equaxis-sync-vault.enc.json").replace(/^\/+/, "");
  if (rawKey.includes("..") || rawKey.includes("\0")) throw new Error(`Unsafe S3 object key: ${rawKey}`);
  if (bucket) {
    objectUrl.pathname = `${objectUrl.pathname.replace(/\/+$/, "")}/${encodeURIComponent(bucket)}/${rawKey.split("/").map(encodeURIComponent).join("/")}`;
  }
  validateS3UrlStatic(objectUrl.href);

  const baseHeaders = isPlainObject(options.headers) ? { ...options.headers } : {};
  const resolveAndCheckSsrf = async () => {
    validateS3UrlStatic(objectUrl.href);
    if (!customFetch || typeof options.resolveHost === "function") await resolveAndPinUrl(objectUrl, { resolveHost: options.resolveHost, allowTunFakeIp: options.allowTunFakeIp });
  };
  const assertNoRedirectResponse = async (res) => {
    if (res.redirected || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel?.();
      throw new Error(`SSRF blocked: redirect status ${res.status}`);
    }
    if (res.url && res.url !== objectUrl.href) {
      validateS3UrlStatic(res.url);
    }
  };

  return {
    kind: "s3",
    url: objectUrl.href,
    async push(bundleOrPayload, pushOpts = {}) {
      await resolveAndCheckSsrf();
      const body = JSON.stringify(resolvePushEnvelope(bundleOrPayload, pushOpts));
      const bodyBytes = Buffer.byteLength(body, "utf8");
      if (bodyBytes > maxBytes) throw new Error(`S3 sync bundle exceeds maxBytes (${maxBytes})`);
      const res = await fetchFn(objectUrl.href, {
        method: "PUT", redirect: "error", headers: { ...baseHeaders, "Content-Type": "application/json" }, body
      });
      await assertNoRedirectResponse(res);
      if (!res.ok) throw new Error(`S3 PUT failed with HTTP ${res.status}`);
      return { ok: true, kind: "s3", status: res.status, url: objectUrl.href, bytes: bodyBytes };
    },
    async pull() {
      await resolveAndCheckSsrf();
      const res = await fetchFn(objectUrl.href, { method: "GET", redirect: "error", headers: { ...baseHeaders, Accept: "application/json" } });
      await assertNoRedirectResponse(res);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`S3 GET failed with HTTP ${res.status}`);
      const declared = Number(res.headers?.get?.("content-length") ?? 0);
      if (declared > maxBytes) {
        await res.body?.cancel?.();
        throw new Error(`S3 sync bundle exceeds maxBytes (${maxBytes})`);
      }
      const { text, truncated } = await readResponseText(res, maxBytes);
      if (truncated || Buffer.byteLength(text, "utf8") > maxBytes) {
        throw new Error(`S3 sync bundle exceeds maxBytes (${maxBytes})`);
      }
      return validateEncryptedSyncEnvelope(text).env;
    }
  };
}

/**
 * 创建基于 Hub Daemon (`/sync/bundle`) 的同步目标端。
 */
export function createHubDaemonSyncTarget(options = {}) {
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 5000;
  const resolveConnection = () => {
    const explicitToken = typeof options.token === "string" ? options.token.trim() : "";
    const stateDir = options.stateDir ? path.resolve(String(options.stateDir)) : "";
    const readToken = () => explicitToken || (stateDir ? fs.readFileSync(path.join(stateDir, "hub.token"), "utf8").trim() : "");
    if (options.baseUrl) {
      const u = new URL(String(options.baseUrl));
      const token = readToken();
      if (!token) throw new Error("Hub sync target requires token");
      return { host: u.hostname.replace(/^\[(.*)\]$/, "$1"), port: Number(u.port || (u.protocol === "https:" ? 443 : 80)), token };
    }
    if (options.host && options.port) {
      const token = readToken();
      if (!token) throw new Error("Hub sync target requires token");
      return { host: options.host, port: Number(options.port), token };
    }
    if (!stateDir) throw new Error("Hub sync target requires stateDir or baseUrl/host+port");
    const st = readJsonObjSafe(path.join(stateDir, "hub.state.json"), null);
    const token = readToken();
    if (!st?.port || !token) throw new Error(`Hub daemon is not running or missing token in ${stateDir}`);
    return { host: st.host === "0.0.0.0" || st.host === "::" ? "127.0.0.1" : (st.host || "127.0.0.1"), port: Number(st.port), token };
  };

  return {
    kind: "hub-daemon",
    async push(bundleOrPayload, pushOpts = {}) {
      const envelope = resolvePushEnvelope(bundleOrPayload, pushOpts);
      const { host, port, token } = resolveConnection();
      const res = await requestJson({ host, port, method: "PUT", reqPath: "/sync/bundle", token, body: { bundle: envelope }, timeoutMs });
      if (res.status < 200 || res.status >= 300 || !res.json?.ok) {
        throw new Error(res.json?.error || `Hub PUT /sync/bundle failed with HTTP ${res.status}`);
      }
      return { ok: true, kind: "hub-daemon", ...res.json };
    },
    async pull() {
      const { host, port, token } = resolveConnection();
      const res = await requestJson({ host, port, method: "GET", reqPath: "/sync/bundle", token, timeoutMs });
      if (res.status === 404) return null;
      if (res.status < 200 || res.status >= 300 || !res.json?.ok) {
        throw new Error(res.json?.error || `Hub GET /sync/bundle failed with HTTP ${res.status}`);
      }
      return res.json.exists && res.json.bundle ? validateEncryptedSyncEnvelope(res.json.bundle).env : null;
    }
  };
}

/** Hub Daemon `GET /sync/bundle` 落盘读取辅助。 */
export function readHubSyncBundle(syncBundleFile) {
  const record = readJsonObjSafe(syncBundleFile, null);
  if (!record?.bundle) return { ok: true, exists: false, bundle: null };
  return { ok: true, exists: true, bundle: validateEncryptedSyncEnvelope(record.bundle).env, updatedAt: record.updatedAt ?? null, bytes: record.bytes ?? null };
}

/** Hub Daemon `PUT /sync/bundle` 校验、大小上限检查与原子落盘辅助。 */
export function writeHubSyncBundle(syncBundleFile, rawBody, { maxBytes = DEFAULT_MAX_SYNC_BUNDLE_BYTES, storage, token = "" } = {}) {
  const candidate = isPlainObject(rawBody) && isPlainObject(rawBody.bundle) ? rawBody.bundle : rawBody;
  let validated;
  try {
    validated = validateEncryptedSyncEnvelope(candidate).env;
  } catch (err) {
    const wrapped = new Error(err instanceof Error ? err.message : String(err));
    wrapped.statusCode = 400;
    wrapped.code = "INVALID_SYNC_BUNDLE";
    throw wrapped;
  }
  const updatedAt = new Date().toISOString();
  const payload = { version: 1, updatedAt, bundle: validated };
  const bytes = Buffer.byteLength(`${JSON.stringify(payload, null, 2)}\n`, "utf8");
  if (bytes > maxBytes) {
    const err = new Error(`Sync bundle exceeds maximum allowed size (${maxBytes} bytes)`);
    err.statusCode = 413;
    err.code = "PAYLOAD_TOO_LARGE";
    throw err;
  }
  atomicWriteJsonSecure(syncBundleFile, { ...payload, bytes }, 0o600);
  storage?.appendLog?.("info", "sync_bundle_updated", { bundleId: validated.bundleId ?? null, bytes }, token);
  return { ok: true, stored: true, bundleId: validated.bundleId ?? null, updatedAt, bytes };
}
