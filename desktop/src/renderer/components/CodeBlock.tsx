import React, { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { highlightCodeToHtml, highlightCodeToHtmlSync } from "../lib/shiki";
import { translate } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";

interface CodeBlockProps {
  code: string;
  language?: string;
  showLineNumbers?: boolean;
  className?: string;
  headerRight?: React.ReactNode;
}

const CodeBlockComponent: React.FC<CodeBlockProps> = ({
  code,
  language,
  showLineNumbers = false,
  className = "",
  headerRight
}) => {
  const theme = useDesktopStore((s) => s.theme);
  const locale = useDesktopStore((s) => s.locale);
  const darkCodeTheme = useDesktopStore((s) => s.settings.code.darkCodeTheme);
  const lightCodeTheme = useDesktopStore((s) => s.settings.code.lightCodeTheme);
  const selectedCodeTheme = theme === "dark" ? darkCodeTheme : lightCodeTheme;
  const [html, setHtml] = useState<string>(
    () => highlightCodeToHtmlSync(code, language, theme, selectedCodeTheme) ?? ""
  );
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const syncRendered = highlightCodeToHtmlSync(code, language, theme, selectedCodeTheme);
    if (syncRendered !== null) {
      setHtml(syncRendered);
      return;
    }
    let cancelled = false;
    void highlightCodeToHtml(code, language, theme, selectedCodeTheme).then((rendered) => {
      if (!cancelled) setHtml(rendered);
    });
    return () => {
      cancelled = true;
    };
  }, [code, language, theme, selectedCodeTheme]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div
      className={`group relative overflow-hidden rounded-xl bg-[var(--bg-input)]/85 ring-1 ring-[var(--border-subtle)]/65 ${className}`}
    >
      <div className="flex items-center justify-between bg-[var(--bg-surface)]/80 px-3.5 py-1.5 text-[11px] text-[var(--text-secondary)]">
        <span className="font-mono text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
          {language || "text"}
        </span>
        <div className="flex items-center gap-2">
          {headerRight}
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {copied ? (
              <>
                <Check className="h-3 w-3 text-[var(--status-ok)]" />
                <span className="text-[var(--status-ok)]">{translate(locale, "copied")}</span>
              </>
            ) : (
              <>
                <Copy className="h-3 w-3" />
                <span>{translate(locale, "copyCode")}</span>
              </>
            )}
          </button>
        </div>
      </div>
      <div
        className={`equaxis-shiki overflow-x-auto ${
          showLineNumbers ? "equaxis-shiki-lines" : ""
        }`}
      >
        {html ? (
          <div dangerouslySetInnerHTML={{ __html: html }} />
        ) : (
          <pre className="shiki">
            <code>{code}</code>
          </pre>
        )}
      </div>
    </div>
  );
};

export const CodeBlock = React.memo(CodeBlockComponent);
