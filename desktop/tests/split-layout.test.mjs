import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const cacheDir = path.join(
  desktopRoot,
  "node_modules",
  ".cache",
  `equaxis-split-test-${process.pid}`
);

let modPromise = null;
async function loadSplitLayout() {
  if (!modPromise) {
    modPromise = (async () => {
      fs.mkdirSync(cacheDir, { recursive: true });
      await build({
        entryPoints: [path.join(desktopRoot, "src", "renderer", "lib", "split-layout.ts")],
        outdir: cacheDir,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        splitting: false,
        platform: "neutral",
        format: "esm",
        target: "node22",
        logLevel: "silent"
      });
      return await import(pathToFileURL(path.join(cacheDir, "split-layout.mjs")).href);
    })();
  }
  return await modPromise;
}

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

test("insertPane splits horizontally on first secondary pane, vertically on second, and is idempotent", async () => {
  const m = await loadSplitLayout();

  let layout = m.createDefaultLayout();
  assert.deepEqual(m.collectPanes(layout), ["chat"]);

  layout = m.insertPane(layout, "diff");
  assert.equal(layout.type, "split");
  assert.equal(layout.direction, "horizontal");
  assert.equal(layout.ratio, 0.56);
  assert.deepEqual(m.collectPanes(layout), ["chat", "diff"]);

  // 幂等性验证
  assert.equal(m.insertPane(layout, "diff"), layout);

  // 打开第三个窗格时在右侧子树垂直切分
  layout = m.insertPane(layout, "terminal");
  assert.equal(layout.type, "split");
  assert.equal(layout.direction, "horizontal");
  assert.equal(layout.first.pane, "chat");
  assert.equal(layout.second.type, "split");
  assert.equal(layout.second.direction, "vertical");
  assert.equal(layout.second.ratio, 0.52);
  assert.deepEqual(m.collectPanes(layout), ["chat", "diff", "terminal"]);
});

test("removePane collapses parent split and falls back to chat when last pane is removed", async () => {
  const m = await loadSplitLayout();

  let layout = m.insertPane(m.insertPane(m.createDefaultLayout(), "diff"), "terminal");
  layout = m.removePane(layout, "diff");
  assert.equal(layout.type, "split");
  assert.equal(layout.direction, "horizontal");
  assert.deepEqual(m.collectPanes(layout), ["chat", "terminal"]);

  layout = m.removePane(layout, "chat");
  assert.equal(layout.type, "leaf");
  assert.equal(layout.pane, "terminal");

  const fallback = m.removePane(layout, "terminal");
  assert.equal(fallback.type, "leaf");
  assert.equal(fallback.pane, "chat");
});

test("setSplitRatio updates target ratio cleanly while preserving split ID stability and clamping", async () => {
  const m = await loadSplitLayout();

  const layout = m.insertPane(m.createDefaultLayout(), "files");
  const originalId = layout.id;

  const updated = m.setSplitRatio(layout, originalId, 0.3125);
  assert.equal(updated.id, originalId);
  assert.equal(updated.ratio, 0.3125);

  const clampedLow = m.setSplitRatio(layout, originalId, 0.01);
  assert.equal(clampedLow.ratio, 0.12);

  const clampedHigh = m.setSplitRatio(layout, originalId, 0.99);
  assert.equal(clampedHigh.ratio, 0.88);
});

