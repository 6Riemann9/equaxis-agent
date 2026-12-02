import { PWA_STYLES } from "./styles.mjs";

/** 构建 Companion PWA HTML 外壳与清单/图标静态资源。 */
export function buildIndexHtml(styles = PWA_STYLES) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#faf9f5" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#262624" media="(prefers-color-scheme: dark)">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<title>Companion</title>
<style>
${styles}
</style>
</head>
<body>
<div id="app">
  <aside id="sidebar">
    <header>
      <span class="brand">Companion</span>
      <span id="conn">…</span>
      <button id="refresh" class="ghost" title="refresh">↻</button>
    </header>
    <div id="botlist"><p class="muted" style="padding:10px">loading…</p></div>
    <div id="budget-strip" hidden></div>
    <footer>
      <button id="open-approvals"><span>Approvals</span><span id="approvals-badge" class="badge-count" hidden>0</span></button>
      <button id="open-routines"><span>Routines</span></button>
      <button id="open-topology"><span>Topology</span></button>
      <button id="open-budget"><span>Budget</span></button>
      <button id="open-settings"><span>Connection</span></button>
    </footer>
  </aside>

  <main id="chatpane" hidden>
    <header id="chatheader">
      <button id="back" class="ghost" title="back">←</button>
      <div>
        <div class="title" id="chat-name">—</div>
        <div class="sub" id="chat-sub"></div>
      </div>
      <div class="actions">
        <button id="chat-log" class="ghost" title="stream log">log</button>
        <button id="chat-reset" class="ghost" title="forget the conversation">reset</button>
      </div>
    </header>
    <div id="messages"></div>
    <div id="composer">
      <div class="box">
        <textarea id="input" rows="1" placeholder="Reply to the teammate…"></textarea>
        <button id="send">Send</button>
      </div>
    </div>
  </main>
</div>

<div id="panel" hidden>
  <div class="sheet">
    <header>
      <span class="title" id="panel-title">Panel</span>
      <button id="panel-close" class="ghost">close</button>
    </header>
    <div id="panel-body"></div>
  </div>
</div>

<div id="toast"></div>
<script src="/app.js"></script>
</body>
</html>
`;
}

export const INDEX_HTML = buildIndexHtml();

export const MANIFEST = JSON.stringify(
  {
    name: "Equaxis Companion",
    short_name: "Companion",
    description: "Chat with persistent AI teammates",
    start_url: "/",
    display: "standalone",
    background_color: "#faf9f5",
    theme_color: "#faf9f5",
    icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }]
  },
  null,
  2
);

export const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
<rect width="64" height="64" rx="15" fill="#faf9f5"/>
<circle cx="32" cy="34" r="15" fill="none" stroke="#9f3e22" stroke-width="3"/>
<circle cx="26" cy="32" r="2.6" fill="#9f3e22"/>
<circle cx="38" cy="32" r="2.6" fill="#9f3e22"/>
<path d="M26 40c2.5 2.4 9.5 2.4 12 0" stroke="#9f3e22" stroke-width="2.4" fill="none" stroke-linecap="round"/>
<path d="M32 19v-6" stroke="#7d5414" stroke-width="2.4" stroke-linecap="round"/>
</svg>
`;
