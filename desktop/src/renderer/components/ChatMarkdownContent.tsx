import React, { useContext, useMemo } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { splitTextByFindQuery } from "../lib/chat-find";
import { flattenFileTreeRelPaths, resolveChatFileTarget } from "../lib/chat-file-links";
import { getDesktopClient } from "../lib/client";
import { useDesktopStore } from "../store/useDesktopStore";
import { ChatFileLinkPill } from "./ChatFileLinkPill";
import { CodeBlock } from "./CodeBlock";

export const MARKDOWN_REMARK_PLUGINS = [remarkGfm];

export const ChatFileResolveContext = React.createContext<readonly string[]>([]);

const MarkdownFindContext = React.createContext<{ query: string; isActiveMatch: boolean }>({
  query: "",
  isActiveMatch: false
});

function extractNodeText(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractNodeText).join("");
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractNodeText(node.props?.children);
  }
  return "";
}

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
          data-find-active={isActiveMatch ? "true" : undefined}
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
  const fileTree = useDesktopStore((s) => s.fileTree);
  const sessionToolPaths = useContext(ChatFileResolveContext);
  const workspaceRelPaths = useMemo(() => flattenFileTreeRelPaths(fileTree), [fileTree]);
  const { query, isActiveMatch } = useContext(MarkdownFindContext);
  const raw = extractNodeText(children).replace(/\n$/, "");
  const match = /language-([^\s]+)/.exec(className || "");
  const isBlock = Boolean(match) || raw.includes("\n");
  if (!isBlock) {
    const highlighted = renderHighlightedChildren(children, query, isActiveMatch);
    const fileTarget = resolveChatFileTarget(raw, cwd, {
      allowExternalAbs: true,
      workspaceRelPaths,
      sessionToolPaths
    });
    if (fileTarget) {
      return <ChatFileLinkPill target={fileTarget} label={highlighted} />;
    }
    return (
      <code
        {...rest}
        className="rounded-[5px] bg-[var(--bg-elevated)]/80 px-1.5 py-[1px] font-mono text-[0.88em] text-[var(--accent-primary)]"
      >
        {highlighted}
      </code>
    );
  }
  return (
    <CodeBlock
      code={raw}
      language={match?.[1] || "text"}
      className="my-3"
      highlightQuery={query}
      isActiveFindMatch={isActiveMatch}
    />
  );
};

export const ChatMarkdownLink: React.FC<AnchorElementProps> = ({
  href = "",
  children,
  node: _node,
  ...rest
}) => {
  const cwd = useDesktopStore((s) => s.cwd);
  const fileTree = useDesktopStore((s) => s.fileTree);
  const sessionToolPaths = useContext(ChatFileResolveContext);
  const workspaceRelPaths = useMemo(() => flattenFileTreeRelPaths(fileTree), [fileTree]);
  const openPreviewTarget = useDesktopStore((s) => s.openPreviewTarget);
  const openFileEditor = useDesktopStore((s) => s.openFileEditor);
  const { query, isActiveMatch } = useContext(MarkdownFindContext);
  const fileTarget = resolveChatFileTarget(href, cwd, {
    allowExternalAbs: true,
    workspaceRelPaths,
    sessionToolPaths
  });

  return (
    <a
      {...rest}
      href={href}
      {...(fileTarget
        ? {
            "data-chat-file-target": "true",
            "data-chat-file-rel": fileTarget.relPath,
            "data-chat-file-abs": fileTarget.absPath || "",
            "data-chat-file-external": fileTarget.isExternal ? "true" : "false",
            "data-chat-file-html": fileTarget.isHtml ? "true" : "false",
            "data-chat-file-display": fileTarget.displayText,
            ...(typeof fileTarget.line === "number" ? { "data-chat-file-line": String(fileTarget.line) } : {})
          }
        : {})}
      onClick={(e) => {
        if (fileTarget) {
          e.preventDefault();
          if (fileTarget.isHtml && !fileTarget.isExternal) {
            void openPreviewTarget(fileTarget.relPath).catch(() => undefined);
          } else {
            void openFileEditor(fileTarget.relPath, { absPath: fileTarget.absPath, line: fileTarget.line });
          }
          return;
        }
        if (/^https?:\/\//i.test(href)) {
          e.preventDefault();
          void getDesktopClient().openExternal?.(href);
          return;
        }
        if (!href.startsWith("#")) {
          e.preventDefault();
        }
      }}
    >
      {renderHighlightedChildren(children, query, isActiveMatch)}
    </a>
  );
};

