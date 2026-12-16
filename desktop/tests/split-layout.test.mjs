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
  `equaxis-split-layout-test-${process.pid}`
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

test("P1-4: 1440×900 六窗格布局消除极窄切片，极端右深嵌套或窄视口时自动折叠至共享标签槽且 6 窗格全可达", async () => {
  const sl = await loadSplitLayout();

  // 1) 新版平衡插入在 1440×900（工作区 1190×850）连续开启 6 个窗格时，所有窗格自然满足最小可用尺寸，不再出现 115px 碎片
  let layout = sl.createDefaultLayout();
  for (const pane of ["terminal", "files", "diff", "preview", "swarm"]) {
    layout = sl.insertPane(layout, pane);
  }
  assert.deepEqual(sl.collectPanes(layout).sort(), ["chat", "diff", "files", "preview", "swarm", "terminal"]);

  const viewBalanced = sl.resolveAdaptiveWorkspaceView(layout, 1190, 850, "swarm");
  const rectsBalanced = sl.estimatePaneRects(viewBalanced.layout, 1190, 850);
  for (const [pane, rect] of rectsBalanced.entries()) {
    const minW = pane === "chat" ? sl.MIN_CHAT_PANE_WIDTH : sl.MIN_AUX_PANE_WIDTH;
    assert.ok(rect.width >= minW, `平衡布局 1440×900 下 ${pane} 宽度 ${rect.width}px 不得小于 ${minW}px`);
    assert.ok(rect.height >= sl.MIN_AUX_PANE_HEIGHT, `平衡布局下 ${pane} 高度 ${rect.height}px 过小`);
  }

  // 2) 当出现极端右深嵌套旧布局（或 960×680 紧凑工作区）使 preview/swarm 跌破 240×160 时，自动归并入共享标签槽
  const legacyDeepSkewed = sl.createSplit(
    "horizontal",
    0.56,
    sl.createLeaf("chat"),
    sl.createSplit(
      "vertical",
      0.52,
      sl.createLeaf("terminal"),
      sl.createSplit(
        "horizontal",
        0.52,
        sl.createLeaf("files"),
        sl.createSplit(
          "vertical",
          0.52,
          sl.createLeaf("diff"),
          sl.createSplit("horizontal", 0.52, sl.createLeaf("preview"), sl.createLeaf("swarm"))
        )
      )
    )
  );
  const expandedAt1190 = sl.resolveAdaptiveWorkspaceView(legacyDeepSkewed, 1190, 850, "swarm");
  assert.equal(expandedAt1190.stackedPanes.length, 0, "1190×850 大于最小物理和 1078px 时，6 窗格必须全部物理展开不误折叠");
  const rects1190 = sl.estimatePaneRects(expandedAt1190.layout, 1190, 850);
  assert.equal(rects1190.size, 6, "1190×850 必须完整渲染全部 6 个窗格");
  for (const [pane, rect] of rects1190.entries()) {
    const minW = pane === "chat" ? sl.MIN_CHAT_PANE_WIDTH : sl.MIN_AUX_PANE_WIDTH;
    assert.ok(rect.width >= minW, `1190×850 下按比例重配后 ${pane} 宽度 ${rect.width}px 不得小于 ${minW}px`);
    assert.ok(rect.height >= sl.MIN_AUX_PANE_HEIGHT, `1190×850 下 ${pane} 高度 ${rect.height}px 不得小于 ${sl.MIN_AUX_PANE_HEIGHT}px`);
  }

  // 在真正小于最小物理和（1078px）的 960×680 紧凑工作区下，必须自动折叠入共享标签槽且 6 窗格全可达
  const stackedView = sl.resolveAdaptiveWorkspaceView(legacyDeepSkewed, 960, 680, "swarm");
  const stackedRects = sl.estimatePaneRects(stackedView.layout, 960, 680);
  for (const [pane, rect] of stackedRects.entries()) {
    const minW = pane === "chat" ? sl.MIN_CHAT_PANE_WIDTH : sl.MIN_AUX_PANE_WIDTH;
    assert.ok(rect.width >= minW, `折叠后可见窗格 ${pane} 宽度 ${rect.width}px 不得小于 ${minW}px`);
    assert.ok(rect.height >= sl.MIN_AUX_PANE_HEIGHT, `折叠后可见窗格 ${pane} 高度 ${rect.height}px 不得小于 ${sl.MIN_AUX_PANE_HEIGHT}px`);
  }

  const reachable = new Set([...stackedRects.keys(), ...stackedView.stackedPanes]);
  assert.equal(reachable.size, 6, "6 个窗格全部必须保持可达");
  assert.ok(stackedView.stackedPanes.length >= 2, "拥挤窗格应合并入共享标签槽");
  assert.equal(stackedView.activeStackedPane, "swarm", "应优先聚焦用户传入的活动标签页");
});

