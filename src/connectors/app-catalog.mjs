import fs from "node:fs";
import path from "node:path";
import { resolveEquaxisHomeDir } from "#protocol/equaxis-paths";
import { withFileLeaseSync } from "#protocol/file-lease";
import { atomicWriteText } from "../hub-daemon/security-utils.mjs";
import { setPersonalVaultSecret } from "../personal/credential-vault.mjs";
import { SUPPORTED_CHANNEL_CATALOG } from "../channels/index.mjs";
import { MAIL_PROVIDER_PRESETS } from "./mail-imap-smtp.mjs";
import { CONSUMER_APP_HANDOFF_SPECS } from "./consumer-app-handoff.mjs";

/**
 * Equaxis Muse-Style 全生态 App 与 MCP 连接器市场目录（30+ 国内外高频应用统一目录与一键 MCP 接入配置）。
 */
export const ECOSYSTEM_MCP_AND_APP_CATALOG = Object.freeze([
  // --- 国内官方 MCP & OpenAPI ---
  {
    id: "amap_mcp",
    name: "高德地图 MCP 2.0",
    region: "cn",
    category: "travel",
    tier: "official_mcp_and_api",
    nativeTool: "app_connector",
    mcpTemplate: {
      name: "amap-maps",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@amap/amap-maps-mcp-server"],
      requiredEnv: ["AMAP_MAPS_API_KEY"]
    },
    vaultKeys: ["amap.apiKey"],
    readWritePolicy: { read: "allow", write: "ask" }
  },
  {
    id: "dida365_mcp",
    name: "滴答清单 (Dida365 / TickTick)",
    region: "cn",
    category: "productivity",
    tier: "official_mcp_and_api",
    nativeTool: "app_connector",
    mcpTemplate: {
      name: "dida365",
      transport: "http",
      url: "https://mcp.dida365.com",
      requiredEnv: []
    },
    vaultKeys: ["dida365.accessToken"],
    readWritePolicy: { read: "allow", write: "ask" }
  },
  {
    id: "yuque_mcp",
    name: "语雀知识库 (Yuque)",
    region: "cn",
    category: "knowledge",
    tier: "official_mcp_and_api",
    nativeTool: "app_connector",
    mcpTemplate: {
      name: "yuque",
      transport: "stdio",
      command: "npx",
      args: ["-y", "yuque-mcp"],
      requiredEnv: ["YUQUE_TOKEN"]
    },
    vaultKeys: ["yuque.token"],
    readWritePolicy: { read: "allow", write: "ask" }
  },
  {
    id: "feishu_suite",
    name: "飞书全家桶（IM 长连接 + 日历 + 文档）",
    region: "cn",
    category: "workplace",
    tier: "official_api",
    nativeTool: "channel_bridge",
    mcpTemplate: {
      name: "feishu-mcp",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@larksuiteoapi/lark-mcp"],
      requiredEnv: ["FEISHU_APP_ID", "FEISHU_APP_SECRET"]
    },
    vaultKeys: ["feishu.appSecret"],
    readWritePolicy: { read: "allow", write: "ask" }
  },
  {
    id: "dingtalk_suite",
    name: "钉钉 Stream 办公协同",
    region: "cn",
    category: "workplace",
    tier: "official_api",
    nativeTool: "channel_bridge",
    vaultKeys: ["dingtalk.clientSecret"],
    readWritePolicy: { read: "allow", write: "ask" }
  },
  {
    id: "wecom_suite",
    name: "企业微信（含个人微信互通）",
    region: "cn",
    category: "workplace",
    tier: "official_api",
    nativeTool: "channel_bridge",
    vaultKeys: ["wecom.corpSecret", "wecom.callbackToken", "wecom.encodingAesKey"],
    readWritePolicy: { read: "allow", write: "ask" }
  },
  {
    id: "qqbot_suite",
    name: "QQ 官方开放平台机器人",
    region: "cn",
    category: "messaging",
    tier: "official_api",
    nativeTool: "channel_bridge",
    vaultKeys: ["qqbot.clientSecret"],
    readWritePolicy: { read: "allow", write: "ask" }
  },
  {
    id: "railway_12306_mcp",
    name: "铁路 12306 余票查询 MCP",
    region: "cn",
    category: "travel",
    tier: "mcp_and_handoff",
    nativeTool: "consumer_app_handoff",
    mcpTemplate: {
      name: "12306-mcp",
      transport: "stdio",
      command: "npx",
      args: ["-y", "12306-mcp"],
      requiredEnv: []
    },
    vaultKeys: [],
    readWritePolicy: { read: "allow", write: "ask" }
  },
  // --- 海外官方 MCP & OpenAPI ---
  {
    id: "notion_mcp",
    name: "Notion Workspace",
    region: "global",
    category: "knowledge",
    tier: "official_mcp_and_api",
    nativeTool: "app_connector",
    mcpTemplate: {
      name: "notion",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@notionhq/notion-mcp-server"],
      requiredEnv: ["NOTION_TOKEN"]
    },
    vaultKeys: ["notion.token"],
    readWritePolicy: { read: "allow", write: "ask" }
  },
  {
    id: "todoist_api",
    name: "Todoist Tasks",
    region: "global",
    category: "productivity",
    tier: "official_api",
    nativeTool: "app_connector",
    vaultKeys: ["todoist.token"],
    readWritePolicy: { read: "allow", write: "ask" }
  },
  {
    id: "google_workspace",
    name: "Google Workspace (Gmail + Google Calendar)",
    region: "global",
    category: "workplace",
    tier: "official_api",
    nativeTool: "mail_connector",
    vaultKeys: ["mail.gmail.accessToken", "calendar.google.accessToken"],
    readWritePolicy: { read: "allow", write: "ask" }
  },
  {
    id: "microsoft_365",
    name: "Microsoft 365 (Outlook Mail + Calendar)",
    region: "global",
    category: "workplace",
    tier: "official_api",
    nativeTool: "mail_connector",
    vaultKeys: ["mail.outlook.accessToken"],
    readWritePolicy: { read: "allow", write: "ask" }
  },
  {
    id: "caldav_universal",
    name: "标准 CalDAV 跨平台日历（Apple iCloud / 飞书 / Fastmail）",
    region: "global",
    category: "calendar",
    tier: "standard_protocol",
    nativeTool: "app_connector",
    vaultKeys: ["calendar.caldav.password"],
    readWritePolicy: { read: "allow", write: "ask" }
  },
  {
    id: "home_assistant",
    name: "Home Assistant 全屋智能家居",
    region: "global",
    category: "iot",
    tier: "official_api",
    nativeTool: "app_connector",
    vaultKeys: ["home_assistant.token"],
    readWritePolicy: { read: "allow", write: "ask" }
  },
  {
    id: "github_mcp",
    name: "GitHub MCP",
    region: "global",
    category: "developer",
    tier: "official_mcp",
    mcpTemplate: {
      name: "github",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      requiredEnv: ["GITHUB_PERSONAL_ACCESS_TOKEN"]
    },
    vaultKeys: ["github.token"],
    readWritePolicy: { read: "allow", write: "ask" }
  },
  {
    id: "linear_mcp",
    name: "Linear Project Tracker",
    region: "global",
    category: "workplace",
    tier: "official_mcp",
    mcpTemplate: {
      name: "linear",
      transport: "http",
      url: "https://mcp.linear.app/mcp",
      requiredEnv: []
    },
    vaultKeys: [],
    readWritePolicy: { read: "allow", write: "ask" }
  }
]);

