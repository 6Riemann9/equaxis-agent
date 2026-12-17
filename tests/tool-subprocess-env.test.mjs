import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import EventEmitter from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  INTERNAL_PI_TOOL_ENV_MAP,
  SAFE_EQUAXIS_TOOL_CONTEXT_KEYS,
  buildToolSubprocessEnv,
  createSandboxSession,
  sanitizeToolSubprocessEnv
} from "#sandbox";
import { renameAst, resetAstServiceCache } from "../src/ast-tools.mjs";
import { BrowserController } from "../src/browser-runtime.mjs";
import { createHooksEngine } from "../src/hooks-engine.mjs";
import { createLspSessionPool } from "../src/lsp-session-pool.mjs";
import { spawnProtocolProcess } from "../src/protocol-transport.mjs";

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }));
  return dir;
}

test("sanitizeToolSubprocessEnv & buildToolSubprocessEnv 统一处理大小写无关 PI_* 剥离、EQUAXIS_* 映射及密钥裁剪", () => {
  assert.ok(INTERNAL_PI_TOOL_ENV_MAP.length >= 8);
  assert.ok(SAFE_EQUAXIS_TOOL_CONTEXT_KEYS.includes("EQUAXIS_SESSION_ID"));

  const source = {
    PATH: "/usr/bin",
    PIP_INDEX_URL: "https://pypi.org/simple",
    PID: "99",
    pi_coding_agent_dir: "/tmp/mixed-agent",
    PI_SESSION_ID: "pi-sess-1",
    EQUAXIS_SESSION_ID: "explicit-eq-sess",
    PI_PROVIDER: "openai",
    PI_MODEL: "gpt-5",
    PI_OFFLINE: "1",
    Pi_Telemetry: "0",
    OPENAI_API_KEY: "sk-proj-secret-123",
    EQUAXIS_VAULT_KEY_OPENAI: "vault-secret"
  };

  // 默认工具清洗：剥离全部 PI_*（含混合大小写与未知键），不误删 PIP_*，不覆盖显式 EQUAXIS_SESSION_ID
  const cleanHost = sanitizeToolSubprocessEnv(source);
  assert.equal(Object.keys(cleanHost).some((k) => k.toUpperCase().startsWith("PI_")), false);
  assert.equal(cleanHost.PIP_INDEX_URL, "https://pypi.org/simple");
  assert.equal(cleanHost.PID, "99");
  assert.equal(cleanHost.EQUAXIS_AGENT_DIR, "/tmp/mixed-agent");
  assert.equal(cleanHost.EQUAXIS_SESSION_ID, "explicit-eq-sess");
  assert.equal(cleanHost.EQUAXIS_PROVIDER, "openai");
  assert.equal(cleanHost.EQUAXIS_MODEL, "gpt-5");
  // 原对象未受污染
  assert.equal(source.PI_OFFLINE, "1");

  // scrubSecrets: true（供托管浏览器）额外剥离密钥
  const cleanBrowser = sanitizeToolSubprocessEnv(source, { scrubSecrets: true });
  assert.equal("OPENAI_API_KEY" in cleanBrowser, false);
  assert.equal("EQUAXIS_VAULT_KEY_OPENAI" in cleanBrowser, false);
  assert.equal(cleanBrowser.EQUAXIS_PROVIDER, "openai");

  // buildToolSubprocessEnv 在 scrub: true 沙箱模式下仍保留映射的非高敏 EQUAXIS_* 上下文，并阻断 PI_* allowlist/extra 渗入
  const sandboxEnv = buildToolSubprocessEnv(source, {
    scrub: true,
    allowlist: ["PI_OFFLINE", "PIP_INDEX_URL"],
    extra: { PI_INJECTED_EXTRA: "bad", CUSTOM_SAFE: "ok" }
  });
  assert.equal(Object.keys(sandboxEnv).some((k) => k.toUpperCase().startsWith("PI_")), false);
  assert.equal(sandboxEnv.EQUAXIS_AGENT_DIR, "/tmp/mixed-agent");
  assert.equal(sandboxEnv.EQUAXIS_SESSION_ID, "explicit-eq-sess");
  assert.equal(sandboxEnv.EQUAXIS_PROVIDER, "openai");
  assert.equal(sandboxEnv.PIP_INDEX_URL, "https://pypi.org/simple");
  assert.equal(sandboxEnv.CUSTOM_SAFE, "ok");
  assert.equal("OPENAI_API_KEY" in sandboxEnv, false);
  assert.equal("EQUAXIS_VAULT_KEY_OPENAI" in sandboxEnv, false);
});

