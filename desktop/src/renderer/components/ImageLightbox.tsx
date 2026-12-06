import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { RotateCcw, X, ZoomIn, ZoomOut } from "lucide-react";
import { useT, type Locale } from "../lib/i18n";
import { useFocusTrap } from "../lib/useFocusTrap";

const SAFE_IMAGE_SRC_RE =
  /^(?:data:image\/(?:png|jpeg|jpg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=\s]+|blob:[^\s]+)$/i;

/** 校验图片预览 URI 是否为安全的光栅或 base64 SVG data/blob URL */
export function isSafeLightboxImageSrc(src: string | null | undefined): src is string {
  return typeof src === "string" && SAFE_IMAGE_SRC_RE.test(src.trim());
}

export interface ImageLightboxProps {
  open: boolean;
  src: string | null;
  alt?: string;
  caption?: string;
  locale?: Locale;
  onClose: () => void;
}

const MIN_SCALE = 0.25;
const MAX_SCALE = 4;
const SCALE_STEP = 0.25;

/**
 * 通用无障碍图片灯箱模态框：支持放大、缩小、重置缩放、Esc 关闭与焦点陷阱。
 */
export const ImageLightbox: React.FC<ImageLightboxProps> = ({
  open,
  src,
  alt,
  caption,
  locale,
  onClose
}) => {
  const t = useT(locale);
  const [scale, setScale] = useState(1);
  const dialogRef = useRef<HTMLDivElement>(null);
  const backdropBtnRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (open) setScale(1);
  }, [open, src]);

  useFocusTrap(dialogRef, {
    active: open,
    onEscape: onClose,
    initialFocusRef: closeBtnRef
  });

  const zoomOut = useCallback(
    () => setScale((s) => Math.max(MIN_SCALE, Number((s - SCALE_STEP).toFixed(2)))),
    []
  );
  const zoomIn = useCallback(
    () => setScale((s) => Math.min(MAX_SCALE, Number((s + SCALE_STEP).toFixed(2)))),
    []
  );
  const resetZoom = useCallback(() => setScale(1), []);

  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        zoomIn();
      } else if (e.key === "-") {
        e.preventDefault();
        zoomOut();
      } else if (e.key === "0") {
        e.preventDefault();
        resetZoom();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, zoomIn, zoomOut, resetZoom]);

  if (!open || !isSafeLightboxImageSrc(src)) return null;

  const label = alt?.trim() || t("chatTools.lightboxTitle");

  const modalNode = (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      data-testid="image-lightbox"
      tabIndex={-1}
      className="eq-modal-enter fixed inset-0 z-50 flex flex-col bg-black/80 p-4 backdrop-blur-sm"
    >
      <div className="relative z-10 mx-auto flex w-full max-w-5xl items-center justify-between gap-3 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)]/95 px-3 py-2 text-[var(--text-primary)] shadow-lg">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[12.5px] font-semibold">{label}</div>
          {caption && (
            <div className="truncate font-mono text-[11px] text-[var(--text-muted)]">{caption}</div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-testid="lightbox-zoom-out-btn"
            disabled={scale <= MIN_SCALE}
            onClick={zoomOut}
            aria-label={t("chatTools.lightboxZoomOut")}
            title={t("chatTools.lightboxZoomOut")}
            className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            <ZoomOut className="h-4 w-4" />
          </button>
          <span
            data-testid="lightbox-zoom-label"
            className="min-w-[46px] text-center tabular-nums font-mono text-[11px] text-[var(--text-secondary)]"
          >
            {Math.round(scale * 100)}%
          </span>
          <button
            type="button"
            data-testid="lightbox-zoom-in-btn"
            disabled={scale >= MAX_SCALE}
            onClick={zoomIn}
            aria-label={t("chatTools.lightboxZoomIn")}
            title={t("chatTools.lightboxZoomIn")}
            className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            <ZoomIn className="h-4 w-4" />
          </button>
          <button
            type="button"
            data-testid="lightbox-zoom-reset-btn"
            disabled={scale === 1}
            onClick={resetZoom}
            aria-label={t("chatTools.lightboxZoomReset")}
            title={t("chatTools.lightboxZoomReset")}
            className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
          <div className="mx-1 h-4 w-px bg-[var(--border-subtle)]" />
          <button
            ref={closeBtnRef}
            type="button"
            data-testid="lightbox-close-btn"
            onClick={onClose}
            aria-label={t("chatTools.lightboxClose")}
            title={t("chatTools.lightboxClose")}
            className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] transition-colors hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div
        ref={backdropBtnRef}
        onWheel={(e) => {
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            if (e.deltaY < 0) zoomIn();
            else if (e.deltaY > 0) zoomOut();
          }
        }}
        className="relative flex min-h-0 flex-1 items-center justify-center overflow-auto p-6"
      >
        <button
          type="button"
          aria-label={t("chatTools.lightboxClose")}
          tabIndex={-1}
          onClick={onClose}
          className="absolute inset-0 h-full w-full cursor-default"
        />
        <img
          src={src.trim()}
          alt={label}
          data-testid="lightbox-image"
          style={{ transform: `scale(${scale})`, transformOrigin: "center center" }}
          className="relative z-10 max-h-full max-w-full rounded-lg border border-white/15 object-contain shadow-2xl transition-transform duration-150"
        />
      </div>
    </div>
  );

  if (typeof document !== "undefined" && document.body && typeof document.createElement === "function") {
    return createPortal(modalNode, document.body);
  }
  return modalNode;
};
