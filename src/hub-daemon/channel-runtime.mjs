import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolvePersonalDataPath } from "#protocol/equaxis-paths";
import { withFileLeaseSync } from "#protocol/file-lease";
import { isSupportedChannelId } from "#protocol/channel-gateway";
import { containsSecretInValue } from "#protocol/secrets";
import {
  SUPPORTED_CHANNEL_CATALOG,
  createDingTalkStreamAdapter,
  createDiscordGatewayAdapter,
  createFeishuWsAdapter,
  createLineMessagingAdapter,
  createQqBotAdapter,
  createSlackSocketAdapter,
  createTelegramAdapter,
  createWeChatBridgeAdapter,
  createWeComAdapter,
  createWhatsAppCloudAdapter
} from "../channels/index.mjs";
import {
  getPersonalVaultSecret,
  listPersonalVaultSecrets,
  setPersonalVaultSecret
} from "../personal/credential-vault.mjs";
import { generatePersonalDigest } from "../personal/digest-runner.mjs";
import { readFilteredPersonalMemory } from "../personal/memory-visibility.mjs";
import { ensurePersonalHomeLayout, readPersonalProfile } from "../personal/profile-store.mjs";
import {
  createChannelBridge,
  createChannelPairChallenge,
  listChannelBindings,
  revokeChannelBinding
} from "./channel-bridge.mjs";
import { atomicWriteText, createHubError } from "./security-utils.mjs";

/**
 * 10 大 IM 渠道的非敏感配置字段与 Vault 密文键单一事实源（供 Hub 启动器与桌面配置向导共用）。
 */
export const CHANNEL_FIELD_SPECS = Object.freeze({
  feishu: { fields: ["appId", "apiBaseUrl"], secrets: { appSecret: "feishu.appSecret" } },
  dingtalk: { fields: ["clientId", "apiBaseUrl"], secrets: { clientSecret: "dingtalk.clientSecret" } },
  wecom: {
    fields: ["corpId", "agentId", "apiBaseUrl"],
    secrets: {
      corpSecret: "wecom.corpSecret",
      callbackToken: "wecom.callbackToken",
      encodingAesKey: "wecom.encodingAesKey"
    }
  },
  qqbot: { fields: ["appId", "authBaseUrl", "apiBaseUrl"], secrets: { clientSecret: "qqbot.clientSecret" } },
  wechat: { fields: ["bridgeUrl"], secrets: { bridgeSecret: "wechat.bridgeSecret" } },
  telegram: { fields: ["apiBaseUrl"], secrets: { botToken: "telegram.botToken" } },
  discord: { fields: ["gatewayUrl", "apiBaseUrl"], secrets: { botToken: "discord.botToken" } },
  slack: { fields: ["apiBaseUrl"], secrets: { appToken: "slack.appToken", botToken: "slack.botToken" } },
  whatsapp: {
    fields: ["phoneNumberId", "apiBaseUrl"],
    secrets: { accessToken: "whatsapp.accessToken", appSecret: "whatsapp.appSecret" }
  },
  line: {
    fields: ["apiBaseUrl"],
    secrets: { channelAccessToken: "line.channelAccessToken", channelSecret: "line.channelSecret" }
  }
});

export function resolveChannelConfigPath({ homeDir } = {}) {
  return resolvePersonalDataPath("channels.json", { homeDir });
}

export function readChannelConfigs({ homeDir } = {}) {
  const filePath = resolveChannelConfigPath({ homeDir });
  if (!fs.existsSync(filePath)) return { schemaVersion: 1, channels: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
    const channels = parsed?.channels && typeof parsed.channels === "object" && !Array.isArray(parsed.channels)
      ? parsed.channels
      : {};
    return { schemaVersion: 1, channels };
  } catch {
    // catch-ok: corrupted channels.json fails closed to no enabled adapters
    return { schemaVersion: 1, channels: {} };
  }
}

/**
 * 保存指定 IM 渠道配置：非敏感参数写入 `~/.equaxis/personal/channels.json`，
 * 凭据字段统一加密写入 Personal Vault，绝不明文落盘或回显。
 */
