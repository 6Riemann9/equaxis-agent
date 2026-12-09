import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { resolvePiAgentDir } from "./settings/shared.js";

export const VAULT_STORAGE_TAG = "equaxis-safe-storage";
const VAULT_ENV_PLACEHOLDER_RE = /^\$\{(EQUAXIS_VAULT_KEY_[A-Z0-9_]+)\}$/;

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface DecodedAuthCredential {
  kind: "api_key" | "oauth" | "none";
  key: string | null;
  encryptedLocked?: boolean;
}

export interface EncryptedAuthEntry {
  type: "api_key";
  key: string;
  storage: typeof VAULT_STORAGE_TAG;
  encryptedKey: string;
}

/**
 * 在 Electron 主进程运行期解析原生 `safeStorage` 句柄；纯 Node 测试或无界面上下文安全返回 `null`。
 */
export function resolveDefaultSafeStorage(): SafeStorageLike | null {
  if (!process.versions?.electron) {
    return null;
  }
  try {
    const req = createRequire(import.meta.url);
    const electronMod = req("electron") as { safeStorage?: SafeStorageLike } | undefined;
    const candidate = electronMod?.safeStorage;
    if (
      candidate &&
      typeof candidate.isEncryptionAvailable === "function" &&
      typeof candidate.encryptString === "function" &&
      typeof candidate.decryptString === "function"
    ) {
      return candidate;
    }
  } catch {
    // catch-ok: 非 Electron 运行时或无原生安全存储能力时按无加密能力回退。
  }
  return null;
}

/**
 * 为指定 Provider 生成确定性、防归一化碰撞的运行时凭据环境变量名，供 pi-coding-agent 在子进程内存中展开。
 */
export function vaultEnvVarNameForProvider(providerId: string): string {
  const raw = String(providerId ?? "").trim();
  const normalized = raw
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  // 追加基于原始 providerId 的 8 位哈希，防止 foo-bar 与 foo_bar 等归一化冲突
  const shortHash = crypto
    .createHash("sha256")
    .update(raw || "provider", "utf8")
    .digest("hex")
    .slice(0, 8)
    .toUpperCase();
  return `EQUAXIS_VAULT_KEY_${normalized || "PROVIDER"}_${shortHash}`;
}

/**
 * 判断指定 provider 在 auth.json 中是否保存为 Vault 加密条目（无需解密即可检测）。
 */
export function isVaultEncryptedProvider(providerId: string, authJsonPath?: string): boolean {
  const cleanId = String(providerId ?? "").trim();
  if (!cleanId) return false;
  const resolvedPath = authJsonPath ?? path.join(resolvePiAgentDir(), "auth.json");
  if (!resolvedPath || !fs.existsSync(resolvedPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(resolvedPath, "utf8").replace(/^\uFEFF/, "")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const entry = (parsed as Record<string, unknown>)[cleanId];
    return Boolean(
      entry &&
        typeof entry === "object" &&
        !Array.isArray(entry) &&
        (entry as Record<string, unknown>).storage === VAULT_STORAGE_TAG
    );
  } catch {
    return false;
  }
}

/**
 * 将明文 API Key 使用 Electron safeStorage (DPAPI / Keychain / libsecret) 加密编码为兼容 `auth.json` 条目。
 * `key` 字段保存 `${EQUAXIS_VAULT_KEY_<ID>}` 占位符以便 Pi `ReadOnlyAuthStorage` 在子进程内存按环境变量解析，磁盘无任何明文。
 */
export function encodeEncryptedApiKeyEntry(
  providerId: string,
  plainKey: string,
  safeStorage: SafeStorageLike
): EncryptedAuthEntry {
  if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== "function" || !safeStorage.isEncryptionAvailable()) {
    throw new Error("SafeStorage encryption is unavailable");
  }
  const trimmed = String(plainKey ?? "").trim();
  if (!trimmed) {
    throw new Error("Cannot encrypt empty API key");
  }
  const envVarName = vaultEnvVarNameForProvider(providerId);
  const cipherBuf = safeStorage.encryptString(trimmed);
  return {
    type: "api_key",
    key: `\${${envVarName}}`,
    storage: VAULT_STORAGE_TAG,
    encryptedKey: cipherBuf.toString("base64")
  };
}

/**
 * 解码 `auth.json` 单条服务商凭据（兼容 `equaxis-safe-storage` 密文、历史明文与 OAuth）。
 */
