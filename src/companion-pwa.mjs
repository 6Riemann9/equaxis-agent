/**
 * Companion web app — the visual surface for persistent teammates.
 *
 * 拆分后的聚合入口：将样式、HTML、前端逻辑与 Service Worker 拆至 src/companion-pwa/*，
 * 本文件维持零构建直出与 COMPANION_PWA_ASSETS 导出契约不变。
 */

import { APP_JS } from "./companion-pwa/client.mjs";
import { ICON_SVG, INDEX_HTML, MANIFEST } from "./companion-pwa/html.mjs";
import { SW_JS } from "./companion-pwa/sw.mjs";

/** Path → { body, contentType }. Exact-match only: no filesystem, no traversal. */
export const COMPANION_PWA_ASSETS = {
  "/": { body: INDEX_HTML, contentType: "text/html; charset=utf-8" },
  "/app.js": { body: APP_JS, contentType: "text/javascript; charset=utf-8" },
  "/sw.js": { body: SW_JS, contentType: "text/javascript; charset=utf-8", noStore: true },
  "/manifest.webmanifest": { body: MANIFEST, contentType: "application/manifest+json" },
  "/icon.svg": { body: ICON_SVG, contentType: "image/svg+xml" }
};
