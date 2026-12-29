import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { createLazyService } from "../../src/lazy-lifecycle.mjs";

/**
 * Equaxis Personal Assistant（M30）惰性扩展。
 * 提供跨会话个人档案、跨会话个人待办/持续跟进、零 LLM 独立提醒与 PA 统一收件箱能力；
 * 全部工具保持 `defaultActive: false`，通过 `tool_search` 按需激活以保护 KV Prefix Cache。
 */
export default function personalAssistantExtension(pi: ExtensionAPI): void {
  const services = createExtensionRuntimeServices({
    cwd: process.cwd(),
    extensionId: "personal-assistant",
    pi
  });
  const personalService = createLazyService({
    name: "personal-assistant",
    owner: pi,
    load: async () => await import("../../src/personal/index.mjs")
  });

  pi.registerTool({
    name: "personal_profile",
    label: "Personal Profile",
    defaultActive: false,
    description:
      "Read or update the user's Personal Home profile (~/.equaxis/personal/profile.json): timezone, preferred address, quiet hours, digest times, primary/executor node role, and privacy visibility.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("get"), Type.Literal("update")]),
      displayName: Type.Optional(Type.String({ maxLength: 80 })),
      preferredAddress: Type.Optional(Type.String({ maxLength: 40 })),
      timezone: Type.Optional(Type.String({ maxLength: 64 })),
      locale: Type.Optional(Type.String({ maxLength: 32 })),
      nodeRole: Type.Optional(Type.Union([Type.Literal("primary"), Type.Literal("executor")])),
      memoryVisibility: Type.Optional(
        Type.Union([Type.Literal("none"), Type.Literal("preferences_only"), Type.Literal("full")])
      ),
      quietHours: Type.Optional(
        Type.Object({
          enabled: Type.Optional(Type.Boolean()),
          start: Type.Optional(Type.String({ maxLength: 8 })),
          end: Type.Optional(Type.String({ maxLength: 8 }))
        })
      )
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx): Promise<AgentToolResult<Record<string, unknown>>> {
      signal?.throwIfAborted();
      const mod = await personalService.ensure();
      if (params.action === "get") {
        const layout = mod.ensurePersonalHomeLayout();
        const profile = mod.readPersonalProfile();
        const details = { profile, layout };
        return { content: [{ type: "text", text: JSON.stringify(details, null, 2) }], details };
      }
      const { action: _action, ...patch } = params;
      const profile = await mod.updatePersonalProfile({}, patch);
      services.trace.record(ctx ?? ({} as ExtensionContext), "personal_profile_updated", {
        nodeRole: profile.nodeRole,
        memoryVisibility: profile.memoryVisibility
      });
      const details = { profile };
      return { content: [{ type: "text", text: JSON.stringify(details, null, 2) }], details };
    }
  });

  pi.registerTool({
    name: "personal_todo",
    label: "Personal Todo",
    defaultActive: false,
    description:
      "Manage persistent cross-session personal todos and long-lived follow-ups stored in ~/.equaxis/personal/todos.json (independent of Git projects and chat sessions).",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("list"),
        Type.Literal("followups"),
        Type.Literal("create"),
        Type.Literal("update"),
        Type.Literal("delete")
      ]),
      id: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
      note: Type.Optional(Type.String({ maxLength: 2000 })),
      priority: Type.Optional(
        Type.Union([Type.Literal("low"), Type.Literal("normal"), Type.Literal("high"), Type.Literal("urgent")])
      ),
      lifecycle: Type.Optional(
        Type.Union([
          Type.Literal("open"),
          Type.Literal("waiting_for_user"),
          Type.Literal("waiting_for_condition"),
          Type.Literal("done"),
          Type.Literal("cancelled")
        ])
      ),
      dueAt: Type.Optional(Type.String({ maxLength: 64 })),
      followUpAt: Type.Optional(Type.String({ maxLength: 64 })),
      waitCondition: Type.Optional(Type.String({ maxLength: 300 })),
      tags: Type.Optional(Type.Array(Type.String({ maxLength: 40 }))),
      includeClosed: Type.Optional(Type.Boolean())
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx): Promise<AgentToolResult<Record<string, unknown>>> {
      signal?.throwIfAborted();
      const mod = await personalService.ensure();
      let details: Record<string, unknown>;
      if (params.action === "list") {
        details = {
          todos: mod.listPersonalTodos({}, { lifecycle: params.lifecycle, includeClosed: params.includeClosed === true })
        };
      } else if (params.action === "followups") {
        details = { todos: mod.listPersonalTodos({}, { dueFollowUpOnly: true }) };
      } else if (params.action === "create") {
        const todo = await mod.createPersonalTodo({}, params);
        details = { todo };
      } else if (params.action === "update") {
        const todo = await mod.updatePersonalTodo({}, params);
        details = { todo };
      } else {
        details = await mod.deletePersonalTodo({}, { id: params.id });
      }
      services.trace.record(ctx ?? ({} as ExtensionContext), "personal_todo_action", { action: params.action });
      return { content: [{ type: "text", text: JSON.stringify(details, null, 2) }], details };
    }
  });

  pi.registerTool({
    name: "reminder_manage",
    label: "Reminder",
    defaultActive: false,
    description:
      "Manage zero-LLM deterministic personal reminders (in <N>m|h|d, at <ISO-8601>, cron, or every <N>m|h) that fire on time even when models are offline or out of budget.",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("list"),
        Type.Literal("create"),
        Type.Literal("snooze"),
        Type.Literal("ack"),
        Type.Literal("cancel")
      ]),
      id: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      title: Type.Optional(Type.String({ minLength: 1, maxLength: 150 })),
      note: Type.Optional(Type.String({ maxLength: 1000 })),
      schedule: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      delay: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      deliveryMode: Type.Optional(
        Type.Union([Type.Literal("interrupt_now"), Type.Literal("digest_later"), Type.Literal("silent_log")])
      ),
      includeCompleted: Type.Optional(Type.Boolean())
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx): Promise<AgentToolResult<Record<string, unknown>>> {
      signal?.throwIfAborted();
      const mod = await personalService.ensure();
      let details: Record<string, unknown>;
      if (params.action === "list") {
        details = { reminders: mod.listReminders({}, { includeCompleted: params.includeCompleted === true }) };
      } else if (params.action === "create") {
        details = { reminder: await mod.createReminder({}, params) };
      } else if (params.action === "snooze") {
        details = { reminder: await mod.snoozeReminder({}, { id: params.id, delay: params.delay ?? "in 15m" }) };
      } else if (params.action === "ack") {
        details = { reminder: await mod.ackReminder({}, { id: params.id }) };
      } else {
        details = { reminder: await mod.cancelReminder({}, { id: params.id }) };
      }
      services.trace.record(ctx ?? ({} as ExtensionContext), "personal_reminder_action", { action: params.action });
      return { content: [{ type: "text", text: JSON.stringify(details, null, 2) }], details };
    }
  });

  pi.registerTool({
    name: "inbox_query",
    label: "PA Inbox",
    defaultActive: false,
    description:
      "Inspect or acknowledge items in the Personal Assistant unified inbox (~/.equaxis/personal/inbox.json): reminders, digests, watcher alerts, and captured items.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("list"), Type.Literal("mark_read")]),
      kind: Type.Optional(Type.String({ maxLength: 32 })),
      unreadOnly: Type.Optional(Type.Boolean()),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
      id: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      all: Type.Optional(Type.Boolean())
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx): Promise<AgentToolResult<Record<string, unknown>>> {
      signal?.throwIfAborted();
      const mod = await personalService.ensure();
      const details: Record<string, unknown> =
        params.action === "mark_read"
          ? await mod.markInboxRead({}, { id: params.id, all: params.all === true })
          : {
              items: mod.listInboxItems({}, {
                kind: params.kind,
                unreadOnly: params.unreadOnly === true,
                limit: params.limit ?? 50
              })
            };
      services.trace.record(ctx ?? ({} as ExtensionContext), "personal_inbox_action", { action: params.action });
      return { content: [{ type: "text", text: JSON.stringify(details, null, 2) }], details };
    }
  });

  pi.on("session_shutdown", async () => {
    await personalService.dispose();
  });
}
