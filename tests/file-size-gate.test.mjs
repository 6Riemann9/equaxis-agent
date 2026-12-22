import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_MAX_LINES,
  checkFileSizes,
  collectSourceFiles,
  countFileLines,
  countSourceFileLines,
  parseCheckFileSizeArgs,
  stripRustCfgTest,
  validateBaselineMonotonicUpdate
} from "../scripts/check-file-size.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const scriptPath = path.join(repoRoot, "scripts", "check-file-size.mjs");

function makeTempRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-file-size-gate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "crates", "equaxis-native", "src"), { recursive: true });
  return dir;
}

function runCli(args, cwd = repoRoot) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true
  });
}

test("stripRustCfgTest 精准剔除 #[cfg(test)] 段落并跳过字符串、注释、char 与 lifetime", () => {
  const rustCode = [
    "pub fn prod_with_lifetime<'a>(input: &'a str) -> &'a str {",
    "    let brace_char = '{';",
    "    let escaped_quote = '\\'';",
    "    let fake_attr_str = \"#[cfg(test)] mod not_a_test { fn x() {} }\";",
    "    let raw_str = r#\"#[cfg(test)] mod also_fake { let s = \"}}\"; }\"#;",
    "    // #[cfg(test)] mod line_comment_fake {",
    "    /* outer comment /* nested #[cfg(test)] mod block_comment_fake { */ end outer */",
    "    if input.is_empty() {",
    "        #[cfg(test)]",
    "        eprintln!(\"single-stmt test log {}\", brace_char);",
    "        return \"empty\";",
    "    }",
    "    let _ = (brace_char, escaped_quote, fake_attr_str, raw_str);",
    "    input",
    "}",
    "",
    "#[cfg(not(test))]",
    "pub fn prod_not_test() -> usize {",
    "    42",
    "}",
    "",
    "#[cfg(test)]",
    "#[allow(dead_code)]",
    "fn test_only_helper() {",
    "    let s = r#\"unbalanced { inside raw string\"#;",
    "    let c = '}';",
    "    let _ = (s, c);",
    "}",
    "",
    "#[ cfg ( test ) ]",
    "mod tests {",
    "    use super::*;",
    "    #[test]",
    "    fn handles_nested_braces_and_comments() {",
    "        /* nested /* } */ comment */",
    "        let s = \"}}} fake close\";",
    "        assert_eq!(prod_with_lifetime(s), s);",
    "    }",
    "}",
    "",
    "#[cfg(windows)]",
    "pub fn prod_tail_after_tests() -> bool {",
    "    true",
    "}"
  ].join("\n") + "\n";

  const stripped = stripRustCfgTest(rustCode);
  assert.match(stripped, /pub fn prod_with_lifetime/);
  assert.match(stripped, /pub fn prod_not_test/);
  assert.match(stripped, /pub fn prod_tail_after_tests/);
  assert.doesNotMatch(stripped, /single-stmt test log/);
  assert.doesNotMatch(stripped, /test_only_helper/);
  assert.doesNotMatch(stripped, /handles_nested_braces_and_comments/);
  // 字符串内的伪属性必须完整保留
  assert.match(stripped, /fake_attr_str/);
  assert.match(stripped, /also_fake/);

  // 生产行数仅保留 prod_with_lifetime (14) + 空行(1) + prod_not_test(4) + 空行(2) + prod_tail_after_tests(4) = 25 行
  const prodLines = countSourceFileLines(rustCode, "crates/equaxis-native/src/demo.rs");
  assert.equal(prodLines, countFileLines(stripped));
  assert.equal(prodLines, 25);

  // JS/TS 文件不得触发 Rust 剔除逻辑
  const jsCode = 'const s = "#[cfg(test)]";\nconst b = 2;\n';
  assert.equal(countSourceFileLines(jsCode, "src/demo.mjs"), 2);
});

