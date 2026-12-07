import React, { useMemo } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { splitTextByFindQuery } from "../lib/chat-find";
import { resolveChatFileTarget } from "../lib/chat-file-links";
import { getDesktopClient } from "../lib/client";
import { useDesktopStore } from "../store/useDesktopStore";
import { ChatFileLinkPill } from "./ChatFileLinkPill";
import { CodeBlock } from "./CodeBlock";

export const MARKDOWN_REMARK_PLUGINS = [remarkGfm];

function renderHighlightedChildren(
  children: React.ReactNode,
  query: string,
  isActiveMatch: boolean
): React.ReactNode {
  if (!query.trim()) return children;
  if (typeof children === "string") {
    const segs = splitTextByFindQuery(children, query);
    if (!segs.some((s) => s.match)) return children;
    return segs.map((seg, idx) =>
      seg.match ? (
        <mark
          key={idx}
          data-testid="chat-find-highlight"
          className={
            isActiveMatch
              ? "rounded-sm bg-[var(--accent-primary)]/35 px-0.5 text-[var(--text-primary)] ring-1 ring-[var(--accent-primary)]"
              : "rounded-sm bg-[var(--status-warn-soft)] px-0.5 text-[var(--text-primary)]"
          }
        >
          {seg.text}
        </mark>
      ) : (
        <React.Fragment key={idx}>{seg.text}</React.Fragment>
      )
    );
  }
  if (Array.isArray(children)) {
    return children.map((child, idx) => (
      <React.Fragment key={idx}>{renderHighlightedChildren(child, query, isActiveMatch)}</React.Fragment>
    ));
  }
  return children;
}

type CodeElementProps = React.ComponentPropsWithoutRef<"code"> & { node?: unknown };
type AnchorElementProps = React.ComponentPropsWithoutRef<"a"> & { node?: unknown };

const MarkdownCode: React.FC<CodeElementProps> = ({
  className,
  children,
  node: _node,
  ...rest
}) => {
  const cwd = useDesktopStore((s) => s.cwd);
  const raw = String(children ?? "").replace(/\n$/, "");
  const match = /language-([^\s]+)/.exec(className || "");
  const isBlock = Boolean(match) || raw.includes("\n");
  if (!isBlock) {
    const fileTarget = resolveChatFileTarget(raw, cwd);
    if (fileTarget) {
      return <ChatFileLinkPill target={fileTarget} label={children} />;
    }
    return (
      <code
        {...rest}
        className="rounded-[5px] bg-[var(--bg-elevated)]/80 px-1.5 py-[1px] font-mono text-[0.88em] text-[var(--accent-primary)]"
      >
        {children}
      </code>
    );
  }
  return <CodeBlock code={raw} language={match?.[1] || "text"} className="my-3" />;
};

const MarkdownLink: React.FC<AnchorElementProps> = ({
  href = "",
  children,
  node: _node,
  ...rest
}) => {
  const cwd = useDesktopStore((s) => s.cwd);
  const openPreviewTarget = useDesktopStore((s) => s.openPreviewTarget);
  const openFileEditor = useDesktopStore((s) => s.openFileEditor);
  const fileTarget = resolveChatFileTarget(href, cwd);

  return (
    <a
      {...rest}
      href={href}
      onClick={(e) => {
        if (fileTarget) {
          e.preventDefault();
          if (fileTarget.isHtml) {
            void openPreviewTarget(fileTarget.relPath).catch(() => undefined);
          } else {
            void openFileEditor(fileTarget.relPath);
          }
        } else if (/^https?:\/\//i.test(href)) {
          e.preventDefault();
          void getDesktopClient().openExternal?.(href);
        }
      }}
    >
      {children}
    </a>
  );
};

const MarkdownPre: NonNullable<Components["pre"]> = ({ children }) => <>{children}</>;

export const CHAT_MARKDOWN_COMPONENTS: Components = {
  code: MarkdownCode as Components["code"],
  a: MarkdownLink as Components["a"],
  pre: MarkdownPre
};

function buildHighlightedMarkdownComponents(query: string, isActiveMatch: boolean): Components {
  const wrapTag = <K extends keyof React.JSX.IntrinsicElements>(Tag: K) => {
    const Wrapped: React.FC<Record<string, unknown> & { children?: React.ReactNode }> = ({
      children,
      node: _node,
      ...rest
    }) => React.createElement(Tag, rest, renderHighlightedChildren(children, query, isActiveMatch));
    return Wrapped;
  };
  return {
    ...CHAT_MARKDOWN_COMPONENTS,
    p: wrapTag("p") as Components["p"],
    li: wrapTag("li") as Components["li"],
    h1: wrapTag("h1") as Components["h1"],
    h2: wrapTag("h2") as Components["h2"],
    h3: wrapTag("h3") as Components["h3"],
    h4: wrapTag("h4") as Components["h4"],
    h5: wrapTag("h5") as Components["h5"],
    h6: wrapTag("h6") as Components["h6"],
    blockquote: wrapTag("blockquote") as Components["blockquote"],
    strong: wrapTag("strong") as Components["strong"],
    em: wrapTag("em") as Components["em"],
    del: wrapTag("del") as Components["del"],
    td: wrapTag("td") as Components["td"],
    th: wrapTag("th") as Components["th"],
    code: (({ className, children, node: _node, ...rest }: CodeElementProps) => {
      const raw = String(children ?? "").replace(/\n$/, "");
      const match = /language-([^\s]+)/.exec(className || "");
      if (Boolean(match) || raw.includes("\n")) {
        return (
          <CodeBlock
            code={raw}
            language={match?.[1] || "text"}
            className="my-3"
            highlightQuery={query}
            isActiveFindMatch={isActiveMatch}
          />
        );
      }
      return (
        <MarkdownCode className={className} {...rest}>
          {renderHighlightedChildren(children, query, isActiveMatch)}
        </MarkdownCode>
      );
    }) as Components["code"],
    a: (({ children, node: _node, ...rest }: AnchorElementProps) => (
      <MarkdownLink {...rest}>{renderHighlightedChildren(children, query, isActiveMatch)}</MarkdownLink>
    )) as Components["a"]
  };
}

export interface ChatMarkdownContentProps {
  text: string;
  highlightQuery?: string;
  isActiveFindMatch?: boolean;
}

/** 对话消息共享 Markdown 渲染器（模块级固定组件映射，防止虚拟列表滚动重渲时重建代码块与子树） */
export const ChatMarkdownContent: React.FC<ChatMarkdownContentProps> = React.memo(
  ({ text, highlightQuery = "", isActiveFindMatch = false }) => {
    const cleanQuery = highlightQuery.trim();
    const components = useMemo(
      () =>
        cleanQuery
          ? buildHighlightedMarkdownComponents(cleanQuery, isActiveFindMatch)
          : CHAT_MARKDOWN_COMPONENTS,
      [cleanQuery, isActiveFindMatch]
    );
    return (
      <div className="equaxis-markdown">
        <Markdown remarkPlugins={MARKDOWN_REMARK_PLUGINS} components={components}>
          {text}
        </Markdown>
      </div>
    );
  }
);
