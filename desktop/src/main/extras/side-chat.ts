import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isLocalModelProvider,
  normalizeNetworkProfile,
  resolveNetworkProfilePolicy
} from "../../shared/network-profile.js";
import { stripAnsiEscapes } from "../../shared/session-naming.js";
import {
  formatUnsupportedImageModelError,
  isExplicitTextOnlyModel,
  type DesktopSettings,
  type GitStatusResult,
  type HarnessSnapshotData,
  type PromptImageAttachment
} from "../../shared/protocol.js";
import {
  decodeAuthEntryApiKey,
  resolveDefaultSafeStorage,
  VAULT_STORAGE_TAG,
  vaultEnvVarNameForProvider,
  type SafeStorageLike
} from "../credential-vault.js";
import type { EquaxisServices } from "../equaxis-services.js";
import type { NativeClient } from "../native-client.js";
import { killProcessTreeSafe } from "../paths.js";
import { resolveModelInputModalities } from "../model-config-service.js";
import {
  readEquaxisMagpieConfig,
  resolvePiEphemeralCliConfig,
  resolveUserSettingsFilePath
} from "../project-model-guard.js";
import { readDesktopSettings } from "../settings/settings.js";
import {
  defaultSettingsPath,
  resolveDesktopProjectConfigReadPath,
  resolveEquaxisUserHomeDir,
  resolveReadableAgentFile
} from "../settings/shared.js";
import { sanitizeProjectEnvEntries } from "../projects-service/paths-and-env.js";
import { getDesktopWorkspaceTrustStatus } from "../workspace-trust-service.js";
import { readJsonObjectSafe } from "./shared.js";

const SIDE_CHAT_CLI_TIMEOUT_MS = 30_000;
const MAX_SIDE_CHAT_IMAGES = 8;
const MAX_SIDE_CHAT_IMAGE_BYTES = 20 * 1024 * 1024;

const SUPPORTED_SIDE_CHAT_IMAGE_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif"
};

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "NO_PROXY",
  "no_proxy"
] as const;

const PROVIDER_ENV_VARS: ReadonlyArray<readonly [string, string]> = [
  ["anthropic", "ANTHROPIC_API_KEY"],
  ["openai", "OPENAI_API_KEY"],
  ["openai-inprior", "OPENAI_API_KEY"],
  ["deepseek", "DEEPSEEK_API_KEY"],
  ["google", "GEMINI_API_KEY"],
  ["openrouter", "OPENROUTER_API_KEY"],
  ["groq", "GROQ_API_KEY"],
  ["xai", "XAI_API_KEY"],
  ["mistral", "MISTRAL_API_KEY"]
];

export interface SideChatImageInput {
  type?: "image";
  data: string;
  mimeType: string;
  name?: string;
}

export interface SanitizedSideChatImage extends PromptImageAttachment {
  buffer: Buffer;
  ext: string;
}

export interface SideChatCliRunnerOptions {
  cwd: string;
  prompt: string;
  args: string[];
  timeoutMs: number;
  envOverrides?: Record<string, string>;
  envUnset?: string[];
  images?: Array<PromptImageAttachment & { tempPath?: string }>;
  signal?: AbortSignal;
}

export type SideChatCliRunner = (
  cliPath: string,
  options: SideChatCliRunnerOptions
) => Promise<string | null>;