test("collectSourceFiles 纳入 crates/equaxis-native/src/*.rs 且真实仓生产代码统计正确", () => {
  const files = collectSourceFiles(repoRoot);
  const rsFiles = files.filter((f) => f.relFile.startsWith("crates/equaxis-native/src/") && f.relFile.endsWith(".rs"));
  assert.ok(rsFiles.length >= 7, "应扫描 crates/equaxis-native/src/*.rs");

  const fsEngine = fs.readFileSync(path.join(repoRoot, "crates/equaxis-native/src/fs_engine.rs"), "utf8");
  const rawCount = countFileLines(fsEngine);
  const prodCount = countSourceFileLines(fsEngine, "crates/equaxis-native/src/fs_engine.rs");
  assert.ok(rawCount > 1000 && prodCount < rawCount - 200 && prodCount < 1000, `fs_engine.rs 剔除 #[cfg(test)] 后应显著小于总行数且 < 1000 行 (raw=${rawCount}, prod=${prodCount})`);
});

test("不带 --baseline 时默认 1500 行；传入 --baseline 且未显式 --max-lines 时自动采用 baseline.maxLines", (t) => {
  const tempRepo = makeTempRepo(t);
  const rustFile = path.join(tempRepo, "crates", "equaxis-native", "src", "sample.rs");
  const jsFile = path.join(tempRepo, "src", "medium.mjs");
  const baselineFile = path.join(tempRepo, "scripts", "file-size-baseline.json");

  // 850 行 JS（>800 且 <=1500）；Rust 750 行生产 + 200 行 #[cfg(test)]（总 950，生产 750 <= 800）
  fs.writeFileSync(
    jsFile,
    Array.from({ length: 850 }, (_, i) => `export const x_${i} = ${i};`).join("\n") + "\n",
    "utf8"
  );
  const rustProd = Array.from({ length: 750 }, (_, i) => `pub fn f_${i}() -> usize { ${i} }`).join("\n");
  const rustTests = [
    "#[cfg(test)]",
    "mod tests {",
    ...Array.from({ length: 197 }, (_, i) => `    fn t_${i}() {}`),
    "}"
  ].join("\n");
  fs.writeFileSync(rustFile, `${rustProd}\n${rustTests}\n`, "utf8");

  // 1. 不带 --baseline 且不带 --max-lines 时默认 DEFAULT_MAX_LINES = 1500
  const defRes = runCli(["--root", tempRepo, "--json"]);
  assert.equal(defRes.status, 0, defRes.stderr);
  const defJson = JSON.parse(defRes.stdout);
  assert.equal(defJson.maxLines, DEFAULT_MAX_LINES);
  assert.equal(defJson.oversizedCount, 0);

  // 2. 写入 maxLines: 800 的基线，验证不显式传 --max-lines 时自动按 800 门禁执行
  fs.writeFileSync(
    baselineFile,
    JSON.stringify({ version: 1, maxLines: 800, files: { "src/medium.mjs": 850 } }, null, 2) + "\n",
    "utf8"
  );
  const baseRes = runCli(["--root", tempRepo, "--baseline", "--json"]);
  assert.equal(baseRes.status, 0, baseRes.stderr);
  const baseJson = JSON.parse(baseRes.stdout);
  assert.equal(baseJson.maxLines, 800);
  assert.equal(baseJson.oversizedCount, 1);
  assert.equal(baseJson.oversized[0].file, "src/medium.mjs");
  assert.equal(baseJson.ratchet.ok, true);

  // 3. 显式传入 --max-lines 时覆盖 baseline.maxLines
  const overrideRes = runCli(["--root", tempRepo, "--baseline", "--max-lines", "900", "--json"]);
  assert.equal(overrideRes.status, 0, overrideRes.stderr);
  const overrideJson = JSON.parse(overrideRes.stdout);
  assert.equal(overrideJson.maxLines, 900);
  assert.equal(overrideJson.oversizedCount, 0);

  // 4. 直接调用 checkFileSizes({ useBaseline: true }) 同样自动推断 800
  const apiReport = checkFileSizes({ repoRoot: tempRepo, useBaseline: true });
  assert.equal(apiReport.maxLines, 800);
  assert.equal(apiReport.oversizedCount, 1);
});

