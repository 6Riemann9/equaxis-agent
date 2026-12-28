import test from "node:test";
import assert from "node:assert/strict";
import { discoverProtocolAdapters, summarizeProtocolAdapters } from "../src/protocol-adapters.mjs";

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

