import test from "node:test";
import assert from "node:assert/strict";
import { executeToolPlan, IdempotencyStore } from "../src/tool-scheduler.mjs";
import { createResultMiddleware } from "../src/tool-contract.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("runs independent tasks with a bounded worker pool", async () => {
  let active = 0;
  let peak = 0;
  const result = await executeToolPlan(
    [{ id: "a", toolName: "read" }, { id: "b", toolName: "read" }, { id: "c", toolName: "read" }],
    async () => { active += 1; peak = Math.max(peak, active); await sleep(10); active -= 1; return "ok"; },
    { maxConcurrency: 2 }
  );
  assert.equal(result.status, "completed");
  assert.equal(peak, 2);
});

test("propagates parent cancellation to running nodes", async () => {
  const controller = new AbortController();
  const promise = executeToolPlan([{ id: "slow", toolName: "read" }], async (_task, { signal }) => {
    await new Promise((resolve, reject) => { signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }); });
    resolve();
  }, { signal: controller.signal });
  setTimeout(() => controller.abort("user cancelled"), 10);
  const result = await promise;
  assert.equal(result.status, "cancelled");
  assert.equal(result.failed[0].status, "cancelled");
});

test("deduplicates completed work with a stable idempotency key", async () => {
  const store = new IdempotencyStore();
  let calls = 0;
  const executor = async () => { calls += 1; return { value: 42 }; };
  const task = { id: "same", toolName: "read", args: { path: "a.txt" } };
  await executeToolPlan([task], executor, { idempotency: store });
  const second = await executeToolPlan([task], executor, { idempotency: store });
  assert.equal(calls, 1);
  assert.equal(second.completed[0].status, "deduplicated");
});

test("runs compensators in reverse order after a later failure", async () => {
  const compensated = [];
  const result = await executeToolPlan([
    { id: "create", toolName: "write", readOnly: false, compensationKey: "delete" },
    { id: "verify", toolName: "bash", readOnly: true, dependsOn: ["create"] }
  ], async (task) => {
    if (task.id === "verify") throw new Error("verification failed");
    return "created";
  }, { compensators: { delete: async (task) => compensated.push(task.id) } });
  assert.equal(result.status, "failed");
  assert.deepEqual(compensated, ["create"]);
  assert.equal(result.compensation[0].status, "completed");
});

test("can add tasks after a wave through dynamic replanning", async () => {
  const result = await executeToolPlan([{ id: "discover", toolName: "read" }], async () => "ok", {
    replan: ({ wave }) => wave.some((item) => item.task.id === "discover") ? [{ id: "follow-up", toolName: "read", dependsOn: ["discover"] }] : []
  });
  assert.equal(result.status, "completed");
  assert.equal(result.completed.length, 2);
});

test("does not treat transport success as usable business output", async () => {
  const result = await executeToolPlan(
    [{ id: "search", toolName: "search" }],
    async () => ({ ok: true, data: {} }),
    { resultMiddleware: createResultMiddleware({ search: { required: ["data.documents"] } }) }
  );
  assert.equal(result.status, "failed");
  assert.match(result.failed[0].error, /RESULT_INCOMPLETE/);
});

test("executes tasks through unified ToolOutcome contract and enforces declarative resultContract", async () => {
  const okPlan = await executeToolPlan(
    [{ id: "read-1", toolName: "read", args: { path: "a.txt" } }],
    async () => "file-body"
  );
  assert.equal(okPlan.status, "completed");
  assert.equal(okPlan.completed[0].result, "file-body");
  assert.equal(okPlan.completed[0].outcome.ok, true);
  assert.equal(okPlan.completed[0].outcome.toolName, "read");

  const contractPlan = await executeToolPlan(
    [{ id: "search-1", toolName: "search", resultContract: { required: ["data.items"] } }],
    async () => ({ ok: true, data: {} })
  );
  assert.equal(contractPlan.status, "failed");
  assert.equal(contractPlan.failed[0].outcome.ok, false);
  assert.match(contractPlan.failed[0].error, /RESULT_INCOMPLETE/);
});

test("Promise.race times out non-cooperative executors, stops later waves, and compensates prior waves", async () => {
  const executedIds = [];
  const compensated = [];
  const startedAt = Date.now();
  const result = await executeToolPlan(
    [
      { id: "step-0-write", toolName: "write", readOnly: false, compensationKey: "undo-write", priority: 10 },
      { id: "step-1-hang", toolName: "read", readOnly: true, dependsOn: ["step-0-write"] },
      { id: "step-2-after", toolName: "write", readOnly: false, dependsOn: ["step-0-write"], priority: -1 }
    ],
    async (task) => {
      executedIds.push(task.id);
      if (task.id === "step-1-hang") {
        // 故意忽略 signal 永不 resolve，验证 Promise.race 超时保护
        return await new Promise(() => {});
      }
      return "ok";
    },
    {
      timeoutMs: 60,
      compensators: {
        "undo-write": async (task) => {
          compensated.push(task.id);
        }
      }
    }
  );
  assert.ok(Date.now() - startedAt < 2000, "non-cooperative executor must be interrupted promptly by timeout");
  assert.equal(result.status, "cancelled");
  assert.equal(result.failed[0].task.id, "step-1-hang");
  assert.equal(result.failed[0].status, "cancelled");
  assert.equal(executedIds.includes("step-2-after"), false, "subsequent wave must not execute after timeout cancellation");
  assert.deepEqual(compensated, ["step-0-write"], "completed wave must be compensated after timeout cancellation");
});

test("dynamic plan errors still trigger rollback compensation in reverse order", async () => {
  const compensated = [];
  await assert.rejects(
    () =>
      executeToolPlan(
        [{ id: "create-a", toolName: "write", readOnly: false, compensationKey: "cleanup" }],
        async () => "created",
        {
          compensators: { cleanup: async (task) => compensated.push(task.id) },
          replan: () => [{ id: "create-a", toolName: "read" }]
        }
      ),
    (err) => /duplicate task/.test(err.message) && err.compensation?.length === 1
  );
  assert.deepEqual(compensated, ["create-a"]);
});

test("serializes undeclared write tasks and deduplicates same-wave identical idempotencyKey", async () => {
  let activeWrites = 0;
  let peakWrites = 0;
  const writePlan = await executeToolPlan(
    [
      { id: "w1", toolName: "write" },
      { id: "w2", toolName: "edit" }
    ],
    async () => {
      activeWrites += 1;
      peakWrites = Math.max(peakWrites, activeWrites);
      await sleep(15);
      activeWrites -= 1;
      return "written";
    },
    { maxConcurrency: 4 }
  );
  assert.equal(writePlan.status, "completed");
  assert.equal(peakWrites, 1, "undeclared write/edit tasks must not execute concurrently in the same wave");

  let readExecutions = 0;
  const dedupPlan = await executeToolPlan(
    [
      { id: "r1", toolName: "read", idempotencyKey: "same-wave-key" },
      { id: "r2", toolName: "read", idempotencyKey: "same-wave-key" }
    ],
    async () => {
      readExecutions += 1;
      await sleep(20);
      return { payload: "shared" };
    },
    { maxConcurrency: 4 }
  );
  assert.equal(dedupPlan.status, "completed");
  assert.equal(readExecutions, 1, "same-wave tasks sharing idempotencyKey must only execute once");
  assert.deepEqual(
    dedupPlan.completed.map((item) => item.status).sort(),
    ["completed", "deduplicated"]
  );
});
