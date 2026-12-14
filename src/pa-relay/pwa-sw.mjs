/**
 * Equaxis PA PWA 版本化静态资源版本号与 Service Worker 构建器。
 * 严格遵循零外链、仅缓存公开壳资源、严禁缓存 `/ws/*` `/api/*` `/healthz` 的安全边界。
 */
export const PA_PWA_ASSET_VERSION = "pa-v3-20261214";

export function buildPaServiceWorkerJs({ version = PA_PWA_ASSET_VERSION } = {}) {
  const safeVer = JSON.stringify(String(version || PA_PWA_ASSET_VERSION));
  return `const VERSION = ${safeVer};
const CACHE_NAME = "equaxis-pa-" + VERSION;
const SHELL_URLS = ["/", "/manifest.webmanifest", "/app.css?v=" + VERSION, "/app.js?v=" + VERSION];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_URLS))
      .then(() => self.skipWaiting())
      .catch((err) => {
        /* catch-ok: SW 预缓存失败不得阻止激活新版本 */
        void err;
      })
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith("equaxis-pa-") && k !== CACHE_NAME)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (!req || req.method !== "GET") return;
  let url;
  try {
    url = new URL(req.url);
  } catch (err) {
    /* catch-ok: 非法 URL 不拦截 */
    void err;
    return;
  }
  if (url.origin !== self.location.origin) return;

  // 严格排除实时 WebSocket、认证/配对 API、健康检查与 SW 自身
  if (
    url.pathname === "/ws" ||
    url.pathname.startsWith("/ws/") ||
    url.pathname.startsWith("/api/") ||
    url.pathname === "/healthz" ||
    url.pathname === "/sw.js"
  ) {
    return;
  }

  // 版本化 CSS/JS 静态资源优先读缓存（带当前版本号的不可变资源）
  if (
    (url.pathname === "/app.css" || url.pathname === "/app.js") &&
    url.searchParams.get("v") === VERSION
  ) {
    event.respondWith(
      caches.match(req).then((hit) => {
        if (hit) return hit;
        return fetch(req).then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {
              /* catch-ok: 静态资源写入缓存失败不影响响应 */
            });
          }
          return res;
        });
      })
    );
    return;
  }

  // 公开页面壳（/、/index.html、/manifest.webmanifest）走 Network-First，断网回退缓存
  if (
    req.mode === "navigate" ||
    url.pathname === "/" ||
    url.pathname === "/index.html" ||
    url.pathname === "/manifest.webmanifest"
  ) {
    const cacheKey = url.pathname === "/manifest.webmanifest" ? "/manifest.webmanifest" : "/";
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(cacheKey, copy)).catch(() => {
              /* catch-ok: HTML 写入缓存失败不影响响应 */
            });
          }
          return res;
        })
        .catch(() =>
          caches.match(cacheKey).then(
            (cached) =>
              cached ||
              new Response("<!doctype html><meta charset=utf-8><title>Equaxis PA 离线</title><body>当前网络不可用，请恢复网络后重试。</body>", {
                status: 503,
                headers: { "Content-Type": "text/html; charset=utf-8" }
              })
          )
        )
    );
  }
});
`;
}
