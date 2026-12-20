import React from "react";
import type { ModelProviderSummary, ModelSlotSummary } from "@shared/protocol";
import type { TranslatorFn } from "../../../lib/i18n";
import { ProviderIcon } from "../../ProviderIcon";

export interface ModelsProviderListItemsProps {
  providers: readonly ModelProviderSummary[];
  selectedId: string;
  isNewCustomDraft: boolean;
  editableMain: ModelSlotSummary | null;
  onSelectProvider: (provider: ModelProviderSummary) => void;
  t: TranslatorFn;
}

export const ModelsProviderListItems: React.FC<ModelsProviderListItemsProps> = ({
  providers,
  selectedId,
  isNewCustomDraft,
  editableMain,
  onSelectProvider,
  t
}) => {
  if (providers.length === 0) {
    return (
      <div className="px-2 py-4 text-center text-[11.5px] text-[var(--text-muted)]">
        {t("sx.models.noMatchingProviders")}
      </div>
    );
  }

  return (
    <>
      {providers.map((prov) => {
        const active = selectedId === prov.id && !isNewCustomDraft;
        const isDefaultProvider = Boolean(
          editableMain?.configured && editableMain.provider === prov.id
        );
        return (
          <button
            key={prov.id}
            type="button"
            data-testid={`provider-item-${prov.id}`}
            onClick={() => onSelectProvider(prov)}
            className={`flex w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 py-2 text-left transition-colors ${
              active
                ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <ProviderIcon
                providerId={prov.id}
                name={prov.name}
                api={prov.api}
                baseUrl={prov.baseUrl}
                size="md"
                showBadgeFrame
                statusDot={prov.hasApiKey ? "ok" : prov.configured ? "configured" : "idle"}
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span title={prov.name} className="truncate text-[12px] font-medium">
                    {prov.name}
                  </span>
                  {isDefaultProvider && (
                    <span
                      data-testid={`provider-default-badge-${prov.id}`}
                      className="shrink-0 rounded bg-[var(--accent-soft)] px-1.5 py-[1px] text-[9.5px] font-semibold text-[var(--accent-primary)]"
                    >
                      {t("sx.models.defaultBadge")}
                    </span>
                  )}
                </div>
                <div
                  title={`${prov.id}${prov.apiKeySource ? ` · ${prov.apiKeySource}` : ""}`}
                  className="truncate font-mono text-[10px] text-[var(--text-muted)]"
                >
                  {prov.id}
                  {prov.apiKeySource ? ` · ${prov.apiKeySource}` : ""}
                </div>
              </div>
            </div>
            {(prov.models.length > 0 || prov.builtinModelCount > 0) && (
              <span className="tabular-nums shrink-0 rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                {prov.models.length > 0 ? prov.models.length : prov.builtinModelCount}
              </span>
            )}
          </button>
        );
      })}
    </>
  );
};
