import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});

const {
  KnowledgeGraph,
  buildLocalEntityDetail,
  findLocalGraphPath,
} = await jiti.import("./KnowledgeGraph.tsx");
const {
  MemoryDashboard,
  isAuditRollbackable,
} = await jiti.import("./MemoryDashboard.tsx");

test("buildLocalEntityDetail groups outgoing/incoming edges, detects conflicts, and ranks neighbors", () => {
  const facts = [
    { id: "1", subject: "equaxis", predicate: "uses", object: "sqlite", confidence: 0.95 },
    { id: "2", subject: "equaxis", predicate: "uses", object: "chromadb", confidence: 0.4 },
    { id: "3", subject: "pi-web", predicate: "visualizes", object: "equaxis", confidence: 1.0 },
  ];
  const drawers = [
    { id: "d1", wing: "equaxis", room: "arch", content: "Equaxis stores KG triples in sqlite" },
    { id: "d2", wing: "other", room: "misc", content: "unrelated drawer" },
  ];

  const detail = buildLocalEntityDetail("Equaxis", facts, drawers);
  assert.equal(detail.outgoing.length, 2);
  assert.equal(detail.incoming.length, 1);
  assert.equal(detail.incoming[0].subject, "pi-web");
  assert.equal(detail.outgoing.every((edge) => edge.conflict === true), true);
  assert.equal(detail.stats.conflict_count, 2);
  assert.deepEqual(detail.neighbors.map((n) => n.name), ["chromadb", "pi-web", "sqlite"]);
  assert.equal(detail.drawers.length, 1);
  assert.equal(detail.drawers[0].id, "d1");
});

test("findLocalGraphPath returns shortest BFS hops with per-hop predicates and respects maxHops", () => {
  const facts = [
    { id: "1", subject: "a", predicate: "calls", object: "b" },
    { id: "2", subject: "b", predicate: "reads", object: "c" },
    { id: "3", subject: "c", predicate: "writes", object: "d" },
  ];

  const ok = findLocalGraphPath("a", "d", facts, 5);
  assert.equal(ok.found, true);
  assert.equal(ok.hops, 3);
  assert.deepEqual(ok.nodes, ["a", "b", "c", "d"]);
  assert.deepEqual(ok.edges.map((e) => e.predicate), ["calls", "reads", "writes"]);

  const tooShort = findLocalGraphPath("a", "d", facts, 2);
  assert.equal(tooShort.found, false);
});

test("KnowledgeGraph renders smoothly without cwd (offline/page fallback)", () => {
  const html = renderToStaticMarkup(
    React.createElement(KnowledgeGraph, {
      facts: [{ id: "1", subject: "alpha", predicate: "links", object: "beta", confidence: 0.9 }],
      drawers: [{ id: "d1", wing: "w", room: "r", content: "alpha note" }],
    }),
  );
  assert.match(html, /class="memory-graph"/);
  assert.match(html, /drag nodes/);
});

test("isAuditRollbackable accepts bounded update/delete snapshots and rejects truncated or non-reversible entries", () => {
  assert.equal(isAuditRollbackable({
    id: "aud_1",
    ts: "2026-01-01T00:00:00Z",
    action: "delete",
    before_full: { content: "restorable", wing: "w", room: "r", hall: "hall_general" },
  }), true);
  assert.equal(isAuditRollbackable({
    id: "aud_2",
    ts: "2026-01-01T00:00:00Z",
    action: "update",
    before_full: { content: "prior", wing: "w", room: "r", hall: "hall_general" },
  }), true);
  assert.equal(isAuditRollbackable({
    id: "aud_3",
    ts: "2026-01-01T00:00:00Z",
    action: "delete",
    before_full: { content: "cut", content_truncated: true },
  }), false);
  assert.equal(isAuditRollbackable({
    id: "aud_4",
    ts: "2026-01-01T00:00:00Z",
    action: "remember",
  }), false);
});

test("MemoryDashboard shows clear onboarding guidance when cwd is null", () => {
  const html = renderToStaticMarkup(
    React.createElement(MemoryDashboard, {
      cwd: null,
      onClose() {},
    }),
  );
  assert.match(html, /Select a workspace to inspect Memory Atlas/);
  assert.match(html, /Ctrl\/Cmd\+Shift\+M/);
  assert.match(html, /Choose workspace in sidebar/);
});

test("AppShell wires Ctrl/Cmd+Shift+M toggle and allows opening Memory Atlas when cwd is empty", async () => {
  const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
  assert.match(source, /\(event\.ctrlKey \|\| event\.metaKey\) && event\.shiftKey && !event\.altKey/);
  assert.match(source, /setMemoryDashboardOpen\(\(open\) => !open\)/);
  assert.match(source, /label: translate\("common\.memory"\)[\s\S]*?disabled: false/);
});
