import test from "node:test";
import assert from "node:assert/strict";
import { createResultMiddleware, validateToolResult } from "../src/result-middleware.mjs";
import { CONTRACT_PIPELINE_SYMBOL } from "../src/tool-contract.mjs";

test("distinguishes transport success from semantically complete result", () => {
  const contract = { required: ["ok", "data.findings"], nonEmptyArrays: ["data.findings"] };
  const incomplete = validateToolResult("analyze_logs", { ok: true, data: { findings: [] } }, contract);
  const complete = validateToolResult("analyze_logs", { ok: true, data: { findings: ["pool_exhausted"] } }, contract);
  assert.equal(incomplete.complete, false);
  assert.equal(incomplete.usable, false);
  assert.equal(complete.complete, true);
});

test("requires evidence when a result is used for grounded answers", () => {
  const result = validateToolResult("search", { ok: true, data: { answer: "x" } }, { requiresEvidence: true });
  assert.deepEqual(result.missing, ["evidence"]);
});

test("middleware turns incomplete output into a structured execution failure", async () => {
  const middleware = createResultMiddleware({ search: { required: ["data.documents"] } });
  await assert.rejects(
    () => middleware({ toolName: "search" }, { ok: true, data: {} }),
    (error) => error.code === "RESULT_INCOMPLETE" && error.validation.missing[0] === "data.documents"
  );
});

test("middleware skips validation when no resultContract is declared or already validated in pipeline", async () => {
  const middleware = createResultMiddleware({});
  const plain = await middleware({ toolName: "read" }, "raw text output");
  assert.equal(plain.data, "raw text output");
  assert.equal(plain.validation.skipped, true);

  const strict = createResultMiddleware({ search: { required: ["data.documents"] } });
  const pass = await strict(
    { toolName: "search" },
    { ok: true, data: {} },
    { [CONTRACT_PIPELINE_SYMBOL]: { resultValidated: true } }
  );
  assert.equal(pass.validation.alreadyValidated, true);
});

