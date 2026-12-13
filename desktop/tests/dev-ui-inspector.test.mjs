import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadMainModule } from "./load-main.mjs";

const { startDevUiInspector } = await loadMainModule("dev-ui-inspector");
const env = { EQUAXIS_DEV_UI_INSPECT: "1" };

test("dev inspection requires both a verified development build and explicit opt-in", async () => {
  for (const options of [{ isPackaged: true, env }, { env }, { isPackaged: false, env: {} },
    { isPackaged: false, env: { EQUAXIS_DEV_UI_INSPECT: "true" } }]) {
    assert.equal(await startDevUiInspector(options), null);
  }
});

test("inspector is loopback only, consumes tokens, refuses arbitrary input and fails closed on capture", async t => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-inspector-"));
  const secret = "sk-" + "a".repeat(48);
  let url = "equaxis://app/index.html";
  const removed = [];
  const contents = {
    isDestroyed: () => false, isLoadingMainFrame: () => false, mainFrame: {},
    getURL: () => url, getZoomFactor: () => 1.25,
    async executeJavaScriptInIsolatedWorld(_id, [script]) {
      assert.ok(!script.code.includes("arbitrary"));
      return { text: "public " + secret };
    },
    async insertCSS(css) {
      assert.match(css, /provider-editor/);
      assert.match(css, /password/);
      assert.match(css, /data-sensitive/);
      return "mask";
    },
    async capturePage() { throw new Error("capture interrupted " + secret); },
    async removeInsertedCSS(key) { removed.push(key); }
  };
  const inspector = await startDevUiInspector({
    env, userData, isPackaged: false, getWindow: () => ({ isDestroyed: () => false, webContents: contents })
  });
  t.after(() => {
    inspector.close();
    assert.equal(fs.existsSync(inspector.descriptor), false);
    fs.rmSync(userData, { recursive: true, force: true });
  });
  const identity = () => JSON.parse(fs.readFileSync(inspector.descriptor, "utf8"));
  const { origin, token } = identity();
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(token.length, 64);
  if (process.platform !== "win32") assert.equal(fs.statSync(inspector.descriptor).mode & 0o777, 0o600);
  const call = (route = "snapshot", auth = token, method = "GET", headers = {}) =>
    fetch(origin + "/__dev-ui/" + route, { method, headers: { "X-Equaxis-Dev-Inspect-Token": auth, ...headers } });
  assert.equal((await call("snapshot", "invalid")).status, 401);
  assert.equal((await call("snapshot", token, "POST")).status, 405);
  assert.equal((await call("snapshot?arbitrary=1")).status, 404);
  assert.equal((await call("evaluate")).status, 404);
  assert.equal((await call("snapshot", token, "GET", { Origin: "http://localhost" })).status, 403);
  const valid = await call();
  assert.equal(valid.status, 200);
  const body = await valid.json();
  assert.equal(body.zoom, 1.25);
  assert.ok(body.text.includes("public") && !body.text.includes(secret));
  assert.equal((await call()).status, 401);
  const failure = await call("screenshot", identity().token);
  assert.equal(failure.status, 503);
  assert.equal(await failure.text(), "");
  assert.deepEqual(removed, ["mask"]);
  url = "https://example.invalid/";
  assert.equal((await call("snapshot", identity().token)).status, 403);
});
