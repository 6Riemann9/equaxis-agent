/**
 * Equaxis `auth.json` 单条服务商凭据状态检查（零内部依赖单一事实源）。
 *
 * 用于在纯 Node CLI、Doctor、Model Slots 等非 Electron 上下文中区分：
 * - 实际可用的明文 / OAuth / 已解密注入环境变量的凭据；
 * - 仅含 Electron `safeStorage` 密文与 `${EQUAXIS_VAULT_KEY_*}` 占位符、在独立 CLI 不可解密的锁定条目。
 */

export const VAULT_STORAGE_TAG = "equaxis-safe-storage";
export const VAULT_ENV_PLACEHOLDER_RE = /^\$\{(EQUAXIS_VAULT_KEY_[A-Z0-9_]+)\}$/;

const OAUTH_FIELDS = new Set(["access", "refresh", "oauthToken"]);
const AUTH_VALUE_FIELDS = ["key", "token", "apiKey", "access", "refresh", "oauthToken"];

/**
 * 判断字符串值是否为 Desktop `safeStorage` 环境变量占位符 `${EQUAXIS_VAULT_KEY_*}`。
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isVaultLockedPlaceholder(value) {
  return typeof value === "string" && VAULT_ENV_PLACEHOLDER_RE.test(value.trim());
}

/**
 * 检查 `auth.json` 中单条服务商凭据条目在当前进程环境下的真实可用状态（不返回任何明文密钥）。
 *
 * @param {unknown} entry
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {{ usable: boolean, locked: boolean, envVar: string | null, kind: "none" | "vault" | "api_key" | "oauth" }}
 */
export function inspectAuthEntry(entry, env = process.env) {
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    if (!trimmed) return { usable: false, locked: false, envVar: null, kind: "none" };
    const placeholder = VAULT_ENV_PLACEHOLDER_RE.exec(trimmed);
    if (placeholder) {
      const envVar = placeholder[1];
      const injected = typeof env?.[envVar] === "string" && env[envVar].trim().length > 0;
      return { usable: injected, locked: !injected, envVar, kind: "vault" };
    }
    return { usable: true, locked: false, envVar: null, kind: "api_key" };
  }

  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return { usable: false, locked: false, envVar: null, kind: "none" };
  }

  if (entry.storage === VAULT_STORAGE_TAG) {
    const declared = typeof entry.key === "string" ? entry.key.trim() : "";
    const placeholder = VAULT_ENV_PLACEHOLDER_RE.exec(declared);
    const envVar = placeholder ? placeholder[1] : null;
    const injected = Boolean(envVar && typeof env?.[envVar] === "string" && env[envVar].trim().length > 0);
    return { usable: injected, locked: !injected, envVar, kind: "vault" };
  }

  let firstLockedEnvVar = null;
  let sawLockedPlaceholder = false;
  for (const field of AUTH_VALUE_FIELDS) {
    const raw = entry[field];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const placeholder = VAULT_ENV_PLACEHOLDER_RE.exec(trimmed);
    if (placeholder) {
      const envVar = placeholder[1];
      if (typeof env?.[envVar] === "string" && env[envVar].trim().length > 0) {
        return { usable: true, locked: false, envVar, kind: "vault" };
      }
      if (!sawLockedPlaceholder) {
        sawLockedPlaceholder = true;
        firstLockedEnvVar = envVar;
      }
      continue;
    }
    return {
      usable: true,
      locked: false,
      envVar: null,
      kind: OAUTH_FIELDS.has(field) ? "oauth" : "api_key"
    };
  }

  if (sawLockedPlaceholder || (typeof entry.encryptedKey === "string" && entry.encryptedKey.trim().length > 0)) {
    return { usable: false, locked: true, envVar: firstLockedEnvVar, kind: "vault" };
  }

  return { usable: false, locked: false, envVar: null, kind: "none" };
}