test("movePane supports center swap, 4 directional panel splits, and 4 root outer docks", async () => {
  const m = await loadSplitLayout();

  const base = m.insertPane(m.insertPane(m.createDefaultLayout(), "diff"), "terminal");

  // 1. center swap
  const swapped = m.movePane(base, "terminal", "chat", "center");
  assert.deepEqual(m.collectPanes(swapped), ["terminal", "diff", "chat"]);
  assert.equal(swapped.direction, "horizontal");

  // 2. directional panel splits (left/right/top/bottom)
  const dockLeft = m.movePane(base, "terminal", "chat", "left");
  assert.equal(dockLeft.first.type, "split");
  assert.equal(dockLeft.first.direction, "horizontal");
  assert.equal(dockLeft.first.first.pane, "terminal");
  assert.equal(dockLeft.first.second.pane, "chat");

  const dockRight = m.movePane(base, "terminal", "chat", "right");
  assert.equal(dockRight.first.direction, "horizontal");
  assert.equal(dockRight.first.first.pane, "chat");
  assert.equal(dockRight.first.second.pane, "terminal");

  const dockTop = m.movePane(base, "diff", "chat", "top");
  assert.equal(dockTop.first.direction, "vertical");
  assert.equal(dockTop.first.first.pane, "diff");
  assert.equal(dockTop.first.second.pane, "chat");

  const dockBottom = m.movePane(base, "diff", "chat", "bottom");
  assert.equal(dockBottom.first.direction, "vertical");
  assert.equal(dockBottom.first.first.pane, "chat");
  assert.equal(dockBottom.first.second.pane, "diff");

  // 3. 4 root outer docks
  const rootLeft = m.movePane(base, "files", null, "root-left"); // unknown source no-op
  assert.equal(rootLeft, base);

  const rLeft = m.movePane(base, "terminal", null, "root-left");
  assert.equal(rLeft.direction, "horizontal");
  assert.equal(rLeft.ratio, 0.38);
  assert.equal(rLeft.first.pane, "terminal");

  const rRight = m.movePane(base, "terminal", null, "root-right");
  assert.equal(rRight.direction, "horizontal");
  assert.equal(rRight.ratio, 0.62);
  assert.equal(rRight.second.pane, "terminal");

  const rTop = m.movePane(base, "terminal", null, "root-top");
  assert.equal(rTop.direction, "vertical");
  assert.equal(rTop.ratio, 0.35);
  assert.equal(rTop.first.pane, "terminal");

  const rBottom = m.movePane(base, "terminal", null, "root-bottom");
  assert.equal(rBottom.direction, "vertical");
  assert.equal(rBottom.ratio, 0.65);
  assert.equal(rBottom.second.pane, "terminal");
});

test("toggleParentSplitDirection, resetPaneLayout, and validateAndNormalizeLayout handle valid and malformed data", async () => {
  const m = await loadSplitLayout();

  const layout = m.insertPane(m.createDefaultLayout(), "diff");
  assert.equal(layout.direction, "horizontal");

  const toggled = m.toggleParentSplitDirection(layout, "diff");
  assert.equal(toggled.direction, "vertical");
  assert.deepEqual(m.collectPanes(toggled), ["chat", "diff"]);

  const reset = m.resetPaneLayout(["terminal", "files", "chat", "files"]);
  assert.deepEqual(m.collectPanes(reset), ["chat", "files", "terminal"]);

  // Malformed persistence recovery: duplicate pane, invalid pane, out-of-range ratio
  const normalized = m.validateAndNormalizeLayout({
    type: "split",
    direction: "vertical",
    ratio: 99,
    first: { type: "leaf", pane: "terminal" },
    second: {
      type: "split",
      direction: "horizontal",
      ratio: 0.25,
      first: { type: "leaf", pane: "terminal" }, // duplicate!
      second: {
        type: "split",
        direction: "horizontal",
        ratio: 0.5,
        first: { type: "leaf", pane: "bogus" }, // invalid!
        second: { type: "leaf", pane: "chat" }
      }
    }
  });
  assert.equal(normalized.type, "split");
  assert.equal(normalized.ratio, 0.88);
  assert.deepEqual(m.collectPanes(normalized), ["terminal", "chat"]);

  const corrupt = m.validateAndNormalizeLayout({ invalid: true });
  assert.equal(corrupt.type, "leaf");
  assert.equal(corrupt.pane, "chat");
});