test("P1-4: 1920×1080 宽屏四窗格与 1440×900 双窗格保持原自由分屏不误折叠，clampSplitRatioForSize 防止拖出过窄条带", async () => {
  const sl = await loadSplitLayout();

  // 1) 双窗格 (chat + terminal) 在 1440×900 与 1024×700 下均保持自由分屏
  let twoPane = sl.createDefaultLayout();
  twoPane = sl.insertPane(twoPane, "terminal");
  const twoAt1440 = sl.resolveAdaptiveWorkspaceView(twoPane, 1190, 850);
  assert.equal(twoAt1440.stackedPanes.length, 0);
  const twoAt1024 = sl.resolveAdaptiveWorkspaceView(twoPane, 810, 650);
  assert.equal(twoAt1024.stackedPanes.length, 0);

  // 2) 1920×1080 大屏开启 4 窗格 (chat + terminal + files + diff) 空间充足，零折叠
  let fourPane = sl.createDefaultLayout();
  for (const pane of ["terminal", "files", "diff"]) {
    fourPane = sl.insertPane(fourPane, pane);
  }
  const fourAt1920 = sl.resolveAdaptiveWorkspaceView(fourPane, 1670, 1020);
  assert.equal(fourAt1920.stackedPanes.length, 0, "1920×1080 下四窗格应保留全量自由平铺");

  // 3) 拖拽比例钳制：容器 800px、双侧最小 240px 时比例不得超出 [240/794, 1 - 240/794]
  const clampedLow = sl.clampSplitRatioForSize(0.05, 800, 240, 240);
  const clampedHigh = sl.clampSplitRatioForSize(0.95, 800, 240, 240);
  assert.ok(clampedLow >= 240 / 794 - 0.001, `low ratio ${clampedLow} too small`);
  assert.ok(clampedHigh <= 1 - 240 / 794 + 0.001, `high ratio ${clampedHigh} too large`);
});

test("R8: 折叠渲染树完整保留持久化分支 ID，使拖拽分隔条调用 setSplitRatio 仍能写回原布局", async () => {
  const sl = await loadSplitLayout();

  let originalLayout = sl.createDefaultLayout();
  for (const pane of ["terminal", "files", "diff", "preview", "swarm"]) {
    originalLayout = sl.insertPane(originalLayout, pane);
  }

  // 在大于 6 窗格最小宽度和（832px）的 920×620 默认视口下，6 窗格必须完整展开零折叠（防提前折叠假绿）
  const expandedAt920 = sl.resolveAdaptiveWorkspaceView(originalLayout, 920, 620, "preview");
  assert.equal(expandedAt920.stackedPanes.length, 0, "920×620 下 6 窗格不得提前折叠");
  assert.equal(sl.estimatePaneRects(expandedAt920.layout, 920, 620).size, 6);

  // 在真正小于 6 窗格最小宽度和（832px）的 780×560 窄视口下强制触发折叠（仅保留 2~3 个物理位 + 共享标签槽）
  const adaptive = sl.resolveAdaptiveWorkspaceView(originalLayout, 780, 560, "preview");
  assert.ok(adaptive.stackedPanes.length >= 2, "窄视口应触发折叠");
  assert.equal(adaptive.layout.type, "split");
  assert.equal(adaptive.layout.id, originalLayout.id, "折叠后根分支必须保留原持久化 split ID");

  // 对原布局直接以折叠视图暴露的 split ID 调用 setSplitRatio，必须命中并更新
  const updated = sl.setSplitRatio(originalLayout, adaptive.layout.id, 0.45);
  assert.notEqual(updated, originalLayout);
  assert.equal(updated.ratio, 0.45);
  if (adaptive.layout.second.type === "split") {
    const innerUpdated = sl.setSplitRatio(originalLayout, adaptive.layout.second.id, 0.48);
    assert.notEqual(innerUpdated, originalLayout);
  }
});

