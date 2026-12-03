/**
 * 复用 `#protocol/secrets` 的统一明文凭据检测与脱敏规范，避免多处规则漂移。
 */
export {
  HIGH_CONFIDENCE_SECRET_RULES,
  KV_SECRET_RULE,
  NON_SECRET_TOKEN_COUNT_KEY_RE,
  SENSITIVE_KEY_RE,
  STRUCTURAL_METADATA_KEYS,
  containsSecretInValue,
  containsSecretText,
  redactSecretText
} from "#protocol/secrets";
