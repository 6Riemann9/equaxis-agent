import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { runEquaxisProductCli } from "../scripts/equaxis-product.mjs";
import { assertPackFiles, formatProductizationExerciseReport, formatProductizationReport, packFilePaths, runProductizationCommand, runProductizationExercise } from "../src/productization.mjs";

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-product-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, ".pi", "extensions"), { recursive: true });
  for (const name of ["provider.ts", "reliability-harness.ts", "memory.ts", "skills.ts", "subagent-engine.ts", "web-crawler.ts", "tool-catalog.ts", "tool-scheduler.ts", "protocol-tools.ts", "ast-tools.ts"]) {
    fs.writeFileSync(path.join(root, ".pi", "extensions", name), "export default () => {};\n");
  }
  fs.mkdirSync(path.join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist"), { recursive: true });
  fs.writeFileSync(path.join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js"), "#!/usr/bin/env node\n");
  fs.writeFileSync(path.join(root, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"), JSON.stringify({ version: "0.83.0" }));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({
    name: "equaxis-agent",
    version: "0.2.0",
    private: true,
    type: "module",
    engines: { node: ">=22.19.0" },
    dependencies: { "@earendil-works/pi-coding-agent": "0.83.0" }
  }));
  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    runtime: {
      profile: "full",
      services: { config: true, diagnostics: true, trace: true, status: true },
      gates: { enabled: true, minBenchmarkPassRate: 0.8, maxReliabilityRegression: 0.02, maxUnitCostUsd: 0.05, maxLatencyMs: 30000, minImprovementDelta: 0.01 }
    },
    extensions: { manifest: ".pi/extensions/contracts.json", enabled: [], disabled: [] },
    reliability: {
      mode: "enforce",
      traceDir: ".pi/runtime",
      trace: { maxFileBytes: 5242880, maxFiles: 3 },
      protectPaths: [".env", ".git/", "node_modules/", "*.pem", "*.key"],
      approval: { highRiskBash: true, writesOutsideWorkspace: true, externalEditPolicy: "prompt", externalEditRoots: [], sessionFork: false },
      limits: { maxToolCallsPerTurn: 30, maxHighRiskCallsPerTurn: 3, maxRepairAttemptsPerError: 2 },
      toolRouting: { enabled: true, maxCandidates: 5 }
    },
    memory: { enabled: false, pythonCommand: "python", rootDir: ".equaxis/memory", autoRecall: true, defaultWing: "equaxis", defaultRoom: "general", recallLimit: 5, maxContextChars: 8000, maxStoredMessageChars: 24000, requestTimeoutMs: 60000, governance: { enabled: true, auditPath: ".pi/runtime/memory-governance/memories.jsonl", retentionDays: { hot: 3650, warm: 365, cold: 180 } } },
    evaluation: { enabled: true, rootDir: ".pi/runtime/eval-loop", minSamples: 5, minSuccessRateDelta: 0.02, maxLatencyRegression: 0.1, maxCostRegression: 0.15, confidenceZ: 1.96 }
  }));
  fs.writeFileSync(path.join(root, ".pi", "extensions", "contracts.json"), JSON.stringify({
    schemaVersion: 1,
    manifestVersion: 1,
    piRange: ">=0.83.0 <0.84.0",
    extensions: [
      { id: "provider", entry: "provider.ts", contractVersion: 1, piRange: ">=0.83.0 <0.84.0", failureMode: "fatal", requires: [], provides: ["provider:test"] },
      { id: "reliability", entry: "reliability-harness.ts", contractVersion: 1, piRange: ">=0.83.0 <0.84.0", failureMode: "fatal", requires: [], provides: ["core:policy"] },
      { id: "protocol-tools", entry: "protocol-tools.ts", contractVersion: 1, piRange: ">=0.83.0 <0.84.0", failureMode: "degrade", requires: ["core:policy"], provides: ["tool:advisor_consult", "tool:lsp_probe", "tool:dap_probe"] }, 
      { id: "ast-tools", entry: "ast-tools.ts", contractVersion: 1, piRange: ">=0.83.0 <0.84.0", failureMode: "degrade", requires: ["core:policy"], provides: ["tool:ast_inspect", "tool:ast_rename"] }
    ]
  }));
  return root;
}

