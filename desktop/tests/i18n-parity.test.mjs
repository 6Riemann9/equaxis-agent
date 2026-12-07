import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import ts from "typescript";
import {
  checkI18nRatchet,
  collectI18nScanFiles,
  parseI18nRatchetArgs,
  scanFileIsZhTernaries
} from "../../scripts/check-i18n-ratchet.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-i18n-parity-test-"));

let compiledPromise = null;

after(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // catch-ok: 测试临时目录清理失败不影响测试结果
  }
});

/** 编译并加载桌面端 i18n 模块与分层词库，验证零 DOM/React 纯净运行能力 */
async function loadI18nModules() {
  if (!compiledPromise) {
    compiledPromise = (async () => {
      const outDir = path.join(tmpDir, "bundle");
      fs.mkdirSync(outDir, { recursive: true });
      await build({
        entryPoints: [
          path.join(desktopRoot, "src", "renderer", "lib", "i18n.ts"),
          path.join(desktopRoot, "src", "renderer", "lib", "locales", "index.ts")
        ],
        outdir: outDir,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        format: "esm",
        platform: "neutral",
        target: "node20",
        absWorkingDir: desktopRoot,
        logLevel: "silent"
      });
      const i18nMod = await import(pathToFileURL(path.join(outDir, "i18n.mjs")).href);
      const localesMod = await import(pathToFileURL(path.join(outDir, "locales", "index.mjs")).href);
      return { i18nMod, localesMod };
    })();
  }
  return compiledPromise;
}

function extractPlaceholders(text) {
  const matches = String(text).match(/\{([a-zA-Z0-9_]+)\}/g) ?? [];
  return [...new Set(matches)].sort();
}

test("M15-7: zh 与 en 分层词库键名与插值占位符 100% 对称且均非空", async () => {
  const { localesMod } = await loadI18nModules();
  const { zhMessages, enMessages } = localesMod;

  const zhKeys = Object.keys(zhMessages).sort();
  const enKeys = Object.keys(enMessages).sort();
  assert.ok(zhKeys.length >= 250, `词库键数量过少：${zhKeys.length}`);

  const zhSet = new Set(zhKeys);
  const enSet = new Set(enKeys);
  const missingInEn = zhKeys.filter((k) => !enSet.has(k));
  const extraInEn = enKeys.filter((k) => !zhSet.has(k));

  assert.deepEqual(missingInEn, [], `enMessages 缺失键：${missingInEn.join(", ")}`);
  assert.deepEqual(extraInEn, [], `enMessages 多余键：${extraInEn.join(", ")}`);

  const placeholderMismatches = [];
  for (const key of zhKeys) {
    const zhVal = zhMessages[key];
    const enVal = enMessages[key];
    assert.equal(typeof zhVal, "string", `zh[${key}] 必须为字符串`);
    assert.equal(typeof enVal, "string", `en[${key}] 必须为字符串`);
    assert.ok(zhVal.trim().length > 0, `zh[${key}] 不能为空`);
    assert.ok(enVal.trim().length > 0, `en[${key}] 不能为空`);

    const zhPh = extractPlaceholders(zhVal);
    const enPh = extractPlaceholders(enVal);
    if (JSON.stringify(zhPh) !== JSON.stringify(enPh)) {
      placeholderMismatches.push({ key, zhPh, enPh });
    }
  }
  assert.deepEqual(
    placeholderMismatches,
    [],
    `插值占位符不对称：${JSON.stringify(placeholderMismatches)}`
  );
});

test("M15-7: translate / createTranslator / useT / normalizeLocale / selectByLocale 渲染正确", async () => {
  const { i18nMod } = await loadI18nModules();
  const {
    MESSAGES,
    createTranslator,
    normalizeLocale,
    registerLocaleHook,
    selectByLocale,
    translate,
    useT
  } = i18nMod;

  assert.ok(MESSAGES.zh && MESSAGES.en);
  assert.equal(normalizeLocale("zh"), "zh");
  assert.equal(normalizeLocale("en"), "en");
  assert.equal(normalizeLocale("fr"), "zh");
  assert.equal(selectByLocale("zh", "中文", "English"), "中文");
  assert.equal(selectByLocale("en", "中文", "English"), "English");

  assert.equal(translate("zh", "prefs.usage.tokensPerDayDesc", { days: 30 }), "最近 30 天按模式分布");
  assert.equal(
    translate("en", "prefs.usage.tokensPerDayDesc", { days: 30 }),
    "Input and output tokens by mode, last 30 days"
  );
  assert.equal(translate("zh", "projects.headerTitle", { name: "equaxis" }), "项目配置 · equaxis");
  assert.equal(translate("en", "projects.headerTitle", { name: "equaxis" }), "Project · equaxis");

  const tEn = createTranslator("en");
  assert.equal(tEn.locale, "en");
  assert.equal(
    tEn("hooks.rpcSavedNotice", { count: 2, path: ".pi/hooks.json" }),
    "Saved 2 hook rule(s) to .pi/hooks.json. Saved. Active sessions will apply the new config on the next message."
  );
  assert.equal(
    tEn("updatePanel.newVersionAvailable", { latest: "1.8.0", current: "1.7.0" }),
    "New version v1.8.0 available (current v1.7.0)"
  );

  let registeredLocale = "en";
  registerLocaleHook(() => registeredLocale);
  const hookTranslator = useT();
  assert.equal(hookTranslator.locale, "en");
  assert.equal(hookTranslator("settingsClose"), "Close");

  registeredLocale = "zh";
  assert.equal(useT()("settingsClose"), "关闭");
  assert.equal(useT("en")("settingsClose"), "Close");
});