function createAbortError(message = "Side chat request aborted"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function resolveSideChatSettingsFile(
  settingsFile?: string,
  piAgentHomeDir?: string
): string {
  if (settingsFile?.trim()) {
    return path.resolve(settingsFile.trim());
  }
  if (piAgentHomeDir?.trim()) {
    return path.join(resolveEquaxisUserHomeDir(piAgentHomeDir), ".equaxis", "desktop-settings.json");
  }
  return defaultSettingsPath();
}

function readSideChatDesktopSettings(
  settingsFile?: string,
  piAgentHomeDir?: string
): DesktopSettings | null {
  try {
    return readDesktopSettings(resolveSideChatSettingsFile(settingsFile, piAgentHomeDir));
  } catch {
    // catch-ok: 设置文件缺失或格式异常时安全回落默认策略
    return null;
  }
}

function readSideChatProjectEnv(
  cwd: string,
  options: { settingsFile?: string; trustFile?: string; projectTrusted?: boolean } = {}
): Record<string, string> {
  const trusted =
    typeof options.projectTrusted === "boolean"
      ? options.projectTrusted
      : Boolean(cwd && getDesktopWorkspaceTrustStatus(cwd, options).trusted);
  if (!cwd || !trusted) return {};
  const cfgPath = resolveDesktopProjectConfigReadPath(cwd, "equaxis.json");
  const doc = readJsonObjectSafe(cfgPath);
  const rawEnv = doc?.desktop && typeof doc.desktop === "object" ? (doc.desktop as Record<string, unknown>).env : null;
  if (!rawEnv) return {};
  return sanitizeProjectEnvEntries(rawEnv, false).map;
}

function resolveSideChatProxyEnv(settings: DesktopSettings | null): {
  set: Record<string, string>;
  unset: string[];
} {
  const mode = settings?.system?.proxyMode ?? "system";
  if (mode === "custom") {
    const proxyUrl = String(settings?.system?.proxyUrl ?? "").trim();
    if (proxyUrl) {
      const noProxy = String(settings?.system?.proxyBypassRules ?? "")
        .split(/[;\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .join(",");
      const set: Record<string, string> = {
        HTTP_PROXY: proxyUrl,
        HTTPS_PROXY: proxyUrl,
        ALL_PROXY: proxyUrl,
        http_proxy: proxyUrl,
        https_proxy: proxyUrl,
        all_proxy: proxyUrl
      };
      if (noProxy) {
        set.NO_PROXY = noProxy;
        set.no_proxy = noProxy;
      }
      return { set, unset: [] };
    }
  }
  if (mode === "direct") {
    return { set: {}, unset: [...PROXY_ENV_KEYS] };
  }
  return { set: {}, unset: [] };
}

function sanitizeSideChatImages(rawImages: readonly SideChatImageInput[] | undefined): SanitizedSideChatImage[] {
  if (!Array.isArray(rawImages) || rawImages.length === 0) return [];
  const out: SanitizedSideChatImage[] = [];
  for (const item of rawImages) {
    if (out.length >= MAX_SIDE_CHAT_IMAGES) break;
    if (!item || typeof item !== "object") continue;
    const mimeType = typeof item.mimeType === "string" ? item.mimeType.trim().toLowerCase() : "";
    const ext = SUPPORTED_SIDE_CHAT_IMAGE_EXT[mimeType];
    if (!ext) continue;
    const rawData = typeof item.data === "string" ? item.data.trim() : "";
    if (!rawData) continue;
    const base64 = rawData.startsWith("data:")
      ? rawData.slice(rawData.indexOf(",") + 1).trim()
      : rawData;
    if (!base64) continue;
    const buffer = Buffer.from(base64, "base64");
    if (buffer.length === 0 || buffer.length > MAX_SIDE_CHAT_IMAGE_BYTES) continue;
    const cleanName = typeof item.name === "string" && item.name.trim() ? item.name.trim() : `image-${out.length + 1}${ext}`;
    out.push({
      type: "image",
      data: base64,
      mimeType,
      name: cleanName,
      buffer,
      ext
    });
  }
  return out;
}

function detectLocalProviderForSideChat(
  cwd: string,
  piAgentHomeDir?: string,
  options?: {
    localOnly?: boolean;
    projectEnv?: Record<string, string>;
    projectTrusted?: boolean;
    safeStorage?: SafeStorageLike | null;
  }
): {
  provider?: string;
  model?: string;
  hasKey: boolean;
  blockedCloudProvider?: string;
  vaultLockedProvider?: string;
} {
  const localOnly = Boolean(options?.localOnly);
  const projectEnv = options?.projectEnv ?? {};
  const projectTrusted = Boolean(options?.projectTrusted);
  const effectiveVault =
    options?.safeStorage !== undefined ? options.safeStorage : resolveDefaultSafeStorage();
  const homeDir = resolveEquaxisUserHomeDir(piAgentHomeDir);
  const magpieConfig = readEquaxisMagpieConfig(piAgentHomeDir ? homeDir : undefined);

  const authPath = resolveReadableAgentFile("auth.json", piAgentHomeDir);
  const authDoc = readJsonObjectSafe(authPath);
  const modelsPath = resolveReadableAgentFile("models.json", piAgentHomeDir);
  const modelsDoc = readJsonObjectSafe(modelsPath);
  const userProviders =
    modelsDoc?.providers && typeof modelsDoc.providers === "object"
      ? (modelsDoc.providers as Record<string, Record<string, unknown>>)
      : null;

  const resolveProviderBaseUrl = (providerName: string): string | undefined => {
    const entry = userProviders?.[providerName];
    if (!entry || typeof entry !== "object") return undefined;
    const raw = entry.baseUrl ?? entry.url ?? entry.endpoint;
    return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
  };

  const isAllowedByNetworkPolicy = (providerName: string): boolean => {
    if (!localOnly) return true;
    return isLocalModelProvider(providerName, resolveProviderBaseUrl(providerName));
  };

  let vaultLockedProvider: string | undefined;
  const hasUsableAuthEntry = (providerName: string): boolean => {
    if (!authDoc || !(providerName in authDoc) || !authDoc[providerName]) {
      return false;
    }
    const entry = authDoc[providerName];
    const decoded = decodeAuthEntryApiKey(entry, effectiveVault);
    if (decoded.kind === "api_key" && decoded.key) return true;
    if (decoded.kind === "oauth") return true;
    if (decoded.encryptedLocked && entry && typeof entry === "object" && !Array.isArray(entry)) {
      const rec = entry as Record<string, unknown>;
      if (rec.storage === VAULT_STORAGE_TAG) {
        const declared = typeof rec.key === "string" ? rec.key.trim() : "";
        const m = /^\$\{(EQUAXIS_VAULT_KEY_[A-Z0-9_]+)\}$/.exec(declared);
        const envName = m ? m[1] : vaultEnvVarNameForProvider(providerName);
        if (projectEnv[envName]?.trim() || process.env[envName]?.trim()) {
          return true;
        }
        if (!vaultLockedProvider) vaultLockedProvider = providerName;
      }
    }
    return false;
  };

  const isMagpieKeyUsable = (): boolean => {
    if (!magpieConfig) return false;
    const rawKey = magpieConfig.apiKey.trim();
    const m = /^\$\{(EQUAXIS_VAULT_KEY_[A-Z0-9_]+)\}$/.exec(rawKey);
    if (!m) return Boolean(rawKey);
    const envName = m[1];
    if (projectEnv[envName]?.trim() || process.env[envName]?.trim()) return true;
    return hasUsableAuthEntry(magpieConfig.providerId);
  };

  const hasProviderKey = (providerName: string): boolean => {
    if (magpieConfig && magpieConfig.providerId === providerName) {
      return !localOnly && isMagpieKeyUsable();
    }
    if (hasUsableAuthEntry(providerName)) {
      return true;
    }
    if (providerName === "openai-inprior" && hasUsableAuthEntry("openai")) {
      return true;
    }
    const modelEntry = userProviders?.[providerName];
    if (modelEntry) {
      if (typeof modelEntry.apiKey === "string" && modelEntry.apiKey.trim()) {
        return true;
      }
      if (isLocalModelProvider(providerName, resolveProviderBaseUrl(providerName))) {
        return true;
      }
    }
    const envMatch = PROVIDER_ENV_VARS.find(([p]) => p === providerName);
    if (envMatch && (projectEnv[envMatch[1]]?.trim() || process.env[envMatch[1]]?.trim())) {
      return true;
    }
    return false;
  };

  let blockedCloudProvider: string | undefined;
  const tryAccept = (
    providerName: string,
    modelName?: string
  ): { provider: string; model?: string; hasKey: true } | null => {
    if (!providerName || !hasProviderKey(providerName)) return null;
    if (!isAllowedByNetworkPolicy(providerName)) {
      if (!blockedCloudProvider) blockedCloudProvider = providerName;
      return null;
    }
    return { provider: providerName, model: modelName || undefined, hasKey: true };
  };

  // 1. 仅信任工作区才读取项目显式 .equaxis/settings.json / .pi/settings.json，防止未信任仓库劫持 Side Chat 模型或凭据范围；
  // 严禁回退读取 Equaxis 安装仓库自身的 repoRoot/.pi/settings.json 防止跨项目串污
  if (projectTrusted) {
    const eqProjPath = path.join(cwd, ".equaxis", "settings.json");
    const legacyProjPath = path.join(cwd, ".pi", "settings.json");
    const projectSettings = readJsonObjectSafe(fs.existsSync(eqProjPath) ? eqProjPath : legacyProjPath);
    const projProvider =
      typeof projectSettings?.defaultProvider === "string" ? projectSettings.defaultProvider.trim() : "";
    const projModel =
      typeof projectSettings?.defaultModel === "string" ? projectSettings.defaultModel.trim() : "";
    const projHit = tryAccept(projProvider, projModel);
    if (projHit) return projHit;
  }

  if (magpieConfig) {
    if (!localOnly) {
      if (isMagpieKeyUsable()) {
        const firstModel = magpieConfig.models
          .map((m) => (m && typeof m === "object" ? String((m as Record<string, unknown>).id ?? "").trim() : ""))
          .find(Boolean);
        return {
          provider: magpieConfig.providerId,
          model: magpieConfig.defaultModel || firstModel,
          hasKey: true
        };
      }
      if (!vaultLockedProvider) vaultLockedProvider = magpieConfig.providerId;
    } else if (!blockedCloudProvider) {
      blockedCloudProvider = magpieConfig.providerId;
    }
  }

  const userSettings = readJsonObjectSafe(resolveUserSettingsFilePath(homeDir));
  const userProvider =
    typeof userSettings?.defaultProvider === "string" ? userSettings.defaultProvider.trim() : "";
  const userModel =
    typeof userSettings?.defaultModel === "string" ? userSettings.defaultModel.trim() : "";
  const userHit = tryAccept(userProvider, userModel);
  if (userHit) return userHit;

  for (const [providerName, envVar] of PROVIDER_ENV_VARS) {
    if (projectEnv[envVar]?.trim() || process.env[envVar]?.trim()) {
      if (isAllowedByNetworkPolicy(providerName)) {
        return { provider: providerName, hasKey: true };
      }
      if (!blockedCloudProvider) blockedCloudProvider = providerName;
    }
  }

  if (authDoc) {
    for (const [providerName, val] of Object.entries(authDoc)) {
      if (!val || !hasUsableAuthEntry(providerName)) continue;
      if (isAllowedByNetworkPolicy(providerName)) {
        return { provider: providerName, hasKey: true };
      }
      if (!blockedCloudProvider) blockedCloudProvider = providerName;
    }
  }

  if (userProviders) {
    for (const [providerName, entry] of Object.entries(userProviders)) {
      if (!entry || typeof entry !== "object") continue;
      const hasApiKey = typeof entry.apiKey === "string" && entry.apiKey.trim().length > 0;
      const isLocal = isLocalModelProvider(providerName, resolveProviderBaseUrl(providerName));
      if (!hasApiKey && !isLocal) continue;
      if (isAllowedByNetworkPolicy(providerName)) {
        const modelsArr = Array.isArray(entry.models) ? entry.models : [];
        const firstModel = modelsArr
          .map((m) => (m && typeof m === "object" ? String((m as Record<string, unknown>).id ?? "").trim() : ""))
          .find(Boolean);
        return { provider: providerName, ...(firstModel ? { model: firstModel } : {}), hasKey: true };
      }
      if (!blockedCloudProvider) blockedCloudProvider = providerName;
    }
  }

  return {
    hasKey: false,
    ...(blockedCloudProvider ? { blockedCloudProvider } : {}),
    ...(vaultLockedProvider ? { vaultLockedProvider } : {})
  };
}

async function runPiEphemeralCli(
  cliPath: string,
  options: SideChatCliRunnerOptions
): Promise<string | null> {
  if (options.signal?.aborted) {
    throw createAbortError();
  }
  if (!fs.existsSync(cliPath)) return null;

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...options.envOverrides,
    NO_COLOR: "1",
    ELECTRON_RUN_AS_NODE: "1"
  };
  if (Array.isArray(options.envUnset) && options.envUnset.length > 0) {
    if (process.platform === "win32") {
      const unsetLower = new Set(options.envUnset.map((k) => k.toLowerCase()));
      for (const existingKey of Object.keys(childEnv)) {
        if (unsetLower.has(existingKey.toLowerCase())) {
          delete childEnv[existingKey];
        }
      }
    } else {
      for (const key of options.envUnset) {
        delete childEnv[key];
      }
    }
  }

  return await new Promise<string | null>((resolve, reject) => {
    const child = spawn(process.execPath, options.args, {
      cwd: options.cwd,
      env: childEnv,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let terminating = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const killChildAndWait = async (): Promise<void> => {
      const pid = child.pid;
      if (pid && child.exitCode === null && child.signalCode === null) {
        await killProcessTreeSafe(pid, { signal: "SIGKILL", timeoutMs: 5000 }).catch(() => {
          // catch-ok: 进程树可能已自然退出
        });
      } else {
        try {
          child.kill("SIGKILL");
        } catch {
          // catch-ok: 瞬时 CLI 超时或取消强杀时进程可能已先退出
        }
      }
    };

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
    };

    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      if (settled || terminating) return;
      terminating = true;
      cleanup();
      void killChildAndWait().finally(() => {
        fail(createAbortError());
      });
    };

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    timer = setTimeout(() => {
      if (settled || terminating) return;
      terminating = true;
      cleanup();
      void killChildAndWait().finally(() => {
        finish(null);
      });
    }, options.timeoutMs);
    timer.unref?.();

    // 通过 stdin 传递完整提示词，规避 Windows 32KB 命令行长度上限并防止进程列表泄露上下文
    child.stdin.on("error", () => {
      // catch-ok: 子进程提前退出时写入 stdin 可能触发 EPIPE，由 close/error 事件统一报告
    });
    child.stdin.end(options.prompt, "utf8");

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 8_000) stderr += chunk;
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < 32_000) {
        stdout += chunk;
      }
    });

    child.once("error", (err) => {
      if (settled || terminating) return;
      fail(err);
    });
    child.once("close", (code) => {
      if (settled || terminating) return;
      if (code === 0 && stdout.trim()) {
        finish(stdout.trim());
      } else if (code !== 0) {
        const detail = stripAnsiEscapes(stderr).trim();
        fail(new Error(detail || `exit code ${code ?? "null"}`));
      } else {
        finish(null);
      }
    });
  });
}

