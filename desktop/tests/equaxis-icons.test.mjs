import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const esbuild = require("esbuild");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

const ICONS_DIR = path.resolve(import.meta.dirname, "../src/renderer/components/icons");

function loadTsModule(fileName) {
  const entry = path.join(ICONS_DIR, fileName);
  const built = esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    jsx: "automatic",
    external: ["react", "react/jsx-runtime"],
    logLevel: "silent"
  });
  const mod = { exports: {} };
  new Function("require", "module", "exports", built.outputFiles[0].text)(require, mod, mod.exports);
  return mod.exports;
}

const geometry = loadTsModule("geometry.ts");
const icons = loadTsModule("EquaxisIcons.tsx");

test("solveExactG2Corner satisfies exact G2 curvature κ(0)=0 and κ(1)=1/r", () => {
  const r = 3.0;
  const k = geometry.solveExactG2Corner(r, 0.6, 8.0);
  const alpha = (Math.PI / 4) * k.s;
  const l23 = k.r * Math.tan(alpha / 2);
  const kappaEnd = (2 / 3) * (k.b * k.d) / Math.pow(l23, 3);
  assert.ok(Math.abs(kappaEnd - 1 / k.r) < 1e-4, `expected κ(1)=${1 / k.r}, got ${kappaEnd}`);
  assert.ok(k.p <= 8.0 + 1e-9);

  const clamped = geometry.solveExactG2Corner(4.0, 0.6, 2.0);
  assert.equal(clamped.p, 2.0);
  assert.ok(clamped.r > 0 && clamped.r < 4.0);

  // 右下破角 G2 矩形必须是开放路径且以指定端点起止
  const open = geometry.g2OpenRectBRPath(2, 4, 20, 16, 3, 11.8, 11.2, 0.6);
  assert.ok(open.startsWith("M 11.8 20 "), open);
  assert.ok(open.endsWith("L 22 11.2"), open);
  assert.ok(!open.endsWith("Z"));

  // 右上 45° 折角文档路径必须是闭合路径且包含折角斜边
  const doc = geometry.g2FileDocPath(4.2, 2.4, 15.6, 19.2, 2.4, 5.0, 0.6);
  assert.ok(doc.startsWith("M 14.8 2.4 L 19.8 7.4 "), doc);
  assert.ok(doc.endsWith(" Z"));
});

test("stroke metrics cover all 6 weights and compact clamps horizontal >= 1px when v >= 1", () => {
  const order = ["thin", "light", "regular", "medium", "semibold", "bold"];
  let prev = 0;
  let prevC = 0;
  for (const w of order) {
    const m = geometry.resolveStrokeMetrics(w);
    assert.ok(m.v > prev, `standard weight ${w} should strictly increase`);
    assert.ok(m.h < m.v, `standard horizontal stroke must be thinner for ${w}`);
    assert.ok(m.d < m.v, `standard diagonal stroke must be thinner for ${w}`);
    prev = m.v;

    const mc = geometry.resolveCompactStrokeMetrics(w);
    assert.ok(mc.v > prevC, `compact weight ${w} should strictly increase`);
    if (mc.v >= 1.0) {
      assert.ok(mc.h >= 1.0, `compact horizontal stroke must stay >= 1.0px for ${w}`);
    }
    prevC = mc.v;
  }
  assert.equal(geometry.resolveStrokeMetrics().v, 1.5);
  assert.equal(geometry.resolveCompactStrokeMetrics().v, 1.08);
  assert.deepEqual(geometry.resolveIconPresentation(14), { optical: "compact", weight: "medium" });
  assert.deepEqual(geometry.resolveIconPresentation(16), { optical: "compact", weight: "regular" });
  assert.deepEqual(geometry.resolveIconPresentation(24), { optical: "standard", weight: "regular" });
  assert.deepEqual(geometry.resolveIconPresentation(14, "bold", "standard"), { optical: "standard", weight: "bold" });
});

