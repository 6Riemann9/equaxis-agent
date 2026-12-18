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
  // 终点曲率公式 κ(1) = (2/3) * (b * d) / L23^3（与直边相切三点共线保证 κ(0)=0）
  const kappaEnd = (2 / 3) * (k.b * k.d) / Math.pow(l23, 3);
  assert.ok(Math.abs(kappaEnd - 1 / k.r) < 1e-4, `expected κ(1)=${1 / k.r}, got ${kappaEnd}`);
  assert.ok(k.p <= 8.0 + 1e-9);

  // 小半径容器必须等比缩放到 maxP 以内，绝不产生自交反转
  const clamped = geometry.solveExactG2Corner(4.0, 0.6, 2.0);
  assert.equal(clamped.p, 2.0);
  assert.ok(clamped.r > 0 && clamped.r < 4.0);
});

test("resolveStrokeMetrics covers all 6 weights with monotonic HV/diagonal compensation", () => {
  const order = ["thin", "light", "regular", "medium", "semibold", "bold"];
  let prev = 0;
  for (const w of order) {
    const m = geometry.resolveStrokeMetrics(w);
    assert.ok(m.v > prev, `weight ${w} should strictly increase`);
    assert.ok(m.h < m.v, `horizontal stroke must be compensated thinner for ${w}`);
    assert.ok(m.d < m.v, `diagonal stroke must be compensated thinner for ${w}`);
    prev = m.v;
  }
  assert.equal(geometry.resolveStrokeMetrics().v, 1.5);
});

test("EquaxisIcons exports 28 unique icons using 24x24 flat-cut SVG and theme accent tokens", () => {
  const list = icons.EQUAXIS_ICON_LIST;
  assert.equal(list.length, 28);
  const ids = new Set(list.map((m) => m.id));
  assert.equal(ids.size, 28);

  const legacyNames = [
    "EqChatIcon",
    "EqCodeIcon",
    "EqTasksIcon",
    "EqObservabilityIcon",
    "EqCustomizeIcon",
    "EqFilesIcon",
    "EqDiffIcon",
    "EqTerminalIcon",
    "EqPreviewIcon",
    "EqSwarmIcon",
    "EqSandboxIcon",
    "EqNewProjectIcon"
  ];
  for (const name of legacyNames) {
    assert.equal(typeof icons[name], "function", `missing legacy export ${name}`);
  }

  for (const meta of list) {
    const regularSvg = renderToStaticMarkup(React.createElement(meta.component, { weight: "regular" }));
    assert.match(regularSvg, /viewBox="0 0 24 24"/, `${meta.name} viewBox`);
    assert.match(regularSvg, /stroke-linecap="butt"/, `${meta.name} must use flat-cut butt cap`);
    assert.doesNotMatch(regularSvg, /#10B981/i, `${meta.name} must not hardcode emerald`);
    assert.doesNotMatch(regularSvg, /NaN|undefined/, `${meta.name} invalid path value`);

    const boldSvg = renderToStaticMarkup(React.createElement(meta.component, { weight: "bold" }));
    assert.match(boldSvg, /stroke-width="2\.25"/, `${meta.name} bold stroke width`);

    const activeSvg = renderToStaticMarkup(React.createElement(meta.component, { active: true }));
    assert.match(activeSvg, /var\(--accent-primary\)/, `${meta.name} active must use theme accent var`);
  }

  const src = fs.readFileSync(path.join(ICONS_DIR, "EquaxisIcons.tsx"), "utf8");
  assert.doesNotMatch(src, /#10B981/i);
});
