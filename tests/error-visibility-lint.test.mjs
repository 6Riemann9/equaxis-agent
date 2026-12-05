import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  checkErrorVisibility,
  parseErrorVisibilityArgs,
  scanFileEmptyCatches
} from "../scripts/check-error-visibility.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const scriptPath = path.join(repoRoot, "scripts", "check-error-visibility.mjs");

function makeTempRepo(t, prefix = "equaxis-err-vis-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }));
  return dir;
}

function writeRepoFile(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  return full;
}

test("AST 精确识别空 catch、跳过字符串/注释伪影并支持 TSX 语法", () => {
  const mjsCode = [
    'const decoy = "try { work(); } catch {}";',
    'const tpl = `try { x(); } catch { /* catch-ok: fake */ }`;',
    "// try { commentedOut(); } catch {}",
    "export function sample() {",
    "  try { a(); } catch (err) { console.warn(err); }",
    "  try { b(); } catch {}",
    "  try { c(); } catch (e) { /* ignore */ }",
    "}"
  ].join("\n");

  const mjsFindings = scanFileEmptyCatches(mjsCode, "src/sample.mjs");
  assert.equal(mjsFindings.length, 2);
  assert.deepEqual(
    mjsFindings.map((item) => ({ line: item.line, exempt: item.exempt })),
    [
      { line: 6, exempt: false },
      { line: 7, exempt: false }
    ]
  );

  const tsxCode = [
    "export function Widget() {",
    "  try {",
    "    renderSomething();",
    "  } catch (err: unknown) {",
    "  }",
    "  return <div data-note=\"try {} catch {}\">ok</div>;",
    "}"
  ].join("\n");

  const tsxFindings = scanFileEmptyCatches(tsxCode, "desktop/src/renderer/Widget.tsx");
  assert.equal(tsxFindings.length, 1);
  assert.equal(tsxFindings[0].line, 4);
  assert.equal(tsxFindings[0].exempt, false);
});

test("catch-ok 豁免规则：无原因或不相邻标注不豁免，带具体原因标注正确豁免", () => {
  const code = [
    "// 1-3: 无原因或不合规标注均不得豁免",
    "try { a(); } catch { // catch-ok:",
    "}",
    "try { b(); } catch { /* catch-ok:   */ }",
    "try { c(); } catch { // catch-ok: ---",
    "}",
    "try { d(); } catch { // not-catch-ok: wrong prefix",
    "}",
    "// 5: 隔行过远注释不得豁免",
    "try { e(); } catch {}",
    "",
    "// 6-10: 块内、行内、块尾、前一行显式原因均应豁免",
    "try { f(); } catch {",
    "  // catch-ok: ignore ENOENT when temp file already deleted",
    "}",
    "try { g(); } catch { /* catch-ok: socket already closed */ }",
    "try { h(); } catch {} // catch-ok: window focus may fail on headless display",
    "try { i(); }",
    "// catch-ok: non-JSON probe falls back to raw string",
    "catch {}",
    "try { j(); } catch {",
    "  /*",
    "   * catch-ok: Atomics.wait unsupported on restricted worker thread",
    "   */",
    "}"
  ].join("\n");

  // 构造隔空一行注释用例（不紧邻前一行）
  const staleCode = [
    "// catch-ok: stale distant comment",
    "",
    "try { x(); } catch {}"
  ].join("\n");
  const staleFindings = scanFileEmptyCatches(staleCode, "src/stale.mjs");
  assert.equal(staleFindings.length, 1);
  assert.equal(staleFindings[0].exempt, false);

  const findings = scanFileEmptyCatches(code, "src/exemptions.ts");
  assert.equal(findings.length, 10);

  const unexempted = findings.filter((item) => !item.exempt);
  const exempted = findings.filter((item) => item.exempt);
  assert.equal(unexempted.length, 5);
  assert.equal(unexempted[0].invalidMarker, true);
  assert.equal(unexempted[1].invalidMarker, true);
  assert.equal(unexempted[2].invalidMarker, true);
  assert.equal(unexempted[3].invalidMarker, false);

  assert.equal(exempted.length, 5);
  assert.deepEqual(
    exempted.map((item) => item.reason),
    [
      "ignore ENOENT when temp file already deleted",
      "socket already closed",
      "window focus may fail on headless display",
      "non-JSON probe falls back to raw string",
      "Atomics.wait unsupported on restricted worker thread"
    ]
  );
});

