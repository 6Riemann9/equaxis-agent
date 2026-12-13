import React, { useState } from "react";
import { Check } from "lucide-react";
import {
  DEFAULT_MASCOT, MASCOT_ACTIONS, MASCOT_CHATTER, MASCOT_FACES, mascotSource, supportsPose,
  type MascotOutfit, type MascotPose, type MascotSettings
} from "@shared/mascot";
import { useT } from "../../../lib/i18n";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { MascotImage, useMascotReducedMotion } from "../../mascot/Mascot";
import { SegmentedControl, SettingRow, SettingSection, ToggleSwitch } from "../SettingsPrimitives";

const previewSize = { small: 132, medium: 168, large: 202 } as const;

export function MascotTab() {
  const t = useT(useDesktopStore((s) => s.locale));
  const settings = useDesktopStore((s) => s.settings.mascot ?? DEFAULT_MASCOT);
  const update = useDesktopStore((s) => s.updateSettings);
  const reduced = useMascotReducedMotion();
  const [sample, setSample] = useState<MascotPose>("rest");
  const [failed, setFailed] = useState(false);
  const { enabled, outfit, size, animated, pose } = settings;
  const chatter = settings.chatter ?? DEFAULT_MASCOT.chatter;
  const auto = pose === "auto";
  const selected = auto ? (supportsPose(outfit, sample) ? sample : "rest") : pose;

  const save = (mascot: Partial<MascotSettings>) => {
    setFailed(false);
    void update({ mascot }, { throwOnError: true }).catch(() => setFailed(true));
  };

  const chooseOutfit = (next: MascotOutfit) => {
    if (next === outfit) return;
    const nextPose = supportsPose(next, selected) ? selected : "rest";
    setSample(nextPose);
    save({ outfit: next, pose: auto ? "auto" : nextPose });
  };

  const poseStrip = (poses: readonly MascotPose[], faces = false) => (
    <div role="group" aria-label={t(faces ? "mascot.faces" : "mascot.actions")} className="min-w-0 space-y-2">
      <p className="text-[13px] font-medium text-[var(--text-secondary)]">
        {t(faces ? "mascot.faces" : "mascot.actions")}
      </p>
      <div className={`grid gap-2 ${faces ? "grid-cols-4 @[540px]:grid-cols-7" : "grid-cols-3 @[480px]:grid-cols-6"}`}>
        {poses.map((item) => (
          <button
            type="button" key={item} aria-pressed={item === selected}
            data-testid={`mascot-pose-${item}`}
            onClick={() => {
              setSample(item);
              if (!auto && item !== selected) save({ pose: item });
            }}
            className="relative flex min-w-0 cursor-pointer flex-col items-center overflow-hidden rounded-xl border border-[var(--border-subtle)] px-1 py-1.5 text-[12px] text-[var(--text-secondary)] outline-offset-2 hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)] aria-pressed:border-[var(--accent-primary)] aria-pressed:bg-[var(--accent-soft)] aria-pressed:text-[var(--text-primary)]"
          >
            {item === selected && (
              <span className="absolute right-1 top-1 z-10 rounded-full bg-[var(--accent-primary)] p-0.5 text-[var(--accent-ink)]">
                <Check className="size-3" aria-hidden />
              </span>
            )}
            <div className="relative mb-1 aspect-square w-full max-w-[70px] overflow-hidden">
              <img loading="lazy" decoding="async" alt="" draggable={false} src={mascotSource(outfit, item)}
                className={faces ? "w-full origin-[50%_35%] scale-[1.45]" : "w-full"} />
            </div>
            <span className="break-words leading-4">{t(`mascot.${item}`)}</span>
          </button>
        ))}
      </div>
    </div>
  );

  return (
    <div className="space-y-6" data-testid="mascot-settings">
      {failed && <div role="alert" className="text-[13px] text-[var(--status-danger)]">{t("mascot.failed")}</div>}
      <SettingSection
        id="mascot-display"
        title={t("mascot.enabled")}
        description={t("mascot.enabledHint")}
        action={<ToggleSwitch label={t("mascot.enabled")} checked={enabled} onChange={(value) => save({ enabled: value })} />}
      >
        <div className="relative isolate flex min-h-[188px] items-stretch justify-between gap-2 overflow-hidden px-4 @[500px]:px-7"
          style={{ background: "radial-gradient(ellipse at 78% 85%, color-mix(in srgb, var(--accent-primary) 23%, transparent), transparent 55%), linear-gradient(112deg, var(--bg-surface), var(--accent-soft))" }}>
          <div className="flex shrink-0 flex-col items-start justify-center py-5">
            <div className="text-[12px] font-medium text-[var(--text-secondary)]">
              {t(`mascot.${outfit}`)} · {t(auto ? "mascot.auto" : "mascot.fixed")}
            </div>
            <div className="font-display-equaxis mb-5 mt-1 text-[24px] font-semibold tracking-tight text-[var(--text-primary)]" aria-live="polite">
              {t(`mascot.${selected}`)}
            </div>
            <div role="group" aria-label={t("mascot.outfit")}>
              <SegmentedControl<MascotOutfit> value={outfit}
                options={[{ value: "jade", label: t("mascot.jade") }, { value: "office", label: t("mascot.office") }]}
                onChange={chooseOutfit} />
            </div>
          </div>
          <div className="relative flex min-w-0 flex-1 items-end justify-center self-end @[500px]:max-w-[53%]">
            <div aria-hidden className="absolute bottom-0 -z-10 aspect-square w-[230px] translate-y-[19%] rounded-full border border-[var(--accent-primary)]/20 ring-[24px] ring-[var(--accent-primary)]/5" />
            <div data-testid="mascot-preview" data-pose={selected} data-outfit={outfit}
              className="aspect-square max-w-full" style={{ width: previewSize[size] }}>
              <MascotImage outfit={outfit} pose={selected} />
            </div>
          </div>
        </div>
        <SettingRow title={t("mascot.size")} control={
          <>
            {window.equaxis?.resetMascotPosition && (
              <button type="button" disabled={!enabled} data-testid="mascot-reset"
                className="rounded-md px-2 py-1 text-[13px] font-medium text-[var(--accent-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                onClick={() => void window.equaxis?.resetMascotPosition?.().catch(() => setFailed(true))}>
                {t("mascot.reset")}
              </button>
            )}
            <SegmentedControl<MascotSettings["size"]> value={size}
              options={(["small", "medium", "large"] as const).map((value) => ({ value, label: t(`mascot.${value}`) }))}
              onChange={(next) => save({ size: next })} />
          </>
        } />
        <SettingRow title={t("mascot.animation")} description={t(reduced ? "mascot.reduced" : "mascot.still")}
          control={<ToggleSwitch checked={animated} label={t("mascot.animation")} onChange={(value) => save({ animated: value })} />} />
      </SettingSection>

      <SettingSection id="mascot-chatter" title={t("mascot.chatter")}
        description={t(enabled ? "mascot.chatterHint" : "mascot.chatterHidden")}
        action={window.equaxis?.mascotRemark && (
          <button type="button" disabled={!enabled || chatter === "off"} data-testid="mascot-try"
            className="rounded-lg bg-[var(--accent-soft)] px-3 py-1.5 text-[13px] font-medium text-[var(--accent-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
            onClick={() => void window.equaxis?.mascotRemark?.("preview").catch(() => setFailed(true))}>
            {t("mascot.try")}
          </button>
        )}>
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <SegmentedControl<MascotSettings["chatter"]> value={chatter}
            options={MASCOT_CHATTER.map((value) => ({ value, label: t(`mascot.${value}`) }))}
            onChange={(value) => save({ chatter: value })} />
          <p className="min-w-0 flex-[1_1_230px] text-[12px] leading-5 text-[var(--text-secondary)]">{t(`mascot.${chatter}Hint`)}</p>
        </div>
      </SettingSection>

      <SettingSection id="mascot-behavior" title={t("mascot.behavior")}
        description={t(auto ? "mascot.autoHint" : "mascot.fixedHint")}
        action={<SegmentedControl<"auto" | "fixed"> value={auto ? "auto" : "fixed"}
          options={[{ value: "auto", label: t("mascot.auto") }, { value: "fixed", label: t("mascot.fixed") }]}
          onChange={(value) => {
            setSample(selected);
            save({ pose: value === "auto" ? "auto" : selected });
          }} />}
      >
        <div className="space-y-4 p-4">
          {poseStrip(MASCOT_ACTIONS)}
          {outfit === "jade"
            ? poseStrip(MASCOT_FACES, true)
            : <p className="text-[13px] text-[var(--text-secondary)]">{t("mascot.onlyJade")}</p>}
        </div>
      </SettingSection>
    </div>
  );
}