test("M15-7: Top-5 热点文件 isZh ? 已清零、行数收敛且纯图标按钮具备 aria-label", () => {
  const hotspots = [
    { rel: "desktop/src/renderer/components/settings/PreferencesTabs.tsx", maxLines: 1951 },
    { rel: "desktop/src/renderer/components/settings/ProjectsAndSessionsTabs.tsx", maxLines: 1421 },
    { rel: "desktop/src/renderer/components/settings/HooksOrchestratorPanel.tsx", maxLines: 1428 },
    { rel: "desktop/src/renderer/components/settings/SystemAndDevTabs.tsx", maxLines: 1578 },
    { rel: "desktop/src/renderer/components/AppPreviewPane.tsx", maxLines: 1415 }
  ];

  for (const { rel, maxLines } of hotspots) {
    const abs = path.join(repoRoot, rel);
    const code = fs.readFileSync(abs, "utf8");
    const lines = code.split(/\r?\n/).length;
    const astHits = scanFileIsZhTernaries(code, rel);
    const rxHits = code.match(/\bisZh\s*\?/g) ?? [];

    assert.equal(astHits.length, 0, `${rel} 仍存在 AST 'isZh ?' 命中：${JSON.stringify(astHits)}`);
    assert.equal(rxHits.length, 0, `${rel} 仍存在正则 'isZh ?' 命中`);
    assert.ok(lines <= maxLines, `${rel} 行数 ${lines} 超出迁移前上限 ${maxLines}`);

    const sf = ts.createSourceFile(rel, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const missingAria = [];
    const hasVisibleText = (el) => {
      for (const ch of el.children) {
        if (ts.isJsxText(ch) && ch.getText(sf).trim()) return true;
        if (ts.isJsxExpression(ch) && ch.expression) {
          const exprText = ch.expression.getText(sf);
          if (/t\(|selectByLocale|\?.*:|saving|loading|pruning|removing|item\.name|chip|artifactsDir/.test(exprText)) {
            return true;
          }
        }
        if (ts.isJsxElement(ch)) {
          const tag = ch.openingElement.tagName.getText(sf);
          if (tag === "span" || tag === "div" || tag === "p") {
            if (hasVisibleText(ch)) return true;
          }
        }
      }
      return false;
    };
    const walk = (node) => {
      if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sf) === "button") {
        const attrs = node.openingElement.attributes.properties;
        const hasAria = attrs.some(
          (p) =>
            ts.isJsxAttribute(p) &&
            (p.name.text === "aria-label" || p.name.text === "aria-labelledby")
        );
        if (!hasAria && !hasVisibleText(node)) {
          const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          missingAria.push(`${rel}:${pos.line + 1}`);
        }
      }
      ts.forEachChild(node, walk);
    };
    walk(sf);
    assert.deepEqual(missingAria, [], `${rel} 存在缺失 aria-label 的纯图标按钮`);
  }
});

test("M17-11: 全仓 i18n-ratchet 与 strict 门禁全部 PASS 且 desktop/src isZh ? 彻底清零为 0", () => {
  const report = checkI18nRatchet({ repoRoot });
  assert.equal(report.ok, true, `i18n-ratchet 未通过：${JSON.stringify(report.violations)}`);
  assert.equal(report.totalHits, 0, `AST 'isZh ?' 必须已清零（当前 ${report.totalHits}）`);
  assert.equal(report.totalExactMatches, 0, `正则 'isZh ?' 必须已清零（当前 ${report.totalExactMatches}）`);

  const strictReport = checkI18nRatchet({ repoRoot, strict: true });
  assert.equal(strictReport.ok, true, `i18n-ratchet --strict 未通过：${JSON.stringify(strictReport.violations)}`);

  const baselinePath = path.join(repoRoot, "scripts", "i18n-ratchet-baseline.json");
  assert.ok(fs.existsSync(baselinePath), "scripts/i18n-ratchet-baseline.json 必须存在");
  const baselineJson = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
  assert.equal(baselineJson.totalHits, 0);
  assert.equal(baselineJson.totalExactMatches, 0);
  assert.deepEqual(baselineJson.files, {});
});

