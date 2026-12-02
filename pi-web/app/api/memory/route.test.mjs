import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  tsconfigPaths: true,
  moduleCache: false,
});

const { GET, POST } = await jiti.import("./route.ts");
const { allowFileRoot } = await jiti.import("@/lib/file-access");
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const memoryCoreUrl = new URL("../../../../src/memory-core.mjs", import.meta.url);
const { NativeMemoryCore } = await import(memoryCoreUrl.href);

function makeRequest(url, init = {}) {
  const headers = new Headers(init.headers);
  if (!headers.has("host")) headers.set("host", "127.0.0.1:30141");
  return new Request(url, { ...init, headers });
}

test("memory API supports entity drilldown, graph_path, and audit rollback end-to-end", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-memory-route-"));
  const prevRuntime = process.env.EQUAXIS_RUNTIME_HOME;
  const prevRootsCache = globalThis.__piAllowedRootsCache;
  process.env.EQUAXIS_RUNTIME_HOME = repoRoot;
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    if (prevRuntime === undefined) delete process.env.EQUAXIS_RUNTIME_HOME;
    else process.env.EQUAXIS_RUNTIME_HOME = prevRuntime;
    globalThis.__piAllowedRootsCache = prevRootsCache;
  });

  fs.mkdirSync(path.join(root, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({ memory: { backend: "native" } }), "utf8");
  allowFileRoot(root);

  // Seed KG triples directly in the project's memory root
  const core = new NativeMemoryCore({ rootDir: path.join(root, ".equaxis", "memory") });
  core.addFact({ subject: "alpha", predicate: "calls", object: "beta" });
  core.addFact({ subject: "beta", predicate: "stores", object: "gamma" });

  // Create & update a drawer via POST /api/memory
  const createRes = await POST(makeRequest("http://127.0.0.1:30141/api/memory", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      cwd: root,
      action: "remember",
      wing: "equaxis",
      room: "arch",
      hall: "hall_facts",
      content: "alpha initial architecture memory",
    }),
  }));
  assert.equal(createRes.status, 200);
  const created = await createRes.json();
  const drawerId = created.record.drawer_id;

  const updateRes = await POST(makeRequest("http://127.0.0.1:30141/api/memory", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      cwd: root,
      action: "update",
      drawer_id: drawerId,
      content: "alpha mutated memory",
    }),
  }));
  assert.equal(updateRes.status, 200);

  // Warm snapshot cache then rollback and verify cache invalidated
  const snapBeforeRes = await GET(makeRequest(`http://127.0.0.1:30141/api/memory?cwd=${encodeURIComponent(root)}`));
  assert.equal(snapBeforeRes.status, 200);
  const snapBefore = await snapBeforeRes.json();
  assert.equal(snapBefore.drawers[0].content, "alpha mutated memory");

  const auditRes = await GET(makeRequest(`http://127.0.0.1:30141/api/memory?cwd=${encodeURIComponent(root)}&audit=10`));
  assert.equal(auditRes.status, 200);
  const auditBody = await auditRes.json();
  const updateEntry = auditBody.entries.find((entry) => entry.action === "update");
  assert.ok(updateEntry?.id);

  const rollbackRes = await POST(makeRequest("http://127.0.0.1:30141/api/memory", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: root, action: "rollback", audit_id: updateEntry.id }),
  }));
  assert.equal(rollbackRes.status, 200);
  const rollbackBody = await rollbackRes.json();
  assert.equal(rollbackBody.rolled_back, true);
  assert.equal(rollbackBody.record.content, "alpha initial architecture memory");

  // Cache must be invalidated after rollback (cache miss + reverted content)
  const snapAfterRes = await GET(makeRequest(`http://127.0.0.1:30141/api/memory?cwd=${encodeURIComponent(root)}`));
  assert.equal(snapAfterRes.status, 200);
  assert.equal(snapAfterRes.headers.get("x-equaxis-cache"), "miss");
  const snapAfter = await snapAfterRes.json();
  assert.equal(snapAfter.drawers[0].content, "alpha initial architecture memory");

  // Full-store entity drilldown
  const entityRes = await GET(makeRequest(`http://127.0.0.1:30141/api/memory?cwd=${encodeURIComponent(root)}&entity=alpha`));
  assert.equal(entityRes.status, 200);
  const entityBody = await entityRes.json();
  assert.equal(entityBody.entity, "alpha");
  assert.equal(entityBody.outgoing.length, 1);
  assert.equal(entityBody.outgoing[0].object, "beta");
  assert.equal(entityBody.drawers.length, 1);

  // Full-store graph_path
  const pathRes = await GET(makeRequest(`http://127.0.0.1:30141/api/memory?cwd=${encodeURIComponent(root)}&from=alpha&to=gamma&maxHops=5`));
  assert.equal(pathRes.status, 200);
  const pathBody = await pathRes.json();
  assert.equal(pathBody.found, true);
  assert.deepEqual(pathBody.nodes, ["alpha", "beta", "gamma"]);
  assert.deepEqual(pathBody.edges.map((e) => e.predicate), ["calls", "stores"]);

  // Validation errors
  const badPathRes = await GET(makeRequest(`http://127.0.0.1:30141/api/memory?cwd=${encodeURIComponent(root)}&from=alpha`));
  assert.equal(badPathRes.status, 400);
  const badRollbackRes = await POST(makeRequest("http://127.0.0.1:30141/api/memory", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: root, action: "rollback" }),
  }));
  assert.equal(badRollbackRes.status, 400);
});
