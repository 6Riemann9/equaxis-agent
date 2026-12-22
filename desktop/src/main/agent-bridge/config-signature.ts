import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as equaxisPaths from "#protocol/equaxis-paths";

const { resolveExplicitAgentDir } = equaxisPaths;
const findEquaxisProjectRoot = (
  equaxisPaths as typeof equaxisPaths & {
    findEquaxisProjectRoot: (
      startDir: string,
      opts?: { fallbackRoot?: string; homeDir?: string; env?: NodeJS.ProcessEnv; platform?: string }
    ) => string;
  }
).findEquaxisProjectRoot;
import type { DesktopSettings, ExecutionEnv } from "../../shared/protocol.js";
import { isSameFsPath } from "../../shared/path-utils.js";
import { readConnectorPolicies } from "../desktop-extras.js";
import { readDesktopSettings } from "../desktop-settings.js";
import { readProjectRuntimeOverrides } from "../projects-service.js";
import { resolveEquaxisUserHomeDir, resolvePiAgentDir } from "../settings/shared.js";
import type { ProxyRuntimeConfig, RuntimeConfigSnapshot } from "./types.js";

const VALID_EXECUTION_ENVS = new Set<ExecutionEnv>(["local", "cloud", "ssh"]);
const SAFE_SSH_HOST_RE = /^[A-Za-z0-9._@:\-[\]]+$/;

export function validateExecutionEnv(raw: unknown): ExecutionEnv {
  if (raw === undefined || raw === null || raw === "") return "local";
  if (typeof raw === "string" && VALID_EXECUTION_ENVS.has(raw as ExecutionEnv)) {
    return raw as ExecutionEnv;
  }
  throw new Error(`Invalid executionEnv: "${String(raw)}" (expected local | cloud | ssh)`);
}

export function validateSshHost(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw new Error("sshHost must be a string");
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("-")) {
    throw new Error(`Unsafe sshHost rejected (must not start with "-"): "${trimmed}"`);
  }
  if (trimmed.length > 255 || !SAFE_SSH_HOST_RE.test(trimmed)) {
    throw new Error(`Invalid sshHost format: "${trimmed}"`);
  }
  return trimmed;
}

export function buildConnectorPolicySnapshot(filePath: string): {
  json: string;
  signature: string;
} {
  const policies = readConnectorPolicies(filePath);
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(policies).sort()) {
    sorted[key] = policies[key];
  }
  const json = JSON.stringify(sorted);
  return { json, signature: json };
}

export function buildProxyRuntimeSnapshot(settings: DesktopSettings): {
  signature: string;
  config: ProxyRuntimeConfig;
} {
  const mode = settings.system?.proxyMode ?? "system";
  if (mode === "custom") {
    const proxyUrl = String(settings.system?.proxyUrl ?? "").trim();
    const rawBypass = String(settings.system?.proxyBypassRules ?? "").trim();
    const noProxy = rawBypass
      .split(/[;\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .join(",");
    if (proxyUrl) {
      return {
        signature: JSON.stringify(["custom", proxyUrl, noProxy]),
        config: { mode: "custom", proxyUrl, noProxy }
      };
    }
  }
  if (mode === "direct") {
    return {
      signature: JSON.stringify(["direct"]),
      config: { mode: "direct", proxyUrl: "", noProxy: "" }
    };
  }
  return {
    signature: JSON.stringify(["system"]),
    config: { mode: "system", proxyUrl: "", noProxy: "" }
  };
}

export function buildBrowserConfigSnapshot(
  settings: DesktopSettings,
  proxy: ProxyRuntimeConfig
): { signature: string; json: string } {
  const json = JSON.stringify({
    browser: settings.browser,
    proxy
  });
  return { signature: json, json };
}

function appendConfigFileToHash(
  hash: crypto.Hash,
  label: string,
  filePath: string | undefined
): void {
  hash.update(`FILE:${label}\0`);
  if (!filePath || !filePath.trim()) {
    hash.update("UNSET\0");
    return;
  }
  const resolved = path.resolve(filePath);
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      hash.update(`NOT_FILE:${resolved}\0`);
      return;
    }
    const content = fs.readFileSync(resolved);
    hash.update(`PRESENT:${stat.size}\0`);
    hash.update(content);
    hash.update("\0");
  } catch {
    hash.update(`MISSING:${resolved}\0`);
  }
}

