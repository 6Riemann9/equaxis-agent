import React, { useMemo } from "react";
import { ArrowDown, ArrowUp, Plus, Save, Terminal, Trash2 } from "lucide-react";
import {
  generateWorkflowRandomSuffix,
  type WorkflowDefinition,
  type WorkflowInputField,
  type WorkflowStep,
  type WorkflowStepKind
} from "../../lib/workflow-engine";
import type { WorkflowUiCopy } from "../../lib/workflow-presets";
import { EquaxisSelect } from "../ui/EquaxisSelect";

export interface WorkflowStageBuilderProps {
  workflow: WorkflowDefinition;
  copy: WorkflowUiCopy;
  onChange: (next: WorkflowDefinition) => void;
  onSave: () => void;
}

const inputCls =
  "w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]";
const iconBtnCls =
  "inline-flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-40";

/** 多阶段工作流编排编辑器：支持参数插槽配置、阶段增删排序、验收命令与暂停门控 */
export const WorkflowStageBuilder: React.FC<WorkflowStageBuilderProps> = ({
  workflow,
  copy,
  onChange,
  onSave
}) => {
  const kindOptions = useMemo(
    () => [
      { value: "plan" as const, label: copy.kindPlan },
      { value: "implement" as const, label: copy.kindImplement },
      { value: "verify" as const, label: copy.kindVerify },
      { value: "review" as const, label: copy.kindReview },
      { value: "custom" as const, label: copy.kindCustom }
    ],
    [copy]
  );

  const updateInput = (index: number, patch: Partial<WorkflowInputField>) => {
    const nextInputs = workflow.inputs.map((item, i) => (i === index ? { ...item, ...patch } : item));
    onChange({ ...workflow, inputs: nextInputs });
  };

  const addInput = () => {
    const idx = workflow.inputs.length + 1;
    onChange({
      ...workflow,
      inputs: [...workflow.inputs, { key: `param${idx}`, label: `param${idx}`, required: false }]
    });
  };

  const removeInput = (index: number) => {
    onChange({ ...workflow, inputs: workflow.inputs.filter((_, i) => i !== index) });
  };

  const updateStep = (index: number, patch: Partial<WorkflowStep>) => {
    const nextSteps = workflow.steps.map((step, i) => (i === index ? { ...step, ...patch } : step));
    onChange({ ...workflow, steps: nextSteps });
  };

  const moveStep = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= workflow.steps.length) return;
    const nextSteps = [...workflow.steps];
    const [moved] = nextSteps.splice(index, 1);
    nextSteps.splice(target, 0, moved);
    onChange({ ...workflow, steps: nextSteps });
  };

  const addStep = () => {
    const uid = `step-${Date.now().toString(36)}-${generateWorkflowRandomSuffix(4)}`;
    onChange({
      ...workflow,
      steps: [
        ...workflow.steps,
        {
          id: uid,
          title: `${copy.newStepTitle} ${workflow.steps.length + 1}`,
          kind: "custom",
          enabled: true,
          prompt: ""
        }
      ]
    });
  };

  const removeStep = (index: number) => {
    if (workflow.steps.length <= 1) return;
    onChange({ ...workflow, steps: workflow.steps.filter((_, i) => i !== index) });
  };

  return (
    <div className="space-y-5">
      {/* 元数据 */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-xs">
          <span className="font-medium text-[var(--text-secondary)]">{copy.metaName}</span>
          <input
            value={workflow.name}
            maxLength={80}
            onChange={(e) => onChange({ ...workflow, name: e.target.value })}
            className={inputCls}
          />
        </label>
        <label className="space-y-1 text-xs">
          <span className="font-medium text-[var(--text-secondary)]">{copy.metaDesc}</span>
          <input
            value={workflow.description}
            maxLength={240}
            onChange={(e) => onChange({ ...workflow, description: e.target.value })}
            className={inputCls}
          />
        </label>
      </div>

      {/* 参数插槽 */}
      <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-xs font-semibold text-[var(--text-primary)]">{copy.inputsEditorTitle}</h4>
          <button
            type="button"
            onClick={addInput}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs text-[var(--text-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{copy.addInputBtn}</span>
          </button>
        </div>

        {workflow.inputs.length > 0 && (
          <div className="space-y-2">
            {workflow.inputs.map((field, index) => (
              <div key={index} className="grid grid-cols-1 items-center gap-2 sm:grid-cols-[120px_1fr_1fr_auto_auto]">
                <input
                  value={field.key}
                  onChange={(e) =>
                    updateInput(index, { key: e.target.value.replace(/[^a-zA-Z0-9_.-]/g, "") })
                  }
                  placeholder={copy.inputKeyPh}
                  aria-label={copy.inputKeyPh}
                  className={`${inputCls} font-mono`}
                />
                <input
                  value={field.label}
                  onChange={(e) => updateInput(index, { label: e.target.value })}
                  placeholder={copy.inputLabelPh}
                  aria-label={copy.inputLabelPh}
                  className={inputCls}
                />
                <input
                  value={field.defaultValue ?? ""}
                  onChange={(e) => updateInput(index, { defaultValue: e.target.value })}
                  placeholder={copy.inputDefaultPh}
                  aria-label={copy.inputDefaultPh}
                  className={inputCls}
                />
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                  <input
                    type="checkbox"
                    checked={Boolean(field.required)}
                    onChange={(e) => updateInput(index, { required: e.target.checked })}
                  />
                  <span>{copy.requiredTag}</span>
                </label>
                <button
                  type="button"
                  aria-label={copy.removeInputAria}
                  onClick={() => removeInput(index)}
                  className={iconBtnCls}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 执行阶段列表 */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-xs font-semibold text-[var(--text-primary)]">{copy.stepsEditorTitle}</h4>
          <button
            type="button"
            data-testid="workflow-add-step-btn"
            onClick={addStep}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs text-[var(--text-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{copy.addStepBtn}</span>
          </button>
        </div>

        <div className="space-y-2.5">
          {workflow.steps.map((step, index) => (
            <div
              key={step.id}
              className={`space-y-2.5 rounded-xl border p-3 transition-opacity ${
                step.enabled
                  ? "border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70"
                  : "border-dashed border-[var(--border-subtle)] bg-[var(--bg-canvas)]/30 opacity-65"
              }`}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[var(--accent-soft)] font-mono text-[11px] font-semibold text-[var(--accent-primary)]">
                  {String(index + 1).padStart(2, "0")}
                </span>
                <input
                  type="checkbox"
                  checked={step.enabled}
                  aria-label={step.title}
                  onChange={(e) => updateStep(index, { enabled: e.target.checked })}
                />
                <EquaxisSelect<WorkflowStepKind>
                  size="sm"
                  value={step.kind}
                  options={kindOptions}
                  ariaLabel={`${step.title} kind`}
                  onChange={(kind) => updateStep(index, { kind })}
                  className="w-28"
                />
                <input
                  value={step.title}
                  onChange={(e) => updateStep(index, { title: e.target.value })}
                  placeholder={copy.stepTitlePh}
                  aria-label={copy.stepTitlePh}
                  className={`${inputCls} min-w-[140px] flex-1 font-medium`}
                />
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={index === 0}
                    aria-label={copy.moveUpAria}
                    onClick={() => moveStep(index, -1)}
                    className={iconBtnCls}
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={index === workflow.steps.length - 1}
                    aria-label={copy.moveDownAria}
                    onClick={() => moveStep(index, 1)}
                    className={iconBtnCls}
                  >
                    <ArrowDown className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={workflow.steps.length <= 1}
                    aria-label={copy.removeStepAria}
                    onClick={() => removeStep(index)}
                    className={iconBtnCls}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <textarea
                rows={3}
                maxLength={8000}
                value={step.prompt}
                onChange={(e) => updateStep(index, { prompt: e.target.value })}
                placeholder={copy.stepPromptPh}
                aria-label={copy.stepPromptPh}
                className={`${inputCls} resize-y leading-relaxed`}
              />

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div className="relative flex items-center">
                  <Terminal className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <input
                    value={step.verifyCommand ?? ""}
                    onChange={(e) => updateStep(index, { verifyCommand: e.target.value })}
                    placeholder={copy.stepVerifyPh}
                    aria-label={copy.stepVerifyPh}
                    className={`${inputCls} pl-8 font-mono`}
                  />
                </div>
                <input
                  value={step.gateHint ?? ""}
                  onChange={(e) => updateStep(index, { gateHint: e.target.value })}
                  placeholder={copy.stepGatePh}
                  aria-label={copy.stepGatePh}
                  className={inputCls}
                />
              </div>

              {index > 0 && (
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[var(--text-secondary)]">
                  <input
                    type="checkbox"
                    checked={Boolean(step.pauseBefore)}
                    onChange={(e) => updateStep(index, { pauseBefore: e.target.checked })}
                  />
                  <span>{copy.stepPauseBefore}</span>
                </label>
              )}
            </div>
          ))}
        </div>
      </div>

      <div className="flex justify-end">
        <button
          type="button"
          data-testid="workflow-save-btn"
          onClick={onSave}
          className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3.5 py-2 text-xs font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
        >
          <Save className="h-3.5 w-3.5" />
          <span>{copy.saveChangesBtn}</span>
        </button>
      </div>
    </div>
  );
};
