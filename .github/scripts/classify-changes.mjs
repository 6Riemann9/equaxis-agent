import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ALL_RUN = Object.freeze({
  docs_only: false,
  run_core: true,
  run_native: true,
  run_desktop: true,
  run_pa: true,
  native_changed: true
});

const DOCS_ONLY_PATTERNS = [
  /^[^/]+\.md$/,
  /^docs\//,
  /^assets\//,
  /^(?:\.gitignore|\.gitattributes|LICENSE(?:\.[A-Za-z0-9_-]+)?)$/
];

const PA_PATH_PREFIXES = [
  "mobile/",
  "relay/",
  "src/pa-relay/",
  "desktop/src/shared/protocol/",
  "desktop/src/pa-web/",
  "desktop/src/main/pa-fleet/",
  "packages/protocol/"
];

const PA_EXACT_PATHS = new Set([
  "desktop/src/shared/protocol/pa.ts",
  "desktop/src/shared/protocol.ts",
  "desktop/src/main/pa-fleet-manager.ts",
  ".github/workflows/verify.yml",
  ".github/scripts/classify-changes.mjs"
]);

/**
 * 判断路径是否涉及 PA / Relay / Mobile / 共享协议或 verify 分流配置变更。
 */
export function isPaOrSharedProtocolPath(filePath) {
  const normalized = String(filePath ?? "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//, "");
  if (!normalized || normalized.endsWith("/")) return false;
  if (PA_EXACT_PATHS.has(normalized)) return true;
  if (PA_PATH_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return true;
  return /^(?:desktop\/)?tests\/pa-.*\.test\.mjs$/.test(normalized);
}

/**
 * 判断单个文件路径是否属于纯文档/静态资产范围（严格 fail-closed）。
 * 任何 `CHANGELOG.md`、`.pi/**`、`src/**`、`packages/**`、`scripts/**`、`tests/**`、`desktop/**`、`crates/**`、`.github/**` 等均返回 false。
 */
export function isDocOrAssetPath(filePath) {
  const normalized = String(filePath ?? "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//, "");
  if (!normalized || normalized.endsWith("/")) return false;
  if (normalized === "CHANGELOG.md") return false;
  return DOCS_ONLY_PATTERNS.some((pattern) => pattern.test(normalized));
}

/**
 * 根据变更文件列表与事件类型判定 CI 各并行阶段是否需要执行（fail-closed）。
 */
export function classifyChangedPaths(files, { eventName } = {}) {
  if (eventName === "workflow_dispatch" || !Array.isArray(files) || files.length === 0) {
    return { ...ALL_RUN };
  }

  const normalized = files
    .map((file) => String(file ?? "").trim().replaceAll("\\", "/").replace(/^\.\//, ""))
    .filter(Boolean);
  if (normalized.length === 0) {
    return { ...ALL_RUN };
  }

  if (normalized.every(isDocOrAssetPath)) {
    return {
      docs_only: true,
      run_core: false,
      run_native: false,
      run_desktop: false,
      run_pa: false,
      native_changed: false
    };
  }

  const nativeChanged = normalized.some((file) => file.startsWith("crates/equaxis-native/"));
  const workflowChanged = normalized.some(
    (file) => file.startsWith(".github/workflows/") || file.startsWith(".github/scripts/")
  );
  const paChanged = normalized.some(isPaOrSharedProtocolPath);

  return {
    docs_only: false,
    run_core: true,
    run_native: true,
    run_desktop: true,
    run_pa: paChanged,
    native_changed: nativeChanged || workflowChanged
  };
}

function gitSucceeds(args) {
  try {
    execFileSync("git", args, { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function readGitDiffFiles(args) {
  const output = execFileSync("git", ["-c", "core.quotepath=false", ...args], {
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
export function collectChangedFilesFromEnv(env = process.env) {
  const eventName = String(env.GITHUB_EVENT_NAME ?? "").trim();
  if (eventName === "workflow_dispatch") return null;

  if (eventName === "pull_request") {
    if (gitSucceeds(["rev-parse", "--verify", "--quiet", "HEAD^2"])) {
      return readGitDiffFiles(["diff", "--name-only", "HEAD^1", "HEAD"]);
    }
    const baseSha = String(env.PR_BASE_SHA ?? "").trim();
    if (baseSha && !/^0+$/.test(baseSha) && gitSucceeds(["cat-file", "-e", `${baseSha}^{commit}`])) {
      return readGitDiffFiles(["diff", "--name-only", `${baseSha}...HEAD`]);
    }
    return null;
  }

  if (eventName === "push") {
    const beforeSha = String(env.PUSH_BEFORE_SHA ?? "").trim();
    const headSha = String(env.GITHUB_SHA ?? "").trim() || "HEAD";
    if (beforeSha && !/^0+$/.test(beforeSha) && gitSucceeds(["cat-file", "-e", `${beforeSha}^{commit}`])) {
      return readGitDiffFiles(["diff", "--name-only", `${beforeSha}..${headSha}`]);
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
