/**
 * Companion PWA 样式表模块（浅色/深色双主题，严格保持 WCAG AA 对比度与 CSS 变量定义一致性）。
 */

export const PWA_STYLES = `  :root {
    --paper: #faf9f5;
    --panel: #f0eee6;
    --card: #ffffff;
    --sunken: #f5f4ee;
    --line: #e6e3da;
    --line-soft: #efede5;
    --ink: #1f1e1d;
    --ink-soft: #3d3c39;
    --dim: #57544e;
    --faint: #67635c;
    --accent: #a8472b;
    --accent-ink: #9f3e22;
    --accent-soft: #f6e8e2;
    --on-accent: #ffffff;
    --ok: #2e663d;
    --warn: #7d5414;
    --warn-soft: #f7efdd;
    --bad: #96382c;
    --bad-soft: #f8e9e5;
    --radius: 14px;
    --sans: "Styrene B", ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, "Helvetica Neue", sans-serif;
    --serif: ui-serif, "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif;
    --mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
    color-scheme: light;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --paper: #262624;
      --panel: #1f1e1d;
      --card: #30302e;
      --sunken: #2b2b29;
      --line: #3b3a37;
      --line-soft: #33322f;
      --ink: #f4f3ee;
      --ink-soft: #dedcd5;
      --dim: #b5b2aa;
      --faint: #9e9b93;
      --accent: #b85334;
      --accent-ink: #eba187;
      --accent-soft: #3a2b25;
      --on-accent: #ffffff;
      --ok: #7fae8a;
      --warn: #d6a353;
      --warn-soft: #33291a;
      --bad: #e08878;
      --bad-soft: #3a2522;
      color-scheme: dark;
    }
  }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  html, body { height: 100%; }
  body {
    margin: 0;
    background: var(--paper);
    color: var(--ink);
    font-family: var(--sans);
    font-size: 15.5px;
    line-height: 1.62;
    -webkit-font-smoothing: antialiased;
    letter-spacing: -0.005em;
  }
  button {
    font-family: inherit; font-size: 13.5px; font-weight: 500;
    color: var(--ink-soft); background: transparent;
    border: 1px solid var(--line); border-radius: 999px;
    padding: 7px 14px; cursor: pointer;
    transition: background .12s ease, border-color .12s ease, color .12s ease;
  }
  button:hover { background: var(--sunken); border-color: var(--line); color: var(--ink); }
  button:disabled { opacity: .45; cursor: default; }
  button.primary {
    background: var(--accent); border-color: var(--accent); color: var(--on-accent);
  }
  button.primary:hover { background: var(--accent-ink); border-color: var(--accent-ink); }
  button.ghost { border-color: transparent; color: var(--dim); }
  button.ghost:hover { background: var(--sunken); color: var(--ink); }
  button.danger { color: var(--bad); border-color: var(--line); }
  button.danger:hover { background: var(--bad-soft); border-color: var(--bad-soft); }
  input, textarea, select {
    width: 100%; font-family: inherit; font-size: 14.5px; color: var(--ink);
    background: var(--card); border: 1px solid var(--line); border-radius: 12px;
    padding: 10px 13px; outline: none;
  }
  input:focus, textarea:focus, select:focus { border-color: var(--faint); }
  textarea { resize: none; line-height: 1.55; }
  .muted { color: var(--dim); font-size: 13px; }
  a { color: var(--accent-ink); }

  /* ---------- shell ---------- */
  #app { display: flex; height: 100%; }
  #sidebar {
    width: 286px; flex: 0 0 286px; display: flex; flex-direction: column;
    background: var(--panel); border-right: 1px solid var(--line-soft); min-height: 0;
  }
  #sidebar header {
    display: flex; align-items: center; gap: 8px;
    padding: 20px 18px 12px;
  }
  .brand { font-family: var(--serif); font-size: 18px; letter-spacing: -.01em; flex: 1; }
  #conn { font-size: 11.5px; color: var(--faint); letter-spacing: .04em; text-transform: lowercase; }
  #botlist { flex: 1; overflow-y: auto; padding: 2px 10px 12px; min-height: 0; }
  #budget-strip {
    margin: 0 12px 10px; padding: 10px 12px;
    background: var(--card); border: 1px solid var(--line-soft); border-radius: 11px;
    font-size: 12px; color: var(--dim);
  }
  .budget-head { display: flex; justify-content: space-between; align-items: center; gap: 6px; margin-bottom: 6px; }
  .budget-bar { height: 6px; border-radius: 999px; background: var(--sunken); overflow: hidden; border: 1px solid var(--line-soft); }
  .budget-fill { height: 100%; background: var(--ok); transition: width .2s ease; }
  .budget-fill.warn { background: var(--warn); }
  .budget-fill.over { background: var(--bad); }
  #sidebar footer {
    border-top: 1px solid var(--line-soft); padding: 10px;
    display: grid; gap: 2px;
  }
  #sidebar footer button {
    border: 1px solid transparent; border-radius: 10px; text-align: left;
    padding: 8px 10px; font-size: 13.5px; color: var(--dim);
    display: flex; align-items: center; gap: 8px;
  }
  #sidebar footer button:hover { background: var(--card); color: var(--ink); }

  .bot {
    display: flex; gap: 10px; align-items: center; width: 100%; text-align: left;
    background: transparent; border: 1px solid transparent; border-radius: 11px;
    padding: 9px 10px; margin-bottom: 2px; color: var(--ink);
  }
  .bot:hover { background: var(--sunken); }
  .bot.active { background: var(--card); border-color: var(--line-soft); box-shadow: 0 1px 2px rgba(30,25,20,.04); }
  .avatar {
    width: 30px; height: 30px; flex: 0 0 30px; border-radius: 9px;
    display: grid; place-items: center; font-size: 12.5px; font-weight: 600;
    background: var(--accent-soft); color: var(--accent-ink);
  }
  .avatar.busy { background: var(--warn-soft); color: var(--warn); }
  .bot .who { min-width: 0; flex: 1; }
  .bot .name { font-size: 14px; font-weight: 500; color: var(--ink); display: flex; align-items: baseline; gap: 6px; }
  .bot .preview {
    color: var(--faint); font-size: 12.5px; line-height: 1.4;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--line); flex: 0 0 6px; }
  .dot.busy { background: var(--warn); }
  .dot.live { background: var(--ok); }
  .badge-count {
    background: var(--accent); color: var(--on-accent); border-radius: 999px;
    font-size: 11px; font-weight: 600; padding: 1px 7px; margin-left: auto;
  }

  /* ---------- chat ---------- */
  #chatpane { flex: 1; display: flex; flex-direction: column; min-width: 0; min-height: 0; }
  #chatheader {
    display: flex; align-items: center; gap: 12px;
    padding: 14px 26px; border-bottom: 1px solid var(--line-soft);
    background: color-mix(in srgb, var(--paper) 88%, transparent);
    backdrop-filter: saturate(120%) blur(8px);
  }
  #back { display: none; }
  #chatheader .title { font-family: var(--serif); font-size: 17px; letter-spacing: -.01em; }
  #chatheader .sub { color: var(--faint); font-size: 12.5px; margin-top: 1px; }
  #chatheader .actions { margin-left: auto; display: flex; gap: 4px; }

  #messages { flex: 1; overflow-y: auto; padding: 26px 26px 8px; min-height: 0; }
  .empty { color: var(--faint); text-align: center; margin: 16vh auto 0; max-width: 34rem; font-size: 15px; }

  .row { display: flex; margin-bottom: 22px; }
  .row.me { justify-content: flex-end; }
  .row.bot { justify-content: flex-start; }
  .bubble { max-width: 100%; min-width: 0; }
  .row.me .bubble {
    max-width: min(34rem, 82%);
    background: var(--sunken); border: 1px solid var(--line-soft);
    border-radius: 18px; padding: 11px 16px;
    color: var(--ink); white-space: pre-wrap; word-break: break-word;
    font-size: 15px;
  }
  .row.bot .bubble {
    flex: 1; max-width: 46rem; padding: 0 2px;
    color: var(--ink-soft); font-size: 15.5px;
  }
  .row.bot .bubble .author {
    font-size: 12px; letter-spacing: .06em; text-transform: uppercase;
    color: var(--faint); margin-bottom: 3px;
  }
  .msgtext { white-space: pre-wrap; word-break: break-word; }
  .row.err .bubble .msgtext { color: var(--bad); }
  .meta {
    display: flex; gap: 10px; flex-wrap: wrap; align-items: center;
    color: var(--faint); font-size: 12px; margin-top: 8px;
  }
  .meta button { padding: 3px 10px; font-size: 12px; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .chip {
    font-size: 12px; color: var(--dim); background: var(--sunken);
    border: 1px solid var(--line-soft); border-radius: 999px; padding: 2px 10px;
  }
  .thinking {
    color: var(--faint); font-size: 13.5px; font-style: italic;
    border-left: 2px solid var(--line); padding-left: 12px; margin: 4px 0 10px;
    white-space: pre-wrap; max-height: 8.5rem; overflow: hidden;
  }
  .tools { margin: 4px 0 10px; font-size: 12.5px; color: var(--dim); }
  .tools div {
    display: flex; gap: 8px; overflow: hidden; white-space: nowrap;
    text-overflow: ellipsis; padding: 2px 0;
  }
  .typing { display: inline-flex; gap: 3px; align-items: center; vertical-align: middle; }
  .typing i { width: 5px; height: 5px; border-radius: 50%; background: var(--faint); animation: pulse 1.3s infinite; }
  .typing i:nth-child(2) { animation-delay: .16s; }
  .typing i:nth-child(3) { animation-delay: .32s; }
  @keyframes pulse { 0%, 70%, 100% { opacity: .22; } 35% { opacity: 1; } }

  .diff {
    margin-top: 8px; background: var(--sunken); border: 1px solid var(--line-soft);
    border-radius: 12px; padding: 10px 12px; font-family: var(--mono);
    font-size: 12.5px; line-height: 1.5; max-height: 360px; overflow: auto;
    color: var(--ink-soft);
  }
  .diff .a { color: var(--ok); } .diff .r { color: var(--bad); } .diff .c { color: var(--faint); }
  .hdiff-root { display: grid; gap: 10px; min-width: 0; }
  .hdiff-file {
    background: var(--card); border: 1px solid var(--line-soft);
    border-radius: 11px; overflow: hidden; min-width: 0;
  }
  .hdiff-file-head, .hdiff-hunk-head {
    width: 100%; border: 0; border-radius: 0; text-align: left;
    display: flex; flex-wrap: wrap; align-items: center; gap: 6px;
    padding: 8px 10px; background: var(--panel); color: var(--ink);
    font-family: var(--mono); font-size: 12px;
  }
  .hdiff-hunk-head {
    background: var(--sunken); border-top: 1px solid var(--line-soft);
    color: var(--dim); font-size: 11.5px;
  }
  .hdiff-file-path, .hdiff-hunk-title {
    min-width: 0; flex: 1 1 160px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .hdiff-file-meta, .hdiff-hunk-meta { display: inline-flex; align-items: center; gap: 6px; font-size: 11px; color: var(--dim); }
  .hdiff-badge {
    display: inline-block; padding: 1px 7px; border-radius: 999px;
    background: var(--sunken); border: 1px solid var(--line); color: var(--dim); font-size: 11px;
  }
  .hdiff-badge.warn { background: var(--warn-soft); color: var(--warn); border-color: var(--warn); }
  .hdiff-badge.ok { background: var(--card); color: var(--ok); border-color: var(--ok); }
  .hdiff-stat-add { color: var(--ok); font-weight: 600; }
  .hdiff-stat-del { color: var(--bad); font-weight: 600; }
  .hdiff-collapsed {
    padding: 8px 10px; font-size: 12px; color: var(--dim);
    background: var(--paper); border-top: 1px solid var(--line-soft);
  }
  .hdiff-lines { font-family: var(--mono); font-size: 12px; line-height: 1.45; overflow-x: auto; }
  .hdiff-line { display: flex; align-items: flex-start; gap: 6px; padding: 1px 8px; white-space: pre-wrap; word-break: break-word; }
  .hdiff-line.hdiff-added { background: var(--sunken); color: var(--ok); }
  .hdiff-line.hdiff-removed { background: var(--bad-soft); color: var(--bad); }
  .hdiff-line.hdiff-context { color: var(--ink-soft); }
  .hdiff-line.hdiff-meta { color: var(--faint); font-style: italic; }
  .hdiff-ln { flex: 0 0 34px; text-align: right; color: var(--faint); user-select: none; }
  .hdiff-sign { flex: 0 0 10px; text-align: center; user-select: none; }
  .hdiff-code { flex: 1 1 0; min-width: 0; font-family: inherit; }
  .offline-queue-box {
    background: var(--sunken); border: 1px solid var(--line-soft);
    border-radius: 12px; padding: 10px 12px; margin-bottom: 12px;
  }
  .offline-queue-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 12.5px; }
  .offline-list { display: grid; gap: 6px; margin-top: 8px; }
  .offline-item {
    display: flex; align-items: center; gap: 8px; font-size: 12px;
    background: var(--card); border: 1px solid var(--line-soft); border-radius: 9px; padding: 6px 9px;
  }
  .offline-tag {
    text-transform: uppercase; font-weight: 600; font-size: 11px; color: var(--accent-ink);
  }
  .offline-form { margin-top: 10px; margin-bottom: 0; }
  .files { margin-top: 10px; }
  .files .card { padding: 6px 10px; box-shadow: none; }
  .files .file {
    display: flex; gap: 10px; align-items: center;
    font-size: 12.5px; color: var(--dim); padding: 4px 0;
  }
  .files .file a { color: var(--accent-ink); text-decoration: none; }
  .files .file a:hover { text-decoration: underline; }

  /* ---------- composer ---------- */
  #composer { padding: 8px 26px 22px; }
  #composer .box {
    display: flex; gap: 10px; align-items: flex-end; max-width: 46rem; margin: 0 auto;
    background: var(--card); border: 1px solid var(--line); border-radius: 20px;
    padding: 8px 8px 8px 16px;
    box-shadow: 0 2px 6px rgba(30,25,20,.05);
  }
  #composer textarea {
    border: 0; background: transparent; padding: 8px 0; max-height: 160px;
    box-shadow: none;
  }
  #composer textarea:focus { border: 0; }
  #composer #send {
    flex: 0 0 auto; width: auto; border-radius: 14px; padding: 9px 16px;
    background: var(--accent); border: 1px solid var(--accent); color: var(--on-accent); font-weight: 600;
  }
  #composer #send:hover { background: var(--accent-ink); border-color: var(--accent-ink); }

  /* ---------- panels ---------- */
  #panel { position: fixed; inset: 0; background: rgba(30,25,20,.28); display: flex; justify-content: flex-end; z-index: 20; }
  #panel[hidden] { display: none; }
  #panel .sheet {
    width: min(440px, 100%); background: var(--paper);
    border-left: 1px solid var(--line); display: flex; flex-direction: column; min-height: 0;
    box-shadow: -18px 0 40px rgba(30,25,20,.10);
  }
  #panel .sheet header { display: flex; align-items: center; padding: 18px 20px 12px; }
  #panel .sheet header .title { flex: 1; font-family: var(--serif); font-size: 17px; }
  #panel-body { padding: 4px 20px 24px; overflow-y: auto; }
  .card {
    background: var(--card); border: 1px solid var(--line-soft); border-radius: var(--radius);
    padding: 14px 16px; margin-bottom: 10px;
  }
  .card .row2 { display: flex; gap: 8px; align-items: center; }
  .card .reason { color: var(--warn); font-size: 13.5px; margin-top: 2px; }
  .card pre {
    margin: 8px 0 0; font-family: var(--mono); font-size: 12.5px; line-height: 1.5;
    color: var(--dim); white-space: pre-wrap; max-height: 150px; overflow: auto;
    background: var(--sunken); border-radius: 10px; padding: 9px 11px;
  }
  .card .actions { display: flex; gap: 8px; margin-top: 12px; align-items: center; }
  .field { margin-bottom: 12px; }
  .field label { display: block; font-size: 12.5px; color: var(--dim); margin-bottom: 6px; }

  /* ---------- topology svg ---------- */
  .topo-svg {
    width: 100%; height: auto; display: block;
    background: var(--sunken); border: 1px solid var(--line-soft); border-radius: 12px;
  }
  .topo-legend { display: flex; flex-wrap: wrap; gap: 8px; font-size: 12px; color: var(--dim); margin: 10px 0 12px; }
  .topo-edge-label { font-size: 10px; fill: var(--dim); font-family: var(--mono); }
  .topo-node-label { font-size: 11px; fill: var(--ink); font-weight: 600; font-family: var(--sans); }
  .topo-node-sub { font-size: 9.5px; fill: var(--dim); font-family: var(--mono); }

  #toast {
    position: fixed; left: 50%; bottom: 28px; transform: translateX(-50%) translateY(6px);
    background: var(--ink); color: var(--paper); padding: 9px 16px; border-radius: 999px;
    font-size: 13px; z-index: 40; opacity: 0; pointer-events: none;
    transition: opacity .16s ease, transform .16s ease;
  }
  #toast.show { opacity: .94; transform: translateX(-50%) translateY(0); }

  @media (max-width: 760px) {
    #sidebar { position: fixed; inset: 0; width: 100%; flex-basis: 100%; z-index: 10; }
    #chatpane { position: fixed; inset: 0; z-index: 5; background: var(--paper); }
    #chatpane[hidden] { display: none; }
    #back { display: inline-block; }
    body.chat-open #sidebar { display: none; }
    #chatheader { padding: 12px 16px; }
    #messages { padding: 18px 16px 8px; }
    #composer { padding: 6px 14px 18px; }
  }`;