function appendSkillsDirToHash(
  hash: crypto.Hash,
  label: string,
  dirPath: string | undefined
): void {
  hash.update(`SKILLS_DIR:${label}\0`);
  if (!dirPath || !dirPath.trim()) {
    hash.update("UNSET\0");
    return;
  }
  const resolvedRoot = path.resolve(dirPath);
  try {
    const rootStat = fs.statSync(resolvedRoot);
    if (!rootStat.isDirectory()) {
      hash.update(`NOT_DIR:${resolvedRoot}\0`);
      return;
    }
  } catch {
    hash.update(`DIR_MISSING:${resolvedRoot}\0`);
    return;
  }

  const collected: Array<{ relPath: string; kind: string; mtimeMs: number; size: number }> = [];
  const walk = (current: string, depth: number): void => {
    if (depth > 6) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      const relPath = path.relative(resolvedRoot, full).replace(/\\/g, "/");
      try {
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          collected.push({ relPath, kind: "dir", mtimeMs: st.mtimeMs, size: 0 });
          walk(full, depth + 1);
        } else if (st.isFile()) {
          collected.push({ relPath, kind: "file", mtimeMs: st.mtimeMs, size: st.size });
        }
      } catch {
        // catch-ok: ignore racing deletion or unreadable entry while hashing skills dir
        continue;
      }
    }
  };
  walk(resolvedRoot, 0);

  if (collected.length === 0) {
    hash.update("DIR_EMPTY\0");
    return;
  }
  collected.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  for (const item of collected) {
    hash.update(`${item.kind}:${item.relPath}:${item.mtimeMs}:${item.size}\0`);
  }
}

/**
 * 根据 settingsFile 或环境变量解析全局 ~/.equaxis/config.json 路径，
 * 优先复用调用方显式传入的覆盖路径以支持隔离测试。
 */
function resolveGlobalEquaxisConfigFile(
  settingsFile: string | undefined,
  explicitPath?: string,
  piAgentHomeDir?: string
): string {
  if (explicitPath !== undefined) return explicitPath;
  if (settingsFile && settingsFile.trim()) {
    const resolvedSettings = path.resolve(settingsFile);
    const parentDir = path.dirname(resolvedSettings);
    if (path.basename(parentDir) === ".equaxis") {
      return path.join(parentDir, "config.json");
    }
  }
  return path.join(resolveEquaxisUserHomeDir(piAgentHomeDir), ".equaxis", "config.json");
}

function readConfiguredExtensionsManifest(filePath: string | undefined): string {
  if (!filePath || !filePath.trim()) return "";
  try {
    if (!fs.existsSync(filePath)) return "";
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
    const raw = parsed?.extensions?.manifest;
    return typeof raw === "string" ? raw.trim() : "";
  } catch {
    // catch-ok: 配置 JSON 暂不合法时已通过原始文件内容参与哈希，此处安全回退默认清单路径
    return "";
  }
}

/**
 * 计算工作区与全局运行时配置（MCP / Equaxis 全局与项目级 / Hooks / Skills / 扩展环境指纹）的确定性 SHA-256 签名，
 * 供 AgentBridge 在配置变更时感知并触发安全的按需热重启。
 */