function fakeSpawn(calls) {
  return (command, args) => {
    calls.push([command, args]);
    if (args.includes("pack")) {
      const packJson = JSON.stringify([{ files: [
        { path: "scripts/equaxis.mjs" },
        { path: ".pi/equaxis.json" },
        { path: ".pi/extensions/contracts.json" },
        { path: ".pi/settings.json" },
        { path: "desktop/package.json" },
        { path: "src/policy.mjs" }
      ] }]);
      return { status: 0, stdout: packJson + "\n", stderr: "" };
    }
    return { status: 0, stdout: "ok\n", stderr: "" };
  };
}

test("install command runs dependency setup and doctor", (t) => {
  const root = workspace(t);
  const calls = [];
  const report = runProductizationCommand("install", {
    projectRoot: root,
    cwd: root,
    env: { OPENAI_API_KEY: "test-key" },
    nodeVersion: "22.19.0",
    spawnSyncImpl: fakeSpawn(calls),
    npmCommand: "npm"
  });
  assert.equal(report.ok, true);
  // The npm install step runs first, followed by read-only protocol adapter probes.
  const args = calls.map((item) => item[1]);
  assert.deepEqual(args.slice(0, 1), [["install"]]);
  assert.ok(
    calls.some((item) => String(item[0]).includes("typescript-language-server") || String(item[0]).includes("python")),
    `expected protocol adapter probes, got: ${JSON.stringify(calls.map((item) => item[0]))}`
  );
  assert.match(formatProductizationReport(report), /Equaxis install/);
});

test("release command verifies before writing a manifest", (t) => {
  const root = workspace(t);
  const calls = [];
  const outputPath = path.join(root, "release.json");
  const report = runProductizationCommand("release", {
    projectRoot: root,
    cwd: root,
    env: { OPENAI_API_KEY: "test-key" },
    nodeVersion: "22.19.0",
    spawnSyncImpl: fakeSpawn(calls),
    npmCommand: "npm",
    outputPath
  });
  assert.equal(report.ok, true);
  assert.deepEqual(calls.map((item) => item[1]), [["run", "verify:full"], ["pack", "--dry-run", "--json"]]);
  const manifest = JSON.parse(fs.readFileSync(outputPath, "utf8"));
  assert.equal(manifest.name, "equaxis-agent");
  assert.equal(manifest.version, "0.2.0");
  assert.equal(manifest.pi, "0.83.0");
  assert.equal(manifest.gates.verify, "verify:full");
  assert.equal(manifest.gateResults.verifyFull.ok, true);
  assert.equal(manifest.gateResults.verifyFull.status, 0);
  assert.equal(manifest.gateResults.verifyFull.detail, "ok");
  assert.equal(manifest.runtime.evaluation.rootDir, ".pi/runtime/eval-loop");
  assert.equal(manifest.runtime.gates.minBenchmarkPassRate, 0.8);
  assert.equal(manifest.runtime.memory.governance.retentionDays.cold, 180);
});

test("exercise command runs install update release dry-runs across platforms", (t) => {
  const root = workspace(t);
  const calls = [];
  const report = runProductizationExercise({
    projectRoot: root,
    cwd: root,
    env: { OPENAI_API_KEY: "test-key" },
    nodeVersion: "22.19.0",
    spawnSyncImpl: fakeSpawn(calls),
    platforms: ["linux", "win32"]
  });
  assert.equal(report.ok, true);
  assert.equal(report.runs.length, 6);
  assert.deepEqual([...new Set(report.runs.map((item) => item.platform))], ["linux", "win32"]);
  assert.deepEqual([...new Set(report.runs.map((item) => item.command))], ["install", "update", "release"]);
  assert.match(formatProductizationExerciseReport(report), /Equaxis productization exercise/);
  assert.match(formatProductizationExerciseReport(report), /linux install/);
  assert.match(formatProductizationExerciseReport(report), /win32 release/);
});