/** 汇总返回全生态接入能力全景：10 大 IM 渠道 + 17 大邮箱预设 + 官方 OpenAPI/MCP + 22 款国内外消费级 App Handoff。 */
export function listEcosystemCatalog({ region = "all", category = "all" } = {}) {
  const cleanRegion = String(region || "all").toLowerCase();
  const cleanCat = String(category || "all").toLowerCase();
  const matchRegion = (r) => cleanRegion === "all" || r === cleanRegion;
  const matchCat = (c) => cleanCat === "all" || c === cleanCat;

  const channels = SUPPORTED_CHANNEL_CATALOG.filter((c) => matchRegion(c.region));
  const mailProviders = Object.values(MAIL_PROVIDER_PRESETS).filter((m) => matchRegion(m.region));
  const apps = ECOSYSTEM_MCP_AND_APP_CATALOG.filter((a) => matchRegion(a.region) && matchCat(a.category));
  const consumerApps = Object.values(CONSUMER_APP_HANDOFF_SPECS)
    .filter((a) => matchRegion(a.region) && matchCat(a.category))
    .map(({ id, name, region: r, category: c, androidPackage }) => ({
      id,
      name,
      region: r,
      category: c,
      androidPackage,
      tier: "handoff_and_browser_recipe"
    }));

  return {
    ok: true,
    summary: {
      channels: channels.length,
      mailProviders: mailProviders.length,
      officialAppsAndMcp: apps.length,
      consumerHandoffApps: consumerApps.length
    },
    channels,
    mailProviders,
    apps,
    consumerApps
  };
}

