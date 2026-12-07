import type { McpAppSampleResource } from "./mcp-apps";

/** 内置纯本地安全 MCP App 示例资源，供 AppPreviewPane 按需沙箱预览与联调 */
export const BUILTIN_MCP_APP_SAMPLES: readonly McpAppSampleResource[] = [
  {
    id: "runtime-metrics",
    title: "Runtime Telemetry Card",
    titleZh: "运行指标交互看板",
    description: "Interactive SVG sparkline & metric switcher rendered offline via text/html+mcp.",
    descriptionZh: "离线交互式 SVG 指标趋势与时间窗切换工具卡片（text/html+mcp）。",
    uri: "ui://equaxis-demo/runtime-metrics",
    mimeType: "text/html+mcp",
    html: `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Runtime Telemetry Card</title>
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
      border: 1px solid rgba(148, 163, 184, 0.22);
      border-radius: 12px;
      padding: 14px;
      background: linear-gradient(160deg, rgba(30, 41, 59, 0.92), rgba(15, 23, 42, 0.96));
    }
    .top {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      margin-bottom: 12px;
    }
    .title { font-size: 14px; font-weight: 600; }
    .sub { font-size: 11px; color: #94a3b8; margin-top: 2px; }
    .tabs { display: flex; gap: 6px; }
    button {
      border: 1px solid rgba(148, 163, 184, 0.28);
      background: rgba(15, 23, 42, 0.7);
      color: #cbd5e1;
      border-radius: 6px;
      padding: 4px 10px;
      font-size: 11px;
      cursor: pointer;
    }
    button.active {
      background: #0284c7;
      border-color: #38bdf8;
      color: #ffffff;
      font-weight: 600;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 8px;
      margin-bottom: 12px;
    }
    .metric {
      border: 1px solid rgba(148, 163, 184, 0.16);
      border-radius: 8px;
      padding: 8px 10px;
      background: rgba(15, 23, 42, 0.55);
    }
    .metric-label { font-size: 10px; color: #94a3b8; }
    .metric-val { font-size: 16px; font-weight: 700; margin-top: 3px; color: #38bdf8; }
    .chart-wrap {
      border: 1px solid rgba(148, 163, 184, 0.16);
      border-radius: 8px;
      padding: 10px;
      background: rgba(2, 6, 23, 0.45);
    }
    .actions {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-top: 10px;
      font-size: 11px;
      color: #94a3b8;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="top">
      <div>
        <div class="title">Equaxis Agent Tool Telemetry</div>
        <div class="sub">Sandboxed ui:// interactive tool surface</div>
      </div>
      <div class="tabs" id="window-tabs">
        <button type="button" data-win="15m" class="active">15m</button>
        <button type="button" data-win="1h">1h</button>
        <button type="button" data-win="24h">24h</button>
      </div>
    </div>
    <div class="grid">
      <div class="metric">
        <div class="metric-label">Tool Calls</div>
        <div class="metric-val" id="m-calls">142</div>
      </div>
      <div class="metric">
        <div class="metric-label">P95 Latency</div>
        <div class="metric-val" id="m-latency">38 ms</div>
      </div>
      <div class="metric">
        <div class="metric-label">Policy Pass Rate</div>
        <div class="metric-val" id="m-pass">99.3%</div>
      </div>
    </div>
    <div class="chart-wrap">
      <svg id="spark" viewBox="0 0 360 76" width="100%" height="76" aria-label="Telemetry sparkline"></svg>
    </div>
    <div class="actions">
      <span id="status-text">Window: 15m (local fixture)</span>
      <button type="button" id="emit-snapshot">Emit Snapshot Action</button>
    </div>
  </div>
  <script>
    var DATA = {
      "15m": { calls: "142", latency: "38 ms", pass: "99.3%", pts: [24, 30, 28, 42, 39, 55, 51, 62, 58, 66] },
      "1h":  { calls: "584", latency: "44 ms", pass: "98.8%", pts: [18, 26, 35, 31, 46, 40, 52, 60, 54, 63] },
      "24h": { calls: "6,920", latency: "52 ms", pass: "99.1%", pts: [14, 22, 19, 34, 48, 45, 39, 57, 61, 68] }
    };
    var currentWin = "15m";
    function renderWindow(win) {
      currentWin = win;
      var item = DATA[win];
      document.getElementById("m-calls").textContent = item.calls;
      document.getElementById("m-latency").textContent = item.latency;
      document.getElementById("m-pass").textContent = item.pass;
      document.getElementById("status-text").textContent = "Window: " + win + " (local fixture)";
      var buttons = document.querySelectorAll("#window-tabs button");
      for (var i = 0; i < buttons.length; i += 1) {
        buttons[i].className = buttons[i].getAttribute("data-win") === win ? "active" : "";
      }
      var coords = item.pts.map(function (v, idx) {
        var x = Math.round((idx / (item.pts.length - 1)) * 344 + 8);
        var y = Math.round(70 - v * 0.9);
        return x + "," + y;
      }).join(" ");
      var svg = document.getElementById("spark");
      svg.innerHTML = '<polyline fill="none" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" points="' + coords + '" />';
    }
    document.getElementById("window-tabs").addEventListener("click", function (ev) {
      var btn = ev.target.closest("button[data-win]");
      if (!btn) return;
      var win = btn.getAttribute("data-win");
      renderWindow(win);
      if (window.EquaxisMcpApp) {
        window.EquaxisMcpApp.action("switch_telemetry_window", { window: win });
        window.EquaxisMcpApp.notify("info", "已切换时间窗口至 " + win);
      }
    });
    document.getElementById("emit-snapshot").addEventListener("click", function () {
      if (window.EquaxisMcpApp) {
        window.EquaxisMcpApp.action("export_telemetry_snapshot", {
          window: currentWin,
          calls: DATA[currentWin].calls
        });
        window.EquaxisMcpApp.notify("success", "已上报当前指标快照动作");
      }
    });
    renderWindow("15m");
  </script>
</body>
</html>`
  },
  {
    id: "patch-reviewer",
    title: "Patch Approval Card",
    titleZh: "变更审批交互卡片",
    description: "Interactive patch checklist & review decision card (application/vnd.mcp-ui+html).",
    descriptionZh: "带交互式检查项与自适应高度的变更审批卡片（application/vnd.mcp-ui+html）。",
    uri: "ui://equaxis-demo/patch-reviewer",
    mimeType: "application/vnd.mcp-ui+html",
    html: `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Patch Approval Card</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 16px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #111827;
      color: #f3f4f6;
    }
    .panel {
      border: 1px solid rgba(255, 255, 255, 0.12);
      border-radius: 10px;
      padding: 14px;
      background: #1f2937;
    }
    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 10px;
    }
    .badge {
      font-size: 11px;
      padding: 2px 8px;
      border-radius: 999px;
      background: rgba(16, 185, 129, 0.16);
      color: #34d399;
      border: 1px solid rgba(16, 185, 129, 0.35);
    }
    .item {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 8px;
      border-radius: 6px;
      background: rgba(17, 24, 39, 0.55);
      margin-bottom: 6px;
      font-size: 12px;
      cursor: pointer;
    }
    .diff-box {
      margin-top: 8px;
      padding: 8px 10px;
      border-radius: 6px;
      background: #0b1220;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      line-height: 1.5;
      color: #cbd5e1;
      display: none;
    }
    .diff-box.open { display: block; }
    .add { color: #4ade80; }
    .del { color: #f87171; }
    .footer {
      display: flex;
      gap: 8px;
      margin-top: 12px;
      flex-wrap: wrap;
    }
    button {
      border-radius: 6px;
      padding: 6px 12px;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      border: 1px solid rgba(255, 255, 255, 0.15);
      background: #374151;
      color: #f9fafb;
    }
    button.primary {
      background: #059669;
      border-color: #10b981;
    }
    button.warn {
      background: #b45309;
      border-color: #f59e0b;
    }
  </style>
</head>
<body>
  <div class="panel">
    <div class="header">
      <strong>MCP Tool Review · sandbox-policy.ts</strong>
      <span class="badge">application/vnd.mcp-ui+html</span>
    </div>
    <label class="item"><input type="checkbox" checked data-check="csp" /> 校验严格 CSP 注入与 &lt;base&gt; 剥离</label>
    <label class="item"><input type="checkbox" checked data-check="nonce" /> 绑定 postMessage 随机 nonce 与来源校验</label>
    <label class="item"><input type="checkbox" data-check="manual" /> 人工复核沙箱边界策略</label>
    <div id="diff-preview" class="diff-box">
      <div class="del">- sandbox="allow-scripts allow-same-origin"</div>
      <div class="add">+ sandbox="allow-scripts"</div>
      <div class="add">+ default-src 'none'; connect-src 'none'; base-uri 'none'</div>
    </div>
    <div class="footer">
      <button type="button" id="toggle-diff">展开/收起补丁预览（自适应高度）</button>
      <button type="button" class="primary" id="approve-btn">批准应用补丁</button>
      <button type="button" class="warn" id="reject-btn">退回修改</button>
    </div>
  </div>
  <script>
    function selectedChecks() {
      var boxes = document.querySelectorAll('input[type="checkbox"]');
      var list = [];
      for (var i = 0; i < boxes.length; i += 1) {
        if (boxes[i].checked) list.push(boxes[i].getAttribute("data-check"));
      }
      return list;
    }
    document.getElementById("toggle-diff").addEventListener("click", function () {
      var box = document.getElementById("diff-preview");
      box.classList.toggle("open");
      if (window.EquaxisMcpApp) {
        var h = document.documentElement.scrollHeight;
        window.EquaxisMcpApp.resize(h);
        window.EquaxisMcpApp.notify("info", box.classList.contains("open") ? "已展开补丁预览" : "已收起补丁预览");
      }
    });
    document.getElementById("approve-btn").addEventListener("click", function () {
      if (window.EquaxisMcpApp) {
        window.EquaxisMcpApp.action("patch_decision", { decision: "approve", checks: selectedChecks() });
        window.EquaxisMcpApp.notify("success", "已发出批准决策动作");
      }
    });
    document.getElementById("reject-btn").addEventListener("click", function () {
      if (window.EquaxisMcpApp) {
        window.EquaxisMcpApp.action("patch_decision", { decision: "reject", checks: selectedChecks() });
        window.EquaxisMcpApp.notify("warn", "已发出退回修改动作");
      }
    });
  </script>
</body>
</html>`
  },
  {
    id: "csp-security-probe",
    title: "Sandbox Boundary Probe",
    titleZh: "沙箱与 CSP 安全边界自检",
    description: "Interactive verifier demonstrating opaque origin, connect-src 'none', and nonce guards.",
    descriptionZh: "交互式验证不透明源隔离、connect-src 'none' 阻断与伪造 nonce 拦截（text/html）。",
    uri: "ui://equaxis-demo/csp-security-probe",
    mimeType: "text/html",
    html: `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Sandbox Boundary Probe</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 16px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #090d16;
      color: #e5e7eb;
    }
    .box {
      border: 1px solid rgba(56, 189, 248, 0.28);
      border-radius: 10px;
      padding: 14px;
      background: #111827;
    }
    .row {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      margin: 10px 0;
    }
    button {
      border: 1px solid rgba(148, 163, 184, 0.3);
      background: #1e293b;
      color: #f1f5f9;
      border-radius: 6px;
      padding: 6px 10px;
      font-size: 12px;
      cursor: pointer;
    }
    pre {
      margin: 8px 0 0;
      padding: 10px;
      border-radius: 8px;
      background: #020617;
      border: 1px solid rgba(148, 163, 184, 0.16);
      font-size: 11px;
      line-height: 1.5;
      white-space: pre-wrap;
      color: #93c5fd;
    }
  </style>
</head>
<body>
  <div class="box">
    <strong>MCP App 隔离边界现场验证</strong>
    <div class="row">
      <button type="button" id="probe-isolation">探测父窗体 / Storage 隔离</button>
      <button type="button" id="probe-network">探测外网 fetch 拦截</button>
      <button type="button" id="probe-forged-nonce">发送伪造 nonce 消息</button>
      <button type="button" id="probe-valid-action">发送合法 nonce 动作</button>
    </div>
    <pre id="probe-log">点击上方按钮验证当前沙箱运行态边界...</pre>
  </div>
  <script>
    var logEl = document.getElementById("probe-log");
    function appendLog(line) {
      logEl.textContent = line + "\\n" + logEl.textContent;
    }
    document.getElementById("probe-isolation").addEventListener("click", function () {
      var parentBlocked = false;
      var storageBlocked = false;
      try {
        void window.parent.document.title;
      } catch (err) {
        parentBlocked = true;
      }
      try {
        void window.localStorage.getItem("test");
      } catch (err) {
        storageBlocked = true;
      }
      var ok = parentBlocked && storageBlocked;
      appendLog((ok ? "[PASS] " : "[WARN] ") + "origin=" + String(window.origin) + " parentDomBlocked=" + parentBlocked + " localStorageBlocked=" + storageBlocked);
      if (window.EquaxisMcpApp) {
        window.EquaxisMcpApp.action("security_probe_isolation", {
          origin: String(window.origin),
          parentDomBlocked: parentBlocked,
          localStorageBlocked: storageBlocked
        });
      }
    });
    document.getElementById("probe-network").addEventListener("click", function () {
      try {
        fetch("https://example.com/ping").then(function () {
          appendLog("[FAIL] fetch 未被拦截");
        }).catch(function (err) {
          appendLog("[PASS] fetch 已被 CSP connect-src 'none' 阻断: " + String(err));
          if (window.EquaxisMcpApp) {
            window.EquaxisMcpApp.notify("success", "CSP connect-src 'none' 已阻断出网请求");
          }
        });
      } catch (err) {
        appendLog("[PASS] fetch 同步阻断: " + String(err));
      }
    });
    document.getElementById("probe-forged-nonce").addEventListener("click", function () {
      window.parent.postMessage({
        type: "mcp:action",
        nonce: "forged-invalid-nonce",
        payload: { action: "evil_spoof", params: { bypass: true } }
      }, "*");
      appendLog("[SENT] 已尝试投递伪造 nonce=forged-invalid-nonce（宿主事件日志应静默丢弃，不会出现 evil_spoof）");
    });
    document.getElementById("probe-valid-action").addEventListener("click", function () {
      if (window.EquaxisMcpApp) {
        window.EquaxisMcpApp.action("verified_probe_ping", { ok: true });
        appendLog("[SENT] 已通过合法 nonce 投递 verified_probe_ping");
      }
    });
  </script>
</body>
</html>`
  }
] as const;