test("棘轮校验：新增文件/0基线文件空 catch 报错、存量超基线报错、下降通过并提示 --update-baseline", (t) => {
  const root = makeTempRepo(t);
  const baselineFile = path.join(root, "scripts", "error-visibility-baseline.json");

  writeRepoFile(
    root,
    "src/legacy.mjs",
    "export function legacy() {\n  try { run(); } catch { /* legacy */ }\n}\n"
  );
  writeRepoFile(
    root,
    "src/clean.mjs",
    "export function clean() {\n  try { run(); } catch (e) { console.warn(e); }\n}\n"
  );
  // 忽略目录（dist/、node_modules/、build/）中的空 catch 不得被扫描
  writeRepoFile(root, "src/dist/ignored.mjs", "try {} catch {}\n");
  writeRepoFile(root, "desktop/src/build/ignored.ts", "try {} catch {}\n");

  writeRepoFile(
    root,
    "scripts/error-visibility-baseline.json",
    JSON.stringify(
      {
        version: 1,
        totalUnexempted: 1,
        files: {
          "src/legacy.mjs": 1,
          "src/zero.mjs": 0
        }
      },
      null,
      2
    )
  );

  // 1. 基线内持平通过
  const okReport = checkErrorVisibility({ repoRoot: root, baselinePath: baselineFile });
  assert.equal(okReport.ok, true);
  assert.equal(okReport.filesChecked, 2);
  assert.equal(okReport.totalUnexempted, 1);
  assert.equal(okReport.canUpdateBaseline, false);

  // 2. 未在 baseline 中的新增文件出现空 catch 立即失败（exit 1）
  writeRepoFile(
    root,
    "desktop/src/main/new-feature.ts",
    "export function feat() {\n  try { call(); } catch {}\n}\n"
  );
  const newFileRes = spawnSync(process.execPath, [scriptPath, "--root", root], {
    encoding: "utf8"
  });
  assert.equal(newFileRes.status, 1);
  assert.match(newFileRes.stderr, /desktop\/src\/main\/new-feature\.ts:2/);
  assert.match(newFileRes.stderr, /not allowed by baseline/);
  fs.rmSync(path.join(root, "desktop/src/main/new-feature.ts"));

  // 3. baseline 为 0 的文件出现空 catch 同样立即失败
  writeRepoFile(root, "src/zero.mjs", "try { work(); } catch {}\n");
  const zeroRes = checkErrorVisibility({ repoRoot: root, baselinePath: baselineFile });
  assert.equal(zeroRes.ok, false);
  assert.equal(zeroRes.violations[0].kind, "new-empty-catch");
  assert.equal(zeroRes.violations[0].file, "src/zero.mjs");
  fs.rmSync(path.join(root, "src/zero.mjs"));

  // 4. 存量文件空 catch 超过基线数量报错
  writeRepoFile(
    root,
    "src/legacy.mjs",
    [
      "export function legacy() {",
      "  try { a(); } catch { /* 1 */ }",
      "  try { b(); } catch { /* 2 */ }",
      "}"
    ].join("\n")
  );
  const exceedReport = checkErrorVisibility({ repoRoot: root, baselinePath: baselineFile });
  assert.equal(exceedReport.ok, false);
  assert.equal(exceedReport.violations.length, 1);
  assert.equal(exceedReport.violations[0].kind, "ratchet-exceeded");
  assert.equal(exceedReport.violations[0].allowed, 1);
  assert.equal(exceedReport.violations[0].count, 2);

  // 5. 存量文件清理后总数低于基线：允许通过并提示 --update-baseline
  writeRepoFile(
    root,
    "src/legacy.mjs",
    "export function legacy() {\n  try { run(); } catch {\n    // catch-ok: expected ENOENT cleanup\n  }\n}\n"
  );
  const reducedRes = spawnSync(process.execPath, [scriptPath, "--root", root], {
    encoding: "utf8"
  });
  assert.equal(reducedRes.status, 0);
  assert.match(reducedRes.stdout, /--update-baseline/);

  // 6. --update-baseline 刷新基线文件
  const updateRes = spawnSync(
    process.execPath,
    [scriptPath, "--root", root, "--update-baseline"],
    { encoding: "utf8" }
  );
  assert.equal(updateRes.status, 0);
  const updatedJson = JSON.parse(fs.readFileSync(baselineFile, "utf8"));
  assert.equal(updatedJson.totalUnexempted, 0);
  assert.deepEqual(updatedJson.files, {});
});