function buildReadOnlySideChatFallback(params: {
  cwd: string;
  question: string;
  mainContextSummary: string;
  imageCount?: number;
  gitStatus: GitStatusResult | null;
  harness: HarnessSnapshotData | null;
}): string {
  const lines: string[] = [];
  const q = params.question.trim();
  const summary = params.mainContextSummary.trim();

  lines.push("### Side Chat（只读瞬时分析）");
  if (q) {
    lines.push(`> 问题：${q}`);
  } else if ((params.imageCount ?? 0) > 0) {
    lines.push(`> 问题：已附带 ${params.imageCount} 张图片（当前为只读离线摘要降级模式，无法直接识别图像内容）`);
  }
  if (q && (params.imageCount ?? 0) > 0) {
    lines.push(`> 附带图片：${params.imageCount} 张（降级摘要模式暂不支持离线识图）`);
  }

  if (summary) {
    const excerpt = summary.length > 600 ? `${summary.slice(0, 600)}…` : summary;
    lines.push("", "**关联主会话上下文摘要**", excerpt);
  }

  const workspaceDetails: string[] = [`- 工作区：\`${params.cwd}\``];
  if (params.gitStatus) {
    if (params.gitStatus.isRepo) {
      const dirtyDesc = params.gitStatus.dirty
        ? `存在 ${params.gitStatus.files.length} 个未提交变更（+${params.gitStatus.added} / -${params.gitStatus.removed}）`
        : "工作树干净";
      workspaceDetails.push(`- Git 分支：\`${params.gitStatus.branch}\`（${dirtyDesc}）`);
      if (params.gitStatus.files.length > 0) {
        const sample = params.gitStatus.files
          .slice(0, 5)
          .map((f) => `\`${f.path}\``)
          .join(", ");
        workspaceDetails.push(`- 近期变更文件：${sample}`);
      }
    } else {
      workspaceDetails.push("- Git 状态：当前目录未初始化 Git 仓库");
    }
  }

  if (params.harness) {
    const passedChecks = params.harness.doctor.checks.filter((c) => c.ok).length;
    const totalChecks = params.harness.doctor.checks.length;
    const failedLabels = params.harness.doctor.checks
      .filter((c) => !c.ok)
      .slice(0, 3)
      .map((c) => c.label);
    workspaceDetails.push(
      `- Equaxis Harness：Profile \`${params.harness.profile}\` · Mode \`${params.harness.reliabilityMode}\` · Policy \`${params.harness.policyRuleVersion}\``
    );
    workspaceDetails.push(
      `- Doctor 自检：${passedChecks}/${totalChecks} 通过${failedLabels.length > 0 ? `（待关注：${failedLabels.join("、")}）` : ""}`
    );
    if ((params.harness.runtime.approvalsPending ?? 0) > 0) {
      workspaceDetails.push(`- 待审批队列：${params.harness.runtime.approvalsPending} 项高风险操作待处理`);
    }
  }

  lines.push("", "**工作区与 Equaxis 健康快照**", ...workspaceDetails);

  // 针对常见提问给出聚焦建议
  const lowerQ = q.toLowerCase();
  const hints: string[] = [];
  if (/diff|change|review|变更|改动|git/.test(lowerQ) && params.gitStatus?.files.length) {
    hints.push(
      `当前共有 ${params.gitStatus.files.length} 处文件改动，可在右侧 Changes 面板或发送 \`/code-review\` 进行逐行审查。`
    );
  }
  if (/health|doctor|policy|harness|审批|安全|权限|mode/.test(lowerQ) && params.harness) {
    hints.push(
      `当前策略规则版本为 \`${params.harness.policyRuleVersion}\`（${params.harness.reliabilityMode}），不会受本次 Side Chat 影响。`
    );
  }
  if (hints.length === 0) {
    hints.push(
      "本次侧边便签提问以只读瞬时模式运行，未写入 `~/.equaxis/agent/sessions/*.jsonl` 主会话记录，也不会修改任何工作区文件。"
    );
  }
  lines.push("", "**分析结论**", ...hints);

  return lines.join("\n");
}