test("--update-baseline 禁止存量回归增长或新增超限，仅允许单调下调或显式 --allow-increase", (t) => {
  const tempRepo = makeTempRepo(t);
  const targetJs = path.join(tempRepo, "src", "legacy.mjs");
  const newGiantJs = path.join(tempRepo, "src", "giant.mjs");
  const baselineFile = path.join(tempRepo, "scripts", "file-size-baseline.json");

  const makeJs = (n) => Array.from({ length: n }, (_, i) => `export const v_${i} = ${i};`).join("\n") + "\n";

  // 初始化 800 行基线，legacy 为 850 行
  fs.writeFileSync(targetJs, makeJs(850), "utf8");
  const initRes = runCli(["--root", tempRepo, "--max-lines", "800", "--update-baseline"]);
  assert.equal(initRes.status, 0, initRes.stderr);

  // 1. 存量文件增长 850 -> 860：默认拦截报错且不改写基线
  fs.writeFileSync(targetJs, makeJs(860), "utf8");
  const growRes = runCli(["--root", tempRepo, "--update-baseline", "--json"]);
  assert.equal(growRes.status, 1);
  const growJson = JSON.parse(growRes.stdout);
  assert.equal(growJson.ok, false);
  assert.equal(growJson.updatedBaseline, false);
  assert.equal(growJson.regressions[0].kind, "regressed");
  assert.equal(JSON.parse(fs.readFileSync(baselineFile, "utf8")).files["src/legacy.mjs"], 850);

  // 2. 显式传入 --allow-increase 时允许写入
  const parsedAllow = parseCheckFileSizeArgs(["--update-baseline", "--allow-increase"]);
  assert.equal(parsedAllow.allowIncrease, true);
  const allowRes = runCli(["--root", tempRepo, "--update-baseline", "--allow-increase"]);
  assert.equal(allowRes.status, 0, allowRes.stderr);
  assert.equal(JSON.parse(fs.readFileSync(baselineFile, "utf8")).files["src/legacy.mjs"], 860);

  // 3. 同阈值下新增超限文件 giant.mjs (810 行) 默认拦截报错
  fs.writeFileSync(newGiantJs, makeJs(810), "utf8");
  const newGiantRes = runCli(["--root", tempRepo, "--update-baseline", "--json"]);
  assert.equal(newGiantRes.status, 1);
  const newGiantJson = JSON.parse(newGiantRes.stdout);
  assert.equal(newGiantJson.regressions[0].kind, "new_oversized");
  assert.equal(newGiantJson.regressions[0].file, "src/giant.mjs");
  fs.rmSync(newGiantJs);

  // 4. 放宽 maxLines (800 -> 1500) 默认拦截报错
  const relaxRes = runCli(["--root", tempRepo, "--max-lines", "1500", "--update-baseline"]);
  assert.equal(relaxRes.status, 1);
  assert.match(relaxRes.stderr, /maxLines/);

  // 5. 单调下调（860 -> 820）与清零（820 -> 780）均无需 --allow-increase 直接通过
  fs.writeFileSync(targetJs, makeJs(820), "utf8");
  const shrinkRes = runCli(["--root", tempRepo, "--update-baseline"]);
  assert.equal(shrinkRes.status, 0, shrinkRes.stderr);
  assert.equal(JSON.parse(fs.readFileSync(baselineFile, "utf8")).files["src/legacy.mjs"], 820);

  fs.writeFileSync(targetJs, makeJs(780), "utf8");
  const zeroRes = runCli(["--root", tempRepo, "--update-baseline"]);
  assert.equal(zeroRes.status, 0, zeroRes.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(baselineFile, "utf8")).files, {});

  // 6. 收紧 maxLines（1500 -> 800）时允许纳入 801..1500 的存量文件，但禁止未豁免的 >1500 文件
  const tightenCheck = validateBaselineMonotonicUpdate(
    { maxLines: 800, oversized: [{ file: "src/a.mjs", lines: 900, excess: 100 }] },
    { maxLines: 1500, files: {} }
  );
  assert.equal(tightenCheck.ok, true);
});

