import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { launchHeadlessBrowser } from "./headless-chromium.mjs";
import { BrowserController } from "../../src/browser-runtime.mjs";
import { inspectPreviewPage } from "../../src/preview-inspect.mjs";

const server = createServer((_req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(`<!doctype html><title>Disclosure checks</title>
    <details data-testid="closed"><summary>Closed</summary>Inner text</details>
    <details id="blank"><summary>Empty</summary></details>
    <details id="open" open><summary>Open</summary><p>Already visible</p></details>
    <button id="toggle" aria-expanded="false" aria-controls="panel">Toggle</button>
    <div hidden id="panel"></div>
    <form><button aria-expanded="false" id="submit">Submit</button></form>
    <script>
      const toggle = document.querySelector('#toggle'), panel = document.querySelector('#panel');
      toggle.onclick = () => {
        const show = toggle.getAttribute('aria-expanded') === 'false';
        toggle.setAttribute('aria-expanded', String(show));
        panel.hidden = !show;
        if (show) setTimeout(() => panel.textContent = 'Lazy content', 60);
      };
      document.querySelector('#submit').onclick = e => { e.preventDefault(); document.title = 'submitted'; };
    </script>`);
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = "http://127.0.0.1:" + server.address().port + "/";
let browser;
try {
  browser = await launchHeadlessBrowser();
  const page = await browser.newPage();
  const session = await page.context().newCDPSession(page);
  const controller = new BrowserController();
  controller.session = { isOpen: true, send: (method, params) => session.send(method, params) };
  const result = await inspectPreviewPage(controller, { url, expandCollapsibles: true });
  const [closed, blank, open, lazy, submit] = result.snapshot.collapsibles;
  assert.equal(closed.contentPreviewAfterExpand, "Inner text");
  assert.equal(blank.emptyWhenExpanded, true);
  assert.equal(open.expandedBefore, true);
  assert.equal(lazy.contentPreviewAfterExpand, "Lazy content");
  assert.equal(submit.expandedAfter, false);
  assert.equal(await page.title(), "Disclosure checks");
  assert.match(result.summary, /emptyWhenExpanded/);
  const passive = await controller.snapshot({ includeCollapsibles: true });
  assert.deepEqual(passive.collapsibles.map(item => item.expandedAfter), [false, false, true, false, false]);
  assert.equal((await controller.snapshot()).collapsibles, undefined);
  await assert.rejects(controller.snapshot({ expandCollapsibles: ["details", "["] }), /Could not inspect/);
  await controller.snapshot({ expandCollapsibles: [closed.selector], restoreCollapsed: false });
  assert.equal(await page.locator("details[open]").count(), 2);
  assert.equal(await page.locator("#blank[open]").count(), 0);
  console.log("Real Chromium verified passive inspection, selective expansion, lazy loading, restoration and form exclusion.");
} finally {
  await browser?.close();
  server.close();
}