export function decodeAuthEntryApiKey(
  entry: unknown,
  safeStorage?: SafeStorageLike | null
): DecodedAuthCredential {
  if (typeof entry === "string") {
    const val = entry.trim();
    if (!val || VAULT_ENV_PLACEHOLDER_RE.test(val)) {
      return { kind: "none", key: null };
    }
    return { kind: "api_key", key: val };
  }

  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return { kind: "none", key: null };
  }

  const rec = entry as Record<string, unknown>;
  if (rec.storage === VAULT_STORAGE_TAG) {
    const cipherB64 = typeof rec.encryptedKey === "string" ? rec.encryptedKey.trim() : "";
    if (cipherB64 && safeStorage && safeStorage.isEncryptionAvailable()) {
      try {
        const plain = safeStorage.decryptString(Buffer.from(cipherB64, "base64")).trim();
        if (plain) {
          return { kind: "api_key", key: plain };
        }
      } catch {
        // catch-ok: 跨设备复制或损坏密文无法解密时阻断并标记锁定状态，严禁穿透回退明文字段。
      }
    }
    return { kind: "api_key", key: null, encryptedLocked: true };
  }

  const rawVal =
    typeof rec.key === "string" && rec.key.trim()
      ? rec.key.trim()
      : typeof rec.token === "string" && rec.token.trim()
        ? rec.token.trim()
        : "";
  if (rawVal && !VAULT_ENV_PLACEHOLDER_RE.test(rawVal)) {
    return { kind: "api_key", key: rawVal };
  }

  if (rec.type === "oauth" || rec.access) {
    return { kind: "oauth", key: null };
  }
  return { kind: "none", key: null };
}

/**
 * 在内存中解密 `auth.json` 中的 Vault 凭据并生成子进程环境变量字典（支持按 provider 白名单裁剪，绝不落盘）。
 */
export function buildDecryptedVaultEnv(
  authJsonPath?: string,
  safeStorage?: SafeStorageLike | null,
  options?: { allowedProviders?: Iterable<string> }
): Record<string, string> {
  const vault = safeStorage !== undefined ? safeStorage : resolveDefaultSafeStorage();
  if (!vault || !vault.isEncryptionAvailable()) {
    return {};
  }
  const resolvedPath =
    authJsonPath ?? path.join(resolvePiAgentDir(), "auth.json");
  if (!resolvedPath || !fs.existsSync(resolvedPath)) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(resolvedPath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    // catch-ok: 凭据文件尚未初始化或损坏时不向子进程注入任何占位凭据。
    return {};
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }

  let allowSet: Set<string> | null = null;
  if (options?.allowedProviders !== undefined) {
    allowSet = new Set<string>();
    for (const item of options.allowedProviders) {
      const clean = String(item ?? "").trim();
      if (clean) {
        allowSet.add(clean);
        allowSet.add(clean.toLowerCase());
      }
    }
  }

  const envMap: Record<string, string> = {};
  for (const [providerId, entry] of Object.entries(parsed)) {
    if (allowSet && !allowSet.has(providerId) && !allowSet.has(providerId.toLowerCase())) {
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    if (rec.storage !== VAULT_STORAGE_TAG) continue;
    const decoded = decodeAuthEntryApiKey(rec, vault);
    if (decoded.kind === "api_key" && decoded.key) {
      const declaredKey = typeof rec.key === "string" ? rec.key.trim() : "";
      const placeholderMatch = VAULT_ENV_PLACEHOLDER_RE.exec(declaredKey);
      // 优先采用条目已声明的合法环境变量占位符，兼容升级前的既有 auth.json
      const envVarName = placeholderMatch ? placeholderMatch[1] : vaultEnvVarNameForProvider(providerId);
      envMap[envVarName] = decoded.key;
    }
  }
  return envMap;
}

/**
 * Windows 下使用 `icacls` 移除继承并重置为仅当前用户与 SYSTEM 完全控制权限（优先使用 SID）；非 Windows 平台安全跳过。
 */
export function tightenWindowsAclBestEffort(
  targetPath: string,
  options: {
    platform?: NodeJS.Platform;
    spawnSyncImpl?: typeof spawnSync;
    username?: string;
    userSid?: string;
  } = {}
): { ok: boolean; skipped?: boolean } {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32" || !targetPath) {
    return { ok: false, skipped: true };
  }
  const execFn = options.spawnSyncImpl ?? spawnSync;

  let resolvedSid = typeof options.userSid === "string" ? options.userSid.trim() : "";
  const explicitUser = typeof options.username === "string" ? options.username.trim() : "";
  if (!resolvedSid && !explicitUser) {
    try {
      const whoamiRes = execFn("whoami", ["/user", "/fo", "csv", "/nh"], {
        encoding: "utf8",
        windowsHide: true,
        shell: false
      });
      if (whoamiRes?.status === 0 && typeof whoamiRes.stdout === "string") {
        const sidMatch = whoamiRes.stdout.match(/S-1-\d+(?:-\d+)+/);
        if (sidMatch) resolvedSid = sidMatch[0];
      }
    } catch {
      // catch-ok: whoami 不可用时继续尝试 os.userInfo().username 回退
    }
  }

  let principal = resolvedSid ? `*${resolvedSid}` : explicitUser;
  if (!principal) {
    try {
      principal = os.userInfo().username.trim();
    } catch {
      // catch-ok: 无系统用户信息上下文（如精简容器）时安全跳过 ACL 调整。
      return { ok: false, skipped: true };
    }
  }
  if (!principal) {
    return { ok: false, skipped: true };
  }

  try {
    const res = execFn(
      "icacls",
      [targetPath, "/inheritance:r", "/grant:r", `${principal}:(F)`, "*S-1-5-18:(F)"],
      {
        encoding: "utf8",
        windowsHide: true,
        shell: false
      }
    );
    return { ok: res.status === 0 };
  } catch {
    // catch-ok: 非 NTFS 挂载卷或权限受限环境忽略 icacls 失败。
    return { ok: false };
  }
}
