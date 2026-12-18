import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  PERMISSION_MODES,
  type InlineReviewComment,
  type PermissionCheckResult,
  type PermissionMode,
  type PermissionModeMeta
} from "../shared/protocol.js";
import { importRepoModule, resolveRepoRoot } from "./paths.js";

const VALID_MODES = new Set<PermissionMode>(PERMISSION_MODES.map((m) => m.id));

const FALLBACK_ISOLATED_SANDBOX_BACKENDS = [
  "bwrap",
  "seatbelt",
  "windows-restricted-token",
  "windows-appcontainer",
  "container",
  "docker",
  "podman",
  "microvm",
  "firecracker"
] as const;

export interface PermissionModeOrgConstraints {
  allowedPermissionModes?: readonly PermissionMode[];
  disableZen?: boolean;
  disableBypass?: boolean;
}

export interface PermissionProtocolModule {
  PERMISSION_MODES: readonly PermissionModeMeta[];
  ISOLATED_SANDBOX_BACKENDS: readonly string[];
  RISK: { LOW: string; MEDIUM: string; HIGH: string; BLOCKED: string };
  isValidPermissionMode: (value: unknown) => value is PermissionMode;
  isPermissionModeAllowed?: (
    mode: PermissionMode | string,
    constraints?: PermissionModeOrgConstraints
  ) => { allowed: boolean; reason?: string };
  getPermissionModeMeta: (mode: PermissionMode) => PermissionModeMeta;
  projectReliabilityConfigForMode: (
    baseConfig?: Record<string, unknown>,
    mode?: PermissionMode | string,
    sandboxed?: boolean
  ) => Record<string, unknown>;
  evaluateDesktopPermissionMode: (params?: {
    mode?: PermissionMode | string;
    toolName?: string;
    input?: Record<string, unknown>;
    classification?: { risk?: string; reason?: string; approval?: boolean; redactInput?: boolean };
    sandboxed?: boolean;
    isOutsideWorkspace?: boolean;
    allowedPermissionModes?: readonly PermissionMode[];
    disableZen?: boolean;
    disableBypass?: boolean;
  }) => {
    allowed: boolean;
    decision: "allow" | "ask" | "deny";
    mode: PermissionMode;
    risk: string;
    reason: string;
    sandboxed: boolean;
    redactInput?: boolean;
  };
}

export interface PolicyModule {
  RISK: { LOW: string; MEDIUM: string; HIGH: string; BLOCKED: string };
  policyRuleVersion: (config: unknown) => string;
  validateToolInput: (
    toolName: string,
    input: unknown
  ) => { code: string; field?: string; message: string; retryable?: boolean } | null;
  classifyToolCall: (
    toolName: string,
    input: unknown,
    config: unknown,
    cwd: string
  ) => { risk: string; reason: string; approval: boolean; redactInput?: boolean };
  classifyBash: (
    command: string,
    options?: { allowlist?: boolean; extraCommands?: string[] }
  ) => { risk: string; reason: string };
  protectedShellWriteTarget: (command: string, patterns: unknown) => string | null;
  isOutsideWorkspace: (targetPath: string, cwd: string) => boolean;
}

export interface ToolPermissionEvaluation {
  allowed: boolean;
  decision: "allow" | "ask" | "deny";
  mode: PermissionMode;
  risk: string;
  reason: string;
  policyRuleVersion: string;
  sandboxed: boolean;
  redactInput?: boolean;
}

const permissionProtocolCache = new Map<string, PermissionProtocolModule>();

function isValidPermissionProtocolModule(
  mod: Partial<PermissionProtocolModule> | null | undefined
): mod is PermissionProtocolModule {
  return Boolean(
    mod &&
      typeof mod.isValidPermissionMode === "function" &&
      typeof mod.projectReliabilityConfigForMode === "function" &&
      typeof mod.evaluateDesktopPermissionMode === "function" &&
      Array.isArray(mod.ISOLATED_SANDBOX_BACKENDS)
  );
}

function tryLoadPermissionProtocolSync(repoRoot: string = resolveRepoRoot()): PermissionProtocolModule | null {
  const resolvedRoot = path.resolve(repoRoot);
  const cached = permissionProtocolCache.get(resolvedRoot);
  if (cached) return cached;
  const modulePath = path.join(resolvedRoot, "packages", "protocol", "permission.mjs");
  if (!fs.existsSync(modulePath)) return null;
  try {
    const baseUrl =
      typeof import.meta?.url === "string" && import.meta.url
        ? import.meta.url
        : pathToFileURL(process.argv[1] || process.cwd()).href;
    const req = createRequire(baseUrl);
    const loaded = req(modulePath) as Partial<PermissionProtocolModule> | null;
    if (isValidPermissionProtocolModule(loaded)) {
      permissionProtocolCache.set(resolvedRoot, loaded);
      return loaded;
    }
  } catch {
    // catch-ok: 脱离根仓或不支持同步 require(esm) 时由异步 importRepoModule 接管
  }
  return null;
}