test("dry-run update reports planned work without spawning npm", (t) => {
  const root = workspace(t);
  const calls = [];
  const report = runProductizationCommand("update", {
    projectRoot: root,
    cwd: root,
    env: { OPENAI_API_KEY: "test-key" },
    nodeVersion: "22.19.0",
    spawnSyncImpl: fakeSpawn(calls),
    dryRun: true
  });
  assert.equal(report.ok, true);
  assert.equal(report.beforeVersion, "0.2.0");
  assert.equal(report.afterVersion, "0.2.0");
  assert.equal(report.versionChanged, false);
  // The intent is that a dry run installs nothing: assert no npm invocation
  // happened. Read-only protocol adapter probes may still run so the plan can
  // report whether the adapters are actually present.
  assert.equal(calls.filter((item) => String(item[0]).includes("npm")).length, 0, JSON.stringify(calls));
  assert.ok(report.steps.some((item) => item.detail === "skipped by --dry-run"));
});

test("update command runs git pull / desktop sync when .git and desktop/package.json exist and tracks version diff", (t) => {
  const root = workspace(t);
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.mkdirSync(path.join(root, "desktop"), { recursive: true });
  fs.writeFileSync(path.join(root, "desktop", "package.json"), JSON.stringify({ name: "equaxis-desktop", version: "0.2.0" }));

  const calls = [];
  const report = runProductizationCommand("update", {
    projectRoot: root,
    cwd: root,
    env: { OPENAI_API_KEY: "test-key" },
    nodeVersion: "22.19.0",
    npmCommand: "npm",
    spawnSyncImpl: (command, args) => {
      calls.push([command, args]);
      if (command === "git" && args[0] === "pull") {
        const pkgPath = path.join(root, "package.json");
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        pkg.version = "0.3.0";
        fs.writeFileSync(pkgPath, JSON.stringify(pkg));
      }
      return { status: 0, stdout: "ok\n", stderr: "" };
    }
  });
  assert.equal(report.ok, true);
  assert.equal(report.beforeVersion, "0.2.0");
  assert.equal(report.afterVersion, "0.3.0");
  assert.equal(report.versionChanged, true);
  assert.deepEqual(calls.slice(0, 4), [
    ["git", ["pull", "--ff-only"]],
    ["npm", ["install"]],
    ["npm", ["--prefix", "desktop", "install", "--no-audit", "--no-fund"]],
    ["npm", ["run", "desktop:build"]]
  ]);
  assert.match(formatProductizationReport(report), /0\.2\.0 -> 0\.3\.0/);
});

test("assertPackFiles requires .pi runtime files and rejects leaked runtime artifacts", () => {
  const good = [
    "scripts/equaxis.mjs",
    ".pi/equaxis.json",
    ".pi/extensions/contracts.json",
    ".pi/settings.json",
    "desktop/package.json",
    "src/policy.mjs"
  ];
  assert.equal(assertPackFiles(good).ok, true);
  assert.deepEqual(assertPackFiles(good).issues, []);

  const missingPi = assertPackFiles(["scripts/equaxis.mjs", "src/policy.mjs"]);
  assert.equal(missingPi.ok, false);
  assert.ok(missingPi.issues.some((issue) => issue.includes(".pi/equaxis.json")));

  const leaked = assertPackFiles([...good, ".pi/runtime/traces.jsonl", ".pi/sessions/session-1.jsonl"]);
  assert.equal(leaked.ok, false);
  assert.equal(leaked.leaked.length, 2);
});

