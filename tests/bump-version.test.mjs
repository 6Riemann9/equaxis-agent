import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { bumpRepositoryVersion, parseStrictBumpVersion } from "../scripts/bump-version.mjs";

function makeTempRepo(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-bump-ver-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const baseVer = options.version ?? "1.0.0";
  fs.mkdirSync(path.join(dir, "desktop"), { recursive: true });
  fs.mkdirSync(path.join(dir, "crates", "equaxis-native"), { recursive: true });

  fs.writeFileSync(
    path.join(dir, "package.json"),
    `${JSON.stringify({ name: "equaxis-agent", version: baseVer }, null, 2)}\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(dir, "package-lock.json"),
    `${JSON.stringify(
      {
        name: "equaxis-agent",
        version: baseVer,
        lockfileVersion: 3,
        packages: { "": { name: "equaxis-agent", version: baseVer } }
      },
      null,
      2
    )}\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(dir, "desktop", "package.json"),
    `${JSON.stringify({ name: "@equaxis/desktop", version: baseVer }, null, 2)}\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(dir, "desktop", "package-lock.json"),
    `${JSON.stringify(
      {
        name: "@equaxis/desktop",
        version: baseVer,
        lockfileVersion: 3,
        packages: { "": { name: "@equaxis/desktop", version: baseVer } }
      },
      null,
      2
    )}\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(dir, "crates", "equaxis-native", "Cargo.toml"),
    [
      "[package]",
      'name = "equaxis-native"',
      `version = "${baseVer}"`,
      'edition = "2021"',
      "",
      "[dependencies]",
      'serde = { version = "1", features = ["derive"] }',
      ""
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(dir, "crates", "equaxis-native", "Cargo.lock"),
    [
      "[[package]]",
      'name = "autocfg"',
      'version = "1.4.0"',
      "",
      "[[package]]",
      'name = "equaxis-native"',
      `version = "${baseVer}"`,
      "dependencies = []",
      "",
      "[[package]]",
      'name = "serde"',
      'version = "1.0.219"',
      ""
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(dir, "CHANGELOG.md"),
    options.changelog ??
      [
        "# Changelog",
        "",
        "## [1.5.0] — 可用性稳定化",
        "",
        "### Added",
        "- Demo item.",
        "",
        `## [${baseVer}] - 2026-12-01`,
        "- Baseline.",
        ""
      ].join("\n"),
    "utf8"
  );

  return dir;
}

test("bump-version.mjs 同步更新 6 处版本清单与 lockfile 并支持幂等补齐 CHANGELOG 日期", (t) => {
  const dir = makeTempRepo(t, { version: "1.0.0" });

  const first = bumpRepositoryVersion({ repoRoot: dir, version: "1.5.0", date: "2026-12-06" });
  assert.equal(first.ok, true);
  assert.equal(first.updates.length, 6);
  assert.ok(first.updates.every((u) => u.changed === true && u.nextVersion === "1.5.0"));
  assert.equal(first.changelog.changed, true);
  assert.equal(first.changelog.action, "added_date");

  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version, "1.5.0");
  const rootLock = JSON.parse(fs.readFileSync(path.join(dir, "package-lock.json"), "utf8"));
  assert.equal(rootLock.version, "1.5.0");
  assert.equal(rootLock.packages[""].version, "1.5.0");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "desktop", "package.json"), "utf8")).version, "1.5.0");
  const deskLock = JSON.parse(fs.readFileSync(path.join(dir, "desktop", "package-lock.json"), "utf8"));
  assert.equal(deskLock.version, "1.5.0");
  assert.equal(deskLock.packages[""].version, "1.5.0");

  const cargoToml = fs.readFileSync(path.join(dir, "crates", "equaxis-native", "Cargo.toml"), "utf8");
  assert.match(cargoToml, /^version = "1\.5\.0"$/m);
  assert.match(cargoToml, /serde = \{ version = "1"/);

  const cargoLock = fs.readFileSync(path.join(dir, "crates", "equaxis-native", "Cargo.lock"), "utf8");
  assert.match(cargoLock, /name = "equaxis-native"\r?\nversion = "1\.5\.0"/);
  assert.match(cargoLock, /name = "autocfg"\r?\nversion = "1\.4\.0"/);
  assert.match(cargoLock, /name = "serde"\r?\nversion = "1\.0\.219"/);

  const changelog = fs.readFileSync(path.join(dir, "CHANGELOG.md"), "utf8");
  assert.match(changelog, /^## \[1\.5\.0\] - 2026-12-06 — 可用性稳定化$/m);

  // 再次执行相同版本保持完全幂等
  const second = bumpRepositoryVersion({ repoRoot: dir, version: "1.5.0", date: "2026-12-06" });
  assert.ok(second.updates.every((u) => u.changed === false));
  assert.equal(second.changelog.changed, false);
  assert.equal(second.changelog.action, "unchanged");
});

test("bump-version.mjs 对新版本插入带日期章节，且 --dry-run 不落盘修改", (t) => {
  const dir = makeTempRepo(t, { version: "1.5.0" });
  const beforePkg = fs.readFileSync(path.join(dir, "package.json"), "utf8");
  const beforeChangelog = fs.readFileSync(path.join(dir, "CHANGELOG.md"), "utf8");

  const dry = bumpRepositoryVersion({
    repoRoot: dir,
    version: "1.5.1-rc.1",
    date: "2026-12-07",
    dryRun: true
  });
  assert.equal(dry.dryRun, true);
  assert.ok(dry.updates.every((u) => u.changed === true));
  assert.equal(dry.changelog.action, "inserted_section");
  assert.equal(fs.readFileSync(path.join(dir, "package.json"), "utf8"), beforePkg);
  assert.equal(fs.readFileSync(path.join(dir, "CHANGELOG.md"), "utf8"), beforeChangelog);

  const real = bumpRepositoryVersion({ repoRoot: dir, version: "1.5.1-rc.1", date: "2026-12-07" });
  assert.equal(real.changelog.action, "inserted_section");
  const afterChangelog = fs.readFileSync(path.join(dir, "CHANGELOG.md"), "utf8");
  const idxNew = afterChangelog.indexOf("## [1.5.1-rc.1] - 2026-12-07");
  const idxOld = afterChangelog.indexOf("## [1.5.0]");
  assert.ok(idxNew > 0 && idxNew < idxOld, "新插入版本章节应位于旧版本之上");
});

test("bump-version.mjs 拦截非法版本号并支持 CLI --json 运行", (t) => {
  for (const invalid of ["", "v1.5.0", "01.5.0", "1.5", "1.5.0-01", "1.5.0/../x", " 1.5.0"]) {
    assert.throws(() => parseStrictBumpVersion(invalid));
  }

  const dir = makeTempRepo(t, { version: "1.0.0" });
  const scriptPath = path.resolve(import.meta.dirname, "..", "scripts", "bump-version.mjs");
  const stdout = execFileSync(
    process.execPath,
    [scriptPath, "1.6.0", "--date", "2026-12-10", "--root", dir, "--json"],
    { encoding: "utf8", windowsHide: true }
  );
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.version, "1.6.0");
  assert.equal(parsed.changelog.action, "inserted_section");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version, "1.6.0");
});
