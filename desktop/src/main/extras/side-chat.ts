import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { stripAnsiEscapes } from "../../shared/session-naming.js";
import type { GitStatusResult, HarnessSnapshotData } from "../../shared/protocol.js";
import type { EquaxisServices } from "../equaxis-services.js";
import type { NativeClient } from "../native-client.js";
import { killProcessTreeSafe } from "../paths.js";
import {
  readEquaxisMagpieConfig,
  resolvePiEphemeralCliConfig,
  resolveUserSettingsFilePath
} from "../project-model-guard.js";
import {
  resolveEquaxisUserHomeDir,
  resolveReadableAgentFile
} from "../settings/shared.js";
import { readJsonObjectSafe } from "./shared.js";

const SIDE_CHAT_CLI_TIMEOUT_MS = 30_000;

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

export interface SideChatCliRunnerOptions {
  cwd: string;
  prompt: string;
  args: string[];
  timeoutMs: number;
  envOverrides?: Record<string, string>;
}

export type SideChatCliRunner = (
  cliPath: string,
  options: SideChatCliRunnerOptions
) => Promise<string | null>;

function detectLocalProviderForSideChat(
  cwd: string,
  repoRoot: string,
  piAgentHomeDir?: string
): { provider?: string; model?: string; hasKey: boolean } {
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

  const hasProviderKey = (providerName: string): boolean => {
    if (magpieConfig && magpieConfig.providerId === providerName) {
      return true;
    }
    if (authDoc && providerName in authDoc && authDoc[providerName]) {
      return true;
    }
    if (providerName === "openai-inprior" && authDoc && "openai" in authDoc && authDoc.openai) {
      return true;
    }
    const modelEntry = userProviders?.[providerName];
    if (modelEntry && typeof modelEntry.apiKey === "string" && modelEntry.apiKey.trim()) {
      return true;
    }
    const envMatch = PROVIDER_ENV_VARS.find(([p]) => p === providerName);
    if (envMatch && process.env[envMatch[1]]?.trim()) {
      return true;
    }
    return false;
  };

  // 1. 项目显式 .equaxis/settings.json / .pi/settings.json > 用户 Magpie > 用户 ~/.equaxis/agent/settings.json
  const eqProjPath = path.join(cwd, ".equaxis", "settings.json");
  const legacyProjPath = path.join(cwd, ".pi", "settings.json");
  const projectSettings = readJsonObjectSafe(fs.existsSync(eqProjPath) ? eqProjPath : legacyProjPath);
  const projProvider =
    typeof projectSettings?.defaultProvider === "string" ? projectSettings.defaultProvider.trim() : "";
  const projModel =
    typeof projectSettings?.defaultModel === "string" ? projectSettings.defaultModel.trim() : "";
  if (projProvider && hasProviderKey(projProvider)) {
    return { provider: projProvider, model: projModel || undefined, hasKey: true };
  }

  if (magpieConfig) {
    const firstModel = magpieConfig.models
      .map((m) => (m && typeof m === "object" ? String((m as Record<string, unknown>).id ?? "").trim() : ""))
      .find(Boolean);
    return {
      provider: magpieConfig.providerId,
      model: magpieConfig.defaultModel || firstModel,
      hasKey: true
    };
  }

  const userSettingsCandidates = [
    resolveUserSettingsFilePath(homeDir),
    path.join(repoRoot, ".pi", "settings.json")
  ];
  for (const file of userSettingsCandidates) {
    const settings = readJsonObjectSafe(file);
    const p = typeof settings?.defaultProvider === "string" ? settings.defaultProvider.trim() : "";
    const m = typeof settings?.defaultModel === "string" ? settings.defaultModel.trim() : "";
    if (p && hasProviderKey(p)) {
      return { provider: p, model: m || undefined, hasKey: true };
    }
  }

  for (const [providerName, envVar] of PROVIDER_ENV_VARS) {
    if (process.env[envVar]?.trim()) {
      return { provider: providerName, hasKey: true };
    }
  }

  if (authDoc) {
    for (const [providerName, val] of Object.entries(authDoc)) {
      if (val) return { provider: providerName, hasKey: true };
    }
  }

  if (userProviders) {
    for (const [providerName, entry] of Object.entries(userProviders)) {
      if (entry && typeof entry.apiKey === "string" && entry.apiKey.trim()) {
        return { provider: providerName, hasKey: true };
      }
    }
  }

  return { hasKey: false };
}

