/**
 * 构建与 Equaxis Desktop 视觉体系严格对齐的跨端 PWA 样式表（零外链、三主题闭环）。
 * 主题令牌完全对齐 `desktop/src/renderer/styles/globals.css`：
 * - `obsidian`（暮墨温玉，默认暗色）
 * - `celadon`（汝窑瓷青，亮色）
 * - `atelier`（宣纸墨石，暖白）
 * - 双圆角规范：控件 6px (`--r-ctrl`)、卡片容器 10px (`--r-card`)、胶囊 9999px (`--r-pill`)
 */
export function buildPaPwaStyles() {
  const css = `
:root,[data-theme="dark"],[data-theme="obsidian"]{
  color-scheme:dark;
  --bg-canvas:#191B20;--bg-sidebar:#121419;--bg-chrome:#15181D;--bg-surface:#22252B;--bg-elevated:#2D3038;--bg-input:#16181D;
  --bg-hover:rgba(238,235,228,0.06);--bg-active:rgba(125,207,182,0.14);--glass-bg:rgba(28,32,44,0.86);--backdrop-bg:rgba(8,11,18,0.56);
  --border-subtle:rgba(233,237,245,0.12);--border-strong:rgba(233,237,245,0.23);--border-focus:rgba(125,207,182,0.56);
  --specular-top:inset 0 1px 0 0 rgba(255,250,240,0.075);
  --text-primary:#F1F3F6;--text-strong:#FFFFFF;--text-prose:#DEDCD5;--text-secondary:#D1D6DF;--text-muted:#ADB5C3;
  --accent-primary:#7DCFB6;--accent-hover:#96DBC6;--accent-ink:#101A17;--accent-soft:rgba(125,207,182,0.14);--signal-dot:#E87D7B;
  --mark-arch-primary:#ECE9E2;--mark-arch-secondary:#9EA8BB;--mark-dot-muted:#707C92;--mark-accent:#5CD6A8;
  --status-ok:#5CD6A8;--status-ok-soft:rgba(92,214,168,0.13);
  --status-warn:#E8B86D;--status-warn-soft:rgba(232,184,109,0.13);
  --status-danger:#F5989B;--status-danger-soft:rgba(245,152,155,0.13);
  --diff-add-bg:rgba(92,214,168,0.12);--diff-add-gutter:rgba(92,214,168,0.20);--diff-add-text:#86E6C3;
  --diff-del-bg:rgba(238,132,136,0.13);--diff-del-gutter:rgba(238,132,136,0.22);--diff-del-text:#F9B2B5;
  --scrollbar-thumb:rgba(177,184,199,0.24);--scrollbar-thumb-hover:rgba(177,184,199,0.42);
  --shadow-popover:0 18px 46px -10px rgba(8,11,18,0.62),0 0 0 1px rgba(235,232,224,0.12),inset 0 1px 0 0 rgba(255,250,240,0.08);
  --shadow-mini-pane:0 10px 26px -8px rgba(8,11,18,0.50),0 2px 8px -2px rgba(8,11,18,0.34),inset 0 1px 0 0 rgba(255,250,240,0.06);
  --shadow-mini-pane-active:0 16px 36px -10px rgba(8,11,18,0.62),0 0 0 1px rgba(125,207,182,0.26);
  --auth-bg:radial-gradient(ellipse 72% 52% at 50% 16%,rgba(125,207,182,0.11),transparent 72%),radial-gradient(ellipse 46% 42% at 84% 86%,rgba(92,214,168,0.065),transparent 74%);
}
[data-theme="light"],[data-theme="celadon"]{
  color-scheme:light;
  --bg-canvas:#FBFCFD;--bg-sidebar:#F5F6F8;--bg-chrome:#F5F6F8;--bg-surface:#FFFFFF;--bg-elevated:#FFFFFF;--bg-input:#FFFFFF;
  --bg-hover:rgba(22,34,46,0.045);--bg-active:rgba(46,100,133,0.095);--glass-bg:rgba(248,251,253,0.88);--backdrop-bg:rgba(15,23,34,0.34);
  --border-subtle:rgba(21,26,33,0.115);--border-strong:rgba(21,26,33,0.22);--border-focus:rgba(46,100,133,0.55);
  --specular-top:inset 0 1px 0 0 rgba(255,255,255,0.92);
  --text-primary:#151A21;--text-strong:#0B1520;--text-prose:#1E2D3B;--text-secondary:#35404E;--text-muted:#596477;
  --accent-primary:#2E6485;--accent-hover:#24526E;--accent-ink:#F8FBFC;--accent-soft:rgba(46,100,133,0.095);--signal-dot:#C44536;
  --mark-arch-primary:#111317;--mark-arch-secondary:#3A4250;--mark-dot-muted:#8A93A2;--mark-accent:#10B981;
  --status-ok:#1E6650;--status-ok-soft:rgba(30,102,80,0.09);
  --status-warn:#875309;--status-warn-soft:rgba(135,83,9,0.09);
  --status-danger:#A42E21;--status-danger-soft:rgba(164,46,33,0.09);
  --diff-add-bg:rgba(43,122,98,0.09);--diff-add-gutter:rgba(43,122,98,0.16);--diff-add-text:#226651;
  --diff-del-bg:rgba(196,69,54,0.09);--diff-del-gutter:rgba(196,69,54,0.16);--diff-del-text:#9E2E21;
  --scrollbar-thumb:rgba(22,34,46,0.16);--scrollbar-thumb-hover:rgba(22,34,46,0.30);
  --shadow-popover:0 20px 50px -12px rgba(18,32,46,0.20),0 0 0 1px rgba(22,34,46,0.10);
  --shadow-mini-pane:0 8px 22px -10px rgba(18,32,46,0.16),0 2px 6px -2px rgba(18,32,46,0.08);
  --shadow-mini-pane-active:0 14px 30px -12px rgba(18,32,46,0.22),0 0 0 1px rgba(46,100,133,0.22);
  --auth-bg:radial-gradient(ellipse 72% 52% at 50% 16%,rgba(46,100,133,0.09),transparent 72%),radial-gradient(ellipse 46% 42% at 84% 86%,rgba(16,185,129,0.055),transparent 74%);
}
[data-theme="atelier"]{
  color-scheme:light;
  --bg-canvas:#F7F5EF;--bg-sidebar:#EFECE4;--bg-chrome:#EFECE4;--bg-surface:#FCFBF8;--bg-elevated:#FFFFFF;--bg-input:#FCFBF8;
  --bg-hover:rgba(27,25,22,0.045);--bg-active:rgba(168,65,29,0.09);--glass-bg:rgba(252,251,248,0.88);--backdrop-bg:rgba(28,24,18,0.34);
  --border-subtle:rgba(28,24,18,0.085);--border-strong:rgba(28,24,18,0.16);--border-focus:rgba(168,65,29,0.55);
  --specular-top:inset 0 1px 0 0 rgba(255,255,255,0.85);
  --text-primary:#1B1916;--text-strong:#0F0D0B;--text-prose:#26221E;--text-secondary:#5E574D;--text-muted:#675F55;
  --accent-primary:#A8411D;--accent-hover:#913617;--accent-ink:#FCFBF8;--accent-soft:rgba(168,65,29,0.09);--signal-dot:#A8411D;
  --mark-arch-primary:#111317;--mark-arch-secondary:#3A4250;--mark-dot-muted:#8A93A2;--mark-accent:#10B981;
  --status-ok:#1D6848;--status-ok-soft:rgba(29,104,72,0.09);
  --status-warn:#864F05;--status-warn-soft:rgba(134,79,5,0.09);
  --status-danger:#A6321B;--status-danger-soft:rgba(166,50,27,0.09);
  --diff-add-bg:rgba(46,125,91,0.09);--diff-add-gutter:rgba(46,125,91,0.16);--diff-add-text:#226045;
  --diff-del-bg:rgba(185,66,39,0.09);--diff-del-gutter:rgba(185,66,39,0.16);--diff-del-text:#9E341D;
  --scrollbar-thumb:rgba(28,24,18,0.18);--scrollbar-thumb-hover:rgba(28,24,18,0.34);
  --shadow-popover:0 20px 50px -12px rgba(32,26,16,0.22),0 0 0 1px rgba(28,24,18,0.10);
  --shadow-mini-pane:0 8px 22px -10px rgba(32,26,16,0.16),0 2px 6px -2px rgba(32,26,16,0.08);
  --shadow-mini-pane-active:0 14px 30px -12px rgba(32,26,16,0.22),0 0 0 1px rgba(168,65,29,0.24);
  --auth-bg:radial-gradient(ellipse 72% 52% at 50% 16%,rgba(168,65,29,0.095),transparent 72%),radial-gradient(ellipse 46% 42% at 84% 86%,rgba(168,65,29,0.055),transparent 74%);
}
:root{
  --r-ctrl:6px;--r-card:10px;--r-pill:9999px;--ease-out-quint:cubic-bezier(0.22,1,0.36,1);
  --font-ui:"Recursive Variable","PingFang SC","Microsoft YaHei UI","Microsoft YaHei","Noto Sans CJK SC",-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,system-ui,sans-serif;
  --font-code:"Maple Mono","Maple Mono NF CN","LXGW WenKai Screen",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:var(--bg-canvas);color:var(--text-primary);font:14px/1.55 var(--font-ui);font-feature-settings:"kern" 1,"liga" 1;overscroll-behavior:none;transition:background-color 200ms ease,color 160ms ease}
button,input,select,textarea{font:inherit;color:inherit;outline:none}
button{cursor:pointer}
select option{background:var(--bg-surface);color:var(--text-primary)}
::-webkit-scrollbar{width:6px;height:6px}
::-webkit-scrollbar-track{background:transparent}
::-webkit-scrollbar-thumb{background:var(--scrollbar-thumb);border-radius:9999px}
::-webkit-scrollbar-thumb:hover{background:var(--scrollbar-thumb-hover)}

.hidden{display:none!important}
.mono{font-family:var(--font-code);font-variant-numeric:tabular-nums}
.trunc{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.fx,.fxb{display:flex;align-items:center;gap:6px;min-width:0}
.fxb{justify-content:space-between}
.f1{flex:1;min-width:0}
.fw{flex-wrap:wrap}
.col{display:flex;flex-direction:column;gap:6px;min-width:0}
.sub{font-size:12px;color:var(--text-muted);line-height:1.45;word-break:break-word}
.xs{font-size:11px;flex-shrink:0}
.sm-b{font-size:12.5px;font-weight:600}
.ico{display:block;flex-shrink:0;pointer-events:none}
.sd,.dot{pointer-events:none}

@keyframes eqB{0%,100%{opacity:.96;transform:scale(1)}50%{opacity:.56;transform:scale(.975)}}
@keyframes eqO{0%,100%{opacity:.55;transform:scale(.84)}50%{opacity:1;transform:scale(1.16)}}
@keyframes eqA{0%,100%{opacity:.72;transform:scale(.95)}50%{opacity:1;transform:translate3d(.6px,-.6px,0) scale(1.06);filter:drop-shadow(0 0 4px var(--mark-accent))}}
@keyframes eqP{0%,100%{opacity:1}50%{opacity:.4}}
.eq-mark-thinking .eq-mark-arch-left,.eq-mark-thinking .eq-mark-arch-right,.eq-mark-thinking .eq-mark-dot-left,.eq-mark-thinking .eq-mark-dot-right,.eq-mark-thinking .eq-mark-anchor{transform-box:fill-box;transform-origin:center}
.eq-mark-thinking .eq-mark-arch-left{animation:eqB 2.6s ease-in-out infinite}
.eq-mark-thinking .eq-mark-arch-right{animation:eqB 2.6s ease-in-out .55s infinite}
.eq-mark-thinking .eq-mark-dot-left{animation:eqO 1.9s ease-in-out infinite}
.eq-mark-thinking .eq-mark-dot-right{animation:eqO 1.9s ease-in-out .95s infinite}
.eq-mark-thinking .eq-mark-anchor{animation:eqA 2.1s ease-in-out infinite}
.pulse{animation:eqP 1.5s ease-in-out infinite}
@media(prefers-reduced-motion:reduce){.eq-mark-thinking *,.pulse{animation:none!important}*{transition-duration:.01ms!important;scroll-behavior:auto!important}}

.app{display:flex;flex-direction:row;width:100%;height:100dvh;position:relative;overflow:hidden;background:var(--bg-canvas)}
.app.is-auth .auth-hide,.app.is-auth #sidebarDrawer,.app.is-auth #diffDrawer,.app.is-auth #backdrop{display:none!important}
.app.is-auth #brandBtn{cursor:default;pointer-events:none}
.stage{flex:1 1 0%;min-width:0;min-height:0;height:100%;display:flex;flex-direction:column;position:relative;overflow:hidden;background:var(--bg-canvas)}

.top,.hd{display:flex;align-items:center;justify-content:space-between;gap:8px;background:var(--bg-chrome);border-bottom:1px solid var(--border-subtle);flex-shrink:0}
.top{min-height:50px;padding:calc(7px + env(safe-area-inset-top)) 14px 7px;z-index:20}
.hd{min-height:50px;padding:10px 14px}
.top-l{min-width:0;gap:6px;overflow:hidden}
.tbr{display:flex;align-items:center;gap:6px;flex-shrink:0}
.ib,.bb,.sm-n,.fb,.tb,.mc{border:0;background:transparent}
.ib{position:relative;display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;color:var(--text-secondary);padding:0;flex-shrink:0;transition:background-color 140ms ease,color 140ms ease,transform 120ms ease}
.ib:hover,.bb:hover,.si:hover,.fb:hover,.tb:hover,.mc:hover,.dr:hover{background:var(--bg-hover);color:var(--text-primary)}
.ib:focus-visible,.btn:focus-visible,.tbtn:focus-visible,.pp:focus-visible,.ch:focus-visible,.nr:focus-visible,.sm-n:focus-visible,.ko:focus-visible,.dr:focus-visible,.thm-b:focus-visible{box-shadow:0 0 0 2px var(--border-focus)}
.ib:active,.btn:active,.tbtn:active,.ch:active{transform:scale(.97)}
.sd{position:absolute;top:5px;right:5px;width:7px;height:7px;background:var(--signal-dot);box-shadow:0 0 0 2px var(--bg-chrome)}

.bb{display:flex;align-items:center;gap:8px;min-width:0;flex:0 1 auto;padding:4px 6px;text-align:left;overflow:hidden;transition:background-color 140ms ease}
.bb-txt{display:flex;align-items:center;gap:8px;min-width:0;overflow:hidden}
.bn{font-size:14px;font-weight:600;color:var(--text-strong);letter-spacing:-0.01em}
.bb-meta{display:inline-flex;align-items:center;gap:5px;font-size:11px;color:var(--text-muted);min-width:0;flex-shrink:0}
.dot{width:7px;height:7px;background:var(--text-muted);display:inline-block;flex-shrink:0}
.dot.ok{background:var(--status-ok);box-shadow:0 0 6px var(--status-ok)}.dot.warn{background:var(--status-warn)}.dot.err{background:var(--status-danger)}

.pp,.tbtn,.wp,.btn,.inp,.sp,.nr,.oq,.ch{border:1px solid var(--border-subtle)}
.pp,.tbtn,.wp,.ch,.acrd,.ac,.kc,.tc,.kd,.nr,.oq,.sp,.dm{background:var(--bg-surface)}
.pp,.wp,.bd,.jb,.tst,.sd,.dot,.tr-b{border-radius:var(--r-pill)}
.tbtn,.btn,.inp,.sp,.ib,.nr,.oq,.si,.sm-n,.asum,.ko,.dr,.cb,.fb,.mc,.bb,.thm-b,.dv-i,.adv{border-radius:var(--r-ctrl)}
.acrd,.ac,.kc,.tc,.cw,.kd,.mu,.cc,.ch,.kf,.pbox,.md-tw{border-radius:var(--r-card)}

.pp,.tbtn,.wp{display:inline-flex;align-items:center;gap:5px;color:var(--text-secondary);font-size:12px;transition:border-color 140ms ease,background-color 140ms ease,color 140ms ease}
.pp,.wp{padding:3px 9px}
.pp{max-width:170px;min-width:0;height:28px;flex:0 1 auto;box-shadow:var(--specular-top)}
.tbtn{height:30px;padding:0 10px;font-weight:500;white-space:nowrap;box-shadow:var(--specular-top)}
.pp:hover,.tbtn:hover,.btn:hover,.nr:hover,.cb:hover,.wp:hover{border-color:var(--border-strong);color:var(--text-primary)}
.tbtn.hdif,.nr.act,.ko:hover,.ko.rec,.dr.act,.inp:focus,.ch:hover{border-color:var(--border-focus)}
.tbtn.hdif{color:var(--accent-primary);background:var(--accent-soft)}
.tr-b{padding:1px 6px;border:1px solid var(--border-subtle);font-size:10px;color:var(--text-muted);background:var(--bg-surface);white-space:nowrap}
.tr-b.is-direct{color:var(--status-ok);border-color:var(--status-ok);background:var(--status-ok-soft)}

.btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;background:var(--bg-elevated);color:var(--text-primary);padding:6px 12px;font-size:12.5px;font-weight:500;white-space:nowrap;box-shadow:var(--specular-top);transition:background-color 140ms ease,border-color 140ms ease,color 140ms ease,transform 120ms ease}
.btn:disabled{opacity:.45;cursor:not-allowed}
.btn.pri{background:var(--accent-primary);color:var(--accent-ink);border-color:transparent;font-weight:600;box-shadow:none}.btn.pri:hover{background:var(--accent-hover);color:var(--accent-ink);border-color:transparent}
.btn.ok{background:var(--status-ok-soft);color:var(--status-ok);border-color:var(--status-ok)}
.btn.acc{background:var(--accent-soft);color:var(--accent-primary);border-color:var(--border-focus)}
.btn.dn{background:var(--status-danger-soft);color:var(--status-danger);border-color:var(--status-danger)}
.btn.sm{padding:4px 9px;font-size:11.5px}

.bd{display:inline-flex;align-items:center;gap:3px;padding:1px 7px;font-size:10.5px;font-weight:600;background:var(--bg-elevated);color:var(--text-secondary);white-space:nowrap}
.bd.ok,.wp.ok{background:var(--status-ok-soft);color:var(--status-ok)}.bd.warn,.wp.warn{background:var(--status-warn-soft);color:var(--status-warn)}.bd.dn{background:var(--status-danger-soft);color:var(--status-danger)}.bd.acc,.ko.rec{background:var(--accent-soft);color:var(--accent-primary)}
.wp{font-size:11.5px;white-space:nowrap;height:28px}.wp.ok{border-color:var(--status-ok)}.wp.warn{border-color:var(--status-warn)}

.inp{width:100%;background:var(--bg-input);color:var(--text-primary);padding:8px 10px;font-size:13px;transition:border-color 140ms ease,box-shadow 140ms ease}
.inp:focus{box-shadow:0 0 0 2px var(--accent-soft)}

.aw{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;padding:24px 16px;overflow-y:auto;background-image:var(--auth-bg)}
.acrd{width:100%;max-width:440px;border:1px solid var(--border-strong);box-shadow:var(--shadow-popover);padding:26px 24px;display:flex;flex-direction:column;gap:16px}
.auth-hd{gap:12px}
#authLogo{width:48px;height:48px;border-radius:var(--r-card);background:var(--bg-chrome);border:1px solid var(--border-subtle);box-shadow:var(--specular-top);display:inline-flex;align-items:center;justify-content:center;flex-shrink:0}
.at{font-size:18px;font-weight:600;color:var(--text-strong);letter-spacing:-0.015em}
.auth-sec{gap:10px}.auth-pt{color:var(--text-strong);font-size:13.5px}
.auth-pinp{text-align:center;font-size:22px;font-weight:700;letter-spacing:8px;padding:12px 14px;border-color:var(--border-strong)}
.auth-pinp::placeholder{font-size:13.5px;font-weight:400;letter-spacing:normal;color:var(--text-muted)}
#btnPairCode{width:100%;min-height:40px;font-size:14px}
.auth-advb{margin-top:10px;gap:8px}.adv{border:1px solid var(--border-subtle);padding:9px 11px;background:var(--bg-chrome)}.adv summary{cursor:pointer;font-size:12px;color:var(--text-muted);user-select:none}
.pbox{border:1px solid var(--border-focus);background:var(--accent-soft);padding:16px 14px;display:flex;flex-direction:column;gap:9px;align-items:center;text-align:center;box-shadow:var(--specular-top)}
.pcode{font:700 28px/1.2 var(--font-code);letter-spacing:6px;color:var(--text-strong);padding:6px 14px;border-radius:var(--r-ctrl);background:var(--bg-surface);border:1px solid var(--border-subtle)}
#sidebarDrawer .pcode{font-size:21px;letter-spacing:4px;padding:5px 10px}

.bk{position:fixed;inset:0;background:var(--backdrop-bg);backdrop-filter:blur(5px);-webkit-backdrop-filter:blur(5px);z-index:35;opacity:0;pointer-events:none;transition:opacity 200ms ease}
.bk.open{opacity:1;pointer-events:auto}
.dlf,.ddr{position:fixed;top:0;bottom:0;z-index:40;display:flex;flex-direction:column;padding-top:env(safe-area-inset-top);padding-bottom:env(safe-area-inset-bottom);transition:transform 240ms var(--ease-out-quint)}
.dlf{left:0;width:min(88vw,332px);background:var(--bg-sidebar);border-right:1px solid var(--border-subtle);transform:translateX(-102%);overflow-y:auto}
.dlf .hd{position:sticky;top:0;z-index:2;background:var(--bg-sidebar)}
.ddr{right:0;width:min(100vw,560px);background:var(--bg-canvas);border-left:1px solid var(--border-subtle);transform:translateX(102%)}
.dlf.open,.ddr.open{transform:translateX(0);box-shadow:var(--shadow-popover)}

.dt{font-size:13.5px;font-weight:600;color:var(--text-strong);display:flex;align-items:center;gap:7px}
.ssec{padding:9px 12px;border-bottom:1px solid var(--border-subtle);display:flex;flex-direction:column;gap:6px;flex-shrink:0}
.slb{display:flex;align-items:center;justify-content:space-between;font-size:11px;font-weight:600;color:var(--text-muted)}
.thm-g{display:grid;grid-template-columns:repeat(3,1fr);gap:6px}
.thm-b{display:inline-flex;align-items:center;justify-content:center;gap:5px;padding:5px 8px;border:1px solid var(--border-subtle);background:var(--bg-surface);color:var(--text-secondary);font-size:12px;transition:border-color 140ms ease,background-color 140ms ease,color 140ms ease}
.thm-b:hover{border-color:var(--border-strong);color:var(--text-primary)}
.thm-b.act{border-color:var(--border-focus);background:var(--bg-active);color:var(--text-strong);font-weight:600;box-shadow:var(--specular-top)}
.sb-rtc{width:100%;font-size:11.5px}

.fl{display:flex;flex-direction:column;gap:5px;max-height:134px;overflow-y:auto}
.nr,.oq{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;text-align:left;padding:7px 9px}
.nr-b{display:flex;flex-direction:column;gap:1px;min-width:0;text-align:left}.nr-sub{font-size:10.5px}
.nr.act{background:var(--bg-active);border-color:var(--border-focus);box-shadow:var(--specular-top)}.nr.off{opacity:.66}
.sb-warm{font-size:11px}
.st{display:flex;gap:6px;align-items:center;padding:8px 12px;border-bottom:1px solid var(--border-subtle);flex-shrink:0}
.sb-search{padding:6px 9px;font-size:12.5px}
.sb-shd{padding:7px 12px 3px;font-size:11px;font-weight:600;color:var(--text-muted);flex-shrink:0}
.ss{flex:1 0 auto;min-height:170px;max-height:44dvh;overflow-y:auto;padding:4px 8px 8px;display:flex;flex-direction:column;gap:3px}
.si{position:relative;display:flex;align-items:center;justify-content:space-between;gap:4px;padding:0;border:1px solid transparent;width:100%;transition:background-color 140ms ease,border-color 140ms ease}
.si.act{background:var(--bg-active);border-color:rgba(125,207,182,0.16)}
[data-theme="celadon"] .si.act,[data-theme="light"] .si.act{border-color:rgba(46,100,133,0.18)}
[data-theme="atelier"] .si.act{border-color:rgba(168,65,29,0.18)}
.si.act::before{content:"";position:absolute;left:3px;top:7px;bottom:7px;width:2.5px;border-radius:9999px;background:var(--accent-primary);pointer-events:none}
.sm-n{flex:1;min-width:0;width:100%;display:flex;flex-direction:column;align-items:stretch;gap:2px;padding:8px 10px 8px 12px;text-align:left;color:var(--text-primary)}
.sm-pv{font-size:11.5px;color:var(--text-muted)}.sm-m{display:flex;align-items:center;flex-wrap:wrap;gap:5px;margin-top:2px;font-size:10.5px;color:var(--text-muted)}
.si-stop{margin-right:7px;flex-shrink:0}.sb-empty{padding:14px 6px;text-align:center}
.ofs{max-height:165px;overflow-y:auto;border-top:1px solid var(--border-subtle);padding:9px 12px;background:var(--bg-chrome);display:flex;flex-direction:column;gap:6px;flex-shrink:0}
.oq-b,.oq-act{min-width:0}.oq-act{flex-shrink:0}
.sb-sum{cursor:pointer;user-select:none;list-style:none}.sb-devb{margin-top:8px;gap:7px}.sb-devl{max-height:150px;overflow-y:auto}
.dv-i{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 9px;border:1px solid var(--border-subtle);background:var(--bg-surface)}

.mw{flex:1 1 0%;min-height:0;min-width:0;display:flex;flex-direction:column;position:relative}
.az{flex-shrink:0;max-height:36dvh;overflow-y:auto;padding:10px 14px;background:var(--bg-chrome);border-bottom:1px solid var(--border-strong);box-shadow:0 6px 18px -10px rgba(0,0,0,0.25);z-index:10}
.az-in{max-width:820px;margin:0 auto;width:100%;display:flex;flex-direction:column;gap:8px}
.ac,.kc{padding:10px 12px;display:flex;flex-direction:column;gap:7px;border:1px solid var(--border-strong);box-shadow:var(--shadow-mini-pane)}
.ac{border-left:3px solid var(--status-warn)}.kc{border-color:var(--border-focus);border-left:3px solid var(--accent-primary)}
.ac-hd,.kc-hd,.kc-form,.ac-act{gap:6px}
.kc-q{color:var(--text-strong);font-size:13px;line-height:1.45}.kc-opts{gap:5px}.kc-inp{padding:6px 9px;font-size:12.5px}.ac-rsn{font-size:12px}
.asum{font-family:var(--font-code);font-size:11.5px;color:var(--text-secondary);background:var(--bg-input);border:1px solid var(--border-subtle);padding:6px 8px;word-break:break-word;overflow-wrap:anywhere;max-height:72px;overflow-y:auto}
.ko{display:flex;align-items:flex-start;gap:8px;width:100%;text-align:left;padding:7px 10px;border:1px solid var(--border-subtle);background:var(--bg-canvas);color:var(--text-primary);transition:border-color 140ms ease,background-color 140ms ease}
.ko:hover{background:var(--bg-hover)}
.ko-b{display:flex;flex-direction:column;gap:2px;min-width:0;text-align:left}.ko-t{display:flex;align-items:center;gap:6px;flex-wrap:wrap;color:var(--text-strong)}.ko-d{display:block;font-size:11.5px}
.kn{width:18px;height:18px;border-radius:4px;border:1px solid var(--border-strong);display:inline-flex;align-items:center;justify-content:center;font:10.5px var(--font-code);color:var(--text-muted);flex-shrink:0;margin-top:1px}
.pb{flex-shrink:0;padding:7px 14px;background:var(--status-warn-soft);border-bottom:1px solid var(--border-subtle);font-size:12px;color:var(--status-warn)}
.pb-in{max-width:820px;margin:0 auto;width:100%;display:flex;align-items:center;justify-content:space-between;gap:10px}

.tsc{flex:1 1 0%;min-height:0;min-width:0;overflow-y:auto;overflow-x:hidden;padding:18px 16px 26px;position:relative}
.tsc-in{width:100%;max-width:820px;min-width:0;min-height:100%;margin:0 auto;display:flex;flex-direction:column;gap:16px}
.wl{margin:auto 0;width:100%;display:flex;flex-direction:column;align-items:center;text-align:center;gap:14px;padding:24px 8px}
.wl h1{margin:0;font-size:21px;font-weight:600;color:var(--text-strong);letter-spacing:-0.02em}
.chs{width:100%;max-width:580px;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:4px}
.ch{display:flex;align-items:flex-start;gap:10px;text-align:left;padding:12px 13px;color:var(--text-secondary);box-shadow:var(--specular-top);transition:border-color 150ms ease,background-color 150ms ease,transform 140ms ease,box-shadow 150ms ease}
.ch:hover{background:var(--bg-elevated);transform:translateY(-1px);box-shadow:var(--shadow-mini-pane)}
.ch-ic{width:28px;height:28px;border-radius:var(--r-ctrl);background:var(--accent-soft);color:var(--accent-primary);display:inline-flex;align-items:center;justify-content:center;flex-shrink:0}
.ch-body{display:flex;flex-direction:column;gap:2px;min-width:0;text-align:left}.ch-t{display:block;font-size:13px;font-weight:600;color:var(--text-strong);line-height:1.3}.ch-d{display:block;font-size:11.5px;color:var(--text-muted);line-height:1.4}
.low{display:flex;justify-content:center;padding:2px 0}.ml{gap:16px;min-width:0}

.mu-w{align-items:flex-end;gap:4px}
.mu{align-self:flex-end;max-width:min(85%,640px);background:var(--bg-surface);border:1px solid var(--border-subtle);box-shadow:var(--specular-top);padding:10px 14px;font-size:14.5px;line-height:1.65;white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere}
.ob-st{display:inline-flex;align-items:center;gap:5px;font-size:11px;color:var(--text-muted)}
.ms{align-self:stretch;border-left:3px solid var(--status-warn);background:var(--status-warn-soft);border-radius:0 var(--r-card) var(--r-card) 0;padding:9px 12px;font-size:12.5px;white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere}
.ms.err{border-left-color:var(--status-danger);background:var(--status-danger-soft)}
.eb{display:flex;align-items:center;justify-content:space-between;gap:8px;border-left:3px solid var(--status-danger);background:var(--status-danger-soft);border-radius:0 var(--r-card) var(--r-card) 0;padding:9px 12px;font-size:12.5px}
.eb-tx{color:var(--status-danger);flex:1;min-width:0;word-break:break-word;overflow-wrap:anywhere}

.ma{display:flex;flex-direction:column;gap:8px;width:100%;min-width:0}
.ma-hd{gap:8px}.mab{display:flex;align-items:center;gap:7px;font-size:12.5px;font-weight:600;flex-wrap:wrap}.ma-who{color:var(--text-strong)}.ma-meta{gap:6px;flex-shrink:0}.ma-ts{font-size:11px}.ma-wait{display:inline-flex;align-items:center;gap:6px;padding:4px 0}
.mc{display:inline-flex;align-items:center;gap:4px;color:var(--text-muted);font-size:11px;padding:2px 7px;transition:background-color 140ms ease,color 140ms ease}
.mc.is-copied,.cb.is-copied{color:var(--status-ok);background:var(--status-ok-soft);border-color:var(--status-ok)}

.kf{border:1px solid var(--border-subtle);background:var(--bg-chrome);overflow:hidden}.kf.is-streaming{border-color:var(--border-focus)}
.fb{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;text-align:left;padding:7px 10px;color:var(--text-secondary);font-size:12px;border-radius:0}
.fb-l{min-width:0;gap:6px}.fb-ic{color:var(--accent-primary)}.fb-t{font-weight:500;color:var(--text-primary);flex-shrink:0}.fb-pv{color:var(--text-muted);font-size:11.5px}.fb-r{gap:5px}
.chev{color:var(--text-muted);transition:transform 180ms var(--ease-out-quint)}.chev.op{transform:rotate(90deg)}
.kb{margin:0;padding:9px 12px;border-top:1px solid var(--border-subtle);background:var(--bg-input);font-size:12.5px;line-height:1.62;color:var(--text-secondary);white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere;max-height:250px;overflow-y:auto}

.tc{border:1px solid var(--border-subtle);box-shadow:var(--specular-top);overflow:hidden}
.tc.is-running{border-color:var(--border-focus)}.tc.is-error{border-color:var(--status-danger)}
.tb{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;text-align:left;padding:8px 10px}
.tb-l{min-width:0;gap:6px}.tb-ic{color:var(--text-muted)}.tn{font-family:var(--font-code);font-size:12px;font-weight:600;color:var(--text-strong);flex-shrink:0}.ta{font-size:11.5px}.tb-r{gap:5px}
.to{margin:0;padding:9px 11px;border-top:1px solid var(--border-subtle);background:var(--bg-input);font:12px/1.55 var(--font-code);color:var(--text-secondary);white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere;max-height:250px;overflow:auto}
.kd{border:1px solid var(--border-subtle);border-left:3px solid var(--accent-primary);display:flex;flex-direction:column;gap:3px;padding:8px 11px;font-size:12px}.kd-q{color:var(--text-strong)}.kd-a{color:var(--accent-primary)}

.md{color:var(--text-prose);font-size:14.5px;line-height:1.72;word-break:break-word;overflow-wrap:anywhere;min-width:0}
.md>*:first-child{margin-top:0}.md>*:last-child{margin-bottom:0}
.md h1,.md h2,.md h3,.md h4{color:var(--text-strong);font-weight:600;margin:1.05em 0 .45em;line-height:1.35;letter-spacing:-0.012em}
.md h1{font-size:1.26em}.md h2{font-size:1.14em}.md h3{font-size:1.04em}.md h4{font-size:.98em}
.md p{margin:.6em 0}.md ul,.md ol{margin:.5em 0;padding-left:1.45em}.md li{margin:.24em 0}
.md blockquote{margin:.65em 0;padding:6px 12px;border-left:2.5px solid var(--accent-primary);background:var(--bg-hover);border-radius:0 var(--r-ctrl) var(--r-ctrl) 0;color:var(--text-secondary)}
.md hr{border:0;border-top:1px solid var(--border-subtle);margin:.85em 0}
.md a{color:var(--accent-primary);text-decoration:underline;text-underline-offset:2px}.md a:hover{color:var(--accent-hover)}
.md code.ic{background:var(--bg-elevated);border:1px solid var(--border-subtle);color:var(--accent-primary);padding:1px 5px;border-radius:4px;font:.87em var(--font-code)}
.md-tw{width:100%;max-width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch;margin:.7em 0;border:1px solid var(--border-subtle);background:var(--bg-surface)}
.md table{width:100%;border-collapse:collapse;margin:0;font-size:13px}
.md th,.md td{border-bottom:1px solid var(--border-subtle);border-right:1px solid var(--border-subtle);padding:7px 11px;text-align:left;vertical-align:top;min-width:84px;word-break:normal;overflow-wrap:break-word}
.md th:last-child,.md td:last-child{border-right:0}.md tbody tr:last-child td{border-bottom:0}
.md th,.md td:first-child{white-space:nowrap}
.md th{background:var(--bg-chrome);font-weight:600;color:var(--text-strong)}.md tbody tr:hover td{background:var(--bg-hover)}
ul.md-tl{list-style:none;padding-left:0;margin:.55em 0;display:flex;flex-direction:column;gap:6px}
li.md-ti{display:flex;align-items:flex-start;gap:8px;margin:0}
.md-chk{width:16px;height:16px;margin-top:4px;border-radius:4px;border:1.5px solid var(--border-strong);background:var(--bg-input);display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;color:var(--accent-ink)}
.md-chk.is-done{background:var(--accent-primary);border-color:var(--accent-primary)}
li.md-ti.is-done .md-tt{color:var(--text-muted);text-decoration:line-through}

.cw{margin:.7em 0;border:1px solid var(--border-subtle);background:var(--bg-input);overflow:hidden;max-width:100%}
.chd{display:flex;align-items:center;justify-content:space-between;padding:6px 10px;background:var(--bg-chrome);border-bottom:1px solid var(--border-subtle);font:11px var(--font-code);color:var(--text-muted)}
.c-lang{text-transform:uppercase;letter-spacing:.04em;font-weight:600}
.cb{display:inline-flex;align-items:center;gap:4px;border:1px solid var(--border-subtle);background:var(--bg-elevated);color:var(--text-secondary);padding:3px 8px;font:11px var(--font-ui)}
.cw pre{margin:0;padding:11px 13px;overflow-x:auto;font:12.5px/1.6 var(--font-code);white-space:pre;max-width:100%}

.jb,.tst{border:1px solid var(--border-strong);background:var(--glass-bg);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);font-size:12px;color:var(--text-strong)}
.jb{position:absolute;bottom:14px;left:50%;transform:translateX(-50%);z-index:15;display:inline-flex;align-items:center;gap:5px;padding:6px 13px;font-weight:500;box-shadow:var(--shadow-mini-pane)}
.tst{position:fixed;top:calc(56px + env(safe-area-inset-top));left:50%;transform:translateX(-50%);z-index:60;padding:7px 15px;font-size:12.5px;font-weight:500;box-shadow:var(--shadow-popover);pointer-events:none;max-width:min(90vw,420px);text-align:center}

.cwrap{flex-shrink:0;padding:6px 14px calc(12px + env(safe-area-inset-bottom));background:var(--bg-canvas);border-top:1px solid var(--border-subtle)}
.cc{width:100%;max-width:820px;margin:0 auto;background:var(--bg-input);border:1px solid var(--border-strong);box-shadow:var(--shadow-mini-pane);padding:9px 11px 8px;display:flex;flex-direction:column;gap:8px;transition:border-color 150ms ease,box-shadow 150ms ease}
.cc:focus-within{border-color:var(--border-focus);box-shadow:var(--shadow-mini-pane-active)}
.cc.zen{border-color:var(--status-danger);box-shadow:0 0 0 1px var(--status-danger-soft),var(--shadow-mini-pane)}
.c-main{display:flex;align-items:flex-end;gap:8px;min-width:0}
.cta{flex:1;min-width:0;min-height:28px;max-height:144px;border:0;background:transparent;padding:4px 2px;resize:none;font:14.5px/1.52 var(--font-ui);color:var(--text-primary)}
.cta::placeholder{color:var(--text-muted)}
.c-acts{display:flex;align-items:center;gap:6px;flex-shrink:0}
#btnMic.is-rec{background:var(--status-danger-soft);color:var(--status-danger);border:1px solid var(--status-danger)}
.cbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding-top:7px;border-top:1px solid var(--border-subtle)}
.c-ctrls{gap:6px;flex:1;min-width:0}.sp{padding:4px 8px;font-size:12px;max-width:185px;min-width:0;height:28px;color:var(--text-secondary)}

.db{flex:1;min-height:0;min-width:0;display:flex;flex-direction:column;overflow:hidden}
.dm{padding:8px 14px;background:var(--bg-chrome);border-bottom:1px solid var(--border-subtle);display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px}
.df{max-height:34%;overflow-y:auto;border-bottom:1px solid var(--border-subtle);padding:6px 8px;background:var(--bg-sidebar);display:flex;flex-direction:column;gap:3px;flex-shrink:0}
.dr{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;min-width:0;text-align:left;padding:6px 9px;border:1px solid transparent;background:transparent;color:var(--text-secondary)}
.dp{flex:1;min-height:0;min-width:0;overflow:auto;background:var(--bg-input);padding:8px 0;font:12px/1.55 var(--font-code)}
.dl{padding:0 12px;white-space:pre;min-width:max-content}
.dl-add{background:var(--diff-add-bg);color:var(--diff-add-text);box-shadow:inset 3px 0 0 var(--diff-add-gutter)}
.dl-del{background:var(--diff-del-bg);color:var(--diff-del-text);box-shadow:inset 3px 0 0 var(--diff-del-gutter)}
.dl-hunk{background:var(--accent-soft);color:var(--accent-primary);padding:4px 12px;margin:4px 0;font-weight:500}
.dl-ctx{color:var(--text-secondary)}

@media(max-width:767px){
  .top{padding:calc(6px + env(safe-area-inset-top)) 8px 6px;gap:6px}
  .top-l,.tbr{gap:4px}
  .ib{width:36px;height:36px}
  .tbtn{min-width:36px;height:36px;padding:0 8px;justify-content:center}
  .tbtn .lbl,.pp .ico{display:none}
  #topLogo{width:20px;height:20px}
  .bb{padding:2px 3px;gap:5px}
  .bb-txt{flex-direction:column;align-items:flex-start;gap:1px;min-width:54px}
  .bn{font-size:13px;line-height:1.22;max-width:100%}
  .bb-meta{font-size:10.5px;line-height:1.15;gap:4px}
  .tr-b{font-size:9.5px;padding:0 5px}
  .pp{height:32px;max-width:80px;padding:2px 7px;font-size:11px}
  .btn{min-height:36px;padding:6px 12px}.btn.sm,.fb,.tb{min-height:36px}.btn.sm{padding:5px 10px}
  .sp{height:36px;font-size:12px;max-width:148px}.wp{height:36px;padding:3px 9px}
  .inp,.sb-search,.kc-inp{font-size:16px}
  .cta{font-size:16px;line-height:1.45}
  .az{padding:8px 10px;max-height:40dvh}.tsc{padding:12px 10px 20px}
  .cwrap{padding:6px 8px calc(10px + env(safe-area-inset-bottom))}.cc{padding:8px 9px 7px}
  .mu{max-width:90%;font-size:15px}.md{font-size:15px}
  .chs{grid-template-columns:1fr;gap:8px}.ddr{width:100vw}
}
@media(max-width:400px){
  .pp{max-width:74px;padding:2px 6px}
  .tr-b{display:none}
}
@media(max-width:375px){
  .pp{max-width:58px}
}
@media(min-width:768px) and (max-width:1023px){
  .pp{max-width:150px}.ddr{width:min(86vw,560px)}
}
@media(min-width:1024px){
  .dlf{position:static;transform:none;z-index:auto;height:100%;width:284px;flex:0 0 284px;padding-top:0;padding-bottom:0;overflow:hidden;box-shadow:none;transition:width 240ms var(--ease-out-quint),flex-basis 240ms var(--ease-out-quint),opacity 180ms ease}
  .dlf.open{box-shadow:none}
  .app.sidebar-collapsed #sidebarDrawer{width:0;flex:0 0 0px;min-width:0;border-right-width:0;opacity:0;pointer-events:none}
  .ss{flex:1 1 0%;min-height:140px;max-height:none}
  .md{font-size:15px;line-height:1.76}.mu{font-size:15px}.ml{gap:18px}.tsc{padding:22px 24px 28px}
  .cwrap{padding:4px 24px calc(16px + env(safe-area-inset-bottom));border-top:0;background:linear-gradient(to top,var(--bg-canvas) 78%,transparent)}
}
@media(min-width:1024px) and (max-height:740px){
  .dlf{overflow-y:auto}.ss{flex:1 0 auto;min-height:160px}
}
@media(min-width:1280px){
  .ddr{position:static;transform:none;z-index:auto;height:100%;width:0;flex:0 0 0px;min-width:0;padding-top:0;padding-bottom:0;border-left:0;overflow:hidden;opacity:0;visibility:hidden;pointer-events:none;box-shadow:none;transition:width 240ms var(--ease-out-quint),flex-basis 240ms var(--ease-out-quint),opacity 180ms ease}
  .app.diff-open #diffDrawer.open{width:clamp(380px,31vw,480px);flex:0 0 clamp(380px,31vw,480px);border-left:1px solid var(--border-subtle);opacity:1;visibility:visible;pointer-events:auto;box-shadow:none}
}
`;
  return css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s*\r?\n\s*/g, " ")
    .replace(/\s*([{};])\s*/g, "$1")
    .trim();
}
