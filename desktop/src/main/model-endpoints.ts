import { isLocalModelProvider } from "../shared/network-profile.js";
import type { ModelDescriptor } from "../shared/protocol.js";
import { publicEndpointOrigin, publicModelUrl } from "../shared/privacy-endpoint.js";
import { readEquaxisMagpieConfig, type EquaxisMagpieConfig } from "./project-model-guard.js";
import { readJsonObjectSafe, resolveReadableAgentFile } from "./settings/shared.js";

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function providerRoutes(entry: { baseUrl?: unknown; models?: unknown }) {
  const models = new Map<string, string>();
  if (Array.isArray(entry.models)) {
    for (const model of entry.models) {
      const id = text(model?.id);
      if (id && !models.has(id)) models.set(id, text(model?.baseUrl));
    }
  }
  return { baseUrl: text(entry.baseUrl), models };
}

/** Only keep routing metadata. Model URLs override the provider URL, including for Magpie. */
export function createModelEndpoints(providers: unknown, magpie: EquaxisMagpieConfig | null) {
  const custom = new Map<string, ReturnType<typeof providerRoutes>>();
  if (providers && typeof providers === "object") {
    for (const [id, entry] of Object.entries(providers)) {
      if (entry && typeof entry === "object") custom.set(id, providerRoutes(entry));
    }
  }
  const relay = magpie && providerRoutes(magpie);
  const relayId = magpie?.providerId;
  const registered = Boolean(relay?.models.size);
  function resolve(provider: string, model = "") {
    const config = custom.get(provider);
    const ordinary = config?.models.get(model) || config?.baseUrl || "";
    const override = provider === relayId && registered && relay
      ? relay.models.get(model) || relay.baseUrl : "";
    const endpointConflict = Boolean(override && ordinary &&
      override.replace(/\/+$/, "") !== ordinary.replace(/\/+$/, ""));
    const isRelay = provider.toLowerCase() === "magpie" || provider === relayId;
    return { baseUrl: override || ordinary, isRelay, endpointConflict };
  }
  function describe(item: ModelDescriptor): ModelDescriptor {
    const route = resolve(item.provider, item.id);
    const baseUrl = route.baseUrl || item.baseUrl;
    return {
      ...item,
      ...(baseUrl ? { baseUrl: publicModelUrl(baseUrl) } : {}),
      ...(route.isRelay ? { isRelay: true } : {})
    };
  }
  return { resolve, describe, registered };
}

export function readModelEndpoints(homeDir?: string, env: NodeJS.ProcessEnv = process.env) {
  const doc = readJsonObjectSafe(resolveReadableAgentFile("models.json", homeDir, env));
  return createModelEndpoints(doc?.providers, readEquaxisMagpieConfig(homeDir, env));
}

/** Do not infer offline eligibility from provider names or display labels. */
export function isOfflineModelAllowed(
  provider: string, model: string, endpoints: ReturnType<typeof createModelEndpoints>
): boolean {
  const route = endpoints.resolve(provider, model);
  return Boolean(provider && model && publicEndpointOrigin(route.baseUrl)) &&
    isLocalModelProvider({ provider, baseUrl: route.baseUrl, isRelay: route.isRelay });
}

export function assertOfflineModels(targets: readonly { provider: string; model: string }[], homeDir?: string) {
  const endpoints = readModelEndpoints(homeDir);
  for (const target of targets) {
    const provider = text(target?.provider);
    const model = text(target?.model);
    if (!isOfflineModelAllowed(provider, model, endpoints)) {
      throw new Error(`[ERR_OFFLINE_PROFILE] Remote or unverified model provider "${provider || "unknown"}" is blocked while system.networkProfile is 'offline'`);
    }
  }
}
