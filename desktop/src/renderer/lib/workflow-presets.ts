import type { Locale } from "./i18n";
import type { WorkflowDefinition } from "./workflow-engine";

export interface WorkflowUiCopy {
  libraryTitle: string;
  newWorkflow: string;
  duplicate: string;
  deleteWorkflow: string;
  resetBuiltin: string;
  importJson: string;
  exportJson: string;
  importPlaceholder: string;
  importApply: string;
  importInvalid: string;
  builtinTag: string;
  customTag: string;
  stepsCount: string;
  modeRun: string;
  modeEdit: string;
  inputsSection: string;
  noInputsHint: string;
  requiredTag: string;
  runTargetLabel: string;
  targetNewSession: string;
  targetCurrentSession: string;
  isolatedWorktree: string;
  isolatedWorktreeHint: string;
  stepGate: string;
  stepGateHint: string;
  previewTitle: string;
  launchBtn: string;
  launchingBtn: string;
  appendDraftBtn: string;
  copyMergedBtn: string;
  missingRequired: string;
  noEnabledSteps: string;
  noTargetSession: string;
  launchFailed: string;
  launchedNotice: string;
  draftAdded: string;
  copiedNotice: string;
  savedNotice: string;
  resetNotice: string;
  importedNotice: string;
  exportedNotice: string;
  deletedNotice: string;
  metaName: string;
  metaDesc: string;
  inputsEditorTitle: string;
  addInputBtn: string;
  inputKeyPh: string;
  inputLabelPh: string;
  inputDefaultPh: string;
  stepsEditorTitle: string;
  addStepBtn: string;
  stepTitlePh: string;
  stepPromptPh: string;
  stepVerifyPh: string;
  stepGatePh: string;
  stepPauseBefore: string;
  moveUpAria: string;
  moveDownAria: string;
  removeStepAria: string;
  removeInputAria: string;
  kindPlan: string;
  kindImplement: string;
  kindVerify: string;
  kindReview: string;
  kindCustom: string;
  historyTitle: string;
  historyEmpty: string;
  reuseParams: string;
  openSession: string;
  gateBadge: string;
  verifyBadge: string;
  autoAdvanceHint: string;
  saveChangesBtn: string;
  cancelBtn: string;
  workflowNameDefault: string;
  workflowDescDefault: string;
  newStepTitle: string;
  copySuffix: string;
}

