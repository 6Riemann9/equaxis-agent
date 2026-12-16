import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ISOLATED_BENCH_TESTS = new Set(["m14-wave2-search-worker.test.mjs"]);

/**
 * 使用当前 Node 可执行文件以 `--test` 模式同步运行指定测试文件列表。
 */
function runNodeTest(args) {
  const res = spawnSync(process.execPath, ["--test", ...args], {
    cwd: desktopRoot,
    stdio: "inherit",
    windowsHide: true
  });
  if (res.error) {
    console.error("[desktop/run-tests] Failed to spawn node --test:", res.error);
    return 1;
  }
  return res.status ?? 1;
}

const extraArgs = process.argv.slice(2);
if (extraArgs.length > 0) {
  process.exit(runNodeTest(extraArgs));
}

const testEntries = fs
  .readdirSync(path.join(desktopRoot, "tests"), { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith(".test.mjs"))
  .map((entry) => entry.name)
  .sort((a, b) => a.localeCompare(b));

const standardFiles = [];
const benchFiles = [];
for (const name of testEntries) {
  const rel = path.posix.join("tests", name);
  if (ISOLATED_BENCH_TESTS.has(name)) {
    benchFiles.push(rel);
  } else {
    standardFiles.push(rel);
  }
}

if (standardFiles.length > 0) {
  const standardStatus = runNodeTest(standardFiles);
  if (standardStatus !== 0) {
    process.exit(standardStatus);
  }
}

for (const benchFile of benchFiles) {
  const benchStatus = runNodeTest([benchFile]);
  if (benchStatus !== 0) {
    process.exit(benchStatus);
  }
}
