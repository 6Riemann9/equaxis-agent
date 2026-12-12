import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_ENSURE_SESSION_TIMEOUT_MS,
  DEFAULT_PI_RPC_READY_TIMEOUT_MS,
  createHubDaemonManager,
  resolveEnsureSessionTimeoutMs
} from "../src/hub-daemon.mjs";
import { waitForPiRpcReady } from "../src/hub-daemon/rpc-helpers.mjs";

function makeTempDir(t, prefix = "equaxis-hub-local-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 }));
  return dir;
}

async function postHubJson(port, token, reqPath, body) {
  const res = await fetch(`http://127.0.0.1:${port}${reqPath}`, {
    method: "POST",
    headers: {
      "X-Equaxis-Token": token,
      "Content-Type": "application/json",
      "X-Equaxis-Client-Id": "test-client"
    },
    body: JSON.stringify(body)
  });
  return {
    status: res.status,
    json: await res.json()
  };
}

test("Hub 控制面 /sessions/prompt|model|thinking|compact 透传脱敏诊断摘要且不再吞为 Internal server error", async (t) => {
  const dir = makeTempDir(t, "equaxis-hub-err-");
  const stateDir = path.join(dir, "hub-state");
  let nextPromptError = null;
  let nextSetModelError = null;
  let nextThinkingError = null;
  let nextCompactError = null;

  const daemon = createHubDaemonManager({
    stateDir,
    port: 0,
    sessionBackendFactory: () => ({
      async start() {},
      async stop() {},
      isAlive: () => true,
      onEvent: () => () => {},
      onExit: () => () => {},
      async prompt() {
        if (nextPromptError) throw nextPromptError;
        return { disposition: "started" };
      },
      async setModel() {
        if (nextSetModelError) throw nextSetModelError;
        return {};
      },
      async setThinkingLevel() {
        if (nextThinkingError) throw nextThinkingError;
        return "high";
      },
      async compact() {
        if (nextCompactError) throw nextCompactError;
        return { compacted: true };
      }
    })
  });

  const started = await daemon.startDetached({ inProcess: true });
  t.after(async () => {
    await daemon.stop().catch(() => null);
  });

  const token = daemon.readToken();
  const ensured = await postHubJson(started.port, token, "/sessions/ensure", {
    sessionId: "sess-err-1",
    cwd: dir
  });
  assert.equal(ensured.status, 200);
  assert.equal(ensured.json.ok, true);

  // 1) 缺 API key：返回 HTTP 400 + EAUTHREQUIRED（不返回 401 误伤 Hub token，也不返回 Internal server error）
  nextPromptError = new Error("No API key found for qwen4.\n\nUse /login to log into a provider.");
  const noKeyRes = await postHubJson(started.port, token, "/sessions/prompt", {
    sessionId: "sess-err-1",
    message: "hello"
  });
  assert.equal(noKeyRes.status, 400);
  assert.equal(noKeyRes.json.ok, false);
  assert.equal(noKeyRes.json.code, "EAUTHREQUIRED");
  assert.match(noKeyRes.json.error, /No API key found for qwen4/);
  assert.notEqual(noKeyRes.json.error, "Internal server error");

  // 2) 会话繁忙 conflict：保留 already processing 文案供客户端 steer 自动降级识别
  nextPromptError = new Error("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp').");
  const busyRes = await postHubJson(started.port, token, "/sessions/prompt", {
    sessionId: "sess-err-1",
    message: "hello"
  });
  assert.equal(busyRes.status, 409);
  assert.equal(busyRes.json.code, "EBUSY");
  assert.match(busyRes.json.error, /already processing/);

  // 3) 上游连接拒绝：返回 502 + EUPSTREAMUNREACHABLE
  nextPromptError = new Error("connect ECONNREFUSED 127.0.0.1:8080");
  const connRes = await postHubJson(started.port, token, "/sessions/prompt", {
    sessionId: "sess-err-1",
    message: "hello"
  });
  assert.equal(connRes.status, 502);
  assert.equal(connRes.json.code, "EUPSTREAMUNREACHABLE");
  assert.match(connRes.json.error, /ECONNREFUSED/);

  // 4) 敏感凭据与 Hub token 严禁在透传文案中泄漏
  const leakedApiKey = "sk-ant-api03-verysecretvalue1234567890";
  nextPromptError = new Error(`Upstream failure key=${leakedApiKey} hub=${token}`);
  const secretRes = await postHubJson(started.port, token, "/sessions/prompt", {
    sessionId: "sess-err-1",
    message: "hello"
  });
  assert.equal(secretRes.status, 500);
  assert.equal(secretRes.json.code, "EPROMPTFAILED");
  assert.equal(secretRes.json.error.includes(leakedApiKey), false);
  assert.equal(secretRes.json.error.includes(token), false);
  assert.match(secretRes.json.error, /Upstream failure/);

  // 5) setModel / setThinkingLevel / compact 同样透传脱敏错误码与摘要
  nextSetModelError = new Error("Unknown model qwen4/missing");
  const modelRes = await postHubJson(started.port, token, "/sessions/model", {
    sessionId: "sess-err-1",
    provider: "qwen4",
    modelId: "missing"
  });
  assert.equal(modelRes.status, 500);
  assert.equal(modelRes.json.code, "EMODELFAILED");
  assert.match(modelRes.json.error, /Unknown model qwen4\/missing/);

  nextThinkingError = new Error("Unsupported thinking level max");
  const thinkRes = await postHubJson(started.port, token, "/sessions/thinking", {
    sessionId: "sess-err-1",
    thinkingLevel: "max"
  });
  assert.equal(thinkRes.status, 500);
  assert.equal(thinkRes.json.code, "ETHINKINGFAILED");
  assert.match(thinkRes.json.error, /Unsupported thinking level/);

  nextCompactError = new Error("Request timed out during compaction");
  const compactRes = await postHubJson(started.port, token, "/sessions/compact", {
    sessionId: "sess-err-1"
  });
  assert.equal(compactRes.status, 504);
  assert.equal(compactRes.json.code, "ETIMEOUT");
  assert.match(compactRes.json.error, /timed out/);

  // 6) 错误摘要必须脱敏当前 Hub token
  nextPromptError = new Error(`Upstream failed with leaked token ${token} and Authorization: Bearer secret-xyz`);
  const leakedRes = await postHubJson(started.port, token, "/sessions/prompt", {
    sessionId: "sess-err-1",
    message: "hello"
  });
  assert.equal(leakedRes.status, 500);
  assert.equal(leakedRes.json.error.includes(token), false, "诊断摘要不得回传真实 Hub token");

  // 7) /sessions/ensure 危险 CLI 参数必须被白名单拒绝 (400)
  for (const badArgs of [
    ["--eval", "process.exit(1)"],
    ["--extension", "/tmp/evil.ts"],
    ["--model;rm", "-rf"]
  ]) {
    const badEnsure = await postHubJson(started.port, token, "/sessions/ensure", {
      sessionId: "sess-err-bad-args",
      cwd: dir,
      args: badArgs
    });
    assert.equal(badEnsure.status, 400, `args ${JSON.stringify(badArgs)} must be rejected with 400`);
  }

  // 8) /events 与 /sessions/events limit 参数严格按上限 1000 裁剪且正常返回
  const hugeLimitAll = await fetch(`http://127.0.0.1:${started.port}/events?since=0&limit=999999`, {
    headers: { "X-Equaxis-Token": token }
  });
  assert.equal(hugeLimitAll.status, 200);
  assert.equal((await hugeLimitAll.json()).ok, true);

  const hugeLimitSess = await fetch(
    `http://127.0.0.1:${started.port}/sessions/events?sessionId=sess-err-1&since=0&limit=999999`,
    { headers: { "X-Equaxis-Token": token } }
  );
  assert.equal(hugeLimitSess.status, 200);
  assert.equal((await hugeLimitSess.json()).ok, true);
});