export const WORKFLOW_UI_COPY: Record<Locale, WorkflowUiCopy> = {
  zh: {
    libraryTitle: "工作流流水线",
    newWorkflow: "新建工作流",
    duplicate: "复制为自定义",
    deleteWorkflow: "删除",
    resetBuiltin: "恢复默认",
    importJson: "导入 JSON",
    exportJson: "导出 JSON",
    importPlaceholder: "粘贴导出的工作流 JSON 定义...",
    importApply: "导入并选中",
    importInvalid: "工作流 JSON 格式无效，须包含 name 与至少 1 个有效 step。",
    builtinTag: "内置",
    customTag: "自定义",
    stepsCount: "{enabled}/{total} 阶段",
    modeRun: "参数与执行",
    modeEdit: "编排阶段",
    inputsSection: "运行参数（自动注入各阶段 {{变量}}）",
    noInputsHint: "该工作流未声明参数，可直接启动执行。",
    requiredTag: "必填",
    runTargetLabel: "执行方式",
    targetNewSession: "新建独立会话执行",
    targetCurrentSession: "在当前会话顺序执行",
    isolatedWorktree: "隔离 Git Worktree",
    isolatedWorktreeHint: "在独立分支工作树中执行，避免污染主工作区",
    stepGate: "首步完成后暂停确认",
    stepGateHint: "第 1 阶段跑完后暂停队列，确认方案/结果后再放行后续阶段",
    previewTitle: "编译后多阶段执行预览",
    launchBtn: "启动多阶段工作流 ({count} 步)",
    launchingBtn: "正在启动流水线...",
    appendDraftBtn: "合并写入草稿",
    copyMergedBtn: "复制完整指令",
    missingRequired: "请先填写必填参数：{fields}",
    noEnabledSteps: "请至少启用 1 个执行阶段。",
    noTargetSession: "当前没有可复用的活跃会话，请切换为「新建独立会话执行」或先选中会话。",
    launchFailed: "启动工作流失败，请检查当前工作区与会话状态。",
    launchedNotice: "工作流已启动：共 {steps} 阶段{gated}",
    draftAdded: "已合并写入当前会话草稿",
    copiedNotice: "已复制编译后的工作流指令",
    savedNotice: "工作流编排已保存",
    resetNotice: "已恢复内置默认编排",
    importedNotice: "工作流已导入",
    exportedNotice: "工作流 JSON 已复制到剪贴板",
    deletedNotice: "自定义工作流已删除",
    metaName: "工作流名称",
    metaDesc: "用途说明",
    inputsEditorTitle: "参数插槽（在步骤中使用 {{key}} 引用）",
    addInputBtn: "添加参数",
    inputKeyPh: "变量名，如 target",
    inputLabelPh: "显示名称，如 目标模块",
    inputDefaultPh: "默认值（可选）",
    stepsEditorTitle: "执行阶段（按顺序自动推进，可单独开关或设门控）",
    addStepBtn: "添加阶段",
    stepTitlePh: "阶段名称",
    stepPromptPh: "该阶段发送给 Agent 的指令，支持 {{变量}} 替换...",
    stepVerifyPh: "强制验收命令（可选，如 npm test）",
    stepGatePh: "阶段约束/退出条件（可选，如 仅只读探索勿改文件）",
    stepPauseBefore: "执行本步前暂停确认",
    moveUpAria: "上移阶段",
    moveDownAria: "下移阶段",
    removeStepAria: "删除阶段",
    removeInputAria: "删除参数",
    kindPlan: "规划",
    kindImplement: "实现",
    kindVerify: "验证",
    kindReview: "审查",
    kindCustom: "自定义",
    historyTitle: "最近运行",
    historyEmpty: "尚未从此工作台启动过工作流。",
    reuseParams: "回填参数",
    openSession: "查看会话",
    gateBadge: "含暂停门控",
    verifyBadge: "含验收命令",
    autoAdvanceHint: "第 1 步立即启动，第 2–N 步写入会话持久化队列，每步结束后自动顺序推进（可随时暂停、改写或跳过）。",
    saveChangesBtn: "保存编排",
    cancelBtn: "取消",
    workflowNameDefault: "自定义工作流",
    workflowDescDefault: "按需编排的多阶段任务流水线",
    newStepTitle: "新增阶段",
    copySuffix: "（副本）"
  },
  en: {
    libraryTitle: "Workflow Pipelines",
    newWorkflow: "New workflow",
    duplicate: "Duplicate",
    deleteWorkflow: "Delete",
    resetBuiltin: "Reset default",
    importJson: "Import JSON",
    exportJson: "Export JSON",
    importPlaceholder: "Paste exported workflow JSON...",
    importApply: "Import & select",
    importInvalid: "Invalid workflow JSON: requires a name and at least one valid step.",
    builtinTag: "Built-in",
    customTag: "Custom",
    stepsCount: "{enabled}/{total} stages",
    modeRun: "Configure & Run",
    modeEdit: "Edit Stages",
    inputsSection: "Run parameters (injected into {{vars}} across stages)",
    noInputsHint: "No input parameters declared. Ready to launch.",
    requiredTag: "Required",
    runTargetLabel: "Execution target",
    targetNewSession: "New dedicated session",
    targetCurrentSession: "Run in current session",
    isolatedWorktree: "Isolated Git worktree",
    isolatedWorktreeHint: "Run in a dedicated worktree branch without touching the main checkout",
    stepGate: "Pause after stage 1 for review",
    stepGateHint: "Hold the queue after stage 1 finishes so you can inspect the plan before continuing",
    previewTitle: "Compiled multi-stage execution preview",
    launchBtn: "Run pipeline ({count} stages)",
    launchingBtn: "Launching pipeline...",
    appendDraftBtn: "Append to draft",
    copyMergedBtn: "Copy compiled prompt",
    missingRequired: "Fill in required parameters first: {fields}",
    noEnabledSteps: "Enable at least one stage before running.",
    noTargetSession: "No matching active session. Switch to a new dedicated session or open a session first.",
    launchFailed: "Could not launch the workflow. Check workspace and session status.",
    launchedNotice: "Workflow started: {steps} stages queued{gated}",
    draftAdded: "Appended compiled workflow to current draft",
    copiedNotice: "Compiled workflow copied to clipboard",
    savedNotice: "Workflow changes saved",
    resetNotice: "Built-in pipeline restored",
    importedNotice: "Workflow imported",
    exportedNotice: "Workflow JSON copied to clipboard",
    deletedNotice: "Custom workflow deleted",
    metaName: "Workflow name",
    metaDesc: "Description",
    inputsEditorTitle: "Input slots (reference via {{key}} in stages)",
    addInputBtn: "Add input",
    inputKeyPh: "key, e.g. target",
    inputLabelPh: "Label, e.g. Target module",
    inputDefaultPh: "Default value (optional)",
    stepsEditorTitle: "Pipeline stages (dispatched sequentially via persistent queue)",
    addStepBtn: "Add stage",
    stepTitlePh: "Stage title",
    stepPromptPh: "Prompt for this stage; supports {{variable}} interpolation...",
    stepVerifyPh: "Verification command (optional, e.g. npm test)",
    stepGatePh: "Stage guardrail / exit rule (optional)",
    stepPauseBefore: "Pause queue before this stage",
    moveUpAria: "Move stage up",
    moveDownAria: "Move stage down",
    removeStepAria: "Remove stage",
    removeInputAria: "Remove input",
    kindPlan: "Plan",
    kindImplement: "Implement",
    kindVerify: "Verify",
    kindReview: "Review",
    kindCustom: "Custom",
    historyTitle: "Recent runs",
    historyEmpty: "No workflow runs recorded yet.",
    reuseParams: "Fill inputs",
    openSession: "Open session",
    gateBadge: "Gated",
    verifyBadge: "Verify cmd",
    autoAdvanceHint: "Stage 1 starts immediately; stages 2–N enqueue into the persistent session queue and advance automatically (pause, edit, or skip anytime).",
    saveChangesBtn: "Save pipeline",
    cancelBtn: "Cancel",
    workflowNameDefault: "Custom Workflow",
    workflowDescDefault: "Multi-stage engineering pipeline",
    newStepTitle: "New Stage",
    copySuffix: " (Copy)"
  }
};

