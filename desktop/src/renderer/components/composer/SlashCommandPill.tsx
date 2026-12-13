import React from "react";
import {
  BookOpen,
  FileSearch,
  Hexagon,
  ListTodo,
  MessageSquarePlus,
  MessagesSquare,
  Minimize2,
  ShieldCheck,
  Sparkles,
  Terminal,
  Timer,
  X
} from "lucide-react";
import type {
  ComposerCommandAttachment,
  ComposerMentionAttachment
} from "../../lib/composer-attachments";
import { type Locale, useT } from "../../lib/i18n";
import { NerdFileIcon } from "../NerdIcons";

const QUICK_COMMAND_TOKEN_RE = /^\/([a-zA-Z0-9][a-zA-Z0-9_.:-]*)[ ]$/;
const QUICK_MENTION_TOKEN_RE =
  /^@((?:[A-Za-z0-9_.\-/\\]*\.[A-Za-z0-9_-]+)|(?:[A-Za-z0-9_.-]+[/\\][A-Za-z0-9_.\-/\\]*))[ ]$/;

/**
 * 识别用户在空输入行首直接手敲完整命令+空格或文件路径+空格的快捷转胶囊触发。
 */
export function matchQuickInlineToken(
  value: string,
  commands: readonly { name: string }[]
): { kind: "command" | "mention"; value: string } | null {
  const cmdMatch = QUICK_COMMAND_TOKEN_RE.exec(value);
  if (cmdMatch) {
    const typedLower = cmdMatch[1].toLowerCase();
    // A real /cmd takes priority over a skill with the same short name.
    const matchedCmd = commands.find((c) => c.name.toLowerCase() === typedLower)
      ?? commands.find((c) => c.name.toLowerCase() === `skill:${typedLower}`);
    if (matchedCmd) {
      return { kind: "command", value: matchedCmd.name };
    }
  }

  const mentionMatch = QUICK_MENTION_TOKEN_RE.exec(value);
  if (mentionMatch) {
    return { kind: "mention", value: mentionMatch[1] };
  }

  return null;
}

/**
 * 为斜杠命令返回语义化小图标（供输入框胶囊、斜杠菜单列表与用户消息气泡共用）。
 */
export const SlashCommandIcon: React.FC<{
  name: string;
  className?: string;
}> = ({ name, className = "h-3.5 w-3.5 shrink-0" }) => {
  const lower = name.trim().toLowerCase();
  const iconCls = `${className} text-[var(--accent-primary)]`;
  if (lower === "btw") return <MessageSquarePlus className={iconCls} />;
  if (lower === "plan") return <ListTodo className={iconCls} />;
  if (lower === "swarm") return <Hexagon className={iconCls} />;
  if (lower === "compact") return <Minimize2 className={iconCls} />;
  if (lower === "learn") return <BookOpen className={iconCls} />;
  if (lower === "grill-me") return <MessagesSquare className={iconCls} />;
  if (lower === "code-review") return <FileSearch className={iconCls} />;
  if (lower === "ultrareview") return <ShieldCheck className={iconCls} />;
  if (lower === "goal" || lower.includes("timer") || lower.includes("schedule")) {
    return <Timer className={iconCls} />;
  }
  if (lower.startsWith("skill:")) return <Sparkles className={iconCls} />;
  return <Terminal className={iconCls} />;
};

export interface SlashCommandPillProps {
  name: string;
  variant: "composer" | "message";
  children?: React.ReactNode;
  onRemove?: () => void;
  removeLabel?: string;
  testId?: string;
}

/**
 * 统一的斜杠命令圆角边框带图标胶囊（同时服务于输入框光标左侧与已发送消息气泡）。
 */