test(".pi/extensions/provider.ts 仅为无 apiKey 的本地环回服务商提供占位密钥，绝不触碰远程与已有密钥配置", async (t) => {
  const agentDir = makeTempDir(t, "equaxis-pi-agent-");
  const magpiePath = path.join(agentDir, "missing-magpie.json");
  fs.writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        qwen4: {
          baseUrl: "http://127.0.0.1:8080/v1",
          api: "anthropic-messages",
          models: [{ id: "Qwen4-35B-A3B" }]
        },
        "ollama-v6": {
          baseUrl: "http://[::1]:11434/v1",
          api: "openai-completions",
          models: [{ id: "llama3" }]
        },
        "localhost-svc": {
          baseUrl: "https://localhost:8443/v1",
          api: "openai-completions",
          models: [{ id: "local-m" }]
        },
        "remote-cloud": {
          baseUrl: "https://api.example.com/v1",
          api: "openai-completions",
          models: [{ id: "remote-m" }]
        },
        "local-with-key": {
          baseUrl: "http://127.0.0.1:9000/v1",
          apiKey: "existing-key",
          api: "openai-completions",
          models: [{ id: "m2" }]
        },
        "local-with-oauth": {
          baseUrl: "http://127.0.0.1:9001/v1",
          oauth: "radius",
          models: [{ id: "m3" }]
        }
      }
    }),
    "utf8"
  );

  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevMagpieConfig = process.env.EQUAXIS_MAGPIE_CONFIG;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.EQUAXIS_MAGPIE_CONFIG = magpiePath;

  try {
    const { default: providerExt } = await import(`../.pi/extensions/provider.ts?ts=${Date.now()}`);
    const registered = [];
    const mockPi = {
      registerProvider(id, cfg) {
        registered.push({ id, cfg });
      }
    };
    providerExt(mockPi);

    const byId = new Map(registered.map((item) => [item.id, item.cfg]));
    assert.deepEqual(byId.get("qwen4"), { apiKey: "local" });
    assert.deepEqual(byId.get("ollama-v6"), { apiKey: "local" });
    assert.deepEqual(byId.get("localhost-svc"), { apiKey: "local" });
    assert.equal(byId.has("remote-cloud"), false);
    assert.equal(byId.has("local-with-key"), false);
    assert.equal(byId.has("local-with-oauth"), false);
    assert.equal(byId.has("openai-inprior"), true);
  } finally {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevMagpieConfig === undefined) delete process.env.EQUAXIS_MAGPIE_CONFIG;
    else process.env.EQUAXIS_MAGPIE_CONFIG = prevMagpieConfig;
  }
});

