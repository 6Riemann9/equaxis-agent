import React from "react";
import type { ModelDescriptor, ModelProviderSummary, ModelSlotSummary } from "@shared/protocol";
import type { TranslatorFn } from "../../../lib/i18n";
import { ProviderIcon } from "../../ProviderIcon";
import { ModelReplyCheck } from "../ModelReplyCheck";

export interface ModelsActiveSummaryBannerProps {
  cwd: string;
  activeModel: { provider: string; id: string } | null;
  activeRoute: ModelDescriptor | undefined;
  mainSlot: ModelSlotSummary | null;
  mainRoute: ModelDescriptor | undefined;
  sourceLabel: string;
  canVerify: boolean;
  configuredCount: number;
  loading: boolean;
  providerMap: Map<string, ModelProviderSummary>;
  onSelectProviderPanel: () => void;
  t: TranslatorFn;
}

export const ModelsActiveSummaryBanner: React.FC<ModelsActiveSummaryBannerProps> = ({
  cwd,
  activeModel,
  activeRoute,
  mainSlot,
  mainRoute,
  sourceLabel,
  canVerify,
  configuredCount,
  loading,
  providerMap,
  onSelectProviderPanel,
  t
}) => {
  const items = [
    {
      label: t("sx.models.active"),
      value: activeModel ? `${activeModel.provider}/${activeModel.id}` : null,
      providerId: activeModel?.provider ?? null,
      modelId: activeModel?.id ?? null,
      modelName: activeRoute?.name,
      api: activeRoute?.api,
      baseUrl: activeRoute?.baseUrl
    },
    {
      label: sourceLabel,
      value: mainSlot?.resolved ?? null,
      providerId: mainSlot?.provider ?? null,
      modelId: mainSlot?.model ?? null,
      modelName: mainRoute?.name,
      api: mainRoute?.api,
      baseUrl: mainRoute?.baseUrl
    }
  ];

  return (
    <div className="grid grid-cols-1 gap-3 rounded-xl border border-[var(--border-subtle)] bg-gradient-to-r from-[var(--accent-soft)]/55 to-[var(--bg-surface)] p-4 @lg:grid-cols-2">
      {items.map((item) => {
        const prov = item.providerId ? providerMap.get(item.providerId) : undefined;
        return (
          <div key={item.label} className="min-w-0">
            <div className="mb-1 text-[11px] font-medium text-[var(--text-secondary)]">{item.label}</div>
            <div className="flex min-w-0 items-center gap-1.5">
              {item.providerId && (
                <ProviderIcon
                  providerId={item.providerId}
                  name={prov?.name}
                  api={item.api ?? prov?.api}
                  baseUrl={item.baseUrl ?? prov?.baseUrl}
                  modelId={item.modelId ?? undefined}
                  modelName={item.modelName}
                  size="xs"
                  showBadgeFrame
                />
              )}
              <div
                className="min-w-0 truncate font-mono text-xs font-semibold text-[var(--text-primary)]"
                title={item.value ?? undefined}
              >
                {item.value || t("sx.models.noMain")}
              </div>
            </div>
          </div>
        );
      })}
      {activeRoute && !canVerify && (
        <div
          data-testid="model-reply-offline"
          role="status"
          className="col-span-full border-t border-[var(--border-subtle)] pt-2 text-xs text-[var(--text-secondary)]"
        >
          {t("sx.live.probeOffline")}
        </div>
      )}
      {activeModel && activeRoute && canVerify && (
        <ModelReplyCheck
          key={JSON.stringify([cwd, activeModel.provider, activeModel.id])}
          cwd={cwd || ""}
          provider={activeModel.provider}
          model={activeModel.id}
        />
      )}
      {!configuredCount && !loading && (
        <button
          type="button"
          onClick={onSelectProviderPanel}
          className="col-span-full text-left text-xs text-[var(--accent-primary)]"
        >
          {t("sx.models.presetNoModel")} →
        </button>
      )}
    </div>
  );
};