test("createPiBashOperations 在 os-sandbox (scrub:true) 与 host (scrub:false) 下均剥离真实子进程 PI_* 并透传 EQUAXIS_*", async (t) => {
  const ws = makeTempDir(t, "equaxis-sbx-tool-env-");
  const inspectCmd = `"${process.execPath}" -e "console.log(JSON.stringify({pi:Object.keys(process.env).filter(k=>k.toUpperCase().startsWith('PI_')),eqId:process.env.EQUAXIS_SESSION_ID,eqDir:process.env.EQUAXIS_AGENT_DIR,pip:process.env.PIP_KEEP,secret:process.env.OPENAI_API_KEY||null}))"`;

  const baseEnv = {
    ...process.env,
    PI_CODING_AGENT_DIR: path.join(ws, "agent-dir"),
    PI_SESSION_ID: "sbx-sess-77",
    PI_OFFLINE: "1",
    Pi_Unknown_Flag: "leak",
    PIP_KEEP: "yes",
    OPENAI_API_KEY: "sk-must-not-leak-in-sandbox"
  };

  const extraReadOnlyPaths =
    process.platform === "linux"
      ? Array.from(new Set([process.execPath, fs.realpathSync(process.execPath)]))
      : [];

  for (const [tier, scrub] of [["host", false], ["os-sandbox", true]]) {
    const sbx = createSandboxSession({ baseEnv });
    t.after(async () => {
      await sbx.dispose();
    });
    const ops = sbx.createPiBashOperations({
      baseEnv,
      resolveSpec: (cwd) => ({
        version: 1,
        tier,
        cwd,
        projectRoot: ws,
        writablePaths: [cwd],
        readOnlyPaths: [ws, ...extraReadOnlyPaths],
        protectedPaths: [".env"],
        network: "full",
        allowedHosts: [],
        fallbackAllowed: true,
        timeoutMs: 15_000,
        outputIdleTimeoutMs: 10_000,
        envPolicy: { scrub }
      })
    });

    const chunks = [];
    const execRes = await ops.exec(inspectCmd, ws, {
      onData: (d) => chunks.push(d.toString("utf8")),
      env: { PI_PER_CALL_LEAK: "drop-me" }
    });
    assert.equal(execRes.exitCode, 0, `tier=${tier} stderr=${chunks.join("")}`);
    const outText = chunks.join("");
    const line = outText.split(/\r?\n/).find((l) => l.trim().startsWith("{"));
    assert.ok(line, `expected JSON line for tier=${tier}, got: ${outText}`);
    const parsed = JSON.parse(line);
    assert.deepEqual(parsed.pi, []);
    assert.equal(parsed.eqId, "sbx-sess-77");
    assert.equal(parsed.eqDir, path.join(ws, "agent-dir"));
    if (scrub) {
      assert.equal(parsed.secret, null);
    } else {
      assert.equal(parsed.pip, "yes");
    }
  }
});