export async function loadPermissionProtocolModule(
  repoRoot: string = resolveRepoRoot()
): Promise<PermissionProtocolModule> {
  const resolvedRoot = path.resolve(repoRoot);
  const cached = permissionProtocolCache.get(resolvedRoot);
  if (cached) return cached;
  const loaded = await importRepoModule<PermissionProtocolModule>(
    "packages/protocol/permission.mjs",
    resolvedRoot
  );
  if (isValidPermissionProtocolModule(loaded)) {
    permissionProtocolCache.set(resolvedRoot, loaded);
  }
  return loaded;
}

// 与 packages/protocol/permission.mjs#ISOLATED_SANDBOX_BACKENDS 保持单一语义对齐（显式不含 ssh/host）
export const ISOLATED_SANDBOX_BACKENDS = new Set<string>(
  tryLoadPermissionProtocolSync()?.ISOLATED_SANDBOX_BACKENDS ?? FALLBACK_ISOLATED_SANDBOX_BACKENDS
);

export function isValidPermissionMode(value: unknown): value is PermissionMode {
  const proto = tryLoadPermissionProtocolSync();
  if (proto) return proto.isValidPermissionMode(value);
  return typeof value === "string" && VALID_MODES.has(value as PermissionMode);
}

export function getPermissionModeMeta(mode: PermissionMode): PermissionModeMeta {
  const proto = tryLoadPermissionProtocolSync();
  if (proto && typeof proto.getPermissionModeMeta === "function") {
    return proto.getPermissionModeMeta(mode);
  }
  return PERMISSION_MODES.find((item) => item.id === mode) ?? PERMISSION_MODES[0];
}

/**
 * 检测当前是否运行在隔离沙箱（bwrap / container / microvm）中。
 * 宿主机环境恒返回 false，从而强制封锁 bypass 模式。
 */
export function detectSandboxEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  options: {
    platform?: NodeJS.Platform;
    fileExists?: (filePath: string) => boolean;
    isKernelIsolated?: boolean | (() => boolean);
  } = {}
): boolean {
  const explicit = env.EQUAXIS_SANDBOXED?.trim().toLowerCase();
  if (explicit === "0" || explicit === "false" || explicit === "no") return false;

  const backend = env.EQUAXIS_SANDBOX_BACKEND?.trim().toLowerCase();
  if (backend && !ISOLATED_SANDBOX_BACKENDS.has(backend)) return false;

  // 拒绝轻信可轻易伪造的裸环境变量（如单独设置 EQUAXIS_SANDBOXED=1 / EQUAXIS_SANDBOX_BACKEND=bwrap / FIRECRACKER_VM），
  // 仅依据显式内核隔离回调或 Linux 容器凭证标记文件确认隔离身份，与 packages/sandbox/probe.mjs 对齐
  if (options.isKernelIsolated === true) return true;
  if (typeof options.isKernelIsolated === "function" && options.isKernelIsolated()) return true;

  const platform = options.platform ?? process.platform;
  const exists = options.fileExists ?? fs.existsSync;
  if (platform === "linux") {
    try {
      if (exists("/.dockerenv") || exists("/run/.containerenv")) return true;
      if (
        env.KUBERNETES_SERVICE_HOST?.trim() &&
        exists("/var/run/secrets/kubernetes.io/serviceaccount/token")
      ) {
        return true;
      }
      const containerEnv = env.container?.trim().toLowerCase();
      if (containerEnv && ISOLATED_SANDBOX_BACKENDS.has(containerEnv) && exists("/run/systemd/container")) {
        return true;
      }
    } catch {
      // catch-ok: Linux 容器特征探测异常按 Fail-Closed 返回 false，禁止非隔离 bypass
    }
  }

  return false;
}

export async function loadPolicyModule(repoRoot: string = resolveRepoRoot()): Promise<PolicyModule> {
  return await importRepoModule<PolicyModule>("src/policy.mjs", repoRoot);
}

/**
 * 将 7 档权限模式映射为 Equaxis Reliability 配置视图，委派至 `packages/protocol/permission.mjs`。
 */