test("M17-11: 支持动态注册第 3 语种词库（ja）含占位符替换、英文回退与严格卸载清理", async () => {
  const { i18nMod } = await loadI18nModules();
  const {
    createTranslator,
    listRegisteredLocales,
    normalizeLocale,
    registerLocaleHook,
    registerLocaleMessages,
    selectByLocale,
    translate,
    unregisterLocaleMessages,
    useT
  } = i18nMod;

  assert.equal(typeof registerLocaleMessages, "function");
  assert.throws(() => registerLocaleMessages("en", { settingsClose: "X" }), /Invalid extension locale/);
  assert.throws(() => registerLocaleMessages("zh", { settingsClose: "X" }), /Invalid extension locale/);

  registerLocaleMessages("ja", {
    settingsClose: "閉じる",
    "prefs.usage.tokensPerDayDesc": "過去 {days} 日間のモード別トークン統計"
  });

  try {
    assert.ok(listRegisteredLocales().includes("ja"));
    assert.equal(translate("ja", "settingsClose"), "閉じる");
    assert.equal(
      translate("ja", "prefs.usage.tokensPerDayDesc", { days: 14 }),
      "過去 14 日間のモード別トークン統計"
    );
    // 未翻译键按扩展语种规则自动回退至英文词库，绝不泄露 key 名或未插值原文
    const tJa = createTranslator("ja");
    assert.equal(tJa.locale, "ja");
    assert.equal(tJa("projects.headerTitle", { name: "equaxis" }), "Project · equaxis");
    assert.equal(selectByLocale("ja", "中文", "English"), "English");

    registerLocaleHook(() => "ja");
    assert.equal(useT().locale, "ja");
    assert.equal(useT()("settingsClose"), "閉じる");
  } finally {
    unregisterLocaleMessages("ja");
    registerLocaleHook(() => "zh");
  }

  // 注销后未知语种保持向后兼容，回落为 zh
  assert.equal(normalizeLocale("ja"), "zh");
  assert.equal(listRegisteredLocales().includes("ja"), false);
});

test("M15-7: check-i18n-ratchet 阻断回退、支持严格模式与收紧更新基线", () => {
  const sandbox = fs.mkdtempSync(path.join(tmpDir, "ratchet-case-"));
  const srcDir = path.join(sandbox, "desktop", "src");
  fs.mkdirSync(srcDir, { recursive: true });
  const aFile = path.join(srcDir, "Alpha.tsx");
  const bFile = path.join(srcDir, "Beta.tsx");

  fs.writeFileSync(
    aFile,
    `export function A({ isZh }: { isZh: boolean }) {\n  return <span>{isZh ? "中" : "En"}</span>;\n}\n`,
    "utf8"
  );
  fs.writeFileSync(bFile, `export function B() { return <span>ok</span>; }\n`, "utf8");

  const scanned = collectI18nScanFiles(sandbox);
  assert.equal(scanned.length, 2);

  const updated = checkI18nRatchet({ repoRoot: sandbox, updateBaseline: true });
  assert.equal(updated.ok, true);
  assert.equal(updated.totalHits, 1);

  // 1) 回退：同一文件新增 isZh ? 触发 ratchet-exceeded
  fs.writeFileSync(
    aFile,
    `export function A({ isZh }: { isZh: boolean }) {\n  return <span>{isZh ? "中" : "En"}{isZh ? "甲" : "A"}</span>;\n}\n`,
    "utf8"
  );
  const regressed = checkI18nRatchet({ repoRoot: sandbox });
  assert.equal(regressed.ok, false);
  assert.equal(regressed.violations[0]?.kind, "ratchet-exceeded");

  // 2) 新文件引入 isZh ? 触发 new-iszh-ternary
  fs.writeFileSync(
    aFile,
    `export function A({ isZh }: { isZh: boolean }) {\n  return <span>{isZh ? "中" : "En"}</span>;\n}\n`,
    "utf8"
  );
  fs.writeFileSync(
    bFile,
    `export function B({ isZh }: { isZh: boolean }) {\n  return <span>{isZh ? "乙" : "B"}</span>;\n}\n`,
    "utf8"
  );
  const addedInNewFile = checkI18nRatchet({ repoRoot: sandbox });
  assert.equal(addedInNewFile.ok, false);
  assert.ok(addedInNewFile.violations.some((v) => v.kind === "new-iszh-ternary"));

  // 3) strict 模式与清零后收紧基线
  fs.writeFileSync(aFile, `export function A() { return <span>ok</span>; }\n`, "utf8");
  fs.writeFileSync(bFile, `export function B() { return <span>ok</span>; }\n`, "utf8");
  const improved = checkI18nRatchet({ repoRoot: sandbox });
  assert.equal(improved.ok, true);
  assert.equal(improved.canUpdateBaseline, true);

  const strictPass = checkI18nRatchet({ repoRoot: sandbox, strict: true });
  assert.equal(strictPass.ok, true);

  const parsed = parseI18nRatchetArgs(["--strict", "--json", "--root", sandbox]);
  assert.equal(parsed.strict, true);
  assert.equal(parsed.json, true);
  assert.equal(parsed.repoRoot, path.resolve(sandbox));
});
