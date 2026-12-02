import test from "node:test";
import assert from "node:assert/strict";
import {
  CONTRACT_PIPELINE_SYMBOL,
  TOOL_CONTRACT_VERSION,
  createToolInvocation,
  createToolOutcome,
  normalizeToolError,
  riskMetadataFromPolicy,
  toolDescriptor,
  validateToolDescriptor,
  validateToolInvocation,
  validateToolOutcome,
  wrapToolExecution
} from "../src/tool-contract.mjs";

test("toolDescriptor normalizes name namespace risk and contracts", () => {
  const descriptor = toolDescriptor({ name: "write", namespace: "fs", risk: "high", sideEffect: "write", resultContract: { type: "object", required: ["path"] } });
  assert.equal(descriptor.name, "write");
  assert.equal(descriptor.namespace, "fs");
  assert.equal(descriptor.risk, "high");
  assert.equal(descriptor.sideEffect, "write");
  assert.deepEqual(descriptor.resultContract, { type: "object", required: ["path"] });
  assert.throws(() => toolDescriptor({}), /requires a name/);
});

test("createToolInvocation builds a stable invocation envelope", () => {
  const invocation = createToolInvocation({ toolCallId: "tc-1", toolName: "bash", arguments: { command: "ls" }, risk: "low", reason: "read-only" });
  assert.equal(invocation.invocationId, "tc-1");
  assert.equal(invocation.toolName, "bash");
  assert.equal(invocation.source, "agent");
  assert.equal(invocation.risk, "low");
  assert.equal(invocation.reason, "read-only");
  assert.throws(() => createToolInvocation({}), /requires toolName/);
});

test("createToolOutcome distinguishes success from failure with retryable", () => {
  const ok = createToolOutcome({ toolCallId: "tc-1", toolName: "read", result: "data", evidence: "file exists" });
  assert.equal(ok.ok, true);
  assert.equal(ok.result, "data");
  assert.equal(ok.error, null);
  const fail = createToolOutcome({ toolCallId: "tc-2", toolName: "edit", ok: false, error: "stale hash", retryable: true });
  assert.equal(fail.ok, false);
  assert.equal(fail.error, "stale hash");
  assert.equal(fail.retryable, true);
  assert.equal(fail.result, null);
});

test("riskMetadataFromPolicy maps policy classifications", () => {
  const metadata = riskMetadataFromPolicy({ risk: "blocked", reason: "possible raw secret", approval: false });
  assert.deepEqual(metadata, { risk: "blocked", reason: "possible raw secret", approval: false });
  assert.deepEqual(riskMetadataFromPolicy(), { risk: "unknown", reason: null, approval: false });
});

test("contract version is stable", () => {
  assert.equal(TOOL_CONTRACT_VERSION, 1);
});

test("validateToolDescriptor validates shape, risk, sideEffect, and resultContract", () => {
  const valid = validateToolDescriptor({
    name: "read",
    namespace: "workspace",
    risk: "low",
    sideEffect: "read",
    resultContract: { required: ["content"] }
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.descriptor.name, "read");

  const invalid = validateToolDescriptor({ name: "", risk: "extreme", sideEffect: "invalid" });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.errors.length >= 3);
});

test("validateToolInvocation checks schema constraints and descriptor alignment", () => {
  const descriptor = toolDescriptor({
    name: "search",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", minLength: 1 },
        limit: { type: "integer" }
      }
    }
  });
  const ok = validateToolInvocation({ toolName: "search", arguments: { query: "abc", limit: 5 } }, descriptor);
  assert.equal(ok.ok, true);
  assert.equal(ok.invocation.toolName, "search");

  const missing = validateToolInvocation({ toolName: "search", arguments: { query: "  " } }, descriptor);
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "MISSING_ARGUMENT");

  const badType = validateToolInvocation({ toolName: "search", arguments: { query: "x", limit: "five" } }, descriptor);
  assert.equal(badType.ok, false);
  assert.equal(badType.error.code, "INVALID_ARGUMENT");

  const mismatch = validateToolInvocation({ toolName: "other", arguments: { query: "x" } }, descriptor);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, "TOOL_NAME_MISMATCH");
});

test("normalizeToolError preserves retryable, cancellation, and result-incomplete codes", () => {
  const aborted = normalizeToolError(Object.assign(new Error("aborted"), { code: "ABORT_ERR", retryable: true }));
  assert.equal(aborted.code, "CANCELLED");
  assert.equal(aborted.cancelled, true);
  assert.equal(aborted.retryable, false);

  const retryableErr = normalizeToolError(Object.assign(new Error("transient"), { code: "ETIMEDOUT", retryable: true }));
  assert.equal(retryableErr.code, "ETIMEDOUT");
  assert.equal(retryableErr.retryable, true);
});

test("wrapToolExecution runs single authoritative pipeline and skips resultContract when undeclared", async () => {
  const plainDesc = toolDescriptor({ name: "echo", risk: "low", sideEffect: "read" });
  let calls = 0;
  const runPlain = wrapToolExecution(plainDesc, async (invocation, ctx) => {
    calls += 1;
    assert.equal(ctx[CONTRACT_PIPELINE_SYMBOL].singlePass, true);
    return `echo:${invocation.arguments.text}`;
  });
  const plainOutcome = await runPlain({ toolName: "echo", arguments: { text: "hi" } });
  assert.equal(calls, 1);
  assert.equal(plainOutcome.ok, true);
  assert.equal(plainOutcome.result, "echo:hi");
  assert.equal(validateToolOutcome(plainOutcome, plainDesc).ok, true);

  const strictDesc = toolDescriptor({
    name: "lookup",
    inputSchema: { type: "object", required: ["query"], properties: { query: { type: "string", minLength: 1 } } },
    resultContract: { required: ["data.items"], nonEmptyArrays: ["data.items"] }
  });
  const runStrict = wrapToolExecution(strictDesc, async () => ({ ok: true, data: { items: [] } }));
  const badInputOutcome = await runStrict({ toolName: "lookup", arguments: {} });
  assert.equal(badInputOutcome.ok, false);
  assert.match(badInputOutcome.error, /MISSING_ARGUMENT/);

  const badResultOutcome = await runStrict({ toolName: "lookup", arguments: { query: "test" } });
  assert.equal(badResultOutcome.ok, false);
  assert.match(badResultOutcome.error, /RESULT_INCOMPLETE/);
  assert.equal(validateToolOutcome(badResultOutcome, strictDesc).ok, true);
});

test("nested wrapToolExecution never runs duplicate validation/repair/retry passes", async () => {
  const desc = toolDescriptor({ name: "nested_op", resultContract: { required: ["ok"] } });
  let innerExecutions = 0;
  const inner = wrapToolExecution(desc, async () => {
    innerExecutions += 1;
    return { ok: true };
  });
  const outer = wrapToolExecution(desc, async (invocation, ctx) => inner(invocation, ctx));
  const outcome = await outer({ invocationId: "inv-single", toolName: "nested_op", arguments: {} });
  assert.equal(innerExecutions, 1);
  assert.equal(outcome.ok, true);
});