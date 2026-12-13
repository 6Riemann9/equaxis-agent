import React, { useEffect, useState } from "react";
import { Columns2, Expand, SlidersHorizontal } from "lucide-react";
import type { GitDiffFile, GitImageDiffResult, GitImageDiffSide } from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { formatByteSize } from "../../lib/composer-attachments";
import { useT, type Locale } from "../../lib/i18n";
import { ImageLightbox, isSafeLightboxImageSrc } from "../ImageLightbox";

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|svg)$/i;

/** 判断变更文件路径是否为支持可视 Diff 的图片格式 */
export function isImageDiffFilePath(filePath: string): boolean {
  return IMAGE_EXT_RE.test(String(filePath ?? "").trim());
}

export type ImageDiffMode = "side-by-side" | "slider";

export interface ImageDiffViewerProps {
  cwd: string;
  file: Pick<GitDiffFile, "path" | "oldPath" | "status" | "added" | "removed">;
  initialDiff?: GitImageDiffResult | null;
  initialMode?: ImageDiffMode;
  locale?: Locale;
  onOpenLightbox?: (image: { src: string; alt: string; caption?: string }) => void;
}

const CHECKER_STYLE: React.CSSProperties = {
  backgroundImage:
    "linear-gradient(45deg, rgba(128,128,128,0.1) 25%, transparent 25%, transparent 75%, rgba(128,128,128,0.1) 75%), linear-gradient(45deg, rgba(128,128,128,0.1) 25%, transparent 25%, transparent 75%, rgba(128,128,128,0.1) 75%)",
  backgroundSize: "16px 16px",
  backgroundPosition: "0 0, 8px 8px"
};

function formatSideMeta(
  side: GitImageDiffSide | null,
  measured: { width: number; height: number } | undefined,
  t: ReturnType<typeof useT>
): string {
  if (!side) return "";
  const w = side.width ?? measured?.width;
  const h = side.height ?? measured?.height;
  const sizeText = formatByteSize(side.bytes);
  return w && h ? `${t("chatTools.imageDimensions", { width: w, height: h })} · ${sizeText}` : sizeText;
}

