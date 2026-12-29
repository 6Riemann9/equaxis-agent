export {
  buildFeishuInteractiveCard,
  createFeishuWsAdapter,
  decodeFeishuWsFrame,
  encodeFeishuWsFrame
} from "./feishu-ws-adapter.mjs";
export { createTelegramAdapter } from "./telegram-adapter.mjs";
export {
  createDingTalkStreamAdapter,
  createDiscordGatewayAdapter
} from "./dingtalk-discord-adapters.mjs";
export {
  createWeComAdapter,
  decryptWeComPayload,
  encryptWeComPayload,
  signWeComCallback,
  verifyWeComSignature
} from "./wecom-adapter.mjs";
export { createQqBotAdapter } from "./qqbot-adapter.mjs";
export {
  createWeChatBridgeAdapter,
  signWeChatBridgePayload
} from "./wechat-bridge-adapter.mjs";
export { createSlackSocketAdapter } from "./slack-adapter.mjs";
export {
  createLineMessagingAdapter,
  createWhatsAppCloudAdapter
} from "./whatsapp-line-adapters.mjs";

export const SUPPORTED_CHANNEL_CATALOG = Object.freeze([
  { id: "feishu", name: "飞书 / Lark", region: "cn", transport: "websocket", zeroPublicIp: true },
  { id: "dingtalk", name: "钉钉 Stream", region: "cn", transport: "websocket", zeroPublicIp: true },
  { id: "wecom", name: "企业微信（互通微信）", region: "cn", transport: "webhook_aes", zeroPublicIp: false },
  { id: "qqbot", name: "QQ 官方机器人", region: "cn", transport: "websocket", zeroPublicIp: true },
  { id: "wechat", name: "微信合规桥接（客服/iLink）", region: "cn", transport: "bridge_hmac", zeroPublicIp: true },
  { id: "telegram", name: "Telegram Bot", region: "global", transport: "long_polling", zeroPublicIp: true },
  { id: "discord", name: "Discord Gateway v10", region: "global", transport: "websocket", zeroPublicIp: true },
  { id: "slack", name: "Slack Socket Mode", region: "global", transport: "websocket", zeroPublicIp: true },
  { id: "whatsapp", name: "WhatsApp Business Cloud", region: "global", transport: "webhook_hmac", zeroPublicIp: false },
  { id: "line", name: "LINE Messaging API", region: "global", transport: "webhook_hmac", zeroPublicIp: false }
]);
