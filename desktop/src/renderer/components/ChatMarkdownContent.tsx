import React from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { resolveChatFileTarget } from "../lib/chat-file-links";
import { getDesktopClient } from "../lib/client";
import { useDesktopStore } from "../store/useDesktopStore";
import { ChatFileLinkPill } from "./ChatFileLinkPill";
import { CodeBlock } from "./CodeBlock";

export const MARKDOWN_REMARK_PLUGINS = [remarkGfm];

const MarkdownCode: NonNullable<Components["code"]> = ({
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

const MarkdownLink: NonNullable<Components["a"]> = ({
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
  code: MarkdownCode,
  a: MarkdownLink,
  pre: MarkdownPre
};

export interface ChatMarkdownContentProps {
  text: string;
}

/** 对话消息共享 Markdown 渲染器（模块级固定组件映射，防止虚拟列表滚动重渲时重建代码块与子树） */
export const ChatMarkdownContent: React.FC<ChatMarkdownContentProps> = React.memo(({ text }) => (
  <div className="equaxis-markdown">
    <Markdown remarkPlugins={MARKDOWN_REMARK_PLUGINS} components={CHAT_MARKDOWN_COMPONENTS}>
      {text}
    </Markdown>
  </div>
));