test("R8: 历史持久化极端比例 (0.88 / 0.12) 在 810×650 下渲染钳制为 chat>=340 与 aux>=240，且不篡改持久化 root", async () => {
  const sl = await loadSplitLayout();

  const legacyWideChat = sl.createSplit("horizontal", 0.88, sl.createLeaf("chat"), sl.createLeaf("terminal"));
  const viewWideChat = sl.resolveAdaptiveWorkspaceView(legacyWideChat, 810, 650);
  const rectsWideChat = sl.estimatePaneRects(viewWideChat.layout, 810, 650);
  assert.ok(rectsWideChat.get("chat").width >= sl.MIN_CHAT_PANE_WIDTH);
  assert.ok(rectsWideChat.get("terminal").width >= sl.MIN_AUX_PANE_WIDTH);
  assert.equal(legacyWideChat.ratio, 0.88, "持久化原对象不得被就地改写");

  const legacyTinyChat = sl.createSplit("horizontal", 0.12, sl.createLeaf("chat"), sl.createLeaf("terminal"));
  const viewTinyChat = sl.resolveAdaptiveWorkspaceView(legacyTinyChat, 810, 650);
  const rectsTinyChat = sl.estimatePaneRects(viewTinyChat.layout, 810, 650);
  assert.ok(rectsTinyChat.get("chat").width >= sl.MIN_CHAT_PANE_WIDTH);
  assert.ok(rectsTinyChat.get("terminal").width >= sl.MIN_AUX_PANE_WIDTH);
  assert.equal(legacyTinyChat.ratio, 0.12, "持久化原对象不得被就地改写");
});

test("R8: minAxisPxForSubtree 识别嵌套子树内 chat(340px) 与多列下限，800px 容器禁止把 chat 拖窄至 <340px", async () => {
  const sl = await loadSplitLayout();

  // chat 在右侧垂直子树中，该子树最小宽度仍必须 >= 340px
  const rightNested = sl.createSplit(
    "horizontal",
    0.5,
    sl.createLeaf("files"),
    sl.createSplit("vertical", 0.5, sl.createLeaf("chat"), sl.createLeaf("terminal"))
  );
  const minLeft = sl.minAxisPxForSubtree(rightNested.first, "horizontal");
  const minRight = sl.minAxisPxForSubtree(rightNested.second, "horizontal");
  assert.equal(minLeft, sl.MIN_AUX_PANE_WIDTH);
  assert.equal(minRight, sl.MIN_CHAT_PANE_WIDTH);

  // 容器 800px（可用 794px），若用户尝试往右拖到 0.85 让右侧 chat 只剩 119px，应被严格钳制到右侧 >= 340px
  const clampedRightRatio = sl.clampSplitRatioForSize(0.85, 800, minLeft, minRight);
  const avail = 800 - 6;
  const chatWidth = Math.round(avail * (1 - clampedRightRatio));
  assert.ok(chatWidth >= sl.MIN_CHAT_PANE_WIDTH, `嵌套 chat 宽度 ${chatWidth}px 不得小于 ${sl.MIN_CHAT_PANE_WIDTH}px`);

  // 两列辅助区并排的子树最小总宽度应累加 SPLITTER_GAP_PX (240 + 240 + 6 = 486)
  const twoAuxCols = sl.createSplit("horizontal", 0.5, sl.createLeaf("diff"), sl.createLeaf("preview"));
  assert.equal(sl.minAxisPxForSubtree(twoAuxCols, "horizontal"), 240 + 240 + 6);
});