export const SlashCommandPill: React.FC<SlashCommandPillProps> = ({
  name,
  variant,
  children,
  onRemove,
  removeLabel,
  testId
}) => {
  const resolvedTestId =
    testId ?? (variant === "composer" ? "composer-command-pill" : "message-command-pill");

  if (variant === "composer") {
    return (
      <span
        data-testid={resolvedTestId}
        data-command-name={name}
        title={`/${name}`}
        className="inline-flex h-6 max-w-[200px] shrink-0 items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-[12px] font-medium text-[var(--text-primary)] shadow-[0_1px_2px_rgba(0,0,0,0.06)] transition-colors hover:border-[var(--accent-primary)]/50"
      >
        <SlashCommandIcon name={name} className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate leading-none">{name}</span>
        {onRemove && (
          <button
            type="button"
            data-testid="composer-command-remove-btn"
            aria-label={removeLabel ?? `/${name}`}
            title={removeLabel ?? `/${name}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation();
              onRemove();
            }}
            className="ml-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-2.5 w-2.5" />
          </button>
        )}
      </span>
    );
  }

  return (
    <span
      data-testid={resolvedTestId}
      data-command-name={name}
      title={`/${name}`}
      className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-strong)]/85 bg-[var(--bg-elevated)]/85 px-2 py-0.5 text-[12px] font-medium leading-snug text-[var(--text-primary)] shadow-[0_1px_1px_rgba(0,0,0,0.04)] align-baseline"
    >
      <SlashCommandIcon name={name} className="h-3.5 w-3.5 shrink-0" />
      <span className="leading-none">{children ?? name}</span>
    </span>
  );
};

export interface FileMentionPillProps {
  path: string;
  variant: "composer" | "message";
  children?: React.ReactNode;
  onRemove?: () => void;
  removeLabel?: string;
  testId?: string;
}

/**
 * 统一的 `@文件路径` 引用圆角边框带文件图标胶囊（输入框光标左侧与用户气泡样式完全一致）。
 */
export const FileMentionPill: React.FC<FileMentionPillProps> = ({
  path,
  variant,
  children,
  onRemove,
  removeLabel,
  testId
}) => {
  const resolvedTestId =
    testId ?? (variant === "composer" ? "composer-mention-pill" : "message-mention-pill");

  if (variant === "composer") {
    return (
      <span
        data-testid={resolvedTestId}
        data-mention-path={path}
        title={path}
        className="inline-flex h-6 max-w-[220px] shrink-0 items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-[12px] font-medium text-[var(--text-primary)] shadow-[0_1px_2px_rgba(0,0,0,0.06)] transition-colors hover:border-[var(--accent-primary)]/50"
      >
        <NerdFileIcon fileName={path} className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate font-mono text-[11.5px] leading-none">{path}</span>
        {onRemove && (
          <button
            type="button"
            data-testid="composer-mention-remove-btn"
            aria-label={removeLabel ?? path}
            title={removeLabel ?? path}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation();
              onRemove();
            }}
            className="ml-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-2.5 w-2.5" />
          </button>
        )}
      </span>
    );
  }

  return (
    <span
      data-testid={resolvedTestId}
      data-mention-path={path}
      title={path}
      className="mx-0.5 inline-flex max-w-full items-center gap-1.5 rounded-md border border-[var(--border-strong)]/80 bg-[var(--bg-elevated)]/85 px-2 py-0.5 font-mono text-[11.5px] font-medium leading-snug text-[var(--text-primary)] shadow-[0_1px_1px_rgba(0,0,0,0.04)] align-baseline"
    >
      <NerdFileIcon fileName={path} className="h-3.5 w-3.5 shrink-0" />
      <span className="truncate">{children ?? path}</span>
    </span>
  );
};

/** 按序并排渲染输入框光标左侧的斜杠命令与 `@文件` 引用行内胶囊 */
export const ComposerInlineTokens: React.FC<{
  tokens: ReadonlyArray<ComposerCommandAttachment | ComposerMentionAttachment>;
  locale: Locale;
  onRemove: (id: string) => void;
}> = ({ tokens, locale, onRemove }) => {
  const t = useT(locale);
  if (tokens.length === 0) return null;
  return (
    <>
      {tokens.map((token) =>
        token.kind === "command" ? (
          <SlashCommandPill
            key={token.id}
            name={token.name}
            variant="composer"
            removeLabel={t("a11y.removeCommand", { name: token.name })}
            onRemove={() => onRemove(token.id)}
          />
        ) : (
          <FileMentionPill
            key={token.id}
            path={token.path}
            variant="composer"
            removeLabel={t("a11y.removeMention", { path: token.path })}
            onRemove={() => onRemove(token.id)}
          />
        )
      )}
    </>
  );
};
