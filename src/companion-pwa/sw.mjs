/**
 * Companion PWA Service Worker：仅缓存静态 Shell，全部 API 与 SSE 流强制直连网络。
 */

export const SW_JS = `/* Companion service worker: cache the shell, never the API. */
"use strict";

const SHELL = ["/", "/app.js", "/manifest.webmanifest", "/icon.svg"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open("companion-shell-v3").then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== "companion-shell-v3").map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET") return;
  // 所有 API 与 SSE 路由严格网络直连，避免缓存污染鉴权与实时事件流
  if (
    url.pathname === "/status" || url.pathname === "/feed" || url.pathname === "/healthz"
    || url.pathname === "/events" || url.pathname === "/topology" || url.pathname === "/budget"
    || url.pathname.startsWith("/thread/") || url.pathname.startsWith("/progress/")
    || url.pathname.startsWith("/log/") || url.pathname.startsWith("/artifacts/")
    || url.pathname.startsWith("/artifact/") || url.pathname.startsWith("/patch/")
    || url.pathname === "/approvals" || url.pathname.startsWith("/notifications/")
  ) return;
  event.respondWith(
    caches.match(event.request).then((cached) => cached || fetch(event.request).then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open("companion-shell-v3").then((cache) => cache.put(event.request, copy));
      }
      return res;
    }))
  );
});
`;
