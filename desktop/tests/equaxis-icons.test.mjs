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

test("EquaxisIcons exports 72 unique icons, unified EqIcon, and 35 compact 16x16 glyphs", () => {
  const list = icons.EQUAXIS_ICON_LIST;
  assert.equal(list.length, 72);
  assert.equal(new Set(list.map((m) => m.id)).size, 72);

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
    ["archive", "cpu", "diff", "external-link", "eye", "eye-off", "file-code", "file-text", "folder-open", "git-branch", "git-merge", "git-pull-request", "hard-drive", "history", "keyboard", "lock", "maximize-2", "mic-off", "minimize-2", "pin-off", "preview", "puzzle", "refresh-cw", "rotate-ccw", "server", "split-horizontal", "swarm", "tasks", "terminal", "trash", "volume", "volume-x", "zoom-in", "zoom-out", "zoom-reset"]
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

  // v0.5.1：3 枚缩放图标复用 search 镜框并在 ≤18px 自动切换 16×16 compact，plus/chevron 保持光学补偿与对称
  for (const id of ["zoom-in", "zoom-out", "zoom-reset"]) {
    const zStd = renderToStaticMarkup(React.createElement(icons.EqIcon, { name: id, size: 24 }));
    const z14 = renderToStaticMarkup(React.createElement(icons.EqIcon, { name: id, size: 14 }));
    const z16 = renderToStaticMarkup(React.createElement(icons.EqIcon, { name: id, size: 16 }));
    assert.match(zStd, /cx="10\.5"[^>]*cy="10\.5"[^>]*r="6\.5"/, `${id} std lens`);
    assert.match(z14, /viewBox="0 0 16 16"/, `${id} 14px compact`);
    assert.match(z16, /viewBox="0 0 16 16"/, `${id} 16px compact`);
    assert.match(z14, /cx="6\.5"[^>]*cy="6\.5"[^>]*r="5"/, `${id} compact lens`);
    // compact 14px 与 16px 几何一致（compact14 特化仅保留给 diff）
    const z14Med = renderToStaticMarkup(React.createElement(icons.EqIcon, { name: id, size: 14, weight: "medium" }))
      .replace(/\s(?:width|height)="14"/g, "");
    const zCmpMed = renderToStaticMarkup(React.createElement(icons.EqIcon, { name: id, optical: "compact", weight: "medium" }))
      .replace(/\sclass="shrink-0 h-4 w-4"/, ' class="shrink-0"');
    assert.equal(z14Med, zCmpMed, `${id} must not diverge as compact14`);
  }
  const plusReg = renderToStaticMarkup(React.createElement(icons.EqPlusIcon, { weight: "regular" }));
  assert.match(plusReg, /x1="12"[^>]*y1="4"[^>]*x2="12"[^>]*y2="20"[^>]*stroke-width="1\.83"/);
  assert.match(plusReg, /x1="4"[^>]*y1="12"[^>]*x2="20"[^>]*y2="12"[^>]*stroke-width="1\.684"/);
  for (const id of ["chevron-down", "chevron-right", "chevron-up"]) {
    const chReg = renderToStaticMarkup(React.createElement(icons.EqIcon, { name: id, weight: "regular" }));
    assert.match(chReg, /stroke-width="1\.86"/, `${id} 1.24x regular stroke`);
  }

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

  // Batch 3A：refresh-cw 严格 C2 中心对称（标准 (12,12)、紧凑 (8,8)），且 8 枚均不发散为 compact14
  for (const [optical, center] of [["standard", 24], ["compact", 16]]) {
    const svg = renderToStaticMarkup(React.createElement(icons.EqRefreshCwIcon, { optical, weight: "regular" }));
    const nums = [...svg.matchAll(/[MLHV]\s*(-?\d+(?:\.\d+)?)(?:\s+(-?\d+(?:\.\d+)?))?/g)];
    assert.ok(nums.length >= 6, `refresh-cw ${optical} should have symmetric dual arcs + arrows`);
    // 验证每个路径端点 (x, y) 均存在精确反演点 (center - x, center - y)
    const paths = [...svg.matchAll(/d="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(paths.length, 4, `refresh-cw ${optical} should emit 4 path primitives`);
    const pts = (d) => {
      const out = [];
      for (const m of d.matchAll(/([MA])\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)(?:\s+[\d.]+\s+\d+\s+\d+\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?))?/g)) {
        if (m[1] === "M") out.push([Number(m[2]), Number(m[3])]);
        else out.push([Number(m[4]), Number(m[5])]);
      }
      return out;
    };
    const [topArc, botArc] = [pts(paths[0]), pts(paths[2])];
    assert.equal(topArc.length, 2);
    assert.equal(botArc.length, 2);
    for (let i = 0; i < 2; i += 1) {
      assert.ok(Math.abs(topArc[i][0] + botArc[i][0] - center) < 1e-6, `${optical} arc x sum`);
      assert.ok(Math.abs(topArc[i][1] + botArc[i][1] - center) < 1e-6, `${optical} arc y sum`);
    }
    const [topV] = [...paths[1].matchAll(/V\s*(-?\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
    const [botV] = [...paths[3].matchAll(/V\s*(-?\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
    const [topH] = [...paths[1].matchAll(/H\s*(-?\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
    const [botH] = [...paths[3].matchAll(/H\s*(-?\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
    assert.ok(Math.abs(topV + botV - center) < 1e-6, `${optical} arrow V sum`);
    assert.ok(Math.abs(topH + botH - center) < 1e-6, `${optical} arrow H sum`);
  }
  for (const id of ["refresh-cw", "folder-open", "external-link", "git-branch", "file-code", "archive", "pin-off", "split-horizontal"]) {
    const c14 = renderToStaticMarkup(React.createElement(icons.EqIcon, { name: id, size: 14, weight: "medium" }))
      .replace(/\s(?:width|height)="14"/g, "");
    const c16 = renderToStaticMarkup(React.createElement(icons.EqIcon, { name: id, optical: "compact", weight: "medium" }))
      .replace(/\sclass="shrink-0 h-4 w-4"/, ' class="shrink-0"');
    assert.equal(c14, c16, `${id} must not diverge as compact14`);
  }

  // Batch 3B：maximize-2 / minimize-2 共享完全一致的 45° 对角线箭杆，且 8 枚均不发散为 compact14
  for (const [optical, shaft] of [
    ["standard", "M 20 4 L 14 10 M 4 20 L 10 14"],
    ["compact", "M 13.5 2.5 L 9.5 6.5 M 2.5 13.5 L 6.5 9.5"]
  ]) {
    const maxSvg = renderToStaticMarkup(React.createElement(icons.EqMaximize2Icon, { optical }));
    const minSvg = renderToStaticMarkup(React.createElement(icons.EqMinimize2Icon, { optical }));
    assert.ok(maxSvg.includes(shaft), `maximize-2 ${optical} diagonal shaft`);
    assert.ok(minSvg.includes(shaft), `minimize-2 ${optical} diagonal shaft`);
  }
  for (const id of ["file-text", "maximize-2", "minimize-2", "eye", "eye-off", "lock", "git-pull-request", "git-merge"]) {
    const c14 = renderToStaticMarkup(React.createElement(icons.EqIcon, { name: id, size: 14, weight: "medium" }))
      .replace(/\s(?:width|height)="14"/g, "");
    const c16 = renderToStaticMarkup(React.createElement(icons.EqIcon, { name: id, optical: "compact", weight: "medium" }))
      .replace(/\sclass="shrink-0 h-4 w-4"/, ' class="shrink-0"');
    assert.equal(c14, c16, `${id} must not diverge as compact14`);
  }

  // 消息操作栏激活态与默认态文字色必须互斥（禁止同时挂 text-[var(--text-muted)] 与 text-[var(--accent-primary)]）
  const barSrc = fs.readFileSync(path.resolve(ICONS_DIR, "../chat/ChatMessageActionBar.tsx"), "utf8");
  assert.match(barSrc, /ACTION_BTN_ACTIVE/);
  assert.match(barSrc, /isSpeakingThis \? ACTION_BTN_ACTIVE : ACTION_BTN_IDLE/);
  assert.match(barSrc, /pinned \? ACTION_BTN_ACTIVE : ACTION_BTN_IDLE/);
  assert.match(barSrc, /copied \? ACTION_BTN_SUCCESS : ACTION_BTN_IDLE/);

  // v0.7.1：eye-off 紧凑档省略瞳孔残弧并扩大外廓间距至 1.85，标准档保留 90° 瞳孔残弧
  const eyeOffStd = renderToStaticMarkup(React.createElement(icons.EqEyeOffIcon, { size: 24 }));
  const eyeOffCmp = renderToStaticMarkup(React.createElement(icons.EqEyeOffIcon, { size: 14 }));
  assert.ok(eyeOffStd.includes("M 12 9 A 3 3 0 0 1 15 12"), "eye-off std should keep pupil arcs");
  assert.ok(!eyeOffCmp.includes("A 2.1"), "eye-off compact should omit tiny pupil arcs for small-size clarity");
  assert.ok(eyeOffCmp.includes("M 6.3 3.68"), "eye-off compact should use widened outer contour gap");

  // v0.7.1：NerdGitBranchIcon 与 NerdGitPrIcon 桥接至自研 EqIcon；WorktreeExitModal 不再混用已有自研图标
  const fileTypeSrc = fs.readFileSync(path.join(ICONS_DIR, "FileTypeIcons.tsx"), "utf8");
  assert.match(fileTypeSrc, /NerdGitBranchIcon[\s\S]*?<EqIcon name="git-branch"/);
  assert.match(fileTypeSrc, /NerdGitPrIcon[\s\S]*?<EqIcon name="git-pull-request"/);
  const wtSrc = fs.readFileSync(path.resolve(ICONS_DIR, "../WorktreeExitModal.tsx"), "utf8");
  const wtLucide = wtSrc.match(/import\s*\{([^}]+)\}\s*from\s*["']lucide-react["']/)?.[1] ?? "";
  assert.doesNotMatch(wtLucide, /\b(X|GitBranch|Archive|Trash2)\b/);

  // 扫描拆分后的全部图标子模块，确认无硬编码翡翠绿
  for (const modFile of [
    "geometry.ts", "IconBase.tsx", "navigation.tsx", "settings.tsx", "workspace.tsx",
    "files.tsx", "git.tsx", "visibility.tsx", "actions.tsx", "registry.tsx", "EquaxisIcons.tsx"
  ]) {
    const src = fs.readFileSync(path.join(ICONS_DIR, modFile), "utf8");
    assert.doesNotMatch(src, /#10B981/i, `${modFile} must not hardcode emerald`);
  }
});