export function saveChannelConfig({ homeDir, channel, enabled, config = {}, secrets = {} } = {}) {
  const cleanChannel = String(channel ?? "").trim().toLowerCase();
  if (!isSupportedChannelId(cleanChannel)) {
    throw createHubError(`Unsupported channel: ${cleanChannel}`, "EINVAL", 400);
  }
  const spec = CHANNEL_FIELD_SPECS[cleanChannel];
  const allowedFields = new Set(spec?.fields ?? []);
  const cleanConfig = {};
  if (config && typeof config === "object" && !Array.isArray(config)) {
    for (const [key, rawVal] of Object.entries(config)) {
      if (!allowedFields.has(key)) continue;
      if (typeof rawVal === "string" || typeof rawVal === "number" || typeof rawVal === "boolean") {
        const val = typeof rawVal === "string" ? rawVal.trim() : rawVal;
        if (val !== "") cleanConfig[key] = val;
      }
    }
  }
  if (containsSecretInValue(cleanConfig)) {
    throw createHubError("Secret values must be submitted via secrets map, not plain config", "EINVAL", 400);
  }

  const savedSecrets = [];
  if (secrets && typeof secrets === "object" && !Array.isArray(secrets)) {
    for (const [field, vaultKey] of Object.entries(spec?.secrets ?? {})) {
      const val = typeof secrets[field] === "string" ? secrets[field].trim() : "";
      if (!val) continue;
      setPersonalVaultSecret(vaultKey, val, {
        homeDir,
        metadata: { channel: cleanChannel, field }
      });
      savedSecrets.push(field);
    }
  }

  const filePath = resolveChannelConfigPath({ homeDir });
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const saved = withFileLeaseSync(`${filePath}.lock`, () => {
    const current = readChannelConfigs({ homeDir });
    const prev = current.channels[cleanChannel] && typeof current.channels[cleanChannel] === "object"
      ? current.channels[cleanChannel]
      : {};
    const nextEntry = {
      ...prev,
      ...cleanConfig,
      enabled: enabled !== undefined ? Boolean(enabled) : Boolean(prev.enabled),
      updatedAt: new Date().toISOString()
    };
    current.channels[cleanChannel] = nextEntry;
    atomicWriteText(filePath, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 });
    return nextEntry;
  });

  return {
    ok: true,
    channel: cleanChannel,
    config: saved,
    savedSecrets
  };
}

function buildDefaultChannelAdapter(channelId, cfg, hooks, { homeDir }) {
  const base = { ...cfg, homeDir, ...hooks };
  switch (channelId) {
    case "feishu": return createFeishuWsAdapter(base);
    case "dingtalk": return createDingTalkStreamAdapter(base);
    case "wecom": return createWeComAdapter(base);
    case "qqbot": return createQqBotAdapter(base);
    case "wechat": return createWeChatBridgeAdapter(base);
    case "telegram": return createTelegramAdapter(base);
    case "discord": return createDiscordGatewayAdapter(base);
    case "slack": return createSlackSocketAdapter(base);
    case "whatsapp": return createWhatsAppCloudAdapter(base);
    case "line": return createLineMessagingAdapter(base);
    default: return null;
  }
}

function extractAssistantTextFromEvent(ev) {
  if (!ev || typeof ev !== "object") return "";
  if (typeof ev.text === "string" && ev.text.trim()) return ev.text.trim();
  const msg = ev.message;
  if (!msg || typeof msg !== "object") return "";
  if (msg.role && msg.role !== "assistant") return "";
  if (typeof msg.content === "string" && msg.content.trim()) return msg.content.trim();
  if (Array.isArray(msg.content)) {
    const parts = msg.content
      .filter((c) => c && c.type === "text" && typeof c.text === "string")
      .map((c) => c.text.trim())
      .filter(Boolean);
    return parts.join("\n").trim();
  }
  return "";
}

/**
 * Hub 控制面常驻个人通道运行时：
 * - 自动按 `~/.equaxis/personal/channels.json` + Credential Vault 拉起已启用的 IM 适配器；
 * - 将授权 IM 消息路由至 Personal Home 非 `zen` 会话并将助手回复回传 IM；
 * - 监听 Hub `approval_requested` 事件自动签发 19B Opaque Token 并广播审批卡片至已配对 IM；
 * - 暴露 `/personal/*` 控制面接口（渠道状态/热重载/6位配对/简报直发/按节点可见度过滤的个人记忆查询）。
 */
