import React, { useEffect, useMemo, useState } from "react";
import { AlertTriangle, ExternalLink, Maximize2, ZoomIn, ZoomOut } from "lucide-react";
import type { FileReadResult } from "@shared/protocol";
import { decodeBase64ToUint8Array, encodeUtf8ToBase64 } from "../../lib/client";
import { useT } from "../../lib/i18n";
import { ChatMarkdownContent } from "../ChatMarkdownContent";

export type DualModePreviewKind = "markdown" | "svg" | "csv" | "tsv";

export interface CsvPreviewData {
  headers: string[];
  rows: string[][];
  totalRows: number;
  truncated: boolean;
}

const DEFAULT_CSV_PREVIEW_ROWS = 200;

/**
 * 识别支持「预览 / 源码」双模式切换的文本文件类型。
 */
export function detectDualModePreviewKind(relPath: string | null | undefined): DualModePreviewKind | null {
  const clean = String(relPath ?? "")
    .trim()
    .toLowerCase()
    .split(/[?#]/)[0];
  if (!clean) return null;
  if (clean.endsWith(".md") || clean.endsWith(".markdown") || clean.endsWith(".mdx")) {
    return "markdown";
  }
  if (clean.endsWith(".svg")) {
    return "svg";
  }
  if (clean.endsWith(".csv")) {
    return "csv";
  }
  if (clean.endsWith(".tsv")) {
    return "tsv";
  }
  return null;
}

/**
 * 将 SVG 源码编码为 Base64 Data URL，配合 `<img>` 隔离渲染以避免脚本注入风险。
 */
export function encodeSvgToDataUrl(svgText: string): string {
  return `data:image/svg+xml;base64,${encodeUtf8ToBase64(svgText)}`;
}

/**
 * 解析 CSV/TSV 文本为表头与行数据，支持双引号转义并限制最大预览行数。
 */
export function parseCsvPreviewRows(
  text: string,
  options?: { delimiter?: string; maxRows?: number }
): CsvPreviewData {
  const delimiter = options?.delimiter ?? ",";
  const maxRows = Math.max(1, options?.maxRows ?? DEFAULT_CSV_PREVIEW_ROWS);
  const cleaned = String(text ?? "").replace(/^\uFEFF/, "");
  if (!cleaned.trim()) {
    return { headers: [], rows: [], totalRows: 0, truncated: false };
  }

  const parsedRows: string[][] = [];
  let currentRow: string[] = [];
  let currentField = "";
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') {
          currentField += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        currentField += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === delimiter) {
      currentRow.push(currentField);
      currentField = "";
      continue;
    }
    if (ch === "\r") {
      if (cleaned[i + 1] === "\n") {
        i += 1;
      }
      currentRow.push(currentField);
      parsedRows.push(currentRow);
      currentRow = [];
      currentField = "";
      continue;
    }
    if (ch === "\n") {
      currentRow.push(currentField);
      parsedRows.push(currentRow);
      currentRow = [];
      currentField = "";
      continue;
    }
    currentField += ch;
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField);
    parsedRows.push(currentRow);
  }

  while (
    parsedRows.length > 0 &&
    parsedRows[parsedRows.length - 1].length === 1 &&
    parsedRows[parsedRows.length - 1][0] === ""
  ) {
    parsedRows.pop();
  }

  if (parsedRows.length === 0) {
    return { headers: [], rows: [], totalRows: 0, truncated: false };
  }

  const headers = parsedRows[0];
  const bodyRows = parsedRows.slice(1);
  const sliced = bodyRows.slice(0, maxRows);
  return {
    headers,
    rows: sliced,
    totalRows: bodyRows.length,
    truncated: bodyRows.length > sliced.length
  };
}

function extractBase64FromDataUrl(dataUrl: string | undefined): string | null {
  if (!dataUrl || !dataUrl.startsWith("data:")) return null;
  const marker = ";base64,";
  const idx = dataUrl.indexOf(marker);
  if (idx < 0) return null;
  return dataUrl.slice(idx + marker.length);
}

function extractDisplayFileName(relPath: string): string {
  const parts = String(relPath ?? "").split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || relPath;
}

export interface FileRichPreviewProps {
  previewFile: FileReadResult | null;
  relPath: string;
  draftContent?: string;
  dualModeKind: DualModePreviewKind | null;
  onOpenSystemDefault?: () => void;
}

