/**
 * @deprecated 旧零构建内嵌 PA PWA 壳层，仅作为无前端静态产物时的 legacy 回退与 `/legacy` 兼容入口保留；
 * 正式 Web PA 界面已收敛至 `desktop/src/pa-web/`（由 Vite 构建输出至 `relay/public`）。
 */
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

function svgIco(pathHtml, size = 16, extraCls = "") {
  const cls = extraCls ? `ico ${extraCls}` : "ico";
  return `<svg class="${cls}" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${pathHtml}</svg>`;
}

/**
 * 构建零外部依赖、与 Equaxis Desktop 视觉与交互体系严格统一的跨端 Equaxis PA PWA。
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

  const icoMenu = svgIco('<path d="M4 6h16M4 12h16M4 18h16"/>', 18);
  const icoBranch = svgIco('<circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M13 6h3a2 2 0 0 1 2 2v7M6 9v12"/>', 14);
  const icoPlus = svgIco('<path d="M12 5v14M5 12h14"/>', 14);
  const icoKey = svgIco('<path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/>', 16);
  const icoFolder = svgIco('<path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/>', 12);
  const icoClose = svgIco('<path d="M18 6 6 18M6 6l12 12"/>', 16);
  const icoRefresh = svgIco('<path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/>', 15);
  const icoRefreshSm = svgIco('<path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/>', 13);
  const icoZap = svgIco('<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>', 12);
  const icoMic = svgIco('<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/>', 16);
  const icoStop = svgIco('<rect x="6" y="6" width="12" height="12" rx="2"/>', 13);
  const icoSend = svgIco('<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>', 13);
  const icoArrowDown = svgIco('<path d="M12 5v14M19 12l-7 7-7-7"/>', 14);
  const icoCheckCard = svgIco('<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>', 16);
  const icoWrench = svgIco('<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>', 16);
  const icoSummary = svgIco('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M16 13H8M16 17H8M10 9H8"/>', 16);

  const body = `<div id="appRoot" class="app is-auth">
<aside id="sidebarDrawer" class="dlf" aria-label="多机舰队与会话">
<div class="hd">
<div class="dt"><span id="sbLogo"></span><span>多机舰队与会话</span></div>
<button type="button" id="btnCloseSidebar" class="ib" aria-label="关闭侧栏">${icoClose}</button>
</div>
<div class="ssec">
<div class="slb"><span>界面主题</span></div>
<div class="thm-g">
<button type="button" class="thm-b" data-theme-opt="obsidian">暮墨</button>
<button type="button" class="thm-b" data-theme-opt="celadon">瓷青</button>
<button type="button" class="thm-b" data-theme-opt="atelier">宣纸</button>
</div>
<button type="button" id="btnToggleRtc" class="thm-b sb-rtc">WebRTC 直连加速：已开启</button>
</div>
<div class="ssec">
<div class="slb"><span>在线设备</span><span id="fleetCount" class="mono">0/0</span></div>
<div id="fleetList" class="fl"></div>
</div>
<div class="ssec">
<div class="slb"><span>目标项目</span><button type="button" id="btnPrewarm" class="btn sm">${icoZap}<span>预热</span></button></div>
<select id="projectSelect" class="inp" aria-label="选择目标项目"></select>
<div id="warmSummary" class="sub sb-warm"></div>
</div>
<div class="st">
<input id="sessionSearch" class="inp sb-search" type="search" placeholder="搜索会话标题或内容..." />
<button type="button" id="btnDrawerNewChat" class="btn pri sm">新对话</button>
<button type="button" id="btnRefreshSessions" class="ib" aria-label="刷新会话">${icoRefresh}</button>
</div>
<div class="fxb sb-shd">
<span>历史与活跃会话</span><span id="sessionStats" class="mono">0 个</span>
</div>
<div id="sessionList" class="ss"></div>
<div id="offlineBox" class="ofs hidden">
<div class="slb"><span>离线待办队列</span><span id="offlineCount" class="bd warn">0</span></div>
<div id="offlineList" class="col"></div>
</div>
<details id="deviceMgmtDetails" class="ssec">
<summary class="slb sb-sum"><span>设备配对与授权管理</span><span id="devCount" class="mono">0</span></summary>
<div class="col sb-devb">
<div class="fx fw">
<button type="button" id="btnGenPairCode" class="btn pri sm f1">生成 6 位配对码</button>
<button type="button" id="btnRefreshDevices" class="btn sm">刷新列表</button>
</div>
<div id="drawerPairTicket" class="pbox hidden"></div>
<div id="pendingPairsBox" class="col"></div>
<div id="deviceList" class="col sb-devl"></div>
</div>
</details>
</aside>
<div class="stage">
<header class="top">
<div class="top-l fx f1">
<button type="button" id="btnDrawer" class="ib auth-hide" aria-label="打开或折叠会话与节点侧栏" aria-expanded="false">
${icoMenu}
<span id="drawerBadgeDot" class="sd hidden"></span>
</button>
<button type="button" id="brandBtn" class="bb" title="切换机器与会话">
${renderEquaxisMarkSvg({ id: "topLogo", size: 22 })}
<span class="bb-txt">
<span id="topNodeName" class="bn trunc">Equaxis PA</span>
<span class="bb-meta auth-hide"><span id="connDot" class="dot"></span><span id="connText" class="ct">未连接</span><span id="transportPill" class="tr-b">中继</span></span>
</span>
</button>
<button type="button" id="projPill" class="pp auth-hide" title="切换目标项目">${icoFolder}<span id="projLabel" class="trunc">默认目录</span></button>
</div>
<div class="tbr">
<button type="button" id="btnDiff" class="tbtn auth-hide" aria-label="变更审查">
${icoBranch}
<span class="lbl">变更</span><span id="diffBadge" class="bd acc hidden">0</span>
</button>
<button type="button" id="btnNewChat" class="tbtn auth-hide" aria-label="新对话">
${icoPlus}
<span class="lbl">新对话</span>
</button>
<button type="button" id="btnTheme" class="ib" aria-label="切换界面主题">
<svg id="themeIcon" class="ico" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"></svg>
</button>
<button type="button" id="btnLogout" class="ib hidden" aria-label="连接与配对设置">
${icoKey}
</button>
</div>
</header>
<main id="authView" class="aw hidden">
<div class="acrd">
<div class="auth-hd fx"><span id="authLogo"></span><div class="f1"><div class="at">连接 Equaxis 远控工作台</div><div id="relayOriginHint" class="sub"></div></div></div>
<div id="pairPendingCard" class="pbox hidden">
<div class="sm-b auth-pt">请在已授权电脑确认本次接入</div>
<div class="sub">核对无误后点击「批准接入」，下方 4 位核对码应与电脑弹窗一致：</div>
<div id="pairVerifyCode" class="pcode">----</div>
<div id="pairPendingSub" class="sub">正在等待批准...</div>
<button type="button" id="pairCancelBtn" class="btn sm">取消配对</button>
</div>
<div id="pairCodeSection" class="col auth-sec">
<div class="sub">输入电脑“远控设置”中的 6 位配对码（5 分钟有效），或扫桌面二维码免填自动接入。</div>
<input id="pairCodeInput" class="inp mono auth-pinp" type="text" inputmode="numeric" maxlength="6" placeholder="输入 6 位数字配对码" autocomplete="one-time-code" />
<input id="deviceNameInput" class="inp" type="text" placeholder="本机别名（如：我的手机，可选）" autocomplete="off" />
<button type="button" id="btnPairCode" class="btn pri">使用 6 位配对码接入</button>
</div>
<details id="advAuthDetails" class="adv">
<summary>高级：自定义 Relay 地址与手工 PA Token</summary>
<div class="col auth-advb">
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
<div class="pb-in">
<span>只读规划模式 · 仅探索与生成计划，不修改文件</span>
<button type="button" id="btnExitPlan" class="btn sm">退出 Plan</button>
</div>
</div>
<div id="threadScroll" class="tsc">
<div class="tsc-in">
<div id="welcomeView" class="wl">
<span id="welcomeLogo"></span>
<h1 id="welcomeTitle">Equaxis 移动工作台</h1>
<div id="welcomeStatus" class="sub">等待接入 Equaxis 设备...</div>
<div class="chs">
<button type="button" class="ch" data-prompt="请检查当前项目 git status 与最近改动，给出简洁风险摘要。"><span class="ch-ic">${icoBranch}</span><span class="ch-body"><span class="ch-t">查变更</span><span class="ch-d">查看 git status 与近期改动风险</span></span></button>
<button type="button" class="ch" data-prompt="请运行本项目的测试与检查命令并精简汇报结果。"><span class="ch-ic">${icoCheckCard}</span><span class="ch-body"><span class="ch-t">跑测试</span><span class="ch-d">执行检查与单测并汇总结果</span></span></button>
<button type="button" class="ch" data-prompt="请排查最近报错原因，在最小范围内修复并验证通过。"><span class="ch-ic">${icoWrench}</span><span class="ch-body"><span class="ch-t">修报错</span><span class="ch-d">定位故障根因并做最小化修复</span></span></button>
<button type="button" class="ch" data-prompt="总结当前工程最新进展与待办事项。"><span class="ch-ic">${icoSummary}</span><span class="ch-body"><span class="ch-t">汇报进展</span><span class="ch-d">梳理工程最新状态与后续待办</span></span></button>
</div>
<button type="button" id="btnOpenSessions" class="btn sm hidden">浏览历史会话</button>
</div>
<div id="loadOlderWrap" class="low hidden">
<button type="button" id="btnLoadOlder" class="btn sm">加载更早消息</button>
</div>
<div id="messagesList" class="ml col"></div>
</div>
</div>
<button type="button" id="jumpBottomBtn" class="jb hidden" aria-label="跳到底部">${icoArrowDown}<span>跳到底部</span></button>
</section>
<form id="composer" class="cwrap hidden">
<div id="compCard" class="cc">
<div class="c-main">
<textarea id="promptBox" class="cta" rows="1" placeholder="向当前节点派发任务或提问..."></textarea>
<div class="c-acts">
<button type="button" id="btnMic" class="ib hidden" aria-label="语音输入">${icoMic}</button>
<button type="button" id="btnAbort" class="btn dn sm hidden" aria-label="紧急中止">${icoStop}<span>停止</span></button>
<button type="submit" id="btnSend" class="btn pri sm">${icoSend}<span>发送</span></button>
</div>
</div>
<div class="cbar">
<div class="fx fw c-ctrls">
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
<button type="button" id="warmPill" class="wp" title="点击预热当前项目">${icoZap}<span>预热</span></button>
</div>
</div>
</form>
</div>
<aside id="diffDrawer" class="ddr" aria-label="代码变更审查">
<div class="hd">
<div class="dt"><span>变更审查 (Diff)</span></div>
<div class="fx"><button type="button" id="btnRefreshDiff" class="btn sm">${icoRefreshSm}<span>刷新</span></button><button type="button" id="btnCloseDiff" class="ib" aria-label="关闭变更审查">${icoClose}</button></div>
</div>
<div class="dm"><span id="diffBranch" class="mono sm-b">-</span><span id="diffStats"></span></div>
<div class="db"><div id="diffFiles" class="df"></div><div id="diffPatch" class="dp"></div></div>
</aside>
<div id="backdrop" class="bk"></div>
<div id="toast" class="tst hidden" role="status" aria-live="polite"></div>
</div>`.replace(/\n/g, "");

  return `<!doctype html><html lang="zh-CN" data-theme="obsidian"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover" /><meta name="theme-color" content="#15181D" /><meta name="apple-mobile-web-app-capable" content="yes" /><link rel="manifest" href="/manifest.webmanifest" /><title>Equaxis PA</title>${headAssets}</head><body>${body}${scriptBlock}</body></html>`;
}
