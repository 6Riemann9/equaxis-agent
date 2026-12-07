import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_MAX_LINES,
  checkFileSizes,
  countFileLines,
  loadFileSizeBaseline,
  parseCheckFileSizeArgs
} from "../scripts/check-file-size.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const scriptPath = path.join(repoRoot, "scripts", "check-file-size.mjs");
const repoBaselinePath = path.join(repoRoot, "scripts", "file-size-baseline.json");

function makeLines(count) {
  return Array.from({ length: count }, (_, idx) => `export const line_${idx + 1} = ${idx + 1};`).join("\n") + "\n";
}

function makeTempRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-file-size-ratchet-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  return dir;
}

function runCli(args, cwd = repoRoot) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true
  });
}

test("parseCheckFileSizeArgs preserves existing flags and supports --baseline / --update-baseline", () => {
  const def = parseCheckFileSizeArgs([]);
  assert.equal(def.maxLines, DEFAULT_MAX_LINES);
  assert.equal(def.json, false);
  assert.equal(def.strict, false);
  assert.equal(def.useBaseline, false);
  assert.equal(def.updateBaseline, false);

  const bareBaseline = parseCheckFileSizeArgs(["--baseline", "--json", "--max-lines", "500"]);
  assert.equal(bareBaseline.useBaseline, true);
  assert.equal(bareBaseline.json, true);
  assert.equal(bareBaseline.maxLines, 500);
  assert.ok(bareBaseline.baselinePath.endsWith(path.join("scripts", "file-size-baseline.json")));

  const explicit = parseCheckFileSizeArgs(["--root", repoRoot, "--baseline=custom.json", "--strict"]);
  assert.equal(explicit.useBaseline, true);
  assert.equal(explicit.strict, true);
  assert.equal(explicit.baselinePath, path.resolve("custom.json"));

  const update = parseCheckFileSizeArgs(["--update-baseline", "--root", repoRoot]);
  assert.equal(update.updateBaseline, true);
  assert.equal(update.baselinePath, path.join(repoRoot, "scripts", "file-size-baseline.json"));
});

test("ratchet blocks new oversized file, blocks baseline growth, and allows shrinking/holding", (t) => {
  const tempRepo = makeTempRepo(t);
  const smallFile = path.join(tempRepo, "src", "small.mjs");
  const legacyFile = path.join(tempRepo, "src", "legacy.mjs");
  const customBaseline = path.join(tempRepo, "scripts", "file-size-baseline.json");

  fs.writeFileSync(smallFile, makeLines(20), "utf8");
  fs.writeFileSync(legacyFile, makeLines(120), "utf8");

  // 1. --update-baseline writes canonical sorted JSON format
  const updateRes = runCli([
    "--root",
    tempRepo,
    "--max-lines",
    "100",
    "--update-baseline"
  ]);
  assert.equal(updateRes.status, 0, updateRes.stderr);
  assert.equal(fs.existsSync(customBaseline), true);

  const rawJson = JSON.parse(fs.readFileSync(customBaseline, "utf8"));
  assert.equal(rawJson.version, 1);
  assert.equal(rawJson.maxLines, 100);
  assert.deepEqual(rawJson.files, { "src/legacy.mjs": 120 });

  // 2. Holding exact baseline passes
  const holdRes = runCli([
    "--root",
    tempRepo,
    "--max-lines",
    "100",
    "--baseline",
    "--json"
  ]);
  assert.equal(holdRes.status, 0, holdRes.stderr);
  const holdJson = JSON.parse(holdRes.stdout);
  assert.equal(holdJson.ok, true);
  assert.equal(holdJson.ratchet.ok, true);

  // 3. New oversized file not in baseline fails with exit code 1
  const newOversized = path.join(tempRepo, "src", "new-giant.mjs");
  fs.writeFileSync(newOversized, makeLines(105), "utf8");
  const newFailRes = runCli([
    "--root",
    tempRepo,
    "--max-lines",
    "100",
    "--baseline",
    "--json"
  ]);
  assert.equal(newFailRes.status, 1);
  const newFailJson = JSON.parse(newFailRes.stdout);
  assert.equal(newFailJson.ok, false);
  assert.equal(newFailJson.ratchet.ok, false);
  assert.equal(newFailJson.ratchet.violations[0].kind, "new_oversized");
  assert.equal(newFailJson.ratchet.violations[0].file, "src/new-giant.mjs");
  fs.rmSync(newOversized);

  // 4. Existing baseline file growing beyond baseline fails with exit code 1
  fs.writeFileSync(legacyFile, makeLines(121), "utf8");
  const growFailRes = runCli([
    "--root",
    tempRepo,
    "--max-lines",
    "100",
    "--baseline",
    customBaseline,
    "--json"
  ]);
  assert.equal(growFailRes.status, 1);
  const growFailJson = JSON.parse(growFailRes.stdout);
  assert.equal(growFailJson.ok, false);
  assert.equal(growFailJson.ratchet.violations[0].kind, "regressed");
  assert.equal(growFailJson.ratchet.violations[0].baselineLines, 120);
  assert.equal(growFailJson.ratchet.violations[0].lines, 121);

  // 5. Shrinking legacy file passes and records improvement
  fs.writeFileSync(legacyFile, makeLines(110), "utf8");
  const shrinkPassRes = runCli([
    "--root",
    tempRepo,
    "--max-lines",
    "100",
    "--baseline",
    customBaseline,
    "--json"
  ]);
  assert.equal(shrinkPassRes.status, 0, shrinkPassRes.stderr);
  const shrinkJson = JSON.parse(shrinkPassRes.stdout);
  assert.equal(shrinkJson.ok, true);
  assert.equal(shrinkJson.ratchet.improvedCount, 1);

  // 6. Eliminating legacy file below threshold passes too
  fs.writeFileSync(legacyFile, makeLines(80), "utf8");
  const resolvedPassRes = runCli([
    "--root",
    tempRepo,
    "--max-lines",
    "100",
    "--baseline",
    customBaseline,
    "--json"
  ]);
  assert.equal(resolvedPassRes.status, 0, resolvedPassRes.stderr);
  const resolvedJson = JSON.parse(resolvedPassRes.stdout);
  assert.equal(resolvedJson.ok, true);
  assert.equal(resolvedJson.ratchet.improvedCount, 1);
});

