import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSyncManaged } from "#sandbox/spawn-managed";
import { checkDocsDrift } from "../scripts/check-docs-drift.mjs";
import { CLI_REFERENCE_REL, CONFIG_REFERENCE_REL, generateDocs } from "../scripts/generate-docs.mjs";
import { packFilePaths } from "../src/productization.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");

function makeTempRepoCopy(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-docs-drift-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }));

  const topFiles = [
    "package.json",
    ".npmignore",
    "README.md",
    "README.zh-CN.md",
    "CONTRIBUTING.md",
    "SECURITY.md",
    "SUPPORT.md"
  ];
  for (const rel of topFiles) {
    const src = path.join(repoRoot, rel);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(dir, rel));
    }
  }

  for (const relDir of ["docs", ".github", "src", "packages", "vendor"]) {
    const src = path.join(repoRoot, relDir);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(dir, relDir), {
        recursive: true,
        filter: (p) => !/[\\/]node_modules(?:[\\/]|$)/.test(p)
      });
    }
  }

  const piExtSrc = path.join(repoRoot, ".pi", "extensions");
  if (fs.existsSync(piExtSrc)) {
    fs.cpSync(piExtSrc, path.join(dir, ".pi", "extensions"), {
      recursive: true,
      filter: (p) => !/[\\/]node_modules(?:[\\/]|$)/.test(p)
    });
  }

  const piFiles = [
    ".pi/equaxis.json",
    ".pi/equaxis.schema.json",
    ".pi/settings.json"
  ];
  for (const rel of piFiles) {
    const src = path.join(repoRoot, rel);
    if (fs.existsSync(src)) {
      const dest = path.join(dir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.cpSync(src, dest);
    }
  }

  return dir;
}

test("真实仓库通过 generateDocs --check 与 checkDocsDrift 门禁", async () => {
  const gen = await generateDocs({ repoRoot, write: false });
  assert.equal(gen.ok, true, JSON.stringify(gen));
  assert.equal(gen.changed, false);

  const drift = await checkDocsDrift({ repoRoot });
  assert.equal(drift.ok, true, JSON.stringify(drift.violations, null, 2));
  assert.equal(drift.violationCount, 0);
});

test("临时仓库破坏 README / README.zh-CN Profile 表会触发 checkDocsDrift 失败", async (t) => {
  const dir = makeTempRepoCopy(t);

  for (const readmeRel of ["README.md", "README.zh-CN.md"]) {
    const abs = path.join(dir, readmeRel);
    const original = fs.readFileSync(abs, "utf8");
    const mutated = original.replace(/^(\|\s*`minimal`[^\r\n]*)`harness-panel`([^\r\n]*)$/m, "$1`harness-panel-removed`$2");
    assert.notEqual(mutated, original, `${readmeRel} should contain backticked harness-panel extension id in minimal profile row`);
    fs.writeFileSync(abs, mutated, "utf8");
  }

  const drift = await checkDocsDrift({ repoRoot: dir });
  assert.equal(drift.ok, false);
  assert.ok(
    drift.violations.some((v) => v.rule === "readme-profile-drift" && v.file === "README.md" && v.message.includes("harness-panel")),
    JSON.stringify(drift.violations)
  );
  assert.ok(
    drift.violations.some((v) => v.rule === "readme-profile-drift" && v.file === "README.zh-CN.md" && v.message.includes("harness-panel")),
    JSON.stringify(drift.violations)
  );
});

