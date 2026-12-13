import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, X } from "lucide-react";
import { isDesktopFontChoice, isFontFamily, type DesktopFontChoice } from "../../../../shared/fonts";
import { readInstalledFamilies, type InstalledFamily } from "../../../lib/font-catalog";
import { buildCodeFontStack, buildTextFontStack } from "../../../lib/font-stacks";
import { useT } from "../../../lib/i18n";
import { isImeComposingKeyEvent } from "../../../lib/useImeSafeEnter";
import { EquaxisSelect, type SelectOptionGroup, type SelectOptionItem } from "../../ui/EquaxisSelect";

export function useFontCatalog() {
  const [families, setFamilies] = useState<InstalledFamily[] | null>(null);
  const pending = useRef(false);
  const load = useCallback(() => {
    if (pending.current || families?.length) return;
    pending.current = true;
    void readInstalledFamilies()
      .then(setFamilies, () => setFamilies([]))
      .finally(() => { pending.current = false; });
  }, [families]);
  useEffect(() => {
    // The desktop page is trusted. Browsers may need a user gesture to request access.
    if (window.equaxis?.isElectron && families === null) load();
  }, [families, load]);
  return { families, load };
}

interface FontPickerProps {
  kind: "interface" | "response" | "code";
  catalog: ReturnType<typeof useFontCatalog>;
  label: string;
  value: DesktopFontChoice;
  onChange: (choice: DesktopFontChoice) => void;
}

export function FontPicker({ kind, catalog, label, value, onChange }: FontPickerProps) {
  const t = useT();
  const code = kind === "code";
  const current = value.startsWith("local:") ? value.slice(6) : "";
  const [draft, setDraft] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const { families } = catalog;
  const groups = useMemo(() => {
    const presets: SelectOptionItem[] = code
      ? [{ value: "mono", label: t("prefs.appearance.codeDefault") }]
      : [
          { value: "sans", label: t("prefs.appearance.fontSansDefault"), keywords: "recursive" },
          { value: "system", label: t("prefs.appearance.fontSystem") },
          { value: "serif", label: t("prefs.appearance.fontSerif"), keywords: "LXGW WenKai 霞鹜文楷" },
          { value: "mono", label: t("prefs.appearance.fontMono"), keywords: "等宽 monospace" }
        ];
    const options: Record<InstalledFamily["group"], SelectOptionItem[]> = { chinese: [], mono: [], other: [] };
    for (const font of families ?? []) {
      options[font.group].push({
        value: "local:" + font.family,
        label: t.locale === "zh" && font.zhName ? font.zhName : font.family,
        keywords: font.keywords
      });
    }
    const collator = new Intl.Collator(t.locale === "zh" ? "zh-CN" : "en", { numeric: true });
    for (const list of Object.values(options)) list.sort((a, b) => collator.compare(a.label, b.label));
    if (current && !families?.some((f) => f.family === current)) {
      presets.push({
        value, label: current,
        description: families?.length ? t("prefs.appearance.fontMissing") : undefined
      });
    }
    if (code || families?.length === 0) {
      presets.push({ value: "manual", label: t("prefs.appearance.fontManual") });
    }
    const chinese = { label: t("prefs.appearance.fontChinese"), options: options.chinese };
    const mono = { label: t("prefs.appearance.fontMonospace"), options: options.mono };
    const result: SelectOptionGroup[] = [
      { label: t("prefs.appearance.fontPresets"), options: presets },
      ...(code ? [mono, chinese] : [chinese, mono]),
      { label: t("prefs.appearance.fontOther"), options: options.other }
    ];
    if (!families?.length) {
      result.push({ label: "", options: [{
        value: "status", disabled: true, label: families ? t("prefs.appearance.fontUnavailable") : t("common.loading")
      }] });
    }
    return result;
  }, [families, current, code, t, value]);

  if (draft !== null) {
    const valid = isFontFamily(draft.trim());
    const save = () => {
      if (!valid) return;
      onChange(`local:${draft.trim()}`);
      setDraft(null);
    };
    return (
      <div className="flex max-w-full items-center gap-1">
        <input ref={input} aria-label={label} value={draft} maxLength={120} aria-invalid={!valid && !!draft}
          placeholder={t("prefs.appearance.fontName")}
          className="h-8 w-44 min-w-0 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 text-[13px]"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposingKeyEvent(e)) return;
            if (e.key === "Enter") { e.preventDefault(); save(); }
            if (e.key === "Escape") { e.stopPropagation(); setDraft(null); }
          }} />
        <button type="button" aria-label={t("common.save")} disabled={!valid} onClick={save}
          className="rounded-lg p-2 text-[var(--accent-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"><Check size={16} /></button>
        <button type="button" aria-label={t("common.cancel")} onClick={() => setDraft(null)}
          className="rounded-lg p-2 hover:bg-[var(--bg-hover)]"><X size={16} /></button>
      </div>
    );
  }

  return (
    <EquaxisSelect
      ariaLabel={label}
      dataTestId={`font-picker-${kind}`}
      value={value}
      groups={groups}
      onOpen={catalog.load}
      className="w-[236px] [font-family:var(--font-desktop-sans)]"
      menuClassName="[font-family:var(--font-desktop-sans)]"
      menuWidth={356}
      searchable
      searchPlaceholder={families?.length
        ? t("prefs.appearance.fontCount", { count: families.length })
        : t("prefs.appearance.fontSearch")}
      emptyText={t("prefs.appearance.fontNoMatch")}
      onChange={(next) => {
        if (next === "manual") {
          setDraft(current);
          window.requestAnimationFrame(() => input.current?.select());
        } else if (isDesktopFontChoice(next)) {
          onChange(next);
        }
      }}
      renderOptionPreview={(choice) => {
        if (!isDesktopFontChoice(choice)) return null;
        const family = code ? buildCodeFontStack(choice === "mono" ? "" : choice.slice(6)) : buildTextFontStack(choice);
        return (
          <span aria-hidden="true" className="w-24 shrink-0 truncate text-[16px] font-normal leading-6 text-[var(--text-primary)]"
            style={{ fontFamily: family }}>
            {code ? "0O 1l { }" : "中文 Aa12"}
          </span>
        );
      }}
    />
  );
}