export function createHubChannelRuntime({
  homeDir,
  sessions,
  storage,
  token = "",
  adapterFactories = {},
  logger = console
} = {}) {
  const activeAdapters = new Map();
  const adapterStates = new Map();
  const pendingReplies = new Map();
  const sentApprovals = new Set();

  let bridge = null;

  function logInfo(event, detail) {
    try {
      storage?.appendLog?.("info", event, detail, token);
    } catch {
      // catch-ok: log errors never break channel runtime
    }
  }

  function makeSessionId(channel, chatId) {
    const digest = crypto.createHash("sha256").update(`${channel}:${chatId}`, "utf8").digest("hex").slice(0, 12);
    return `pa-im-${channel}-${digest}`;
  }

  async function dispatchPromptToPersonalSession(msg) {
    if (!sessions || typeof sessions.ensureManagedSession !== "function" || typeof sessions.promptManagedSession !== "function") {
      return { text: "" };
    }
    const layout = ensurePersonalHomeLayout({ homeDir });
    const sessionId = makeSessionId(msg.channel, msg.chatId);
    await sessions.ensureManagedSession({
      sessionId,
      cwd: layout.workspaceDir,
      permissionMode: msg.permissionMode || "default",
      clientId: `im:${msg.channel}:${msg.senderId}`
    });
    pendingReplies.set(sessionId, {
      channel: msg.channel,
      chatId: msg.chatId,
      replyToMessageId: msg.messageId,
      lastText: "",
      updatedAt: Date.now()
    });
    const promptRes = await sessions.promptManagedSession({
      sessionId,
      cwd: layout.workspaceDir,
      message: msg.text,
      permissionMode: msg.permissionMode || "default",
      clientId: `im:${msg.channel}:${msg.senderId}`
    });
    const inlineReply = typeof promptRes?.reply === "string" ? promptRes.reply.trim() : "";
    if (inlineReply) {
      pendingReplies.delete(sessionId);
      return { text: inlineReply };
    }
    return { text: "" };
  }

  async function resolveHubApproval(input) {
    if (!sessions || typeof sessions.resolveManagedApproval !== "function") {
      return { ok: false, error: "approval_resolver_unavailable" };
    }
    return await sessions.resolveManagedApproval({
      approvalId: input.approvalId,
      sessionId: input.sessionId,
      decision: input.decision,
      clientId: `im:${input.channel}:${input.actorId}`
    });
  }

  bridge = createChannelBridge({
    adapters: [],
    homeDir,
    onDispatchPrompt: dispatchPromptToPersonalSession,
    onResolveApproval: resolveHubApproval,
    onAuditLog: (entry) => logInfo("pa_channel_audit", entry)
  });

  async function stopAllAdapters() {
    const entries = [...activeAdapters.entries()];
    activeAdapters.clear();
    await Promise.allSettled(
      entries.map(async ([id, adapter]) => {
        try {
          await adapter?.stop?.();
        } catch (err) {
          logger?.warn?.(`[Equaxis Channel:${id}] stop failed:`, err instanceof Error ? err.message : String(err));
        }
        adapterStates.set(id, { status: "stopped", updatedAt: new Date().toISOString(), error: null });
      })
    );
  }

  async function startEnabledAdapters() {
    await stopAllAdapters();
    const { channels } = readChannelConfigs({ homeDir });
    const started = [];
    for (const entry of SUPPORTED_CHANNEL_CATALOG) {
      const id = entry.id;
      const cfg = channels[id];
      if (!cfg || cfg.enabled !== true) continue;
      const hooks = {
        onInboundMessage: (msg) => bridge.handleInboundMessage(msg),
        onApprovalCallback: (cb) => bridge.handleApprovalCallback(cb),
        onStatusChange: (st) => {
          adapterStates.set(id, {
            status: String(st?.status ?? "unknown"),
            updatedAt: new Date().toISOString(),
            error: st?.error ? String(st.error) : null
          });
        }
      };
      try {
        const customFactory = adapterFactories?.[id];
        const adapter =
          typeof customFactory === "function"
            ? customFactory({ ...cfg, homeDir, ...hooks })
            : buildDefaultChannelAdapter(id, cfg, hooks, { homeDir });
        if (!adapter) continue;
        bridge.registerAdapter(adapter);
        activeAdapters.set(id, adapter);
        adapterStates.set(id, { status: "starting", updatedAt: new Date().toISOString(), error: null });
        if (typeof adapter.start === "function") {
          await adapter.start();
        }
        const cur = adapterStates.get(id);
        if (!cur || cur.status === "starting") {
          adapterStates.set(id, { status: "connected", updatedAt: new Date().toISOString(), error: null });
        }
        started.push(id);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        adapterStates.set(id, { status: "error", updatedAt: new Date().toISOString(), error: msg });
        logInfo("pa_channel_start_failed", { channel: id, error: msg });
      }
    }
    return { ok: true, started };
  }

  async function broadcastApprovalToBoundChannels(ev) {
    const rawApproval = ev?.approval && typeof ev.approval === "object" ? ev.approval : ev;
    const approvalId = String(rawApproval?.id ?? rawApproval?.approvalId ?? ev?.approvalId ?? ev?.id ?? "").trim();
    if (!approvalId) return;
    const bindings = listChannelBindings({ homeDir });
    if (bindings.length === 0) return;

    const approval = {
      id: approvalId,
      sessionId: String(ev.sessionId ?? rawApproval?.sessionId ?? ""),
      nodeId: "primary",
      toolName: String(rawApproval?.toolName ?? rawApproval?.tool ?? ev.toolName ?? "tool"),
      summary: String(rawApproval?.summary ?? rawApproval?.reason ?? rawApproval?.title ?? ev.summary ?? "需要你确认是否执行高危操作")
    };

    for (const binding of bindings) {
      const adapter = activeAdapters.get(binding.channel);
      if (!adapter) continue;
      const key = `${approvalId}:${binding.channel}:${binding.senderId}`;
      if (sentApprovals.has(key)) continue;
      sentApprovals.add(key);
      if (sentApprovals.size > 500) {
        const oldest = sentApprovals.values().next().value;
        if (oldest) sentApprovals.delete(oldest);
      }
      try {
        await bridge.broadcastApprovalCard({
          approval,
          channel: binding.channel,
          chatId: binding.chatId || binding.senderId,
          allowedActorId: binding.senderId
        });
      } catch (err) {
        logInfo("pa_channel_approval_push_failed", {
          channel: binding.channel,
          approvalId,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }
  }

  async function deliverPendingReply(ev) {
    const sid = String(ev?.sessionId ?? "").trim();
    if (!sid || !pendingReplies.has(sid)) return;
    const target = pendingReplies.get(sid);
    const extracted = extractAssistantTextFromEvent(ev);
    if (extracted) {
      target.lastText = extracted;
      target.updatedAt = Date.now();
    }
    if (ev.type === "agent_end" || ev.type === "error") {
      pendingReplies.delete(sid);
      const replyText =
        target.lastText ||
        (ev.type === "error" ? `执行失败：${String(ev.error ?? ev.message ?? "unknown error")}` : "");
      if (!replyText) return;
      const adapter = activeAdapters.get(target.channel);
      if (adapter && typeof adapter.sendMessage === "function") {
        try {
          await adapter.sendMessage({
            channel: target.channel,
            chatId: target.chatId,
            text: replyText.slice(0, 3500),
            replyToMessageId: target.replyToMessageId
          });
        } catch (err) {
          logInfo("pa_channel_reply_failed", {
            channel: target.channel,
            sessionId: sid,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }
    }
  }

  function onSessionEvent(ev) {
    if (!ev || typeof ev !== "object") return;
    if (ev.type === "approval_requested") {
      void broadcastApprovalToBoundChannels(ev);
      return;
    }
    if (ev.type === "message_end" || ev.type === "agent_end" || ev.type === "error") {
      void deliverPendingReply(ev);
    }
  }

  async function broadcastDigest(digest) {
    if (!digest?.ok || !digest?.markdown) return { delivered: 0 };
    const bindings = listChannelBindings({ homeDir });
    let delivered = 0;
    for (const b of bindings) {
      const adapter = activeAdapters.get(b.channel);
      if (!adapter || typeof adapter.sendMessage !== "function") continue;
      try {
        await adapter.sendMessage({
          channel: b.channel,
          chatId: b.chatId || b.senderId,
          title: digest.title,
          text: String(digest.markdown).slice(0, 3500)
        });
        delivered += 1;
      } catch (err) {
        logInfo("pa_channel_digest_push_failed", {
          channel: b.channel,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }
    return { delivered };
  }

  function getStatus() {
    const { channels } = readChannelConfigs({ homeDir });
    const bindings = listChannelBindings({ homeDir });
    const vaultNames = new Set(listPersonalVaultSecrets({ homeDir }).map((s) => s.name));
    return {
      ok: true,
      channels: SUPPORTED_CHANNEL_CATALOG.map((meta) => {
        const cfg = channels[meta.id] ?? {};
        const spec = CHANNEL_FIELD_SPECS[meta.id] ?? { fields: [], secrets: {} };
        const runtime = adapterStates.get(meta.id) ?? { status: cfg.enabled ? "configured" : "disabled", error: null };
        const secretStatus = Object.fromEntries(
          Object.entries(spec.secrets).map(([field, vaultKey]) => [
            field,
            vaultNames.has(vaultKey) || Boolean(getPersonalVaultSecret(vaultKey, { homeDir }))
          ])
        );
        return {
          ...meta,
          enabled: cfg.enabled === true,
          status: runtime.status,
          error: runtime.error ?? null,
          config: Object.fromEntries(spec.fields.map((f) => [f, cfg[f] ?? ""])),
          secretStatus,
          bindingsCount: bindings.filter((b) => b.channel === meta.id).length
        };
      }),
      bindings
    };
  }

  async function handleWebhook(channel, reqMeta = {}) {
    const cleanChannel = String(channel ?? "").trim().toLowerCase();
    const adapter = activeAdapters.get(cleanChannel);
    if (!adapter) {
      throw createHubError(`Channel adapter "${cleanChannel}" is not active`, "ENOTACTIVE", 404);
    }
    if (typeof adapter.handleWebhookCallback === "function") {
      return await adapter.handleWebhookCallback(reqMeta);
    }
    if (typeof adapter.handleWebhook === "function") {
      return await adapter.handleWebhook(reqMeta);
    }
    throw createHubError(`Channel "${cleanChannel}" does not expose HTTP webhook handler`, "EUNSUPPORTED", 400);
  }

  async function handleGet(pathname, parsedUrl) {
    if (pathname === "/personal/channels/status") {
      return getStatus();
    }
    if (pathname === "/personal/memory") {
      const profile = readPersonalProfile({ homeDir });
      const reqRole = parsedUrl.searchParams.get("nodeRole") || "executor";
      const reqVis = parsedUrl.searchParams.get("memoryVisibility");
      const query = parsedUrl.searchParams.get("query") || "";
      const rawLimit = Number(parsedUrl.searchParams.get("limit") || 50);
      // 主节点允许读取自身策略；非主节点严格 fail-closed，若未显式降权则以 profile.memoryVisibility（默认 none）为上限
      const effectiveVis =
        reqRole === "primary" && profile.nodeRole === "primary"
          ? reqVis || "full"
          : reqVis || (profile.nodeRole === "executor" ? profile.memoryVisibility : "none");
      return readFilteredPersonalMemory({
        homeDir,
        nodeRole: reqRole,
        memoryVisibility: effectiveVis,
        query,
        limit: Number.isFinite(rawLimit) ? rawLimit : 50
      });
    }
    throw createHubError(`Unsupported personal GET route: ${pathname}`, "ENOTFOUND", 404);
  }

  async function handlePost(pathname, body = {}) {
    if (pathname === "/personal/channels/config") {
      const res = saveChannelConfig({
        homeDir,
        channel: body.channel,
        enabled: body.enabled,
        config: body.config,
        secrets: body.secrets
      });
      if (body.reload !== false) {
        await startEnabledAdapters();
      }
      return { ...res, status: getStatus() };
    }
    if (pathname === "/personal/channels/reload") {
      const started = await startEnabledAdapters();
      return { ...started, status: getStatus() };
    }
    if (pathname === "/personal/channels/pair") {
      const challenge = createChannelPairChallenge({
        channel: body.channel,
        ttlMs: body.ttlMs,
        homeDir
      });
      return { ok: true, challenge };
    }
    if (pathname === "/personal/channels/bindings/revoke") {
      const res = revokeChannelBinding({
        channel: body.channel,
        senderId: body.senderId,
        homeDir
      });
      return { ok: true, ...res };
    }
    if (pathname === "/personal/digest/run") {
      const digest = await generatePersonalDigest({
        homeDir,
        kind: body.kind === "evening" ? "evening" : "morning",
        deliver: body.deliver !== false
      });
      let imBroadcast = { delivered: 0 };
      if (digest.ok && body.deliver !== false) {
        imBroadcast = await broadcastDigest(digest);
      }
      return { ...digest, imBroadcast };
    }
    if (pathname.startsWith("/personal/channels/webhook/")) {
      const channel = pathname.slice("/personal/channels/webhook/".length).trim().toLowerCase();
      return await handleWebhook(channel, body);
    }
    throw createHubError(`Unsupported personal POST route: ${pathname}`, "ENOTFOUND", 404);
  }

  return {
    bridge,
    start: startEnabledAdapters,
    reload: startEnabledAdapters,
    stop: stopAllAdapters,
    onSessionEvent,
    broadcastDigest,
    getStatus,
    handleWebhook,
    handleGet,
    handlePost
  };
}

export const PERSONAL_GET_ROUTES = new Set([
  "/personal/channels/status",
  "/personal/memory"
]);

export const PERSONAL_POST_ROUTES = new Set([
  "/personal/channels/config",
  "/personal/channels/reload",
  "/personal/channels/pair",
  "/personal/channels/bindings/revoke",
  "/personal/digest/run"
]);