test("Hub Pi RPC 就绪超时对齐 45s+/60s+ 且 /sessions/ensure 504 保留就绪握手诊断而非 Swarm 文案", async (t) => {
  assert.ok(DEFAULT_PI_RPC_READY_TIMEOUT_MS >= 45_000);
  assert.ok(DEFAULT_ENSURE_SESSION_TIMEOUT_MS > DEFAULT_PI_RPC_READY_TIMEOUT_MS);
  assert.ok(resolveEnsureSessionTimeoutMs({ EQUAXIS_PI_RPC_READY_TIMEOUT_MS: "50000" }) >= 65_000);

  const dir = makeTempDir(t, "equaxis-hub-ready-504-");
  const stateDir = path.join(dir, "hub-state");
  const daemon = createHubDaemonManager({
    stateDir,
    port: 0,
    sessionBackendFactory: () => ({
      async start() {
        await waitForPiRpcReady({
          sendRpc: async () => {
            throw new Error("Timeout waiting for Pi RPC response to get_state");
          },
          getStderr: () => "",
          timeoutMs: 150
        });
      },
      async stop() {},
      isAlive: () => false,
      onEvent: () => () => {},
      onExit: () => () => {}
    })
  });

  const started = await daemon.startDetached({ inProcess: true });
  t.after(async () => {
    await daemon.stop().catch(() => null);
  });

  const token = daemon.readToken();
  const res = await postHubJson(started.port, token, "/sessions/ensure", {
    sessionId: "sess-ready-504",
    cwd: dir
  });
  assert.equal(res.status, 504);
  assert.equal(res.json.ok, false);
  assert.equal(res.json.code, "ETIMEOUT");
  assert.match(res.json.error, /Pi RPC readiness handshake failed after 150ms/);
  assert.doesNotMatch(res.json.error, /Swarm operation timed out/i);

  const badModeRes = await postHubJson(started.port, token, "/sessions/ensure", {
    sessionId: "sess-bad-mode",
    cwd: dir,
    permissionMode: "nonexistentMode"
  });
  assert.equal(badModeRes.status, 400);
  assert.equal(badModeRes.json.code, "EINVAL");
  assert.match(badModeRes.json.error, /Invalid permissionMode "nonexistentMode"/);
});

test("/sessions/ensure 后端冷启动因未知模型或未知错误失败时透传脱敏诊断信息（非 Internal server error）", async (t) => {
  const dir = makeTempDir(t, "equaxis-hub-ensure-err-");
  const stateDir = path.join(dir, "hub-state");
  let nextStartError = null;

  const daemon = createHubDaemonManager({
    stateDir,
    port: 0,
    sessionBackendFactory: () => ({
      async start() {
        if (nextStartError) throw nextStartError;
      },
      async stop() {},
      isAlive: () => false,
      onEvent: () => () => {},
      onExit: () => () => {}
    })
  });

  const started = await daemon.startDetached({ inProcess: true });
  t.after(async () => {
    await daemon.stop().catch(() => null);
  });

  const token = daemon.readToken();
  nextStartError = new Error(
    `Pi RPC process exited (code=1, signal=null): Error: Unknown provider "custom-openai" hub=${token}`
  );
  const unknownProviderRes = await postHubJson(started.port, token, "/sessions/ensure", {
    sessionId: "sess-unknown-provider",
    cwd: dir
  });
  assert.equal(unknownProviderRes.status, 400);
  assert.equal(unknownProviderRes.json.ok, false);
  assert.equal(unknownProviderRes.json.code, "EMODELFAILED");
  assert.match(unknownProviderRes.json.error, /Unknown provider "custom-openai"/);
  assert.equal(unknownProviderRes.json.error.includes(token), false, "不得泄漏 Hub token");
  assert.notEqual(unknownProviderRes.json.error, "Internal server error");

  nextStartError = new Error(`Unexpected native bootstrap failure token=${token}`);
  const genericStartRes = await postHubJson(started.port, token, "/sessions/ensure", {
    sessionId: "sess-generic-start-err",
    cwd: dir
  });
  assert.equal(genericStartRes.status, 500);
  assert.equal(genericStartRes.json.ok, false);
  assert.equal(genericStartRes.json.code, "EBACKENDSTART");
  assert.match(genericStartRes.json.error, /Unexpected native bootstrap failure/);
  assert.equal(genericStartRes.json.error.includes(token), false);
  assert.notEqual(genericStartRes.json.error, "Internal server error");
});
