import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { buildDocIndex, docIndexPath, saveDocIndex } from "../src/doc-index.mjs";
import { resetTelemetryHubs } from "../src/extension-runtime-services.mjs";
import { searchUnifiedKnowledge } from "../src/unified-knowledge-search.mjs";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
  ".."
);

function makeTempDir(t, prefix = "equaxis-docwiki-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }));
  return dir;
}

async function loadDocWikiExtension(ws) {
  const loaded = await discoverAndLoadExtensions(
    [path.join(REPO_ROOT, ".pi", "extensions", "doc-wiki.ts")],
    ws,
    path.join(ws, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  const ext = loaded.extensions.find((item) => path.basename(item.path) === "doc-wiki.ts");
  assert.ok(ext, "doc-wiki.ts extension must load");
  return ext;
}

test("doc-wiki.ts blocks junction/symlink escape on wiki_ingest, detects sub-second edits and path swaps, and keeps external workspace clean", async (t) => {
  const iso = withIsolatedHome(null, "eq-docwiki-ext-home-");
  const base = makeTempDir(t, "eq-docwiki-ext-");
  const ws = path.join(base, "workspace");
  const outside = path.join(base, "outside");
  fs.mkdirSync(path.join(ws, "docs"), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  t.after(async () => {
    try {
      await resetTelemetryHubs();
    } finally {
      await iso.restore();
    }
  });

  const docA = path.join(ws, "docs", "alpha.md");
  fs.writeFileSync(docA, "# Alpha Guide\nInitial sentinel_alpha_v1 content.\n", "utf8");
  fs.writeFileSync(path.join(outside, "secret.md"), "# Secret\nOUTSIDE_SECRET_DOC_LEAK\n", "utf8");

  // Junction inside workspace pointing outside
  fs.symlinkSync(outside, path.join(ws, "docs", "escape-dir"), process.platform === "win32" ? "junction" : "dir");

  const ext = await loadDocWikiExtension(ws);
  const wikiSearch = ext.tools.get("wiki_search").definition;
  const wikiIngest = ext.tools.get("wiki_ingest").definition;
  const onSessionStart = (ext.handlers.get("session_start") ?? [])[0];
  const onShutdown = (ext.handlers.get("session_shutdown") ?? [])[0];

  const ctx = {
    cwd: ws,
    hasUI: false,
    sessionManager: { getSessionId: () => "docwiki-s1" },
    ui: { notify: () => {}, setStatus: () => {} }
  };

  await onSessionStart({ type: "session_start" }, ctx);

  // 1) wiki_ingest with explicit path traversing through junction must throw and never index outside file
  await assert.rejects(
    () => wikiIngest.execute("tc-esc", { paths: ["docs/escape-dir/secret.md"] }, undefined, undefined, ctx),
    /escape|symlink|outside|workspace/i
  );

  // 2) Initial search builds index and finds sentinel_alpha_v1 (and does NOT index outside secret)
  const firstSearch = await wikiSearch.execute("tc-1", { query: "sentinel_alpha_v1" }, undefined, undefined, ctx);
  assert.match(firstSearch.content[0].text, /sentinel_alpha_v1/);
  const secretSearch = await wikiSearch.execute("tc-sec", { query: "OUTSIDE_SECRET_DOC_LEAK" }, undefined, undefined, ctx);
  assert.equal(secretSearch.content[0].text, "No matching pages.");

  // 3) Sub-second modification (immediately after indexing, well within 1000ms) must invalidate cache!
  fs.writeFileSync(docA, "# Alpha Guide\nUpdated sentinel_alpha_v2 immediate edit with extra payload.\n", "utf8");
  const secondSearch = await wikiSearch.execute("tc-2", { query: "sentinel_alpha_v2" }, undefined, undefined, ctx);
  assert.match(secondSearch.content[0].text, /sentinel_alpha_v2/, "sub-second doc edit must invalidate stale wiki cache");

  // 4) Path swap: remove docs/alpha.md and add docs/beta.md with OLDER mtime (same doc count = 1)
  fs.unlinkSync(docA);
  const docB = path.join(ws, "docs", "beta.md");
  fs.writeFileSync(docB, "# Beta Guide\nSwapped sentinel_beta_unique doc.\n", "utf8");
  const older = new Date(Date.now() - 60_000);
  fs.utimesSync(docB, older, older);
  const swapSearch = await wikiSearch.execute("tc-3", { query: "sentinel_beta_unique" }, undefined, undefined, ctx);
  assert.match(swapSearch.content[0].text, /sentinel_beta_unique/, "path swap with older mtime must invalidate stale wiki cache");

  // 5) wiki_ingest with "./docs/beta.md" normalizes path so wiki_search reuses cached index without false stale rebuild,
  //    and rejects non-file (directory) paths
  await assert.rejects(
    () => wikiIngest.execute("tc-dir", { paths: ["docs"] }, undefined, undefined, ctx),
    /not a markdown|regular file|directory/i
  );
  const ingestedExplicit = await wikiIngest.execute("tc-norm", { paths: ["./docs/beta.md"] }, undefined, undefined, ctx);
  const builtAtAfterIngest = ingestedExplicit.details.builtAt;
  assert.ok(builtAtAfterIngest);
  const searchAfterIngest = await wikiSearch.execute("tc-norm-search", { query: "sentinel_beta_unique" }, undefined, undefined, ctx);
  assert.match(searchAfterIngest.content[0].text, /sentinel_beta_unique/);
  assert.equal(
    searchAfterIngest.details.builtAt,
    builtAtAfterIngest,
    "wiki_ingest with ./docs/beta.md must normalize stored path so wiki_search reuses the fresh index"
  );

  // 6) External workspace zero pollution
  assert.equal(fs.existsSync(path.join(ws, ".equaxis")), false);
  assert.equal(fs.existsSync(path.join(ws, ".pi")), false);

  await onShutdown({}, ctx);
});

test("searchUnifiedKnowledge isolates docIndexPath by explicit homeDir/env and detects sub-second edits", (t) => {
  const iso = withIsolatedHome(t, "eq-uks-process-home-");
  const isolatedOptHome = makeTempDir(t, "eq-uks-opt-home-");
  const ws = makeTempDir(t, "eq-uks-ws-");

  const docPath = path.join(ws, "docs", "arch.md");
  fs.mkdirSync(path.dirname(docPath), { recursive: true });
  fs.writeFileSync(docPath, "# Architecture\nReal disk marker live_disk_truth_token.\n", "utf8");

  // Poison the PROCESS-default EQUAXIS_HOME cache with a future builtAt and bogus cached content.
  // A caller passing explicit { homeDir: isolatedOptHome } MUST NOT read from process.env.EQUAXIS_HOME!
  const processDefaultCache = docIndexPath(ws);
  const poisonedIndex = buildDocIndex(
    [{ path: "docs/arch.md", text: "# Architecture\nPOISONED_PROCESS_HOME_CACHE_LEAK\n" }],
    { now: () => new Date(Date.now() + 60_000).toISOString() }
  );
  saveDocIndex(poisonedIndex, processDefaultCache);

  const isolatedRes = searchUnifiedKnowledge({
    projectRoot: ws,
    query: "POISONED_PROCESS_HOME_CACHE_LEAK",
    includeMemory: false,
    includeDocWiki: true,
    homeDir: isolatedOptHome,
    env: {}
  });
  assert.equal(
    isolatedRes.results.length,
    0,
    "searchUnifiedKnowledge with explicit homeDir/env must not read poisoned cache from process EQUAXIS_HOME"
  );

  const realRes = searchUnifiedKnowledge({
    projectRoot: ws,
    query: "live_disk_truth_token",
    includeMemory: false,
    includeDocWiki: true,
    homeDir: isolatedOptHome,
    env: {}
  });
  assert.equal(realRes.results.length, 1);
  assert.match(realRes.results[0].snippet, /live_disk_truth_token/);

  // Sub-second invalidation when cached index exists in isolatedOptHome
  const optCacheFile = docIndexPath(ws, ".equaxis/runtime/wiki", { homeDir: isolatedOptHome, env: {} });
  const freshCache = buildDocIndex(
    [{ path: "docs/arch.md", text: "# Architecture\nReal disk marker live_disk_truth_token.\n" }],
    { now: () => new Date(Date.now()).toISOString() }
  );
  saveDocIndex(freshCache, optCacheFile);

  // Immediately update file within <1000ms (with mtime strictly > builtAt by +50ms)
  fs.writeFileSync(docPath, "# Architecture\nImmediate subsecond_edit_marker updated content.\n", "utf8");
  const bumped = new Date(Date.parse(freshCache.builtAt) + 50);
  fs.utimesSync(docPath, bumped, bumped);

  const afterSubSecond = searchUnifiedKnowledge({
    projectRoot: ws,
    query: "subsecond_edit_marker",
    includeMemory: false,
    includeDocWiki: true,
    homeDir: isolatedOptHome,
    env: {}
  });
  assert.equal(
    afterSubSecond.results.length,
    1,
    "sub-second file update (+50ms after builtAt) must not be hidden by a 1000ms stale window"
  );
  assert.ok(iso.homeDir);
});
