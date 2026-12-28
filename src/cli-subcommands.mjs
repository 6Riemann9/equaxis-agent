import fs from "node:fs";
import path from "node:path";
import {
  expandLeadingTilde,
  resolveEquaxisAgentDir,
  resolveUserHomeDir
} from "#protocol/equaxis-paths";
import { redactSecretText } from "#protocol/secrets";
import { inspectAuthEntry } from "#protocol/auth-entry";
import {
  hasCredentials,
  loadBuiltinCatalog,
  loadModelCatalog,
  readEquaxisMagpieConfig
} from "./model-slots.mjs";

export const KNOWN_SUBCOMMANDS = Object.freeze([
  "doctor",
  "status",
  "setup",
  "model",
  "teleport",
  "protocols",
  "config",
  "resources",
  "runtime",
  "diagnostics",
  "versions",
  "hub",
  "pa",
  "ext",
  "help"
]);

const MAX_SUGGEST_TOKEN_LENGTH = 20;
const MAX_SUGGEST_EDIT_DISTANCE = 2;

const COMMON_BUILTIN_PROVIDERS = Object.freeze([
  "openai",
  "anthropic",
  "deepseek",
  "google",
  "openrouter",
  "groq",
  "xai",
  "mistral",
  "github-copilot",
  "openai-codex",
  "google-gemini-cli",
  "google-antigravity",
  "azure-openai-responses",
  "cerebras",
  "fireworks",
  "huggingface",
  "kimi-coding",
  "moonshotai",
  "moonshotai-cn",
  "minimax",
  "minimax-cn",
  "nvidia",
  "zai",
  "zai-coding-cn",
  "together",
  "opencode",
  "opencode-go",
  "vercel-ai-gateway",
  "cloudflare-workers-ai",
  "cloudflare-ai-gateway",
  "radius",
  "openai-inprior"
]);

