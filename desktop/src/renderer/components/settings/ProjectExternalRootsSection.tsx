import React, { useState } from "react";
import { AlertTriangle, FolderOpen, FolderPlus, Plus, Trash2 } from "lucide-react";
import type { ExternalEditPolicy } from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { selectByLocale, type Locale } from "../../lib/i18n";
import { isSameWorkspacePath } from "./project-config-helpers";
import { SegmentedControl, SettingRow, SettingSection } from "./SettingsPrimitives";

export interface ProjectExternalRootsSectionProps {
  locale: Locale;
  projectPath: string;
  externalEditPolicy: ExternalEditPolicy;
  externalEditRoots: string[];
  onChangePolicy: (policy: ExternalEditPolicy) => void;
  onChangeRoots: (roots: string[]) => void;
}

/**
 * 校验外部工作目录路径格式，对齐后端 `validateEquaxisConfig` 的绝对路径或 `<workspace>` 约束。
 */
export function isValidExternalEditRootInput(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return false;
  if (trimmed === "<workspace>") return true;
  return /^(?:[A-Za-z]:[\\/]|[\\/]{2}|\/)/.test(trimmed);
}

/**
 * 项目设置中的「附加工作路径 / 外部目录权限」管理区块，对应 `.pi/equaxis.json` 的
 * `reliability.approval.externalEditPolicy` 与 `reliability.approval.externalEditRoots`。
 */
