import type { DesktopSessionInfo } from "@shared/protocol";
import type { Locale } from "./i18n";
import type { DesktopState, UpdateSessionTaskInput } from "../store/slices/types";
import { matchingSession } from "./task-center";
import { createBuiltinWorkflows, WORKFLOW_UI_COPY } from "./workflow-presets";

export type WorkflowStepKind = "plan" | "implement" | "verify" | "review" | "custom";
export type WorkflowIconKey =
  | "develop"
  | "refactor"
  | "debug"
  | "test"
  | "research"
  | "writing"
  | "data"
  | "rsi"
  | "custom";

export interface WorkflowInputField {
  key: string;
  label: string;
  placeholder?: string;
  defaultValue?: string;
  required?: boolean;
}

export interface WorkflowStep {
  id: string;
  title: string;
  kind: WorkflowStepKind;
  enabled: boolean;
  prompt: string;
  verifyCommand?: string;
  gateHint?: string;
  pauseBefore?: boolean;
}

export interface WorkflowDefinition {
  id: string;
  name: string;
  description: string;
  icon: WorkflowIconKey;
  builtin?: boolean;
  inputs: WorkflowInputField[];
  steps: WorkflowStep[];
  isolatedWorktree?: boolean;
  updatedAt?: string;
}

export interface CompiledWorkflowStep {
  id: string;
  index: number;
  total: number;
  title: string;
  kind: WorkflowStepKind;
  prompt: string;
  verifyCommand?: string;
  pauseBefore: boolean;
}

export interface WorkflowRunRecord {
  id: string;
  workflowId: string;
  workflowName: string;
  sessionId: string;
  cwd: string;
  stepCount: number;
  gated: boolean;
  isolatedWorktree: boolean;
  values: Record<string, string>;
  launchedAt: string;
}

export interface WorkflowLaunchOptions {
  target: "new-session" | "current-session";
  cwd: string;
  session?: DesktopSessionInfo;
  isolatedWorktree?: boolean;
  pauseAfterFirst?: boolean;
  locale: Locale;
}

export interface WorkflowLaunchResult {
  ok: boolean;
  reason?: "missing-required" | "no-steps" | "no-session" | "dispatch-failed";
  missingFields?: string[];
  sessionId?: string;
  stepCount?: number;
  gated?: boolean;
}

export type WorkflowLaunchStore = Pick<
  DesktopState,
  | "sessions"
  | "activeSessionId"
  | "activeSessionCwd"
  | "cwd"
  | "streamingSessionIds"
  | "createSession"
  | "renameSession"
  | "sendPrompt"
  | "enqueuePrompt"
  | "setQueueHold"
  | "setSidebarView"
> & {
  updateSessionTask?: DesktopState["updateSessionTask"];
};

const STORE_PREFIX = "equaxis.workflows.v2.";
const HISTORY_KEY = "equaxis.workflow.history.v1";
const LEGACY_PREFIX = "equaxis.workflow.v1.";
const MAX_HISTORY = 12;

/** 提取模板字符串中的 {{var}} 变量名列表（去重保序） */
export function extractTemplateVariables(workflow: Pick<WorkflowDefinition, "steps">): string[] {
  const seen = new Set<string>();
  const vars: string[] = [];
  const regex = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
  for (const step of workflow.steps) {
    for (const text of [step.prompt, step.verifyCommand ?? "", step.gateHint ?? ""]) {
      let match: RegExpExecArray | null;
      while ((match = regex.exec(text)) !== null) {
        const key = match[1];
        if (!seen.has(key)) {
          seen.add(key);
          vars.push(key);
        }
      }
    }
  }
  return vars;
}