export function projectReliabilityConfigForMode(
  baseReliabilityConfig: Record<string, unknown> = {},
  mode: PermissionMode,
  sandboxed: boolean
): Record<string, unknown> {
  const proto = tryLoadPermissionProtocolSync();
  if (proto) {
    return proto.projectReliabilityConfigForMode(baseReliabilityConfig, mode, sandboxed);
  }
  const safeBase =
    baseReliabilityConfig && typeof baseReliabilityConfig === "object" && !Array.isArray(baseReliabilityConfig)
      ? baseReliabilityConfig
      : {};
  const safeApproval =
    safeBase.approval && typeof safeBase.approval === "object" && !Array.isArray(safeBase.approval)
      ? safeBase.approval
      : {};
  const base = { ...safeBase, approval: { ...safeApproval } };
  if (mode === "bypass") {
    return {
      ...base,
      mode: sandboxed ? "audit" : "enforce",
      desktopPermissionMode: sandboxed ? "bypass" : "denied-bypass"
    };
  }
  if (mode === "zen") {
    return {
      ...base,
      mode: "audit",
      desktopPermissionMode: "zen",
      approval: {
        ...base.approval,
        highRiskBash: false,
        writesOutsideWorkspace: false,
        externalEditPolicy: "auto"
      }
    };
  }
  return {
    ...base,
    mode: "enforce",
    desktopPermissionMode: isValidPermissionMode(mode) ? mode : "default",
    ...(mode === "plan" ? { readOnly: true } : {}),
    ...(mode === "dontAsk" ? { headlessStrict: true } : {}),
    approval: {
      ...base.approval,
      highRiskBash: true,
      writesOutsideWorkspace: true,
      ...(mode === "plan" ? { externalEditPolicy: "deny" } : {})
    }
  };
}

function resolvePermissionOrgConstraints(
  explicit: PermissionModeOrgConstraints,
  reliabilityConfig?: Record<string, unknown>
): PermissionModeOrgConstraints {
  const embedded =
    reliabilityConfig &&
    typeof reliabilityConfig === "object" &&
    !Array.isArray(reliabilityConfig) &&
    reliabilityConfig.permissionModeConstraints &&
    typeof reliabilityConfig.permissionModeConstraints === "object" &&
    !Array.isArray(reliabilityConfig.permissionModeConstraints)
      ? (reliabilityConfig.permissionModeConstraints as PermissionModeOrgConstraints)
      : {};
  return {
    ...(Array.isArray(explicit.allowedPermissionModes)
      ? { allowedPermissionModes: explicit.allowedPermissionModes }
      : Array.isArray(embedded.allowedPermissionModes)
        ? { allowedPermissionModes: embedded.allowedPermissionModes }
        : {}),
    disableZen: explicit.disableZen === true || embedded.disableZen === true,
    disableBypass: explicit.disableBypass === true || embedded.disableBypass === true
  };
}

function checkModeAllowedByOrgPolicy(
  protocol: PermissionProtocolModule,
  mode: PermissionMode | string,
  constraints: PermissionModeOrgConstraints
): { allowed: boolean; reason?: string } {
  if (typeof protocol.isPermissionModeAllowed === "function") {
    return protocol.isPermissionModeAllowed(mode, constraints);
  }
  if (constraints.disableZen === true && mode === "zen") {
    return { allowed: false, reason: 'Permission mode "zen" is disabled by organization policy (disableZen=true)' };
  }
  if (constraints.disableBypass === true && mode === "bypass") {
    return { allowed: false, reason: 'Permission mode "bypass" is disabled by organization policy (disableBypass=true)' };
  }
  if (
    Array.isArray(constraints.allowedPermissionModes) &&
    !constraints.allowedPermissionModes.includes(mode as PermissionMode)
  ) {
    return { allowed: false, reason: `Permission mode "${String(mode)}" is blocked by organization policy` };
  }
  return { allowed: true };
}

/**
 * 校验权限模式切换：非隔离沙箱（!sandboxed）强制禁止切换 bypass，并执行组织级模式封禁。
 */
