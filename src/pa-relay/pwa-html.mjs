import { buildPaPwaScript } from "./pwa-app-script.mjs";
import { buildPaPwaStyles } from "./pwa-styles.mjs";
import { PA_PWA_ASSET_VERSION, buildPaServiceWorkerJs } from "./pwa-sw.mjs";

export { PA_PWA_ASSET_VERSION, buildPaPwaStyles, buildPaPwaScript, buildPaServiceWorkerJs };
export const buildPaPwaCss = buildPaPwaStyles;
export const buildPaPwaJs = buildPaPwaScript;

const EQUAXIS_MARK_PATHS = [
  {
    cls: "eq-mark-arch-left",
    fill: "var(--mark-arch-primary)",
    d: "M 24.8 78.05 A 2 2 0 0 1 22.8 80.05 L 16 80.05 A 2 2 0 0 1 14 78.05 L 14 39.85 A 24.2 24.2 0 0 1 62.4 39.85 L 62.4 43.25 A 1.9 1.9 0 0 1 60.5 45.15 L 56.1 45.15 A 1.9 1.9 0 0 1 54.2 43.25 L 54.2 39.85 A 14.7 14.7 0 0 0 24.8 39.85 Z"
  },
  {
    cls: "eq-mark-arch-right",
    fill: "var(--mark-arch-secondary)",
    d: "M 37 58.25 A 3.9 3.9 0 0 1 44.8 58.25 L 44.8 59.85 A 14.7 14.7 0 0 0 74.2 59.85 A 5.9 5.9 0 0 1 86 59.85 A 24.5 24.5 0 0 1 37 59.85 Z"
  },
  {
    cls: "eq-mark-dot-left",
    fill: "var(--mark-dot-muted)",
    d: "M 34.2 39.85 A 5.3 5.3 0 1 1 44.8 39.85 A 5.3 5.3 0 1 1 34.2 39.85 Z"
  },
  {
    cls: "eq-mark-dot-right",
    fill: "var(--mark-accent)",
    d: "M 54.2 59.85 A 5.3 5.3 0 1 1 64.8 59.85 A 5.3 5.3 0 1 1 54.2 59.85 Z"
  },
  {
    cls: "eq-mark-anchor",
    fill: "var(--mark-accent)",
    d: "M 67.569 15.65 L 79.6 15.65 A 5.4 5.4 0 0 1 85 21.05 L 85 39.15 A 5.4 5.4 0 0 1 74.2 39.15 L 74.2 39.85 A 34.7 34.7 0 0 0 65.369 18.65 A 2.6 2.6 0 0 1 67.569 15.65 Z"
  }
];

function renderEquaxisMarkSvg({ id = "", size = 22 } = {}) {
  const paths = EQUAXIS_MARK_PATHS.map(
    (p) => `<path class="${p.cls}" d="${p.d}" fill="${p.fill}"/>`
  ).join("");
  return `<svg${id ? ` id="${id}"` : ""} viewBox="0 0 100 100" width="${size}" height="${size}" fill="none" aria-hidden="true">${paths}</svg>`;
}

/**
 * 生成与 Equaxis Desktop 品牌一致的 Web Manifest（零外链，内嵌 5 路径 EquaxisMark 图标）。
 */
