import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-settings-ctr-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import { fileURLToPath, pathToFileURL } from "node:url";
import { CURSOR_MARKER } from "@earendil-works/pi-tui";
import { CONFIG_SECTIONS, getAtPath, resolveSectionKeyPath, setAtPath } from "../src/config-sections.mjs";
import { loadEquaxisConfigLayers } from "../src/equaxis-config.mjs";
import { getLazyServiceByName } from "../src/lazy-lifecycle.mjs";
import { trustWorkspace } from "../src/workspace-trust.mjs";
import { visibleTuiWidth } from "../src/tui/equaxis-tui-view.mjs";
import {
  createSettingsCenter,
  formatSettingsText,
  loadPiSettingsLayers,
  persistSettingValue,
  sourceOf
} from "../src/tui/settings-center.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function makeSandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-settings-center-"));
  const cwd = path.join(root, "workspace");
  const agentDir = path.join(root, "agent");
  const globalConfigPath = path.join(root, "equaxis-global", "config.json");
  const prevEqxHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = path.join(root, "equaxis-home");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(path.dirname(globalConfigPath), { recursive: true });
  trustWorkspace(cwd);
  t.after(() => {
    if (prevEqxHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevEqxHome;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 });
  });
  return { root, cwd, agentDir, globalConfigPath };
}