export const PROVIDER_ENV_VARS = Object.freeze({
  openai: ["OPENAI_API_KEY"],
  "openai-inprior": ["OPENAI_API_KEY"],
  "openai-codex": ["OPENAI_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN"],
  deepseek: ["DEEPSEEK_API_KEY"],
  google: ["GEMINI_API_KEY"],
  "google-vertex": ["GOOGLE_CLOUD_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  groq: ["GROQ_API_KEY"],
  xai: ["XAI_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
  "github-copilot": ["COPILOT_GITHUB_TOKEN"],
  "azure-openai-responses": ["AZURE_OPENAI_API_KEY"],
  cerebras: ["CEREBRAS_API_KEY"],
  fireworks: ["FIREWORKS_API_KEY"],
  huggingface: ["HF_TOKEN"],
  "kimi-coding": ["KIMI_API_KEY", "MOONSHOT_API_KEY"],
  moonshotai: ["MOONSHOT_API_KEY"],
  "moonshotai-cn": ["MOONSHOT_API_KEY"],
  minimax: ["MINIMAX_API_KEY"],
  "minimax-cn": ["MINIMAX_CN_API_KEY", "MINIMAX_API_KEY"],
  nvidia: ["NVIDIA_API_KEY"],
  zai: ["ZAI_API_KEY"],
  "zai-coding-cn": ["ZAI_CODING_CN_API_KEY"],
  together: ["TOGETHER_API_KEY"],
  opencode: ["OPENCODE_API_KEY"],
  "opencode-go": ["OPENCODE_API_KEY"],
  "vercel-ai-gateway": ["AI_GATEWAY_API_KEY"],
  "cloudflare-workers-ai": ["CLOUDFLARE_API_KEY"],
  "cloudflare-ai-gateway": ["CLOUDFLARE_API_KEY"],
  radius: ["RADIUS_API_KEY"]
});

const COMMON_ENV_KEY_NAMES = Object.freeze([
  ...new Set(Object.values(PROVIDER_ENV_VARS).flat()),
  "AWS_BEARER_TOKEN_BEDROCK"
]);

const LOOPBACK_URL_RE = /^https?:\/\/(?:127\.\d+\.\d+\.\d+|localhost|\[?::1\]?)(?::\d+)?\b/i;

/**
 * 计算两个字符串的标准 Levenshtein 编辑距离。
 *
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function levenshteinDistance(a, b) {
  const s = String(a ?? "");
  const t = String(b ?? "");
  if (s === t) return 0;
  if (s.length === 0) return t.length;
  if (t.length === 0) return s.length;

  let prev = new Array(t.length + 1);
  let curr = new Array(t.length + 1);
  for (let j = 0; j <= t.length; j += 1) {
    prev[j] = j;
  }

  for (let i = 0; i < s.length; i += 1) {
    curr[0] = i + 1;
    const ch = s.charCodeAt(i);
    for (let j = 0; j < t.length; j += 1) {
      const cost = ch === t.charCodeAt(j) ? 0 : 1;
      curr[j + 1] = Math.min(
        curr[j] + 1,
        prev[j + 1] + 1,
        prev[j] + cost
      );
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[t.length];
}

/**
 * 若首参数疑似拼写错误的子命令（无 `-` 前缀、单 token、不含空白、长度 <= 20 且编辑距离 <= 2），
 * 返回最接近的已知子命令名；否则返回 `null`。
 *
 * @param {unknown} input
 * @returns {string | null}
 */
export function suggestSimilarSubcommand(input) {
  if (typeof input !== "string") return null;
  if (!input || input.startsWith("-") || /\s/.test(input) || input.length > MAX_SUGGEST_TOKEN_LENGTH) {
    return null;
  }
  const lower = input.toLowerCase();
  if (KNOWN_SUBCOMMANDS.includes(input)) {
    return null;
  }

  let bestMatch = null;
  let bestDistance = Infinity;
  for (const candidate of KNOWN_SUBCOMMANDS) {
    const dist = levenshteinDistance(lower, candidate);
    // 短子命令（如 hub / help）编辑距离上限收紧至 1，避免误伤 "hello" 等常见单词输入
    const maxDist = candidate.length <= 4 ? 1 : MAX_SUGGEST_EDIT_DISTANCE;
    if (dist <= maxDist && dist < bestDistance) {
      bestDistance = dist;
      bestMatch = candidate;
    }
  }
  return bestMatch;
}

/**
 * 生成未命中子命令但疑似拼写错误的终端提示文案。
 *
 * @param {string} input
 * @param {string} suggested
 * @returns {string}
 */
export function formatDidYouMeanMessage(input, suggested) {
  return (
    `Equaxis: unknown subcommand "${input}" — did you mean "${suggested}"?\n` +
    `If you meant to send this as a natural-language prompt, pass --prompt "${input}" or use a multi-word description ` +
    `(若确需将其作为自然语言发送请加 --prompt 或使用多词描述).`
  );
}

/**
 * 检查 CLI 参数数组的首个 token：
 * - 命中 `KNOWN_SUBCOMMANDS` 时标记为本地子命令；
 * - 命中编辑距离 <= 2 的拼写相近词时返回 `didYouMean` 拦截建议，防止误将拼错命令作为 prompt 发给模型；
 * - 其余情况（含 `--help`、`-p`、`--prompt` 等带 flag 场景或正常 prompt）透传。
 *
 * @param {string[]} [args]
 */
export function inspectCliSubcommandArgv(args = []) {
  const list = Array.isArray(args) ? args.map((item) => String(item ?? "")) : [];
  if (list.length === 0) {
    return {
      kind: "passthrough",
      subcommand: null,
      didYouMean: null,
      hint: null,
      args: list
    };
  }

  const first = list[0];
  if (!first || first.startsWith("-") || /\s/.test(first)) {
    return {
      kind: "passthrough",
      subcommand: null,
      didYouMean: null,
      hint: null,
      args: list
    };
  }

  if (KNOWN_SUBCOMMANDS.includes(first)) {
    return {
      kind: "subcommand",
      subcommand: first,
      didYouMean: null,
      hint: null,
      args: list
    };
  }

  const suggested = suggestSimilarSubcommand(first);
  if (suggested) {
    return {
      kind: "did_you_mean",
      input: first,
      subcommand: null,
      didYouMean: suggested,
      hint: formatDidYouMeanMessage(first, suggested),
      args: list
    };
  }

  return {
    kind: "passthrough",
    subcommand: null,
    didYouMean: null,
    hint: null,
    args: list
  };
}

/**
 * 过滤 Equaxis 私有 CLI 标志，并将 `--prompt <text>` / `--prompt=<text>` 转为 Pi 可识别的 `-- <text>` 位置消息。
 *
 * @param {string[]} [args]
 * @returns {string[]}
 */
export function translateEquaxisPromptArgs(args = []) {
  const list = Array.isArray(args) ? args.map((item) => String(item ?? "")) : [];
  const beforeDashDash = [];
  const afterDashDash = [];
  const explicitPrompts = [];
  let seenDashDash = false;

  for (let i = 0; i < list.length; i += 1) {
    const arg = list[i];
    if (seenDashDash) {
      afterDashDash.push(arg);
      continue;
    }
    if (arg === "--") {
      seenDashDash = true;
      continue;
    }
    if (arg === "--no-banner" || arg === "--diagnostics" || arg === "--doctor") {
      continue;
    }
    if (arg === "--pi-help") {
      beforeDashDash.push("--help");
      continue;
    }
    if (arg === "--mode") {
      const next = list[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        const lower = next.trim().toLowerCase();
        if (lower === "print") {
          beforeDashDash.push("--print");
          i += 1;
          continue;
        }
        if (lower === "interactive") {
          i += 1;
          continue;
        }
        beforeDashDash.push("--mode", next);
        i += 1;
        continue;
      }
      beforeDashDash.push(arg);
      continue;
    }
    if (arg.startsWith("--mode=")) {
      const rawMode = arg.slice("--mode=".length).trim();
      const lower = rawMode.toLowerCase();
      if (lower === "print") {
        beforeDashDash.push("--print");
        continue;
      }
      if (lower === "interactive") {
        continue;
      }
      beforeDashDash.push("--mode", rawMode);
      continue;
    }
    if (arg === "--prompt") {
      const next = list[i + 1];
      if (next === undefined || !next.trim()) {
        throw new Error("Equaxis: --prompt requires a non-empty prompt text");
      }
      explicitPrompts.push(next);
      i += 1;
      continue;
    }
    if (arg.startsWith("--prompt=")) {
      const text = arg.slice("--prompt=".length);
      if (!text.trim()) {
        throw new Error("Equaxis: --prompt requires a non-empty prompt text");
      }
      explicitPrompts.push(text);
      continue;
    }
    beforeDashDash.push(arg);
  }

  if (seenDashDash || explicitPrompts.length > 0) {
    return [...beforeDashDash, "--", ...afterDashDash, ...explicitPrompts];
  }
  return beforeDashDash;
}

/**
 * 解析当前进程对应的用户 home 目录（在 Windows 下忽略 POSIX 风格 MSYS `/c/...` 路径）。
 *
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @param {string} [platform]
 * @returns {string}
 */
function sameFsPath(a, b) {
  if (!a || !b) return false;
  const pa = path.resolve(a);
  const pb = path.resolve(b);
  return process.platform === "win32" ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

/**
 * 解析当前进程对应的用户 home 目录（优先 `EQUAXIS_HOME` / `EQUAXIS_E2E_HOME`，Windows 下忽略 POSIX 风格 MSYS `/c/...` 路径并兼容 `HOME` 回退）。
 *
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @param {string} [platform]
 * @returns {string}
 */
export function resolveCliHomeDir(env = process.env, platform = process.platform) {
  return resolveUserHomeDir(undefined, env, platform);
}

/**
 * 解析 Equaxis Agent 配置目录（与 Desktop 对齐：优先 `EQUAXIS_AGENT_DIR` > `PI_CODING_AGENT_DIR` 并展开前导 `~`，未设定时回落 `<home>/.equaxis/agent`）。
 *
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @param {string} [platform]
 * @returns {string}
 */
export function resolveCliPiAgentDir(env = process.env, platform = process.platform) {
  return resolveEquaxisAgentDir(undefined, env, platform);
}

function readJsonSafe(filePath) {
  if (!filePath) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
    console.warn(`[cli] invalid JSON object at ${filePath}`);
    return null;
  } catch (err) {
    if (err?.code !== "ENOENT") {
      const msg = redactSecretText(err instanceof Error ? err.message : String(err), { mode: "full" });
      console.warn(`[cli] unreadable or corrupt JSON at ${filePath}: ${msg}`);
    }
    return null;
  }
}

function isNonEmptyAuthEntry(entry, env = process.env) {
  return inspectAuthEntry(entry, env).usable;
}

function buildVaultLockedCredentialResult(provider, envVar = null) {
  const envHint =
    (PROVIDER_ENV_VARS[provider] ?? [])[0] ??
    `${String(provider || "PROVIDER").toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`;
  return {
    ok: false,
    provider,
    source: "auth.json (desktop safeStorage)",
    locked: true,
    reason: "desktop-vault-locked",
    envHint,
    ...(envVar ? { envVar } : {})
  };
}

function isNonEmptyModelEntry(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  if (typeof entry.apiKey === "string" && entry.apiKey.trim().length > 0) return true;
  if (typeof entry.baseUrl === "string" && LOOPBACK_URL_RE.test(entry.baseUrl.trim())) return true;
  return false;
}

function hasExplicitAgentDirSelection({ homeDir, agentDir, env }) {
  if (
    (typeof env?.EQUAXIS_AGENT_DIR === "string" && env.EQUAXIS_AGENT_DIR.trim()) ||
    (typeof env?.PI_CODING_AGENT_DIR === "string" && env.PI_CODING_AGENT_DIR.trim())
  ) {
    return true;
  }
  if (agentDir && homeDir) {
    const resolvedHome = path.resolve(homeDir);
    const defaultAgent = path.join(resolvedHome, ".equaxis", "agent");
    const legacyAgent = path.join(resolvedHome, ".pi", "agent");
    if (!sameFsPath(agentDir, defaultAgent) && !sameFsPath(agentDir, legacyAgent)) {
      return true;
    }
  }
  return false;
}

function collectAgentDirs({ homeDir, agentDir, cwd, projectRoot, env }) {
  const rawDirs = [];
  if (cwd) {
    rawDirs.push(path.join(path.resolve(cwd), ".equaxis"));
    rawDirs.push(path.join(path.resolve(cwd), ".pi"));
  }
  if (projectRoot) {
    rawDirs.push(path.join(path.resolve(projectRoot), ".equaxis"));
    rawDirs.push(path.join(path.resolve(projectRoot), ".pi"));
  }
  if (agentDir) rawDirs.push(path.resolve(agentDir));
  if (homeDir && !hasExplicitAgentDirSelection({ homeDir, agentDir, env })) {
    rawDirs.push(path.join(path.resolve(homeDir), ".equaxis", "agent"));
    rawDirs.push(path.join(path.resolve(homeDir), ".pi", "agent"));
  }

  const seen = new Set();
  const deduped = [];
  for (const dir of rawDirs) {
    let key = dir;
    try {
      key = fs.realpathSync.native(dir);
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
        console.warn(
          `[cli] realpath probe failed for ${dir}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(dir);
  }
  return deduped;
}

function readOpenAiKeyFileExists(roots = []) {
  for (const root of roots) {
    if (!root) continue;
    const keyPath = path.join(path.resolve(root), ".equaxis", "credentials", "openai.key");
    try {
      if (fs.existsSync(keyPath) && fs.readFileSync(keyPath, "utf8").trim().length > 0) {
        return true;
      }
    } catch (err) {
      if (err?.code !== "ENOENT") {
        console.warn(
          `[cli] unreadable credential probe ${keyPath}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }
  return false;
}

/**
 * 合并内置 catalog、`<homeDir>/.pi/agent` 与 `PI_CODING_AGENT_DIR` 中的模型目录。
 *
 * @param {{ homeDir?: string; agentDir?: string; env?: NodeJS.ProcessEnv }} [options]
 */
export function loadCliModelCatalog({
  homeDir,
  agentDir,
  env = process.env
} = {}) {
  const resolvedHome = homeDir ? path.resolve(homeDir) : resolveCliHomeDir(env);
  const resolvedAgentDir = agentDir
    ? path.resolve(expandLeadingTilde(agentDir, resolvedHome))
    : resolveCliPiAgentDir(env);
  const defaultAgentDir = path.join(resolvedHome, ".equaxis", "agent");
  const legacyAgentDir = path.join(resolvedHome, ".pi", "agent");
  const hasExplicitEnv = Boolean(env?.EQUAXIS_AGENT_DIR?.trim() || env?.PI_CODING_AGENT_DIR?.trim());
  const isDefaultDir =
    sameFsPath(resolvedAgentDir, defaultAgentDir) || sameFsPath(resolvedAgentDir, legacyAgentDir);

  if (!hasExplicitEnv && isDefaultDir) {
    return loadModelCatalog(resolvedHome, env);
  }

  const catalog = loadBuiltinCatalog();
  for (const fileName of ["models.json", "models-store.json"]) {
    const doc = readJsonSafe(path.join(resolvedAgentDir, fileName));
    const providers = fileName === "models.json" ? doc?.providers : doc;
    if (!providers || typeof providers !== "object" || Array.isArray(providers)) continue;
    for (const [name, entry] of Object.entries(providers)) {
      if (!entry || typeof entry !== "object" || !Array.isArray(entry.models)) continue;
      if (!catalog.has(name)) catalog.set(name, new Map());
      const target = catalog.get(name);
      for (const m of entry.models) {
        const id = String(m?.id ?? "").trim();
        if (!id) continue;
        target.set(id, { name: typeof m?.name === "string" ? m.name : null });
      }
    }
  }
  const magpie = readEquaxisMagpieConfig(undefined, {
    ...env,
    EQUAXIS_AGENT_DIR: resolvedAgentDir
  });
  if (magpie && magpie.hasModelsArray) {
    const target = new Map();
    for (const m of magpie.models) {
      const id = String(m?.id ?? "").trim();
      if (!id) continue;
      target.set(id, { name: typeof m?.name === "string" ? m.name : null });
    }
    catalog.set(magpie.providerId, target);
  }
  return catalog;
}

/**
 * 检测指定服务商是否已具备可用凭据（兼容 `auth.json`、`models.json`、项目 `.pi/auth.json`、`PI_CODING_AGENT_DIR` 及环境变量）。
 *
 * @param {string} provider
 * @param {{
 *   homeDir?: string;
 *   agentDir?: string;
 *   cwd?: string;
 *   projectRoot?: string;
 *   env?: NodeJS.ProcessEnv;
 *   unifiedConfig?: Record<string, any> | null;
 *   hasCredentialsImpl?: typeof hasCredentials;
 * }} [options]
 * @returns {{ ok: boolean; provider: string; source: string | null }}
 */
export function checkProviderCredentials(provider, options = {}) {
  const cleanProvider = typeof provider === "string" ? provider.trim() : "";
  if (!cleanProvider) return { ok: false, provider: "", source: null };

  const env = options.env ?? process.env;
  const homeDir = options.homeDir ? path.resolve(options.homeDir) : resolveCliHomeDir(env);
  const agentDir = options.agentDir
    ? path.resolve(expandLeadingTilde(options.agentDir, homeDir))
    : resolveCliPiAgentDir(env);
  const hasCredsFn = options.hasCredentialsImpl ?? hasCredentials;
  const explicitAgentDir = hasExplicitAgentDirSelection({ homeDir, agentDir, env });

  const envNames = PROVIDER_ENV_VARS[cleanProvider] ?? [];
  for (const envName of envNames) {
    if (typeof env?.[envName] === "string" && env[envName].trim().length > 0) {
      return { ok: true, provider: cleanProvider, source: envName };
    }
  }

  if (
    (cleanProvider === "openai" || cleanProvider === "openai-inprior") &&
    readOpenAiKeyFileExists([options.cwd, options.projectRoot])
  ) {
    return { ok: true, provider: cleanProvider, source: ".equaxis/credentials/openai.key" };
  }

  const inlineEquaxisKey = options.unifiedConfig?.providers?.[cleanProvider]?.apiKey;
  if (typeof inlineEquaxisKey === "string" && inlineEquaxisKey.trim().length > 0) {
    return { ok: true, provider: cleanProvider, source: "equaxis.json" };
  }

  const dirs = collectAgentDirs({
    homeDir,
    agentDir,
    cwd: options.cwd,
    projectRoot: options.projectRoot,
    env
  });

  let lockedVault = null;
  for (const dir of dirs) {
    const auth = readJsonSafe(path.join(dir, "auth.json"));
    if (auth && Object.hasOwn(auth, cleanProvider)) {
      const inspected = inspectAuthEntry(auth[cleanProvider], env);
      if (inspected.usable) {
        return { ok: true, provider: cleanProvider, source: "auth.json" };
      }
      if (inspected.locked && !lockedVault) {
        lockedVault = { envVar: inspected.envVar };
      }
    }
    const models = readJsonSafe(path.join(dir, "models.json"));
    const modelEntry = models?.providers?.[cleanProvider];
    if (isNonEmptyModelEntry(modelEntry)) {
      return { ok: true, provider: cleanProvider, source: "models.json" };
    }
  }

  // 若调用方注入自定义 hasCredentialsImpl（或默认目录存在额外格式条目），遵循其结果；
  // 显式指定自定义 agentDir 时不再回退探查宿主 homeDir 的默认 auth.json。
  if (explicitAgentDir) {
    const probed = options.hasCredentialsImpl
      ? hasCredsFn(cleanProvider, homeDir, env)
      : hasCredsFn(cleanProvider, undefined, { ...env, EQUAXIS_AGENT_DIR: agentDir });
    if (probed?.ok) {
      return { ok: true, provider: cleanProvider, source: probed.source ?? "auth.json" };
    }
    if (probed?.locked && !lockedVault) {
      lockedVault = { envVar: probed.envVar ?? null };
    }
  } else {
    const defaultHomeAuth =
      readJsonSafe(path.join(homeDir, ".equaxis", "agent", "auth.json")) ??
      readJsonSafe(path.join(homeDir, ".pi", "agent", "auth.json"));
    const hasExplicitEmptyHomeAuth = Boolean(
      defaultHomeAuth &&
        Object.hasOwn(defaultHomeAuth, cleanProvider) &&
        !isNonEmptyAuthEntry(defaultHomeAuth[cleanProvider], env)
    );
    if (options.hasCredentialsImpl || !hasExplicitEmptyHomeAuth) {
      const probed = hasCredsFn(cleanProvider, homeDir, env);
      if (probed?.ok) {
        return { ok: true, provider: cleanProvider, source: probed.source ?? "auth.json" };
      }
      if (probed?.locked && !lockedVault) {
        lockedVault = { envVar: probed.envVar ?? null };
      }
    }
  }

  if (lockedVault) {
    return buildVaultLockedCredentialResult(cleanProvider, lockedVault.envVar);
  }
  return { ok: false, provider: cleanProvider, source: null };
}

/**
 * 通用 CLI 凭据检测：
 * 1. 若配置了默认主模型 `defaultMain?.provider`，优先检测该服务商；
 * 2. 否则依次检查 local catalog + 内置常见服务商、`auth.json` 非空条目、`models.json`、`equaxis.json` 与常见 API Key 环境变量。
 * @param {Record<string, any>} [options]
 */
export function detectCliProviderCredentials({
  defaultMain = null,
  cwd,
  projectRoot,
  env = process.env,
  homeDir,
  agentDir,
  catalog,
  unifiedConfig = null,
  hasCredentialsImpl
} = {}) {
  const resolvedHome = homeDir ? path.resolve(homeDir) : resolveCliHomeDir(env);
  const resolvedAgentDir = agentDir
    ? path.resolve(expandLeadingTilde(agentDir, resolvedHome))
    : resolveCliPiAgentDir(env);
  const checkOpts = {
    homeDir: resolvedHome,
    agentDir: resolvedAgentDir,
    cwd,
    projectRoot,
    env,
    unifiedConfig,
    hasCredentialsImpl
  };

  if (defaultMain?.provider) {
    return checkProviderCredentials(defaultMain.provider, checkOpts);
  }

  const dirs = collectAgentDirs({
    homeDir: resolvedHome,
    agentDir: resolvedAgentDir,
    cwd,
    projectRoot,
    env
  });

  // 1. 扫描所有 auth.json 可用凭据条目（跳过未解密的 Desktop safeStorage 锁定条目）
  let firstLocked = null;
  for (const dir of dirs) {
    const auth = readJsonSafe(path.join(dir, "auth.json"));
    if (!auth) continue;
    for (const [provider, entry] of Object.entries(auth)) {
      const inspected = inspectAuthEntry(entry, env);
      if (inspected.usable) {
        return { ok: true, provider, source: "auth.json" };
      }
      if (inspected.locked && !firstLocked) {
        firstLocked = { provider, envVar: inspected.envVar };
      }
    }
  }

  // 2. 扫描 models.json 内联 apiKey 或本地 loopback 服务商
  for (const dir of dirs) {
    const models = readJsonSafe(path.join(dir, "models.json"));
    const providers = models?.providers;
    if (!providers || typeof providers !== "object") continue;
    for (const [provider, entry] of Object.entries(providers)) {
      if (isNonEmptyModelEntry(entry)) {
        return { ok: true, provider, source: "models.json" };
      }
    }
  }

  // 3. 枚举 local catalog + 内置常见服务商并检查凭据 / hasCredentials
  const loadedCatalog = catalog ?? loadCliModelCatalog({ homeDir: resolvedHome, agentDir: resolvedAgentDir, env });
  const candidates = new Set([...COMMON_BUILTIN_PROVIDERS, ...(loadedCatalog?.keys() ?? [])]);
  for (const provider of candidates) {
    const res = checkProviderCredentials(provider, checkOpts);
    if (res.ok) return res;
  }

  // 4. 兜底常见环境变量与本地密钥文件
  for (const envName of COMMON_ENV_KEY_NAMES) {
    if (typeof env?.[envName] === "string" && env[envName].trim().length > 0) {
      return { ok: true, provider: null, source: envName };
    }
  }
  if (
    (typeof env?.AWS_PROFILE === "string" && env.AWS_PROFILE.trim().length > 0) ||
    (typeof env?.AWS_ACCESS_KEY_ID === "string" &&
      env.AWS_ACCESS_KEY_ID.trim().length > 0 &&
      typeof env?.AWS_SECRET_ACCESS_KEY === "string" &&
      env.AWS_SECRET_ACCESS_KEY.trim().length > 0)
  ) {
    return { ok: true, provider: "amazon-bedrock", source: "aws-env" };
  }
  if (readOpenAiKeyFileExists([cwd, projectRoot])) {
    return { ok: true, provider: "openai", source: ".equaxis/credentials/openai.key" };
  }

  const equaxisProviders = unifiedConfig?.providers;
  if (equaxisProviders && typeof equaxisProviders === "object") {
    for (const [provider, entry] of Object.entries(equaxisProviders)) {
      if (entry && typeof entry === "object" && typeof entry.apiKey === "string" && entry.apiKey.trim().length > 0) {
        return { ok: true, provider, source: "equaxis.json" };
      }
    }
  }

  if (firstLocked) {
    return buildVaultLockedCredentialResult(firstLocked.provider, firstLocked.envVar);
  }
  return { ok: false, provider: null, source: null };
}
