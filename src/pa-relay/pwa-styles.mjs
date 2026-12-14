/**
 * 构建与 Equaxis Desktop 视觉体系严格对齐的移动端 PWA 样式表（零外链、三主题闭环）。
 * 主题令牌完全对齐 `desktop/src/renderer/styles/globals.css`：
 * - `obsidian`（暮墨温玉，默认暗色）
 * - `celadon`（汝窑瓷青，亮色）
 * - `atelier`（宣纸暖白，亮色）
 * - 双圆角规范：控件 6px (`--r-ctrl`)、卡片容器 10px (`--r-card`)、胶囊 9999px (`--r-pill`)
 */
export function buildPaPwaStyles() {
  const css = `
:root,[data-theme="dark"],[data-theme="obsidian"]{
  color-scheme:dark;
  --bg-canvas:#191B20;--bg-sidebar:#121419;--bg-chrome:#15181D;--bg-surface:#22252B;--bg-elevated:#2D3038;--bg-input:#16181D;
  --bg-hover:rgba(238,235,228,0.06);--bg-active:rgba(125,207,182,0.14);
  --border-subtle:rgba(233,237,245,0.12);--border-strong:rgba(233,237,245,0.23);--border-focus:rgba(125,207,182,0.56);
  --text-primary:#F1F3F6;--text-strong:#FFFFFF;--text-prose:#DEDCD5;--text-secondary:#D1D6DF;--text-muted:#ADB5C3;
  --accent-primary:#7DCFB6;--accent-hover:#96DBC6;--accent-ink:#101A17;--accent-soft:rgba(125,207,182,0.14);--signal-dot:#E87D7B;
  --status-ok:#5CD6A8;--status-ok-soft:rgba(92,214,168,0.13);
  --status-warn:#E8B86D;--status-warn-soft:rgba(232,184,109,0.13);
  --status-danger:#F5989B;--status-danger-soft:rgba(245,152,155,0.13);
  --diff-add-bg:rgba(92,214,168,0.12);--diff-add-text:#86E6C3;
  --diff-del-bg:rgba(238,132,136,0.13);--diff-del-text:#F9B2B5;
  --mark-arch-primary:#ECE9E2;--mark-arch-secondary:#9EA8BB;--mark-dot-muted:#707C92;--mark-accent:#5CD6A8
}
[data-theme="light"],[data-theme="celadon"]{
  color-scheme:light;
  --bg-canvas:#FBFCFD;--bg-sidebar:#F5F6F8;--bg-chrome:#F5F6F8;--bg-surface:#FFFFFF;--bg-elevated:#FFFFFF;--bg-input:#FFFFFF;
  --bg-hover:rgba(22,34,46,0.045);--bg-active:rgba(46,100,133,0.095);
  --border-subtle:rgba(21,26,33,0.115);--border-strong:rgba(21,26,33,0.22);--border-focus:rgba(46,100,133,0.55);
  --text-primary:#151A21;--text-strong:#0B1520;--text-prose:#1E2D3B;--text-secondary:#35404E;--text-muted:#596477;
  --accent-primary:#2E6485;--accent-hover:#24526E;--accent-ink:#F8FBFC;--accent-soft:rgba(46,100,133,0.095);--signal-dot:#C44536;
  --status-ok:#1E6650;--status-ok-soft:rgba(30,102,80,0.09);
  --status-warn:#875309;--status-warn-soft:rgba(135,83,9,0.09);
  --status-danger:#A42E21;--status-danger-soft:rgba(164,46,33,0.09);
  --diff-add-bg:rgba(30,102,80,0.08);--diff-add-text:#226651;
  --diff-del-bg:rgba(164,46,33,0.08);--diff-del-text:#9E2E21;
  --mark-arch-primary:#111317;--mark-arch-secondary:#3A4250;--mark-dot-muted:#8A93A2;--mark-accent:#10B981
}
[data-theme="atelier"]{
  color-scheme:light;
  --bg-canvas:#F7F5EF;--bg-sidebar:#EFECE4;--bg-chrome:#EFECE4;--bg-surface:#FCFBF8;--bg-elevated:#FFFFFF;--bg-input:#FCFBF8;
  --bg-hover:rgba(27,25,22,0.045);--bg-active:rgba(168,65,29,0.09);
  --border-subtle:rgba(28,24,18,0.085);--border-strong:rgba(28,24,18,0.16);--border-focus:rgba(168,65,29,0.55);
  --text-primary:#1B1916;--text-strong:#0F0D0B;--text-prose:#26221E;--text-secondary:#5E574D;--text-muted:#675F55;
  --accent-primary:#A8411D;--accent-hover:#913617;--accent-ink:#FCFBF8;--accent-soft:rgba(168,65,29,0.09);--signal-dot:#A8411D;
  --status-ok:#1D6848;--status-ok-soft:rgba(29,104,72,0.09);
  --status-warn:#864F05;--status-warn-soft:rgba(134,79,5,0.09);
  --status-danger:#A6321B;--status-danger-soft:rgba(166,50,27,0.09);
  --diff-add-bg:rgba(46,125,91,0.09);--diff-add-text:#226045;
  --diff-del-bg:rgba(185,66,39,0.09);--diff-del-text:#9E341D;
  --mark-arch-primary:#1B1916;--mark-arch-secondary:#5E574D;--mark-dot-muted:#8C8275;--mark-accent:#A8411D
}
:root{--r-ctrl:6px;--r-card:10px;--r-pill:9999px;--font-ui:"PingFang SC","Microsoft YaHei UI","Noto Sans CJK SC",-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;--font-code:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{margin:0;padding:0;height:100%;background:var(--bg-canvas);color:var(--text-primary);font:14px/1.55 var(--font-ui);overscroll-behavior:none}
button,input,select,textarea{font:inherit;color:inherit;outline:none}button{cursor:pointer}
.hidden{display:none!important}.mono{font-family:var(--font-code);font-variant-numeric:tabular-nums}.trunc{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.fx,.fxb{display:flex;align-items:center;gap:6px;min-width:0}.fxb{justify-content:space-between}.f1{flex:1;min-width:0}.fw{flex-wrap:wrap}.col{display:flex;flex-direction:column;gap:6px}
.sub{font-size:12px;color:var(--text-muted);line-height:1.45;word-break:break-word}.xs{font-size:11px;flex-shrink:0}.sm-b{font-size:12.5px;font-weight:600}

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
@media(prefers-reduced-motion:reduce){.eq-mark-thinking *,.pulse{animation:none!important}*{transition-duration:.01ms!important}}

.app{display:flex;flex-direction:column;height:100dvh;max-width:960px;margin:0 auto;position:relative;overflow:hidden;background:var(--bg-canvas)}
@media(min-width:961px){.app{border-left:1px solid var(--border-subtle);border-right:1px solid var(--border-subtle)}}

.top,.hd{display:flex;align-items:center;justify-content:space-between;gap:6px;background:var(--bg-chrome);border-bottom:1px solid var(--border-subtle);flex-shrink:0}
.top{padding:calc(8px + env(safe-area-inset-top)) 10px 8px;z-index:20}.hd{padding:10px 12px}.tbr{display:flex;align-items:center;gap:5px;flex-shrink:0}
.ib,.bb,.sm-n,.fb,.tb,.mc{border:0;background:transparent}
.ib{position:relative;display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;color:var(--text-secondary);padding:0;flex-shrink:0}
.ib:hover,.bb:hover,.si:hover,.fb:hover,.tb:hover,.mc:hover,.dr:hover{background:var(--bg-hover)}
.ib:active,.btn:active{transform:scale(.96)}
.sd{position:absolute;top:5px;right:5px;width:7px;height:7px;background:var(--signal-dot);box-shadow:0 0 0 2px var(--bg-chrome)}
.bb{display:flex;align-items:center;gap:6px;min-width:0;padding:2px 4px;text-align:left}.bn{font-size:14px;font-weight:600;color:var(--text-strong);max-width:116px}
.dot{width:7px;height:7px;background:var(--text-muted);display:inline-block;flex-shrink:0}
.dot.ok{background:var(--status-ok);box-shadow:0 0 6px var(--status-ok)}.dot.warn{background:var(--status-warn)}.dot.err{background:var(--status-danger)}

.pp,.tbtn,.wp,.btn,.inp,.sp,.nr,.oq,.ch{border:1px solid var(--border-subtle)}
.pp,.tbtn,.wp,.ch,.acrd,.ac,.kc,.tc,.kd,.nr,.oq,.sp,.dm{background:var(--bg-surface)}
.pp,.wp,.bd,.ch,.jb,.tst,.sd,.dot{border-radius:var(--r-pill)}
.tbtn,.btn,.inp,.sp,.ib,.nr,.oq,.si,.asum,.ko,.dr,.cb,.fb,.mc,.bb{border-radius:var(--r-ctrl)}
.acrd,.ac,.kc,.tc,.cw,.kd,.mu,.cc{border-radius:var(--r-card)}

.pp,.tbtn,.wp{display:inline-flex;align-items:center;gap:4px;color:var(--text-secondary);font-size:12px}
.pp,.wp{padding:3px 8px}.pp{max-width:130px}.tbtn{height:30px;padding:0 9px;font-weight:500;white-space:nowrap}
.pp:hover,.tbtn:hover,.btn:hover,.nr:hover,.cb:hover{border-color:var(--border-strong);color:var(--text-primary)}
.tbtn.hdif,.nr.act,.si.act,.ko:hover,.ko.rec,.dr.act,.inp:focus,.cc:focus-within,.ch:hover{border-color:var(--border-focus)}
.tbtn.hdif{color:var(--accent-primary)}
@media(max-width:520px){.bn{max-width:84px;font-size:13px}.pp{max-width:90px;font-size:11px}.tbtn .lbl{display:none}.tbtn{padding:0 8px}}
@media(max-width:380px){.ct{display:none}.pp{max-width:70px}}

.btn{display:inline-flex;align-items:center;justify-content:center;gap:4px;background:var(--bg-elevated);color:var(--text-primary);padding:6px 11px;font-size:12.5px;font-weight:500;white-space:nowrap}
.btn:disabled{opacity:.45;cursor:not-allowed}
.btn.pri{background:var(--accent-primary);color:var(--accent-ink);border-color:transparent;font-weight:600}.btn.pri:hover{background:var(--accent-hover)}
.btn.ok{background:var(--status-ok-soft);color:var(--status-ok);border-color:var(--status-ok)}
.btn.acc{background:var(--accent-soft);color:var(--accent-primary);border-color:var(--border-focus)}
.btn.dn{background:var(--status-danger-soft);color:var(--status-danger);border-color:var(--status-danger)}
.btn.sm{padding:4px 8px;font-size:11.5px}
.bd{display:inline-flex;align-items:center;gap:3px;padding:1px 6px;font-size:10.5px;font-weight:600;background:var(--bg-elevated);color:var(--text-secondary);white-space:nowrap}
.bd.ok,.wp.ok{background:var(--status-ok-soft);color:var(--status-ok)}.bd.warn,.wp.warn{background:var(--status-warn-soft);color:var(--status-warn)}.bd.dn{background:var(--status-danger-soft);color:var(--status-danger)}.bd.acc,.ko.rec{background:var(--accent-soft);color:var(--accent-primary)}
.wp{font-size:11px;white-space:nowrap}.wp.ok{border-color:var(--status-ok)}.wp.warn{border-color:var(--status-warn)}
.inp{width:100%;background:var(--bg-input);color:var(--text-primary);padding:8px 10px;font-size:13px}

.aw{flex:1;display:flex;align-items:center;justify-content:center;padding:20px;overflow-y:auto}
.acrd{width:100%;max-width:420px;border:1px solid var(--border-subtle);padding:22px 20px;display:flex;flex-direction:column;gap:14px}
.at{font-size:17px;font-weight:600;color:var(--text-strong)}

.bk{position:fixed;inset:0;background:rgba(0,0,0,.52);z-index:35;opacity:0;pointer-events:none;transition:opacity .2s}.bk.open{opacity:1;pointer-events:auto}
.dlf,.ddr{position:fixed;top:0;bottom:0;z-index:40;display:flex;flex-direction:column;padding-top:env(safe-area-inset-top);padding-bottom:env(safe-area-inset-bottom);transition:transform .22s cubic-bezier(.22,1,.36,1)}
.dlf{left:0;width:min(88vw,340px);background:var(--bg-sidebar);border-right:1px solid var(--border-subtle);transform:translateX(-102%)}
.ddr{right:0;width:min(100vw,640px);background:var(--bg-canvas);border-left:1px solid var(--border-subtle);transform:translateX(102%)}
.dlf.open,.ddr.open{transform:translateX(0)}
.dt{font-size:13.5px;font-weight:600;color:var(--text-strong);display:flex;align-items:center;gap:7px}
.ssec{padding:10px 12px;border-bottom:1px solid var(--border-subtle);display:flex;flex-direction:column;gap:7px;flex-shrink:0}
.slb{display:flex;align-items:center;justify-content:space-between;font-size:11px;font-weight:600;color:var(--text-muted)}
.fl{display:flex;flex-direction:column;gap:5px;max-height:170px;overflow-y:auto}
.nr,.oq{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;text-align:left;padding:7px 9px}
.nr.act,.si.act,.dr.act{background:var(--bg-active)}.nr.off{opacity:.66}
.st{display:flex;gap:6px;align-items:center;padding:8px 12px;border-bottom:1px solid var(--border-subtle);flex-shrink:0}
.ss{flex:1;min-height:0;overflow-y:auto;padding:8px 10px;display:flex;flex-direction:column;gap:4px}
.si{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;padding:7px 9px;border:1px solid transparent;width:100%}
.sm-n{flex:1;min-width:0;padding:0;text-align:left}.sm-m{display:flex;align-items:center;flex-wrap:wrap;gap:5px;margin-top:4px;font-size:10.5px;color:var(--text-muted)}
.ofs{max-height:165px;overflow-y:auto;border-top:1px solid var(--border-subtle);padding:9px 12px;background:var(--bg-chrome);display:flex;flex-direction:column;gap:6px;flex-shrink:0}

.mw{flex:1;min-height:0;display:flex;flex-direction:column;position:relative}
.az{flex-shrink:0;max-height:46dvh;overflow-y:auto;padding:8px 12px;background:var(--status-warn-soft);border-bottom:1px solid var(--border-strong);display:flex;flex-direction:column;gap:8px}
.ac,.kc{padding:10px 12px;display:flex;flex-direction:column;gap:8px;border:1px solid var(--border-strong)}.kc{border-color:var(--border-focus)}
.asum{font-family:var(--font-code);font-size:11.5px;color:var(--text-secondary);background:var(--bg-input);border:1px solid var(--border-subtle);padding:6px 8px;word-break:break-all;max-height:90px;overflow-y:auto}
.ko{display:flex;align-items:flex-start;gap:8px;width:100%;text-align:left;padding:8px 10px;border:1px solid var(--border-subtle);background:var(--bg-canvas);color:var(--text-primary)}
.kn{width:18px;height:18px;border-radius:4px;border:1px solid var(--border-strong);display:inline-flex;align-items:center;justify-content:center;font:10.5px var(--font-code);color:var(--text-muted);flex-shrink:0}
.pb{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 12px;background:var(--status-warn-soft);border-top:1px solid var(--border-subtle);font-size:12px;color:var(--status-warn);flex-shrink:0}

.tsc{flex:1;min-height:0;overflow-y:auto;padding:14px 12px 22px;display:flex;flex-direction:column;gap:14px;position:relative}
.wl{margin:auto;max-width:520px;width:100%;display:flex;flex-direction:column;align-items:center;text-align:center;gap:14px;padding:24px 8px}
.wl h1{margin:0;font-size:20px;font-weight:600;color:var(--text-strong)}
.chs{display:flex;flex-wrap:wrap;justify-content:center;gap:7px}.ch{color:var(--text-secondary);padding:6px 12px;font-size:12.5px}

.mu{align-self:flex-end;max-width:86%;background:var(--bg-surface);border:1px solid var(--border-subtle);padding:9px 13px;font-size:14.5px;line-height:1.62;white-space:pre-wrap;word-break:break-word}
.ms{align-self:stretch;border-left:3px solid var(--status-warn);background:var(--status-warn-soft);border-radius:0 var(--r-card) var(--r-card) 0;padding:8px 11px;font-size:12.5px;white-space:pre-wrap;word-break:break-word}
.ms.err{border-left-color:var(--status-danger);background:var(--status-danger-soft)}
.ma{display:flex;flex-direction:column;gap:6px;width:100%}.mab{display:flex;align-items:center;gap:7px;font-size:12.5px;font-weight:600}.mc{color:var(--text-muted);font-size:11px;padding:2px 6px}

.fb{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;text-align:left;padding:5px 8px;color:var(--text-muted);font-size:12px}
.kb{margin:3px 0 4px 10px;padding:4px 0 4px 10px;border-left:2px solid var(--border-strong);font-size:12.5px;line-height:1.6;color:var(--text-secondary);white-space:pre-wrap;word-break:break-word;max-height:240px;overflow-y:auto}
.tc,.cw{border:1px solid var(--border-subtle);overflow:hidden}
.tb{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;text-align:left;padding:7px 10px}
.tn{font-family:var(--font-code);font-size:12px;font-weight:600;color:var(--text-strong);flex-shrink:0}
.to{margin:0;padding:9px 10px;border-top:1px solid var(--border-subtle);background:var(--bg-input);font:12px/1.5 var(--font-code);color:var(--text-secondary);white-space:pre-wrap;word-break:break-word;max-height:240px;overflow:auto}
.kd{border:1px solid var(--border-subtle);display:flex;flex-direction:column;gap:3px;padding:7px 10px;font-size:12px}

.md{color:var(--text-prose);font-size:14.5px;line-height:1.68;word-break:break-word}.md>:first-child{margin-top:0}.md>:last-child{margin-bottom:0}
.md h1,.md h2,.md h3{color:var(--text-strong);font-weight:600;margin:.9em 0 .4em;line-height:1.35}.md h1{font-size:1.22em}.md h2{font-size:1.12em}.md h3{font-size:1.03em}
.md p{margin:.5em 0}.md ul,.md ol{margin:.45em 0;padding-left:1.45em}.md li{margin:.2em 0}
.md blockquote{margin:.55em 0;padding:2px 10px;border-left:3px solid var(--accent-primary);color:var(--text-secondary)}.md hr{border:0;border-top:1px solid var(--border-subtle);margin:.8em 0}
.md a{color:var(--accent-primary);text-decoration:underline;text-underline-offset:2px}
.md code.ic{background:var(--bg-elevated);color:var(--accent-primary);padding:1px 5px;border-radius:4px;font:.88em var(--font-code)}
.cw{margin:.6em 0;background:var(--bg-input)}.chd{display:flex;align-items:center;justify-content:space-between;padding:5px 10px;background:var(--bg-surface);border-bottom:1px solid var(--border-subtle);font:11px var(--font-code);color:var(--text-muted)}
.cb{border:1px solid var(--border-subtle);background:var(--bg-elevated);color:var(--text-secondary);padding:2px 8px;font:11px var(--font-ui)}
.cw pre{margin:0;padding:10px 12px;overflow-x:auto;font:12.5px/1.55 var(--font-code);white-space:pre}

.jb,.tst{position:fixed;left:50%;transform:translateX(-50%);border:1px solid var(--border-strong);background:var(--bg-elevated);font-size:12px;box-shadow:0 8px 24px rgba(0,0,0,.38)}
.jb{position:absolute;bottom:12px;z-index:15;padding:5px 12px}.tst{top:calc(54px + env(safe-area-inset-top));z-index:60;padding:6px 14px;color:var(--text-strong);pointer-events:none}

.cwrap{flex-shrink:0;padding:8px 10px calc(10px + env(safe-area-inset-bottom));background:var(--bg-canvas);border-top:1px solid var(--border-subtle)}
.cc{background:var(--bg-input);border:1px solid var(--border-strong);padding:8px 10px 6px;display:flex;flex-direction:column;gap:6px}.cc.zen{border-color:var(--status-danger)}
.cta{flex:1;min-width:0;min-height:26px;max-height:136px;border:0;background:transparent;padding:3px 2px;resize:none;font:14.5px/1.5 var(--font-ui)}.cta::placeholder{color:var(--text-muted)}
.cbar{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;padding-top:4px;border-top:1px solid var(--border-subtle)}
.sp{color:var(--text-secondary);padding:3px 7px;font-size:11.5px;max-width:158px}

.db{flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden}
.dm{padding:8px 12px;border-bottom:1px solid var(--border-subtle);display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px}
.df{max-height:36%;overflow-y:auto;border-bottom:1px solid var(--border-subtle);padding:6px 8px;display:flex;flex-direction:column;gap:3px;flex-shrink:0}
.dr{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;text-align:left;padding:6px 8px;border:1px solid transparent;background:transparent}
.dp{flex:1;min-height:0;overflow:auto;background:var(--bg-input);padding:8px 0;font:12px/1.5 var(--font-code)}
.dl{padding:0 12px;white-space:pre;min-width:max-content}.dl-add{background:var(--diff-add-bg);color:var(--diff-add-text)}.dl-del{background:var(--diff-del-bg);color:var(--diff-del-text)}.dl-hunk{background:var(--accent-soft);color:var(--accent-primary);padding:3px 12px;margin:2px 0}.dl-ctx{color:var(--text-secondary)}
.thm-g{display:grid;grid-template-columns:repeat(3,1fr);gap:6px}
.thm-b{display:inline-flex;align-items:center;justify-content:center;gap:5px;padding:6px 8px;border:1px solid var(--border-subtle);background:var(--bg-surface);color:var(--text-secondary);border-radius:var(--r-ctrl);font-size:12px}
.thm-b.act{border-color:var(--border-focus);background:var(--bg-active);color:var(--text-strong);font-weight:600}
.pbox{border:1px solid var(--border-focus);background:var(--accent-soft);border-radius:var(--r-card);padding:12px;display:flex;flex-direction:column;gap:8px;align-items:center;text-align:center}
.pcode{font:700 24px/1.2 var(--font-code);letter-spacing:4px;color:var(--text-strong)}
.adv{border:1px solid var(--border-subtle);border-radius:var(--r-ctrl);padding:8px 10px;background:var(--bg-chrome)}
.adv summary{cursor:pointer;font-size:12px;color:var(--text-muted);user-select:none}
.dv-i{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;border:1px solid var(--border-subtle);border-radius:var(--r-ctrl);background:var(--bg-surface)}
.eb{display:flex;align-items:center;justify-content:space-between;gap:8px;border-left:3px solid var(--status-danger);background:var(--status-danger-soft);border-radius:0 var(--r-card) var(--r-card) 0;padding:8px 11px;font-size:12.5px}
.eb-tx{color:var(--status-danger);flex:1;min-width:0;word-break:break-word}
.ob-st{display:inline-flex;align-items:center;gap:4px;margin-top:4px;font-size:11px;color:var(--text-muted)}
.tr-b{padding:1px 6px;border-radius:var(--r-pill);border:1px solid var(--border-subtle);font-size:10px;color:var(--text-muted);background:var(--bg-surface);white-space:nowrap}
`;
  return css.replace(/\n\s*/g, "");
}
