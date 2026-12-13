import type { UsageModelBreakdown } from "@shared/protocol";

function csvLabel(name: string | null): string {
  const value = name ?? "";
  const safe = /^\s*[=+\-@]/.test(value) ? "'" + value : value;
  return '"' + safe.replace(/"/g, '""') + '"';
}

export function usageModelCsv(rows: UsageModelBreakdown[]): string {
  return [
    "provider,model,inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens,totalTokens,costUsd",
    ...rows.map(row => [
      csvLabel(row.provider), csvLabel(row.model), row.inputTokens, row.outputTokens,
      row.cacheReadTokens, row.cacheWriteTokens, row.totalTokens, row.costUsd
    ].join(","))
  ].join("\r\n");
}

export function downloadUsageCsv(csv: string, fileName: string): void {
  const file = new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(file);
  link.download = fileName;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
