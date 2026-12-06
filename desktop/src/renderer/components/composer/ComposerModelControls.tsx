import React, { useEffect, useMemo, useState } from "react";
import { Check, ChevronRight, Search } from "lucide-react";
import { translate } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";
import { ProviderIcon } from "../ProviderIcon";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high"] as const;

export const THINKING_LABELS: Record<string, { en: string; zh: string }> = {
  off: { en: "Off", zh: "关闭" },
  minimal: { en: "Min", zh: "极简" },
  low: { en: "Low", zh: "低" },
  medium: { en: "Med", zh: "中等" },
  high: { en: "Max", zh: "深度" }
};

/** 模型与思考深度选择弹层 */
export const ComposerModelMenu: React.FC<{
  open: boolean;
  onClose: () => void;
}> = ({ open, onClose }) => {
  const locale = useDesktopStore((s) => s.locale);
  const models = useDesktopStore((s) => s.models);
  const activeModel = useDesktopStore((s) => s.activeModel);
  const projectDefaultModel = useDesktopStore((s) => s.projectDefaultModel);
  const thinkingLevel = useDesktopStore((s) => s.thinkingLevel);
  const setModel = useDesktopStore((s) => s.setModel);
  const setThinkingLevel = useDesktopStore((s) => s.setThinkingLevel);
  const openSettingsAt = useDesktopStore((s) => s.openSettingsAt);
  const isZh = locale === "zh";
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (!open) {
      setQuery("");
    }
  }, [open]);

  const displayModels = useMemo(() => {
    const list = [...models];
    if (
      projectDefaultModel &&
      !list.some(
        (m) => m.provider === projectDefaultModel.provider && m.id === projectDefaultModel.id
      )
    ) {
      list.unshift({
        provider: projectDefaultModel.provider,
        id: projectDefaultModel.id,
        name: projectDefaultModel.id
      });
    }
    if (
      activeModel &&
      !list.some((m) => m.provider === activeModel.provider && m.id === activeModel.id)
    ) {
      list.unshift({
        provider: activeModel.provider,
        id: activeModel.id,
        name: activeModel.id
      });
    }
    return list;
  }, [models, activeModel, projectDefaultModel]);

  const filteredModels = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return displayModels;
    return displayModels.filter(
      (m) =>
        m.id.toLowerCase().includes(needle) ||
        m.provider.toLowerCase().includes(needle) ||
        Boolean(m.name && m.name.toLowerCase().includes(needle))
    );
  }, [displayModels, query]);

  if (!open) return null;

  return (
    <div
      data-testid="composer-model-menu"
      className="eq-modal-enter absolute bottom-full right-0 z-50 mb-2 w-72 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2.5"
      style={{ boxShadow: "var(--shadow-popover)" }}
    >
      <div className="mb-2.5">
        <div className="mb-1.5 px-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
          {translate(locale, "thinkingDepth")}
        </div>
        <div className="grid grid-cols-5 gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-chrome)] p-1">
          {THINKING_LEVELS.map((lv) => {
            const active = thinkingLevel === lv;
            const label = isZh ? THINKING_LABELS[lv].zh : THINKING_LABELS[lv].en;
            return (
              <button
                key={lv}
                type="button"
                onClick={() => void setThinkingLevel(lv)}
                className={`rounded-md py-1 text-[10.5px] font-medium transition-colors ${
                  active
                    ? "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      <div>
        <div className="mb-1 px-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
          {translate(locale, "modelLabel")}
        </div>
        {displayModels.length > 8 && (
          <div className="relative mb-1.5">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={isZh ? "筛选模型或服务商…" : "Filter model or provider…"}
              className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-chrome)] py-1 pl-6 pr-2 text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-primary)] focus:outline-none"
            />
          </div>
        )}
        <div className="max-h-52 space-y-0.5 overflow-y-auto">
          {displayModels.length === 0 ? (
            <div className="space-y-2 px-2 py-2.5">
              <div className="text-[11.5px] text-[var(--text-muted)]">
                {isZh ? "尚未配置可用模型（使用默认运行时）" : "No models configured (default runtime)"}
              </div>
              <button
                type="button"
                data-testid="composer-empty-configure-model-btn"
                onClick={() => {
                  onClose();
                  openSettingsAt("models");
                }}
                className="flex w-full items-center justify-center gap-1 rounded-lg bg-[var(--accent-soft)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)]/18"
              >
                <span>{isZh ? "去设置配置模型 →" : "Configure in Settings →"}</span>
              </button>
            </div>
          ) : filteredModels.length === 0 ? (
            <div className="px-2 py-2 text-[11.5px] text-[var(--text-muted)]">
              {isZh ? "未匹配到模型" : "No matching models"}
            </div>
          ) : (
            filteredModels.map((m) => {
              const selected = activeModel?.provider === m.provider && activeModel?.id === m.id;
              const isDefault =
                projectDefaultModel?.provider === m.provider && projectDefaultModel?.id === m.id;
              return (
                <button
                  key={`${m.provider}/${m.id}`}
                  type="button"
                  onClick={async () => {
                    await setModel(m.provider, m.id);
                    onClose();
                  }}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] transition-colors ${
                    selected
                      ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <ProviderIcon providerId={m.provider} size="sm" showBadgeFrame />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-medium text-[var(--text-primary)]">
                          {m.name || m.id}
                        </span>
                        {isDefault && (
                          <span className="shrink-0 rounded bg-[var(--accent-soft)] px-1 py-0.5 text-[9.5px] font-medium text-[var(--accent-primary)]">
                            {isZh ? "默认" : "Default"}
                          </span>
                        )}
                      </div>
                      <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                        {m.provider}
                        {m.contextWindow ? ` · ${Math.round(m.contextWindow / 1000)}k` : ""}
                      </div>
                    </div>
                  </div>
                  {selected && (
                    <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                  )}
                </button>
              );
            })
          )}
        </div>
        <div className="mt-1 border-t border-[var(--border-subtle)] pt-1">
          <button
            type="button"
            data-testid="composer-manage-models-btn"
            onClick={() => {
              onClose();
              openSettingsAt("models");
            }}
            className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <span>{isZh ? "管理模型与服务商…" : "Manage models & providers…"}</span>
            <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          </button>
        </div>
      </div>
    </div>
  );
};

/** 底部栏模型与思考深度切换按钮 */
export const ComposerModelButton: React.FC<{
  onToggle: () => void;
}> = ({ onToggle }) => {
  const locale = useDesktopStore((s) => s.locale);
  const models = useDesktopStore((s) => s.models);
  const activeModel = useDesktopStore((s) => s.activeModel);
  const thinkingLevel = useDesktopStore((s) => s.thinkingLevel);
  const isZh = locale === "zh";

  const activeModelObj = models.find(
    (m) => activeModel && m.provider === activeModel.provider && m.id === activeModel.id
  );
  const modelShortName = activeModelObj?.name || activeModel?.id || (isZh ? "默认模型" : "Default");
  const providerName = activeModelObj?.provider || activeModel?.provider || "";
  const modelLabel =
    providerName && !modelShortName.toLowerCase().includes(providerName.toLowerCase())
      ? `${modelShortName} · ${providerName}`
      : modelShortName;
  const thinkingMeta = THINKING_LABELS[thinkingLevel] ?? { en: thinkingLevel, zh: thinkingLevel };
  const thinkingLabel = isZh ? thinkingMeta.zh : thinkingMeta.en;

  return (
    <button
      type="button"
      data-testid="composer-model-btn"
      onClick={onToggle}
      className="inline-flex h-6 max-w-[260px] items-center gap-1.5 rounded-md px-1.5 text-[12px] transition-colors hover:bg-[var(--bg-hover)]"
    >
      {providerName && <ProviderIcon providerId={providerName} size="xs" showBadgeFrame />}
      <span className="truncate font-medium text-[var(--text-primary)]">{modelLabel}</span>
      <span className="shrink-0 text-[var(--text-muted)]">{thinkingLabel}</span>
    </button>
  );
};