export async function askSideChat(
  params: {
    cwd: string;
    question: string;
    mainContextSummary: string;
    images?: SideChatImageInput[];
    signal?: AbortSignal;
  },
  deps: {
    repoRoot: string;
    piAgentHomeDir?: string;
    settingsFile?: string;
    safeStorage?: SafeStorageLike | null;
    nativeClient: NativeClient;
    services: EquaxisServices;
    cliRunner?: SideChatCliRunner;
    signal?: AbortSignal;
  }
): Promise<{ reply: string; degraded?: boolean; reason?: string }> {
  const signal = params.signal ?? deps.signal;
  if (signal?.aborted) {
    throw createAbortError();
  }

  const resolvedCwd = path.resolve(params.cwd);
  const question = String(params.question ?? "").trim();
  const mainContextSummary = String(params.mainContextSummary ?? "").trim();
  const sanitizedImages = sanitizeSideChatImages(params.images);

  if (!question && sanitizedImages.length === 0) {
    return {
      reply: "请输入需要快速分析的问题（Side Chat 为只读便签模式，不会写入主会话历史）。",
      degraded: false
    };
  }

  const [gitStatus, harness] = await Promise.all([
    deps.nativeClient.gitStatus({ cwd: resolvedCwd }).catch(() => null),
    Promise.race([
      deps.services.harnessSnapshot(resolvedCwd).catch(() => null),
      new Promise<null>((resolve) => {
        const t = setTimeout(() => resolve(null), 1200);
        t.unref?.();
      })
    ])
  ]);

  if (signal?.aborted) {
    throw createAbortError();
  }

  const effectiveSettingsFile = resolveSideChatSettingsFile(deps.settingsFile, deps.piAgentHomeDir);
  const desktopSettings = readSideChatDesktopSettings(effectiveSettingsFile, deps.piAgentHomeDir);
  const projectTrusted = Boolean(
    resolvedCwd && getDesktopWorkspaceTrustStatus(resolvedCwd, { settingsFile: effectiveSettingsFile }).trusted
  );
  const projectEnv = readSideChatProjectEnv(resolvedCwd, {
    settingsFile: effectiveSettingsFile,
    projectTrusted
  });
  const proxyEnv = resolveSideChatProxyEnv(desktopSettings);

  const effectiveNetworkProfile = normalizeNetworkProfile(
    process.env.EQUAXIS_NETWORK_PROFILE?.trim() || desktopSettings?.system?.networkProfile
  );
  const networkPolicy = resolveNetworkProfilePolicy(effectiveNetworkProfile);
  const offlineFlag = process.env.EQUAXIS_SIDECHAT_OFFLINE?.trim();
  const useOfflineOnly = offlineFlag === "1" || offlineFlag === "true";
  let degradeReason = "已降级至只读本地上下文摘要分析";

  if (useOfflineOnly) {
    degradeReason = "已开启 EQUAXIS_SIDECHAT_OFFLINE，当前使用只读本地上下文摘要模式";
  } else {
    const localOnly = !networkPolicy.allowCloudModels;
    const credProbe = detectLocalProviderForSideChat(resolvedCwd, deps.piAgentHomeDir, {
      localOnly,
      projectEnv,
      projectTrusted,
      safeStorage: deps.safeStorage
    });
    if (localOnly && !credProbe.hasKey) {
      degradeReason = credProbe.blockedCloudProvider
        ? `[ERR_OFFLINE_PROFILE] 当前处于 EQUAXIS_NETWORK_PROFILE="offline" 离线模式，已阻止访问云端模型服务商（${credProbe.blockedCloudProvider}），已降级为只读本地摘要`
        : `[ERR_OFFLINE_PROFILE] 当前处于 EQUAXIS_NETWORK_PROFILE="offline" 离线模式且未检测到可用本地模型，已降级为只读本地摘要`;
    } else if (!credProbe.hasKey && credProbe.vaultLockedProvider) {
      degradeReason = `系统安全凭据库当前不可解密（${credProbe.vaultLockedProvider}），已回退为只读本地摘要`;
    } else if (!credProbe.hasKey && !deps.cliRunner) {
      degradeReason =
        "未检测到可用模型凭据（环境变量、~/.equaxis/magpie.json 或 ~/.equaxis/agent/auth.json），已回退为只读本地摘要";
    } else if (
      sanitizedImages.length > 0 &&
      credProbe.provider &&
      credProbe.model &&
      isExplicitTextOnlyModel(
        resolveModelInputModalities(credProbe.provider, credProbe.model, deps.piAgentHomeDir)
      )
    ) {
      return {
        reply: formatUnsupportedImageModelError(credProbe.provider, credProbe.model),
        degraded: true,
        reason: "image_unsupported_by_text_only_model"
      };
    } else {
      const piEntry = path.join(
        deps.repoRoot,
        "node_modules",
        "@earendil-works",
        "pi-coding-agent",
        "dist",
        "cli.js"
      );
      const cliCfg = await resolvePiEphemeralCliConfig({
        repoRoot: deps.repoRoot,
        piAgentHomeDir: deps.piAgentHomeDir,
        provider: credProbe.provider,
        model: credProbe.model,
        safeStorage: deps.safeStorage
      });

      const effectiveQuestion = question || "Please concisely analyze the attached image(s).";
      const prompt = [
        "You are Equaxis Side Chat (read-only ephemeral scratchpad).",
        "Answer concisely and directly. Do not claim to have modified any files or session history.",
        mainContextSummary ? `Main session summary:\n${mainContextSummary.slice(0, 2000)}` : "",
        gitStatus?.isRepo
          ? `Workspace Git: branch=${gitStatus.branch}, dirty=${gitStatus.dirty}, changed=${gitStatus.files.length}`
          : "",
        harness
          ? `Equaxis Harness: profile=${harness.profile}, mode=${harness.reliabilityMode}, doctorOk=${harness.doctor.ok}`
          : "",
        `Question:\n${effectiveQuestion}`
      ]
        .filter(Boolean)
        .join("\n\n");

      const args = [
        piEntry,
        "--no-session",
        "--no-extensions",
        ...cliCfg.providerExtensionArgs,
        "--no-mcp",
        "--no-tools",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-context-files",
        "--no-approve",
        ...(localOnly ? ["--offline"] : []),
        "--system-prompt",
        "You are Equaxis, a concise read-only assistant for quick side questions. When greeting users or asked who you are, introduce yourself naturally and concisely as Equaxis without mentioning underlying frameworks or internal harnesses unless explicitly asked. Do not claim to have modified any files or session history.",
        "--thinking",
        cliCfg.thinkingLevel,
        "--mode",
        "text",
        "-p"
      ];
      if (credProbe.provider) {
        args.push("--provider", credProbe.provider);
      }
      if (credProbe.model) {
        args.push("--model", credProbe.model);
      }

      let tempImgDir: string | null = null;
      const runnerImages: Array<PromptImageAttachment & { tempPath?: string }> = [];
      try {
        if (sanitizedImages.length > 0) {
          tempImgDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sidechat-img-"));
          try {
            fs.chmodSync(tempImgDir, 0o700);
          } catch {
            // catch-ok: Windows 平台忽略 POSIX chmod
          }
          const imageFileArgs: string[] = [];
          for (let idx = 0; idx < sanitizedImages.length; idx += 1) {
            const img = sanitizedImages[idx];
            const tempPath = path.join(tempImgDir, `sidechat-${idx + 1}${img.ext}`);
            fs.writeFileSync(tempPath, img.buffer, { mode: 0o600 });
            imageFileArgs.push(`@${tempPath}`);
            runnerImages.push({
              type: "image",
              data: img.data,
              mimeType: img.mimeType,
              name: img.name,
              tempPath
            });
          }
          // 通过 `-- @<imagePath>` 位置文件参数交由 Pi CLI processFileArguments 编码进 initialImages，
          // 文本提示词则通过 stdin 管道送入，完全避免 Windows 32KB 命令行上限与参数泄露。
          args.push("--", ...imageFileArgs);
        }

        const mergedEnv: Record<string, string> = {
          ...projectEnv,
          ...cliCfg.envOverrides,
          EQUAXIS_NETWORK_PROFILE: effectiveNetworkProfile,
          ...(localOnly ? { PI_OFFLINE: "1" } : {}),
          ...proxyEnv.set
        };
        for (const unsetKey of proxyEnv.unset) {
          delete mergedEnv[unsetKey];
        }

        const runner = deps.cliRunner ?? runPiEphemeralCli;
        const cliReply = await runner(piEntry, {
          cwd: resolvedCwd,
          prompt,
          args,
          timeoutMs: SIDE_CHAT_CLI_TIMEOUT_MS,
          envOverrides: mergedEnv,
          ...(proxyEnv.unset.length > 0 ? { envUnset: proxyEnv.unset } : {}),
          ...(runnerImages.length > 0 ? { images: runnerImages } : {}),
          ...(signal ? { signal } : {})
        });
        if (cliReply && cliReply.trim().length > 0) {
          return { reply: cliReply.trim(), degraded: false };
        }
        degradeReason = `Equaxis 瞬时 CLI 超时（>${Math.round(SIDE_CHAT_CLI_TIMEOUT_MS / 1000)}s）或未返回内容，已回退为只读本地摘要`;
      } catch (err) {
        if (isAbortError(err) || signal?.aborted) {
          throw isAbortError(err) ? err : createAbortError();
        }
        degradeReason = `Equaxis 瞬时 CLI 执行失败（${err instanceof Error ? err.message : String(err)}），已回退为只读本地摘要`;
      } finally {
        if (tempImgDir) {
          try {
            fs.rmSync(tempImgDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
          } catch {
            // catch-ok: 清理临时图片目录失败不影响主返回
          }
        }
      }
    }
  }

  return {
    reply: buildReadOnlySideChatFallback({
      cwd: resolvedCwd,
      question,
      mainContextSummary,
      imageCount: sanitizedImages.length,
      gitStatus,
      harness
    }),
    degraded: true,
    reason: degradeReason
  };
}
