import { validateMemoryCommandInput } from "#protocol/memory-port";
import { containsSecretInValue } from "#protocol/secrets";

const REQUIRED_STRING_FIELDS = Object.freeze({
  write: ["path"],
  edit: ["path"],
  bash: ["command"],
  powershell: ["command"],
  pwsh: ["command"],
  web_search: ["query"],
  browser_action: ["action"],
  memory: ["command"],
  advisor_consult: ["kind"],
  lsp_probe: [],
  dap_probe: [],
  ast_inspect: ["path"],
  ast_rename: ["path", "newName"]
});

const VALID_BROWSER_ACTIONS = new Set([
  "status",
  "launch",
  "navigate",
  "snapshot",
  "click",
  "fill",
  "press",
  "scroll",
  "screenshot",
  "console",
  "network",
  "evaluate",
  "tabs",
  "select_tab",
  "close_tab",
  "close",
  "inspect_preview"
]);

/** Validate semantic invariants after the model/SDK schema layer and before policy classification. */
export function validateToolInput(toolName, input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { code: "INVALID_ARGUMENTS", message: "tool input must be an object", retryable: true };
  }
  if (toolName === "memory") {
    return validateMemoryCommandInput(input);
  }
  for (const field of REQUIRED_STRING_FIELDS[toolName] ?? []) {
    if (typeof input[field] !== "string" || input[field].trim().length === 0) {
      return { code: "MISSING_ARGUMENT", field, message: `${field} must be a non-empty string`, retryable: true };
    }
  }
  if (typeof input.path === "string" && input.path.includes("\0")) {
    return { code: "INVALID_PATH", field: "path", message: "path must not contain null bytes", retryable: false };
  }
  if (toolName === "web_crawl") {
    const rawUrls = [];
    if (typeof input.url === "string" && input.url.trim()) rawUrls.push(input.url.trim());
    if (Array.isArray(input.urls)) {
      for (const item of input.urls) {
        if (typeof item === "string" && item.trim()) rawUrls.push(item.trim());
      }
    }
    if (rawUrls.length === 0) {
      return { code: "MISSING_ARGUMENT", field: "url", message: "url or non-empty urls array is required", retryable: true };
    }
    for (const rawUrl of rawUrls) {
      let url;
      try { url = new URL(rawUrl); } catch { return { code: "INVALID_URL", field: "url", message: "url must be an absolute HTTP(S) URL", retryable: true }; }
      if (!/^https?:$/.test(url.protocol)) {
        return { code: "INVALID_URL_SCHEME", field: "url", message: "only http and https are allowed", retryable: true };
      }
    }
  }
  if (toolName === "browser_action") {
    const act = String(input.action ?? "").trim();
    if (!VALID_BROWSER_ACTIONS.has(act)) {
      return { code: "INVALID_ARGUMENT", field: "action", message: `Unsupported browser action "${act}"`, retryable: true };
    }
    if (act === "navigate" || act === "inspect_preview") {
      if (typeof input.url !== "string" || !input.url.trim()) {
        return { code: "MISSING_ARGUMENT", field: "url", message: `url is required for browser ${act}`, retryable: true };
      }
      let url;
      try { url = new URL(input.url); } catch { return { code: "INVALID_URL", field: "url", message: "url must be an absolute HTTP(S) URL", retryable: true }; }
      if (!/^https?:$/.test(url.protocol)) {
        return { code: "INVALID_URL_SCHEME", field: "url", message: "only http and https are allowed", retryable: true };
      }
    }
    if ((act === "click" || act === "fill") && (typeof input.selector !== "string" || !input.selector.trim())) {
      return { code: "MISSING_ARGUMENT", field: "selector", message: `selector is required for browser ${act}`, retryable: true };
    }
    if (act === "evaluate" && (typeof input.expression !== "string" || !input.expression.trim())) {
      return { code: "MISSING_ARGUMENT", field: "expression", message: "expression is required for browser evaluate", retryable: true };
    }
    if (act === "press" && (typeof input.key !== "string" || !input.key.trim())) {
      return { code: "MISSING_ARGUMENT", field: "key", message: "key is required for browser press", retryable: true };
    }
  }
  if (toolName === "checkpoint_undo") {
    const hasPath = typeof input.path === "string" && input.path.trim().length > 0;
    const hasPaths = Array.isArray(input.paths) && input.paths.some((p) => typeof p === "string" && p.trim().length > 0);
    const hasCheckpointId = typeof input.checkpointId === "string" && input.checkpointId.trim().length > 0;
    if (!hasPath && !hasPaths && !hasCheckpointId) {
      return { code: "MISSING_ARGUMENT", field: "path", message: "path, paths, or checkpointId must be provided", retryable: true };
    }
    if (Array.isArray(input.paths)) {
      for (const p of input.paths) {
        if (typeof p !== "string" || !p.trim() || p.includes("\0")) {
          return { code: "INVALID_PATH", field: "paths", message: "paths entries must be non-empty strings without null bytes", retryable: false };
        }
      }
    }
  }
  if (toolName === "ast_rename" && !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(String(input.newName ?? ""))) {
    return { code: "INVALID_IDENTIFIER", field: "newName", message: "newName must be a valid JavaScript identifier", retryable: true };
  }
  if (toolName === "ast_rename" && input.apply === true) {
    const hasSingleHash = typeof input.expectedHash === "string" && /^[a-f0-9]{64}$/i.test(input.expectedHash);
    const hashMap = input.expectedHashes && typeof input.expectedHashes === "object" && !Array.isArray(input.expectedHashes)
      ? input.expectedHashes
      : null;
    const hashEntries = hashMap ? Object.entries(hashMap) : [];
    const hasValidMap =
      hashEntries.length > 0 &&
      hashEntries.every(([k, v]) => typeof k === "string" && k.trim().length > 0 && !k.includes("\0") && typeof v === "string" && /^[a-f0-9]{64}$/i.test(v));
    if (!hasSingleHash && !hasValidMap) {
      return {
        code: "MISSING_ARGUMENT",
        field: "expectedHash",
        message: "expectedHash or valid expectedHashes map is required for an applied AST rename",
        retryable: true
      };
    }
  }
  if (toolName === "advisor_consult" && !["tool_call", "plan", "result"].includes(input.kind)) {
    return { code: "INVALID_ADVISOR_KIND", field: "kind", message: "kind must be tool_call, plan, or result", retryable: true };
  }
  if ((toolName === "lsp_probe" || toolName === "dap_probe") && input.mode !== undefined && !["memory", "process"].includes(input.mode)) {
    return { code: "INVALID_PROTOCOL_MODE", field: "mode", message: "mode must be memory or process", retryable: true };
  }
  if (toolName === "dap_probe" && input.request !== undefined && !["launch", "attach"].includes(input.request)) {
    return { code: "INVALID_DAP_REQUEST", field: "request", message: "request must be launch or attach", retryable: true };
  }
  if (toolName === "dap_probe" && input.mode === "process" && (input.request ?? "launch") === "launch" && (typeof input.program !== "string" || !input.program.trim())) {
    return { code: "MISSING_ARGUMENT", field: "program", message: "program is required for DAP launch", retryable: true };
  }
  if (toolName === "dap_probe" && input.mode === "process" && input.request === "attach") {
    if (typeof input.host !== "string" || !input.host.trim()) return { code: "MISSING_ARGUMENT", field: "host", message: "host is required for DAP attach", retryable: true };
    if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) return { code: "INVALID_ARGUMENT", field: "port", message: "port must be an integer between 1 and 65535", retryable: true };
  }
  if (toolName === "grep_batch") {
    if (!Array.isArray(input.queries) || input.queries.length === 0 || input.queries.length > 20) {
      return {
        code: "INVALID_ARGUMENT",
        field: "queries",
        message: "queries must be an array of 1 to 20 search items",
        retryable: true
      };
    }
    if (typeof input.glob === "string" && input.glob.includes("\0")) {
      return { code: "INVALID_PATH", field: "glob", message: "glob must not contain null bytes", retryable: false };
    }
    for (const q of input.queries) {
      if (!q || typeof q !== "object" || Array.isArray(q)) {
        return {
          code: "INVALID_ARGUMENT",
          field: "queries",
          message: "each queries item must be an object",
          retryable: true
        };
      }
      if (typeof q.pattern !== "string" || q.pattern.length === 0 || q.pattern.includes("\0")) {
        return {
          code: "INVALID_ARGUMENT",
          field: "queries",
          message: "each query pattern must be a non-empty string without null bytes",
          retryable: true
        };
      }
      for (const field of ["path", "file_path", "dir", "glob"]) {
        if (typeof q[field] === "string" && q[field].includes("\0")) {
          return {
            code: "INVALID_PATH",
            field: "queries",
            message: "search path/glob must not contain null bytes",
            retryable: false
          };
        }
      }
    }
  }
  return null;
}

export function containsSecretLikeInput(input, options = {}) {
  return containsSecretInValue(input ?? {}, options);
}
