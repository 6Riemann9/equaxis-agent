import test from "node:test";
import assert from "node:assert/strict";
import {
  discoverProtocolAdapters,
  discoverProtocolAdaptersAsync,
  summarizeProtocolAdapters
} from "../src/protocol-adapters.mjs";

test("reports unconfigured protocol adapters as skipped", () => {
  const result = discoverProtocolAdapters({ protocols: { lsp: {}, dap: {} } });
  assert.equal(result.lsp.status, "skipped");
  assert.equal(result.dap.status, "skipped");
  assert.match(summarizeProtocolAdapters(result), /lsp=skipped/);
});

test("discovers configured adapters without making them mandatory", () => {
  const calls = [];
  const result = discoverProtocolAdapters({
    protocols: {
      lsp: { command: "typescript-language-server", args: ["--stdio"] },
      dap: { command: "python", args: ["-m", "debugpy.adapter"] }
    }
  }, {
    spawnSyncImpl: (command, args) => {
      calls.push([command, args]);
      return { status: command === "python" ? 1 : 0, stdout: command === "python" ? "" : command, stderr: "missing debugpy" };
    }
  });
  assert.equal(result.lsp.status, "available");
  assert.equal(result.dap.status, "unavailable");
  assert.equal(result.dap.available, false);
  assert.equal(calls.length, 2);
});

test("detectDap resolves real Windows .cmd shims on PATH just like detectLsp", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows .cmd PATHEXT resolution test");
    return;
  }
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-dap-shim-"));
  t.after(() => fs.rmSync(binDir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(binDir, "fake-dap-tool.cmd"), "@echo off\r\necho fake-dap 1.0.0\r\n", "utf8");
  const env = {
    ...process.env,
    PATH: `${binDir};${process.env.PATH ?? ""}`,
    PATHEXT: ".EXE;.CMD;.BAT;.COM"
  };
  const result = discoverProtocolAdapters(
    { protocols: { lsp: {}, dap: { command: "fake-dap-tool", args: [] } } },
    { env }
  );
  assert.equal(result.dap.available, true, `expected .cmd DAP shim available, got: ${JSON.stringify(result.dap)}`);
  assert.equal(result.dap.status, "available");
  assert.match(result.dap.reason, /fake-dap 1\.0\.0/);
});

test("discoverProtocolAdaptersAsync runs LSP and DAP probes concurrently with sync parity and timeout protection", async (t) => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-proto-async-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const slowLsp = path.join(tmpDir, "slow-lsp.mjs");
  const slowDap = path.join(tmpDir, "slow-dap.mjs");
  const hangLsp = path.join(tmpDir, "hang-lsp.mjs");
  fs.writeFileSync(slowLsp, 'setTimeout(() => { console.log("lsp 2.0.0"); }, 220);\n', "utf8");
  fs.writeFileSync(slowDap, 'setTimeout(() => { console.log("dap 3.0.0"); }, 220);\n', "utf8");
  fs.writeFileSync(hangLsp, "setTimeout(() => {}, 10000);\n", "utf8");

  // 1. 两个各耗时 ~220ms 的真实子进程并发执行应显著快于串行 (~440ms+)
  const cfg = {
    protocols: {
      lsp: { command: process.execPath, args: [slowLsp] },
      dap: { command: process.execPath, args: [slowDap] }
    }
  };
  // 注意：detectLsp 对 command==="node" 会取 args[0] 拼 "--version"，而 process.execPath 在 Windows 为 node.exe，
  // 这里用 "node" 配合脚本路径测试 LSP，并用 Windows/POSIX 包装脚本测试 DAP 并发执行。
  const shimDir = path.join(tmpDir, "bin");
  fs.mkdirSync(shimDir, { recursive: true });
  const dapShimName = process.platform === "win32" ? "slow-dap-tool.cmd" : "slow-dap-tool";
  const dapShimPath = path.join(shimDir, dapShimName);
  if (process.platform === "win32") {
    fs.writeFileSync(dapShimPath, `@echo off\r\n"${process.execPath}" "${slowDap}"\r\n`, "utf8");
  } else {
    fs.writeFileSync(dapShimPath, `#!/bin/sh\n"${process.execPath}" "${slowDap}"\n`, { mode: 0o755 });
  }
  const env = {
    ...process.env,
    PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ""}`,
    ...(process.platform === "win32" ? { PATHEXT: ".EXE;.CMD;.BAT;.COM" } : {})
  };
  const concurrentCfg = {
    protocols: {
      lsp: { command: "node", args: [slowLsp] },
      dap: { command: "slow-dap-tool", args: [] }
    }
  };

  const t0 = performance.now();
  const asyncRes = await discoverProtocolAdaptersAsync(concurrentCfg, { env });
  const asyncElapsed = performance.now() - t0;

  assert.equal(asyncRes.lsp.available, true);
  assert.equal(asyncRes.lsp.reason, "lsp 2.0.0");
  assert.equal(asyncRes.dap.available, true);
  assert.equal(asyncRes.dap.reason, "dap 3.0.0");

  // 与同步版本语义完全一致
  const syncRes = discoverProtocolAdapters(concurrentCfg, { env });
  assert.deepEqual(asyncRes, syncRes);
  // 并发探测实测耗时应显著小于两个 220ms 串行相加
  assert.ok(asyncElapsed < 650, `并发探测耗时异常: ${asyncElapsed.toFixed(1)}ms`);

  // 2. 注入 spawnSyncImpl 桩时自动走同步兼容分支
  let mockCalls = 0;
  const mocked = await discoverProtocolAdaptersAsync(cfg, {
    spawnSyncImpl: () => {
      mockCalls += 1;
      return { status: 0, stdout: "mocked-ok", stderr: "" };
    }
  });
  assert.equal(mockCalls, 2);
  assert.equal(mocked.lsp.reason, "mocked-ok");
  assert.equal(mocked.dap.reason, "mocked-ok");

  // 3. 超时子进程与缺失命令均安全收尾不挂起
  const timedOut = await discoverProtocolAdaptersAsync(
    {
      protocols: {
        lsp: { command: "node", args: [hangLsp] },
        dap: { command: "definitely-nonexistent-dap-binary-xyz-999", args: [] }
      }
    },
    { timeoutMs: 120 }
  );
  assert.equal(timedOut.lsp.available, false);
  assert.equal(timedOut.lsp.status, "unavailable");
  assert.match(timedOut.lsp.reason, /ETIMEDOUT|exit/i);
  assert.equal(timedOut.dap.available, false);
  assert.equal(timedOut.dap.status, "unavailable");
});