/**
 * 一键将目录中的官方 MCP Server 写入 `~/.equaxis/mcp.json`（严格对齐 desktop/src/main/settings/mcp.ts Schema），
 * 并将传入的敏感凭据同步安全加密存入 Personal Credential Vault（严禁向 mcp.json 泄露额外未声明明文）。
 */
export function installCatalogMcpConnector(
  appId,
  { envValues = {}, vaultSecrets = {}, homeDir, mcpFilePath } = {}
) {
  const entry = ECOSYSTEM_MCP_AND_APP_CATALOG.find((a) => a.id === String(appId ?? "").trim());
  if (!entry || !entry.mcpTemplate) {
    throw new Error(`Catalog entry "${appId}" does not provide an installable MCP server template`);
  }

  // 先将显式凭据加密存入 Personal Credential Vault
  for (const [key, val] of Object.entries(vaultSecrets ?? {})) {
    if (typeof val === "string" && val.trim()) {
      setPersonalVaultSecret(key, val.trim(), { metadata: { appId: entry.id }, homeDir });
    }
  }

  const tpl = entry.mcpTemplate;
  const targetMcpPath = mcpFilePath
    ? path.resolve(mcpFilePath)
    : path.join(resolveEquaxisHomeDir(homeDir), "mcp.json");

  return withFileLeaseSync(`${targetMcpPath}.lock`, () => {
    let doc = { mcpServers: {} };
    if (fs.existsSync(targetMcpPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(targetMcpPath, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          doc = parsed;
        }
      } catch {
        // catch-ok: reset corrupted mcp.json before installing clean server entry
      }
    }
    if (!doc.mcpServers || typeof doc.mcpServers !== "object" || Array.isArray(doc.mcpServers)) {
      doc.mcpServers = {};
    }

    const safeEnv = {};
    for (const reqKey of tpl.requiredEnv ?? []) {
      const provided = envValues?.[reqKey];
      if (typeof provided === "string" && provided.trim()) {
        safeEnv[reqKey] = provided.trim();
      }
    }

    const serverConfig =
      tpl.transport === "http"
        ? { url: tpl.url, enabled: true }
        : {
            command: tpl.command,
            args: [...(tpl.args ?? [])],
            ...(Object.keys(safeEnv).length > 0 ? { env: safeEnv } : {}),
            enabled: true
          };

    doc.mcpServers[tpl.name] = serverConfig;
    fs.mkdirSync(path.dirname(targetMcpPath), { recursive: true });
    atomicWriteText(targetMcpPath, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });

    return {
      ok: true,
      appId: entry.id,
      serverName: tpl.name,
      mcpFilePath: targetMcpPath,
      missingEnvKeys: (tpl.requiredEnv ?? []).filter((k) => !safeEnv[k])
    };
  });
}