test("protocol-transport、lsp-session-pool、ast-tools、hooks-engine 与 browser-runtime 统一净化子进程 PI_* 与密钥", async (t) => {
  const ws = makeTempDir(t, "equaxis-adapters-env-");
  const prevPiOff = process.env.PI_OFFLINE;
  const prevPiSid = process.env.PI_SESSION_ID;
  const prevOpenAi = process.env.OPENAI_API_KEY;
  process.env.PI_OFFLINE = "1";
  process.env.PI_SESSION_ID = "adapter-sess-9";
  process.env.OPENAI_API_KEY = "sk-adapter-secret";
  t.after(() => {
    if (prevPiOff === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = prevPiOff;
    if (prevPiSid === undefined) delete process.env.PI_SESSION_ID;
    else process.env.PI_SESSION_ID = prevPiSid;
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAi;
  });

  // 1. spawnProtocolProcess 真实子进程
  const protoHandle = spawnProtocolProcess(process.execPath, [
    "-e",
    "console.log(JSON.stringify({pi:Object.keys(process.env).filter(k=>k.toUpperCase().startsWith('PI_')),eqId:process.env.EQUAXIS_SESSION_ID}))"
  ], { cwd: ws });
  t.after(() => {
    try { protoHandle.close(); } catch { /* catch-ok: 测试清理阶段容错关闭协议子进程 */ }
  });
  const protoOut = await new Promise((resolve, reject) => {
    let buf = "";
    protoHandle.process.stdout.on("data", (c) => { buf += c.toString("utf8"); });
    protoHandle.process.on("error", reject);
    protoHandle.process.on("close", (code) => resolve({ code, buf }));
  });
  protoHandle.close();
  assert.equal(protoOut.code, 0);
  const protoParsed = JSON.parse(protoOut.buf.trim());
  assert.deepEqual(protoParsed.pi, []);
  assert.equal(protoParsed.eqId, "adapter-sess-9");

  // 2. ast-tools renameAst(verify: "tsc") -> defaultRunCommand 真实子进程环境净化
  t.after(() => {
    resetAstServiceCache();
  });
  const astFile = path.join(ws, "sample.ts");
  fs.writeFileSync(astFile, "const oldSym = 1;\nexport const value = oldSym + 1;\n", "utf8");
  const astPreview = renameAst(
    { path: "sample.ts", line: 0, character: 6, newName: "newSym", scope: "file" },
    { cwd: ws }
  );
  let capturedAstEnv = null;
  const astVerifyRes = renameAst(
    {
      path: "sample.ts",
      line: 0,
      character: 6,
      newName: "newSym",
      scope: "file",
      apply: true,
      expectedHashes: astPreview.expectedHashes,
      verify: "tsc"
    },
    {
      cwd: ws,
      spawnSyncImpl: (_cmd, _args, opts) => {
        capturedAstEnv = opts?.env ?? null;
        return spawnSync(
          process.execPath,
          ["-e", "console.log(JSON.stringify({pi:Object.keys(process.env).filter(k=>k.toUpperCase().startsWith('PI_')),eqId:process.env.EQUAXIS_SESSION_ID}))"],
          { cwd: ws, env: opts?.env, encoding: "utf8", windowsHide: true }
        );
      }
    }
  );
  assert.equal(astVerifyRes.verify?.ok, true);
  assert.ok(capturedAstEnv, "ast-tools verify command must pass sanitized env");
  const astParsed = JSON.parse(String(astVerifyRes.verify.output || "").trim() || "{}");
  assert.deepEqual(astParsed.pi, []);
  assert.equal(astParsed.eqId, "adapter-sess-9");

  // 3. lsp-session-pool spawn 选项
  const seenLspEnvs = [];
  const fakeChild = () => {
    const child = new EventEmitter();
    child.stdin = { write() {}, end() {}, destroyed: false };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 91919;
    child.kill = () => {};
    return child;
  };
  const pool = createLspSessionPool({
    requestTimeoutMs: 500,
    resolveServerSpec: () => ({
      command: process.execPath,
      args: ["--version"],
      env: { ...process.env, PI_CUSTOM_LSP: "strip-me" }
    }),
    spawnImpl: (_cmd, _args, opts) => {
      seenLspEnvs.push(opts.env);
      const c = fakeChild();
      setImmediate(() => c.emit("close", 0));
      return c;
    }
  });
  t.after(async () => { await pool.disposeAll(); });
  await pool.didOpen({ filePath: path.join(ws, "sample.ts"), workspaceRoot: ws }).catch(() => {
    // catch-ok: 测试仅检查 spawn 时传递的清洗后环境变量
  });
  assert.equal(seenLspEnvs.length, 1);
  assert.equal(Object.keys(seenLspEnvs[0]).some((k) => k.toUpperCase().startsWith("PI_")), false);
  assert.equal(seenLspEnvs[0].EQUAXIS_SESSION_ID, "adapter-sess-9");

  // 4. hooks-engine 真实子进程（验证即使 allowlist 写 PI_OFFLINE 仍被剥离）
  const hookScript = path.join(ws, "hook.mjs");
  fs.writeFileSync(
    hookScript,
    'process.stdin.resume(); process.stdin.on("end", () => console.log(JSON.stringify({pi:Object.keys(process.env).filter(k=>k.toUpperCase().startsWith("PI_")),eqId:process.env.EQUAXIS_SESSION_ID})));\n',
    "utf8"
  );
  const hooksEngine = createHooksEngine({
    cwd: ws,
    envAllowlist: ["PI_OFFLINE"],
    config: {
      version: 1,
      hooks: [
        {
          id: "h-pi-strip",
          name: "Strip PI_*",
          event: "SessionStart",
          enabled: true,
          matcher: "*",
          command: process.execPath,
          args: [hookScript],
          timeoutMs: 5000,
          onFailure: "warn"
        }
      ]
    }
  });
  const hookRes = await hooksEngine.runEvent("SessionStart", { sessionId: "hook-ctx-1" });
  const hookParsed = JSON.parse(hookRes.results[0].stdout.trim());
  assert.deepEqual(hookParsed.pi, []);
  assert.equal(hookParsed.eqId, "adapter-sess-9");

  // 5. browser-runtime 托管 Chromium spawn 剥离 PI_* 与宿主机密钥
  const fakeChrome = path.join(ws, process.platform === "win32" ? "chrome.exe" : "chrome");
  fs.writeFileSync(fakeChrome, "bin", "utf8");
  let capturedBrowserEnv = null;
  const controller = new BrowserController({
    browserConfig: { mode: "managed", executablePath: fakeChrome, headless: true, persistProfile: false, timeoutMs: 250 },
    spawnImpl: (_exec, _args, opts) => {
      capturedBrowserEnv = opts?.env ?? null;
      const child = new EventEmitter();
      child.pid = 77777;
      child.killed = false;
      child.stderr = new EventEmitter();
      child.kill = () => { child.killed = true; };
      setTimeout(() => {
        child.stderr.emit("data", "not-devtools\n");
        child.emit("close", 1);
      }, 5);
      return child;
    }
  });
  t.after(async () => { await controller.stop(); });
  await assert.rejects(() => controller.launch(), /DevTools|WebSocket|timeout|exited|not-devtools/i);
  assert.ok(capturedBrowserEnv, "BrowserController must pass sanitized env to Chromium spawn");
  assert.equal(Object.keys(capturedBrowserEnv).some((k) => k.toUpperCase().startsWith("PI_")), false);
  assert.equal("OPENAI_API_KEY" in capturedBrowserEnv, false);
  assert.equal(capturedBrowserEnv.EQUAXIS_SESSION_ID, "adapter-sess-9");
});
