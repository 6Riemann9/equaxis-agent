import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { getWorkspaceTelemetryHub, resetTelemetryHubs } from "../src/extension-runtime-services.mjs";
import { createPiJsonExecutor, resolveExternalApprovalPaths as resolveSubagentExternalPaths } from "../src/subagent-executor.mjs";
import { trustWorkspace } from "../src/workspace-trust.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeTempDir(t, prefix = "equaxis-sbx-ext-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 }));
  return dir;
}

test("BUG-024: swarm.ts 延迟工具无 promptSnippet 不改写 KV Prefix，且 session_start 标记 worker 身份", async (t) => {
  const dir = makeTempDir(t, "equaxis-swarm-ext-");
  const prevHome = process.env.EQUAXIS_HOME;
  const prevSwarmAgent = process.env.EQUAXIS_SWARM_AGENT;
  const prevSwarmId = process.env.EQUAXIS_SWARM_ID;
  const prevTrace = process.env.EQUAXIS_TRACE_ID;
  process.env.EQUAXIS_HOME = path.join(dir, "home");
  process.env.EQUAXIS_SWARM_AGENT = "math-bee";
  process.env.EQUAXIS_SWARM_ID = "swarm-prefix";
  process.env.EQUAXIS_TRACE_ID = "tr-prefix-1";
  t.after(() => {
    resetTelemetryHubs();
    process.env.EQUAXIS_HOME = prevHome;
    if (prevSwarmAgent === undefined) delete process.env.EQUAXIS_SWARM_AGENT;
    else process.env.EQUAXIS_SWARM_AGENT = prevSwarmAgent;
    if (prevSwarmId === undefined) delete process.env.EQUAXIS_SWARM_ID;
    else process.env.EQUAXIS_SWARM_ID = prevSwarmId;
    if (prevTrace === undefined) delete process.env.EQUAXIS_TRACE_ID;
    else process.env.EQUAXIS_TRACE_ID = prevTrace;
  });

  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "swarm.ts")],
    dir,
    path.join(repoRoot, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);

  const swarmExt = loaded.extensions.find((e) => path.basename(e.path) === "swarm.ts");
  assert.ok(swarmExt);

  for (const toolName of ["swarm", "post_message", "read_board", "swarm_wait"]) {
    const tool = swarmExt.tools.get(toolName);
    assert.ok(tool, `${toolName} tool must be registered`);
    assert.equal(tool.definition.defaultActive, false, `${toolName} must remain deferred`);
    assert.equal(
      tool.definition.promptSnippet,
      undefined,
      `${toolName} 不得声明 promptSnippet 以免 tool_search 激活时改写 systemPrompt <tools> 导致 KV Prefix 坍塌`
    );
  }

  const statuses = [];
  const ctx = {
    cwd: dir,
    hasUI: true,
    sessionManager: { getSessionId: () => "swarm-prefix-sess" },
    ui: {
      setStatus: (k, v) => statuses.push({ k, v }),
      notify: () => {}
    }
  };
  for (const h of swarmExt.handlers.get("session_start") ?? []) {
    await h({ type: "session_start" }, ctx);
  }
  const hub = getWorkspaceTelemetryHub(dir);
  const startEvents = hub.query({ source: "swarm", event: "swarm_worker_session_start" });
  assert.equal(startEvents.length, 1);
  assert.equal(startEvents[0].data.agentName, "math-bee");
  assert.equal(startEvents[0].data.swarmId, "swarm-prefix");
  assert.equal(statuses.some((s) => s.k === "sandbox" || s.v.includes("math-bee")), true);

  for (const h of swarmExt.handlers.get("session_shutdown") ?? []) {
    await h({ reason: "quit" }, ctx);
  }
});

