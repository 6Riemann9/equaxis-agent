import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ALL_RUN = Object.freeze({
  docs_only: false,
  run_check: true,
  run_core: true,
  run_native: true,
  native_changed: true,
  run_desktop: true,
  run_native_live: true,
  renderer_only: false,
  run_pa: true,
  run_mobile: true,
  run_codeql_js: true,
  run_codeql_rust: true
});

const DOCS_ONLY_RUN = Object.freeze({
  docs_only: true,
  run_check: false,
  run_core: false,
  run_native: false,
  native_changed: false,
  run_desktop: false,
  run_native_live: false,
  renderer_only: false,
  run_pa: false,
  run_mobile: false,
  run_codeql_js: false,
  run_codeql_rust: false
});

const OR_FLAGS = Object.freeze([
  "run_check",
  "run_core",
  "run_native",
  "native_changed",
  "run_desktop",
  "run_native_live",
  "run_pa",
  "run_mobile",
  "run_codeql_js",
  "run_codeql_rust"
]);

const DOCS_ONLY_PATTERNS = [
  /^[^/]+\.md$/,
  /^docs\//,
  /^assets\//,
  /^(?:\.gitignore|LICENSE(?:\.[A-Za-z0-9_-]+)?)$/
];

const DESKTOP_CONFIG_RE =
  /^desktop\/(?:package\.json|package-lock\.json|scripts\/.+|build\/.+|vite[^/]*|tsconfig[^/]*|index\.html|eslint\.config\.[^/]+|playwright\.config\.[^/]+)$/;

const RELAY_JS_RE =
  /(?:^|\/)(?:package(?:-lock)?\.json|tsconfig[^/]*\.json)$|\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/i;

const PA_EXACT_PATHS = new Set([
  ".github/workflows/verify.yml",
  ".github/scripts/classify-changes.mjs"
]);