export const FileRichPreview: React.FC<FileRichPreviewProps> = ({
  previewFile,
  relPath,
  draftContent,
  dualModeKind,
  onOpenSystemDefault
}) => {
  const t = useT();
  const [zoom, setZoom] = useState(1);
  const [fitMode, setFitMode] = useState(true);
  const [pdfBlobUrl, setPdfBlobUrl] = useState<string | null>(null);

  const fileName = useMemo(() => extractDisplayFileName(relPath), [relPath]);

  // 切换文件时重置图片缩放状态
  useEffect(() => {
    setZoom(1);
    setFitMode(true);
  }, [relPath]);

  // PDF 在浏览器运行时转为 Blob URL，避免巨型 data: URL 被 iframe CSP 或长度限制拦截
  useEffect(() => {
    if (previewFile?.mediaKind !== "pdf" || previewFile.truncated || !previewFile.dataUrl) {
      setPdfBlobUrl(null);
      return;
    }
    if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
      setPdfBlobUrl(null);
      return;
    }
    const base64 = extractBase64FromDataUrl(previewFile.dataUrl);
    if (!base64) {
      setPdfBlobUrl(null);
      return;
    }
    let createdUrl: string | null = null;
    try {
      const rawBytes = decodeBase64ToUint8Array(base64);
      const copy = new Uint8Array(rawBytes.byteLength);
      copy.set(rawBytes);
      const blob = new Blob([copy], { type: previewFile.mimeType || "application/pdf" });
      createdUrl = URL.createObjectURL(blob);
      setPdfBlobUrl(createdUrl);
    } catch {
      // catch-ok: 解码失败时保持 null，由外层回退到占位/系统打开提示
      setPdfBlobUrl(null);
    }
    return () => {
      if (createdUrl && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [previewFile?.mediaKind, previewFile?.truncated, previewFile?.dataUrl, previewFile?.mimeType]);

  const textSource = draftContent ?? previewFile?.content ?? "";
  const svgDataUrl = useMemo(
    () => (dualModeKind === "svg" ? encodeSvgToDataUrl(textSource) : ""),
    [dualModeKind, textSource]
  );

  const csvData = useMemo(() => {
    if (dualModeKind !== "csv" && dualModeKind !== "tsv") {
      return null;
    }
    return parseCsvPreviewRows(textSource, {
      delimiter: dualModeKind === "tsv" ? "\t" : ","
    });
  }, [dualModeKind, textSource]);

  const renderTooLargeFallback = (testId: string) => (
    <div
      data-testid={testId}
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
    >
      <div className="flex max-w-md items-start gap-2.5 rounded-xl border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-4 py-3 text-left text-[12px] text-[var(--text-primary)]">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-warn)]" />
        <span>{t("ccs.files.mediaTooLarge")}</span>
      </div>
      {onOpenSystemDefault && (
        <button
          type="button"
          onClick={onOpenSystemDefault}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
        >
          <ExternalLink className="h-3.5 w-3.5" />
          <span>{t("ccs.files.openSystemDefault")}</span>
        </button>
      )}
    </div>
  );

  // 1) 图片（位图或 SVG）
  if (previewFile?.mediaKind === "image" || dualModeKind === "svg") {
    const isRasterTruncated = previewFile?.mediaKind === "image" && (previewFile.truncated || !previewFile.dataUrl);
    if (isRasterTruncated) {
      return renderTooLargeFallback("file-image-too-large");
    }
    const imgSrc = dualModeKind === "svg" ? svgDataUrl : previewFile?.dataUrl || "";
    const zoomPercent = Math.round(zoom * 100);

    return (
      <div
        data-testid="file-image-preview"
        data-preview-kind={dualModeKind === "svg" ? "svg" : "image"}
        className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]"
      >
        <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-surface-muted)] px-3 py-1.5">
          <span className="truncate font-mono text-[11px] text-[var(--text-muted)]">{fileName}</span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              aria-label={t("ccs.files.zoomOut")}
              title={t("ccs.files.zoomOut")}
              disabled={!fitMode && zoom <= 0.25}
              onClick={() => {
                setFitMode(false);
                setZoom((prev) => Math.max(0.25, Number((prev - 0.25).toFixed(2))));
              }}
              className="inline-flex h-6 w-6 items-center justify-center rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </button>
            <span className="min-w-[44px] text-center font-mono text-[11px] text-[var(--text-secondary)]">
              {fitMode ? t("ccs.files.zoomFit") : `${zoomPercent}%`}
            </span>
            <button
              type="button"
              aria-label={t("ccs.files.zoomIn")}
              title={t("ccs.files.zoomIn")}
              disabled={!fitMode && zoom >= 4}
              onClick={() => {
                setFitMode(false);
                setZoom((prev) => Math.min(4, Number((prev + 0.25).toFixed(2))));
              }}
              className="inline-flex h-6 w-6 items-center justify-center rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-label={t("ccs.files.zoomFit")}
              title={t("ccs.files.zoomFit")}
              onClick={() => {
                setFitMode(true);
                setZoom(1);
              }}
              className="inline-flex h-6 items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[10.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
            >
              <Maximize2 className="h-3 w-3" />
              <span>{t("ccs.files.zoomFit")}</span>
            </button>
          </div>
        </div>
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-[radial-gradient(var(--border-subtle)_1px,transparent_1px)] [background-size:16px_16px] p-4">
          <img
            src={imgSrc}
            alt={fileName}
            style={
              fitMode
                ? undefined
                : {
                    transform: `scale(${zoom})`,
                    transformOrigin: "center center"
                  }
            }
            className={
              fitMode
                ? "max-h-full max-w-full rounded border border-[var(--border-subtle)] bg-white/80 object-contain shadow-sm"
                : "rounded border border-[var(--border-subtle)] bg-white/80 shadow-sm transition-transform"
            }
          />
        </div>
      </div>
    );
  }

  // 2) PDF 预览
  if (previewFile?.mediaKind === "pdf") {
    if (previewFile.truncated || !previewFile.dataUrl) {
      return renderTooLargeFallback("file-pdf-too-large");
    }
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
        {pdfBlobUrl ? (
          <iframe
            data-testid="file-pdf-preview-frame"
            title={fileName}
            src={pdfBlobUrl}
            className="h-full w-full flex-1 border-0 bg-white"
          />
        ) : (
          <div
            data-testid="file-pdf-preview-frame"
            data-pdf-loading="true"
            className="flex min-h-0 flex-1 items-center justify-center p-6 text-[12px] text-[var(--text-muted)]"
          >
            {t("ccs.files.pdfLoading")}
          </div>
        )}
      </div>
    );
  }

  // 3) 音频 / 视频
  if (previewFile?.mediaKind === "audio") {
    if (previewFile.truncated || !previewFile.dataUrl) {
      return renderTooLargeFallback("file-audio-too-large");
    }
    return (
      <div
        data-testid="file-audio-preview"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 bg-[var(--bg-canvas)] p-6"
      >
        <div className="font-mono text-[12px] font-medium text-[var(--text-primary)]">{fileName}</div>
        <audio controls src={previewFile.dataUrl} className="w-full max-w-md">
          <track kind="captions" />
        </audio>
      </div>
    );
  }

  if (previewFile?.mediaKind === "video") {
    if (previewFile.truncated || !previewFile.dataUrl) {
      return renderTooLargeFallback("file-video-too-large");
    }
    return (
      <div
        data-testid="file-video-preview"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-auto bg-[var(--bg-canvas)] p-4"
      >
        <video
          controls
          src={previewFile.dataUrl}
          className="max-h-full max-w-full rounded-lg border border-[var(--border-subtle)] bg-black shadow-sm"
        >
          <track kind="captions" />
        </video>
      </div>
    );
  }

  // 4) Markdown 富文本预览
  if (dualModeKind === "markdown") {
    return (
      <div
        data-testid="file-markdown-preview"
        className="min-h-0 flex-1 overflow-y-auto bg-[var(--bg-canvas)] px-5 py-4"
      >
        <ChatMarkdownContent text={textSource} />
      </div>
    );
  }

  // 5) CSV / TSV 表格预览
  if ((dualModeKind === "csv" || dualModeKind === "tsv") && csvData) {
    return (
      <div
        data-testid="file-csv-preview"
        className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]"
      >
        {csvData.truncated && (
          <div className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-muted)] px-3 py-1 text-[11px] text-[var(--text-muted)]">
            {t("ccs.files.csvTruncatedHint", {
              shown: csvData.rows.length,
              total: csvData.totalRows
            })}
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-auto p-3">
          {csvData.headers.length === 0 ? (
            <div className="py-6 text-center text-[12px] text-[var(--text-muted)]">
              {t("ccs.files.emptyTitle")}
            </div>
          ) : (
            <table className="w-full border-collapse text-left font-mono text-[11.5px]">
              <thead className="sticky top-0 bg-[var(--bg-surface-muted)] text-[var(--text-primary)]">
                <tr>
                  <th className="border border-[var(--border-subtle)] px-2 py-1 text-right text-[10px] text-[var(--text-muted)]">
                    #
                  </th>
                  {csvData.headers.map((header, colIdx) => (
                    <th
                      key={`h-${colIdx}`}
                      className="border border-[var(--border-subtle)] px-2.5 py-1.5 font-semibold"
                    >
                      {header}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {csvData.rows.map((row, rowIdx) => (
                  <tr
                    key={`r-${rowIdx}`}
                    className="odd:bg-[var(--bg-canvas)] even:bg-[var(--bg-surface)]/50 hover:bg-[var(--bg-hover)]"
                  >
                    <td className="border border-[var(--border-subtle)] px-2 py-1 text-right text-[10px] text-[var(--text-muted)]">
                      {rowIdx + 1}
                    </td>
                    {csvData.headers.map((_, colIdx) => (
                      <td
                        key={`c-${rowIdx}-${colIdx}`}
                        className="max-w-[280px] truncate border border-[var(--border-subtle)] px-2.5 py-1 text-[var(--text-secondary)]"
                        title={row[colIdx] ?? ""}
                      >
                        {row[colIdx] ?? ""}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    );
  }

  return null;
};
