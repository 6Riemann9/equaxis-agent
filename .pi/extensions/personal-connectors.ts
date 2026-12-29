import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { createLazyService } from "../../src/lazy-lifecycle.mjs";

/**
 * Equaxis Personal Connectors（M32）惰性扩展。
 * 提供 QQ/标准 IMAP+SMTP 邮箱连接器（读写分离，外发强制审批）、本地 Markdown/Obsidian 笔记库、
 * 零 LLM WatcherPool 监控管理与早晚个人简报生成；全部工具保持 `defaultActive: false` 按需激活。
 */
export default function personalConnectorsExtension(pi: ExtensionAPI): void {
  const services = createExtensionRuntimeServices({
    cwd: process.cwd(),
    extensionId: "personal-connectors",
    pi
  });

  const mailService = createLazyService({
    name: "personal-mail-connector",
    owner: pi,
    load: async () => await import("../../src/connectors/mail-imap-smtp.mjs")
  });
  const notesService = createLazyService({
    name: "personal-notes-vault",
    owner: pi,
    load: async () => await import("../../src/connectors/notes-vault.mjs")
  });
  const watcherService = createLazyService({
    name: "personal-watcher-pool",
    owner: pi,
    load: async () => await import("../../src/hub-daemon/watcher-pool.mjs")
  });
  const digestService = createLazyService({
    name: "personal-digest",
    owner: pi,
    load: async () => await import("../../src/personal/digest-runner.mjs")
  });

  pi.registerTool({
    name: "mail_connector",
    label: "Mail Connector",
    defaultActive: false,
    description:
      "Read, search, draft, or send personal email via IMAP/SMTP (QQ Mail preset by default, auth code loaded from Personal Credential Vault). Outbound send requires explicit user approval.",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("list"),
        Type.Literal("read"),
        Type.Literal("search"),
        Type.Literal("draft"),
        Type.Literal("send")
      ]),
      email: Type.Optional(Type.String({ maxLength: 160 })),
      provider: Type.Optional(Type.String({ maxLength: 32 })),
      mailbox: Type.Optional(Type.String({ maxLength: 64 })),
      seq: Type.Optional(Type.Number({ minimum: 1 })),
      query: Type.Optional(Type.String({ maxLength: 200 })),
      limit: Type.Optional(Type.Number({ minimum: 1, maximum: 50 })),
      to: Type.Optional(Type.String({ maxLength: 200 })),
      subject: Type.Optional(Type.String({ maxLength: 240 })),
      body: Type.Optional(Type.String({ maxLength: 32_000 })),
      secretVaultName: Type.Optional(Type.String({ maxLength: 128 }))
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx): Promise<AgentToolResult<Record<string, unknown>>> {
      signal?.throwIfAborted();
      const mod = await mailService.ensure();
      let details: Record<string, unknown>;
      if (params.action === "draft") {
        details = mod.saveLocalMailDraft({
          from: params.email,
          to: params.to,
          subject: params.subject,
          body: params.body
        });
      } else {
        const account = {
          provider: params.provider ?? "qq",
          email: params.email,
          secretVaultName: params.secretVaultName
        };
        if (params.action === "list") {
          details = await mod.listMailboxMessages(account, {
            mailbox: params.mailbox ?? "INBOX",
            limit: params.limit ?? 10
          });
        } else if (params.action === "read") {
          details = await mod.readMailMessage(account, {
            mailbox: params.mailbox ?? "INBOX",
            seq: params.seq
          });
        } else if (params.action === "search") {
          details = await mod.searchMailMessages(account, {
            mailbox: params.mailbox ?? "INBOX",
            query: params.query ?? "",
            limit: params.limit ?? 10
          });
        } else {
          details = await mod.sendMailMessage(account, {
            to: params.to,
            subject: params.subject,
            body: params.body
          });
        }
      }
      services.trace.record(ctx ?? ({} as ExtensionContext), "personal_mail_connector", {
        action: params.action
      });
      return { content: [{ type: "text", text: JSON.stringify(details, null, 2) }], details };
    }
  });

  pi.registerTool({
    name: "notes_vault",
    label: "Notes Vault",
    defaultActive: false,
    description:
      "Browse, search, read, and write local Markdown / Obsidian-compatible vault notes (frontmatter, [[wikilinks]], #tags, daily notes) with strict directory containment.",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("list"),
        Type.Literal("read"),
        Type.Literal("search"),
        Type.Literal("write"),
        Type.Literal("daily_append")
      ]),
      vaultDir: Type.String({ minLength: 1, maxLength: 512 }),
      relPath: Type.Optional(Type.String({ maxLength: 260 })),
      query: Type.Optional(Type.String({ maxLength: 200 })),
      tag: Type.Optional(Type.String({ maxLength: 64 })),
      content: Type.Optional(Type.String({ maxLength: 100_000 })),
      tags: Type.Optional(Type.Array(Type.String({ maxLength: 64 }), { maxItems: 16 })),
      append: Type.Optional(Type.Boolean()),
      limit: Type.Optional(Type.Number({ minimum: 1, maximum: 200 }))
    }),
    async execute(_toolCallId, params, signal): Promise<AgentToolResult<Record<string, unknown>>> {
      signal?.throwIfAborted();
      const mod = await notesService.ensure();
      let details: Record<string, unknown>;
      if (params.action === "list") {
        details = mod.listVaultNotes(params.vaultDir, { limit: params.limit });
      } else if (params.action === "read") {
        details = mod.readVaultNote(params.vaultDir, params.relPath ?? "");
      } else if (params.action === "search") {
        details = mod.searchVaultNotes(params.vaultDir, {
          query: params.query,
          tag: params.tag,
          limit: params.limit
        });
      } else if (params.action === "daily_append") {
        details = mod.appendDailyVaultNote(params.vaultDir, { entry: params.content ?? "" });
      } else {
        details = mod.writeVaultNote(params.vaultDir, params.relPath ?? "", {
          content: params.content ?? "",
          tags: params.tags ?? [],
          append: Boolean(params.append)
        });
      }
      return { content: [{ type: "text", text: JSON.stringify(details, null, 2) }], details };
    }
  });

  pi.registerTool({
    name: "watcher_manage",
    label: "Watcher Manage",
    defaultActive: false,
    description:
      "Manage zero-LLM content/RSS/directory change watchers (SSRF-pinned, SHA-256 diff, 0 LLM calls when unchanged).",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("list"),
        Type.Literal("create"),
        Type.Literal("update"),
        Type.Literal("delete"),
        Type.Literal("check_now")
      ]),
      id: Type.Optional(Type.String({ maxLength: 128 })),
      name: Type.Optional(Type.String({ maxLength: 120 })),
      kind: Type.Optional(Type.Union([Type.Literal("http"), Type.Literal("rss"), Type.Literal("directory")])),
      target: Type.Optional(Type.String({ maxLength: 1024 })),
      intervalMs: Type.Optional(Type.Number({ minimum: 10_000 })),
      enabled: Type.Optional(Type.Boolean())
    }),
    async execute(_toolCallId, params, signal): Promise<AgentToolResult<Record<string, unknown>>> {
      signal?.throwIfAborted();
      const mod = await watcherService.ensure();
      let details: Record<string, unknown>;
      if (params.action === "list") {
        details = { watchers: mod.listWatchers() };
      } else if (params.action === "create") {
        const watcher = mod.createWatcher({
          name: params.name,
          kind: params.kind,
          target: params.target,
          intervalMs: params.intervalMs,
          enabled: params.enabled ?? true
        });
        details = { watcher };
      } else if (params.action === "update") {
        const watcher = mod.updateWatcher(params.id ?? "", {
          name: params.name,
          intervalMs: params.intervalMs,
          enabled: params.enabled
        });
        details = { watcher };
      } else if (params.action === "delete") {
        details = mod.deleteWatcher(params.id ?? "");
      } else {
        const results = await mod.tickWatchers({ force: true });
        details = { results };
      }
      return { content: [{ type: "text", text: JSON.stringify(details, null, 2) }], details };
    }
  });

  pi.registerTool({
    name: "personal_digest",
    label: "Personal Digest",
    defaultActive: false,
    description:
      "Generate a structured Morning Briefing or Evening Review aggregating personal todos, upcoming reminders, watcher diffs, and inbox alerts.",
    parameters: Type.Object({
      kind: Type.Optional(Type.Union([Type.Literal("morning"), Type.Literal("evening")])),
      deliver: Type.Optional(Type.Boolean())
    }),
    async execute(_toolCallId, params, signal): Promise<AgentToolResult<Record<string, unknown>>> {
      signal?.throwIfAborted();
      const mod = await digestService.ensure();
      const details = await mod.generatePersonalDigest({
        kind: params.kind ?? "morning",
        deliver: Boolean(params.deliver)
      });
      return { content: [{ type: "text", text: JSON.stringify(details, null, 2) }], details };
    }
  });
}
