/** Run the fixed inspector expressions and the screenshot mask in a real headless renderer. */
import { launchHeadlessBrowser } from "./headless-chromium.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadMainModule } from "../tests/load-main.mjs";

const { startDevUiInspector } = await loadMainModule("dev-ui-inspector");
const userData = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-inspect-qa-"));
let browser, inspector;
try {
  browser = await launchHeadlessBrowser();
  const page = await browser.newPage({ viewport: { width: 520, height: 480 } });
  const url = "http://127.0.0.1:4173/";
  await page.route(url, route => route.fulfill({ contentType: "text/html", body: `<!doctype html>
    <style>body{margin:0}section,input{display:block;background:red;width:400px;height:40px;border:0;padding:0}</style>
    <section data-sensitive="true"><span>private 1</span></section>
    <section data-testid="provider-editor">private 2</section>
    <section data-testid="form-api-key">private 3</section>
    <section data-testid="secret-label">private 4</section>
    <section data-testid="access-token">private 5</section>
    <section data-testid="credential-box">private 6</section>
    <input type="password" value="private 7">
    <details><summary>public</summary>content</details>` }));
  await page.goto(url);
  const contents = {
    getURL: () => page.url(), isDestroyed: () => false, isLoadingMainFrame: () => false,
    mainFrame: page.mainFrame(), getZoomFactor: () => 1,
    executeJavaScriptInIsolatedWorld: (_world, [{ code }]) => page.evaluate(code),
    insertCSS: content => page.addStyleTag({ content }),
    removeInsertedCSS: style => style.evaluate(el => el.remove()),
    async capturePage() { const png = await page.screenshot(); return { toPNG: () => png }; }
  };
  inspector = await startDevUiInspector({
    userData, isPackaged: false, env: { EQUAXIS_DEV_UI_INSPECT: "1", EQUAXIS_DEV_URL: url },
    getWindow: () => ({ isDestroyed: () => false, webContents: contents })
  });
  const request = async route => {
    const { origin, token } = JSON.parse(fs.readFileSync(inspector.descriptor, "utf8"));
    const result = await fetch(origin + "/__dev-ui/" + route, { headers: { "X-Equaxis-Dev-Inspect-Token": token } });
    assert.equal(result.status, 200);
    return result;
  };
  const snapshot = await (await request("snapshot")).json();
  assert.ok(snapshot.text.includes("public") && !snapshot.text.includes("private"));
  assert.deepEqual(snapshot.collapsibles, [{ tag: "details", expanded: false }]);
  const png = await (await request("screenshot")).arrayBuffer();
  const check = await page.evaluate(async data => {
    const bitmap = new Image();
    bitmap.src = "data:image/png;base64," + data;
    await bitmap.decode();
    const canvas = document.createElement("canvas");
    canvas.height = 480;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bitmap, 0, 0);
    return Array.from({ length: 7 }, (_, i) => [...ctx.getImageData(200, 20 + i * 40, 1, 1).data]);
  }, Buffer.from(png).toString("base64"));
  for (const pixel of check) assert.deepEqual(pixel, [0, 0, 0, 255]);
  assert.equal(await page.locator("section").first().evaluate(el => getComputedStyle(el).filter), "none");
  console.log("Snapshot and PNG checked in a real renderer. Seven private areas were masked and CSS was removed.");
} finally {
  inspector?.close();
  await browser?.close();
  fs.rmSync(userData, { recursive: true, force: true });
}