function normalizePath(filePath) {
  return String(filePath ?? "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//, "");
}

function hasParentTraversal(normalized) {
  return normalized.split("/").includes("..");
}

function isDesktopMainPaPath(normalized) {
  return normalized.startsWith("desktop/src/main/pa-fleet");
}

function isDesktopSharedProtocolPath(normalized) {
  return normalized.startsWith("desktop/src/shared/protocol");
}

/**
 * 判断路径是否涉及 PA / Relay / 共享协议或 verify 分流配置变更（不含独立分流的 `mobile/`）。
 */
export function isPaOrSharedProtocolPath(filePath) {
  if (typeof filePath !== "string") return false;
  const normalized = normalizePath(filePath);
  if (!normalized || normalized.endsWith("/") || hasParentTraversal(normalized)) return false;
  if (PA_EXACT_PATHS.has(normalized)) return true;
  if (
    normalized.startsWith("relay/") ||
    normalized.startsWith("src/pa-relay/") ||
    normalized.startsWith("desktop/src/pa-web/") ||
    normalized === "desktop/vite.pa-web.config.ts" ||
    normalized.startsWith("packages/protocol/") ||
    isDesktopSharedProtocolPath(normalized) ||
    isDesktopMainPaPath(normalized)
  ) {
    return true;
  }
  return /^(?:desktop\/)?tests\/pa-.*\.test\.mjs$/.test(normalized);
}

/**
 * 判断单个文件路径是否属于纯文档/静态资产范围（严格 fail-closed）。
 * 任何 `CHANGELOG.md`、`.gitattributes`、`.pi/**`、`src/**`、`packages/**`、`scripts/**`、`tests/**`、`desktop/**`、`crates/**`、`.github/**` 等均返回 false。
 */
export function isDocOrAssetPath(filePath) {
  if (typeof filePath !== "string") return false;
  const normalized = normalizePath(filePath);
  if (!normalized || normalized.endsWith("/") || hasParentTraversal(normalized)) return false;
  if (normalized === "CHANGELOG.md") return false;
  return DOCS_ONLY_PATTERNS.some((pattern) => pattern.test(normalized));
}

function classifySinglePath(file) {
  if (isDocOrAssetPath(file)) {
    return "docs";
  }

  if (file.startsWith("desktop/src/renderer/")) {
    return {
      run_check: true,
      run_desktop: true,
      renderer_only: true,
      run_codeql_js: true
    };
  }

  if (file.startsWith("desktop/src/pa-web/")) {
    return {
      run_check: true,
      run_desktop: true,
      run_native_live: true,
      run_pa: true,
      run_codeql_js: true
    };
  }

  if (
    file.startsWith("desktop/src/main/") ||
    file.startsWith("desktop/src/preload/") ||
    file.startsWith("desktop/tests/")
  ) {
    return {
      run_check: true,
      run_desktop: true,
      run_native_live: true,
      run_pa: isDesktopMainPaPath(file) || /^desktop\/tests\/pa-.*\.test\.mjs$/.test(file),
      run_codeql_js: true
    };
  }

  if (file.startsWith("desktop/src/shared/")) {
    const isProtocol = isDesktopSharedProtocolPath(file);
    return {
      run_check: true,
      run_core: true,
      run_desktop: true,
      run_native_live: true,
      run_pa: isProtocol,
      run_mobile: isProtocol,
      run_codeql_js: true
    };
  }

  if (DESKTOP_CONFIG_RE.test(file)) {
    return {
      run_check: true,
      run_core: true,
      run_desktop: true,
      run_native_live: true,
      run_pa: file.includes("pa-web"),
      run_codeql_js: true
    };
  }

  if (file.startsWith("src/pa-relay/")) {
    return {
      run_check: true,
      run_core: true,
      run_desktop: true,
      run_native_live: true,
      run_pa: true,
      run_mobile: file === "src/pa-relay/protocol.mjs",
      run_codeql_js: true
    };
  }

  if (file.startsWith("src/")) {
    return {
      run_check: true,
      run_core: true,
      run_desktop: true,
      run_native_live: true,
      run_codeql_js: true
    };
  }

  if (file.startsWith("packages/")) {
    const isProtocol = file.startsWith("packages/protocol/");
    return {
      run_check: true,
      run_core: true,
      run_desktop: true,
      run_native_live: true,
      run_pa: isProtocol,
      run_mobile: isProtocol,
      run_codeql_js: true
    };
  }

  if (file.startsWith("crates/equaxis-native/src/")) {
    return {
      run_check: true,
      run_native: true,
      native_changed: true,
      run_desktop: true,
      run_native_live: true,
      run_codeql_rust: true
    };
  }

  if (file.startsWith("crates/equaxis-native/") || file === "rust-toolchain.toml") {
    return {
      run_check: true,
      run_core: true,
      run_native: true,
      native_changed: true,
      run_desktop: true,
      run_native_live: true,
      run_codeql_rust: true
    };
  }

  if (file.startsWith("mobile/")) {
    return {
      run_check: true,
      run_mobile: true
    };
  }

  if (file.startsWith("relay/")) {
    return {
      run_check: true,
      run_pa: true,
      run_codeql_js: RELAY_JS_RE.test(file)
    };
  }

  return null;
}

/**
 * 根据变更文件列表与事件类型判定 CI 各并行阶段是否需要执行（严格 fail-closed）。
 */
export function classifyChangedPaths(files, { eventName } = {}) {
  if (
    eventName === "workflow_dispatch" ||
    eventName === "schedule" ||
    !Array.isArray(files) ||
    files.length === 0
  ) {
    return { ...ALL_RUN };
  }

  let hasNonDoc = false;
  let allNonDocRenderer = true;
  const result = {
    docs_only: false,
    run_check: false,
    run_core: false,
    run_native: false,
    native_changed: false,
    run_desktop: false,
    run_native_live: false,
    renderer_only: false,
    run_pa: false,
    run_mobile: false,
    run_codeql_js: false,
    run_codeql_rust: false
  };

  for (const rawFile of files) {
    if (typeof rawFile !== "string") {
      return { ...ALL_RUN };
    }
    const file = normalizePath(rawFile);
    if (!file || file.endsWith("/") || hasParentTraversal(file)) {
      return { ...ALL_RUN };
    }
    const match = classifySinglePath(file);
    if (match === null) {
      return { ...ALL_RUN };
    }
    if (match === "docs") {
      continue;
    }
    hasNonDoc = true;
    if (!match.renderer_only) {
      allNonDocRenderer = false;
    }
    for (const key of OR_FLAGS) {
      if (match[key]) {
        result[key] = true;
      }
    }
  }

  if (!hasNonDoc) {
    return { ...DOCS_ONLY_RUN };
  }

  result.renderer_only = allNonDocRenderer;
  return result;
}

function gitSucceeds(args, cwd) {
  try {
    execFileSync("git", args, { cwd, stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    // catch-ok: git rev-parse / cat-file returns non-zero when ref or commit does not exist
    return false;
  }
}

function readGitDiffFiles(args, cwd) {
  const output = execFileSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true
  });
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * 解析当前 GitHub Actions 事件对应的变更文件清单；若基线缺失或存在歧义，返回 null 以触发 fail-closed 全量执行。
 */
export function collectChangedFilesFromEnv(env = process.env, { cwd } = {}) {
  const eventName = String(env.GITHUB_EVENT_NAME ?? "").trim();
  if (eventName === "workflow_dispatch" || eventName === "schedule") return null;

  if (eventName === "pull_request") {
    if (gitSucceeds(["rev-parse", "--verify", "--quiet", "HEAD^2"], cwd)) {
      return readGitDiffFiles(["diff", "--no-renames", "--name-only", "HEAD^1", "HEAD"], cwd);
    }
    const baseSha = String(env.PR_BASE_SHA ?? "").trim();
    if (baseSha && !/^0+$/.test(baseSha) && gitSucceeds(["cat-file", "-e", `${baseSha}^{commit}`], cwd)) {
      return readGitDiffFiles(["diff", "--no-renames", "--name-only", `${baseSha}...HEAD`], cwd);
    }
    return null;
  }

  if (eventName === "push") {
    const beforeSha = String(env.PUSH_BEFORE_SHA ?? "").trim();
    const headSha = String(env.GITHUB_SHA ?? "").trim() || "HEAD";
    if (beforeSha && !/^0+$/.test(beforeSha) && gitSucceeds(["cat-file", "-e", `${beforeSha}^{commit}`], cwd)) {
      return readGitDiffFiles(["diff", "--no-renames", "--name-only", `${beforeSha}..${headSha}`], cwd);
    }
    return null;
  }

  return null;
}

function writeGitHubOutputs(result, outputPath) {
  if (!outputPath) return;
  const lines = Object.entries(result).map(([key, value]) => `${key}=${value ? "true" : "false"}`);
  fs.appendFileSync(outputPath, `${lines.join("\n")}\n`, "utf8");
}

function main() {
  const eventName = String(process.env.GITHUB_EVENT_NAME ?? "").trim();
  let files = null;
  try {
    files = collectChangedFilesFromEnv(process.env);
  } catch (error) {
    console.warn(`classify-changes fallback (git diff failed): ${error instanceof Error ? error.message : String(error)}`);
    files = null;
  }

  const result = classifyChangedPaths(files, { eventName });
  writeGitHubOutputs(result, process.env.GITHUB_OUTPUT);

  console.log(`event=${eventName || "unknown"} changed_files=${files ? files.length : "fallback(all)"}`);
  if (files && files.length > 0) {
    for (const file of files) {
      console.log(`  - ${file}`);
    }
  }
  console.log(`classification=${JSON.stringify(result)}`);
}

const isEntrypoint =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main();
}