/** 构造 4 套开箱即用的真实多阶段内置工程工作流 */
export function createBuiltinWorkflows(locale: Locale): WorkflowDefinition[] {
  if (locale === "en") {
    return [
      {
        id: "develop",
        name: "Feature Delivery",
        description: "Explore interfaces -> implement incrementally -> run verification -> self-review diff.",
        icon: "develop",
        builtin: true,
        isolatedWorktree: false,
        inputs: [
          { key: "feature", label: "Feature requirement", placeholder: "e.g. Add rate limiting to /api/search", required: true },
          { key: "scope", label: "Target module / files", placeholder: "e.g. src/api/search.ts (optional)" },
          { key: "verifyCmd", label: "Verification command", placeholder: "e.g. npm test", defaultValue: "npm test" }
        ],
        steps: [
          {
            id: "dev-plan",
            title: "Explore & Plan",
            kind: "plan",
            enabled: true,
            gateHint: "Read-only exploration first: do not modify files in this stage.",
            prompt:
              "Requirement: {{feature}}\nScope hint: {{scope}}\nInspect existing APIs, callers, and conventions. Output a concrete file-by-file change plan, edge cases, and verifiable acceptance checklist."
          },
          {
            id: "dev-impl",
            title: "Incremental Implementation",
            kind: "implement",
            enabled: true,
            prompt:
              "Execute the approved plan for {{feature}} with minimal, clean edits. Preserve unrelated changes and add focused tests covering the new behavior."
          },
          {
            id: "dev-verify",
            title: "Automated Verification",
            kind: "verify",
            enabled: true,
            verifyCommand: "{{verifyCmd}}",
            prompt:
              "Run the verification command and fix any regressions or type/lint errors until it passes cleanly. Report exact commands run and observed exit codes."
          },
          {
            id: "dev-review",
            title: "Diff Self-Review",
            kind: "review",
            enabled: true,
            prompt:
              "Inspect the full git diff for {{feature}}. Check for edge cases, security issues, and missing tests, then summarize changed files, test evidence, and open risks."
          }
        ]
      },
      {
        id: "refactor",
        name: "Safe Refactor",
        description: "Lock baseline & callers -> refactor in small steps -> prove behavioral equivalence -> review risks.",
        icon: "refactor",
        builtin: true,
        isolatedWorktree: false,
        inputs: [
          { key: "module", label: "Target module", placeholder: "e.g. src/scheduler/*", required: true },
          { key: "goal", label: "Refactor goal", placeholder: "e.g. Split state machine from I/O adapters" },
          { key: "verifyCmd", label: "Baseline test command", placeholder: "e.g. npm test", defaultValue: "npm test" }
        ],
        steps: [
          {
            id: "ref-baseline",
            title: "Baseline & Callers Audit",
            kind: "plan",
            enabled: true,
            verifyCommand: "{{verifyCmd}}",
            gateHint: "Establish a green baseline and map all public exports & callers before editing.",
            prompt:
              "Target: {{module}}\nGoal: {{goal}}\nMap every exported symbol and caller, run the baseline test command, and propose a step-by-step refactor plan that preserves public contracts."
          },
          {
            id: "ref-impl",
            title: "Stepwise Refactor",
            kind: "implement",
            enabled: true,
            prompt:
              "Apply the refactor plan for {{module}} ({{goal}}) in small, reversible steps while keeping all public interfaces and external behavior intact."
          },
          {
            id: "ref-verify",
            title: "Equivalence Verification",
            kind: "verify",
            enabled: true,
            verifyCommand: "{{verifyCmd}}",
            prompt:
              "Re-run affected suites and compare before/after behavior. Resolve any regressions and report exact verification output."
          },
          {
            id: "ref-review",
            title: "Compatibility Review",
            kind: "review",
            enabled: true,
            prompt:
              "Review git diff for accidental contract changes, dead code, or remaining compatibility risks, and deliver a concise summary."
          }
        ]
      },
      {
        id: "debug",
        name: "Root-Cause Debug",
        description: "Reproduce & isolate root cause -> minimal fix + failing regression test -> verify both paths.",
        icon: "debug",
        builtin: true,
        isolatedWorktree: false,
        inputs: [
          { key: "symptoms", label: "Symptoms & repro steps", placeholder: "e.g. Queue stalls after abort timeout", required: true },
          { key: "context", label: "Suspected files / logs", placeholder: "e.g. desktop/src/main/agent-bridge.ts (optional)" },
          { key: "verifyCmd", label: "Regression test command", placeholder: "e.g. npm test", defaultValue: "npm test" }
        ],
        steps: [
          {
            id: "dbg-repro",
            title: "Reproduce & Root-Cause",
            kind: "plan",
            enabled: true,
            gateHint: "Confirm reproduction and compare competing hypotheses before editing production code.",
            prompt:
              "Symptoms: {{symptoms}}\nContext: {{context}}\nReproduce the failure, record expected vs actual behavior, test competing hypotheses, and pinpoint the true root cause with file/line evidence."
          },
          {
            id: "dbg-fix",
            title: "Minimal Fix & Regression Test",
            kind: "implement",
            enabled: true,
            prompt:
              "Fix the root cause of {{symptoms}} with a minimal scoped change, and add a regression test that fails before the fix and passes after."
          },
          {
            id: "dbg-verify",
            title: "Dual-Path Verification",
            kind: "verify",
            enabled: true,
            verifyCommand: "{{verifyCmd}}",
            prompt:
              "Run the new regression test and existing happy-path tests. Report observed results, fixed root cause, and any remaining edge cases."
          }
        ]
      },
      {
        id: "test",
        name: "Test Hardening",
        description: "Map coverage gaps -> author independent assertions -> execute & report real results.",
        icon: "test",
        builtin: true,
        isolatedWorktree: false,
        inputs: [
          { key: "target", label: "Target feature / API", placeholder: "e.g. src/refine-store.mjs", required: true },
          { key: "edgeCases", label: "Focus edge cases", placeholder: "e.g. concurrent writes, invalid UTF-8, rollback conflict" },
          { key: "verifyCmd", label: "Test command", placeholder: "e.g. npm test", defaultValue: "npm test" }
        ],
        steps: [
          {
            id: "tst-matrix",
            title: "Coverage Gap Matrix",
            kind: "plan",
            enabled: true,
            gateHint: "Derive expected behavior from requirements and public API, not from buggy implementation details.",
            prompt:
              "Target: {{target}}\nPriority edge cases: {{edgeCases}}\nInspect existing tests and produce a concise test matrix covering normal, boundary, concurrency, and failure paths."
          },
          {
            id: "tst-write",
            title: "Author Tests",
            kind: "implement",
            enabled: true,
            prompt:
              "Add the planned tests for {{target}} while preserving all existing assertions. Keep fixtures isolated and deterministic."
          },
          {
            id: "tst-run",
            title: "Run & Report",
            kind: "verify",
            enabled: true,
            verifyCommand: "{{verifyCmd}}",
            prompt:
              "Run the test suite and report exact counts of passed, failed, skipped, and unverified scenarios."
          }
        ]
      },
      {
        id: "research",
        name: "Deep Research & Brief",
        description: "Decompose questions -> gather & cross-check sources -> audit gaps & conflicts -> deliver cited decision brief.",
        icon: "research",
        builtin: true,
        isolatedWorktree: false,
        inputs: [
          { key: "topic", label: "Research question", placeholder: "e.g. Compare local vector stores for desktop apps", required: true },
          { key: "audience", label: "Audience & decision goal", placeholder: "e.g. Product & engineering leads choosing Q3 stack" },
          { key: "constraints", label: "Scope / constraints", placeholder: "e.g. Offline-first, Node.js, Apache/MIT only (optional)" }
        ],
        steps: [
          {
            id: "res-plan",
            title: "Question & Source Plan",
            kind: "plan",
            enabled: true,
            gateHint: "Define sub-questions, evaluation criteria, and authoritative sources before drafting.",
            prompt:
              "Topic: {{topic}}\nAudience: {{audience}}\nConstraints: {{constraints}}\nBreak the research into concrete sub-questions, define comparison dimensions, and list local docs or web sources to inspect."
          },
          {
            id: "res-gather",
            title: "Multi-Source Evidence Synthesis",
            kind: "implement",
            enabled: true,
            prompt:
              "Gather primary evidence for {{topic}} (using workspace docs, structured files, or web tools as needed). Record source URLs or file paths for every quantitative claim and highlight conflicting data."
          },
          {
            id: "res-verify",
            title: "Fact & Bias Audit",
            kind: "verify",
            enabled: true,
            prompt:
              "Audit all findings for {{topic}}: separate verified facts from estimates, call out missing evidence or outdated numbers, and verify every citation."
          },
          {
            id: "res-deliver",
            title: "Decision Brief Delivery",
            kind: "review",
            enabled: true,
            prompt:
              "Produce an executive-ready brief for {{audience}} covering TL;DR recommendation, comparison matrix, risks/trade-offs, next actions, and explicit references."
          }
        ]
      },
      {
        id: "writing",
        name: "Structured Writing",
        description: "Lock outline & tone -> draft section by section -> verify claims & clarity -> deliver polished final copy.",
        icon: "writing",
        builtin: true,
        isolatedWorktree: false,
        inputs: [
          { key: "subject", label: "Document topic & goal", placeholder: "e.g. Q3 Product RFC or customer announcement", required: true },
          { key: "audience", label: "Target reader & tone", placeholder: "e.g. Executive stakeholders, concise and direct" },
          { key: "outputPath", label: "Output file (optional)", placeholder: "e.g. docs/proposal.md" }
        ],
        steps: [
          {
            id: "wrt-outline",
            title: "Outline & Key Arguments",
            kind: "plan",
            enabled: true,
            gateHint: "Lock structure, key takeaways, and open questions before drafting full prose.",
            prompt:
              "Subject: {{subject}}\nReader & tone: {{audience}}\nOutput path: {{outputPath}}\nBuild a crisp section-by-section outline with the core thesis of each section and list any facts still needing confirmation."
          },
          {
            id: "wrt-draft",
            title: "Full Draft Authoring",
            kind: "implement",
            enabled: true,
            prompt:
              "Draft the full document for {{subject}} matching {{audience}}. Use concrete examples, structured headings, and clear transitions. If {{outputPath}} is specified, write the draft there."
          },
          {
            id: "wrt-edit",
            title: "Clarity & Evidence Polish",
            kind: "review",
            enabled: true,
            prompt:
              "Edit the draft for {{subject}}: tighten verbose prose, eliminate unsupported absolutes, verify consistency of terminology/numbers, and present a short executive summary."
          }
        ]
      },
      {
        id: "data_analysis",
        name: "Document & Data Analysis",
        description: "Inspect schema & quality -> query metrics & anomalies -> cross-verify figures -> output structured takeaways.",
        icon: "data",
        builtin: true,
        isolatedWorktree: false,
        inputs: [
          { key: "filePath", label: "Document / dataset path", placeholder: "e.g. reports/q2-sales.xlsx or data.csv", required: true },
          { key: "question", label: "Analysis objective", placeholder: "e.g. Top growth segments, outliers, and YoY delta", required: true }
        ],
        steps: [
          {
            id: "dat-inspect",
            title: "Schema & Data Quality Audit",
            kind: "plan",
            enabled: true,
            gateHint: "Use document_inspect / document_query first to inspect real sheets, columns, row counts, and missing values.",
            prompt:
              "Target file: {{filePath}}\nQuestion: {{question}}\nInspect the document structure (sheets/sections/columns/types), note missing or malformed rows, and outline the exact queries needed."
          },
          {
            id: "dat-query",
            title: "Structured Queries & Breakdown",
            kind: "implement",
            enabled: true,
            prompt:
              "Execute structured filtering, grouping, and aggregation on {{filePath}} to answer {{question}}. Capture exact row counts, totals, averages, and notable outliers."
          },
          {
            id: "dat-verify",
            title: "Sanity Check & Report",
            kind: "verify",
            enabled: true,
            prompt:
              "Re-check totals and edge rows for {{filePath}}, distinguish observed numbers from assumptions, and deliver a concise summary table with actionable conclusions."
          }
        ]
      },
      {
        id: "rsi_audit",
        name: "Human-in-the-Loop RSI Audit",
        description: "Scan friction, policy hotspots & memory drift -> draft reviewable proposals -> verify before human approval.",
        icon: "rsi",
        builtin: true,
        isolatedWorktree: false,
        inputs: [
          { key: "focus", label: "Audit focus (optional)", placeholder: "e.g. Repeated tool failures, prompt rules, or drifted memories" }
        ],
        steps: [
          {
            id: "rsi-scan",
            title: "Collect Evidence & Scan Signals",
            kind: "plan",
            enabled: true,
            gateHint: "Read-only audit: call rsi_scan (via tool_search if inactive) and do NOT modify workspace or core safety files directly.",
            prompt:
              "Focus: {{focus}}\nRun an RSI scan over project telemetry friction clusters, policy hotspots, memory drift, skill candidates, and past applied proposal outcomes. Rank the top concrete improvement opportunities with evidence."
          },
          {
            id: "rsi-draft",
            title: "Draft Reviewable Proposals",
            kind: "implement",
            enabled: true,
            gateHint: "Submit changes strictly as pending proposals via refine_propose; human approval is always required.",
            prompt:
              "For the highest-value root causes found in {{focus}}, draft focused pending proposals (prompt/config/skill) via refine_propose with explicit rationale and evidence links. Never auto-apply."
          },
          {
            id: "rsi-verify",
            title: "Pre-Approval Verification Summary",
            kind: "review",
            enabled: true,
            prompt:
              "Summarize every drafted proposal, its pre-apply verification status, rollback safety, and any degraded historical proposals that the user should consider rolling back."
          }
        ]
      }
    ];
  }

  return [
    {
      id: "develop",
      name: "功能开发",
      description: "只读探索定方案 → 分步编码实现 → 跑验收命令修绿 → Diff 独立自审交付。",
      icon: "develop",
      builtin: true,
      isolatedWorktree: false,
      inputs: [
        { key: "feature", label: "需求描述", placeholder: "例如：为搜索接口增加限流与降级提示", required: true },
        { key: "scope", label: "涉及模块 / 文件", placeholder: "例如：src/api/search.ts（可选）" },
        { key: "verifyCmd", label: "验收命令", placeholder: "例如：npm test", defaultValue: "npm test" }
      ],
      steps: [
        {
          id: "dev-plan",
          title: "只读探索与方案",
          kind: "plan",
          enabled: true,
          gateHint: "本阶段仅只读探索与设计，禁止修改业务文件。",
          prompt:
            "需求：{{feature}}\n参考范围：{{scope}}\n先核对现有接口、调用方与项目约定，输出逐文件修改方案、关键边界条件及可验证的验收清单。"
        },
        {
          id: "dev-impl",
          title: "分步编码实现",
          kind: "implement",
          enabled: true,
          prompt:
            "按上一步确认的方案实现「{{feature}}」。保持改动最小闭环，不触碰无关代码，并为新增行为补充针对性测试。"
        },
        {
          id: "dev-verify",
          title: "自动验证与修绿",
          kind: "verify",
          enabled: true,
          verifyCommand: "{{verifyCmd}}",
          prompt:
            "执行验收命令验证本次改动；若出现测试、类型或 Lint 失败，定位根因修复后重跑直至通过，并汇报真实命令与退出码。"
        },
        {
          id: "dev-review",
          title: "变更自审与交付",
          kind: "review",
          enabled: true,
          prompt:
            "检查「{{feature}}」的完整 git diff，排查边界隐患、安全风险与遗漏测试，最后逐项汇报改动文件、实测证据和剩余待确认项。"
        }
      ]
    },
    {
      id: "refactor",
      name: "安全重构",
      description: "锁定基线与调用方 → 渐进式小步重构 → 验证行为等价 → 复核兼容性风险。",
      icon: "refactor",
      builtin: true,
      isolatedWorktree: false,
      inputs: [
        { key: "module", label: "目标模块", placeholder: "例如：src/scheduler/*", required: true },
        { key: "goal", label: "重构目标", placeholder: "例如：将纯状态机逻辑与 I/O 适配层解耦" },
        { key: "verifyCmd", label: "基线测试命令", placeholder: "例如：npm test", defaultValue: "npm test" }
      ],
      steps: [
        {
          id: "ref-baseline",
          title: "基线与调用方盘点",
          kind: "plan",
          enabled: true,
          verifyCommand: "{{verifyCmd}}",
          gateHint: "先运行基线测试并盘点全部公开导出与调用方，暂不修改实现。",
          prompt:
            "目标模块：{{module}}\n重构目标：{{goal}}\n梳理全部公共接口与调用方，确认当前基线测试结果，给出保持行为等价的分步重构计划。"
        },
        {
          id: "ref-impl",
          title: "渐进式重构",
          kind: "implement",
          enabled: true,
          prompt:
            "按计划小步重构「{{module}}」（目标：{{goal}}），严格保持公开契约与既有行为不变。"
        },
        {
          id: "ref-verify",
          title: "行为等价性验证",
          kind: "verify",
          enabled: true,
          verifyCommand: "{{verifyCmd}}",
          prompt:
            "运行受影响测试并对比重构前后行为，修复任何回归并给出真实运行证据。"
        },
        {
          id: "ref-review",
          title: "兼容性与清理审查",
          kind: "review",
          enabled: true,
          prompt:
            "检查 git diff，确认无意外破坏公开接口或遗留死代码，说明剩余兼容性风险。"
        }
      ]
    },
    {
      id: "debug",
      name: "根因排错",
      description: "复现并验证竞争假设 → 最小根因修复 + 回归测试 → 双路径全量复测。",
      icon: "debug",
      builtin: true,
      isolatedWorktree: false,
      inputs: [
        { key: "symptoms", label: "异常现象与复现步骤", placeholder: "例如：中止超时后排队消息卡死不出队", required: true },
        { key: "context", label: "相关文件 / 日志", placeholder: "例如：desktop/src/main/agent-bridge.ts（可选）" },
        { key: "verifyCmd", label: "回归验证命令", placeholder: "例如：npm test", defaultValue: "npm test" }
      ],
      steps: [
        {
          id: "dbg-repro",
          title: "复现与根因定位",
          kind: "plan",
          enabled: true,
          gateHint: "先复现并排查竞争性假设，给出代码行级证据后再改生产代码。",
          prompt:
            "异常与复现：{{symptoms}}\n线索：{{context}}\n先复现并记录预期与实际结果，逐项排除竞争性原因，定位真正根因并指出对应文件与行号。"
        },
        {
          id: "dbg-fix",
          title: "根因修复与回归测试",
          kind: "implement",
          enabled: true,
          prompt:
            "针对「{{symptoms}}」做最小范围根因修复，并补充一条在修复前必失败、修复后稳定通过的回归测试。"
        },
        {
          id: "dbg-verify",
          title: "双路径回归验证",
          kind: "verify",
          enabled: true,
          verifyCommand: "{{verifyCmd}}",
          prompt:
            "同时运行新增回归测试与原有正常路径，汇报真实输出、根因说明及是否还有同类隐患。"
        }
      ]
    },
    {
      id: "test",
      name: "测试补全",
      description: "分析覆盖缺口 → 编写独立断言测试 → 全量执行并分类汇报实测结果。",
      icon: "test",
      builtin: true,
      isolatedWorktree: false,
      inputs: [
        { key: "target", label: "待测功能 / 接口", placeholder: "例如：src/refine-store.mjs", required: true },
        { key: "edgeCases", label: "重点边界场景", placeholder: "例如：并发写入、冲突回滚、空输入" },
        { key: "verifyCmd", label: "测试运行命令", placeholder: "例如：npm test", defaultValue: "npm test" }
      ],
      steps: [
        {
          id: "tst-matrix",
          title: "边界与缺口分析",
          kind: "plan",
          enabled: true,
          gateHint: "依据需求和公开接口独立推导预期值，不要照搬待测实现反推预期。",
          prompt:
            "待测对象：{{target}}\n重点场景：{{edgeCases}}\n检查现有测试覆盖，列出正常、边界、异常与并发场景的补充测试矩阵。"
        },
        {
          id: "tst-write",
          title: "编写独立断言测试",
          kind: "implement",
          enabled: true,
          prompt:
            "为「{{target}}」补充上述测试，保持环境隔离与确定性，不削弱或删除已有断言。"
        },
        {
          id: "tst-run",
          title: "执行与结果汇报",
          kind: "verify",
          enabled: true,
          verifyCommand: "{{verifyCmd}}",
          prompt:
            "执行测试命令，分别报告实际通过、失败、跳过与无法验证的场景及具体输出。"
        }
      ]
    },
    {
      id: "research",
      name: "深度调研与研报",
      description: "拆解调研维度与检索计划 → 多源采集交叉验证 → 核查分歧与局限 → 输出带出处决策简报。",
      icon: "research",
      builtin: true,
      isolatedWorktree: false,
      inputs: [
        { key: "topic", label: "调研主题", placeholder: "例如：对比 2026 年桌面端本地向量检索方案", required: true },
        { key: "audience", label: "目标读者与决策目的", placeholder: "例如：面向技术负责人，用于 Q3 选型拍板" },
        { key: "constraints", label: "约束边界（可选）", placeholder: "例如：需离线可用、支持 Windows、开源协议友好" }
      ],
      steps: [
        {
          id: "res-plan",
          title: "拆解问题与证据计划",
          kind: "plan",
          enabled: true,
          gateHint: "先明确评估维度、子问题清单与检索来源，不急于下结论。",
          prompt:
            "调研主题：{{topic}}\n目标读者：{{audience}}\n约束边界：{{constraints}}\n请拆解核心子问题与横向对比维度，并列出需要核查的本地资料或外部来源清单。"
        },
        {
          id: "res-gather",
          title: "多源取证与对比汇总",
          kind: "implement",
          enabled: true,
          prompt:
            "围绕「{{topic}}」检索并整理一手证据（工作区文档、结构化数据或网页资料），为每项关键数据标注出处，并显式标出不同来源之间的分歧点。"
        },
        {
          id: "res-verify",
          title: "事实核验与偏差审计",
          kind: "verify",
          enabled: true,
          prompt:
            "逐条复核「{{topic}}」中的关键结论：区分已实证事实与推断估算，标注缺失数据、时效风险与适用前提。"
        },
        {
          id: "res-deliver",
          title: "交付决策简报",
          kind: "review",
          enabled: true,
          prompt:
            "面向「{{audience}}」输出结构化决策简报：一页结论摘要、方案横向对比矩阵、核心风险与取舍、下一步行动建议及完整出处列表。"
        }
      ]
    },
    {
      id: "writing",
      name: "结构化写作与方案",
      description: "锁定读者与大纲 → 分节撰写初稿 → 逻辑事实与措辞审校 → 交付成稿与摘要。",
      icon: "writing",
      builtin: true,
      isolatedWorktree: false,
      inputs: [
        { key: "subject", label: "写作主题与目标", placeholder: "例如：产品架构 RFC 或季度复盘报告", required: true },
        { key: "audience", label: "目标读者与语气", placeholder: "例如：管理层与跨部门伙伴，克制直接" },
        { key: "outputPath", label: "落盘文件路径（可选）", placeholder: "例如：docs/rfc-summary.md" }
      ],
      steps: [
        {
          id: "wrt-outline",
          title: "大纲与核心论点",
          kind: "plan",
          enabled: true,
          gateHint: "先对齐结构、每节核心主张与待确认信息，再展开全文写作。",
          prompt:
            "写作主题：{{subject}}\n读者与语气：{{audience}}\n目标路径：{{outputPath}}\n请给出分节大纲、每节要传达的核心观点，以及仍需补充或核实的数据点。"
        },
        {
          id: "wrt-draft",
          title: "分节撰写初稿",
          kind: "implement",
          enabled: true,
          prompt:
            "按确认的大纲完成「{{subject}}」完整初稿，语气贴合「{{audience}}」，避免空泛套话；若指定了 {{outputPath}}，请将成稿写入该路径。"
        },
        {
          id: "wrt-edit",
          title: "逻辑与清晰度审校",
          kind: "review",
          enabled: true,
          prompt:
            "对「{{subject}}」初稿做独立审校：压缩冗余句子、核对术语与数字一致性、剔除缺乏依据的绝对化表述，并附上简明摘要。"
        }
      ]
    },
    {
      id: "data_analysis",
      name: "文档与数据分析",
      description: "盘点文档结构与脏数据 → 分组过滤与异常计算 → 复核口径与交付洞见。",
      icon: "data",
      builtin: true,
      isolatedWorktree: false,
      inputs: [
        { key: "filePath", label: "文档或数据文件路径", placeholder: "例如：reports/sales.xlsx 或 data/metrics.csv", required: true },
        { key: "question", label: "分析问题与指标", placeholder: "例如：按区域汇总营收、识别异常波动并分析原因", required: true }
      ],
      steps: [
        {
          id: "dat-inspect",
          title: "结构与数据质量盘点",
          kind: "plan",
          enabled: true,
          gateHint: "优先通过 document_inspect / document_query 核查真实表头、行数、空值与异常格式。",
          prompt:
            "目标文件：{{filePath}}\n分析目标：{{question}}\n先检视文档结构（工作表/章节/列名/数据类型）、记录缺失值或异常格式，并给出具体的筛选与分组查询计划。"
        },
        {
          id: "dat-query",
          title: "结构化查询与指标拆解",
          kind: "implement",
          enabled: true,
          prompt:
            "对 {{filePath}} 执行过滤、分组与聚合查询以回答「{{question}}」，输出真实统计数值、关键对比项与异常记录明细。"
        },
        {
          id: "dat-verify",
          title: "口径复核与结论摘要",
          kind: "verify",
          enabled: true,
          prompt:
            "复核 {{filePath}} 的汇总口径与边界行，明确区分实测数值与业务推论，交付简洁的结构化结论表与后续建议。"
        }
      ]
    },
    {
      id: "rsi_audit",
      name: "人机协同 RSI 自进化巡检",
      description: "扫描摩擦聚类、策略热点与记忆漂移 → 起草可审查提案 → 写前校验并交人类拍板。",
      icon: "rsi",
      builtin: true,
      isolatedWorktree: false,
      inputs: [
        { key: "focus", label: "巡检重点（可选）", placeholder: "例如：高频工具报错、策略规则或漂移记忆" }
      ],
      steps: [
        {
          id: "rsi-scan",
          title: "采集摩擦与漂移证据",
          kind: "plan",
          enabled: true,
          gateHint: "本阶段仅只读巡检（按需通过 tool_search 激活 rsi_scan），严禁直接修改业务文件或安全核心配置。",
          prompt:
            "巡检重点：{{focus}}\n执行 RSI 信号巡检，汇总遥测摩擦聚类、权限策略热点、记忆漂移、待审技能候选以及历史已应用提案的前后对照归因，按影响排序列出证据。"
        },
        {
          id: "rsi-draft",
          title: "起草待审改进提案",
          kind: "implement",
          enabled: true,
          gateHint: "所有改动必须通过 refine_propose 落盘为 pending 待审提案，严禁绕过人类审批自动应用。",
          prompt:
            "针对「{{focus}}」中排名前列的高价值根因，通过 refine_propose 起草最小闭环的待审提案（提示词/允许的配置项/技能文件），附清晰理由与证据链。"
        },
        {
          id: "rsi-verify",
          title: "写前校验与审批简报",
          kind: "review",
          enabled: true,
          prompt:
            "汇总所有已起草的待审提案、校验状态与回滚保障；若发现历史已应用提案出现退化，显式提醒用户前往提案台核对并回滚。"
        }
      ]
    }
  ];
}