test("临时仓库篡改 CLI_REFERENCE.md 或 CONFIG_REFERENCE.md 会触发生成漂移失败，--write 可幂等修复", async (t) => {
  const dir = makeTempRepoCopy(t);

  const cliDoc = path.join(dir, CLI_REFERENCE_REL);
  const cfgDoc = path.join(dir, CONFIG_REFERENCE_REL);
  fs.appendFileSync(cliDoc, "\n<!-- manual drift -->\n", "utf8");
  fs.appendFileSync(cfgDoc, "\n<!-- manual drift -->\n", "utf8");

  const checkOnly = await generateDocs({ repoRoot: dir, write: false });
  assert.equal(checkOnly.ok, false);
  assert.equal(checkOnly.changed, true);
  assert.deepEqual(
    checkOnly.files.filter((f) => f.changed).map((f) => f.relPath).sort(),
    [CLI_REFERENCE_REL, CONFIG_REFERENCE_REL]
  );

  const drift = await checkDocsDrift({ repoRoot: dir });
  assert.equal(drift.ok, false);
  assert.ok(drift.violations.some((v) => v.rule === "generated-docs-drift" && v.file === CLI_REFERENCE_REL));
  assert.ok(drift.violations.some((v) => v.rule === "generated-docs-drift" && v.file === CONFIG_REFERENCE_REL));

  const fixed = await generateDocs({ repoRoot: dir, write: true });
  assert.equal(fixed.ok, true);
  assert.deepEqual(
    fixed.files.filter((f) => f.written).map((f) => f.relPath).sort(),
    [CLI_REFERENCE_REL, CONFIG_REFERENCE_REL]
  );

  const afterFix = await generateDocs({ repoRoot: dir, write: false });
  assert.equal(afterFix.ok, true);
  assert.equal(afterFix.changed, false);
});

test("临时仓库出现陈旧 1.3.0 徽章、.pi/reliability.json 主配置、@equaxis/agent 或 pytest 模板时触发拦截", async (t) => {
  const dir = makeTempRepoCopy(t);

  fs.appendFileSync(
    path.join(dir, "docs", "TROUBLESHOOTING.md"),
    "\nPi kernel 1.3.0 badge: pi%20kernel-1.3.0-0EA5E9\nUse .pi/reliability.json as main config or install @equaxis/agent.\n",
    "utf8"
  );
  fs.appendFileSync(
    path.join(dir, ".github", "ISSUE_TEMPLATE", "bug_report.yml"),
    "\n  - type: input\n    id: python\n    attributes:\n      label: Python version\n      description: Run pytest\n",
    "utf8"
  );

  const drift = await checkDocsDrift({ repoRoot: dir });
  assert.equal(drift.ok, false);
  const rules = new Set(drift.violations.map((v) => v.rule));
  assert.ok(rules.has("stale-pi-1.3.0"), JSON.stringify(drift.violations));
  assert.ok(rules.has("stale-reliability-json"), JSON.stringify(drift.violations));
  assert.ok(rules.has("fake-package-name"), JSON.stringify(drift.violations));
  assert.ok(rules.has("template-stale-pytest"), JSON.stringify(drift.violations));
  assert.ok(rules.has("template-stale-python-version"), JSON.stringify(drift.violations));
});

test("npm pack --dry-run 不包含 docs/history/ 与 CHAPTER_7_MODEL_POST_TRAINING_STUDY_GUIDE.md 且收录官方手册", () => {
  const packRes = spawnSyncManaged("npm", ["pack", "--dry-run", "--json"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: "pipe",
    windowsHide: true
  });
  assert.equal(packRes.status, 0, packRes.stderr || packRes.error?.message);
  const packedPaths = packFilePaths(packRes.stdout);
  assert.ok(Array.isArray(packedPaths) && packedPaths.length > 0);

  assert.equal(packedPaths.some((p) => p.startsWith("docs/history/")), false, "npm tarball must exclude docs/history/");
  assert.equal(
    packedPaths.some((p) => p.includes("CHAPTER_7_MODEL_POST_TRAINING_STUDY_GUIDE.md")),
    false,
    "npm tarball must exclude CHAPTER_7_MODEL_POST_TRAINING_STUDY_GUIDE.md"
  );

  for (const expectedDoc of [
    "docs/INSTALL.md",
    "docs/QUICKSTART.md",
    "docs/CLI_REFERENCE.md",
    "docs/CONFIG_REFERENCE.md",
    "docs/EXTENSION_COMPATIBILITY.md"
  ]) {
    assert.equal(packedPaths.includes(expectedDoc), true, `npm tarball missing ${expectedDoc}`);
  }
});