const MarkdownPre: NonNullable<Components["pre"]> = ({ children }) => <>{children}</>;

export const ChatMarkdownTable: NonNullable<Components["table"]> = ({ node: _node, ...rest }) => (
  <div className="my-2 w-full overflow-x-auto">
    <table {...rest} />
  </div>
);

function createHighlightedTag<K extends keyof React.JSX.IntrinsicElements>(Tag: K) {
  const Wrapped: React.FC<Record<string, unknown> & { children?: React.ReactNode }> = ({
    children,
    node: _node,
    ...rest
  }) => {
    const { query, isActiveMatch } = useContext(MarkdownFindContext);
    return React.createElement(Tag, rest, renderHighlightedChildren(children, query, isActiveMatch));
  };
  return Wrapped;
}

export const CHAT_MARKDOWN_COMPONENTS: Components = {
  code: MarkdownCode as Components["code"],
  a: ChatMarkdownLink as Components["a"],
  pre: MarkdownPre,
  table: ChatMarkdownTable,
  p: createHighlightedTag("p") as Components["p"],
  li: createHighlightedTag("li") as Components["li"],
  h1: createHighlightedTag("h1") as Components["h1"],
  h2: createHighlightedTag("h2") as Components["h2"],
  h3: createHighlightedTag("h3") as Components["h3"],
  h4: createHighlightedTag("h4") as Components["h4"],
  h5: createHighlightedTag("h5") as Components["h5"],
  h6: createHighlightedTag("h6") as Components["h6"],
  blockquote: createHighlightedTag("blockquote") as Components["blockquote"],
  strong: createHighlightedTag("strong") as Components["strong"],
  em: createHighlightedTag("em") as Components["em"],
  del: createHighlightedTag("del") as Components["del"],
  td: createHighlightedTag("td") as Components["td"],
  th: createHighlightedTag("th") as Components["th"]
};

export interface ChatMarkdownContentProps {
  text: string;
  highlightQuery?: string;
  isActiveFindMatch?: boolean;
  sessionToolPaths?: readonly string[];
}

/** 对话消息共享 Markdown 渲染器（通过 Context 传递搜索高亮，模块级组件映射恒定以防止 CodeBlock 闪烁重建） */
export const ChatMarkdownContent: React.FC<ChatMarkdownContentProps> = React.memo(
  ({ text, highlightQuery = "", isActiveFindMatch = false, sessionToolPaths }) => {
    const cleanQuery = highlightQuery.trim();
    const contextValue = useMemo(
      () => ({ query: cleanQuery, isActiveMatch: isActiveFindMatch }),
      [cleanQuery, isActiveFindMatch]
    );
    const mdTree = (
      <MarkdownFindContext.Provider value={contextValue}>
        <div className="equaxis-markdown">
          <Markdown remarkPlugins={MARKDOWN_REMARK_PLUGINS} components={CHAT_MARKDOWN_COMPONENTS}>
            {text}
          </Markdown>
        </div>
      </MarkdownFindContext.Provider>
    );
    return sessionToolPaths ? (
      <ChatFileResolveContext.Provider value={sessionToolPaths}>{mdTree}</ChatFileResolveContext.Provider>
    ) : (
      mdTree
    );
  }
);