test("--strict 模式与 CLI 参数解析校验", (t) => {
  const root = makeTempRepo(t);
  writeRepoFile(root, "packages/core/a.mjs", "try { x(); } catch { /* legacy */ }\n");
  writeRepoFile(
    root,
    "scripts/error-visibility-baseline.json",
    JSON.stringify({ version: 1, totalUnexempted: 1, files: { "packages/core/a.mjs": 1 } })
  );

  // 基线模式通过，但 --strict 模式必须失败
  assert.equal(checkErrorVisibility({ repoRoot: root }).ok, true);
  const strictFail = spawnSync(process.execPath, [scriptPath, "--root", root, "--strict"], {
    encoding: "utf8"
  });
  assert.equal(strictFail.status, 1);
  assert.match(strictFail.stderr, /--strict mode/);

  // 补齐 catch-ok 原因后 --strict 通过
  writeRepoFile(
    root,
    "packages/core/a.mjs",
    "try { x(); } catch {\n  // catch-ok: optional feature probe\n}\n"
  );
  const strictPass = spawnSync(
    process.execPath,
    [scriptPath, "--root", root, "--strict", "--json"],
    { encoding: "utf8" }
  );
  assert.equal(strictPass.status, 0);
  const strictJson = JSON.parse(strictPass.stdout);
  assert.equal(strictJson.ok, true);
  assert.equal(strictJson.strict, true);
  assert.equal(strictJson.totalUnexempted, 0);
  assert.equal(strictJson.totalExempted, 1);

  // 显式指定不存在的 --baseline 时应报错退出 1
  const missingBaseRes = spawnSync(
    process.execPath,
    [scriptPath, "--root", root, "--baseline", path.join(root, "missing.json")],
    { encoding: "utf8" }
  );
  assert.equal(missingBaseRes.status, 1);

  const parsed = parseErrorVisibilityArgs([
    "--root",
    root,
    "--baseline=custom.json",
    "--strict",
    "--json"
  ]);
  assert.equal(parsed.repoRoot, path.resolve(root));
  assert.equal(parsed.baselinePath, path.resolve("custom.json"));
  assert.equal(parsed.hasExplicitBaseline, true);
  assert.equal(parsed.strict, true);
  assert.equal(parsed.json, true);
  assert.throws(() => parseErrorVisibilityArgs(["--unknown-flag"]), /未知参数/);
  assert.throws(() => parseErrorVisibilityArgs(["--baseline"]), /缺少取值/);
});

test("仓库当前基线校验通过，且已清理核心文件均为 0 未豁免空 catch", () => {
  const report = checkErrorVisibility({ repoRoot });
  assert.equal(report.ok, true, JSON.stringify(report.violations, null, 2));
  assert.equal(report.violations.length, 0);
  assert.ok(report.filesChecked > 100);

  const cleanedCoreFiles = [
    "src/acp/acp-server.mjs",
    "src/harness/approval-flow.mjs",
    "src/harness/budget-guard.mjs",
    "src/harness/hooks-bridge.mjs",
    "src/harness/loop-guard.mjs",
    "src/harness/session-state.mjs",
    "src/hooks-engine.mjs",
    "src/approval-queue.mjs",
    "src/cli-subcommands.mjs",
    "scripts/equaxis.mjs",
    "scripts/check-error-visibility.mjs",
    "desktop/src/main/pi-rpc-adapter.ts",
    "desktop/src/main/index.ts",
    "desktop/src/main/bridge-server.ts"
  ];

  const byFile = new Map(report.fileReports.map((item) => [item.file, item]));
  for (const relFile of cleanedCoreFiles) {
    assert.equal(
      fs.existsSync(path.join(repoRoot, relFile)),
      true,
      `Expected core file to exist: ${relFile}`
    );
    const entry = byFile.get(relFile);
    assert.equal(
      entry?.unexempted ?? 0,
      0,
      `Cleaned core file ${relFile} still has unexempted empty catches`
    );
  }

  const cliJson = execFileSync(process.execPath, [scriptPath, "--json"], {
    cwd: repoRoot,
    encoding: "utf8"
  });
  const cliReport = JSON.parse(cliJson);
  assert.equal(cliReport.ok, true);
  assert.equal(cliReport.violations.length, 0);
});
