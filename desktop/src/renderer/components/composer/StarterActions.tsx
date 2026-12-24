import React from "react";
import {
  FileSpreadsheet,
  GitPullRequest,
  ListChecks,
  Map,
  PencilLine,
  Scale,
  Search,
  Sparkles,
  TestTube2,
  Unplug
} from "lucide-react";
import { useT } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";

const actions = {
  code: [
    [Map, "sx.live.map", "sx.live.mapPrompt"],
    [GitPullRequest, "sx.live.review", "sx.live.reviewPrompt"],
    [TestTube2, "sx.live.tests", "sx.live.testsPrompt"],
    [Sparkles, "sx.live.rsiScan", "sx.live.rsiScanPrompt"]
  ],
  chat: [
    [FileSpreadsheet, "sx.live.analyzeDoc", "sx.live.analyzeDocPrompt"],
    [Search, "sx.live.research", "sx.live.researchPrompt"],
    [ListChecks, "sx.live.outline", "sx.live.outlinePrompt"],
    [PencilLine, "sx.live.writeDraft", "sx.live.writePrompt"],
    [Scale, "sx.live.compare", "sx.live.comparePrompt"]
  ]
} as const;

export function StarterActions({ mode, onChoose }: { mode: "chat" | "code"; onChoose: (prompt: string) => void }) {
  const t = useT(useDesktopStore(s => s.locale));
  const configured = useDesktopStore((s) =>
    Boolean(s.activeModel?.id?.trim() || s.projectDefaultModel?.id?.trim() || s.models.length > 0)
  );
  const openSettings = useDesktopStore(s => s.openSettingsAt);
  if (!configured) {
    return (
      <button type="button" data-testid="configure-first-model" onClick={() => openSettings("models")}
        className="mt-5 flex w-full flex-wrap items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3 text-xs text-[var(--text-secondary)] hover:border-[var(--accent-primary)]">
        <Unplug className="h-4 w-4 text-[var(--accent-primary)]" />
        {t("sx.live.unconfigured")}
        <span className="ml-auto font-semibold text-[var(--accent-primary)]">{t("sx.live.setup")} →</span>
      </button>
    );
  }
  return (
    <div data-testid="starter-actions" className="mt-5 flex flex-wrap items-center justify-center gap-2">
      {actions[mode].map(([Icon, label, prompt]) => (
        <button type="button" key={label} title={t(prompt)}
          onClick={() => onChoose(t(prompt) + (mode === "chat" ? "\n\n" : ""))}
          className="inline-flex items-center gap-2 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)]/60 px-3.5 py-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent-primary)]/60 hover:bg-[var(--accent-soft)] hover:text-[var(--text-primary)]">
          <Icon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />{t(label)}
        </button>
      ))}
    </div>
  );
}