/** 对单段文本执行 {{var}} 模板替换，空值自动清理冗余空行 */
export function interpolateWorkflowText(template: string, values: Record<string, string>): string {
  const replaced = template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_full, key: string) => {
    const val = values[key];
    return typeof val === "string" ? val.trim() : "";
  });
  return replaced
    .split("\n")
    .filter((line) => !/^(?:Scope hint|Context|Priority edge cases|参考范围|线索|重点场景|重构目标|Goal)\s*[:：]\s*$/i.test(line.trim()))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 构造参数默认值映射 */
export function buildDefaultInputValues(workflow: WorkflowDefinition): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of workflow.inputs) {
    values[field.key] = field.defaultValue ?? "";
  }
  return values;
}

/** 校验必填参数与可用步骤 */
export function validateWorkflowRun(
  workflow: WorkflowDefinition,
  values: Record<string, string>
): { ok: true } | { ok: false; reason: "missing-required" | "no-steps"; missingFields: string[] } {
  const enabledSteps = workflow.steps.filter((step) => step.enabled && step.prompt.trim().length > 0);
  if (enabledSteps.length === 0) {
    return { ok: false, reason: "no-steps", missingFields: [] };
  }
  const missingFields = workflow.inputs
    .filter((field) => field.required && !(values[field.key] ?? "").trim())
    .map((field) => field.label || field.key);
  if (missingFields.length > 0) {
    return { ok: false, reason: "missing-required", missingFields };
  }
  return { ok: true };
}

/** 将结构化工作流编译为有序多阶段执行提示词列表 */
export function compileWorkflowPipeline(
  workflow: WorkflowDefinition,
  values: Record<string, string>,
  locale: Locale
): CompiledWorkflowStep[] {
  const enabledSteps = workflow.steps.filter((step) => step.enabled && step.prompt.trim().length > 0);
  const total = enabledSteps.length;
  const isEn = locale === "en";
  return enabledSteps.map((step, idx) => {
    const body = interpolateWorkflowText(step.prompt, values);
    const verifyCmd = step.verifyCommand ? interpolateWorkflowText(step.verifyCommand, values) : "";
    const gate = step.gateHint ? interpolateWorkflowText(step.gateHint, values) : "";
    const header = `[Workflow: ${workflow.name} · Stage ${idx + 1}/${total}: ${step.title}]`;
    const sections = [header];
    if (gate) {
      sections.push(isEn ? `Guardrail: ${gate}` : `阶段约束：${gate}`);
    }
    sections.push(body);
    if (verifyCmd) {
      sections.push(
        isEn
          ? `Required verification command: \`${verifyCmd}\`\nRun this command, inspect real stdout/stderr and exit code, and fix failures before finishing this stage.`
          : `强制验收命令：\`${verifyCmd}\`\n请实际运行该命令并核验真实输出与退出码；若未通过须先定位修复再结束本阶段。`
      );
    }
    if (idx + 1 < total) {
      const nextStep = enabledSteps[idx + 1];
      sections.push(
        isEn
          ? `Next queued stage (${idx + 2}/${total}): ${nextStep.title}. Keep this stage focused and conclude cleanly so the pipeline can advance.`
          : `下一排队阶段（${idx + 2}/${total}）：${nextStep.title}。请聚焦本阶段目标并清晰收尾，便于流水线自动推进。`
      );
    }
    return {
      id: step.id,
      index: idx + 1,
      total,
      title: step.title,
      kind: step.kind,
      prompt: sections.join("\n\n"),
      ...(verifyCmd ? { verifyCommand: verifyCmd } : {}),
      pauseBefore: Boolean(step.pauseBefore)
    };
  });
}

/** 将多阶段工作流合并为单份可读指令文本（供复制或「合并写入草稿」备选使用） */
export function compileWorkflowToSinglePrompt(
  workflow: WorkflowDefinition,
  values: Record<string, string>,
  locale: Locale
): string {
  const steps = compileWorkflowPipeline(workflow, values, locale);
  return steps.map((s) => s.prompt).join("\n\n---\n\n");
}

