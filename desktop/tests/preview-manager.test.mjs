import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadMainModule, repoRoot } from "./load-main.mjs";

const { PreviewManager } = await loadMainModule("preview-manager");

test("PreviewManager discovers scripts, detects listening URL, buffers logs, and cleans up process tree", async (t) => {
  const tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-preview-test-"));
  const serverScript = path.join(tempWorkspace, "dev-server.mjs");

  fs.writeFileSync(
    serverScript,
    `
console.log("  VITE v6.2.0  ready in 42 ms");
console.log("  ➜  Local:   http://0.0.0.0:43123/");
setInterval(() => {}, 1000);
    `.trim(),
    "utf8"
  );

  fs.writeFileSync(
    path.join(tempWorkspace, "package.json"),
    JSON.stringify({
      name: "preview-fixture",
      scripts: {
        test: "echo test",
        dev: "node dev-server.mjs"
      }
    }),
    "utf8"
  );

  const manager = new PreviewManager({ repoRoot });
  t.after(async () => {
    await manager.dispose();
    fs.rmSync(tempWorkspace, { recursive: true, force: true });
  });

  const initialState = manager.getState(tempWorkspace);
  assert.equal(initialState.status, "stopped");
  assert.equal(initialState.scripts[0]?.name, "dev");

  const events = [];
  const off = manager.onPreviewEvent((state) => events.push(state));

  await manager.start(tempWorkspace, "dev");

  const runningState = await new Promise((resolve, reject) => {
    const deadline = Date.now() + 8000;
    const check = () => {
      const current = manager.getState(tempWorkspace);
      if (current.status === "running" && current.url) {
        resolve(current);
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error(`Timed out waiting for preview URL. State: ${JSON.stringify(current)}`));
        return;
      }
      setTimeout(check, 50);
    };
    check();
  });

  assert.equal(runningState.url, "http://127.0.0.1:43123/");
  assert.ok(runningState.logs.some((entry) => entry.text.includes("ready in 42 ms")));
  assert.ok(events.some((ev) => ev.status === "running"));

  const stopped = await manager.stop(tempWorkspace);
  off();
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.pid, undefined);
});

test("PreviewManager strips sensitive credentials and bridge token from preview child environment", async (t) => {
  const tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-preview-env-"));
  const envProbeScript = path.join(tempWorkspace, "probe-env.mjs");

  fs.writeFileSync(
    envProbeScript,
    `
console.log("ENV_PROBE=" + JSON.stringify({
  bridgeToken: process.env.EQUAXIS_DESKTOP_TOKEN ?? null,
  openai: process.env.OPENAI_API_KEY ?? null,
  anthropic: process.env.ANTHROPIC_API_KEY ?? null,
  awsSecret: process.env.AWS_SECRET_ACCESS_KEY ?? null,
  safeFlag: process.env.EQUAXIS_PREVIEW_SAFE_FLAG ?? null,
  forceColor: process.env.FORCE_COLOR ?? null
}));
console.log("http://127.0.0.1:43129/");
setInterval(() => {}, 1000);
    `.trim(),
    "utf8"
  );

  fs.writeFileSync(
    path.join(tempWorkspace, "package.json"),
    JSON.stringify({
      name: "preview-env-fixture",
      scripts: {
        dev: "node probe-env.mjs"
      }
    }),
    "utf8"
  );

  const prevEnv = {
    EQUAXIS_DESKTOP_TOKEN: process.env.EQUAXIS_DESKTOP_TOKEN,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
    EQUAXIS_PREVIEW_SAFE_FLAG: process.env.EQUAXIS_PREVIEW_SAFE_FLAG
  };
  process.env.EQUAXIS_DESKTOP_TOKEN = "secret-bridge-token";
  process.env.OPENAI_API_KEY = "sk-test-openai";
  process.env.ANTHROPIC_API_KEY = "sk-ant-test";
  process.env.AWS_SECRET_ACCESS_KEY = "aws-secret";
  process.env.EQUAXIS_PREVIEW_SAFE_FLAG = "kept";

  const manager = new PreviewManager({ repoRoot });
  t.after(async () => {
    await manager.dispose();
    fs.rmSync(tempWorkspace, { recursive: true, force: true });
    for (const [key, val] of Object.entries(prevEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });

  await manager.start(tempWorkspace, "dev");

  const probeLog = await new Promise((resolve, reject) => {
    const deadline = Date.now() + 8000;
    const poll = () => {
      const state = manager.getState(tempWorkspace);
      const hit = state.logs.find((entry) => entry.text.includes("ENV_PROBE="));
      if (hit) {
        resolve(hit.text);
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error(`Timed out waiting for ENV_PROBE log. State: ${JSON.stringify(state)}`));
        return;
      }
      setTimeout(poll, 50);
    };
    poll();
  });

  const payload = JSON.parse(probeLog.slice(probeLog.indexOf("ENV_PROBE=") + "ENV_PROBE=".length));
  assert.equal(payload.bridgeToken, null);
  assert.equal(payload.openai, null);
  assert.equal(payload.anthropic, null);
  assert.equal(payload.awsSecret, null);
  assert.equal(payload.safeFlag, "kept");
  assert.equal(payload.forceColor, "0");
});