test("packFilePaths parses npm pack --dry-run --json output", () => {
  const output = JSON.stringify([{ files: [{ path: "README.md", size: 10 }, { path: ".pi/equaxis.json", size: 20 }] }]);
  assert.deepEqual(packFilePaths(output), ["README.md", ".pi/equaxis.json"]);
  const npm12Output = JSON.stringify({
    "equaxis-agent": {
      filename: "equaxis-agent-1.5.0.tgz",
      files: [{ path: "README.md", size: 10 }, { path: ".pi/equaxis.json", size: 20 }]
    }
  });
  assert.deepEqual(packFilePaths(npm12Output), ["README.md", ".pi/equaxis.json"]);
  assert.equal(packFilePaths("not json"), null);
  assert.equal(packFilePaths(""), null);
});

test("release command fails the package contents gate when .pi files are missing", (t) => {
  const root = workspace(t);
  const calls = [];
  const report = runProductizationCommand("release", {
    projectRoot: root,
    cwd: root,
    env: { OPENAI_API_KEY: "test-key" },
    nodeVersion: "22.19.0",
    spawnSyncImpl: (command, args) => {
      calls.push([command, args]);
      if (args.includes("pack")) {
        return { status: 0, stdout: JSON.stringify([{ files: [{ path: "scripts/equaxis.mjs" }, { path: "src/policy.mjs" }] }]) + "\n", stderr: "" };
      }
      return { status: 0, stdout: "ok\n", stderr: "" };
    },
    npmCommand: "npm"
  });
  assert.equal(report.ok, false);
  const packStep = report.steps.find((item) => item.name === "package contents");
  assert.equal(packStep.status, false);
  assert.ok(packStep.detail.includes(".pi/equaxis.json"));
});

test("package version 1.5.0 matches desktop and Rust native manifest without setup-python.mjs", () => {
  const repoRoot = path.resolve(import.meta.dirname, "..");
  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const desktopPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "desktop", "package.json"), "utf8"));
  const cargoToml = fs.readFileSync(path.join(repoRoot, "crates", "equaxis-native", "Cargo.toml"), "utf8");
  const cargoVersion = cargoToml.match(/^version\s*=\s*"([^"]+)"/m)?.[1];

  assert.equal(rootPkg.version, "1.5.0");
  assert.equal(desktopPkg.version, "1.5.0");
  assert.equal(cargoVersion, "1.5.0");
  assert.equal(rootPkg.scripts?.["equaxis:minimal"], "node scripts/equaxis.mjs --profile minimal");
  assert.equal(rootPkg.scripts?.["equaxis:full"], "node scripts/equaxis.mjs --profile full");
  assert.equal(rootPkg.scripts?.["eval:bench"], "node scripts/eval-benchmark.mjs");
  assert.equal(fs.existsSync(path.join(repoRoot, "scripts", "setup-python.mjs")), false);
});

