// Magpie Agent 插件：将 Equaxis 独立接入本机 Magpie 网关。
// 该模块运行于 Magpie 进程内嵌的 moejs 沙箱，严禁引入任何 Node.js 内置模块或宿主全局变量。

const EQUAXIS_ICON =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxMDAgMTAwIiAgZmlsbD0ibm9uZSIgcm9sZT0iaW1nIiBhcmlhLWxhYmVsPSJFcXVheGlzIExvZ28gTWFyayI+DQogIDxwYXRoIGQ9Ik0gMjQuOCA3OC4wNSBBIDIgMiAwIDAgMSAyMi44IDgwLjA1IEwgMTYgODAuMDUgQSAyIDIgMCAwIDEgMTQgNzguMDUgTCAxNCAzOS44NSBBIDI0LjIgMjQuMiAwIDAgMSA2Mi40IDM5Ljg1IEwgNjIuNCA0My4yNSBBIDEuOSAxLjkgMCAwIDEgNjAuNSA0NS4xNSBMIDU2LjEgNDUuMTUgQSAxLjkgMS45IDAgMCAxIDU0LjIgNDMuMjUgTCA1NC4yIDM5Ljg1IEEgMTQuNyAxNC43IDAgMCAwIDI0LjggMzkuODUgWiIgZmlsbD0iIzExMTMxNyIvPg0KICA8cGF0aCBkPSJNIDM3IDU4LjI1IEEgMy45IDMuOSAwIDAgMSA0NC44IDU4LjI1IEwgNDQuOCA1OS44NSBBIDE0LjcgMTQuNyAwIDAgMCA3NC4yIDU5Ljg1IEEgNS45IDUuOSAwIDAgMSA4NiA1OS44NSBBIDI0LjUgMjQuNSAwIDAgMSAzNyA1OS44NSBaIiBmaWxsPSIjM0E0MjUwIi8+DQogIDxwYXRoIGQ9Ik0gMzQuMiAzOS44NSBBIDUuMyA1LjMgMCAxIDEgNDQuOCAzOS44NSBBIDUuMyA1LjMgMCAxIDEgMzQuMiAzOS44NSBaIiBmaWxsPSIjOEE5M0EyIi8+DQogIDxwYXRoIGQ9Ik0gNTQuMiA1OS44NSBBIDUuMyA1LjMgMCAxIDEgNjQuOCA1OS44NSBBIDUuMyA1LjMgMCAxIDEgNTQuMiA1OS44NSBaIiBmaWxsPSIjMTBCOTgxIi8+DQogIDxwYXRoIGQ9Ik0gNjcuNTY5IDE1LjY1IEwgNzkuNiAxNS42NSBBIDUuNCA1LjQgMCAwIDEgODUgMjEuMDUgTCA4NSAzOS4xNSBBIDUuNCA1LjQgMCAwIDEgNzQuMiAzOS4xNSBMIDc0LjIgMzkuODUgQSAzNC43IDM0LjcgMCAwIDAgNjUuMzY5IDE4LjY1IEEgMi42IDIuNiAwIDAgMSA2Ny41NjkgMTUuNjUgWiIgZmlsbD0iIzEwQjk4MSIvPg0KPC9zdmc+DQo=";

export const agent = {
  id: "equaxis",
  name: "Equaxis",
  aliases: ["equaxis-agent", "equaxis-desktop"],
  icon: EQUAXIS_ICON,
  bin: "equaxis",
  dir: "~/.equaxis",
  config: "~/.equaxis/magpie.json",
  format: "json",
  model: "defaultModel",
  effort: true,
  ua: ["equaxis", "equaxis-desktop"],
  library: {
    mcp: "~/.equaxis/mcp-servers.json",
    mcpFormat: "claude",
    skills: "~/.equaxis/skills",
  },
  notice:
    "New Equaxis sessions start on this model; reload or open a new session in Equaxis Desktop/CLI to pick up model list changes. 新开的 Equaxis 会话将使用该模型；模型列表变化时请在 Equaxis 桌面端/CLI 中新建会话或刷新生效。",
};

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const DEFAULT_CONTEXT_WINDOW = 128000;
const DEFAULT_MAX_TOKENS = 16384;

function toPerMillion(val) {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num * 1e6 * 1e5) / 1e5;
}

function buildCost(pricing) {
  if (!pricing || typeof pricing !== "object") {
    return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  }
  return {
    input: toPerMillion(pricing.prompt),
    output: toPerMillion(pricing.completion),
    cacheRead: toPerMillion(pricing.input_cache_read),
    cacheWrite: toPerMillion(pricing.input_cache_write),
  };
}

function buildThinkingLevelMap(efforts) {
  const map = {};
  for (let i = 0; i < THINKING_LEVELS.length; i++) {
    const level = THINKING_LEVELS[i];
    const target = level === "off" ? "none" : level;
    map[level] = efforts.indexOf(target) >= 0 ? target : null;
  }
  return map;
}

function modelEntry(model, gateway) {
  const efforts = Array.isArray(model.efforts) ? model.efforts : [];
  const contextWindow = model.context > 0 ? model.context : DEFAULT_CONTEXT_WINDOW;
  const maxTokens =
    model.output > 0
      ? model.context > 0
        ? Math.min(model.output, model.context)
        : model.output
      : Math.min(DEFAULT_MAX_TOKENS, contextWindow);

  const entry = {
    id: model.id,
    name: model.name || model.id,
    input: model.images ? ["text", "image"] : ["text"],
    reasoning: efforts.length > 0,
    contextWindow,
    maxTokens,
    cost: buildCost(model.pricing),
  };

  if (efforts.length > 0) {
    entry.thinkingLevelMap = buildThinkingLevelMap(efforts);
  }

  const nativeEndpoints = Array.isArray(model.native_endpoints) ? model.native_endpoints : [];
  const hasChatCompletions = nativeEndpoints.indexOf("/v1/chat/completions") >= 0;
  if (!hasChatCompletions) {
    if (nativeEndpoints.indexOf("/v1/messages") >= 0) {
      entry.api = "anthropic-messages";
      entry.baseUrl = gateway.url;
    } else if (nativeEndpoints.indexOf("/v1/responses") >= 0) {
      entry.api = "openai-responses";
    }
  }

  return entry;
}

/**
 * 将 Magpie 网关地址、专属密钥（magpie-equaxis）与当前可见模型目录写入 ~/.equaxis/magpie.json。
 */
export function connect({ gateway, models }) {
  const list = [];
  if (Array.isArray(models)) {
    for (let i = 0; i < models.length; i++) {
      const m = models[i];
      if (!m || typeof m.id !== "string" || !m.id) continue;
      list.push(modelEntry(m, gateway));
    }
  }
  return {
    defaultProvider: "magpie",
    baseUrl: gateway.v1,
    apiKey: gateway.key,
    api: "openai-completions",
    models: list,
  };
}