test("EquaxisIcons exports 52 unique icons, unified EqIcon, and 16 compact 16x16 glyphs", () => {
  const list = icons.EQUAXIS_ICON_LIST;
  assert.equal(list.length, 52);
  assert.equal(new Set(list.map((m) => m.id)).size, 52);

  const legacyNames = [
    "EqChatIcon", "EqCodeIcon", "EqTasksIcon", "EqObservabilityIcon",
    "EqCustomizeIcon", "EqFilesIcon", "EqDiffIcon", "EqTerminalIcon",
    "EqPreviewIcon", "EqSwarmIcon", "EqSandboxIcon", "EqNewProjectIcon"
  ];
  for (const name of legacyNames) {
    assert.equal(typeof icons[name], "function", `missing legacy export ${name}`);
  }

  const compactIds = [];
  for (const meta of list) {
    const regularSvg = renderToStaticMarkup(React.createElement(meta.component, { weight: "regular" }));
    assert.match(regularSvg, /viewBox="0 0 24 24"/, `${meta.name} viewBox`);
    assert.match(regularSvg, /stroke-linecap="butt"/, `${meta.name} flat-cut butt cap`);
    assert.doesNotMatch(regularSvg, /#10B981/i, `${meta.name} must not hardcode emerald`);
    assert.doesNotMatch(regularSvg, /NaN|undefined/, `${meta.name} invalid path value`);

    const boldSvg = renderToStaticMarkup(React.createElement(meta.component, { weight: "bold" }));
    assert.match(boldSvg, /stroke-width="2\.25"/, `${meta.name} bold stroke width`);

    const activeSvg = renderToStaticMarkup(React.createElement(meta.component, { active: true }));
    assert.match(activeSvg, /var\(--accent-primary\)/, `${meta.name} active must use theme accent var`);

    const compactSvg = renderToStaticMarkup(
      React.createElement(meta.component, { optical: "compact", weight: "medium" })
    );
    assert.doesNotMatch(compactSvg, /NaN|undefined/);
    if (meta.hasCompact) {
      assert.match(compactSvg, /viewBox="0 0 16 16"/, `${meta.name} compact viewBox`);
      compactIds.push(meta.id);
    } else {
      assert.match(compactSvg, /viewBox="0 0 24 24"/, `${meta.name} non-compact viewBox`);
    }
  }
  assert.deepEqual(
    compactIds.sort(),
    ["cpu", "diff", "hard-drive", "history", "keyboard", "mic-off", "preview", "puzzle", "rotate-ccw", "server", "swarm", "tasks", "terminal", "trash", "volume", "volume-x"]
  );

  // 统一 <EqIcon /> 按 size=14 自动启用 compact + medium，size=16 自动启用 compact + regular
  const term14 = renderToStaticMarkup(React.createElement(icons.EqIcon, { name: "terminal", size: 14 }));
  assert.match(term14, /viewBox="0 0 16 16"/);
  assert.match(term14, /stroke-width="1\.25"/);
  const tasks16 = renderToStaticMarkup(React.createElement(icons.EqIcon, { name: "tasks", size: 16 }));
  assert.match(tasks16, /viewBox="0 0 16 16"/);
  assert.match(tasks16, /stroke-width="1\.08"/);

  // 确认工作区与最小化面板共用 WorkspacePaneIcon，不再出现 files 映射为 code 的漂移
  const miniSrc = fs.readFileSync(path.resolve(ICONS_DIR, "../mini-rail/MiniPaneBadge.tsx"), "utf8");
  assert.match(miniSrc, /WorkspacePaneIcon/);
  assert.doesNotMatch(miniSrc, /NerdCodeWorkspaceIcon/);

  // 14px Diff 减号锁定 y=12（12×14/16=10.5 半像素中心），16px 保持 y=11.5 不变
  const diff14 = renderToStaticMarkup(React.createElement(icons.EqIcon, { name: "diff", size: 14 }));
  const diff16 = renderToStaticMarkup(React.createElement(icons.EqIcon, { name: "diff", size: 16 }));
  assert.match(diff14, /y1="12"[^>]*y2="12"/);
  assert.match(diff16, /y1="11\.5"[^>]*y2="11\.5"/);

  // Swarm 双层语义：功能导航（WorkspacePaneIcon / CodeWorkspace）使用三联蜂巢，Agent 协作保留 PixelBeeAvatar
  const paneIconSrc = fs.readFileSync(path.join(ICONS_DIR, "WorkspacePaneIcon.tsx"), "utf8");
  assert.doesNotMatch(paneIconSrc, /<PixelBeeAvatar|from\s+["'][^"']*PixelBeeAvatar["']/);
  assert.match(paneIconSrc, /case "swarm":/);
  const codeWsSrc = fs.readFileSync(path.resolve(ICONS_DIR, "../CodeWorkspace.tsx"), "utf8");
  assert.doesNotMatch(codeWsSrc, /<PixelBeeAvatar|from\s+["'][^"']*PixelBeeAvatar["']/);
  const bucketSrc = fs.readFileSync(path.resolve(ICONS_DIR, "../sidebar/SidebarSwarmBucket.tsx"), "utf8");
  assert.match(bucketSrc, /<PixelBeeAvatar/);

  // 消息操作栏激活态与默认态文字色必须互斥（禁止同时挂 text-[var(--text-muted)] 与 text-[var(--accent-primary)]）
  const barSrc = fs.readFileSync(path.resolve(ICONS_DIR, "../chat/ChatMessageActionBar.tsx"), "utf8");
  assert.match(barSrc, /ACTION_BTN_ACTIVE/);
  assert.match(barSrc, /isSpeakingThis \? ACTION_BTN_ACTIVE : ACTION_BTN_IDLE/);
  assert.match(barSrc, /pinned \? ACTION_BTN_ACTIVE : ACTION_BTN_IDLE/);
  assert.match(barSrc, /copied \? ACTION_BTN_SUCCESS : ACTION_BTN_IDLE/);

  const src = fs.readFileSync(path.join(ICONS_DIR, "EquaxisIcons.tsx"), "utf8");
  assert.doesNotMatch(src, /#10B981/i);
});