test("getPaneDockSide resolves direct parent split side accurately", async () => {
  const m = await loadSplitLayout();

  const single = m.createDefaultLayout();
  assert.equal(m.getPaneDockSide(single, "chat"), null);

  const twoPanes = m.insertPane(single, "diff");
  assert.equal(m.getPaneDockSide(twoPanes, "chat"), "left");
  assert.equal(m.getPaneDockSide(twoPanes, "diff"), "right");

  const threePanes = m.insertPane(twoPanes, "terminal");
  assert.equal(m.getPaneDockSide(threePanes, "chat"), "left");
  assert.equal(m.getPaneDockSide(threePanes, "diff"), "top");
  assert.equal(m.getPaneDockSide(threePanes, "terminal"), "bottom");

  const rootBottom = m.movePane(threePanes, "terminal", null, "root-bottom");
  assert.equal(m.getPaneDockSide(rootBottom, "terminal"), "bottom");
  assert.equal(m.getPaneDockSide(rootBottom, "files"), null);

  const withInspector = m.insertPane(rootBottom, "inspector");
  assert.deepEqual(m.collectPanes(withInspector), ["chat", "diff", "inspector", "terminal"]);
  const afterClose = m.removePane(withInspector, "inspector");
  assert.deepEqual(m.collectPanes(afterClose), ["chat", "diff", "terminal"]);

  const sanitized = m.validateAndNormalizeLayout(withInspector);
  assert.equal(sanitized.type === "split" && m.collectPanes(sanitized).includes("inspector"), true);
  const resetWithInspector = m.resetPaneLayout(["inspector", "chat"]);
  assert.deepEqual(m.collectPanes(resetWithInspector), ["chat", "inspector"]);
});

test("dynamic session:* panes support 3+ concurrent sessions, insertPaneAtZone, and in-place focus swap", async () => {
  const m = await loadSplitLayout();
  const s2 = m.makeSessionPaneId("sess-2");
  const s3 = m.makeSessionPaneId("sess-3");
  const s4 = m.makeSessionPaneId("sess-4");

  assert.equal(m.isSessionPaneId(s2), true);
  assert.equal(m.extractSessionPaneId(s2), "sess-2");

  // 1 -> 2 -> 3 -> 4 sessions tiled simultaneously across horizontal & vertical splits
  let layout = m.createDefaultLayout();
  layout = m.insertPaneAtZone(layout, s2, "chat", "right");
  layout = m.insertPaneAtZone(layout, s3, s2, "bottom");
  layout = m.insertPaneAtZone(layout, s4, "chat", "left");
  assert.deepEqual(m.collectPanes(layout), [s4, "chat", s2, s3]);

  // Moving an already-open session pane repositions it cleanly
  const moved = m.insertPaneAtZone(layout, s3, s4, "top");
  assert.deepEqual(m.collectPanes(moved), [s3, s4, "chat", s2]);

  // Swapping active primary focus keeps slots stationary with zero duplicates
  const swapped = m.swapSessionLeafWithPrimary(layout, "sess-2", "sess-1");
  assert.deepEqual(
    m.collectPanes(swapped),
    [s4, m.makeSessionPaneId("sess-1"), "chat", s3]
  );

  // Validation & reset preserve valid session:* leaves
  const normalized = m.validateAndNormalizeLayout(swapped);
  assert.deepEqual(
    m.collectPanes(normalized),
    [s4, m.makeSessionPaneId("sess-1"), "chat", s3]
  );
  const reset = m.resetPaneLayout(["terminal", s2, "chat"]);
  assert.deepEqual(m.collectPanes(reset), ["chat", s2, "terminal"]);

  // stripSessionPanes 持久化冷启动恢复剥离遗留 session:* 窗格
  const stripped = m.validateAndNormalizeLayout(swapped, { stripSessionPanes: true });
  assert.deepEqual(m.collectPanes(stripped), ["chat"]);

  // pruneInvalidSessionPanes 仅保留有效会话集合内的 session:* 窗格
  const pruned = m.pruneInvalidSessionPanes(swapped, new Set(["sess-3"]));
  assert.deepEqual(m.collectPanes(pruned), ["chat", s3]);

  // promoteSessionToPrimary 关闭主 chat 时安全晋升首个 session:* 为主 chat
  const twoPaneChat = m.insertPaneAtZone(m.createDefaultLayout(), s2, "chat", "right");
  const promotedTwo = m.promoteSessionToPrimary(twoPaneChat, "chat");
  assert.equal(promotedTwo.promotedSessionId, "sess-2");
  assert.deepEqual(m.collectPanes(promotedTwo.layout), ["chat"]);

  const threePaneChat = m.insertPaneAtZone(twoPaneChat, s3, s2, "bottom");
  const promotedThree = m.promoteSessionToPrimary(threePaneChat, "chat");
  assert.equal(promotedThree.promotedSessionId, "sess-2");
  assert.deepEqual(m.collectPanes(promotedThree.layout), ["chat", s3]);
});