export async function validatePermissionModeChange(params: {
  requestedMode: PermissionMode;
  currentMode?: PermissionMode;
  reliabilityConfig?: Record<string, unknown>;
  sandboxed?: boolean;
  repoRoot?: string;
  allowedPermissionModes?: readonly PermissionMode[];
  disableZen?: boolean;
  disableBypass?: boolean;
}): Promise<PermissionCheckResult> {
  const [policy, protocol] = await Promise.all([
    loadPolicyModule(params.repoRoot),
    loadPermissionProtocolModule(params.repoRoot)
  ]);
  const sandboxed = params.sandboxed ?? detectSandboxEnvironment();
  const constraints = resolvePermissionOrgConstraints(
    {
      allowedPermissionModes: params.allowedPermissionModes,
      disableZen: params.disableZen,
      disableBypass: params.disableBypass
    },
    params.reliabilityConfig
  );
  const safeFallback: PermissionMode =
    params.currentMode &&
    params.currentMode !== "bypass" &&
    checkModeAllowedByOrgPolicy(protocol, params.currentMode, constraints).allowed
      ? params.currentMode
      : ((["default", "plan", "dontAsk", "acceptEdits", "auto", "bypass"] as PermissionMode[]).find(
          (candidate) =>
            !(candidate === "bypass" && !sandboxed) &&
            checkModeAllowedByOrgPolicy(protocol, candidate, constraints).allowed
        ) ?? "default");

  if (!protocol.isValidPermissionMode(params.requestedMode)) {
    const projected = protocol.projectReliabilityConfigForMode(
      params.reliabilityConfig,
      safeFallback,
      sandboxed
    );
    return {
      ok: false,
      mode: safeFallback,
      reason: `Unsupported permission mode: ${String(params.requestedMode)}`,
      policyRuleVersion: policy.policyRuleVersion(projected),
      sandboxed
    };
  }

  const orgPolicyCheck = checkModeAllowedByOrgPolicy(protocol, params.requestedMode, constraints);
  if (!orgPolicyCheck.allowed) {
    const projected = protocol.projectReliabilityConfigForMode(
      params.reliabilityConfig,
      safeFallback,
      sandboxed
    );
    return {
      ok: false,
      mode: safeFallback,
      reason: orgPolicyCheck.reason ?? "Permission mode blocked by organization policy",
      policyRuleVersion: policy.policyRuleVersion(projected),
      sandboxed
    };
  }

  if (params.requestedMode === "bypass" && !sandboxed) {
    const projected = protocol.projectReliabilityConfigForMode(
      params.reliabilityConfig,
      safeFallback,
      false
    );
    return {
      ok: false,
      mode: safeFallback,
      reason:
        "Bypass mode is forbidden on host: requires an isolated bwrap/container/os-sandbox (!sandboxed).",
      policyRuleVersion: policy.policyRuleVersion(projected),
      sandboxed: false
    };
  }

  const projected = protocol.projectReliabilityConfigForMode(
    params.reliabilityConfig,
    params.requestedMode,
    sandboxed
  );
  return {
    ok: true,
    mode: params.requestedMode,
    policyRuleVersion: policy.policyRuleVersion(projected),
    sandboxed
  };
}

/**
 * 基于 `src/policy.mjs` 分类结果与 `packages/protocol/permission.mjs` 单一事实源进行 7 档权限策略判定。
 */