async function createStrictPiTheme() {
  const { Theme } = await import("@earendil-works/pi-coding-agent");
  const raw = JSON.parse(fs.readFileSync(path.join(repoRoot, ".pi", "themes", "equaxis-twilight.json"), "utf8"));
  const resolveVar = (val, vars, seen = new Set()) => {
    if (typeof val === "number" || val === "" || val.startsWith("#") || /^ok(lch|hsl)\(/i.test(val)) return val;
    assert.ok(!seen.has(val));
    seen.add(val);
    return resolveVar(vars[val], vars, seen);
  };
  const fg = {};
  const bg = {};
  for (const [k, v] of Object.entries(raw.colors)) {
    const resolved = resolveVar(v, raw.vars ?? {});
    if (k.endsWith("Bg") || k === "selectedBg") bg[k] = resolved;
    else fg[k] = resolved;
  }
  return new Theme(fg, bg, "truecolor", { name: raw.name, appearance: raw.appearance });
}

test("7 大中文分组元数据完备且 compaction.* 归属已修正为 equaxis", () => {
  assert.deepEqual(
    CONFIG_SECTIONS.map((s) => s.id),
    ["appearance", "models", "governance", "memory", "tasks", "extensions", "monitoring"]
  );

  for (const section of CONFIG_SECTIONS) {
    assert.ok(/[\u4e00-\u9fff]/.test(section.titleZh), `${section.id} 缺少中文标题`);
    assert.ok(section.subtitleZh?.length > 0, `${section.id} 缺少中文副标题`);
    assert.ok(Array.isArray(section.keys) && section.keys.length > 0);
    for (const meta of section.keys) {
      assert.ok(meta.labelZh?.length > 0, `${section.id}.${meta.key} 缺少 labelZh`);
      assert.ok(meta.descriptionZh?.length > 0, `${section.id}.${meta.key} 缺少 descriptionZh`);
      assert.ok(Array.isArray(meta.keywords) && meta.keywords.length > 0, `${section.id}.${meta.key} 缺少 keywords`);
      assert.equal(typeof meta.hotReload, "boolean", `${section.id}.${meta.key} 缺少 hotReload`);
      if (meta.type === "enum") {
        assert.ok(Array.isArray(meta.options) && meta.options.length > 0);
        for (const opt of meta.options) {
          assert.ok(Object.hasOwn(meta.optionLabels ?? {}, opt), `${section.id}.${meta.key} 缺少 optionLabels["${opt}"]`);
        }
      }
      if (meta.type === "number") {
        assert.equal(typeof meta.min, "number");
        assert.equal(typeof meta.max, "number");
        assert.ok(meta.min <= meta.max);
        assert.ok(typeof meta.step === "number" && meta.step > 0);
      }
    }
  }

  const models = CONFIG_SECTIONS.find((s) => s.id === "models");
  assert.ok(models.keys.some((k) => k.key === "defaultThinkingLevel" && k.file === "settings"));
  assert.ok(models.keys.some((k) => k.key === "enabledModels" && k.file === "settings"));
  assert.ok(models.keys.some((k) => k.key === "plan.planner.model" && (k.file ?? models.file) === "equaxis"));

  const gov = CONFIG_SECTIONS.find((s) => s.id === "governance");
  assert.ok(gov.keys.some((k) => k.key === "desktop.defaultPermissionMode"));
  assert.ok(gov.keys.some((k) => k.key === "reliability.approval.externalEditRoots"));
  assert.ok(gov.keys.some((k) => k.key === "reliability.limits.maxRepairAttemptsPerError"));
  assert.ok(gov.keys.some((k) => k.key === "reliability.limits.maxRepeatedCalls"));
  assert.ok(gov.keys.some((k) => k.key === "reliability.toolRouting.maxCandidates"));
  assert.ok(gov.keys.some((k) => k.key === "sandbox.fallbackAllowed"));
  const app = CONFIG_SECTIONS.find((s) => s.id === "appearance");
  assert.equal(app.keys.some((k) => k.key === "desktop.defaultPermissionMode"), false);

  const mem = CONFIG_SECTIONS.find((s) => s.id === "memory");
  assert.ok(mem.keys.some((k) => k.key === "memory.sideQuery.enabled"));
  assert.ok(mem.keys.some((k) => k.key === "codeGraph.enabled"));
  assert.ok(mem.keys.some((k) => k.key === "wiki.enabled"));

  const mon = CONFIG_SECTIONS.find((s) => s.id === "monitoring");
  assert.ok(mon.keys.some((k) => k.key === "compaction.contextHygiene.spillByteLimit"));
  assert.ok(mon.keys.some((k) => k.key === "compaction.contextHygiene.spillLineLimit"));
  assert.ok(mon.keys.some((k) => k.key === "compaction.contextHygiene.headLines"));
  assert.ok(mon.keys.some((k) => k.key === "compaction.contextHygiene.tailLines"));
  const compactionKeys = mon.keys.filter((k) => k.key.startsWith("compaction."));
  assert.ok(compactionKeys.length >= 3);
  for (const ck of compactionKeys) {
    assert.equal(ck.file ?? mon.file, "equaxis", `${ck.key} 不得再归属 settings`);
  }
});

test("setAtPath 删除叶子后会自底向上清理空父对象且保留兄弟节点", () => {
  const input = { a: { b: { c: 1 } } };
  assert.deepEqual(setAtPath(input, "a.b.c", undefined), {});
  assert.deepEqual(input, { a: { b: { c: 1 } } });

  const withSibling = { a: { b: { c: 1, keep: true } }, other: 42 };
  assert.deepEqual(setAtPath(withSibling, "a.b.c", undefined), { a: { b: { keep: true } }, other: 42 });

  assert.deepEqual(setAtPath({ intact: true }, "missing.deep.path", undefined), { intact: true });
});

test("4 层 provenance 识别与跨层合并校验（含 externalEditRoots + compaction 空对象清理）", (t) => {
  const { cwd, agentDir, globalConfigPath } = makeSandbox(t);
  const options = { globalConfigPath, agentDir };
  let equaxisLayers = {
    ...loadEquaxisConfigLayers(cwd, { globalConfigPath }),
    bundled: { runtime: { profile: "minimal" } }
  };
  let piSettingsLayers = loadPiSettingsLayers(cwd, options);

  assert.equal(sourceOf(equaxisLayers, "runtime.profile", "equaxis", piSettingsLayers), "bundled");
  assert.equal(sourceOf(equaxisLayers, "ui.style", "equaxis", piSettingsLayers), "default");

  const gov = CONFIG_SECTIONS.find((s) => s.id === "governance");
  const policyMeta = gov.keys.find((k) => k.key === "reliability.approval.externalEditPolicy");
  const rootsMeta = gov.keys.find((k) => k.key === "reliability.approval.externalEditRoots");

  // 跨层校验：无 externalEditRoots 时设为 auto 应拒绝并保持磁盘干净
  const bad = persistSettingValue({
    cwd, scope: "project", section: gov, meta: policyMeta, value: "auto",
    equaxisLayers, piSettingsLayers, options
  });
  assert.ok(bad.error, "无 externalEditRoots 时 auto 应失败");
  assert.equal(fs.existsSync(equaxisLayers.projectPath), false);

  // 先在全局写入 externalEditRoots，再在项目设置 externalEditPolicy = "auto"，4 层合并后应通过
  const savedRoots = persistSettingValue({
    cwd, scope: "global", section: gov, meta: rootsMeta, value: ["/sandbox/ext"],
    equaxisLayers, piSettingsLayers, options
  });
  assert.equal(savedRoots.error, null);
  equaxisLayers = savedRoots.equaxisLayers;
  assert.equal(sourceOf(equaxisLayers, "reliability.approval.externalEditRoots", "equaxis", piSettingsLayers), "global");

  const savedPolicy = persistSettingValue({
    cwd, scope: "project", section: gov, meta: policyMeta, value: "auto",
    equaxisLayers, piSettingsLayers, options
  });
  assert.equal(savedPolicy.error, null);
  equaxisLayers = savedPolicy.equaxisLayers;
  assert.equal(sourceOf(equaxisLayers, "reliability.approval.externalEditPolicy", "equaxis", piSettingsLayers), "project");

  // compaction.enabled 应真实读写 equaxis.json 且重置后清理空父对象
  const mon = CONFIG_SECTIONS.find((s) => s.id === "monitoring");
  const compMeta = mon.keys.find((k) => k.key === "compaction.enabled");
  const savedComp = persistSettingValue({
    cwd, scope: "project", section: mon, meta: compMeta, value: false,
    equaxisLayers, piSettingsLayers, options
  });
  assert.equal(savedComp.error, null);
  assert.equal(getAtPath(savedComp.equaxisLayers.effective, "compaction.enabled"), false);

  const resetComp = persistSettingValue({
    cwd, scope: "project", section: mon, meta: compMeta, value: null,
    equaxisLayers: savedComp.equaxisLayers, piSettingsLayers, options
  });
  assert.equal(resetComp.error, null);
  const projJson = JSON.parse(fs.readFileSync(equaxisLayers.projectPath, "utf8"));
  assert.equal(projJson.compaction, undefined);
});

test("真实读写项目与全局 settings.json 且保留无关字段", (t) => {
  const { cwd, agentDir, globalConfigPath } = makeSandbox(t);
  const options = { globalConfigPath, agentDir };
  fs.writeFileSync(
    path.join(agentDir, "settings.json"),
    JSON.stringify({ quietStartup: true, theme: "equaxis-celadon", defaultProvider: "anthropic" }, null, 2)
  );

  const equaxisLayers = loadEquaxisConfigLayers(cwd, { globalConfigPath });
  let piLayers = loadPiSettingsLayers(cwd, options);
  const models = CONFIG_SECTIONS.find((s) => s.id === "models");
  const modelMeta = models.keys.find((k) => k.key === "defaultModel");
  const thinkMeta = models.keys.find((k) => k.key === "defaultThinkingLevel");
  const enabledMeta = models.keys.find((k) => k.key === "enabledModels");

  const r1 = persistSettingValue({
    cwd, scope: "global", section: models, meta: modelMeta, value: "claude-sonnet-4-6",
    equaxisLayers, piSettingsLayers: piLayers, options
  });
  assert.equal(r1.error, null);
  piLayers = r1.piSettingsLayers;
  const diskGlobal = JSON.parse(fs.readFileSync(piLayers.globalPath, "utf8"));
  assert.equal(diskGlobal.quietStartup, true);
  assert.equal(diskGlobal.theme, "equaxis-celadon");
  assert.equal(diskGlobal.defaultModel, "claude-sonnet-4-6");
  assert.equal(sourceOf(equaxisLayers, "defaultModel", "settings", piLayers), "global");

  const badThink = persistSettingValue({
    cwd, scope: "project", section: models, meta: thinkMeta, value: "turbo",
    equaxisLayers, piSettingsLayers: piLayers, options
  });
  assert.ok(badThink.error);

  const r2 = persistSettingValue({
    cwd, scope: "project", section: models, meta: thinkMeta, value: "high",
    equaxisLayers, piSettingsLayers: piLayers, options
  });
  assert.equal(r2.error, null);
  piLayers = r2.piSettingsLayers;
  assert.equal(sourceOf(equaxisLayers, "defaultThinkingLevel", "settings", piLayers), "project");

  const r3 = persistSettingValue({
    cwd, scope: "project", section: models, meta: enabledMeta, value: ["anthropic/claude-sonnet-4-6"],
    equaxisLayers, piSettingsLayers: piLayers, options
  });
  assert.equal(r3.error, null);
  assert.deepEqual(r3.effectiveValue, ["anthropic/claude-sonnet-4-6"]);
  const textDump = formatSettingsText(equaxisLayers, r3.piSettingsLayers, "models", "Thinking");
  assert.match(textDump, /high/);
});

test("SettingsCenterOverlay 在 Pi 1.8.0 严格 Theme 下完成全类型键盘与鼠标交互且零异常", async (t) => {
  const { cwd, agentDir, globalConfigPath } = makeSandbox(t);
  const storageOptions = { globalConfigPath, agentDir };
  const strictTheme = await createStrictPiTheme();
  assert.throws(() => strictTheme.fg("info", "bad"), /Unknown theme color/i);

  const equaxisLayers = loadEquaxisConfigLayers(cwd, { globalConfigPath });
  const piSettingsLayers = loadPiSettingsLayers(cwd, storageOptions);
  const emittedEvents = [];
  const themeHistory = [];
  const notifications = [];
  let renderCount = 0;
  let reloadCount = 0;
  let closed = false;

  const overlay = createSettingsCenter({
    cwd,
    layers: equaxisLayers,
    piSettingsLayers,
    storageOptions,
    theme: strictTheme,
    tui: { terminal: { rows: 28, columns: 100 } },
    termRows: 28,
    requestRender: () => { renderCount += 1; },
    done: () => { closed = true; },
    onReload: async () => { reloadCount += 1; },
    pi: { events: { emit: (ev, payload) => emittedEvents.push({ ev, payload }) } },
    ui: {
      theme: strictTheme,
      setTheme: (name) => themeHistory.push(name),
      notify: (msg, level) => notifications.push({ msg, level })
    }
  });

  // 宽屏 100 列与窄屏 58 列渲染不越界、不超 maxHeight
  for (const w of [100, 58]) {
    const lines = overlay.render(w);
    assert.ok(lines.length > 8 && lines.length <= Math.floor(28 * 0.86));
    for (const line of lines) assert.ok(visibleTuiWidth(line) <= w, `宽度 ${w} 行溢出`);
  }

  // 1) ui.theme 预览 + Esc 恢复 + 再选 equaxis-tokyo 提交
  overlay.handleInput("\r"); // 打开 ui.theme enum 列表
  const lightIdx = overlay.editState.options.indexOf("light");
  while (overlay.editState.cursor < lightIdx) overlay.handleInput("j");
  assert.equal(themeHistory.at(-1), "light");
  overlay.handleInput("\x1b"); // Esc 取消恢复原主题
  assert.equal(themeHistory.at(-1), "equaxis-twilight");
  assert.equal(overlay.editState, null);

  overlay.handleInput("\r");
  const tokyoIdx = overlay.editState.options.indexOf("equaxis-tokyo");
  while (overlay.editState.cursor < tokyoIdx) overlay.handleInput("j");
  overlay.handleInput("\r");
  assert.equal(themeHistory.at(-1), "equaxis-tokyo");
  assert.equal(emittedEvents.at(-1)?.ev, "equaxis:config-updated");
  assert.equal(emittedEvents.at(-1)?.payload?.key, "ui.theme");

  // 2) number 微调 (+/-) 与内联输入校验（含非法数字报错不死锁与有效数字保存）
  overlay.switchSection(6); // monitoring -> compaction.thresholdPercent
  overlay.selectedIndex = overlay.visibleKeys(overlay.sections[6]).findIndex((k) => k.key === "compaction.thresholdPercent");
  assert.ok(overlay.selectedIndex >= 0);
  const beforeNum = overlay.readEffectiveValue("compaction.thresholdPercent", "equaxis");
  overlay.handleInput("+");
  assert.equal(overlay.readEffectiveValue("compaction.thresholdPercent", "equaxis"), beforeNum + 5);
  overlay.handleInput("\r");
  const numLines = overlay.render(100).join("\n");
  assert.ok(numLines.includes(CURSOR_MARKER), "number 内联 Input 应保留 CURSOR_MARKER");
  overlay.handleInput("\x15"); // Ctrl+U 清空后输入非数字
  for (const ch of "abc") overlay.handleInput(ch);
  overlay.handleInput("\r");
  assert.equal(overlay.statusBanner?.tone, "error");
  overlay.handleInput("\x1b"); // Esc 退出不锁死
  assert.equal(overlay.editState, null);
  overlay.handleInput("\r");
  overlay.handleInput("\x15");
  for (const ch of "82") overlay.handleInput(ch);
  overlay.handleInput("\r");
  assert.equal(overlay.readEffectiveValue("compaction.thresholdPercent", "equaxis"), 82);

  // 3) boolean Space 切换 (ui.builtinTui)
  overlay.switchSection(0);
  overlay.selectedIndex = overlay.visibleKeys(overlay.sections[0]).findIndex((k) => k.key === "ui.builtinTui");
  const beforeBool = overlay.readEffectiveValue("ui.builtinTui", "equaxis");
  overlay.handleInput(" ");
  assert.equal(overlay.readEffectiveValue("ui.builtinTui", "equaxis"), !beforeBool);

  // 4) / 跨分组模糊搜索 + CURSOR_MARKER + 命中 externalEditPolicy 并切到 "deny"
  overlay.handleInput("/");
  const searchLines = overlay.render(96).join("\n");
  assert.ok(searchLines.includes(CURSOR_MARKER), "搜索框 Input 应保留 CURSOR_MARKER");
  for (const ch of "externalEditPolicy") overlay.handleInput(ch);
  overlay.handleInput("\r");
  assert.equal(overlay.sections[overlay.selectedSection].id, "governance");
  overlay.handleInput("\r");
  assert.equal(overlay.editState?.kind, "enum");
  const denyIdx = overlay.editState.options.indexOf("deny");
  assert.ok(denyIdx >= 0);
  while (overlay.editState.cursor < denyIdx) overlay.handleInput("j");
  while (overlay.editState.cursor > denyIdx) overlay.handleInput("k");
  overlay.handleInput("\r");
  assert.equal(overlay.readEffectiveValue("reliability.approval.externalEditPolicy", "equaxis"), "deny");
  overlay.handleInput("\x1b"); // Esc 清除过滤

  // 5) string 原值编辑 (advisor.model，无 JSON 引号 + 空串 + r 重置)
  overlay.switchSection(1); // models
  const advisorIdx = overlay.visibleKeys(overlay.sections[1]).findIndex((k) => k.key === "advisor.model");
  overlay.selectedIndex = advisorIdx;
  overlay.handleInput("\r");
  assert.equal(overlay.editState?.input?.getValue(), "");
  for (const ch of "claude-opus-4-6") overlay.handleInput(ch);
  overlay.handleInput("\r");
  assert.equal(overlay.readEffectiveValue("advisor.model", "equaxis"), "claude-opus-4-6");
  overlay.handleInput("\r");
  overlay.handleInput("\x15");
  overlay.handleInput("\r");
  assert.equal(overlay.readEffectiveValue("advisor.model", "equaxis"), "");
  overlay.handleInput("r");
  assert.equal(overlay.readEffectiveValue("advisor.model", "equaxis"), "");

  // 6) array 列表增删 (ui.externalExtensions：空态 -> 新增 -> 删除) + 缓存引用对比验证
  overlay.switchSection(0); // appearance
  const extIdx = overlay.visibleKeys(overlay.sections[0]).findIndex((k) => k.key === "ui.externalExtensions");
  overlay.selectedIndex = extIdx;
  overlay.handleInput("\r");
  assert.equal(overlay.editState?.kind, "array");
  assert.match(overlay.render(96).join("\n"), /当前列表为空/);
  overlay.handleInput("a");
  for (const ch of "pi-demo-plugin") overlay.handleInput(ch);
  overlay.handleInput("\r");
  assert.deepEqual(overlay.readEffectiveValue("ui.externalExtensions", "equaxis"), ["pi-demo-plugin"]);
  const afterAddRender = overlay.render(96);
  overlay.handleInput("d");
  assert.deepEqual(overlay.readEffectiveValue("ui.externalExtensions", "equaxis"), []);
  const afterDelRender = overlay.render(96);
  assert.notEqual(afterAddRender.join("\n"), afterDelRender.join("\n"), "数组增删后必须使渲染缓存失效");
  overlay.handleInput("\x1b");
  overlay.switchSection(2); // 切回 governance 测后续作用域切换

  // 7) s 切全局作用域写入 sandbox globalConfigPath + 鼠标交互 + hotReload 触发 R
  overlay.handleInput("s");
  assert.equal(overlay.scope, "global");
  const sbIdx = overlay.visibleKeys(overlay.sections[2]).findIndex((k) => k.key === "sandbox.enabled");
  overlay.selectedIndex = sbIdx;
  const beforeSb = overlay.readEffectiveValue("sandbox.enabled", "equaxis");
  overlay.handleInput(" "); // hotReload: false
  assert.equal(overlay.pendingReload, true);
  assert.equal(JSON.parse(fs.readFileSync(globalConfigPath, "utf8")).sandbox.enabled, !beforeSb);

  overlay.render(100);
  const firstLeftRow = [...overlay.layout.leftSectionRows.keys()][0];
  assert.ok(overlay.handleMouse({ type: "click", button: "left", x: 5, y: firstLeftRow })?.handled);
  assert.equal(overlay.selectedSection, 0);
  assert.ok(overlay.handleMouse({ type: "wheel", wheelDelta: 1, x: 40, y: 8 })?.handled);
  assert.equal(overlay.selectedIndex, 1);

  overlay.handleInput("R");
  assert.equal(closed, true);
  assert.equal(reloadCount, 1);
  assert.ok(renderCount > 10);
  assert.equal(notifications.length, 0);
});

test("settings-panel.ts 保持薄入口懒加载、无禁词、并注册 /config、/equaxis-settings 与 f2", async (t) => {
  const { cwd, agentDir } = makeSandbox(t);
  const srcPath = path.join(repoRoot, ".pi", "extensions", "settings-panel.ts");
  const src = fs.readFileSync(srcPath, "utf8");
  assert.equal(src.includes("spawnSync"), false);
  assert.match(src, /overlay:\s*true/);
  assert.match(src, /registerCommand\("equaxis-settings"/);
  assert.equal(/registerCommand\("settings"/.test(src), false);

  const extMod = await import(pathToFileURL(srcPath).href);
  const commands = new Map();
  const shortcuts = new Map();
  const tools = new Map();
  const handlers = new Map();
  const mockPi = {
    registerCommand: (name, opts) => commands.set(name, opts),
    registerShortcut: (key, opts) => shortcuts.set(key, opts),
    registerTool: (def) => tools.set(def.name, def),
    on: (ev, fn) => handlers.set(ev, fn),
    events: { emit: () => {} }
  };

  extMod.default(mockPi);
  assert.ok(commands.has("config"));
  assert.ok(commands.has("equaxis-settings"));
  assert.ok(shortcuts.has("f2"));
  assert.equal(tools.get("settings_panel")?.defaultActive, false);
  assert.equal(getLazyServiceByName("settings-panel", mockPi)?.snapshot().status, "idle");

  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const jsonNotes = [];
    await commands.get("config").handler("--json --section monitoring", {
      cwd,
      hasUI: false,
      ui: { notify: (msg) => jsonNotes.push(msg) }
    });
    assert.equal(getLazyServiceByName("settings-panel", mockPi)?.snapshot().status, "ready");
    const parsed = JSON.parse(jsonNotes[0]);
    assert.equal(parsed[0].id, "monitoring");
    const compEntry = parsed[0].entries.find((e) => e.dotPath === "compaction.enabled");
    assert.equal(compEntry?.file, "equaxis");

    const strictTheme = await createStrictPiTheme();
    let overlayOptionsSeen = null;
    let rendered = [];
    await shortcuts.get("f2").handler({
      cwd,
      mode: "tui",
      hasUI: true,
      ui: {
        theme: strictTheme,
        custom: async (factory, opts) => {
          overlayOptionsSeen = opts;
          const comp = factory({ terminal: { rows: 28 }, requestRender: () => {} }, strictTheme, {}, () => {});
          rendered = comp.render(92);
        }
      }
    });
    assert.equal(overlayOptionsSeen?.overlay, true);
    assert.deepEqual(overlayOptionsSeen?.overlayOptions, { anchor: "center", width: "90%", minWidth: 68, maxHeight: "88%" });
    assert.ok(rendered.length > 8);
  } finally {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  }
});

test("settings_panel 支持多词 OR 回退、AND 精度保护，且空命中返回 availableSections 引导", async (t) => {
  const { cwd, agentDir } = makeSandbox(t);
  const srcPath = path.join(repoRoot, ".pi", "extensions", "settings-panel.ts");
  const extMod = await import(`${pathToFileURL(srcPath).href}?v=multiword`);
  const tools = new Map();
  const mockPi = {
    registerCommand: () => {},
    registerShortcut: () => {},
    registerTool: (def) => tools.set(def.name, def),
    on: () => {},
    events: { emit: () => {} }
  };
  extMod.default(mockPi);
  const settingsTool = tools.get("settings_panel");
  assert.ok(settingsTool);

  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    // 1. 多词回退：connector + network + tun + proxy（Trace 中曾返回 sections:[] 的真实查询）
    const orRes = await settingsTool.execute("sp-1", { action: "view", search: "connector network tun proxy" }, undefined, undefined, { cwd });
    assert.ok(Array.isArray(orRes.details.sections) && orRes.details.sections.length > 0);
    const govSec = orRes.details.sections.find((s) => s.id === "governance");
    assert.ok(govSec);
    assert.ok(govSec.entries.some((e) => e.dotPath === "sandbox.network.allowTunFakeIp"));

    // 2. AND 精度保护："sandbox tun" 必须仅命中同时包含两词的条目，不被只含 "sandbox" 的项稀释
    const andRes = await settingsTool.execute("sp-2", { action: "view", search: "sandbox tun" }, undefined, undefined, { cwd });
    const allAndDotPaths = andRes.details.sections.flatMap((s) => s.entries.map((e) => e.dotPath));
    assert.deepEqual(allAndDotPaths, ["sandbox.network.allowTunFakeIp"]);

    // 3. 完全未命中时不再只返回空 sections，而应附带 availableSections 与 hint
    const missRes = await settingsTool.execute("sp-3", { action: "view", search: "zzzxxyyynotfound" }, undefined, undefined, { cwd });
    assert.deepEqual(missRes.details.sections, []);
    assert.ok(Array.isArray(missRes.details.availableSections) && missRes.details.availableSections.length === 7);
    assert.match(String(missRes.details.hint), /list-sections/);
  } finally {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  }
});

test("persistSettingValue seeds from legacy .pi/settings.json when .equaxis/settings.json does not exist", (t) => {
  const { cwd, agentDir } = makeSandbox(t);
  const legacyDir = path.join(cwd, ".pi");
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(
    path.join(legacyDir, "settings.json"),
    JSON.stringify({ defaultProvider: "anthropic", customLegacyField: "keep-me" }, null, 2),
    "utf8"
  );
  const storageOptions = { agentDir };
  const piSettingsLayers = loadPiSettingsLayers(cwd, storageOptions);
  assert.equal(fs.existsSync(path.join(cwd, ".equaxis", "settings.json")), false);

  const res = persistSettingValue({
    cwd,
    scope: "project",
    section: { file: "settings" },
    meta: { key: "defaultThinkingLevel", file: "settings" },
    value: "high",
    equaxisLayers: {},
    piSettingsLayers,
    options: storageOptions
  });
  assert.equal(res.error, null);
  const written = JSON.parse(fs.readFileSync(path.join(cwd, ".equaxis", "settings.json"), "utf8"));
  assert.equal(written.defaultProvider, "anthropic");
  assert.equal(written.customLegacyField, "keep-me");
  assert.equal(written.defaultThinkingLevel, "high");
});
