import React, { useEffect, useState } from "react";
import { highlightCodeToHtml } from "../../../lib/shiki";

const SAMPLE_DIFF_CODE = [
  "function greet(name: string) {",
  '  return "Hello, " + name;',
  "  return `Hello, ${name}!`;",
  "}"
].join("\n");

export const CodeDiffPreview: React.FC<{
  mode: "light" | "dark";
  themeId: string;
  fontSize: number;
  fontFamily: string;
}> = ({ mode, themeId, fontSize, fontFamily }) => {
  const [highlightedLines, setHighlightedLines] = useState<string[]>([]);
  const [surfaceStyle, setSurfaceStyle] = useState<{ bg: string; fg: string }>({
    bg: mode === "light" ? "#ffffff" : "#0d1117",
    fg: mode === "light" ? "#24292f" : "#e6edf3"
  });

  useEffect(() => {
    let cancelled = false;
    void highlightCodeToHtml(SAMPLE_DIFF_CODE, "typescript", mode, themeId).then((html) => {
      if (cancelled) return;
      try {
        const doc = new DOMParser().parseFromString(html, "text/html");
        const pre = doc.querySelector("pre.shiki") as HTMLElement | null;
        if (pre) {
          setSurfaceStyle({
            bg: pre.style.backgroundColor || (mode === "light" ? "#ffffff" : "#0d1117"),
            fg: pre.style.color || (mode === "light" ? "#24292f" : "#e6edf3")
          });
        }
        const lines = Array.from(doc.querySelectorAll(".line")).map((el) => el.innerHTML);
        if (lines.length === 4) {
          setHighlightedLines(lines);
        }
      } catch {
        // catch-ok: Shiki 高亮 HTML 解析失败时回退至纯文本代码行展示
      }
    });
    return () => {
      cancelled = true;
    };
  }, [mode, themeId]);

  const rawLines = SAMPLE_DIFF_CODE.split("\n");
  const lineSpecs = [
    { num: "1", kind: "ctx" as const },
    { num: "2", kind: "del" as const },
    { num: "2", kind: "add" as const },
    { num: "3", kind: "ctx" as const }
  ];

  return (
    <div
      className="overflow-hidden rounded-xl border border-[var(--border-strong)] font-mono leading-[1.55]"
      style={{
        backgroundColor: surfaceStyle.bg,
        color: surfaceStyle.fg,
        fontSize: `${fontSize}px`,
        fontFamily: fontFamily.trim()
          ? `"${fontFamily.replace(/["\\;{}]/g, "").trim()}", var(--font-code)`
          : "var(--font-code)"
      }}
    >
      <div className="py-2">
        {lineSpecs.map((spec, idx) => {
          const rowBg =
            spec.kind === "del"
              ? mode === "light"
                ? "rgba(220, 38, 38, 0.12)"
                : "rgba(248, 113, 113, 0.14)"
              : spec.kind === "add"
                ? mode === "light"
                  ? "rgba(5, 150, 105, 0.12)"
                  : "rgba(52, 211, 153, 0.14)"
                : "transparent";
          const marker = highlightedLines[idx];
          return (
            <div
              key={`${spec.kind}-${idx}`}
              className="flex items-center px-3"
              style={{ backgroundColor: rowBg }}
            >
              <span className="w-5 shrink-0 select-none text-right opacity-45">{spec.num}</span>
              <span className="w-4 shrink-0 select-none text-center text-[10px] opacity-65">
                {spec.kind === "del" ? "-" : spec.kind === "add" ? "+" : " "}
              </span>
              {marker ? (
                <span className="truncate whitespace-pre" dangerouslySetInnerHTML={{ __html: marker }} />
              ) : (
                <span className="truncate whitespace-pre">{rawLines[idx]}</span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
