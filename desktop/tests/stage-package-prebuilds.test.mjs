import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pruneForeignNativePrebuilds } from "../scripts/stage-package.mjs";

function seedPrebuildTree(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-prebuild-prune-"));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const baseRoots = [
    path.join(root, "@earendil-works", "pi-tui", "native"),
    path.join(
      root,
      "@earendil-works",
      "pi-coding-agent",
      "node_modules",
      "@earendil-works",
      "pi-tui",
      "native"
    )
  ];

  const matrix = {
    darwin: ["darwin-arm64", "darwin-x64"],
    linux: ["linux-arm64", "linux-x64"],
    win32: ["win32-arm64", "win32-x64"]
  };

  for (const nativeRoot of baseRoots) {
    for (const [plat, archDirs] of Object.entries(matrix)) {
      const platDir = path.join(nativeRoot, plat);
      fs.mkdirSync(path.join(platDir, "src"), { recursive: true });
      fs.writeFileSync(path.join(platDir, "src", `${plat}.c`), "// mock src\n", "utf8");
      fs.writeFileSync(path.join(platDir, "build.mjs"), "// mock build\n", "utf8");
      for (const archDir of archDirs) {
        const preDir = path.join(platDir, "prebuilds", archDir);
        fs.mkdirSync(preDir, { recursive: true });
        fs.writeFileSync(path.join(preDir, `${plat}-platform.node`), Buffer.alloc(128, 1));
      }
    }
  }

  return { root, baseRoots };
}

test("pruneForeignNativePrebuilds: darwin/universal 仅保留 darwin-arm64 与 darwin-x64 并移除异平台与源码", (t) => {
  const { root, baseRoots } = seedPrebuildTree(t);
  const report = pruneForeignNativePrebuilds(root, {
    targetPlatform: "darwin",
    targetArch: "universal"
  });

  assert.ok(report.removedEntries >= 8);
  assert.ok(report.removedBytes > 0);
  for (const nativeRoot of baseRoots) {
    assert.equal(fs.existsSync(path.join(nativeRoot, "win32")), false);
    assert.equal(fs.existsSync(path.join(nativeRoot, "linux")), false);
    assert.equal(fs.existsSync(path.join(nativeRoot, "darwin", "src")), false);
    assert.equal(fs.existsSync(path.join(nativeRoot, "darwin", "build.mjs")), false);
    assert.equal(
      fs.existsSync(path.join(nativeRoot, "darwin", "prebuilds", "darwin-arm64", "darwin-platform.node")),
      true
    );
    assert.equal(
      fs.existsSync(path.join(nativeRoot, "darwin", "prebuilds", "darwin-x64", "darwin-platform.node")),
      true
    );
  }
});

test("pruneForeignNativePrebuilds: darwin/arm64、win32/x64 与 linux/x64 各自仅保留单一目标架构", (t) => {
  const cases = [
    { targetPlatform: "darwin", targetArch: "arm64", keep: "darwin-arm64", drop: "darwin-x64", file: "darwin-platform.node" },
    { targetPlatform: "win32", targetArch: "x64", keep: "win32-x64", drop: "win32-arm64", file: "win32-platform.node" },
    { targetPlatform: "linux", targetArch: "x64", keep: "linux-x64", drop: "linux-arm64", file: "linux-platform.node" }
  ];

  for (const c of cases) {
    const { root, baseRoots } = seedPrebuildTree(t);
    pruneForeignNativePrebuilds(root, {
      targetPlatform: c.targetPlatform,
      targetArch: c.targetArch
    });

    for (const nativeRoot of baseRoots) {
      for (const plat of ["darwin", "win32", "linux"]) {
        if (plat === c.targetPlatform) {
          assert.equal(fs.existsSync(path.join(nativeRoot, plat)), true);
        } else {
          assert.equal(fs.existsSync(path.join(nativeRoot, plat)), false);
        }
      }
      assert.equal(
        fs.existsSync(path.join(nativeRoot, c.targetPlatform, "prebuilds", c.keep, c.file)),
        true
      );
      assert.equal(
        fs.existsSync(path.join(nativeRoot, c.targetPlatform, "prebuilds", c.drop)),
        false
      );
    }
  }
});
