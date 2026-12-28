import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Star, WifiOff } from "lucide-react";
import { EqIcon } from "../EquaxisIcons";
import {
  ALL_THINKING_LEVELS,
  THINKING_LEVEL_META,
  clampThinkingLevelForModel,
  getThinkingLevelMeta,
  resolveSupportedThinkingLevels,
  supportsThinkingAdjustment
} from "../../../shared/thinking-levels";
import { listPickerModels, modelDisplayName, readPinnedModels, writePinnedModels } from "../../lib/model-identity";
import { selectByLocale, useT } from "../../lib/i18n";
import { filterModelsForNetworkProfile, normalizeNetworkProfile } from "../../lib/network-profile";
import { isImeComposingKeyEvent } from "../../lib/useImeSafeEnter";
import { useDesktopStore } from "../../store/useDesktopStore";
import { ProviderIcon } from "../ProviderIcon";

export const THINKING_LEVELS = ALL_THINKING_LEVELS;

export const THINKING_LABELS: Record<string, { en: string; zh: string }> = Object.fromEntries(
  ALL_THINKING_LEVELS.map((lv) => [
    lv,
    { en: THINKING_LEVEL_META[lv].shortEn, zh: THINKING_LEVEL_META[lv].zh }
  ])
);

/** 模型与思考强度选择弹层 */
export const ComposerModelMenu: React.FC<{
  open: boolean;
  onClose: () => void;
  sessionId?: string;
}> = ({ open, onClose, sessionId }) => {
  const locale = useDesktopStore((s) => s.locale);
  const models = useDesktopStore((s) => s.models);
  const activeModel = useDesktopStore((s) =>
    sessionId ? (s.modelBySession?.[sessionId] ?? s.activeModel) : s.activeModel
  );
  const projectDefaultModel = useDesktopStore((s) => s.projectDefaultModel);
  const thinkingLevel = useDesktopStore((s) =>
    sessionId ? (s.thinkingLevelBySession?.[sessionId] ?? s.thinkingLevel) : s.thinkingLevel
  );
  const networkProfile = useDesktopStore((s) =>
    normalizeNetworkProfile(s.settings?.system?.networkProfile)
  );
  const setModel = useDesktopStore((s) => s.setModel);
  const setThinkingLevel = useDesktopStore((s) => s.setThinkingLevel);
  const openSettingsAt = useDesktopStore((s) => s.openSettingsAt);
  const t = useT(locale);
  const [query, setQuery] = useState("");
  const [pins, setPins] = useState(readPinnedModels);
  const searchInput = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const isOffline = networkProfile === "offline";
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuBounds, setMenuBounds] = useState<{ maxHeight?: number; placeBelow?: boolean }>({});

  useEffect(() => {
    if (!open) {
      setQuery("");
      setMenuBounds({});
    }
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    const updateBounds = () => {
      const el = menuRef.current;
      const anchor = el?.parentElement;
      if (!el || !anchor) return;
      const anchorRect = anchor.getBoundingClientRect();
      let clipTop = 8;
      let clipBottom = window.innerHeight - 8;
      let ancestor = anchor.parentElement;
      while (ancestor) {
        const style = window.getComputedStyle(ancestor);
        if (/(hidden|auto|scroll|clip)/.test(`${style.overflow} ${style.overflowY}`)) {
          const rect = ancestor.getBoundingClientRect();
          clipTop = Math.max(clipTop, rect.top + 8);
          clipBottom = Math.min(clipBottom, rect.bottom - 8);
        }
        ancestor = ancestor.parentElement;
      }
      const spaceAbove = Math.max(140, Math.floor(anchorRect.top - clipTop));
      const spaceBelow = Math.max(140, Math.floor(clipBottom - anchorRect.bottom - 40));
      const placeBelow = spaceAbove < 300 && spaceBelow > spaceAbove + 60;
      setMenuBounds({
        placeBelow,
        maxHeight: placeBelow ? spaceBelow : spaceAbove
      });
    };
    updateBounds();
    window.addEventListener("resize", updateBounds);
    return () => window.removeEventListener("resize", updateBounds);
  }, [open]);

  const displayModels = useMemo(() => {
    const list = filterModelsForNetworkProfile(models, networkProfile);
    // A persisted choice without a known endpoint cannot be trusted offline.
    if (isOffline) return list.filter(item => Boolean(item.baseUrl?.trim()));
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
  }, [models, activeModel, projectDefaultModel, networkProfile, isOffline]);

  const activeModelObj = useMemo(
    () =>
      displayModels.find(
        (m) => activeModel && m.provider === activeModel.provider && m.id === activeModel.id
      ),
    [displayModels, activeModel]
  );

  const supportedLevels = useMemo(
    () => resolveSupportedThinkingLevels(activeModelObj),
    [activeModelObj]
  );
  const canAdjustThinking = supportsThinkingAdjustment(activeModelObj);
  const effectiveLevel = clampThinkingLevelForModel(activeModelObj, thinkingLevel);
  const activeIndex = Math.max(0, supportedLevels.indexOf(effectiveLevel));
  const activeMeta = getThinkingLevelMeta(effectiveLevel);

  const filteredModels = useMemo(
    () => listPickerModels(displayModels, pins, query), [displayModels, pins, query]
  );
  useEffect(() => {
    if (open) {
      setPins(readPinnedModels());
      searchInput.current?.focus({ preventScroll: true });
    }
  }, [open]);
  const togglePin = (key: string) => {
    const next = pins.includes(key) ? pins.filter(p => p !== key) : [...pins, key];
    setPins(next);
    writePinnedModels(next);
    listRef.current?.scrollTo({ top: 0 });
  };

  const backupProvider = useDesktopStore(s => s.settings?.code.fallbackProvider);
  const backupId = useDesktopStore(s => s.settings?.code.fallbackModel);
  const [switching, setSwitching] = useState(false);
  if (!open) return null;

  const backup = displayModels.find(m => m.provider === backupProvider && m.id === backupId &&
    models.some(item => item.provider === m.provider && item.id === m.id));
  const usingBackup = backup && backup.provider === activeModel?.provider && backup.id === activeModel.id;
  const choose = async (m: (typeof displayModels)[number]) => {
    if (switching) return;
    setSwitching(true);
    try {
      const targetOpts = sessionId ? { sessionId } : undefined;
      const targetSid = sessionId ?? useDesktopStore.getState().activeSessionId;
      await setModel(m.provider, m.id, targetOpts);
      const current = useDesktopStore.getState();
      const liveSid = sessionId ?? current.activeSessionId;
      const liveModel = sessionId ? (current.modelBySession?.[sessionId] ?? current.activeModel) : current.activeModel;
      if (targetSid !== liveSid || liveModel?.provider !== m.provider || liveModel.id !== m.id) return;
      const nextLevels = resolveSupportedThinkingLevels(m);
      const clamped = clampThinkingLevelForModel(m, thinkingLevel);
      if (clamped !== thinkingLevel && (nextLevels.length > 1 || clamped === "off")) {
        await setThinkingLevel(clamped, targetOpts);
      }
      onClose();
    } finally {
      setSwitching(false);
    }
  };

  const maxIdx = Math.max(1, supportedLevels.length - 1);
  const progressRatio = supportedLevels.length > 1 ? activeIndex / maxIdx : 0;
  const fillWidth =
    activeIndex <= 0
      ? "0%"
      : activeIndex >= supportedLevels.length - 1
        ? "100%"
        : `calc(${progressRatio} * (100% - 14px) + 7px)`;

  return (
    <div
      ref={menuRef}
      role="dialog"
      aria-label={t("ccs.composer.manageModels")}
      data-testid="composer-model-menu"
      className={`eq-modal-enter absolute right-0 z-50 flex w-[22rem] max-w-[calc(100vw-2rem)] flex-col overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2.5 ${
        menuBounds.placeBelow ? "top-full mt-10" : "bottom-full mb-2"
      }`}
      style={{
        boxShadow: "var(--shadow-popover)",
        ...(menuBounds.maxHeight ? { maxHeight: `${menuBounds.maxHeight}px` } : {})
      }}
    >
      <div className="mb-2.5 shrink-0 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-3 py-2.5">
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="text-[11px] font-semibold tracking-wide text-[var(--text-secondary)]">
            {t("thinkingDepth")}
          </span>
          {canAdjustThinking ? (
            <div className="flex items-center gap-1.5">
              <span
                data-testid="thinking-level-badge"
                className="rounded-md bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--accent-primary)]"
              >
                {selectByLocale(locale, activeMeta.zh, activeMeta.en)}
              </span>
              <span className="text-[10px] text-[var(--text-muted)]">
                {t("ccs.composer.thinkingLevelsCount", { count: supportedLevels.length })}
              </span>
            </div>
          ) : (
            <span className="rounded-md bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
              {t("ccs.composer.thinkingUnavailable")}
            </span>
          )}
        </div>

        {canAdjustThinking ? (
          <div>
            <div className="relative flex h-5 items-center">
              <div className="pointer-events-none absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 overflow-hidden rounded-full bg-[var(--border-strong)]">
                <div
                  className="h-full rounded-full bg-[var(--accent-primary)] transition-[width] duration-150"
                  style={{ width: fillWidth }}
                />
              </div>
              <div className="pointer-events-none absolute inset-x-[7px] top-1/2 flex -translate-y-1/2 items-center justify-between">
                {supportedLevels.map((lv, idx) => (
                  <span
                    key={lv}
                    className={`h-1 w-1 rounded-full transition-colors ${
                      idx <= activeIndex ? "bg-[var(--bg-surface)]/80" : "bg-[var(--text-muted)]/55"
                    }`}
                  />
                ))}
              </div>
              <input
                type="range"
                data-testid="thinking-level-slider"
                aria-label={t("thinkingDepth")}
                aria-valuetext={selectByLocale(locale, activeMeta.zh, activeMeta.en)}
                min={0}
                max={supportedLevels.length - 1}
                step={1}
                value={activeIndex}
                onChange={(e) => {
                  const next = supportedLevels[Number(e.target.value)];
                  if (next) void setThinkingLevel(next, sessionId ? { sessionId } : undefined);
                }}
                className="eq-thinking-slider relative z-10 w-full"
              />
            </div>

            <div className="relative mt-1.5 h-4">
              {supportedLevels.map((lv, idx) => {
                const selected = lv === effectiveLevel;
                const tickMeta = THINKING_LEVEL_META[lv];
                const isFirst = idx === 0;
                const isLast = idx === supportedLevels.length - 1;
                const posStyle: React.CSSProperties = isFirst
                  ? { left: 0 }
                  : isLast
                    ? { right: 0 }
                    : { left: `calc(7px + (100% - 14px) * ${idx / maxIdx})` };
                return (
                  <button
                    key={lv}
                    type="button"
                    data-testid={`thinking-level-tick-${lv}`}
                    onClick={() => void setThinkingLevel(lv, sessionId ? { sessionId } : undefined)}
                    style={posStyle}
                    className={`absolute top-0 cursor-pointer whitespace-nowrap text-[10.5px] leading-4 transition-colors ${
                      !isFirst && !isLast ? "-translate-x-1/2" : ""
                    } ${
                      selected
                        ? "font-semibold text-[var(--accent-primary)]"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {selectByLocale(locale, tickMeta.shortZh, tickMeta.shortEn)}
                  </button>
                );
              })}
            </div>

            <p
              data-testid="thinking-level-desc"
              className="mt-1.5 text-[11px] leading-relaxed text-[var(--text-secondary)]"
            >
              {selectByLocale(locale, activeMeta.descZh, activeMeta.descEn)}
            </p>
          </div>
        ) : (
          <p
            data-testid="thinking-level-unsupported"
            className="text-[11px] leading-relaxed text-[var(--text-muted)]"
          >
            {t("ccs.composer.thinkingUnsupportedDesc")}
          </p>
        )}
      </div>

      <div className="flex min-h-[178px] flex-col">
        {isOffline && (
          <div
            data-testid="composer-offline-banner"
            className="mb-1.5 flex items-center gap-1.5 rounded-md border border-[var(--status-danger)]/35 bg-[var(--status-danger)]/10 px-2 py-1 text-[10.5px] font-medium text-[var(--status-danger)]"
          >
            <WifiOff className="h-3 w-3 shrink-0" />
            <span>{t("m18.net.composerOfflineBanner")}</span>
          </div>
        )}
        <div className="mb-1 px-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
          {t("modelLabel")}
        </div>
        {backupProvider && backupId && !query && (
          <button data-testid="composer-backup-model" type="button"
            disabled={usingBackup || switching}
            title={backupProvider + "/" + backupId}
            onClick={() => {
              if (backup) void choose(backup);
              else { onClose(); openSettingsAt("models"); }
            }}
            className="mb-1.5 flex shrink-0 items-center justify-between gap-2 rounded-lg bg-[var(--accent-soft)] px-2 py-2 text-left text-xs text-[var(--accent-primary)] enabled:hover:brightness-110">
            <span className="shrink-0">{!backup ? t("sx.models.noBackupMatch") :
              usingBackup ? t("sx.models.usingBackup") : t("sx.models.useBackup")}</span>
            {backup && <span className="truncate text-[var(--text-primary)]">{modelDisplayName(backup)} · {backup.provider}</span>}
            {!usingBackup && <EqIcon name="chevron-right" size={12} className="h-3 w-3 shrink-0" />}
          </button>
        )}
        {displayModels.length > 8 && (
          <div className="relative mb-1.5">
            <EqIcon name="search" size={12} className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="text"
              ref={searchInput}
              data-testid="model-picker-search"
              aria-label={t("ccs.composer.filterModelsPlaceholder")}
              onKeyDown={e => {
                if (isImeComposingKeyEvent(e)) return;
                if (e.key !== "ArrowDown" && e.key !== "Enter") return;
                e.preventDefault();
                e.stopPropagation();
                const first = listRef.current?.querySelector<HTMLButtonElement>("[data-model-choice]");
                if (e.key === "ArrowDown") first?.focus();
                else first?.click();
              }}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("ccs.composer.filterModelsPlaceholder")}
              className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-chrome)] py-1 pl-6 pr-2 text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-primary)] focus:outline-none"
            />
          </div>
        )}
        <div ref={listRef} className="min-h-[72px] max-h-56 space-y-0.5 overflow-y-auto">
          {displayModels.length === 0 ? (
            <div className="space-y-2 px-2 py-2.5">
              <div className="text-[11.5px] text-[var(--text-muted)]">
                {isOffline ? t("m18.net.composerOfflineEmpty") : t("ccs.composer.noModelsConfigured")}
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
                <span>{t("ccs.composer.configureModelsBtn")}</span>
              </button>
            </div>
          ) : filteredModels.length === 0 ? (
            <div className="px-2 py-2 text-[11.5px] text-[var(--text-muted)]">
              {t("ccs.composer.noMatchingModels")}
            </div>
          ) : (
            filteredModels.map((m) => {
              const selected = activeModel?.provider === m.provider && activeModel?.id === m.id;
              const isDefault =
                projectDefaultModel?.provider === m.provider && projectDefaultModel?.id === m.id;
              const key = m.provider + "/" + m.id;
              const pinned = pins.includes(key);
              const pinAction = pinned ? t("sx.live.unpin") : t("sx.live.pin");
              return (
                <div key={key} className="group/model flex items-center gap-1">
                  <button
                    data-model-choice={key}
                    aria-pressed={selected}
                    title={key}
                    onKeyDown={e => {
                      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
                      e.preventDefault();
                      e.stopPropagation();
                      const choices = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>("[data-model-choice]") ?? []);
                      const n = choices.indexOf(e.currentTarget) + (e.key === "ArrowDown" ? 1 : -1);
                      if (n < 0) (searchInput.current ?? choices[choices.length - 1])?.focus();
                      else choices[n % choices.length]?.focus();
                    }}
                    type="button"
                    onClick={() => void choose(m)}
                    disabled={switching}
                    className={`flex min-w-0 flex-1 items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] transition-colors ${
                      selected
                        ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <ProviderIcon
                        providerId={m.provider}
                        modelId={m.id}
                        modelName={m.name}
                        api={m.api}
                        size="sm"
                        showBadgeFrame
                      />
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-medium text-[var(--text-primary)]">
                            {modelDisplayName(m)}
                          </span>
                          {isDefault && (
                            <span className="shrink-0 rounded bg-[var(--accent-soft)] px-1 py-0.5 text-[9.5px] font-medium text-[var(--accent-primary)]">
                              {t("ccs.composer.defaultTag")}
                            </span>
                          )}
                        </div>
                        <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                          {m.provider}{m.name && m.name !== m.id ? "/" + m.id : ""}
                          {m.contextWindow ? ` · ${Math.round(m.contextWindow / 1000)}k` : ""}
                        </div>
                      </div>
                    </div>
                    {selected && (
                      <EqIcon name="check" size={14} className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                    )}
                  </button>
                  <button
                    type="button" data-model-pin={key} aria-pressed={pinned}
                    aria-label={pinAction + " " + modelDisplayName(m)} title={pinAction}
                    onClick={() => togglePin(key)}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-primary)]"
                  >
                    <Star className={pinned ? "h-3.5 w-3.5 fill-current text-[var(--accent-primary)]" : "h-3.5 w-3.5 opacity-60 group-hover/model:opacity-100"} />
                  </button>
                </div>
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
            <span>{t("ccs.composer.manageModels")}</span>
            <EqIcon name="chevron-right" size={14} className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          </button>
        </div>
      </div>
    </div>
  );
};

/** 底部栏模型与思考强度切换按钮 */
export const ComposerModelButton: React.FC<{
  onToggle: () => void;
  sessionId?: string;
  isOpen?: boolean;
}> = ({ onToggle, sessionId, isOpen = false }) => {
  const locale = useDesktopStore((s) => s.locale);
  const models = useDesktopStore((s) => s.models);
  const activeModel = useDesktopStore((s) =>
    sessionId ? (s.modelBySession?.[sessionId] ?? s.activeModel) : s.activeModel
  );
  const thinkingLevel = useDesktopStore((s) =>
    sessionId ? (s.thinkingLevelBySession?.[sessionId] ?? s.thinkingLevel) : s.thinkingLevel
  );
  const isOffline = useDesktopStore(
    (s) => normalizeNetworkProfile(s.settings?.system?.networkProfile) === "offline"
  );
  const t = useT(locale);

  const activeModelObj = models.find(
    (m) => activeModel && m.provider === activeModel.provider && m.id === activeModel.id
  );
  const modelShortName = activeModelObj ? modelDisplayName(activeModelObj) : activeModel?.id || t("ccs.composer.defaultModel");
  const providerName = activeModelObj?.provider || activeModel?.provider || "";
  const modelLabel =
    providerName && !modelShortName.toLowerCase().includes(providerName.toLowerCase())
      ? `${modelShortName} · ${providerName}`
      : modelShortName;
  const canAdjust = supportsThinkingAdjustment(activeModelObj);
  const effectiveLevel = clampThinkingLevelForModel(activeModelObj, thinkingLevel);
  const thinkingMeta = getThinkingLevelMeta(effectiveLevel);
  const thinkingLabel = selectByLocale(locale, thinkingMeta.shortZh, thinkingMeta.shortEn);
  const hideThinkingSuffix = activeModelObj?.reasoning === false && !canAdjust;

  return (
    <button
      type="button"
      data-testid="composer-model-btn"
      aria-haspopup="dialog"
      aria-expanded={isOpen}
      title={activeModel ? activeModel.provider + "/" + activeModel.id : modelShortName}
      onClick={onToggle}
      className="inline-flex h-6 max-w-[260px] items-center gap-1.5 rounded-md px-1.5 text-[12px] transition-colors hover:bg-[var(--bg-hover)]"
    >
      {providerName && (
        <ProviderIcon
          providerId={providerName}
          modelId={activeModel?.id}
          modelName={activeModelObj?.name}
          api={activeModelObj?.api}
          size="xs"
          showBadgeFrame
        />
      )}
      <span className="truncate font-medium text-[var(--text-primary)]">{modelLabel}</span>
      {isOffline && (
        <span
          data-testid="composer-offline-tag"
          className="shrink-0 rounded bg-[var(--status-danger)]/15 px-1 py-0.5 text-[10px] font-medium text-[var(--status-danger)]"
        >
          {t("m18.net.composerOfflineButtonTag")}
        </span>
      )}
      {!hideThinkingSuffix && (
        <span className="shrink-0 text-[var(--text-muted)]">{thinkingLabel}</span>
      )}
    </button>
  );
};