function isValidStepKind(value: unknown): value is WorkflowStepKind {
  return value === "plan" || value === "implement" || value === "verify" || value === "review" || value === "custom";
}

function isValidIcon(value: unknown): value is WorkflowIconKey {
  return (
    value === "develop" ||
    value === "refactor" ||
    value === "debug" ||
    value === "test" ||
    value === "research" ||
    value === "writing" ||
    value === "data" ||
    value === "rsi" ||
    value === "custom"
  );
}

/** 校验并归一化单个工作流定义（用于本地反序列化与 JSON 导入） */
export function normalizeWorkflowDefinition(raw: unknown): WorkflowDefinition | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!name || !Array.isArray(obj.steps)) return null;
  const steps: WorkflowStep[] = [];
  for (let i = 0; i < obj.steps.length; i += 1) {
    const s = obj.steps[i];
    if (!s || typeof s !== "object" || Array.isArray(s)) continue;
    const item = s as Record<string, unknown>;
    const title = typeof item.title === "string" ? item.title.trim() : "";
    const prompt = typeof item.prompt === "string" ? item.prompt : "";
    if (!title && !prompt.trim()) continue;
    steps.push({
      id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : `step-${i + 1}`,
      title: title || `Stage ${i + 1}`,
      kind: isValidStepKind(item.kind) ? item.kind : "custom",
      enabled: typeof item.enabled === "boolean" ? item.enabled : true,
      prompt,
      ...(typeof item.verifyCommand === "string" && item.verifyCommand.trim()
        ? { verifyCommand: item.verifyCommand.trim() }
        : {}),
      ...(typeof item.gateHint === "string" && item.gateHint.trim()
        ? { gateHint: item.gateHint.trim() }
        : {}),
      ...(typeof item.pauseBefore === "boolean" ? { pauseBefore: item.pauseBefore } : {})
    });
  }
  if (steps.length === 0) return null;
  const inputs: WorkflowInputField[] = [];
  if (Array.isArray(obj.inputs)) {
    for (const rawInput of obj.inputs) {
      if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) continue;
      const item = rawInput as Record<string, unknown>;
      const key = typeof item.key === "string" ? item.key.trim().replace(/[^a-zA-Z0-9_.-]/g, "") : "";
      if (!key) continue;
      inputs.push({
        key,
        label: typeof item.label === "string" && item.label.trim() ? item.label.trim() : key,
        ...(typeof item.placeholder === "string" ? { placeholder: item.placeholder } : {}),
        ...(typeof item.defaultValue === "string" ? { defaultValue: item.defaultValue } : {}),
        ...(typeof item.required === "boolean" ? { required: item.required } : {})
      });
    }
  }
  const id =
    typeof obj.id === "string" && obj.id.trim()
      ? obj.id.trim()
      : `wf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  return {
    id,
    name: name.slice(0, 80),
    description: typeof obj.description === "string" ? obj.description.slice(0, 240) : "",
    icon: isValidIcon(obj.icon) ? obj.icon : "custom",
    builtin: Boolean(obj.builtin),
    inputs,
    steps,
    isolatedWorktree: Boolean(obj.isolatedWorktree),
    ...(typeof obj.updatedAt === "string" ? { updatedAt: obj.updatedAt } : {})
  };
}

/** 加载工作流列表（合并内置默认 + v2 自定义 + 兼容旧版 v1 文本编辑） */
export function loadWorkflowDefinitions(locale: Locale, storage: Pick<Storage, "getItem"> | null = globalThis.localStorage ?? null): WorkflowDefinition[] {
  const builtins = createBuiltinWorkflows(locale);
  if (!storage) return builtins;
  try {
    const raw = storage.getItem(STORE_PREFIX + locale);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const byId = new Map<string, WorkflowDefinition>();
        for (const item of parsed) {
          const norm = normalizeWorkflowDefinition(item);
          if (norm) byId.set(norm.id, norm);
        }
        // 确保所有内置工作流始终存在，用户改写过的覆盖默认版本，自定义工作流附加在后
        const merged: WorkflowDefinition[] = [];
        for (const b of builtins) {
          const override = byId.get(b.id);
          merged.push(override ? { ...override, builtin: true, icon: b.icon } : b);
          byId.delete(b.id);
        }
        for (const custom of byId.values()) {
          merged.push({ ...custom, builtin: false });
        }
        return merged;
      }
    }
  } catch {
    /* catch-ok: 本地存储不可用或损坏时自动回退内置默认工作流 */
  }

  // 向下兼容旧版单条模板编辑：若用户之前保存过旧版文本，自动迁移到对应内置工作流的首步
  try {
    return builtins.map((wf) => {
      const legacy = storage.getItem(LEGACY_PREFIX + locale + "." + wf.id);
      if (!legacy?.trim()) return wf;
      const [first, ...rest] = wf.steps;
      return { ...wf, steps: [{ ...first, prompt: legacy }, ...rest] };
    });
  } catch {
    /* catch-ok: 旧版存储不可读时直接返回内置默认工作流 */
    return builtins;
  }
}

/** 持久化工作流列表到本地存储 */
export function saveWorkflowDefinitions(
  locale: Locale,
  workflows: readonly WorkflowDefinition[],
  storage: Pick<Storage, "setItem"> | null = globalThis.localStorage ?? null
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(STORE_PREFIX + locale, JSON.stringify(workflows));
    return true;
  } catch {
    return false;
  }
}

/** 生成密码学安全短随机后缀（消除 Math.random 静态告警） */
export function generateWorkflowRandomSuffix(length = 6): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
    const bytes = new Uint8Array(Math.ceil(length / 2) + 1);
    cryptoApi.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").slice(0, length);
  }
  if (cryptoApi && typeof cryptoApi.randomUUID === "function") {
    return cryptoApi.randomUUID().replace(/-/g, "").slice(0, length);
  }
  return Date.now().toString(36).slice(-length);
}

export function createBlankWorkflow(locale: Locale): WorkflowDefinition {
  const copy = WORKFLOW_UI_COPY[locale];
  const uid = `wf-${Date.now().toString(36)}-${generateWorkflowRandomSuffix(6)}`;
  return {
    id: uid,
    name: copy.workflowNameDefault,
    description: copy.workflowDescDefault,
    icon: "custom",
    builtin: false,
    isolatedWorktree: false,
    inputs: [
      { key: "target", label: locale === "en" ? "Target" : "目标对象", placeholder: locale === "en" ? "Module or task" : "模块或任务描述", required: true },
      { key: "verifyCmd", label: locale === "en" ? "Verify command" : "验收命令", defaultValue: "npm test" }
    ],
    steps: [
      {
        id: `${uid}-s1`,
        title: copy.kindPlan,
        kind: "plan",
        enabled: true,
        prompt: locale === "en" ? "Analyze {{target}} and outline an actionable implementation plan." : "分析「{{target}}」现状，列出清晰可执行的实现方案与验收标准。"
      },
      {
        id: `${uid}-s2`,
        title: copy.kindImplement,
        kind: "implement",
        enabled: true,
        prompt: locale === "en" ? "Implement the plan for {{target}} with clean, scoped changes." : "按方案实施「{{target}}」，保持改动干净聚焦。"
      },
      {
        id: `${uid}-s3`,
        title: copy.kindVerify,
        kind: "verify",
        enabled: true,
        verifyCommand: "{{verifyCmd}}",
        prompt: locale === "en" ? "Run verification and confirm all checks pass." : "运行验收命令并汇报真实结果。"
      }
    ],
    updatedAt: new Date().toISOString()
  };
}

export function duplicateWorkflow(source: WorkflowDefinition, locale: Locale): WorkflowDefinition {
  const copy = WORKFLOW_UI_COPY[locale];
  const uid = `wf-${Date.now().toString(36)}-${generateWorkflowRandomSuffix(6)}`;
  return {
    ...source,
    id: uid,
    name: `${source.name}${copy.copySuffix}`.slice(0, 80),
    icon: "custom",
    builtin: false,
    inputs: source.inputs.map((i) => ({ ...i })),
    steps: source.steps.map((s, idx) => ({ ...s, id: `${uid}-s${idx + 1}` })),
    updatedAt: new Date().toISOString()
  };
}

export function exportWorkflowJson(workflow: WorkflowDefinition): string {
  const { builtin: _builtin, ...portable } = workflow;
  return JSON.stringify(portable, null, 2);
}

export function importWorkflowJson(raw: string): WorkflowDefinition | null {
  try {
    const parsed = JSON.parse(raw);
    const norm = normalizeWorkflowDefinition(parsed);
    if (!norm) return null;
    return {
      ...norm,
      id: `wf-imp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      builtin: false,
      icon: "custom",
      updatedAt: new Date().toISOString()
    };
  } catch {
    return null;
  }
}

