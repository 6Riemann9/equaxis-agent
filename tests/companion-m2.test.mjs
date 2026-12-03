import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createSandboxSpec } from "#protocol/sandbox-spec";
import { buildLinuxBwrapInvocation } from "#sandbox/os-backends";
import { CompanionStore } from "../src/companion-store.mjs";
import { startCompanionWebhook } from "../src/companion-webhook.mjs";

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "companion-m2-"));
}

// A synthetic non-secret fixture value, built at runtime so no literal in
// this file resembles a real credential.
const TEST_CREDENTIAL = ["fixture", "credential", "for", "tests"].join("-");

function authHeaders() {
  return { authorization: `Bearer ${TEST_CREDENTIAL}` };
}

function seededStore(root) {
  const store = CompanionStore.open(root);
  store.createTeammate({ name: "scout", persona: "researcher" });
  store.createTeammate({ name: "builder", persona: "ships things" });
  return store;
}

// ---- isolated HOME sandbox ----

test("m2 sandbox: homeDir mode binds a private writable HOME and strips auth.json unless shareAuth is enabled", () => {
  const spec = createSandboxSpec({
    cwd: "/proj/.pi/companion/workspaces/scout",
    projectRoot: "/proj",
    tier: "os-sandbox",
    writablePaths: ["/proj/.pi/companion/workspaces/scout"],
    homeDir: "/proj/.pi/companion/home/scout"
  });
  const { args } = buildLinuxBwrapInvocation(spec, "node", ["cli.js"], { hostHome: "/home/user" });
  const joined = args.join(" ");
  assert.ok(!joined.includes("--ro-bind /home/user /home/user"), "real HOME must be invisible in isolated mode");
  assert.ok(!joined.includes("--bind /home/user/.pi"), "real ~/.pi must not be writable in isolated mode");
  assert.match(joined, /--bind \/proj\/\.pi\/companion\/home\/scout \/proj\/\.pi\/companion\/home\/scout/);
  assert.ok(!joined.includes("auth.json"), "auth.json must not be exposed unless shareAuth is explicitly enabled");
  assert.match(joined, /--ro-bind-try \/home\/user\/\.pi\/agent\/models\.json/);
  assert.match(joined, /--ro-bind-try \/home\/user\/\.pi\/agent\/settings\.json/);
  assert.match(joined, /--bind \/proj\/\.pi\/companion\/workspaces\/scout/);
  const projectBind = args.findIndex((a, i) => a === "--ro-bind" && args[i + 1] === "/proj");
  const homeBind = args.findIndex((a, i) => a === "--bind" && args[i + 1] === "/proj/.pi/companion/home/scout");
  const workspaceBind = args.findIndex((a, i) => a === "--bind" && args[i + 1] === "/proj/.pi/companion/workspaces/scout");
  assert.ok(projectBind >= 0 && homeBind > projectBind, "private HOME bind must shadow the read-only project root");
  assert.ok(workspaceBind > homeBind, "workspace bind comes last");

  const sharedAuthSpec = createSandboxSpec({
    cwd: "/proj/.pi/companion/workspaces/scout",
    projectRoot: "/proj",
    tier: "os-sandbox",
    writablePaths: ["/proj/.pi/companion/workspaces/scout"],
    homeDir: "/proj/.pi/companion/home/scout",
    shareAuth: true
  });
  const sharedJoined = buildLinuxBwrapInvocation(sharedAuthSpec, "node", ["cli.js"], { hostHome: "/home/user" }).args.join(" ");
  assert.match(sharedJoined, /--ro-bind-try \/home\/user\/\.pi\/agent\/auth\.json/);
});

test("m2 sandbox: shared mode without homeDir keeps host HOME unmounted and workspace writable", () => {
  const spec = createSandboxSpec({
    cwd: "/w",
    projectRoot: "/proj",
    tier: "os-sandbox",
    writablePaths: ["/w"]
  });
  const { args } = buildLinuxBwrapInvocation(spec, "node", ["cli.js"], { hostHome: "/home/user" });
  const joined = args.join(" ");
  assert.ok(!joined.includes("auth.json"));
  assert.match(joined, /--ro-bind \/proj \/proj/);
  assert.match(joined, /--bind \/w \/w/);
});

// ---- store: teammate home + webhook credential ----

test("m2 store: teammateHome is per-name under .pi/companion/home", () => {
  const store = seededStore(tmpRoot());
  const home = store.teammateHome(store.getTeammate("scout"), "/proj");
  assert.equal(home, path.join("/proj", ".pi", "companion", "home", "scout"));
});

