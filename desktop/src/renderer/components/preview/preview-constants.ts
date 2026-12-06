import { Monitor, Smartphone, Tablet } from "lucide-react";
import type { McpAppBridgeMessage } from "../../lib/mcp-apps";

export type ViewportKind = "desktop" | "tablet" | "mobile";
export type PreviewSurfaceMode = "web" | "mcp-app";
export type McpAppSourceKind = "sample" | "custom";

export interface McpBridgeEventEntry {
  id: string;
  timestamp: number;
  message: McpAppBridgeMessage;
}

export const DEFAULT_CUSTOM_MCP_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Custom MCP App</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 16px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #0f172a;
      color: #e2e8f0;
    }
    .card {
      border: 1px solid rgba(148, 163, 184, 0.28);
      border-radius: 10px;
      padding: 14px;
      background: #1e293b;
    }
    p {
      margin: 6px 0 0;
      font-size: 12px;
      line-height: 1.5;
      color: #94a3b8;
    }
    button {
      margin-top: 12px;
      padding: 6px 12px;
      border-radius: 6px;
      border: 1px solid #38bdf8;
      background: #0284c7;
      color: #ffffff;
      font-size: 12px;
      cursor: pointer;
    }
  </style>
</head>
<body>
  <div class="card">
    <strong>自定义 MCP App（ui://）沙箱组件</strong>
    <p>运行于 sandbox="allow-scripts" 与严格 CSP 隔离中，仅允许经 nonce 校验的受控动作消息。</p>
    <button type="button" id="ping-btn">发送示例动作 (mcp:action)</button>
  </div>
  <script>
    document.getElementById("ping-btn").addEventListener("click", function () {
      if (window.EquaxisMcpApp) {
        window.EquaxisMcpApp.action("custom_widget_ping", { at: Date.now() });
        window.EquaxisMcpApp.notify("success", "已通过 nonce 校验向宿主发送动作");
      }
    });
  </script>
</body>
</html>`;

export const VIEWPORT_WIDTHS: Record<ViewportKind, string> = {
  desktop: "100%",
  tablet: "768px",
  mobile: "390px"
};

export const VIEWPORT_OPTIONS = [
  { id: "desktop", icon: Monitor, labelKey: "preview.viewportDesktop" },
  { id: "tablet", icon: Tablet, labelKey: "preview.viewportTablet" },
  { id: "mobile", icon: Smartphone, labelKey: "preview.viewportMobile" }
] as const;
