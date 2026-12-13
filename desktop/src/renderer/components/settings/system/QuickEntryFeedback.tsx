import React, { useEffect, useState } from "react";
import { formatShortcutForDisplay } from "@shared/shortcuts";
import { getDesktopClient } from "../../../lib/client";
import { useT } from "../../../lib/i18n";
import { useDesktopStore } from "../../../store/useDesktopStore";

/** Windows does not report the owner of third-party registrations. Only check the
 * foreground process once, when the user explicitly requests it and focus changes. */
export function QuickEntryFeedback({ combo, alternative, ownerKnown, onUse }: {
  combo: string;
  alternative?: string;
  ownerKnown: boolean;
  onUse: (combo: string) => void;
}) {
  const t = useT(useDesktopStore((s) => s.settings.appearance.locale));
  const [waiting, setWaiting] = useState(false);
  const [result, setResult] = useState<string | null>();
  const api = getDesktopClient();
  useEffect(() => {
    if (!waiting || !api.quickEntryDetect) return;
    let active = true;
    const finish = (name: string | null) => {
      if (!active) return;
      active = false;
      setResult(name);
      setWaiting(false);
    };
    void api.quickEntryDetect(combo).then(finish, () => finish(null));
    return () => {
      if (active) void api.quickEntryDetect?.().catch(() => null);
      active = false;
    };
  }, [waiting, api, combo]);

  const label = formatShortcutForDisplay(combo);
  const detect = !ownerKnown && api.platform === "win32" && api.quickEntryDetect;
  if (!alternative && !detect) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-4 py-2 text-[12px]">
      {alternative && !waiting && (
        <button type="button" data-testid="quick-entry-use-alternative"
          className="font-medium text-[var(--accent-primary)] hover:underline"
          onClick={() => onUse(alternative)}>
          {t("shortcuts.quickAlternative", { combo: formatShortcutForDisplay(alternative) })}
        </button>
      )}
      {detect && !waiting && (
        <button type="button" data-testid="quick-entry-detect"
          className="text-[var(--accent-primary)] hover:underline" onClick={() => setWaiting(true)}>
          {t("shortcuts.quickDetect")}
        </button>
      )}
      <span role="status" data-testid="quick-entry-detection" className="break-words text-[var(--text-secondary)]">
        {waiting ? t("shortcuts.quickDetectPress", { combo: label }) : result
          ? t("shortcuts.quickDetectResult", { app: result, combo: label })
          : result === null ? t("shortcuts.quickDetectEmpty") : null}
      </span>
    </div>
  );
}