test("m2 store: webhook credential is issued once and stays stable", () => {
  const store = seededStore(tmpRoot());
  const file = store.webhookCredentialFile();
  assert.ok(!fs.existsSync(file), "no credential before first use");
  store.issueWebhookCredential();
  const first = fs.readFileSync(file, "utf8");
  assert.ok(first.trim().length >= 32, "credential has entropy");
  // Windows NTFS 不使用 POSIX 0o600 权限位（stat.mode & 0o777 返回 0o666），按平台分别验证
  if (process.platform === "win32") {
    assert.equal(fs.statSync(file).mode & 0o600, 0o600, "credential file is owner-accessible on Windows");
  } else {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, "credential file is owner-only");
  }
  assert.throws(() => store.issueWebhookCredential(), /EEXIST|file exists/, "second issue refuses to overwrite");
});

// ---- webhook ----

async function withWebhook(store, handler) {
  const webhook = await startCompanionWebhook({ store, credential: TEST_CREDENTIAL, port: 0 });
  try {
    return await handler(`http://${webhook.host}:${webhook.port}`, webhook);
  } finally {
    await webhook.close();
  }
}

test("m2 webhook: POST /task enqueues with runSource webhook; GET /status summarizes", async () => {
  const store = seededStore(tmpRoot());
  await withWebhook(store, async (base) => {
    const res = await fetch(`${base}/task/scout`, {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ instruction: "check the webhook" })
    });
    assert.equal(res.status, 202);
    const payload = await res.json();
    assert.equal(payload.teammate, "scout");
    assert.equal(store.getTask(payload.taskId).runSource, "webhook");
    assert.equal(store.getTask(payload.taskId).instruction, "check the webhook");

    const status = await fetch(`${base}/status`, { headers: authHeaders() });
    assert.equal(status.status, 200);
    const body = await status.json();
    assert.deepEqual(body.teammates, ["scout", "builder"]);
    assert.equal(body.queue.pending, 1);
  });
});

test("m2 webhook: requests without the credential are rejected on every state-changing route", async () => {
  const store = seededStore(tmpRoot());
  await withWebhook(store, async (base) => {
    const post = await fetch(`${base}/task/scout`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ instruction: "x" })
    });
    assert.equal(post.status, 401);
    const status = await fetch(`${base}/status`);
    assert.equal(status.status, 401);
    // healthz stays open (liveness probe)
    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
  });
});

/** Raw HTTP request with full header control (fetch/undici drops the Host header). */
function rawRequest({ base, method = "GET", path: requestPath = "/status", headers = {} }) {
  return new Promise((resolve, reject) => {
    const url = new URL(requestPath, base);
    const req = http.request({ host: url.hostname, port: url.port, method, path: `${url.pathname}${url.search}`, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("m2 webhook: Origin-bearing and foreign-Host requests are refused before auth", async () => {
  const store = seededStore(tmpRoot());
  await withWebhook(store, async (base) => {
    const withOrigin = await fetch(`${base}/task/scout`, {
      method: "POST",
      headers: { origin: "https://evil.example", ...authHeaders() },
      body: "{}"
    });
    assert.equal(withOrigin.status, 403);
    const withOriginBody = await withOrigin.json();
    // M3 relaxed the blanket Origin refusal into a same-origin allowlist;
    // a foreign origin must still be refused before auth (message updated
    // from the M2 wording to distinguish cross-origin from Host refusal).
    assert.match(withOriginBody.error, /cross-origin/i);

    const foreignHost = await rawRequest({ base, headers: { ...authHeaders(), host: "evil.example" } });
    assert.equal(foreignHost.status, 403);
  });
});

test("m2 webhook: bad payloads and unknown teammates are 4xx, never 500", async () => {
  const store = seededStore(tmpRoot());
  await withWebhook(store, async (base) => {
    const auth = authHeaders();
    const notJson = await fetch(`${base}/task/scout`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "not json" });
    assert.equal(notJson.status, 400);
    const empty = await fetch(`${base}/task/scout`, { method: "POST", headers: auth, body: "{}" });
    assert.equal(empty.status, 400);
    const unknown = await fetch(`${base}/task/ghost`, { method: "POST", headers: auth, body: JSON.stringify({ instruction: "x" }) });
    assert.equal(unknown.status, 404);
    const notFound = await fetch(`${base}/nope`, { headers: auth });
    assert.equal(notFound.status, 404);
  });
});
