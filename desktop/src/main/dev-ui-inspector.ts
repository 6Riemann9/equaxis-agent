import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import path from "node:path";
import type { BrowserWindow, WebContents } from "electron";
import { redactSecretText } from "#protocol/secrets";
import { isTrustedAppOrigin } from "./security-hardening.js";

const privateElements = [
  'input[type="password" i]', '[data-sensitive="true"]', '[data-testid*="api-key" i]',
  '[data-testid*="secret" i]', '[data-testid*="token" i]', '[data-testid*="credential" i]',
  '[data-testid="provider-editor"]', "iframe", "webview"
].join(",");

// Fixed expressions only. Never interpolate request parameters in the isolated world.
const readSnapshot = `(() => {
  const privateElements = ${JSON.stringify(privateElements)};
  const skip = privateElements + ',input,textarea,select,script,style,noscript,[hidden],[aria-hidden=true]';
  const visible = el => !el.closest(skip) && el.getClientRects().length && getComputedStyle(el).visibility === 'visible';
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let text = '';
  for (let n = walker.nextNode(); n && text.length < 6000; n = walker.nextNode()) {
    if (n.parentElement && visible(n.parentElement) && n.textContent.trim()) text += n.textContent.trim() + '\\n';
  }
  const collapsibles = [];
  for (const el of document.querySelectorAll('details,[aria-expanded],[aria-controls],[data-collapsible]')) {
    if (!visible(el)) continue;
    collapsibles.push({ tag: el.localName, expanded: el.localName === 'details' ? el.open : el.getAttribute('aria-expanded') === 'true' });
    if (collapsibles.length === 25) break;
  }
  return { width: innerWidth, height: innerHeight, deviceScaleFactor: devicePixelRatio,
    theme: document.documentElement.classList.contains('dark') ? 'dark' : 'light',
    text: text.slice(0, 6000), collapsibles };
})()`;
const maskCss = `:is(${privateElements}) {
  background: black !important; color: transparent !important; -webkit-text-fill-color: transparent !important;
  filter: brightness(0) !important; caret-color: transparent !important; text-shadow: none !important;
  transition: none !important; animation: none !important;
}
:is(${privateElements}) * { visibility: hidden !important; }`;
const afterPaint = `new Promise((resolve, reject) => {
  const id = setTimeout(() => reject(new Error("No paint")), 3000);
  requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(id); resolve(true); }));
})`;
const readOnlyWorld = 742;

async function captureMasked(contents: WebContents) {
  const key = await contents.insertCSS(maskCss, { cssOrigin: "user" });
  try {
    await contents.executeJavaScriptInIsolatedWorld(readOnlyWorld, [{ code: afterPaint }]);
    return (await contents.capturePage()).toPNG();
  } finally {
    await contents.removeInsertedCSS(key);
  }
}

type InspectorOptions = {
  isPackaged: boolean;
  userData: string;
  getWindow: () => BrowserWindow | null;
  env?: NodeJS.ProcessEnv;
};

export async function startDevUiInspector({ isPackaged, userData, getWindow, env = process.env }: InspectorOptions) {
  if (isPackaged !== false || env.EQUAXIS_DEV_UI_INSPECT !== "1") return null;
  const descriptor = path.join(userData, `dev-ui-inspect-${process.pid}.json`);
  let token = "";
  let origin = "";
  let busy = false;
  let closed = false;
  const rotate = () => {
    const next = randomBytes(32).toString("hex");
    const temp = descriptor + "." + randomBytes(8).toString("hex");
    fs.writeFileSync(temp, JSON.stringify({ origin, token: next }), { flag: "wx", mode: 0o600 });
    try {
      fs.renameSync(temp, descriptor);
      token = next;
    } finally {
      fs.rmSync(temp, { force: true });
    }
  };
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Connection", "close");
    const reject = (status: number) => { res.writeHead(status).end(); };
    if (!origin || closed || req.headers.host !== origin.slice("http://".length) ||
        req.headers.origin || req.headers["sec-fetch-site"]) return reject(403);
    if (req.method !== "GET") return reject(405);
    const screen = req.url === "/__dev-ui/screenshot";
    if (!screen && req.url !== "/__dev-ui/snapshot") return reject(404);
    const provided = req.headers["x-equaxis-dev-inspect-token"];
    if (typeof provided !== "string" || !/^[a-f0-9]{64}$/.test(provided) || !token ||
        !timingSafeEqual(Buffer.from(provided), Buffer.from(token))) return reject(401);
    if (busy) return reject(409);
    busy = true;
    token = ""; // Consume synchronously, even if capture or rotation fails.
    try {
      rotate();
      const win = getWindow();
      if (!win || win.isDestroyed()) return reject(503);
      const contents = win.webContents;
      const url = contents.getURL();
      if (!isTrustedAppOrigin(url, { isPackaged, env }) || contents.isLoadingMainFrame()) return reject(403);
      const frame = contents.mainFrame;
      const data = screen ? await captureMasked(contents) : JSON.stringify({
        ...await contents.executeJavaScriptInIsolatedWorld(readOnlyWorld, [{ code: readSnapshot }]),
        zoom: contents.getZoomFactor()
      }, (_key, value) => typeof value === "string" ? redactSecretText(value, { mode: "full" }) : value);
      if (closed || contents.isDestroyed() || contents.mainFrame !== frame || contents.isLoadingMainFrame() ||
          contents.getURL() !== url) return reject(409);
      res.setHeader("Content-Type", screen ? "image/png" : "application/json; charset=utf-8");
      res.end(data);
    } catch {
      // catch-ok: never send Electron error details or sensitive content to an inspector client.
      reject(503);
    } finally {
      busy = false;
    }
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No loopback address for inspector");
    origin = "http://127.0.0.1:" + address.port;
    rotate();
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    descriptor,
    close() {
      closed = true;
      token = "";
      server.close();
      server.closeAllConnections();
      fs.rmSync(descriptor, { force: true });
    }
  };
}
