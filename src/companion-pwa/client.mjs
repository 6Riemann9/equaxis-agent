/**
 * Companion PWA 前端脚本聚合入口：按职责拆分为 core-sse / chat-data / panels / events 四部分，
 * 保持对外导出 APP_JS 字符串契约 100% 不变。
 */

import { APP_CHAT_AND_DATA_JS } from "./client/chat-data.mjs";
import { APP_CORE_AND_SSE_JS } from "./client/core-sse.mjs";
import { APP_EVENTS_AND_INIT_JS } from "./client/events.mjs";
import { APP_PANELS_AND_ARTIFACTS_JS } from "./client/panels.mjs";

export const APP_JS = [
  APP_CORE_AND_SSE_JS,
  APP_CHAT_AND_DATA_JS,
  APP_PANELS_AND_ARTIFACTS_JS,
  APP_EVENTS_AND_INIT_JS
].join("\n\n");