test("repository passes current file-size baseline and all split targets stay <= DEFAULT_MAX_LINES", () => {
  assert.equal(fs.existsSync(repoBaselinePath), true, "scripts/file-size-baseline.json must exist");
  const loaded = loadFileSizeBaseline(repoBaselinePath);
  assert.equal(loaded.maxLines, DEFAULT_MAX_LINES, "文件体积基线阈值对齐 1500 行");
  const jsTsOversizedCount = Object.keys(loaded.files).filter((file) => !file.endsWith(".rs")).length;
  assert.ok(jsTsOversizedCount <= 30, `JS/TS 超 1500 行文件数应 <= 30，实际为 ${jsTsOversizedCount}`);
  const keys = Object.keys(loaded.files);
  assert.deepEqual(keys, [...keys].sort((a, b) => a.localeCompare(b)));

  const ratchetStdout = execFileSync(process.execPath, [scriptPath, "--baseline", "--json"], {
    cwd: repoRoot,
    encoding: "utf8"
  });
  const ratchetReport = JSON.parse(ratchetStdout);
  assert.equal(ratchetReport.ok, true);
  assert.equal(ratchetReport.ratchet.ok, true);
  assert.deepEqual(ratchetReport.ratchet.violations, []);

  // Verify default non-baseline JSON call remains 100% compatible
  const compatReport = checkFileSizes({ repoRoot });
  assert.equal(compatReport.maxLines, DEFAULT_MAX_LINES);

  const oversizedSet = new Set(compatReport.oversized.map((item) => item.file));
  for (const target of [
    "src/hub-daemon.mjs",
    "desktop/src/main/agent-bridge.ts",
    "desktop/src/main/desktop-runtime.ts"
  ]) {
    assert.equal(oversizedSet.has(target), false, `${target} must be <= ${DEFAULT_MAX_LINES} lines`);
    const lines = countFileLines(fs.readFileSync(path.join(repoRoot, target), "utf8"));
    assert.ok(lines <= DEFAULT_MAX_LINES, `${target} line count (${lines}) must be <= ${DEFAULT_MAX_LINES}`);
  }

  for (const dirRel of [
    "src/hub-daemon",
    "desktop/src/main/agent-bridge",
    "desktop/src/main/desktop-runtime"
  ]) {
    const absDir = path.join(repoRoot, dirRel);
    const files = fs.readdirSync(absDir).filter((name) => /\.(mjs|ts)$/.test(name));
    assert.ok(files.length >= 5, `${dirRel} should contain modular submodules`);
    for (const file of files) {
      const rel = `${dirRel}/${file}`;
      const lines = countFileLines(fs.readFileSync(path.join(absDir, file), "utf8"));
      assert.ok(lines > 0 && lines <= DEFAULT_MAX_LINES, `${rel} (${lines} lines) must be <= ${DEFAULT_MAX_LINES} lines`);
    }
  }
});