test("AT-CLI-08 回归：equaxis-product.mjs --help / -h 与未知参数在真实隔离 git clone 中零副作用且退出 0/1", (t) => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-product-help-git-"));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));

  const originBare = path.join(sandbox, "origin.git");
  const seedDir = path.join(sandbox, "seed");
  const cloneDir = path.join(sandbox, "clone");
  const isoHome = path.join(sandbox, "home");
  fs.mkdirSync(isoHome, { recursive: true });

  const gitEnv = {
    ...process.env,
    HOME: isoHome,
    USERPROFILE: isoHome,
    EQUAXIS_HOME: isoHome,
    EQUAXIS_E2E_HOME: isoHome,
    GIT_AUTHOR_NAME: "Equaxis Test",
    GIT_AUTHOR_EMAIL: "test@equaxis.local",
    GIT_COMMITTER_NAME: "Equaxis Test",
    GIT_COMMITTER_EMAIL: "test@equaxis.local"
  };
  const runGit = (args, cwd) => {
    const res = spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8", windowsHide: true });
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout.trim();
  };

  runGit(["init", "--bare", originBare], sandbox);
  runGit(["clone", originBare, seedDir], sandbox);
  fs.writeFileSync(path.join(seedDir, "package.json"), JSON.stringify({ name: "equaxis-agent", version: "1.0.0" }, null, 2), "utf8");
  runGit(["add", "package.json"], seedDir);
  runGit(["commit", "-m", "v1"], seedDir);
  const v1Commit = runGit(["rev-parse", "HEAD"], seedDir);
  runGit(["push", "origin", "HEAD"], seedDir);

  // 先在 v1 克隆工作区，再把远端推进到 v2，确保若误执行 git pull 一定会改变 HEAD 与 package.json
  runGit(["clone", originBare, cloneDir], sandbox);
  fs.writeFileSync(path.join(seedDir, "package.json"), JSON.stringify({ name: "equaxis-agent", version: "2.0.0" }, null, 2), "utf8");
  runGit(["add", "package.json"], seedDir);
  runGit(["commit", "-m", "v2"], seedDir);
  runGit(["push", "origin", "HEAD"], seedDir);

  const repoRoot = path.resolve(import.meta.dirname, "..");
  const scriptPath = path.join(repoRoot, "scripts", "equaxis-product.mjs");

  // 1) 所有子命令的 --help / -h 与顶层 --help / -h / help 均必须退出 0、打印用法到 stdout 且零副作用
  for (const args of [
    ["--help"],
    ["-h"],
    ["help"],
    ["help", "update"],
    ["update", "--help"],
    ["update", "-h"],
    ["install", "--help"],
    ["release", "--help"],
    ["exercise", "--help"]
  ]) {
    const out = [];
    const err = [];
    const code = runEquaxisProductCli(args, {
      projectRoot: cloneDir,
      cwd: cloneDir,
      env: gitEnv,
      stdout: (m) => out.push(m),
      stderr: (m) => err.push(m)
    });
    assert.equal(code, 0, `args=${JSON.stringify(args)} should exit 0, stderr=${err.join("\n")}`);
    assert.match(out.join("\n"), /Usage: node scripts\/equaxis-product\.mjs/);
    assert.equal(err.length, 0);
  }

  // 2) 真实子进程执行 `node scripts/equaxis-product.mjs update --help` 与 `-h` 同样零副作用
  for (const flag of ["--help", "-h"]) {
    const sub = spawnSync(process.execPath, [scriptPath, "update", flag], {
      cwd: cloneDir,
      env: gitEnv,
      encoding: "utf8",
      windowsHide: true
    });
    assert.equal(sub.status, 0, sub.stderr);
    assert.match(sub.stdout, /equaxis-product\.mjs update/);
  }

  // 3) 未知 flag、不支持的 `--` 分隔符与多余位置参数均必须 fail-closed 退出 1 且绝不触发破坏性 git pull
  for (const [badArgs, expectedErrRe] of [
    [["update", "--dryrun"], /Unknown option\(s\): --dryrun/],
    [["update", "--", "--help"], /Unexpected argument separator "--"/],
    [["update", "--", "--dry-run"], /Unexpected argument separator "--"/],
    [["--", "update"], /Unexpected argument separator "--"/],
    [["update", "unexpected"], /Unexpected argument\(s\): unexpected/],
    [["help", "update", "extra"], /Unexpected argument\(s\): extra/]
  ]) {
    const badOut = [];
    const badErr = [];
    const badCode = runEquaxisProductCli(badArgs, {
      projectRoot: cloneDir,
      cwd: cloneDir,
      env: gitEnv,
      stdout: (m) => badOut.push(m),
      stderr: (m) => badErr.push(m)
    });
    assert.equal(badCode, 1, `args=${JSON.stringify(badArgs)} must fail closed with exit 1`);
    assert.match(badErr.join("\n"), expectedErrRe);
  }

  // 4) 验证隔离 git clone 的 HEAD、package.json 与工作树完好无损（未被拉进 v2）
  assert.equal(runGit(["rev-parse", "HEAD"], cloneDir), v1Commit);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cloneDir, "package.json"), "utf8")).version, "1.0.0");
  assert.equal(runGit(["status", "--porcelain"], cloneDir), "");
});
