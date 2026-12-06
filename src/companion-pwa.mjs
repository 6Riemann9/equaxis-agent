/**
 * Companion web app — the visual surface for persistent teammates.
 *
 * 拆分后的聚合入口：将样式、HTML、自适应 Hunk Diff、离线审批队列前端逻辑与 Service Worker
 * 拆至 src/companion-pwa/*，本文件维持零构建直出与 COMPANION_PWA_ASSETS 导出契约不变。
 */

import {
  APP_JS,
  OFFLINE_APPROVAL_QUEUE_KEY,
  buildInteractiveDiffFormHtml,
  buildOfflineApprovalHtml,
  createOfflineApprovalQueue
} from "./companion-pwa/client.mjs";
import { ICON_SVG, INDEX_HTML, MANIFEST } from "./companion-pwa/html.mjs";
import {
  DEFAULT_LARGE_FILE_BYTES,
  DEFAULT_MAX_FILE_LINES,
  DEFAULT_MAX_HUNK_LINES,
  createHunkDiffState,
  escapeHtml,
  fromArtifactDiff,
  isFileExpanded,
  isHunkExpanded,
  parseUnifiedDiff,
  renderHunkDiffHtml,
  toggleFileState,
  toggleHunkState
} from "./companion-pwa/hunk-diff.mjs";
import { PWA_STYLES } from "./companion-pwa/styles.mjs";
import { SW_JS } from "./companion-pwa/sw.mjs";

export {
  APP_JS,
  DEFAULT_LARGE_FILE_BYTES,
  DEFAULT_MAX_FILE_LINES,
  DEFAULT_MAX_HUNK_LINES,
  ICON_SVG,
  INDEX_HTML,
  MANIFEST,
  OFFLINE_APPROVAL_QUEUE_KEY,
  PWA_STYLES,
  SW_JS,
  buildInteractiveDiffFormHtml,
  buildOfflineApprovalHtml,
  createHunkDiffState,
  createOfflineApprovalQueue,
  escapeHtml,
  fromArtifactDiff,
  isFileExpanded,
  isHunkExpanded,
  parseUnifiedDiff,
  renderHunkDiffHtml,
  toggleFileState,
  toggleHunkState
};

/** Path → { body, contentType }. Exact-match only: no filesystem, no traversal. */
export const COMPANION_PWA_ASSETS = {
  "/": { body: INDEX_HTML, contentType: "text/html; charset=utf-8" },
  "/app.js": { body: APP_JS, contentType: "text/javascript; charset=utf-8" },
  "/sw.js": { body: SW_JS, contentType: "text/javascript; charset=utf-8", noStore: true },
  "/manifest.webmanifest": { body: MANIFEST, contentType: "application/manifest+json" },
  "/icon.svg": { body: ICON_SVG, contentType: "image/svg+xml" }
};