export async function evaluateToolPermission(params: {
  mode: PermissionMode;
  toolName: string;
  input: Record<string, unknown>;
  reliabilityConfig: Record<string, unknown>;
  cwd: string;
  sandboxed?: boolean;
  repoRoot?: string;
  allowedPermissionModes?: readonly PermissionMode[];
  disableZen?: boolean;
  disableBypass?: boolean;
}): Promise<ToolPermissionEvaluation> {
  const [policy, protocol] = await Promise.all([
    loadPolicyModule(params.repoRoot),
    loadPermissionProtocolModule(params.repoRoot)
  ]);
  const sandboxed = params.sandboxed ?? detectSandboxEnvironment();
  const constraints = resolvePermissionOrgConstraints(
    {
      allowedPermissionModes: params.allowedPermissionModes,
      disableZen: params.disableZen,
      disableBypass: params.disableBypass
    },
    params.reliabilityConfig
  );
  const safeMode = protocol.isValidPermissionMode(params.mode) ? params.mode : "default";
  const projected = protocol.projectReliabilityConfigForMode(
    params.reliabilityConfig,
    safeMode,
    sandboxed
  );
  const ruleVersion = policy.policyRuleVersion(projected);

  const orgPolicyAllowed = checkModeAllowedByOrgPolicy(protocol, params.mode, constraints).allowed;
  if (!protocol.isValidPermissionMode(params.mode) || !orgPolicyAllowed || (params.mode === "bypass" && !sandboxed)) {
    const earlyDenied = protocol.evaluateDesktopPermissionMode({
      mode: params.mode,
      toolName: params.toolName,
      input: params.input,
      sandboxed,
      allowedPermissionModes: constraints.allowedPermissionModes,
      disableZen: constraints.disableZen,
      disableBypass: constraints.disableBypass
    });
    return {
      ...earlyDenied,
      policyRuleVersion: ruleVersion
    };
  }

  const validationError = policy.validateToolInput(params.toolName, params.input);
  if (validationError) {
    return {
      allowed: false,
      decision: "deny",
      mode: params.mode,
      risk: policy.RISK.BLOCKED,
      reason: `Invalid input for ${params.toolName}: ${validationError.message}`,
      policyRuleVersion: ruleVersion,
      sandboxed
    };
  }

  const classification = policy.classifyToolCall(
    params.toolName,
    params.input,
    projected,
    params.cwd
  );
  // multi_edit 支持 input.path 以及 input.files / input.edits 数组中的路径列表，任一路径越界均标记为工作区外编辑
  const candidatePaths: string[] = [];
  if (typeof params.input?.path === "string" && params.input.path.trim()) {
    candidatePaths.push(params.input.path);
  }
  for (const list of [params.input?.files, params.input?.edits]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (entry && typeof entry === "object") {
        const rec = entry as Record<string, unknown>;
        if (typeof rec.path === "string" && rec.path.trim()) {
          candidatePaths.push(rec.path);
        } else if (typeof rec.file_path === "string" && rec.file_path.trim()) {
          candidatePaths.push(rec.file_path);
        }
      }
    }
  }
  const isOutside = candidatePaths.some((p) => policy.isOutsideWorkspace(p, params.cwd));

  const evaluated = protocol.evaluateDesktopPermissionMode({
    mode: params.mode,
    toolName: params.toolName,
    input: params.input,
    classification,
    sandboxed,
    isOutsideWorkspace: isOutside,
    allowedPermissionModes: constraints.allowedPermissionModes,
    disableZen: constraints.disableZen,
    disableBypass: constraints.disableBypass
  });

  return {
    ...evaluated,
    policyRuleVersion: ruleVersion
  };
}

/**
 * Plan Mode 只读探索约束提示词，发送给 Agent 时注入约束与计划产出结构。
 */
export function buildPlanModeSystemConstraint(): string {
  return [
    "<equaxis_plan_mode>",
    "You are currently in **Plan Mode** (strict read-only exploration).",
    "Rules:",
    "- Do NOT modify files, create files, delete files, install dependencies, or run mutating git/shell commands.",
    "- Only perform read-only inspection (reading files, searching symbols/code, checking git status/diff).",
    "- Produce a concise, concrete implementation plan specifying target files, step-by-step changes, edge cases, and verification commands.",
    "- Wait for explicit user confirmation before executing any modifications.",
    "</equaxis_plan_mode>"
  ].join("\n");
}

function safeCodeFence(snippet: string): string {
  const matches = snippet.match(/`+/g);
  const maxRun = matches ? Math.max(...matches.map((m) => m.length)) : 0;
  return "`".repeat(Math.max(3, maxRun + 1));
}

/**
 * 将用户在 Diff 视图中添加的行内评审评论格式化为结构化 Prompt 上下文。
 */
export function formatInlineReviewCommentsForPrompt(
  comments: readonly InlineReviewComment[] | undefined | null
): string {
  if (!Array.isArray(comments) || comments.length === 0) return "";

  const sorted = [...comments].sort((a, b) => {
    const fileCmp = String(a.filePath).localeCompare(String(b.filePath));
    if (fileCmp !== 0) return fileCmp;
    if (a.line !== b.line) return a.line - b.line;
    return (a.createdAt ?? 0) - (b.createdAt ?? 0);
  });

  const sections: string[] = [
    "## Inline Diff Review Comments",
    "Please address each inline review comment below accurately at its referenced file and line:"
  ];

  sorted.forEach((comment, idx) => {
    const sideLabel = comment.side === "old" ? "old" : "new";
    sections.push(`\n### ${idx + 1}. \`${comment.filePath}\` (${sideLabel}:L${comment.line})`);
    if (comment.codeSnippet && comment.codeSnippet.trim().length > 0) {
      const fence = safeCodeFence(comment.codeSnippet);
      sections.push(fence);
      sections.push(comment.codeSnippet.trimEnd());
      sections.push(fence);
    }
    sections.push(`Review comment: ${String(comment.body ?? "").trim()}`);
  });

  return sections.join("\n");
}
