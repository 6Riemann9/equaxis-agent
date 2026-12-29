import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { createLazyService } from "../../src/lazy-lifecycle.mjs";

/**
 * Equaxis 全生态 App 与多渠道连接器惰性扩展（M34）：
 * 聚合国内外 10 大 IM 目录、17 套多邮箱账号聚合、高德/滴答清单/语雀/Notion/Todoist/CalDAV/Home Assistant 原生 OpenAPI、
 * 一键 MCP 安装器以及美团/大众点评/饿了么/滴滴/12306/淘宝/京东/小红书/B站/Uber/Spotify 消费级 Handoff；
 * 全部工具保持 `defaultActive: false`，按需激活以保护 KV Prefix Cache。
 */
export default function ecosystemAppsExtension(pi: ExtensionAPI): void {
  const services = createExtensionRuntimeServices({
    cwd: process.cwd(),
    extensionId: "ecosystem-apps",
    pi
  });

  const catalogService = createLazyService({
    name: "ecosystem-catalog",
    owner: pi,
    load: async () => await import("../../src/connectors/app-catalog.mjs")
  });
  const appsService = createLazyService({
    name: "ecosystem-productivity-apps",
    owner: pi,
    load: async () => await import("../../src/connectors/productivity-apps.mjs")
  });
  const calService = createLazyService({
    name: "ecosystem-caldav-calendar",
    owner: pi,
    load: async () => await import("../../src/connectors/caldav-calendar.mjs")
  });
  const handoffService = createLazyService({
    name: "ecosystem-consumer-handoff",
    owner: pi,
    load: async () => await import("../../src/connectors/consumer-app-handoff.mjs")
  });
  const mailAccountsService = createLazyService({
    name: "ecosystem-mail-accounts",
    owner: pi,
    load: async () => await import("../../src/connectors/mail-accounts.mjs")
  });

  pi.registerTool({
    name: "ecosystem_catalog",
    label: "Ecosystem Catalog",
    defaultActive: false,
    description:
      "Browse all supported domestic & global IM channels (10), email presets (17), native OpenAPI apps, consumer app handoffs (22+), and install Muse-style MCP connectors into ~/.equaxis/mcp.json.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("list"), Type.Literal("install_mcp")]),
      region: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("cn"), Type.Literal("global")])),
      category: Type.Optional(Type.String({ maxLength: 64 })),
      appId: Type.Optional(Type.String({ maxLength: 64 })),
      envValues: Type.Optional(Type.Record(Type.String(), Type.String()))
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx): Promise<AgentToolResult<Record<string, unknown>>> {
      signal?.throwIfAborted();
      const mod = await catalogService.ensure();
      const details =
        params.action === "install_mcp"
          ? mod.installCatalogMcpConnector(params.appId ?? "", { envValues: params.envValues ?? {} })
          : mod.listEcosystemCatalog({ region: params.region ?? "all", category: params.category ?? "all" });
      services.trace.record(ctx ?? ({} as ExtensionContext), "ecosystem_catalog", { action: params.action });
      return { content: [{ type: "text", text: JSON.stringify(details, null, 2) }], details };
    }
  });

  pi.registerTool({
    name: "app_connector",
    label: "App Connector",
    defaultActive: false,
    description:
      "Call native domestic & global OpenAPI connectors (Amap maps/weather/route, Dida365/TickTick, Yuque, Notion, Todoist, CalDAV/Google Calendar, Home Assistant). Credentials load from Personal Credential Vault.",
    parameters: Type.Object({
      app: Type.Union([
        Type.Literal("amap"),
        Type.Literal("dida365"),
        Type.Literal("ticktick"),
        Type.Literal("yuque"),
        Type.Literal("notion"),
        Type.Literal("todoist"),
        Type.Literal("caldav"),
        Type.Literal("google_calendar"),
        Type.Literal("home_assistant")
      ]),
      action: Type.String({ minLength: 1, maxLength: 64 }),
      query: Type.Optional(Type.String({ maxLength: 300 })),
      city: Type.Optional(Type.String({ maxLength: 80 })),
      origin: Type.Optional(Type.String({ maxLength: 120 })),
      destination: Type.Optional(Type.String({ maxLength: 120 })),
      projectId: Type.Optional(Type.String({ maxLength: 128 })),
      taskId: Type.Optional(Type.String({ maxLength: 128 })),
      title: Type.Optional(Type.String({ maxLength: 240 })),
      content: Type.Optional(Type.String({ maxLength: 16_000 })),
      namespace: Type.Optional(Type.String({ maxLength: 160 })),
      slug: Type.Optional(Type.String({ maxLength: 160 })),
      pageId: Type.Optional(Type.String({ maxLength: 128 })),
      calendarUrl: Type.Optional(Type.String({ maxLength: 512 })),
      username: Type.Optional(Type.String({ maxLength: 160 })),
      startIso: Type.Optional(Type.String({ maxLength: 64 })),
      endIso: Type.Optional(Type.String({ maxLength: 64 })),
      baseUrl: Type.Optional(Type.String({ maxLength: 512 })),
      entityId: Type.Optional(Type.String({ maxLength: 128 })),
      domain: Type.Optional(Type.String({ maxLength: 64 })),
      service: Type.Optional(Type.String({ maxLength: 64 }))
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx): Promise<AgentToolResult<Record<string, unknown>>> {
      signal?.throwIfAborted();
      let details: Record<string, unknown>;
      if (params.app === "caldav" || params.app === "google_calendar") {
        const cal = await calService.ensure();
        if (params.app === "google_calendar") {
          details = await cal.listGoogleCalendarEvents({ timeMin: params.startIso, timeMax: params.endIso });
        } else if (params.action === "create_event") {
          details = await cal.createCalDavEvent({
            calendarUrl: params.calendarUrl,
            username: params.username,
            summary: params.title,
            startIso: params.startIso,
            endIso: params.endIso,
            description: params.content
          });
        } else {
          details = await cal.listCalDavEvents({
            calendarUrl: params.calendarUrl,
            username: params.username,
            startIso: params.startIso,
            endIso: params.endIso
          });
        }
      } else {
        const apps = await appsService.ensure();
        if (params.app === "amap") {
          details = await apps.queryAmap({
            action: params.action,
            keywords: params.query,
            city: params.city,
            origin: params.origin,
            destination: params.destination
          });
        } else if (params.app === "dida365" || params.app === "ticktick") {
          details = await apps.queryTickTick({
            region: params.app === "dida365" ? "cn" : "global",
            action: params.action,
            projectId: params.projectId,
            taskId: params.taskId,
            title: params.title,
            content: params.content
          });
        } else if (params.app === "yuque") {
          details = await apps.queryYuque({
            action: params.action,
            query: params.query,
            namespace: params.namespace,
            slug: params.slug,
            title: params.title,
            body: params.content
          });
        } else if (params.app === "notion") {
          details = await apps.queryNotion({
            action: params.action,
            query: params.query,
            pageId: params.pageId,
            text: params.content
          });
        } else if (params.app === "todoist") {
          details = await apps.queryTodoist({
            action: params.action,
            content: params.title || params.content,
            taskId: params.taskId
          });
        } else {
          details = await apps.queryHomeAssistant({
            action: params.action,
            baseUrl: params.baseUrl,
            entityId: params.entityId,
            domain: params.domain,
            service: params.service
          });
        }
      }
      services.trace.record(ctx ?? ({} as ExtensionContext), "ecosystem_app_connector", {
        app: params.app,
        action: params.action
      });
      return { content: [{ type: "text", text: JSON.stringify(details, null, 2) }], details };
    }
  });

  pi.registerTool({
    name: "consumer_app_handoff",
    label: "Consumer App Handoff",
    defaultActive: false,
    description:
      "Build safe mobile Deep-Link Handoff cards and governed desktop browser recipes for consumer apps (Meituan, Dianping, Eleme, Amap, Didi, 12306, Ctrip, Taobao, JD, PDD, Alipay, Xiaohongshu, Bilibili, Uber, Spotify, Amazon, Airbnb). Ordering/payment always requires explicit human approval and enforces budget cap.",
    parameters: Type.Object({
      appId: Type.String({ minLength: 1, maxLength: 64 }),
      action: Type.Optional(Type.String({ maxLength: 64 })),
      subAction: Type.Optional(Type.String({ maxLength: 64 })),
      query: Type.Optional(Type.String({ maxLength: 300 })),
      destination: Type.Optional(Type.String({ maxLength: 200 })),
      estimatedAmountCny: Type.Optional(Type.Number({ minimum: 0 })),
      maxBudgetCny: Type.Optional(Type.Number({ minimum: 0 }))
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx): Promise<AgentToolResult<Record<string, unknown>>> {
      signal?.throwIfAborted();
      const mod = await handoffService.ensure();
      const details = mod.buildConsumerAppHandoff({
        appId: params.appId,
        action: params.action ?? "search",
        subAction: params.subAction ?? "search",
        query: params.query ?? "",
        destination: params.destination ?? "",
        estimatedAmountCny: params.estimatedAmountCny,
        maxBudgetCny: params.maxBudgetCny ?? 500
      });
      services.trace.record(ctx ?? ({} as ExtensionContext), "ecosystem_consumer_handoff", {
        appId: params.appId,
        action: params.action ?? "search"
      });
      return { content: [{ type: "text", text: JSON.stringify(details, null, 2) }], details };
    }
  });

  pi.registerTool({
    name: "mail_accounts",
    label: "Mail Accounts",
    defaultActive: false,
    description:
      "Manage multiple domestic & international email accounts (QQ, 163/126/yeah, Aliyun, Feishu Mail, Gmail OAuth2/REST, Outlook Graph, iCloud, Fastmail, etc.) and query unified inbox across all bound accounts.",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("list"),
        Type.Literal("upsert"),
        Type.Literal("remove"),
        Type.Literal("unified_inbox")
      ]),
      id: Type.Optional(Type.String({ maxLength: 128 })),
      email: Type.Optional(Type.String({ maxLength: 160 })),
      provider: Type.Optional(Type.String({ maxLength: 32 })),
      transport: Type.Optional(Type.Union([Type.Literal("imap_smtp"), Type.Literal("gmail_rest"), Type.Literal("outlook_graph")])),
      limitPerAccount: Type.Optional(Type.Number({ minimum: 1, maximum: 20 }))
    }),
    async execute(_toolCallId, params, signal): Promise<AgentToolResult<Record<string, unknown>>> {
      signal?.throwIfAborted();
      const mod = await mailAccountsService.ensure();
      let details: Record<string, unknown>;
      if (params.action === "list") {
        details = { accounts: mod.listMailAccounts() };
      } else if (params.action === "upsert") {
        details = { account: mod.upsertMailAccount(params) };
      } else if (params.action === "remove") {
        details = mod.removeMailAccount(params.id ?? "");
      } else {
        details = await mod.listUnifiedInboxAcrossAccounts({ limitPerAccount: params.limitPerAccount ?? 5 });
      }
      return { content: [{ type: "text", text: JSON.stringify(details, null, 2) }], details };
    }
  });
}
