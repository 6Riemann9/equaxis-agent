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
  `equaxis-mini-pane-test-${process.pid}`
);

let modPromise = null;
async function loadMiniPaneLayout() {
  if (!modPromise) {
    modPromise = (async () => {
      fs.mkdirSync(cacheDir, { recursive: true });
      await build({
        entryPoints: [path.join(desktopRoot, "src", "renderer", "lib", "mini-pane-layout.ts")],
        outdir: cacheDir,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        splitting: false,
        platform: "neutral",
        format: "esm",
        target: "node22",
        logLevel: "silent"
      });
      return await import(pathToFileURL(path.join(cacheDir, "mini-pane-layout.mjs")).href);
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

test("computeAutoRailCollapseMap expands all panes in tall viewport, folds overflow in short viewport, and respects manual choices", async () => {
  const m = await loadMiniPaneLayout();
  const panes = ["diff", "terminal", "inspector", "preview", "sidechat"];

  // 充裕高度下全部展开
  const tallMap = m.computeAutoRailCollapseMap(panes, 1200, {});
  assert.deepEqual(tallMap, {
    diff: false,
    terminal: false,
    inspector: false,
    preview: false,
    sidechat: false
  });

  // 紧凑高度 (520px) 下至少展开前 2 个，其余自动折叠为 32px 状态条
  const shortMap = m.computeAutoRailCollapseMap(panes, 520, {});
  assert.equal(shortMap.diff, false);
  assert.equal(shortMap.terminal, false);
  assert.equal(shortMap.inspector, true);
  assert.equal(shortMap.preview, true);
  assert.equal(shortMap.sidechat, true);

  // 手动指定某项折叠或展开时严格尊重用户选择
  const manualMap = m.computeAutoRailCollapseMap(
    panes,
    520,
    { terminal: true, preview: false }
  );
  assert.equal(manualMap.terminal, true);
  assert.equal(manualMap.preview, false);
  assert.equal(manualMap.diff, false);
});

test("pickPreviewDevScripts prioritizes dev/start servers and filters out check/test/lint/typecheck scripts", async () => {
  const m = await loadMiniPaneLayout();
  const scripts = [
    { name: "check", command: "node scripts/check-types.mjs && node scripts/check-arch-deps.mjs" },
    { name: "test", command: "node --test tests/*.test.mjs" },
    { name: "lint", command: "eslint ." },
    { name: "typecheck", command: "tsc --noEmit" },
    { name: "build", command: "vite build" },
    { name: "serve:docs", command: "vite preview" },
    { name: "dev:web", command: "node dist/main/bridge-server.mjs" },
    { name: "dev", command: "vite" },
    { name: "start", command: "electron ." }
  ];

  const picked = m.pickPreviewDevScripts(scripts);
  assert.deepEqual(
    picked.map((s) => s.name),
    ["dev:web", "dev", "start", "serve:docs"]
  );

  assert.deepEqual(
    m.pickPreviewDevScripts([
      { name: "check", command: "tsc --noEmit" },
      { name: "test", command: "vitest" }
    ]),
    []
  );
});

test("splitPathDisplay highlights basename cleanly and sortMiniFileNodes demotes hidden/build dirs", async () => {
  const m = await loadMiniPaneLayout();

  assert.deepEqual(m.splitPathDisplay(".pi/extensions/reliability-harness.ts"), {
    name: "reliability-harness.ts",
    dir: ".pi/extensions"
  });
  assert.deepEqual(m.splitPathDisplay("desktop\\src\\renderer\\App.tsx"), {
    name: "App.tsx",
    dir: "desktop/src/renderer"
  });
  assert.deepEqual(m.splitPathDisplay("README.md"), {
    name: "README.md",
    dir: ""
  });

  const sorted = m.sortMiniFileNodes([
    { name: ".github", kind: "dir", relPath: ".github" },
    { name: "node_modules", kind: "dir", relPath: "node_modules" },
    { name: "package.json", kind: "file", relPath: "package.json" },
    { name: ".pi", kind: "dir", relPath: ".pi" },
    { name: "src", kind: "dir", relPath: "src" },
    { name: "desktop", kind: "dir", relPath: "desktop" },
    { name: "dist", kind: "dir", relPath: "dist" },
    { name: "README.md", kind: "file", relPath: "README.md" }
  ]);
  assert.deepEqual(
    sorted.map((n) => n.name),
    ["desktop", "src", "package.json", "README.md", ".github", ".pi", "dist", "node_modules"]
  );
});

test("partitionMiniPanesBySide & moveMiniPaneInRails keep left/right rails independent and ordered", async () => {
  const m = await loadMiniPaneLayout();
  const initialPanes = ["diff", "inspector", "terminal"];
  const emptyState = { sides: {}, order: [] };

  // 默认全部归入右侧并保留缩小顺序
  assert.deepEqual(m.partitionMiniPanesBySide(initialPanes, emptyState), {
    left: [],
    right: ["diff", "inspector", "terminal"]
  });

  // 将单个面板移到左侧，仅左侧单独显示 terminal，右侧继续自动排列 diff + inspector
  const s1 = m.moveMiniPaneInRails(initialPanes, emptyState, "terminal", "left");
  assert.deepEqual(m.partitionMiniPanesBySide(initialPanes, s1), {
    left: ["terminal"],
    right: ["diff", "inspector"]
  });

  // 再把 inspector 移到左侧 index=0，位于 terminal 上方
  const s2 = m.moveMiniPaneInRails(initialPanes, s1, "inspector", "left", 0);
  assert.deepEqual(m.partitionMiniPanesBySide(initialPanes, s2), {
    left: ["inspector", "terminal"],
    right: ["diff"]
  });

  // 关闭一个面板（从 minimizedPanes 移除 terminal）后，剩余顺序依然完整保留
  assert.deepEqual(m.partitionMiniPanesBySide(["diff", "inspector"], s2), {
    left: ["inspector"],
    right: ["diff"]
  });
});

test("computeRailWidth prevents dual-rail overlap and resolveMiniDragTarget maps side and insertion slot", async () => {
  const m = await loadMiniPaneLayout();

  assert.equal(m.computeRailWidth(1200, true), 304);
  const narrowDual = m.computeRailWidth(520, true);
  assert.ok(narrowDual <= 242, `expected <= 242, got ${narrowDual}`);
  assert.ok(narrowDual * 2 + 20 + 16 <= 520);
  assert.equal(m.computeRailWidth(520, false), 304);

  const containerRect = { left: 100, top: 0, width: 800, height: 600 };
  const bounds = {
    left: [
      { id: "terminal", top: 40, bottom: 180 }, // mid = 110
      { id: "files", top: 190, bottom: 330 } // mid = 260
    ],
    right: [{ id: "diff", top: 40, bottom: 200 }] // mid = 120
  };

  // 指针在左半边中线上方 -> left index 0
  assert.deepEqual(
    m.resolveMiniDragTarget(250, 80, containerRect, bounds, "diff"),
    { side: "left", index: 0 }
  );
  // 指针在左侧两张卡片之间 -> left index 1
  assert.deepEqual(
    m.resolveMiniDragTarget(250, 185, containerRect, bounds, "diff"),
    { side: "left", index: 1 }
  );
  // 指针在左侧底部 -> left index 2
  assert.deepEqual(
    m.resolveMiniDragTarget(250, 420, containerRect, bounds, "diff"),
    { side: "left", index: 2 }
  );
  // 拖拽自身（terminal）到右半区 -> 忽略自身，right index 0 / 1
  assert.deepEqual(
    m.resolveMiniDragTarget(700, 90, containerRect, bounds, "terminal"),
    { side: "right", index: 0 }
  );
  assert.deepEqual(
    m.resolveMiniDragTarget(700, 260, containerRect, bounds, "terminal"),
    { side: "right", index: 1 }
  );
});

test("AppPreviewPane 控制栏支持容器响应式折行且防止地址栏在窄面板溢出叠字", () => {
  const previewSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "AppPreviewPane.tsx"),
    "utf8"
  );
  assert.match(previewSrc, /className="@container flex h-full flex-col overflow-hidden/);
  assert.match(previewSrc, /className="flex shrink-0 flex-wrap items-center/);
  assert.match(previewSrc, /basis-full[^"]*overflow-hidden[^"]*data-testid|order-3 flex h-7 w-full min-w-0 basis-full items-center gap-1\.5 overflow-hidden/);
  for (const testId of [
    "preview-address-input",
    "preview-agent-inspect-btn",
    "preview-browser-btn"
  ]) {
    assert.ok(previewSrc.includes(`data-testid="${testId}"`), `缺少 data-testid="${testId}"`);
  }
});
