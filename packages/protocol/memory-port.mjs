export const MEMORY_PORT_VERSION = 1;

/**
 * Anthropic 记忆分类闭集（用户画像 / 反馈规范 / 项目上下文 / 外部引用）。
 */
export const MEMORY_TYPES = Object.freeze(["user", "feedback", "project", "reference"]);

/**
 * Anthropic memory_20250818 文件式记忆工具的 6 个标准命令。
 */
export const MEMORY_COMMANDS = Object.freeze([
  "view",
  "create",
  "str_replace",
  "insert",
  "delete",
  "rename"
]);

/**
 * 记忆系统硬边界：MEMORY.md 双重截断上限、扫描上限、按需召回上限与单文件上限。
 */
export const MEMORY_LIMITS = Object.freeze({
  // Optional note frontmatter: relatedFiles (JSON), anchorCommit (hex), rationale (one line).
  MAX_RELATED_FILES: 16,
  MAX_RATIONALE_CHARS: 240,
  MAX_INDEX_LINES: 200,
  MAX_INDEX_BYTES: 25 * 1024,
  MAX_MEMORY_FILES: 200,
  FRONTMATTER_MAX_LINES: 30,
  MAX_RELEVANT_FILES: 5,
  MAX_FILE_BYTES: 256 * 1024,
  MAX_TRANSCRIPT_CHARS: 24000
});

/**
 * 离线 Dreaming 门禁默认阈值。
 */
export const DREAM_DEFAULTS = Object.freeze({
  MIN_INTERVAL_HOURS: 24,
  MIN_NEW_SESSIONS: 5,
  STALE_LOCK_MS: 60 * 60 * 1000
});

const MEMORY_TYPE_SET = new Set(MEMORY_TYPES);
const MEMORY_COMMAND_SET = new Set(MEMORY_COMMANDS);

export function isValidMemoryType(value) {
  return typeof value === "string" && MEMORY_TYPE_SET.has(value);
}

export function isValidMemoryCommand(value) {
  return typeof value === "string" && MEMORY_COMMAND_SET.has(value);
}

function invalid(code, field, message, retryable = true) {
  return { code, field, message, retryable };
}

function assertNonEmptyStringField(input, field) {
  if (typeof input[field] !== "string" || input[field].trim().length === 0) {
    return invalid("MISSING_ARGUMENT", field, `${field} must be a non-empty string`, true);
  }
  return null;
}

function assertStringByteLimit(value, field) {
  if (typeof value !== "string") {
    return invalid("MISSING_ARGUMENT", field, `${field} must be a string`, true);
  }
  if (Buffer.byteLength(value, "utf8") > MEMORY_LIMITS.MAX_FILE_BYTES) {
    return invalid(
      "ARGUMENT_TOO_LARGE",
      field,
      `${field} exceeds ${MEMORY_LIMITS.MAX_FILE_BYTES} bytes`,
      false
    );
  }
  return null;
}

/**
 * 校验 memory_20250818 六命令的入参契约，供策略门禁与存储引擎共用。
 * 合法返回 null；非法返回 `{ code, field, message, retryable }`。
 */
export function validateMemoryCommandInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return invalid("INVALID_ARGUMENTS", "input", "tool input must be an object", true);
  }

  for (const pathField of ["path", "old_path", "new_path"]) {
    if (input[pathField] !== undefined && typeof input[pathField] !== "string") {
      return invalid("INVALID_PATH", pathField, `${pathField} must be a string`, true);
    }
    if (typeof input[pathField] === "string" && input[pathField].includes("\0")) {
      return invalid("INVALID_PATH", pathField, `${pathField} must not contain null bytes`, false);
    }
  }

  if (typeof input.command !== "string" || !input.command.trim()) {
    return invalid("MISSING_ARGUMENT", "command", "command must be a non-empty string", true);
  }
  if (!isValidMemoryCommand(input.command)) {
    return invalid(
      "INVALID_ARGUMENT",
      "command",
      `command must be one of: ${MEMORY_COMMANDS.join(", ")}`,
      true
    );
  }

  switch (input.command) {
    case "view": {
      if (input.view_range !== undefined) {
        if (!Array.isArray(input.view_range) || input.view_range.length !== 2) {
          return invalid("INVALID_ARGUMENT", "view_range", "view_range must be a [start, end] tuple", true);
        }
        const [start, end] = input.view_range;
        if (!Number.isInteger(start) || start < 1 || !Number.isInteger(end) || (end !== -1 && end < start)) {
          return invalid(
            "INVALID_ARGUMENT",
            "view_range",
            "view_range must satisfy start >= 1 and (end === -1 || end >= start)",
            true
          );
        }
      }
      return null;
    }
    case "create": {
      return (
        assertNonEmptyStringField(input, "path") ??
        assertStringByteLimit(input.file_text, "file_text")
      );
    }
    case "str_replace": {
      return (
        assertNonEmptyStringField(input, "path") ??
        assertNonEmptyStringField(input, "old_str") ??
        assertStringByteLimit(input.new_str, "new_str")
      );
    }
    case "insert": {
      const pathErr = assertNonEmptyStringField(input, "path");
      if (pathErr) return pathErr;
      if (!Number.isInteger(input.insert_line) || input.insert_line < 0) {
        return invalid("INVALID_ARGUMENT", "insert_line", "insert_line must be an integer >= 0", true);
      }
      return assertStringByteLimit(input.insert_text, "insert_text");
    }
    case "delete": {
      return assertNonEmptyStringField(input, "path");
    }
    case "rename": {
      return (
        assertNonEmptyStringField(input, "old_path") ??
        assertNonEmptyStringField(input, "new_path")
      );
    }
    default:
      return null;
  }
}

/**
 * 返回空记忆统计快照，供未配置记忆后端或降级场景使用。
 */
export function createEmptyMemoryStats(backend = "unconfigured") {
  return {
    ok: true,
    version: MEMORY_PORT_VERSION,
    backend: String(backend || "unconfigured"),
    totalMemories: 0,
    totalEntities: 0,
    totalFacts: 0,
    wings: 0,
    ready: false
  };
}

const REQUIRED_MEMORY_PORT_METHODS = [
  "status",
  "recall",
  "remember",
  "search",
  "graphSnapshot",
  "queryEntity",
  "dispose"
];

/**
 * 校验对象是否满足 MemoryPort 接口契约。
 */
export function assertMemoryPort(port) {
  if (!port || typeof port !== "object") {
    throw new Error("MemoryPort must be an object");
  }
  for (const method of REQUIRED_MEMORY_PORT_METHODS) {
    if (typeof port[method] !== "function") {
      throw new Error(`MemoryPort missing required method: ${method}()`);
    }
  }
  return port;
}
