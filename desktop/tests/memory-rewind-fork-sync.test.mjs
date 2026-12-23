import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";
import {
  BRANCH_LINEAGE_FILE,
  readBranchLineage,
  recordNoteProvenance
} from "../../packages/memory/branch-lineage.mjs";
import { resolveMemoryRoot } from "../../packages/memory/paths.mjs";
import { appendTranscriptTurn } from "../../packages/memory/transcripts.mjs";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-mem-sync-${process.pid}-`));

let suiteHome;
let compiledMod = null;

before(async () => {
  suiteHome = withIsolatedHome(null, "equaxis-rewind-sync-home-");
  const outFile = path.join(cacheDir, "session-rewind-fork.mjs");
  await build({
    entryPoints: [path.join(desktopRoot, "src", "main", "agent-bridge", "session-rewind-fork.ts")],
    outfile: outFile,
    bundle: true,
    splitting: false,
    platform: "node",
    format: "esm",
    target: "node22",
    tsconfig: path.join(desktopRoot, "tsconfig.json"),
    alias: getProtocolEsbuildAlias(repoRoot),
    external: ["electron", "ws", "@earendil-works/*", "fsevents"],
    logLevel: "silent"
  });
  compiledMod = await import(pathToFileURL(outFile).href);
});

after(async () => {
  await suiteHome?.restore();
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: 测试退出后尽力清理临时构建缓存
  }
});

function makeTempDir(t, prefix = "equaxis-rf-sync-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return dir;
}

function writeSessionJsonl(sessionPath, { sessionId, cwd, entries }) {
  fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
  const header = {
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: new Date(Date.parse("2026-12-10T00:00:00.000Z")).toISOString(),
    cwd
  };
  const lines = [JSON.stringify(header), ...entries.map((entry) => JSON.stringify(entry))];
  fs.writeFileSync(sessionPath, `${lines.join("\n")}\n`, "utf8");
}

function createMinimalCtx(sessionPath, { repoRoot: ctxRepoRoot }) {
  const authorized = new Set([path.resolve(sessionPath)]);
  const sessionFiles = new Map();
  const sessionModes = new Map();

  return {
    repoRoot: ctxRepoRoot,
    inMemorySessions: new Map(),
    authorizedSessionPaths: authorized,
    sessionFiles,
    sessionModes,
    getSessionPermissionMode: () => "default",
    stopSessionRuntime: async () => {},
    loadPiModule: async () => ({ SessionManager }),
    sessionsRead: async ({ sessionPath: readPath }) => {
      const sm = SessionManager.open(readPath);
      const header = sm.getHeader();
      const projection = sm.buildSessionProjection();
      const rawMessages = compiledMod.extractProjectionMessagesWithEntryId(projection);
      return {
        session: { id: header.id, path: readPath, cwd: header.cwd },
        messages: rawMessages.map((msg) => ({
          id: msg.entryId ?? "",
          entryId: msg.entryId ?? "",
          role: msg.role,
          text: msg.content?.[0]?.text ?? "",
          timestamp: msg.timestamp
        }))
      };
    }
  };
}

function createMemoryShimRepoRoot(t, body) {
  const fakeRepoRoot = makeTempDir(t, "equaxis-shim-repo-");
  const target = path.join(fakeRepoRoot, "packages", "memory", "index.mjs");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, body, "utf8");
  return fakeRepoRoot;
}

test("sessionRewindOperation and sessionForkOperation succeed against current repoRoot memory exports", async (t) => {
  const root = makeTempDir(t);
  const workspace = path.join(root, "ws");
  const sessionPath = path.join(root, "sessions", "sess-graceful.jsonl");
  const baseMs = Date.parse("2026-12-10T01:00:00.000Z");

  writeSessionJsonl(sessionPath, {
    sessionId: "sess-graceful",
    cwd: workspace,
    entries: [
      {
        type: "message",
        id: "e1",
        parentId: null,
        timestamp: new Date(baseMs + 1000).toISOString(),
        message: { role: "user", content: [{ type: "text", text: "first" }], timestamp: baseMs + 1000 }
      },
      {
        type: "message",
        id: "e2",
        parentId: "e1",
        timestamp: new Date(baseMs + 2000).toISOString(),
        message: {
          role: "assistant",
          content: [{ type: "text", text: "second" }],
          provider: "test",
          model: "test-1",
          stopReason: "stop",
          timestamp: baseMs + 2000
        }
      }
    ]
  });

  const ctx = createMinimalCtx(sessionPath, { repoRoot });
  const forkRes = await compiledMod.sessionForkOperation(ctx, {
    sessionPath,
    upToTimestampMs: baseMs + 1500,
    name: "graceful-fork"
  });
  assert.equal(forkRes.ok, true);
  assert.equal(forkRes.parentSessionId, "sess-graceful");
  assert.equal(fs.existsSync(forkRes.session.path), true);

  const rewindRes = await compiledMod.sessionRewindOperation(ctx, {
    sessionPath,
    beforeTimestampMs: baseMs + 1500
  });
  assert.equal(rewindRes.ok, true);
  assert.equal(rewindRes.keptMessages, 1);
  assert.equal(rewindRes.removedMessages, 1);
});

test("sessionRewindOperation and sessionForkOperation invoke real branch-lineage sync hooks with exact provenance parameters", async (t) => {
  const root = makeTempDir(t);
  const workspace = path.join(root, "ws");
  fs.mkdirSync(workspace, { recursive: true });
  const sessionPath = path.join(root, "sessions", "sess-parent.jsonl");
  const baseMs = Date.parse("2026-12-10T02:00:00.000Z");

  const memoryRoot = resolveMemoryRoot({
    cwd: workspace,
    storage: "project-global",
    rootDir: ".equaxis/memory",
    homeDir: suiteHome.homeDir,
    env: suiteHome.env
  });

  appendTranscriptTurn(memoryRoot, {
    sessionId: "sess-parent",
    userPrompt: "turn 1",
    timestamp: new Date(baseMs + 1000).toISOString(),
    entryId: "e1"
  });
  appendTranscriptTurn(memoryRoot, {
    sessionId: "sess-parent",
    userPrompt: "turn 2",
    timestamp: new Date(baseMs + 3000).toISOString(),
    entryId: "e2"
  });

  const tailNotePath = path.join(memoryRoot, "notes", "tail.md");
  fs.mkdirSync(path.dirname(tailNotePath), { recursive: true });
  fs.writeFileSync(tailNotePath, "---\nname: tail\n---\nwill be quarantined", "utf8");
  recordNoteProvenance(memoryRoot, "notes/tail.md", {
    sourceSession: "sess-parent",
    sourceEntryId: "e2",
    createdAtMs: baseMs + 3000
  });

  writeSessionJsonl(sessionPath, {
    sessionId: "sess-parent",
    cwd: workspace,
    entries: [
      {
        type: "message",
        id: "e1",
        parentId: null,
        timestamp: new Date(baseMs + 1000).toISOString(),
        message: { role: "user", content: [{ type: "text", text: "turn 1" }], timestamp: baseMs + 1000 }
      },
      {
        type: "message",
        id: "e2",
        parentId: "e1",
        timestamp: new Date(baseMs + 3000).toISOString(),
        message: { role: "user", content: [{ type: "text", text: "turn 2" }], timestamp: baseMs + 3000 }
      }
    ]
  });

  const lineageUrl = pathToFileURL(
    path.join(repoRoot, "packages", "memory", "branch-lineage.mjs")
  ).href;
  const recordedCalls = [];
  globalThis.__equaxisRewindForkCalls = recordedCalls;
  t.after(() => {
    delete globalThis.__equaxisRewindForkCalls;
  });

  const fakeRepoRoot = createMemoryShimRepoRoot(
    t,
    [
      `import { syncSessionMemoryRewind as realRewind, syncSessionMemoryFork as realFork } from ${JSON.stringify(lineageUrl)};`,
      "export function syncSessionMemoryRewind(args) {",
      "  globalThis.__equaxisRewindForkCalls.push({ kind: 'rewind', args });",
      "  return realRewind(args);",
      "}",
      "export function syncSessionMemoryFork(args) {",
      "  globalThis.__equaxisRewindForkCalls.push({ kind: 'fork', args });",
      "  return realFork(args);",
      "}"
    ].join("\n")
  );

  const ctx = createMinimalCtx(sessionPath, { repoRoot: fakeRepoRoot });

  // Fork up to e1 (with a fork name) must record e1 as forkPointEntryId, not the synthetic session_info entry
  const forkRes = await compiledMod.sessionForkOperation(ctx, {
    sessionPath,
    upToTimestampMs: baseMs + 2000,
    name: "experiment-branch"
  });
  assert.equal(forkRes.ok, true);
  const childId = forkRes.session.id;

  const forkCall = recordedCalls.find((c) => c.kind === "fork");
  assert.ok(forkCall);
  assert.equal(forkCall.args.parentSessionId, "sess-parent");
  assert.equal(forkCall.args.childSessionId, childId);
  assert.equal(forkCall.args.forkPointEntryId, "e1");
  assert.equal(forkCall.args.forkPointTimestampMs, baseMs + 2000);

  const lineageAfterFork = readBranchLineage(memoryRoot);
  assert.equal(lineageAfterFork.sessions[childId].parentSessionId, "sess-parent");
  assert.equal(lineageAfterFork.sessions[childId].forkPointEntryId, "e1");
  const childTx = fs.readFileSync(path.join(memoryRoot, "transcripts", `${childId}.jsonl`), "utf8").trim().split("\n");
  assert.equal(childTx.length, 1);

  // Rewind before e2 must prune e2 transcript and quarantine notes/tail.md
  const rewindRes = await compiledMod.sessionRewindOperation(ctx, {
    sessionPath,
    beforeTimestampMs: baseMs + 2000
  });
  assert.equal(rewindRes.ok, true);

  const rewindCall = recordedCalls.find((c) => c.kind === "rewind");
  assert.ok(rewindCall);
  assert.equal(rewindCall.args.sessionId, "sess-parent");
  assert.equal(rewindCall.args.cutoffTimestampMs, baseMs + 2000);
  assert.deepEqual(rewindCall.args.removedEntryIds, ["e2"]);

  const parentTx = fs.readFileSync(path.join(memoryRoot, "transcripts", "sess-parent.jsonl"), "utf8").trim().split("\n");
  assert.equal(parentTx.length, 1);
  assert.equal(fs.existsSync(tailNotePath), false);
  const lineageAfterRewind = JSON.parse(
    fs.readFileSync(path.join(memoryRoot, BRANCH_LINEAGE_FILE), "utf8")
  );
  assert.equal(lineageAfterRewind.notes["notes/tail.md"].quarantinedByRewind, true);
});

test("sessionRewindOperation and sessionForkOperation ignore thrown memory sync errors (best-effort)", async (t) => {
  const root = makeTempDir(t);
  const workspace = path.join(root, "ws");
  const sessionPath = path.join(root, "sessions", "sess-err.jsonl");
  const baseMs = Date.parse("2026-12-10T03:00:00.000Z");

  writeSessionJsonl(sessionPath, {
    sessionId: "sess-err",
    cwd: workspace,
    entries: [
      {
        type: "message",
        id: "e1",
        parentId: null,
        timestamp: new Date(baseMs + 1000).toISOString(),
        message: { role: "user", content: [{ type: "text", text: "one" }], timestamp: baseMs + 1000 }
      },
      {
        type: "message",
        id: "e2",
        parentId: "e1",
        timestamp: new Date(baseMs + 2000).toISOString(),
        message: { role: "user", content: [{ type: "text", text: "two" }], timestamp: baseMs + 2000 }
      }
    ]
  });

  const throwingRepoRoot = createMemoryShimRepoRoot(
    t,
    [
      "export function syncSessionMemoryRewind() { throw new Error('boom rewind'); }",
      "export function syncSessionMemoryFork() { throw new Error('boom fork'); }"
    ].join("\n")
  );

  const ctx = createMinimalCtx(sessionPath, { repoRoot: throwingRepoRoot });
  const forkRes = await compiledMod.sessionForkOperation(ctx, {
    sessionPath,
    upToTimestampMs: baseMs + 1500
  });
  assert.equal(forkRes.ok, true);

  const rewindRes = await compiledMod.sessionRewindOperation(ctx, {
    sessionPath,
    beforeTimestampMs: baseMs + 1500
  });
  assert.equal(rewindRes.ok, true);
  assert.equal(rewindRes.keptMessages, 1);
});