export function buildPaManifestJson() {
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><rect width='100' height='100' rx='22' fill='#191B20'/><path d='${EQUAXIS_MARK_PATHS[0].d}' fill='#ECE9E2'/><path d='${EQUAXIS_MARK_PATHS[1].d}' fill='#9EA8BB'/><path d='${EQUAXIS_MARK_PATHS[2].d}' fill='#707C92'/><path d='${EQUAXIS_MARK_PATHS[3].d}' fill='#5CD6A8'/><path d='${EQUAXIS_MARK_PATHS[4].d}' fill='#5CD6A8'/></svg>`;
  return JSON.stringify(
    {
      name: "Equaxis PA",
      short_name: "Equaxis",
      start_url: "/",
      display: "standalone",
      background_color: "#191B20",
      theme_color: "#15181D",
      icons: [
        {
          src: `data:image/svg+xml,${encodeURIComponent(svg)}`,
          sizes: "any",
          type: "image/svg+xml"
        }
      ]
    },
    null,
    2
  );
}

/**
 * 构建零外部依赖、与 Equaxis Desktop 视觉与交互体系严格统一的移动版 Equaxis PWA。
 * 默认输出轻量版本化 HTML 壳（外链同源 `/app.css?v=...` 与 `/app.js?v=...`），体积远低于 72KB。
 */
export function buildPaPwaHtml({ defaultRelayUrl = "", inline = false } = {}) {
  const safeCfg = JSON.stringify({
    defaultRelayUrl: String(defaultRelayUrl || ""),
    version: PA_PWA_ASSET_VERSION
  }).replace(/</g, "\\u003c");
  const ver = encodeURIComponent(PA_PWA_ASSET_VERSION);
  const headAssets = inline
    ? `<style>${buildPaPwaStyles()}</style>`
    : `<link rel="stylesheet" href="/app.css?v=${ver}" />`;
  const scriptBlock = inline
    ? `<script>window.__EQ_PA_CFG__=${safeCfg};</script><script>${buildPaPwaScript({ defaultRelayUrl })}</script>`
    : `<script>window.__EQ_PA_CFG__=${safeCfg};</script><script src="/app.js?v=${ver}" defer></script>`;
  const body = `<div class="app">
<header class="top">
<div class="fx f1">
<button type="button" id="btnDrawer" class="ib" aria-label="打开会话与节点侧栏">
<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 6h16M4 12h16M4 18h16"/></svg>
<span id="drawerBadgeDot" class="sd hidden"></span>
</button>
<button type="button" id="brandBtn" class="bb" title="切换机器与会话">
${renderEquaxisMarkSvg({ id: "topLogo", size: 22 })}
<span id="topNodeName" class="bn trunc">Equaxis PA</span>
<span class="fx xs" style="color:var(--text-muted)"><span id="connDot" class="dot"></span><span id="connText" class="ct">未连接</span><span id="transportPill" class="tr-b">中继</span></span>
</button>
<button type="button" id="projPill" class="pp" title="切换目标项目"><span id="projLabel" class="trunc">默认目录</span></button>
</div>
<div class="tbr">
<button type="button" id="btnDiff" class="tbtn" aria-label="变更审查">
<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M13 6h3a2 2 0 0 1 2 2v7M6 9v12"/></svg>
<span class="lbl">变更</span><span id="diffBadge" class="bd acc hidden">0</span>
</button>
<button type="button" id="btnNewChat" class="tbtn" aria-label="新对话">
<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>
<span class="lbl">新对话</span>
</button>
<button type="button" id="btnTheme" class="ib" aria-label="切换界面主题">
<svg id="themeIcon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"></svg>
</button>
<button type="button" id="btnLogout" class="ib hidden" aria-label="连接与配对设置">
<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/></svg>
</button>
</div>
</header>
<main id="authView" class="aw hidden">
<div class="acrd">
<div class="fx"><span id="authLogo"></span><div><div class="at">连接 Equaxis 远控工作台</div><div id="relayOriginHint" class="sub"></div></div></div>
<div id="pairPendingCard" class="pbox hidden">
<div class="sm-b" style="color:var(--text-strong)">请在已授权电脑确认本次接入</div>
<div class="sub">核对无误后点击「批准接入」，下方 4 位核对码应与电脑弹窗一致：</div>
<div id="pairVerifyCode" class="pcode">----</div>
<div id="pairPendingSub" class="sub">正在等待批准...</div>
<button type="button" id="pairCancelBtn" class="btn sm">取消配对</button>
</div>
<div id="pairCodeSection" class="col" style="gap:10px">
<div class="sub">输入电脑“远控设置”中的 6 位配对码（5 分钟有效），或扫桌面二维码免填自动接入。</div>
<input id="pairCodeInput" class="inp mono" type="text" inputmode="numeric" maxlength="6" placeholder="输入 6 位数字配对码" autocomplete="one-time-code" />
<input id="deviceNameInput" class="inp" type="text" placeholder="本机别名（如：我的手机，可选）" autocomplete="off" />
<button type="button" id="btnPairCode" class="btn pri">使用 6 位配对码接入</button>
</div>
<details id="advAuthDetails" class="adv">
<summary>高级：自定义 Relay 地址与手工 PA Token</summary>
<div class="col" style="margin-top:9px;gap:8px">
<input id="relayInput" class="inp" type="url" placeholder="自定义 Relay（留空使用默认中继）" autocomplete="off" />
<input id="tokenInput" class="inp" type="password" placeholder="eqpa_... 或旧版全局 PA Token" autocomplete="off" />
<button type="button" id="btnConnect" class="btn">使用手工密钥连接</button>
</div>
</details>
</div>
</main>
<section id="mainView" class="mw hidden">
<div id="approvalZone" class="az hidden"></div>
<div id="planBanner" class="pb hidden">
<span>只读规划模式 · 仅探索与生成计划，不修改文件</span>
<button type="button" id="btnExitPlan" class="btn sm">退出 Plan</button>
</div>
<div id="threadScroll" class="tsc">
<div id="welcomeView" class="wl">
<span id="welcomeLogo"></span>
<h1 id="welcomeTitle">Equaxis 移动工作台</h1>
<div id="welcomeStatus" class="sub">等待接入 Equaxis 设备...</div>
<div class="chs">
<button type="button" class="ch" data-prompt="请检查当前项目 git status 与最近改动，给出简洁风险摘要。">查变更</button>
<button type="button" class="ch" data-prompt="请运行本项目的测试与检查命令并精简汇报结果。">跑测试</button>
<button type="button" class="ch" data-prompt="请排查最近报错原因，在最小范围内修复并验证通过。">修报错</button>
<button type="button" class="ch" data-prompt="总结当前工程最新进展与待办事项。">汇报进展</button>
</div>
<button type="button" id="btnOpenSessions" class="btn sm hidden">浏览历史会话</button>
</div>
<div id="loadOlderWrap" style="display:flex;justify-content:center" class="hidden">
<button type="button" id="btnLoadOlder" class="btn sm">加载更早消息</button>
</div>
<div id="messagesList" class="col" style="gap:14px"></div>
</div>
<button type="button" id="jumpBottomBtn" class="jb hidden">↓ 跳到底部</button>
</section>
<form id="composer" class="cwrap hidden">
<div id="compCard" class="cc">
<div class="fx" style="align-items:flex-end">
<textarea id="promptBox" class="cta" rows="1" placeholder="向当前节点派发任务或提问..."></textarea>
<button type="button" id="btnMic" class="ib hidden" aria-label="语音输入">🎤</button>
<button type="button" id="btnAbort" class="btn dn sm hidden" aria-label="紧急中止">■ 停止</button>
<button type="submit" id="btnSend" class="btn pri sm">发送</button>
</div>
<div class="cbar">
<div class="fx fw">
<select id="modeSelect" class="sp" aria-label="权限模式">
<option value="default">默认审批</option>
<option value="acceptEdits">自动编辑</option>
<option value="plan">只读规划</option>
<option value="auto">受控自治</option>
<option value="dontAsk">静默拒批</option>
<option value="zen">Zen 全放行</option>
</select>
<select id="modelSelect" class="sp" aria-label="模型选择"><option value="">默认模型</option></select>
</div>
<button type="button" id="warmPill" class="wp" title="点击预热当前项目">⚡ 预热</button>
</div>
</div>
</form>
</div>
<div id="backdrop" class="bk"></div>
<aside id="sidebarDrawer" class="dlf" aria-label="多机舰队与会话">
<div class="hd">
<div class="dt"><span id="sbLogo"></span><span>多机舰队与会话</span></div>
<button type="button" id="btnCloseSidebar" class="ib" aria-label="关闭侧栏">✕</button>
</div>
<div class="ssec">
<div class="slb"><span>界面主题</span></div>
<div class="thm-g">
<button type="button" class="thm-b" data-theme-opt="obsidian">暮墨</button>
<button type="button" class="thm-b" data-theme-opt="celadon">瓷青</button>
<button type="button" class="thm-b" data-theme-opt="atelier">宣纸</button>
</div>
<button type="button" id="btnToggleRtc" class="thm-b" style="margin-top:4px;width:100%">WebRTC 直连加速：已开启</button>
</div>
<div class="ssec">
<div class="slb"><span>在线设备</span><span id="fleetCount" class="mono">0/0</span></div>
<div id="fleetList" class="fl"></div>
</div>
<div class="ssec">
<div class="slb"><span>目标项目</span><button type="button" id="btnPrewarm" class="btn sm">⚡ 预热</button></div>
<select id="projectSelect" class="inp" aria-label="选择目标项目"></select>
<div id="warmSummary" class="sub" style="font-size:11px"></div>
</div>
<div class="st">
<input id="sessionSearch" class="inp" style="padding:6px 9px;font-size:12.5px" type="search" placeholder="搜索会话标题或内容..." />
<button type="button" id="btnDrawerNewChat" class="btn pri sm">新对话</button>
<button type="button" id="btnRefreshSessions" class="ib" aria-label="刷新会话">↻</button>
</div>
<div class="fxb" style="padding:6px 12px 2px;font-size:11px;color:var(--text-muted)">
<span>历史与活跃会话</span><span id="sessionStats" class="mono">0 个</span>
</div>
<div id="sessionList" class="ss"></div>
<div id="offlineBox" class="ofs hidden">
<div class="slb"><span>离线待办队列</span><span id="offlineCount" class="bd warn">0</span></div>
<div id="offlineList" class="col"></div>
</div>
<details id="deviceMgmtDetails" class="ssec">
<summary class="slb" style="cursor:pointer"><span>设备配对与授权管理</span><span id="devCount" class="mono">0</span></summary>
<div class="col" style="margin-top:6px;gap:6px">
<div class="fx fw">
<button type="button" id="btnGenPairCode" class="btn pri sm f1">生成 6 位配对码</button>
<button type="button" id="btnRefreshDevices" class="btn sm">刷新列表</button>
</div>
<div id="drawerPairTicket" class="pbox hidden"></div>
<div id="pendingPairsBox" class="col"></div>
<div id="deviceList" class="col" style="max-height:150px;overflow-y:auto"></div>
</div>
</details>
</aside>
<aside id="diffDrawer" class="ddr" aria-label="代码变更审查">
<div class="hd">
<div class="dt"><span>变更审查 (Diff)</span></div>
<div class="fx"><button type="button" id="btnRefreshDiff" class="btn sm">刷新</button><button type="button" id="btnCloseDiff" class="ib" aria-label="关闭变更审查">✕</button></div>
</div>
<div class="dm"><span id="diffBranch" class="mono sm-b">-</span><span id="diffStats"></span></div>
<div class="db"><div id="diffFiles" class="df"></div><div id="diffPatch" class="dp"></div></div>
</aside>
<div id="toast" class="tst hidden"></div>`.replace(/\n/g, "");

  return `<!doctype html><html lang="zh-CN" data-theme="obsidian"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover" /><meta name="theme-color" content="#15181D" /><meta name="apple-mobile-web-app-capable" content="yes" /><link rel="manifest" href="/manifest.webmanifest" /><title>Equaxis PA</title>${headAssets}</head><body>${body}${scriptBlock}</body></html>`;
}
