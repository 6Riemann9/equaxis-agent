/** Opt-in, billable CLI + desktop cold-restart check against a loopback Magpie provider. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { launchHeadlessBrowser } from "./headless-chromium.mjs";

const self = fileURLToPath(import.meta.url);
const desktop = path.resolve(path.dirname(self), "..");
const repo = path.dirname(desktop);
const cli = path.join(repo, "scripts/equaxis.mjs");
const bridge = path.join(desktop, "dist/main/bridge-server.mjs");
const nonce = () => randomBytes(6).toString("hex");
const prompt = code => "Do not use any tools. Reply with exactly this string, preserving case: EQ-" + code;
const config = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name + ".json"), "utf8").replace(/^\uFEFF/, ""));
const write = (dir, name, data) => fs.writeFileSync(path.join(dir, name + ".json"), JSON.stringify(data), { mode: 0o600 });
const verify = (source, reply, model, code) => {
  assert.equal(reply?.provider, "magpie", source + " returned a different provider");
  assert.equal(reply.model, model, source + " returned a different model");
  assert.ok(reply.usage?.totalTokens > 0, source + " returned no usage");
  assert.ok(reply.content.filter(c => c.type === "text").map(c => c.text).join("").trim() === "EQ-" + code,
    source + " did not return the expected code (stop: " + reply.stopReason + ")");
  console.log(JSON.stringify({ source, requested: model, actual: reply.model, provider: reply.provider,
    tokens: reply.usage.totalTokens, verified: true }));
};

function checkCli(cwd, env, model) {
  const code = nonce();
  const run = spawnSync(process.execPath, [cli, "--no-banner", "--mode", "json", "--no-session",
    "--provider", "magpie", "--model", model, "--thinking", "low", "--print", prompt(code)],
    { cwd, env, windowsHide: true, encoding: "utf8", maxBuffer: 16_000_000, timeout: 100_000 });
  assert.equal(run.status, 0, "CLI failed for " + model + " (check the local Magpie service)");
  const events = run.stdout.trim().split(/\r?\n/).filter(line => line.startsWith("{")).map(line => JSON.parse(line));
  const reply = events.findLast(event => event.type === "message_end" && event.message?.role === "assistant")?.message;
  verify("cli", reply, model, code);
}

function launch() {
  assert.ok(fs.existsSync(bridge), "Build the desktop first");
  const source = path.join(os.homedir(), ".equaxis", "agent");
  const provider = config(source, "models").providers?.magpie;
  const settings = config(source, "settings");
  const skills = process.argv.includes("--skills");
  const models = [settings.defaultModel, skills ? settings.defaultModel : process.env.EQUAXIS_LIVE_MODEL];
  assert.ok(settings.defaultProvider === "magpie" && (skills || models[0] !== models[1]) &&
    models.every(id => id && provider?.models?.some(m => m.id === id)),
    "Select a default Magpie model and, for restart checks, set EQUAXIS_LIVE_MODEL to another configured Magpie ID");
  const endpoint = new URL(provider.baseUrl);
  assert.ok(["http:", "https:"].includes(endpoint.protocol) && ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname) &&
    !endpoint.search && !endpoint.hash && !endpoint.username && !endpoint.password, "A loopback Magpie URL is required");
  const ref = provider.apiKey?.trim() || "";
  const variable = ref.match(/^\$\{(\w+)\}$/)?.[1];
  const key = process.env.MAGPIE_API_KEY || process.env[variable ?? ref] ||
    (!variable && !ref.startsWith("!") && !/^[A-Z_]+_KEY$/.test(ref) ? ref : "");
  assert.ok(key, "Set MAGPIE_API_KEY for this run");
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "equaxis-live-restart-"));
  const cwd = path.join(root, "project");
  const home = path.join(root, "home");
  const agent = path.join(home, ".equaxis", "agent");
  const env = { ...process.env, HOME: home, USERPROFILE: home, EQUAXIS_HOME: home, EQUAXIS_E2E_HOME: home,
    EQUAXIS_E2E_CWD: cwd, EQUAXIS_E2E_AGENT_CLI: cli, EQUAXIS_AGENT_DIR: agent, PI_CODING_AGENT_DIR: agent,
    MAGPIE_API_KEY: key };
  for (const name of ["ELECTRON_RUN_AS_NODE", "EQUAXIS_MAGPIE_CONFIG", "EQUAXIS_PROJECT_ROOT", "EQUAXIS_DEV_URL"]) delete env[name];
  try {
    fs.mkdirSync(agent, { recursive: true });
    fs.mkdirSync(cwd);
    write(agent, "models", { providers: { magpie: { api: provider.api, compat: provider.compat,
      baseUrl: endpoint.href, apiKey: "MAGPIE_API_KEY", models: provider.models.filter(m => models.includes(m.id)) } } });
    write(agent, "settings", { defaultProvider: "magpie", defaultModel: models[0], defaultThinkingLevel: "low" });
    write(path.dirname(agent), "desktop-settings", { version: 1, code: { recoverTextQueueOnReload: true },
      appearance: { locale: "zh", theme: "dark", brandTheme: "obsidian" } });
    console.log("Running billable Magpie checks in an isolated project.");
    if (process.argv.includes("--compact") || process.argv.includes("--edit-lifecycle")) {
      const phase=process.argv.includes("--compact")?"compact":"edit-lifecycle";
      const result=spawnSync(process.execPath,[self,"--isolated",phase,...models],{
        env,cwd,windowsHide:true,stdio:["ignore","inherit","inherit"],timeout:240_000
      });
      assert.equal(result.status,0,phase+" failed");
      return;
    }
    if (process.argv.includes("--schedule-approval")) {
      write(path.dirname(agent),"desktop-settings",{notifications:{enabled:false},appearance:{locale:"zh",theme:"light"}});
      for (const phase of ["approval-deny","approval-create","approval-restart"]) {
        const result=spawnSync(process.execPath,[self,"--isolated",phase,...models],{
          env,cwd,windowsHide:true,stdio:["ignore","inherit","inherit"],timeout:240_000
        });
        assert.equal(result.status,0,"Desktop "+phase+" failed");
      }
      return;
    }
    if (process.argv.includes("--roadmap")) {
      const run = spawnSync(process.execPath,[self,"--isolated","roadmap",...models],{
        env, cwd, windowsHide:true, stdio:["ignore","inherit","inherit"],timeout:600_000
      });
      assert.equal(run.status,0,"Roadmap checks failed");
      const check = spawnSync(process.execPath,[self,"--isolated","review",...models],{
        env,cwd,windowsHide:true,stdio:["ignore","inherit","inherit"],timeout:120_000
      });
      assert.equal(check.status,0,"Desktop review failed");
      return;
    }
    if (!skills && !process.argv.includes("--desktop-only")) for (const model of models) checkCli(cwd, env, model);
    const codes = [nonce(), nonce()];
    for (const phase of skills ? ["skills", "remove", "history"] : ["prepare", "resume"]) {
      const run = spawnSync(process.execPath, [self, "--isolated", phase, ...models, ...codes], {
        env, cwd, windowsHide: true, stdio: ["ignore", "inherit", "inherit"], timeout: skills ? 360_000 : 180_000
      });
      assert.equal(run.status, 0, "Desktop " + phase + " failed");
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
}

async function desktopPhase(phase, firstModel, secondModel, first, second) {
  const cwd = process.cwd();
  const home = os.homedir();
  const agent = path.join(home, ".equaxis", "agent");
  assert.equal(process.env.EQUAXIS_AGENT_DIR, agent);
  assert.equal(path.basename(path.dirname(home)).startsWith("equaxis-live-restart-"), true);
  assert.equal(cwd, path.join(path.dirname(home), "project"));
  if (phase==="edit-lifecycle") {
    const {checkEdits}=await import("./test-roadmap-live.mjs");
    return checkEdits({cli,cwd,model:firstModel,nonce,verify});
  }
  if (phase==="compact") {
    const {checkCompaction}=await import("./test-roadmap-live.mjs");
    return checkCompaction({agent,cwd,model:firstModel,nonce,verify});
  }
  if (phase === "roadmap") {
    const {runRoadmapChecks}=await import("./test-roadmap-live.mjs");
    return runRoadmapChecks({home,cwd,cli,nonce,write,firstModel,secondModel,verify,prompt});
  }
  const skillRunner = phase === "skills" ? await import("./test-skills-live.mjs") : null;
  const fixtures = skillRunner?.installSkills(home, cwd, nonce);
  const { startDesktopBridgeServer } = await import(pathToFileURL(bridge).href);
  const server = await startDesktopBridgeServer({ port: 0, defaultCwd: cwd, desktopRoot: desktop, repoRoot: repo,
    autoStartCompanionWorker: false, autoStartScheduleRunner: false });
  let browser, page;
  let stage = "launch";
  const runtime = server.runtime;
  try {
    browser = await launchHeadlessBrowser();
    page = await browser.newPage({ viewport: { width: 1320, height: 860 } });
    page.setDefaultTimeout(15_000);
    const id = name => page.getByTestId(name).first();
    await page.goto(server.url);
    const input = id("composer-textarea");
    stage = "open composer";
    await input.waitFor();
    await id("composer-model-btn").waitFor();
    const sessions = () => runtime.sessionsList({ cwd });
    const read = async () => {
      const list = await sessions();
      const saved = list.filter(s => fs.existsSync(s.path));
      assert.equal(saved.length, 1, "Expected one persisted session");
      const messages = fs.readFileSync(saved[0].path, "utf8").split(/\r?\n/).filter(Boolean)
        .map(line => JSON.parse(line).message).filter(Boolean);
      return { owner: saved[0], users: messages.filter(m => m.role === "user"), replies: messages.filter(m => m.role === "assistant") };
    };
    const done = async code => {
      stage = "reply";
      await page.getByText("EQ-" + code, { exact: true }).first().waitFor({ timeout: 90_000 });
      stage = "end of turn";
      await id("composer-stop-btn").waitFor({ state: "hidden", timeout: 60_000 });
    };
    if (phase.startsWith("approval")) {
      const {checkApproval}=await import("./test-roadmap-live.mjs");
      await checkApproval({page,input,id,runtime,cwd,home,phase,nonce,model:firstModel,setStage:name=>{stage=name;}});
    } else if (phase === "review") {
      const {reviewRoadmap}=await import("./test-roadmap-live.mjs");
      await reviewRoadmap({page,id,runtime,cwd,home,setStage:name=>{stage=name;}});
    } else if (phase === "remove" || phase === "history") {
      const { checkProjectHistory } = await import("./test-skills-live.mjs");
      await checkProjectHistory({ page, id, phase, runtime, agent, setStage: name => { stage = name; } });
    } else if (skillRunner) {
      await skillRunner.checkSkills({ page, id, input, fixtures, read, done, model: firstModel, verify,
        setStage: name => { stage = name; } });
    } else if (phase === "prepare") {
      stage = "first prompt";
      await input.fill(prompt(first));
      await id("composer-send-btn").click();
      await done(first);
      const { owner, users, replies } = await read();
      assert.equal(users.length, 1);
      verify("desktop", replies.at(-1), firstModel, first);
      const { id: sid, path: file, cwd: project } = owner;
      const result = await runtime.sessionPendingQueuesSave({
        id: sid, expectedRevision: null, snapshot: { id: sid, cwd: project, path: file,
          items: [{ sessionId: sid, id: "q-" + nonce(), text: prompt(second), createdAt: Date.now() }] }
      });
      assert.ok(result.revision, "Text queue was not saved");
    } else {
      assert.equal(phase, "resume");
      stage = "restored state";
      await page.locator('[data-testid="queue-state"][data-hold="restored"]').waitFor();
      stage = "restored transcript";
      await page.getByText("EQ-" + first, { exact: true }).first().waitFor();
      stage = "model picker";
      const button = id("composer-model-btn");
      await button.click();
      const menu = id("composer-model-menu");
      await menu.waitFor();
      const key = "magpie/" + secondModel;
      const choices = page.locator("[data-model-choice]");
      await page.waitForFunction(expected => [...document.querySelectorAll("[data-model-choice]")]
        .some(n => n.getAttribute("data-model-choice") === expected), key).catch(async () => {
          const available = await choices.evaluateAll(nodes => nodes.map(n => n.getAttribute("data-model-choice")));
          throw new Error("Missing route in picker: " + JSON.stringify(available));
        });
      const index = await choices.evaluateAll((nodes, choice) => nodes.findIndex(n =>
        n.getAttribute("data-model-choice") === choice), key);
      assert.ok(index >= 0, "Second model is missing from the picker");
      stage = "change model";
      await choices.nth(index).click();
      await page.waitForFunction(expected => document.querySelector('[data-testid="composer-model-btn"]')
        ?.getAttribute("title") === expected, key);
      assert.equal((await read()).users.length, 1, "Messages were replayed before approval");
      assert.equal((await runtime.sessionPendingQueuesGet()).length, 1);
      stage = "resume";
      await id("queue-toggle-pause").click();
      await done(second);
      const { users, replies } = await read();
      assert.equal(users.length, 2, "Duplicate or missing delivery");
      assert.equal(replies.length, 2);
      verify("desktop-after-restart", replies[1], secondModel, second);
      assert.deepEqual(await runtime.sessionPendingQueuesGet(), []);
      console.log("Two separate processes, paused recovery, manual resume, exactly one queued delivery.");
    }
  } catch (error) {
    const state = await page?.evaluate(() => ({
      hold: document.querySelector('[data-testid="queue-state"]')?.getAttribute("data-hold"),
      menu: !!document.querySelector('[data-testid="composer-model-menu"]'),
      focus: document.activeElement?.getAttribute("data-testid"),
      model: document.querySelector('[data-testid="composer-model-btn"]')?.getAttribute("title"),
      stop: !!document.querySelector('[data-testid="composer-stop-btn"]')
    })).catch(() => null);
    console.error("Isolated desktop stage", stage, JSON.stringify(state));
    throw error;
  } finally {
    await browser?.close();
    await server.close();
  }
}

if (process.argv[2] === "--isolated") {
  try {
    await desktopPhase(...process.argv.slice(3));
  } catch (error) {
    const reason = String(error?.message ?? "unknown").split("\n")[0].replaceAll(process.env.MAGPIE_API_KEY, "[redacted]");
    console.error("Isolated desktop check failed:", reason.slice(0, 180));
    process.exitCode = 1;
  }
} else {
  launch();
}
