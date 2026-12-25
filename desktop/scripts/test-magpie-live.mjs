/**
 * Opt-in, billable end-to-end smoke test for a local Magpie endpoint.
 * npm --prefix desktop run build && npm --prefix desktop run test:magpie
 * Add --queue for the approval, reload and ordered delivery workflow.
 * The default checks use the shipped renderer, main process and real Pi CLI.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron } from "@playwright/test";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const entry = path.join(desktop, "dist/main/index.mjs");
assert.ok(fs.existsSync(entry), "Build desktop before running test:magpie");
const source = path.join(os.homedir(), ".equaxis", "agent");
function config(name) {
  const file = path.join(source, name + ".json");
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}
const provider = config("models").providers?.magpie;
const settings = config("settings");
const model = process.env.EQUAXIS_LIVE_MODEL || settings.defaultModel;
assert.ok(provider?.baseUrl && provider.models?.some(m => m.id === model),
  "Please configure Magpie and select an existing model using EQUAXIS_LIVE_MODEL");
const queueCheck = process.argv.includes("--queue");
const defaultModel = !queueCheck && settings.defaultProvider === "magpie" &&
  provider.models.some(m => m.id === settings.defaultModel) ? settings.defaultModel : model;
const endpoint = new URL(provider.baseUrl);
assert.ok(["http:", "https:"].includes(endpoint.protocol) &&
  ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname) &&
  !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash,
  "This test only supports loopback Magpie URLs without embedded credentials");
const ref = provider.apiKey?.trim() || "";
const envName = ref.match(/^\$\{(\w+)\}$/)?.[1];
const key = process.env.MAGPIE_API_KEY || process.env[envName ?? ref] ||
  (!envName && !ref.startsWith("!") && !/^[A-Z_]+_KEY$/.test(ref) ? ref : "");
assert.ok(key, "Set MAGPIE_API_KEY in the environment to use this test");

const base = fs.realpathSync(os.tmpdir());
const root = fs.mkdtempSync(path.join(base, "equaxis-magpie-"));
const cwd = path.join(root, "demo");
const home = path.join(root, "home");
const agent = path.join(home, ".equaxis", "agent");
let app;
try {
  fs.mkdirSync(cwd);
  fs.mkdirSync(agent, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd, stdio: "ignore", windowsHide: true });
  fs.writeFileSync(path.join(agent, "models.json"), JSON.stringify({
    providers: { magpie: {
      name: "Magpie", api: provider.api, baseUrl: endpoint.href, compat: provider.compat,
      apiKey: "MAGPIE_API_KEY", models: provider.models.filter(m => m.id === model || m.id === defaultModel)
    } }
  }));
  fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify({
    defaultProvider: "magpie", defaultModel, defaultThinkingLevel: "low"
  }));
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, EQUAXIS_HOME: home,
    EQUAXIS_E2E_HOME: home, EQUAXIS_E2E_CWD: cwd, EQUAXIS_E2E_DISABLE_TRAY: "1",
    EQUAXIS_E2E_AGENT_CLI: path.resolve(desktop, "../scripts/equaxis.mjs"),
    EQUAXIS_AGENT_DIR: agent, PI_CODING_AGENT_DIR: agent, MAGPIE_API_KEY: key
  };
  delete env.EQUAXIS_MAGPIE_CONFIG;
  delete env.ELECTRON_RUN_AS_NODE;
  console.log(queueCheck ? "Live Magpie queue and approval run. Provider charges may apply." :
    "Starting two live Magpie checks. Provider charges may apply.");
  app = await _electron.launch({
    executablePath: createRequire(import.meta.url)("electron"),
    args: [entry, "--disable-background-timer-throttling", "--disable-renderer-backgrounding"],
    cwd, env
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(20000);
  const byId = name => page.getByTestId(name);
  const openSettings = async name => {
    await page.getByRole("button", { name: /打开设置|Open settings/i }).first().click();
    await byId("settings-tab-" + name).click();
  };
  await byId("composer-textarea").waitFor();
  if (queueCheck) {
    const { checkQueue } = await import("./magpie-queue-workflow.mjs");
    await checkQueue({ page, byId, openSettings, cwd, agent, model });
  } else {
    await checkChat();
  }

  async function checkChat() {
    await openSettings("models");
    await byId("model-reply-check").click();
    await byId("confirm-reply-check").click();
    const result = byId("reply-check-result");
    await result.waitFor({ timeout: 60000 });
    assert.equal(await result.getAttribute("data-ok"), "true", "Verification code was not returned");
    console.log((await result.innerText()).replace(/\s+/g, " "));
    await page.keyboard.press("Escape");

    await page.getByText(/^(对话|Chat)$/i).first().click();
    if (model !== defaultModel) {
      const button = byId("composer-model-btn").first();
      await button.click();
      const choices = page.locator("[data-model-choice]");
      const expectedId = "magpie/" + model;
      const index = await choices.evaluateAll((nodes, key) =>
        nodes.findIndex(n => n.getAttribute("data-model-choice") === key), expectedId);
      assert.ok(index >= 0, "Configured route is missing in the model picker");
      await choices.nth(index).click();
      assert.equal(await button.getAttribute("title"), expectedId);
    }
    const nonce = randomBytes(6).toString("hex");
    await byId("composer-textarea").fill(
      "Return just EQ followed by a hyphen and this code. No tools, no explanation. Code " + nonce
    );
    await byId("composer-send-btn").click();
    await page.getByText("EQ-" + nonce, { exact: true }).first().waitFor({ timeout: 80000 });
    await byId("composer-stop-btn").waitFor({ state: "hidden" });
    const metaInfo = byId("assistant-msg-meta-info").first();
    await metaInfo.waitFor();
    assert.match((await metaInfo.getAttribute("title")) ?? "", /\btok\b/i, "Assistant usage metadata is missing");
    await openSettings("usage");
    await page.locator('[data-testid="usage-chat"]:not([data-tokens="0"])').waitFor();
    const tokens = Number(await byId("usage-chat").getAttribute("data-tokens"));
    assert.ok(tokens > 0, "Chat usage is missing");
    assert.equal(await byId("usage-code").getAttribute("data-tokens"), "0");
    // Never rely solely on the model label displayed by the picker.
    const sessions = path.join(agent, "sessions");
    const assistant = fs.readdirSync(sessions, { recursive: true })
      .filter(name => name.endsWith(".jsonl"))
      .flatMap(name => fs.readFileSync(path.join(sessions, name), "utf8").trim().split(/\r?\n/))
      .map(line => JSON.parse(line).message)
      .find(message => message?.role === "assistant");
    assert.equal(assistant?.provider, "magpie");
    assert.equal(assistant.model, model, "First turn reset the selected model");
    assert.equal(assistant.usage.totalTokens, tokens, "Usage card differs from session JSONL");
    const rows = byId("usage-model-row");
    await rows.first().waitFor();
    const attribution = await rows.evaluateAll(items => items.map(node => ({
      provider: node.dataset.provider, model: node.dataset.model, tokens: Number(node.dataset.tokens)
    })));
    assert.deepEqual(attribution, [{ provider: "magpie", model, tokens }], "Incorrect per-model usage");
    assert.ok(await byId("usage-model-export").isEnabled(), "Model usage export is unavailable");
    console.log(JSON.stringify({ provider: "magpie", defaultModel, model, chatTokens: tokens, codeTokens: 0 }));
  }
} finally {
  await app?.close();
  if (path.dirname(root) === base && path.basename(root).startsWith("equaxis-magpie-") &&
      fs.realpathSync(root) === root) {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