test("collectSourceFiles 与 --baseline 棘轮覆盖 mobile/lib (*.dart) 与 relay/src (*.ts) 且阻断增肥/新增超限", (t) => {
  const realFiles = new Set(collectSourceFiles(repoRoot).map((item) => item.relFile));
  assert.equal(
    realFiles.has("mobile/lib/state/pa_controller.dart"),
    true,
    "collectSourceFiles 必须扫描 mobile/lib/state/pa_controller.dart"
  );
  assert.equal(
    realFiles.has("relay/src/index.ts"),
    true,
    "collectSourceFiles 必须扫描 relay/src/index.ts"
  );

  const tempRepo = makeTempRepo(t);
  fs.mkdirSync(path.join(tempRepo, "mobile", "lib", "state"), { recursive: true });
  fs.mkdirSync(path.join(tempRepo, "mobile", "lib", ".dart_tool"), { recursive: true });
  fs.mkdirSync(path.join(tempRepo, "relay", "src"), { recursive: true });
  fs.mkdirSync(path.join(tempRepo, "relay", "src", ".wrangler"), { recursive: true });

  const makeDart = (n) =>
    Array.from({ length: n }, (_, i) => `int d_${i}() => ${i};`).join("\n") + "\n";
  const makeTs = (n) =>
    Array.from({ length: n }, (_, i) => `export const t_${i}: number = ${i};`).join("\n") + "\n";

  const bigDart = path.join(tempRepo, "mobile", "lib", "big.dart");
  fs.writeFileSync(bigDart, makeDart(120), "utf8");
  fs.writeFileSync(path.join(tempRepo, "relay", "src", "small.ts"), makeTs(20), "utf8");
  // 被忽略目录内的超限产物文件不得干扰扫描
  fs.writeFileSync(path.join(tempRepo, "mobile", "lib", ".dart_tool", "gen.dart"), makeDart(200), "utf8");
  fs.writeFileSync(path.join(tempRepo, "relay", "src", ".wrangler", "bundle.ts"), makeTs(200), "utf8");

  const initRes = runCli(["--root", tempRepo, "--max-lines", "100", "--update-baseline"]);
  assert.equal(initRes.status, 0, initRes.stderr);

  // 1. mobile/lib/big.dart 维持基线时应通过
  const holdRes = runCli(["--root", tempRepo, "--baseline", "--json"]);
  assert.equal(holdRes.status, 0, holdRes.stderr);
  const holdJson = JSON.parse(holdRes.stdout);
  assert.equal(holdJson.ok, true);
  assert.equal(holdJson.oversizedCount, 1);

  // 2. mobile/lib/big.dart 超过基线时触发 regressed 阻断
  fs.writeFileSync(bigDart, makeDart(125), "utf8");
  const regRes = runCli(["--root", tempRepo, "--baseline", "--json"]);
  assert.equal(regRes.status, 1);
  const regJson = JSON.parse(regRes.stdout);
  assert.equal(regJson.ok, false);
  assert.equal(regJson.ratchet.ok, false);
  assert.equal(regJson.ratchet.violations[0].kind, "regressed");
  assert.equal(regJson.ratchet.violations[0].file, "mobile/lib/big.dart");

  // 恢复 big.dart，再验证 relay/src 新增超限文件触发 new_oversized 阻断
  fs.writeFileSync(bigDart, makeDart(120), "utf8");
  fs.writeFileSync(path.join(tempRepo, "relay", "src", "big.ts"), makeTs(105), "utf8");
  const newRelayRes = runCli(["--root", tempRepo, "--baseline", "--json"]);
  assert.equal(newRelayRes.status, 1);
  const newRelayJson = JSON.parse(newRelayRes.stdout);
  assert.equal(newRelayJson.ok, false);
  assert.equal(newRelayJson.ratchet.ok, false);
  assert.equal(newRelayJson.ratchet.violations[0].kind, "new_oversized");
  assert.equal(newRelayJson.ratchet.violations[0].file, "relay/src/big.ts");
});