export function computeRuntimeConfigSignature(params: {
  cwd: string;
  settingsFile?: string;
  mcpServersFile?: string;
  hooksGlobalFile?: string;
  userSkillsDir?: string;
  piAgentHomeDir?: string;
  globalEquaxisConfigFile?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const env = params.env ?? process.env;
  const resolvedCwd = params.cwd ? path.resolve(params.cwd) : "";
  const projectRoot = resolvedCwd
    ? findEquaxisProjectRoot(resolvedCwd, { fallbackRoot: resolvedCwd, env })
    : "";
  const resolvedAgentDir = resolvePiAgentDir(params.piAgentHomeDir);
  const hash = crypto.createHash("sha256");
  const globalEquaxisPath = resolveGlobalEquaxisConfigFile(
    params.settingsFile,
    params.globalEquaxisConfigFile,
    params.piAgentHomeDir
  );

  hash.update(`ENV:EQUAXIS_SLIM_EXTENSIONS=${String(env.EQUAXIS_SLIM_EXTENSIONS ?? "").trim()}\0`);
  hash.update(`ENV:EQUAXIS_PROFILE=${String(env.EQUAXIS_PROFILE ?? "").trim()}\0`);
  hash.update(`ENV:EQUAXIS_REQUIRED_EXTENSIONS=${String(env.EQUAXIS_REQUIRED_EXTENSIONS ?? "").trim()}\0`);
  hash.update(`ENV:EQUAXIS_SWARM_AGENT=${String(env.EQUAXIS_SWARM_AGENT ?? "").trim()}\0`);
  hash.update(`PROJECT_ROOT:${projectRoot}\0`);

  appendConfigFileToHash(hash, "user_pi_auth", path.join(resolvedAgentDir, "auth.json"));
  appendConfigFileToHash(hash, "user_pi_models", path.join(resolvedAgentDir, "models.json"));
  const legacyPiAgentDir = path.join(resolveEquaxisUserHomeDir(params.piAgentHomeDir), ".pi", "agent");
  if (!isSameFsPath(legacyPiAgentDir, resolvedAgentDir)) {
    appendConfigFileToHash(hash, "legacy_pi_auth", path.join(legacyPiAgentDir, "auth.json"));
    appendConfigFileToHash(hash, "legacy_pi_models", path.join(legacyPiAgentDir, "models.json"));
  }
  const directPiHome = params.piAgentHomeDir?.trim() ? path.resolve(params.piAgentHomeDir.trim()) : "";
  if (directPiHome && !isSameFsPath(directPiHome, resolvedAgentDir)) {
    // 兼容直接传入 agent 目录平铺 auth.json/models.json 的单测夹具
    appendConfigFileToHash(hash, "direct_pi_auth", path.join(directPiHome, "auth.json"));
    appendConfigFileToHash(hash, "direct_pi_models", path.join(directPiHome, "models.json"));
  }
  const resolvedEnvAgentDir = resolveExplicitAgentDir(env, params.piAgentHomeDir);
  if (resolvedEnvAgentDir && !isSameFsPath(resolvedEnvAgentDir, resolvedAgentDir)) {
    appendConfigFileToHash(hash, "env_pi_auth", path.join(resolvedEnvAgentDir, "auth.json"));
    appendConfigFileToHash(hash, "env_pi_models", path.join(resolvedEnvAgentDir, "models.json"));
  }
  appendConfigFileToHash(
    hash,
    "user_equaxis_magpie",
    path.join(path.dirname(globalEquaxisPath), "magpie.json")
  );
  const effectiveProjectBase = projectRoot || resolvedCwd;
  appendConfigFileToHash(
    hash,
    "project_equaxis_auth",
    effectiveProjectBase ? path.join(effectiveProjectBase, ".equaxis", "auth.json") : undefined
  );
  appendConfigFileToHash(
    hash,
    "project_pi_auth",
    effectiveProjectBase ? path.join(effectiveProjectBase, ".pi", "auth.json") : undefined
  );
  appendConfigFileToHash(hash, "global_mcp", params.mcpServersFile);
  appendConfigFileToHash(
    hash,
    "project_mcp_root",
    effectiveProjectBase ? path.join(effectiveProjectBase, ".mcp.json") : undefined
  );
  appendConfigFileToHash(
    hash,
    "project_mcp_equaxis",
    effectiveProjectBase ? path.join(effectiveProjectBase, ".equaxis", "mcp.json") : undefined
  );
  appendConfigFileToHash(
    hash,
    "project_mcp_pi",
    effectiveProjectBase ? path.join(effectiveProjectBase, ".pi", "mcp.json") : undefined
  );
  appendConfigFileToHash(hash, "global_equaxis", globalEquaxisPath);
  const projectEquaxisModern = effectiveProjectBase
    ? path.join(effectiveProjectBase, ".equaxis", "equaxis.json")
    : undefined;
  const projectEquaxisLegacy = effectiveProjectBase
    ? path.join(effectiveProjectBase, ".pi", "equaxis.json")
    : undefined;
  appendConfigFileToHash(hash, "project_equaxis_modern", projectEquaxisModern);
  appendConfigFileToHash(hash, "project_equaxis", projectEquaxisLegacy);
  if (resolvedCwd && effectiveProjectBase && !isSameFsPath(resolvedCwd, effectiveProjectBase)) {
    appendConfigFileToHash(
      hash,
      "cwd_equaxis_modern",
      path.join(resolvedCwd, ".equaxis", "equaxis.json")
    );
    appendConfigFileToHash(
      hash,
      "cwd_equaxis",
      path.join(resolvedCwd, ".pi", "equaxis.json")
    );
  }
  const configuredManifest =
    readConfiguredExtensionsManifest(projectEquaxisModern) ||
    readConfiguredExtensionsManifest(projectEquaxisLegacy) ||
    readConfiguredExtensionsManifest(globalEquaxisPath) ||
    ".pi/extensions/contracts.json";
  hash.update(`EXTENSIONS_MANIFEST_REF:${configuredManifest}\0`);
  if (effectiveProjectBase) {
    const manifestAbs = path.isAbsolute(configuredManifest)
      ? configuredManifest
      : path.resolve(effectiveProjectBase, configuredManifest);
    appendConfigFileToHash(hash, "extensions_manifest_file", manifestAbs);
  }
  appendConfigFileToHash(hash, "global_hooks", params.hooksGlobalFile);
  appendConfigFileToHash(
    hash,
    "project_hooks_modern",
    effectiveProjectBase ? path.join(effectiveProjectBase, ".equaxis", "hooks.json") : undefined
  );
  appendConfigFileToHash(
    hash,
    "project_hooks",
    effectiveProjectBase ? path.join(effectiveProjectBase, ".pi", "hooks.json") : undefined
  );
  appendSkillsDirToHash(hash, "user_skills", params.userSkillsDir);
  appendSkillsDirToHash(
    hash,
    "project_skills_modern",
    effectiveProjectBase ? path.join(effectiveProjectBase, ".equaxis", "skills") : undefined
  );
  appendSkillsDirToHash(
    hash,
    "project_skills",
    effectiveProjectBase ? path.join(effectiveProjectBase, ".pi", "skills") : undefined
  );

  return hash.digest("hex");
}

export function buildRuntimeSnapshotForCwd(params: {
  cwd: string;
  connectorPoliciesFile: string;
  settingsFile: string;
  mcpServersFile: string;
  hooksGlobalFile: string;
  userSkillsDir: string;
  piAgentHomeDir?: string;
  globalEquaxisConfigFile?: string;
}): RuntimeConfigSnapshot {
  const policySnapshot = buildConnectorPolicySnapshot(params.connectorPoliciesFile);
  const projectOverrides = readProjectRuntimeOverrides(params.cwd, {
    settingsFile: params.settingsFile
  });
  const desktopSettings = readDesktopSettings(params.settingsFile);
  const proxySnapshot = buildProxyRuntimeSnapshot(desktopSettings);
  const browserSnapshot = buildBrowserConfigSnapshot(desktopSettings, proxySnapshot.config);
  const runtimeConfigSignature = computeRuntimeConfigSignature({
    cwd: params.cwd,
    settingsFile: params.settingsFile,
    mcpServersFile: params.mcpServersFile,
    hooksGlobalFile: params.hooksGlobalFile,
    userSkillsDir: params.userSkillsDir,
    piAgentHomeDir: params.piAgentHomeDir,
    globalEquaxisConfigFile: resolveGlobalEquaxisConfigFile(
      params.settingsFile,
      params.globalEquaxisConfigFile,
      params.piAgentHomeDir
    )
  });
  return {
    policySnapshot,
    projectOverrides,
    desktopSettings,
    proxySnapshot,
    browserSnapshot,
    runtimeConfigSignature
  };
}