export const ProjectExternalRootsSection: React.FC<ProjectExternalRootsSectionProps> = ({
  locale,
  projectPath,
  externalEditPolicy,
  externalEditRoots,
  onChangePolicy,
  onChangeRoots
}) => {
  const [rootInput, setRootInput] = useState("");
  const [inputError, setInputError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);

  const appendRoot = (rawPath: string): boolean => {
    const trimmed = rawPath.trim();
    if (!trimmed) return false;
    if (!isValidExternalEditRootInput(trimmed)) {
      setInputError(
        selectByLocale(
          locale,
          "请输入有效的绝对目录路径（例如 D:\\shared-lib 或 /Users/dev/shared）。",
          "Please enter a valid absolute directory path (e.g. D:\\shared-lib or /Users/dev/shared)."
        )
      );
      return false;
    }
    if (isSameWorkspacePath(trimmed, projectPath)) {
      setInputError(
        selectByLocale(
          locale,
          "主项目工作区本身已默认可读写，无需重复添加到附加工作路径。",
          "The primary workspace path is already accessible without adding it again."
        )
      );
      return false;
    }
    if (externalEditRoots.some((item) => isSameWorkspacePath(item, trimmed))) {
      setInputError(
        selectByLocale(
          locale,
          "该目录已在附加工作路径列表中。",
          "This directory is already in the additional roots list."
        )
      );
      return false;
    }
    setInputError(null);
    onChangeRoots([...externalEditRoots, trimmed]);
    return true;
  };

  const handlePickFolder = async () => {
    const api = getDesktopClient();
    if (typeof api.pickDirectory !== "function") return;
    setPicking(true);
    setInputError(null);
    try {
      const picked = await api.pickDirectory();
      if (picked) {
        appendRoot(picked);
      }
    } catch (err) {
      setInputError(err instanceof Error ? err.message : String(err));
    } finally {
      setPicking(false);
    }
  };

  const handleManualAdd = () => {
    if (appendRoot(rootInput)) {
      setRootInput("");
    }
  };

  const autoPolicyMissingRoots = externalEditPolicy === "auto" && externalEditRoots.length === 0;

  return (
    <SettingSection
      title={selectByLocale(locale, "附加工作路径与外部目录权限", "Additional Roots & External Access")}
      description={selectByLocale(
        locale,
        "配置当前项目允许读写的额外工作目录（reliability.approval.externalEditRoots）与越界编辑策略。",
        "Configure extra writable directories (reliability.approval.externalEditRoots) and external edit approval policy."
      )}
      action={
        <button
          type="button"
          data-testid="project-external-root-pick-btn"
          disabled={picking}
          onClick={() => void handlePickFolder()}
          className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-50"
        >
          <FolderPlus className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          <span>{selectByLocale(locale, "选择文件夹", "Add Folder")}</span>
        </button>
      }
    >
      <SettingRow
        icon={<FolderOpen className="h-4 w-4 text-[var(--accent-primary)]" />}
        title={selectByLocale(locale, "外部目录编辑策略", "External Edit Policy")}
        description={selectByLocale(
          locale,
          "控制 Agent 修改主工作区之外目录时的审批策略（prompt / auto / deny）。",
          "Control approval behavior when editing paths outside the primary workspace (prompt / auto / deny)."
        )}
        control={
          <SegmentedControl<ExternalEditPolicy>
            value={externalEditPolicy}
            options={[
              { value: "prompt", label: selectByLocale(locale, "每次询问", "Prompt") },
              { value: "auto", label: selectByLocale(locale, "白名单放行", "Auto Roots") },
              { value: "deny", label: selectByLocale(locale, "禁止越界", "Deny") }
            ]}
            onChange={(nextPolicy) => {
              setInputError(null);
              onChangePolicy(nextPolicy);
            }}
          />
        }
      />

      <div className="space-y-2.5 px-4 py-3">
        <div className="flex items-center gap-2">
          <input
            data-testid="project-external-root-input"
            value={rootInput}
            onChange={(e) => {
              setRootInput(e.target.value);
              if (inputError) setInputError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                handleManualAdd();
              }
            }}
            placeholder={selectByLocale(
              locale,
              "输入绝对目录路径后点击添加，例如 D:\\shared-repo",
              "Enter an absolute folder path, e.g. /Users/dev/shared-repo"
            )}
            className="h-8 min-w-0 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
          />
          <button
            type="button"
            data-testid="project-external-root-add-btn"
            disabled={!rootInput.trim()}
            onClick={handleManualAdd}
            className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-45"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{selectByLocale(locale, "添加路径", "Add Path")}</span>
          </button>
        </div>

        {inputError && (
          <div
            data-testid="project-external-root-input-error"
            className="flex items-center gap-1.5 rounded-lg border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-2.5 py-1.5 text-[11.5px] text-[var(--status-danger)]"
          >
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>{inputError}</span>
          </div>
        )}

        {autoPolicyMissingRoots && (
          <div
            data-testid="project-external-roots-auto-warning"
            className="flex items-start gap-2 rounded-lg border border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] px-3 py-2 text-[11.5px] text-[var(--status-warn)]"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              {selectByLocale(
                locale,
                "策略设为「白名单放行 (auto)」时，必须至少添加一个附加工作路径，否则保存校验将不通过。",
                "At least one additional root path is required when policy is set to 'auto'."
              )}
            </span>
          </div>
        )}

        {externalEditRoots.length === 0 ? (
          <div
            data-testid="project-external-roots-empty"
            className="rounded-lg border border-dashed border-[var(--border-subtle)]/80 bg-[var(--bg-canvas)]/40 px-3 py-3 text-center text-[11.5px] text-[var(--text-muted)]"
          >
            {selectByLocale(
              locale,
              "暂未配置附加工作路径（当前仅主工作区默认可读写）。",
              "No additional working roots configured (only the primary project directory is active)."
            )}
          </div>
        ) : (
          <div className="space-y-1.5" data-testid="project-external-roots-list">
            {externalEditRoots.map((root, idx) => (
              <div
                key={root}
                data-testid={`project-external-root-item-${idx}`}
                className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-canvas)]/65 px-3 py-2 text-[12px] ring-1 ring-[var(--border-subtle)]/65"
              >
                <span className="min-w-0 flex-1 truncate font-mono text-[var(--text-primary)]">
                  {root}
                </span>
                <button
                  type="button"
                  data-testid={`project-external-root-remove-${idx}`}
                  onClick={() =>
                    onChangeRoots(externalEditRoots.filter((_, itemIdx) => itemIdx !== idx))
                  }
                  aria-label={selectByLocale(locale, `移除附加路径 ${root}`, `Remove root ${root}`)}
                  title={selectByLocale(locale, "移除路径", "Remove path")}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)]"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </SettingSection>
  );
};
