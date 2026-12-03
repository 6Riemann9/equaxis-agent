import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { formatProtocolRegressionReport, runProtocolRegression } from "../src/protocol-regression.mjs";

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-protocol-regression-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("runs the protocol regression test set and emits in-memory passing telemetry", (t) => {
  const root = workspace(t);
  const calls = [];
  const report = runProtocolRegression({
    projectRoot: root,
    invocation: { command: "node", args: ["--test", "tests/lsp-client.test.mjs"] },
    spawnSyncImpl: (command, args, options) => {
      calls.push({ command, args, cwd: options.cwd });
      return { status: 0, stdout: "ok", stderr: "" };
    }
  });
  assert.equal(report.ok, true);
  assert.equal(report.status, 0);
  assert.equal(calls[0].cwd, root);
  assert.deepEqual(calls[0].args, ["--test", "tests/lsp-client.test.mjs"]);
  assert.match(formatProtocolRegressionReport(report), /Protocol regression passed/);

  const eventNames = report.events.map((e) => e.event);
  assert.ok(eventNames.includes("protocol_regression_started"));
  assert.ok(eventNames.includes("protocol_regression_passed"));
  assert.equal(fs.existsSync(path.join(root, ".pi", "runtime", "protocols", "traces.jsonl")), false);
});

test("includes protocol adapter discovery in regression events when config is provided", (t) => {
  const root = workspace(t);
  const report = runProtocolRegression({
    projectRoot: root,
    config: { protocols: { lsp: {}, dap: {} } },
    invocation: { command: "node", args: ["--test", "tests/lsp-client.test.mjs"] },
    spawnSyncImpl: () => ({ status: 0, stdout: "ok", stderr: "" })
  });
  assert.equal(report.adapters.lsp.status, "skipped");
  const passedEvent = report.events.find((e) => e.event === "protocol_regression_passed");
  assert.ok(passedEvent?.data?.adapters);
  assert.equal(passedEvent.data.adapters.lsp.status, "skipped");
});

test("preserves redacted protocol failure diagnostics in telemetry events", (t) => {
  const root = workspace(t);
  const marker = "fixture" + "credential";
  const report = runProtocolRegression({
    projectRoot: root,
    invocation: { command: "node", args: ["--test", "tests/dap-client.test.mjs"] },
    spawnSyncImpl: () => ({
      status: 1,
      stdout: `adapter stdout api_${"key"}=${marker}`,
      stderr: `adapter failed with Bearer ${marker}`
    })
  });
  assert.equal(report.ok, false);
  assert.equal(report.status, 1);
  assert.match(formatProtocolRegressionReport(report), /Protocol regression failed/);
  assert.match(formatProtocolRegressionReport(report), /adapter failed/);

  const failed = report.events.find((e) => e.event === "protocol_regression_failed");
  assert.ok(failed);
  const serialized = JSON.stringify(failed);
  assert.match(serialized, /\[REDACTED\]/);
  assert.doesNotMatch(serialized, new RegExp(marker));
});
