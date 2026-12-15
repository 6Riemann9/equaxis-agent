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
  const stackedView = sl.resolveAdaptiveWorkspaceView(legacyDeepSkewed, 1190, 850, "swarm");
  const stackedRects = sl.estimatePaneRects(stackedView.layout, 1190, 850);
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
