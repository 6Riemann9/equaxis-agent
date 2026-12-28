import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { RotateCcw, X, ZoomIn, ZoomOut } from "lucide-react";
import { useT, type Locale } from "../lib/i18n";
import { useFocusTrap } from "../lib/useFocusTrap";
import { isImeComposingKeyEvent } from "../lib/useImeSafeEnter";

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
  const [baseSize, setBaseSize] = useState<{ width: number; height: number } | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const visible = open && isSafeLightboxImageSrc(src);
  const imgRef = useRef<HTMLImageElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  const measureBaseSize = useCallback(() => {
    const viewport = viewportRef.current;
    const img = imgRef.current;
    if (!viewport || !img || !img.naturalWidth || !img.naturalHeight) return;
    const maxW = Math.max(120, viewport.clientWidth - 48);
    const maxH = Math.max(120, viewport.clientHeight - 48);
    const fit = Math.min(maxW / img.naturalWidth, maxH / img.naturalHeight, 1);
    setBaseSize({
      width: Math.max(1, Math.round(img.naturalWidth * fit)),
      height: Math.max(1, Math.round(img.naturalHeight * fit))
    });
  }, []);

  useEffect(() => {
    const image = imgRef.current;
    if (!visible || !image) return;
    setScale(1);
    setBaseSize(null);
    // Cached and freshly loaded images must both fit the current viewport.
    if (image.complete) measureBaseSize();
    image.addEventListener("load", measureBaseSize);
    window.addEventListener("resize", measureBaseSize);
    return () => {
      image.removeEventListener("load", measureBaseSize);
      window.removeEventListener("resize", measureBaseSize);
    };
  }, [visible, src, measureBaseSize]);

  useFocusTrap(dialogRef, {
    active: visible,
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
    if (!visible || typeof document === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isImeComposingKeyEvent(e) || e.altKey || !dialogRef.current?.contains(e.target as Node)) return;
      const viewport = viewportRef.current;
      if (viewport && !e.ctrlKey && !e.metaKey) {
        const x = e.key === "ArrowLeft" ? -64 : e.key === "ArrowRight" ? 64 : 0;
        const y = e.key === "ArrowUp" ? -64 : e.key === "ArrowDown" ? 64 : 0;
        if (x || y) {
          e.preventDefault();
          e.stopPropagation();
          viewport.scrollBy(x, y);
          return;
        }
      }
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
  }, [visible, zoomIn, zoomOut, resetZoom]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!visible || !viewport) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        e.stopPropagation();
        if (e.deltaY < 0) zoomIn();
        else if (e.deltaY > 0) zoomOut();
      }
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", onWheel);
  }, [visible, zoomIn, zoomOut]);

  if (!visible) return null;

  const label = alt?.trim() || t("chatTools.lightboxTitle");
  const zoomedImgStyle: React.CSSProperties | undefined = baseSize ? {
    width: Math.max(1, Math.round(baseSize.width * scale)),
    height: Math.max(1, Math.round(baseSize.height * scale)),
    maxWidth: "none",
    maxHeight: "none"
  } : undefined;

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
      <div className="relative z-20 mx-auto flex w-full max-w-5xl items-center justify-between gap-3 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)]/95 px-3 py-2 text-[var(--text-primary)] shadow-lg">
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
            role="status" aria-atomic="true"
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
        ref={viewportRef}
        role="region"
        aria-label={t("chatTools.lightboxTitle")}
        className="relative z-10 flex min-h-0 flex-1 overflow-auto p-6 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-primary)]"
      >
        <button
          type="button"
          aria-label={t("chatTools.lightboxClose")}
          tabIndex={-1}
          onClick={onClose}
          className="fixed inset-0 cursor-default"
        />
        <div className="relative m-auto flex shrink-0 items-center justify-center">
          <img
            ref={imgRef}
            src={src.trim()}
            alt={label}
            data-testid="lightbox-image"
            style={zoomedImgStyle}
            className="rounded-lg border border-white/15 object-contain shadow-2xl transition-all duration-150 max-h-full max-w-full"
          />
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined" && document.body && typeof document.createElement === "function") {
    return createPortal(modalNode, document.body);
  }
  return modalNode;
};