test("Step5 P1-G: 586px 精确临界容器下按最小需求比例等比锁定，彻底消除崩跌到 0.12 且 CodeWorkspace 无重复公式", async () => {
  const sl = await loadSplitLayout();

  // chat(340) + aux(240) + gap(6) = 586px 临界区：在 400 / 585 / 586 处必须稳定在 ~0.5862，绝不崩塌到 0.12 / 0.88
  const expectedAtThreshold = Math.round((340 / 580) * 10000) / 10000;
  for (const width of [400, 585, 586]) {
    assert.equal(sl.clampSplitRatioForSize(0.01, width, 340, 240), expectedAtThreshold);
    assert.equal(sl.clampSplitRatioForSize(0.99, width, 340, 240), expectedAtThreshold);
  }
  const low587 = sl.clampSplitRatioForSize(0.01, 587, 340, 240);
  const high587 = sl.clampSplitRatioForSize(0.99, 587, 340, 240);
  assert.ok(Math.abs(low587 - expectedAtThreshold) < 0.005, `587px 下边界应连续平滑: ${low587}`);
  assert.ok(Math.abs(high587 - expectedAtThreshold) < 0.005, `587px 上边界应连续平滑: ${high587}`);

  // 极端比例在小容器中受 [0.12, 0.88] 安全兜底钳制
  assert.equal(sl.clampSplitRatioForSize(0.5, 400, 500, 50), 0.88);
  assert.equal(sl.clampSplitRatioForSize(0.5, 400, 50, 500), 0.12);

  // 586px / 588px / 600px 临界与常规视口下 ARIA bounds 统一采用 Math.round，确保 min <= now <= max 恒成立
  const minR586 = sl.clampSplitRatioForSize(0.01, 586, 340, 240);
  const maxR586 = sl.clampSplitRatioForSize(0.99, 586, 340, 240);
  assert.deepEqual(sl.computeSplitAriaBounds(minR586, maxR586), { min: 59, max: 59 });

  const minR588 = sl.clampSplitRatioForSize(0.01, 588, 340, 240);
  const maxR588 = sl.clampSplitRatioForSize(0.99, 588, 340, 240);
  assert.deepEqual(sl.computeSplitAriaBounds(minR588, maxR588), { min: 58, max: 59 });

  const minR600 = sl.clampSplitRatioForSize(0.01, 600, 340, 240);
  const maxR600 = sl.clampSplitRatioForSize(0.99, 600, 340, 240);
  assert.deepEqual(sl.computeSplitAriaBounds(minR600, maxR600), { min: 57, max: 60 });

  for (const [minFirst, minSecond] of [
    [340, 240],
    [240, 240],
    [420, 240]
  ]) {
    for (let width = 200; width <= 2000; width += 1) {
      const minR = sl.clampSplitRatioForSize(0.01, width, minFirst, minSecond);
      const maxR = sl.clampSplitRatioForSize(0.99, width, minFirst, minSecond);
      const bounds = sl.computeSplitAriaBounds(minR, maxR);
      assert.ok(bounds.min <= bounds.max, `width=${width}: min(${bounds.min}) > max(${bounds.max})`);
      assert.ok(bounds.min >= 12 && bounds.max <= 88, `width=${width}: bounds out of [12,88]`);
      for (const rawRatio of [0.01, 0.25, 0.5, 0.75, 0.99]) {
        const clamped = sl.clampSplitRatioForSize(rawRatio, width, minFirst, minSecond);
        const now = Math.round(clamped * 100);
        assert.ok(
          bounds.min <= now && now <= bounds.max,
          `width=${width}, minFirst=${minFirst}, raw=${rawRatio}: now=${now} outside [${bounds.min}, ${bounds.max}]`
        );
      }
    }
  }

  // 异常输入（乱序区间、越界比例与 NaN）保护
  assert.deepEqual(sl.computeSplitAriaBounds(0.7, 0.3), { min: 30, max: 70 });
  assert.deepEqual(sl.computeSplitAriaBounds(-0.2, 1.5), { min: 0, max: 100 });
  assert.deepEqual(sl.computeSplitAriaBounds(Number.NaN, Number.POSITIVE_INFINITY), { min: 12, max: 88 });
});
