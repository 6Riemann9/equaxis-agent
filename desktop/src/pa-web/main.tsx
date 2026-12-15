import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./pa-web.css";
import { PaWebApp } from "./PaWebApp";

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <PaWebApp />
    </StrictMode>
  );
}

if (
  import.meta.env.PROD &&
  typeof navigator !== "undefined" &&
  "serviceWorker" in navigator &&
  typeof window !== "undefined" &&
  window.location.protocol.startsWith("http")
) {
  navigator.serviceWorker.register("/sw.js").catch(() => {
    // catch-ok: Service Worker 注册失败不影响 PA Web 正常运行
  });
}
