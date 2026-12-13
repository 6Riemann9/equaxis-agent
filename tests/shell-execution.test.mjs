import assert from "node:assert/strict";
import test from "node:test";
import { summarizeShellExecution } from "#protocol/sandbox-spec";

test("command receipts are bounded, safe to rehydrate and preserve real isolation metadata", () => {
  const execution = {
    requestedTier: "os-sandbox", effectiveTier: "os-sandbox", kernelIsolated: true,
    engine: "windows-restricted-token", networkIsolationMode: "proxy-env", exitCode: 1,
    networkEnforcedByKernel: false
  };
  const receipt = summarizeShellExecution({
    ...execution, command: "private command", stdout: "private", env: { secret: "hidden" },
    stderr: "[SANDBOX_WRITE_ROOT] Windows could not label C:/private"
  });
  assert.deepEqual(receipt, { ...execution, writeRootWarning: true });
  assert.deepEqual(summarizeShellExecution(receipt), receipt);
});

test("missing and legacy details never invent an execution status", () => {
  for (const raw of [undefined, null, [], "host", {}, { effectiveTier: "custom" }]) {
    assert.equal(summarizeShellExecution(raw), undefined);
  }
  assert.deepEqual(summarizeShellExecution({
    requestedTier: "os-sandbox", effectiveTier: "host", engine: "arbitrary text",
    networkIsolationMode: "unknown", exitCode: NaN, fallbackUsed: true, blockedBySandbox: "false"
  }), { requestedTier: "os-sandbox", effectiveTier: "host", fallbackUsed: true });
});