async function runPiEphemeralCli(
  cliPath: string,
  options: SideChatCliRunnerOptions
): Promise<string | null> {
  if (!fs.existsSync(cliPath)) return null;

  return await new Promise<string | null>((resolve, reject) => {
    const child = spawn(process.execPath, options.args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.envOverrides, NO_COLOR: "1", ELECTRON_RUN_AS_NODE: "1" },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    const timer = setTimeout(() => {
      const pid = child.pid;
      if (pid) {
        void killProcessTreeSafe(pid).catch(() => {});
      } else {
        try {
          child.kill("SIGKILL");
        } catch {
          // catch-ok: 瞬时 CLI 超时强杀时进程可能已先退出
        }
      }
      finish(null);
    }, options.timeoutMs);
    timer.unref?.();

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
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.once("close", (code) => {
      if (settled) return;
      if (code === 0 && stdout.trim()) {
        finish(stdout.trim());
      } else if (code !== 0) {
        settled = true;
        clearTimeout(timer);
        const detail = stripAnsiEscapes(stderr).trim();
        reject(new Error(detail || `exit code ${code ?? "null"}`));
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
  gitStatus: GitStatusResult | null;
  harness: HarnessSnapshotData | null;
}): string {
  const lines: string[] = [];
  const q = params.question.trim();
  const summary = params.mainContextSummary.trim();

  lines.push("### Side Chat（只读瞬时分析）");
  lines.push(`> 问题：${q}`);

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
  params: { cwd: string; question: string; mainContextSummary: string },
  deps: {
    repoRoot: string;
    piAgentHomeDir?: string;
    nativeClient: NativeClient;
    services: EquaxisServices;
    cliRunner?: SideChatCliRunner;
  }
): Promise<{ reply: string; degraded?: boolean; reason?: string }> {
  const resolvedCwd = path.resolve(params.cwd);
  const question = String(params.question ?? "").trim();
  const mainContextSummary = String(params.mainContextSummary ?? "").trim();

  if (!question) {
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

  const offlineFlag = process.env.EQUAXIS_SIDECHAT_OFFLINE?.trim();
  const useOfflineOnly = offlineFlag === "1" || offlineFlag === "true";
  let degradeReason = "已降级至只读本地上下文摘要分析";

  if (useOfflineOnly) {
    degradeReason = "已开启 EQUAXIS_SIDECHAT_OFFLINE，当前使用只读本地上下文摘要模式";
  } else {
    const credProbe = detectLocalProviderForSideChat(
      resolvedCwd,
      deps.repoRoot,
      deps.piAgentHomeDir
    );
    if (!credProbe.hasKey && !deps.cliRunner) {
      degradeReason =
        "未检测到可用模型凭据（环境变量、~/.equaxis/magpie.json 或 ~/.equaxis/agent/auth.json），已回退为只读本地摘要";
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
        model: credProbe.model
      });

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
        `Question:\n${question}`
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
        "--system-prompt",
        "You are Equaxis, a concise read-only assistant for quick side questions. When greeting users or asked who you are, introduce yourself naturally and concisely as Equaxis without mentioning underlying frameworks or internal harnesses unless explicitly asked. Do not claim to have modified any files or session history.",
        "--thinking",
        cliCfg.thinkingLevel,
        "--mode",
        "text"
      ];
      if (credProbe.provider) {
        args.push("--provider", credProbe.provider);
      }
      if (credProbe.model) {
        args.push("--model", credProbe.model);
      }
      args.push("-p", prompt);

      const runner = deps.cliRunner ?? runPiEphemeralCli;
      try {
        const cliReply = await runner(piEntry, {
          cwd: resolvedCwd,
          prompt,
          args,
          timeoutMs: SIDE_CHAT_CLI_TIMEOUT_MS,
          envOverrides: cliCfg.envOverrides
        });
        if (cliReply && cliReply.trim().length > 0) {
          return { reply: cliReply.trim(), degraded: false };
        }
        degradeReason = `Equaxis 瞬时 CLI 超时（>${Math.round(SIDE_CHAT_CLI_TIMEOUT_MS / 1000)}s）或未返回内容，已回退为只读本地摘要`;
      } catch (err) {
        degradeReason = `Equaxis 瞬时 CLI 执行失败（${err instanceof Error ? err.message : String(err)}），已回退为只读本地摘要`;
      }
    }
  }

  return {
    reply: buildReadOnlySideChatFallback({
      cwd: resolvedCwd,
      question,
      mainContextSummary,
      gitStatus,
      harness
    }),
    degraded: true,
    reason: degradeReason
  };
}