export function loadWorkflowHistory(storage: Pick<Storage, "getItem"> | null = globalThis.localStorage ?? null): WorkflowRunRecord[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, MAX_HISTORY) : [];
  } catch {
    /* catch-ok: 运行历史不可读时回退为空数组 */
    return [];
  }
}

export function appendWorkflowHistory(
  record: WorkflowRunRecord,
  storage: Pick<Storage, "getItem" | "setItem"> | null = globalThis.localStorage ?? null
): WorkflowRunRecord[] {
  const prev = loadWorkflowHistory(storage);
  const next = [record, ...prev.filter((r) => r.id !== record.id)].slice(0, MAX_HISTORY);
  try {
    storage?.setItem(HISTORY_KEY, JSON.stringify(next));
  } catch {
    /* catch-ok: 本地存储写满时仍保留内存历史不阻断流程 */
  }
  return next;
}

/**
 * 将编译后的多阶段工作流流水线映射为会话 Task Graph 写入载荷：
 * objective = workflow.name，focus = 第 1 阶段标题，
 * 第 1 阶段置为 in_progress，第 2..N 阶段置为 pending 且 blockedBy 指向前驱阶段 ID。
 */
export function buildWorkflowTaskGraphInput(
  workflow: Pick<WorkflowDefinition, "name">,
  steps: readonly CompiledWorkflowStep[],
  sessionId: string,
  cwd: string
): UpdateSessionTaskInput {
  const usedIds = new Set<string>();
  const stageIds = steps.map((step, idx) => {
    const raw = typeof step.id === "string" ? step.id.trim() : "";
    const base = raw || `wf-stage-${idx + 1}`;
    let candidate = base;
    let suffix = 2;
    while (usedIds.has(candidate)) {
      candidate = `${base}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(candidate);
    return candidate;
  });

  const items = steps.map((step, idx) => ({
    id: stageIds[idx],
    title: step.title,
    status: (idx === 0 ? "in_progress" : "pending") as "in_progress" | "pending",
    blockedBy: idx === 0 ? [] : [stageIds[idx - 1]]
  }));

  return {
    sessionId,
    cwd,
    objective: workflow.name,
    focus: steps[0]?.title,
    items
  };
}

/**
 * 真正启动多阶段工作流流水线：
 * 1. 校验必填参数与启用步骤，编译有序多阶段提示词；
 * 2. 按需创建独立会话（可选独立 Git Worktree 隔离）并自动命名，或校验复用当前会话；
 * 3. 第 1 阶段立即触发 sendPrompt（会话空闲时），第 2..N 阶段顺序写入持久化队列，支持首步/步骤前暂停门控；
 * 4. 若 store.updateSessionTask 可用，将编译后的多阶段流水线写入会话 SessionTaskGraph 以联动底部 TodoProgressDock；
 * 5. 切换回会话视图并写入运行历史记录。
 */
export async function launchWorkflowPipeline(
  store: WorkflowLaunchStore,
  workflow: WorkflowDefinition,
  values: Record<string, string>,
  options: WorkflowLaunchOptions
): Promise<WorkflowLaunchResult> {
  const validation = validateWorkflowRun(workflow, values);
  if (!validation.ok) {
    return { ok: false, reason: validation.reason, missingFields: validation.missingFields };
  }
  const steps = compileWorkflowPipeline(workflow, values, options.locale);
  if (steps.length === 0) return { ok: false, reason: "no-steps" };

  let targetSession: DesktopSessionInfo | null = null;
  if (options.target === "new-session") {
    if (!options.cwd) return { ok: false, reason: "no-session" };
    targetSession = await store.createSession({
      cwd: options.cwd,
      isolatedWorktree: Boolean(options.isolatedWorktree),
      mode: "code"
    });
    if (!targetSession) return { ok: false, reason: "dispatch-failed" };
    const summaryVal = workflow.inputs.map((f) => (values[f.key] ?? "").trim()).find(Boolean) ?? "";
    const sessionTitle = summaryVal
      ? `${workflow.name} · ${summaryVal.replace(/\s+/g, " ").slice(0, 36)}`
      : workflow.name;
    try {
      await store.renameSession(targetSession.id, sessionTitle);
    } catch {
      /* catch-ok: 会话自动命名失败不影响工作流执行 */
    }
  } else {
    const candidate = options.session;
    if (
      !candidate ||
      store.cwd !== options.cwd ||
      candidate.id !== store.activeSessionId ||
      !matchingSession(store, candidate) ||
      (store.activeSessionCwd && store.activeSessionCwd !== candidate.cwd)
    ) {
      return { ok: false, reason: "no-session" };
    }
    targetSession = candidate;
  }

  const sessionId = targetSession.id;
  const expectedCwd = targetSession.cwd || options.cwd;
  const isBusy =
    Boolean(targetSession.isRunning) || store.streamingSessionIds.includes(sessionId);

  const shouldGateAfterFirst =
    steps.length > 1 && (Boolean(options.pauseAfterFirst) || Boolean(steps[1]?.pauseBefore));

  if (!isBusy) {
    // 先点火启动第 1 阶段，确保会话立即进入 running/streaming 态，避免后续入队触发微任务抢跑乱序
    const sent = await store.sendPrompt(steps[0].prompt, [], {
      targetSessionId: sessionId,
      expectedCwd
    });
    if (sent === false) return { ok: false, reason: "dispatch-failed", sessionId };

    for (let i = 1; i < steps.length; i += 1) {
      const queued = store.enqueuePrompt({
        sessionId,
        ownerCwd: expectedCwd,
        text: steps[i].prompt
      });
      if (!queued) return { ok: false, reason: "dispatch-failed", sessionId };
    }
    if (shouldGateAfterFirst) {
      store.setQueueHold(sessionId, "manual");
    }
  } else {
    for (let i = 0; i < steps.length; i += 1) {
      const queued = store.enqueuePrompt({
        sessionId,
        ownerCwd: expectedCwd,
        text: steps[i].prompt
      });
      if (!queued) return { ok: false, reason: "dispatch-failed", sessionId };
    }
    if (shouldGateAfterFirst || Boolean(steps[0]?.pauseBefore)) {
      store.setQueueHold(sessionId, "manual");
    }
  }

  if (typeof store.updateSessionTask === "function") {
    try {
      await store.updateSessionTask(
        buildWorkflowTaskGraphInput(workflow, steps, sessionId, expectedCwd)
      );
    } catch {
      /* catch-ok: 任务图同步失败不阻断工作流主派发 */
    }
  }

  store.setSidebarView("sessions");
  return {
    ok: true,
    sessionId,
    stepCount: steps.length,
    gated: shouldGateAfterFirst
  };
}