/** ChangesPane 内置图片差异对比视图（支持并排对照、滑块对比与 Lightbox 大图查看） */
export const ImageDiffViewer: React.FC<ImageDiffViewerProps> = ({
  cwd, file, initialDiff, initialMode = "side-by-side", locale, onOpenLightbox
}) => {
  const t = useT(locale);
  const [diff, setDiff] = useState<GitImageDiffResult | null>(initialDiff ?? null);
  const [loading, setLoading] = useState(initialDiff === undefined);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<ImageDiffMode>(initialMode);
  const [sliderPos, setSliderPos] = useState(50);
  const [measuredDims, setMeasuredDims] = useState<Record<"before" | "after", { width: number; height: number } | undefined>>({
    before: undefined,
    after: undefined
  });
  const [localLightbox, setLocalLightbox] = useState<{ src: string; alt: string; caption?: string } | null>(null);

  useEffect(() => {
    setMeasuredDims({ before: undefined, after: undefined });
    if (initialDiff !== undefined) {
      setDiff(initialDiff);
      setLoading(false);
      setError(null);
      return;
    }
    if (!cwd) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void getDesktopClient()
      .gitImageDiff({ cwd, filePath: file.path, oldPath: file.oldPath })
      .then((res) => { if (!cancelled) setDiff(res); })
      .catch((err) => { if (!cancelled) setError(err instanceof Error ? err.message : String(err)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [cwd, file.path, file.oldPath, initialDiff]);

  const measureImageDims = (sideKey: "before" | "after", img: HTMLImageElement | null) => {
    if (!img) return;
    if (!img.complete) {
      const onLoad = () => measureImageDims(sideKey, img);
      img.addEventListener("load", onLoad, { once: true });
      return () => img.removeEventListener("load", onLoad);
    }
    if (img.naturalWidth <= 0 || img.naturalHeight <= 0) return;
    const width = img.naturalWidth;
    const height = img.naturalHeight;
    setMeasuredDims((prev) => {
      if (prev[sideKey]?.width === width && prev[sideKey]?.height === height) return prev;
      return { ...prev, [sideKey]: { width, height } };
    });
  };

  const inspectImage = (src: string, caption: string) => {
    const payload = { src, alt: file.path, caption };
    if (onOpenLightbox) onOpenLightbox(payload);
    else setLocalLightbox(payload);
  };

  const before = diff?.before ?? null;
  const after = diff?.after ?? null;
  const canSlider = Boolean(before && after && isSafeLightboxImageSrc(before.dataUri) && isSafeLightboxImageSrc(after.dataUri));
  const activeMode: ImageDiffMode = mode === "slider" && canSlider ? "slider" : "side-by-side";
  const statusBadge =
    file.status === "added"
      ? { label: t("chatTools.imageAdded"), cls: "bg-[var(--diff-add-bg)] text-[var(--diff-add-text)]" }
      : file.status === "deleted"
        ? { label: t("chatTools.imageDeleted"), cls: "bg-[var(--diff-del-bg)] text-[var(--diff-del-text)]" }
        : file.status === "renamed"
          ? { label: t("chatTools.imageRenamed"), cls: "bg-[var(--accent-soft)] text-[var(--accent-primary)]" }
          : { label: t("chatTools.imageModified"), cls: "bg-[var(--status-warn-soft)] text-[var(--status-warn)]" };

  const renderSideCard = (sideKey: "before" | "after", title: string, side: GitImageDiffSide | null) => {
    const hasImg = Boolean(side && isSafeLightboxImageSrc(side.dataUri));
    const meta = formatSideMeta(side, measuredDims[sideKey], t);
    return (
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/60 px-2.5 py-1 text-[11px]">
          <span className="font-medium text-[var(--text-secondary)]">{title}</span>
          {meta && <span className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">{meta}</span>}
        </div>
        <div style={CHECKER_STYLE} className="flex min-h-[160px] flex-1 items-center justify-center p-3">
          {side?.tooLarge ? (
            <span className="text-center font-sans text-[11.5px] text-[var(--status-warn)]">
              {t("chatTools.imageTooLarge", { size: formatByteSize(side.bytes) })}
            </span>
          ) : hasImg && side ? (
            <button
              type="button"
              data-testid={`image-diff-open-${sideKey}`}
              onClick={() => inspectImage(side.dataUri, `${title} · ${meta}`)}
              aria-label={t("chatTools.imageClickToInspect", { label: title })}
              title={t("chatTools.imageClickToInspect", { label: title })}
              className="group relative flex max-h-[300px] items-center justify-center overflow-hidden rounded-md focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
            >
              <img
                src={side.dataUri}
                alt={`${file.path} (${title})`}
                ref={(img) => measureImageDims(sideKey, img)}
                className="max-h-[280px] max-w-full rounded object-contain"
              />
              <span className="pointer-events-none absolute right-1.5 bottom-1.5 inline-flex items-center gap-1 rounded bg-black/70 px-1.5 py-0.5 text-[10px] text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
                <Expand className="h-2.5 w-2.5" />
              </span>
            </button>
          ) : (
            <span className="font-sans text-[11.5px] text-[var(--text-muted)]">{t("chatTools.imageUnavailable")}</span>
          )}
        </div>
      </div>
    );
  };

  return (
    <div data-testid="image-diff-viewer" className="space-y-2.5 bg-[var(--bg-canvas)]/55 p-3 font-sans">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className={`rounded-md px-2 py-0.5 text-[10.5px] font-medium ${statusBadge.cls}`}>{statusBadge.label}</span>
          {(before || after) && (
            <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
              {before ? formatSideMeta(before, measuredDims.before, t) : "—"} → {after ? formatSideMeta(after, measuredDims.after, t) : "—"}
            </span>
          )}
        </div>
        {canSlider && (
          <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5 text-[11px]">
            <button
              type="button"
              data-testid="image-diff-mode-side"
              onClick={() => setMode("side-by-side")}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 transition-colors ${activeMode === "side-by-side" ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]" : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"}`}
            >
              <Columns2 className="h-3 w-3" />
              <span>{t("chatTools.imageSideBySide")}</span>
            </button>
            <button
              type="button"
              data-testid="image-diff-mode-slider"
              onClick={() => setMode("slider")}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 transition-colors ${activeMode === "slider" ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]" : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"}`}
            >
              <SlidersHorizontal className="h-3 w-3" />
              <span>{t("chatTools.imageSlider")}</span>
            </button>
          </div>
        )}
      </div>

      {loading ? (
        <div className="py-6 text-center text-[12px] text-[var(--text-muted)]">{t("chatTools.imageLoading")}</div>
      ) : error ? (
        <div className="rounded-lg border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3 py-2 text-[11.5px] text-[var(--status-danger)]">
          {t("chatTools.imageLoadFailed", { error })}
        </div>
      ) : activeMode === "slider" && before && after ? (
        <div data-testid="image-diff-slider-stage" className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div style={CHECKER_STYLE} className="relative mx-auto flex max-h-[340px] w-full max-w-[640px] items-center justify-center overflow-hidden rounded-md">
            <img src={after.dataUri} alt={`${file.path} (${t("chatTools.imageAfter")})`} className="max-h-[320px] max-w-full object-contain" />
            <div style={{ clipPath: `inset(0 ${100 - sliderPos}% 0 0)` }} className="pointer-events-none absolute inset-0 flex items-center justify-center">
              <img src={before.dataUri} alt={`${file.path} (${t("chatTools.imageBefore")})`} className="max-h-[320px] max-w-full object-contain" />
            </div>
            <div style={{ left: `${sliderPos}%` }} className="pointer-events-none absolute top-0 bottom-0 w-0.5 bg-[var(--accent-primary)] shadow" />
          </div>
          <div className="flex items-center gap-3">
            <button type="button" onClick={() => inspectImage(before.dataUri, t("chatTools.imageBefore"))} className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--accent-primary)]">
              {t("chatTools.imageBefore")}
            </button>
            <input type="range" min={0} max={100} value={sliderPos} onChange={(e) => setSliderPos(Number(e.target.value))} aria-label={t("chatTools.imageSliderRange")} className="flex-1 accent-[var(--accent-primary)]" />
            <button type="button" onClick={() => inspectImage(after.dataUri, t("chatTools.imageAfter"))} className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--accent-primary)]">
              {t("chatTools.imageAfter")}
            </button>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
          {renderSideCard("before", t("chatTools.imageBefore"), before)}
          {renderSideCard("after", t("chatTools.imageAfter"), after)}
        </div>
      )}

      {!onOpenLightbox && (
        <ImageLightbox
          open={Boolean(localLightbox)}
          src={localLightbox?.src ?? null}
          alt={localLightbox?.alt}
          caption={localLightbox?.caption}
          locale={locale}
          onClose={() => setLocalLightbox(null)}
        />
      )}
    </div>
  );
};