test("BUG-020 & BUG-015: sandbox.ts 合并 externalEditRoots 且 sandbox_exec 记录完整元数据，subagent-executor 同步多根与 ELECTRON_RUN_AS_NODE", async (t) => {
  const dir = makeTempDir(t, "equaxis-sbx-multiroot-");
  const extraRoot = makeTempDir(t, "equaxis-extra-root-");
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = path.join(dir, "home");
  trustWorkspace(dir);
  t.after(() => {
    resetTelemetryHubs();
    process.env.EQUAXIS_HOME = prevHome;
  });

  // 1. 写入 .pi/equaxis.json，配置 externalEditPolicy = "auto" 与 externalEditRoots
  fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
  const writeConfig = (policy, roots) => {
    fs.writeFileSync(
      path.join(dir, ".pi", "equaxis.json"),
      JSON.stringify({
        sandbox: { enabled: false, defaultTier: "host", network: { policy: "full" } },
        reliability: {
          approval: {
            externalEditPolicy: policy,
            externalEditRoots: roots
          }
        }
      }),
      "utf8"
    );
  };
  writeConfig("auto", ["<workspace>", extraRoot]);

  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "sandbox.ts")],
    dir,
    path.join(repoRoot, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  const sbxExt = loaded.extensions.find((e) => path.basename(e.path) === "sandbox.ts");
  assert.ok(sbxExt);

  const ctx = {
    cwd: dir,
    hasUI: false,
    sessionManager: {
      getSessionId: () => "sbx-meta-sess",
      getSessionFile: () => undefined
    },
    ui: { setStatus: () => {}, notify: () => {} }
  };
  for (const h of sbxExt.handlers.get("session_start") ?? []) {
    await h({ type: "session_start" }, ctx);
  }

  const bashTool = sbxExt.tools.get("bash");
  assert.ok(bashTool);

  // 成功命令执行：应产出 kind="sandbox", level="info", toolCallId, shellUsed="bash"
  const okTarget = path.join(extraRoot, "from-sandbox.txt");
  const posixTarget = okTarget.replaceAll("\\", "/");
  await bashTool.definition.execute(
    "tc-sbx-ok",
    { command: `node -e "require('fs').writeFileSync('${posixTarget}', 'ok')"` },
    undefined,
    () => {},
    ctx
  );
  assert.equal(fs.readFileSync(okTarget, "utf8"), "ok");

  // 验证策略多根同步规则（auto -> writablePaths, prompt -> readOnlyPaths, deny -> empty）
  const autoPaths = resolveSubagentExternalPaths({
    projectRoot: dir,
    config: { reliability: { approval: { externalEditPolicy: "auto", externalEditRoots: ["<workspace>", extraRoot] } } }
  });
  assert.deepEqual(autoPaths.writable, [dir, extraRoot]);
  assert.deepEqual(autoPaths.readOnly, []);
  const promptPaths = resolveSubagentExternalPaths({
    projectRoot: dir,
    config: { reliability: { approval: { externalEditPolicy: "prompt", externalEditRoots: [extraRoot] } } }
  });
  assert.deepEqual(promptPaths.writable, []);
  assert.deepEqual(promptPaths.readOnly, [extraRoot]);
  const denyPaths = resolveSubagentExternalPaths({
    projectRoot: dir,
    config: { reliability: { approval: { externalEditPolicy: "deny", externalEditRoots: [extraRoot] } } }
  });
  assert.deepEqual(denyPaths.writable, []);
  assert.deepEqual(denyPaths.readOnly, []);

  // 失败命令执行：应产出 level="error", status="error", stderrPreview
  await bashTool.definition
    .execute(
      "tc-sbx-fail",
      { command: `node -e "process.stderr.write('boom stderr'); process.exit(2)"` },
      undefined,
      () => {},
      ctx
    )
    .catch(() => null);

  // 中止命令执行：应产出 level="error", status="aborted", aborted=true
  const abortCtrl = new AbortController();
  const abortRun = bashTool.definition
    .execute(
      "tc-sbx-abort",
      { command: `node -e "setTimeout(() => {}, 5000)"` },
      abortCtrl.signal,
      () => {},
      ctx
    )
    .catch(() => null);
  setTimeout(() => abortCtrl.abort(), 80);
  await abortRun;

  const hub = getWorkspaceTelemetryHub(dir);
  const execEvents = hub.query({ source: "sandbox", event: "sandbox_exec" });
  assert.equal(execEvents.length, 3);

  assert.equal(execEvents[0].kind, "sandbox");
  assert.equal(execEvents[0].level, "info");
  assert.equal(execEvents[0].status, "ok");
  assert.equal(execEvents[0].data.toolCallId, "tc-sbx-ok");
  assert.equal(execEvents[0].data.aborted, false);
  assert.equal(execEvents[0].data.shellUsed, "bash");
  assert.deepEqual(execEvents[0].data.proxyDenials, []);

  assert.equal(execEvents[1].kind, "sandbox");
  assert.equal(execEvents[1].level, "error");
  assert.equal(execEvents[1].status, "error");
  assert.equal(execEvents[1].data.toolCallId, "tc-sbx-fail");
  assert.equal(execEvents[1].data.exitCode, 2);
  assert.match(execEvents[1].data.stderrPreview, /boom stderr/);

  assert.equal(execEvents[2].kind, "sandbox");
  assert.equal(execEvents[2].level, "error");
  assert.equal(execEvents[2].status, "error");
  assert.equal(execEvents[2].data.toolCallId, "tc-sbx-abort");
  assert.equal(execEvents[2].data.aborted, true);

  for (const h of sbxExt.handlers.get("session_shutdown") ?? []) {
    await h({ reason: "quit" }, ctx);
  }

  // 2. subagent-executor 在 os-sandbox / worktree 路径下同样应透传 ELECTRON_RUN_AS_NODE=1 并加载 externalEditRoots
  const spawnCalls = [];
  const executor = createPiJsonExecutor({
    piEntry: "/pi/cli.js",
    projectRoot: dir,
    cwd: dir,
    spawnImpl: (_cmd, _args, opts) => {
      spawnCalls.push(opts);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => {
        child.stdout.emit("data", Buffer.from("done"));
        child.emit("close", 0);
      });
      return child;
    }
  });
  await executor({ id: "sub-1", prompt: "check env" });
  assert.equal(spawnCalls[0].env.ELECTRON_RUN_AS_NODE, "1");
});
