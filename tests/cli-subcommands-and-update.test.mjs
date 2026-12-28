import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  KNOWN_SUBCOMMANDS,
  checkProviderCredentials,
  detectCliProviderCredentials,
  inspectCliSubcommandArgv,
  levenshteinDistance,
  loadCliModelCatalog,
  resolveCliPiAgentDir,
  suggestSimilarSubcommand,
  translateEquaxisPromptArgs
} from "../src/cli-subcommands.mjs";
import { runDoctor } from "../src/runtime-doctor.mjs";
import { formatPrettyModelList, formatPrettyStatusReport } from "../src/cli-formatters.mjs";
import { runProductizationCommand } from "../src/productization.mjs";
import { loadBuiltinCatalog } from "../src/model-slots.mjs";
import { trustWorkspace } from "../src/workspace-trust.mjs";
import { runSetup } from "../scripts/setup.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(repoRoot, "scripts", "equaxis.mjs");

function makeTempDir(t, prefix = "equaxis-m4-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function makeProductWorkspace(t, { withGit = false, withDesktop = false, version = "0.9.0" } = {}) {
  const root = makeTempDir(t, "equaxis-upd-");
  fs.mkdirSync(path.join(root, ".pi", "extensions"), { recursive: true });
  for (const name of ["provider.ts", "reliability-harness.ts", "memory.ts", "skills.ts", "subagent-engine.ts", "web-crawler.ts", "tool-catalog.ts", "tool-scheduler.ts", "protocol-tools.ts", "ast-tools.ts"]) {
    fs.writeFileSync(path.join(root, ".pi", "extensions", name), "export default () => {};\n");
  }
  fs.mkdirSync(path.join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist"), { recursive: true });
  fs.writeFileSync(path.join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js"), "#!/usr/bin/env node\n");
  fs.writeFileSync(path.join(root, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"), JSON.stringify({ version: "1.3.0" }));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({
    name: "equaxis-agent",
    version,
    private: true,
    type: "module",
    engines: { node: ">=22.19.0" },
    dependencies: { "@earendil-works/pi-coding-agent": "1.3.0" }
  }, null, 2));
  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    runtime: { profile: "full" }
  }, null, 2));
  fs.writeFileSync(path.join(root, ".pi", "extensions", "contracts.json"), JSON.stringify({
    schemaVersion: 1,
    manifestVersion: 1,
    piRange: ">=1.3.0 <2.0.0",
    extensions: [
      { id: "provider", entry: "provider.ts", contractVersion: 1, piRange: ">=1.3.0 <2.0.0", failureMode: "fatal", requires: [], provides: ["provider:test"] },
      { id: "reliability", entry: "reliability-harness.ts", contractVersion: 1, piRange: ">=1.3.0 <2.0.0", failureMode: "fatal", requires: [], provides: ["core:policy"] }
    ]
  }, null, 2));
  if (withGit) {
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  }
  if (withDesktop) {
    fs.mkdirSync(path.join(root, "desktop"), { recursive: true });
    fs.writeFileSync(path.join(root, "desktop", "package.json"), JSON.stringify({ name: "equaxis-desktop", version }, null, 2));
  }
  return root;
}

function cleanProviderEnv(baseEnv = {}) {
  const cleaned = { ...process.env };
  for (const key of Object.keys(cleaned)) {
    if (/_API_KEY$|_AUTH_TOKEN$|_OAUTH_TOKEN$|COPILOT_GITHUB_TOKEN|HF_TOKEN|AWS_BEARER_TOKEN_BEDROCK|AWS_PROFILE/i.test(key)) {
      delete cleaned[key];
    }
  }
  delete cleaned.PI_CODING_AGENT_DIR;
  delete cleaned.EQUAXIS_HOME;
  delete cleaned.EQUAXIS_E2E_HOME;
  delete cleaned.EQUAXIS_AGENT_DIR;
  return { ...cleaned, ...baseEnv };
}

// ---------------------------------------------------------------------------
// I5: CLI subcommand detection, edit distance & did-you-mean protection
// ---------------------------------------------------------------------------

test("KNOWN_SUBCOMMANDS, levenshteinDistance, suggestSimilarSubcommand, inspectCliSubcommandArgv 精确识别子命令与拼写建议", () => {
  assert.deepEqual(KNOWN_SUBCOMMANDS, [
    "doctor",
    "status",
    "setup",
    "model",
    "teleport",
    "protocols",
    "config",
    "resources",
    "runtime",
    "diagnostics",
    "versions",
    "hub",
    "pa",
    "ext",
    "help"
  ]);

  assert.equal(levenshteinDistance("doctor", "doctor"), 0);
  assert.equal(levenshteinDistance("doctr", "doctor"), 1);
  assert.equal(levenshteinDistance("modle", "model"), 2);
  assert.equal(levenshteinDistance("kitten", "sitting"), 3);

  const typos = [
    ["doctr", "doctor"],
    ["docter", "doctor"],
    ["modle", "model"],
    ["setp", "setup"],
    ["teleprot", "teleport"],
    ["diagnotics", "diagnostics"],
    ["hel", "help"],
    ["hubs", "hub"]
  ];
  for (const [typo, expected] of typos) {
    assert.equal(suggestSimilarSubcommand(typo), expected, `typo ${typo} -> ${expected}`);
    const inspected = inspectCliSubcommandArgv([typo]);
    assert.equal(inspected.kind, "did_you_mean");
    assert.equal(inspected.didYouMean, expected);
    assert.match(inspected.hint, /--prompt/);
    assert.match(inspected.hint, new RegExp(expected));
  }

  for (const cmd of ["doctor", "setup", "diagnostics", "model"]) {
    assert.equal(suggestSimilarSubcommand(cmd), null);
    const inspected = inspectCliSubcommandArgv([cmd, "--json"]);
    assert.equal(inspected.kind, "subcommand");
    assert.equal(inspected.subcommand, cmd);
    assert.equal(inspected.didYouMean, null);
  }

  // Flag 参数、含空白多词 prompt、超长 token、普通单句均不得误拦
  const passthroughCases = [
    [],
    ["--help"],
    ["-h"],
    ["-p", "doctr"],
    ["--prompt", "doctr"],
    ["--prompt=doctr"],
    ["--doctor"],
    ["doctor check"],
    ["explain how auth works"],
    ["写一个排序算法"],
    ["hello"],
    ["aaaaaaaaaaaaaaaaaaaaa"]
  ];
  for (const argv of passthroughCases) {
    const res = inspectCliSubcommandArgv(argv);
    assert.equal(res.kind, "passthrough", `expected passthrough for ${JSON.stringify(argv)}`);
    assert.equal(res.didYouMean, null);
  }

  assert.deepEqual(translateEquaxisPromptArgs(["--no-banner", "--prompt", "doctr"]), ["--", "doctr"]);
  assert.deepEqual(translateEquaxisPromptArgs(["-p", "--prompt=modle"]), ["-p", "--", "modle"]);
  assert.deepEqual(translateEquaxisPromptArgs(["--pi-help"]), ["--help"]);
  assert.throws(() => translateEquaxisPromptArgs(["--prompt"]), /--prompt requires/);
});

test("scripts/equaxis.mjs 直接支持无 -- 的 doctor/diagnostics 子命令，并在拼写错误时退出码 2", () => {
  const doctorOut = execFileSync(process.execPath, [cliPath, "doctor", "--json"], {
    cwd: repoRoot,
    env: { ...process.env, NO_COLOR: "1" },
    encoding: "utf8",
    windowsHide: true
  });
  const doctorJson = JSON.parse(doctorOut);
  assert.equal(doctorJson.ok, true);
  assert.ok(Array.isArray(doctorJson.checks) && doctorJson.checks.length > 0);

  const diagOut = execFileSync(process.execPath, [cliPath, "diagnostics", "--json"], {
    cwd: repoRoot,
    env: { ...process.env, NO_COLOR: "1" },
    encoding: "utf8",
    windowsHide: true
  });
  const diagJson = JSON.parse(diagOut);
  assert.equal(diagJson.doctor?.ok, true);

  for (const [typo, expected] of [["doctr", "doctor"], ["modle", "model"], ["setp", "setup"], ["diagnotics", "diagnostics"]]) {
    const res = spawnSync(process.execPath, [cliPath, typo], {
      cwd: repoRoot,
      env: { ...process.env, NO_COLOR: "1" },
      encoding: "utf8",
      windowsHide: true
    });
    assert.equal(res.status, 2, `expected exit code 2 for typo ${typo}, got ${res.status}`);
    assert.match(res.stderr, new RegExp(`did you mean "${expected}"`));
    assert.match(res.stderr, /--prompt/);
  }
});

// ---------------------------------------------------------------------------
// I4: PI_CODING_AGENT_DIR alignment & general credential detection
// ---------------------------------------------------------------------------

test("I4: resolveCliPiAgentDir 与 detectCliProviderCredentials 统一处理 auth.json、PI_CODING_AGENT_DIR、.pi/auth.json 与环境变量", (t) => {
  const sandbox = makeTempDir(t, "equaxis-creds-");
  const home = path.join(sandbox, "home");
  const workspace = path.join(sandbox, "workspace");
  const customAgentDir = path.join(sandbox, "custom-agent");
  fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
  fs.mkdirSync(path.join(workspace, ".pi"), { recursive: true });
  fs.mkdirSync(customAgentDir, { recursive: true });

  const baseEnv = cleanProviderEnv({ HOME: home, USERPROFILE: home });
  assert.equal(
    path.resolve(resolveCliPiAgentDir(baseEnv)),
    path.resolve(path.join(home, ".equaxis", "agent"))
  );
  assert.equal(
    path.resolve(resolveCliPiAgentDir({ ...baseEnv, PI_CODING_AGENT_DIR: customAgentDir })),
    path.resolve(customAgentDir)
  );

  // 1. 无任何凭据时应诚实返回 ok=false
  assert.equal(
    detectCliProviderCredentials({ cwd: workspace, projectRoot: workspace, env: baseEnv, homeDir: home }).ok,
    false
  );

  // 2. 通过 /login 写入用户级 ~/.pi/agent/auth.json（OAuth 凭据，无环境变量）不再误报
  const homeAuthPath = path.join(home, ".pi", "agent", "auth.json");
  fs.writeFileSync(
    homeAuthPath,
    JSON.stringify({ anthropic: { type: "oauth", access: "oat01-token", refresh: "r1" } }),
    "utf8"
  );
  const oauthRes = detectCliProviderCredentials({ cwd: workspace, projectRoot: workspace, env: baseEnv, homeDir: home });
  assert.equal(oauthRes.ok, true);
  assert.equal(oauthRes.source, "auth.json");

  // 3. defaultMain?.provider 优先校验 hasCredentials(provider)
  const missingMain = detectCliProviderCredentials({
    defaultMain: { provider: "deepseek", model: "deepseek-v4-flash" },
    cwd: workspace,
    projectRoot: workspace,
    env: baseEnv,
    homeDir: home
  });
  assert.equal(missingMain.ok, false);
  const customProbe = detectCliProviderCredentials({
    defaultMain: { provider: "deepseek", model: "deepseek-v4-flash" },
    cwd: workspace,
    projectRoot: workspace,
    env: baseEnv,
    homeDir: home,
    hasCredentialsImpl: (provider) => (provider === "deepseek" ? { ok: true, source: "auth.json" } : { ok: false, source: null })
  });
  assert.equal(customProbe.ok, true);

  // 4. 空 auth 条目不得误判有凭据；PI_CODING_AGENT_DIR/auth.json 与项目 .pi/auth.json 与扩展环境变量均应识别
  fs.writeFileSync(homeAuthPath, JSON.stringify({ anthropic: { type: "api_key", key: "" } }), "utf8");
  assert.equal(
    detectCliProviderCredentials({ cwd: workspace, projectRoot: workspace, env: baseEnv, homeDir: home }).ok,
    false
  );

  fs.writeFileSync(
    path.join(customAgentDir, "auth.json"),
    JSON.stringify({ "github-copilot": { type: "oauth", access: "ghu_abc" } }),
    "utf8"
  );
  assert.equal(
    checkProviderCredentials("github-copilot", {
      homeDir: home,
      agentDir: customAgentDir,
      env: { ...baseEnv, PI_CODING_AGENT_DIR: customAgentDir }
    }).ok,
    true
  );

  fs.writeFileSync(
    path.join(workspace, ".pi", "auth.json"),
    JSON.stringify({ deepseek: { type: "api_key", key: "sk-proj-local" } }),
    "utf8"
  );
  assert.equal(
    detectCliProviderCredentials({ cwd: workspace, projectRoot: workspace, env: baseEnv, homeDir: home }).ok,
    true
  );
  fs.rmSync(path.join(workspace, ".pi", "auth.json"), { force: true });

  assert.equal(
    detectCliProviderCredentials({
      cwd: workspace,
      projectRoot: workspace,
      env: { ...baseEnv, OPENROUTER_API_KEY: "sk-or-test" },
      homeDir: home
    }).ok,
    true
  );
});

test("I4: scripts/equaxis.mjs 启动 RPC 时对已登录 auth.json 用户不输出 no provider key found 误报，且默认对齐用户级代理目录", async (t) => {
  const sandbox = makeTempDir(t, "equaxis-rpc-creds-");
  const home = path.join(sandbox, "home");
  const workspace = path.join(sandbox, "workspace");
  fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
  fs.mkdirSync(path.join(workspace, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(workspace, ".pi", "equaxis.json"), JSON.stringify({ schemaVersion: 1 }), "utf8");
  fs.writeFileSync(
    path.join(home, ".pi", "agent", "auth.json"),
    JSON.stringify({ anthropic: { type: "oauth", access: "oat-logged-in", refresh: "r-logged-in" } }),
    "utf8"
  );

  const env = cleanProviderEnv({
    HOME: home,
    USERPROFILE: home,
    EQUAXIS_HOME: home,
    NO_COLOR: "1"
  });

  // 未设定 PI_CODING_AGENT_DIR 时，equaxis model main 默认写入 <home>/.pi/agent/settings.json（与 Desktop 对齐）
  const anthropicCatalog = loadBuiltinCatalog().get("anthropic");
  const anthropicModelId = anthropicCatalog ? [...anthropicCatalog.keys()][0] : null;
  assert.ok(anthropicModelId, "builtin anthropic catalog must contain at least one model");
  const setOut = execFileSync(
    process.execPath,
    [cliPath, "model", "main", "anthropic", anthropicModelId, "--json"],
    { cwd: workspace, env, encoding: "utf8", windowsHide: true }
  );
  const setRes = JSON.parse(setOut);
  assert.equal(
    path.resolve(setRes.file),
    path.resolve(path.join(home, ".equaxis", "agent", "settings.json"))
  );

  // 启动 real RPC 子进程（不传 --offline），验证已登录用户不会看到 "no provider key found"
  const child = spawn(
    process.execPath,
    [cliPath, "--mode", "rpc", "--profile", "minimal", "--no-session"],
    {
      cwd: workspace,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    }
  );
  const stdoutLines = [];
  const stderrChunks = [];
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (line.trim()) stdoutLines.push(line);
  });

  child.stdin.write(`${JSON.stringify({ id: "cred-check-1", type: "get_state" })}\n`);
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !stdoutLines.some((l) => l.includes('"id":"cred-check-1"')) && child.exitCode === null) {
    await new Promise((r) => setTimeout(r, 25));
  }
  child.stdin.end();
  await new Promise((resolve) => child.once("close", resolve));
  rl.close();

  const stderrText = stderrChunks.join("");
  assert.equal(stderrText.includes("no provider key found"), false, `unexpected stderr warning: ${stderrText}`);
});

// ---------------------------------------------------------------------------
// I6: update:equaxis real git pull / npm update / desktop build & version diff
// ---------------------------------------------------------------------------

test("I6: update 在 git 仓库执行 git pull --ff-only + npm install + desktop 同步并返回版本变更字段", (t) => {
  const root = makeProductWorkspace(t, { withGit: true, withDesktop: true, version: "0.9.0" });
  const calls = [];
  const report = runProductizationCommand("update", {
    projectRoot: root,
    cwd: root,
    env: { OPENAI_API_KEY: "test-key" },
    nodeVersion: "22.19.0",
    platform: "win32",
    nodeCommand: process.execPath,
    spawnSyncImpl: (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      if (args.includes("pull") && args.includes("--ff-only")) {
        const pkgPath = path.join(root, "package.json");
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        pkg.version = "1.5.0";
        fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2), "utf8");
      }
      return { status: 0, stdout: "ok\n", stderr: "" };
    }
  });

  assert.equal(report.ok, true);
  assert.equal(report.beforeVersion, "0.9.0");
  assert.equal(report.afterVersion, "1.5.0");
  assert.equal(report.versionChanged, true);

  assert.equal(calls[0].cmd, "git");
  assert.deepEqual(calls[0].args, ["pull", "--ff-only"]);
  assert.equal(calls[0].opts.windowsHide, true);
  // Windows 下 npm 不得裸传 npm.cmd 给 shell: false
  assert.ok(calls.slice(1, 4).every((c) => c.cmd !== "npm.cmd" && c.opts.windowsHide === true));
  assert.ok(calls.some((c) => c.args.includes("install") && !c.args.includes("--prefix")));
  assert.ok(calls.some((c) => c.args.includes("--prefix") && c.args.includes("desktop") && c.args.includes("install")));
  assert.ok(calls.some((c) => c.args.includes("run") && c.args.includes("desktop:build")));
});

test("I6: update 在非 git 仓库执行 npm update，并在 git pull 失败时阻断后续构建", (t) => {
  const nonGitRoot = makeProductWorkspace(t, { withGit: false, withDesktop: false, version: "1.0.0" });
  const nonGitCalls = [];
  const nonGitReport = runProductizationCommand("update", {
    projectRoot: nonGitRoot,
    cwd: nonGitRoot,
    env: { OPENAI_API_KEY: "test-key" },
    nodeVersion: "22.19.0",
    npmCommand: "npm",
    spawnSyncImpl: (cmd, args) => {
      nonGitCalls.push([cmd, args]);
      return { status: 0, stdout: "ok\n", stderr: "" };
    }
  });
  assert.equal(nonGitReport.ok, true);
  assert.equal(nonGitReport.beforeVersion, "1.0.0");
  assert.equal(nonGitReport.afterVersion, "1.0.0");
  assert.equal(nonGitReport.versionChanged, false);
  assert.deepEqual(nonGitCalls.slice(0, 2), [["npm", ["update"]], ["npm", ["install"]]]);

  const gitRoot = makeProductWorkspace(t, { withGit: true, withDesktop: true, version: "1.0.0" });
  const failCalls = [];
  const failReport = runProductizationCommand("update", {
    projectRoot: gitRoot,
    cwd: gitRoot,
    env: { OPENAI_API_KEY: "test-key" },
    nodeVersion: "22.19.0",
    npmCommand: "npm",
    spawnSyncImpl: (cmd, args) => {
      failCalls.push([cmd, args]);
      if (cmd === "git") return { status: 1, stdout: "", stderr: "fatal: not possible to fast-forward" };
      return { status: 0, stdout: "ok\n", stderr: "" };
    }
  });
  assert.equal(failReport.ok, false);
  assert.equal(failCalls.filter((c) => c[0] === "npm").length, 0);
  assert.equal(failReport.steps.find((s) => s.name === "git pull")?.status, false);
});

// ---------------------------------------------------------------------------
// I10: setup.mjs desktop deps + doctor failure report + README/CHANGELOG/PROVIDER docs
// ---------------------------------------------------------------------------

test("I10: scripts/setup.mjs 补装缺失的 desktop 依赖、已齐全时跳过、且失败时仍打印完整 Doctor 报告", (t) => {
  const root = makeProductWorkspace(t, { withDesktop: true });
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = path.join(root, ".test-equaxis-home");
  t.after(() => {
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
  });
  trustWorkspace(root);
  const calls = [];
  const lines = [];

  // 1. desktop/node_modules 缺失 react/esbuild 时自动补装
  const resMissing = runSetup({
    projectRoot: root,
    json: false,
    env: { ...process.env, OPENAI_API_KEY: "test-key" },
    platform: "win32",
    nodeVersion: "22.19.0",
    spawnSyncImpl: (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { status: 0, stdout: "installed", stderr: "" };
    },
    stdout: (line) => lines.push(line)
  });
  assert.equal(resMissing.ok, true);
  const desktopInstallCall = calls.find((c) => path.resolve(c.opts.cwd ?? "") === path.resolve(path.join(root, "desktop")));
  assert.ok(desktopInstallCall, "expected npm install in desktop dir");
  assert.equal(desktopInstallCall.opts.shell, false);
  assert.equal(desktopInstallCall.opts.windowsHide, true);
  assert.ok(desktopInstallCall.args.includes("install"));
  assert.ok(desktopInstallCall.args.includes("--no-audit"));
  assert.ok(desktopInstallCall.args.includes("--no-fund"));

  // 2. desktop/node_modules/react 与 esbuild 齐全时跳过且不触碰 electron
  fs.mkdirSync(path.join(root, "desktop", "node_modules", "react"), { recursive: true });
  fs.mkdirSync(path.join(root, "desktop", "node_modules", "esbuild"), { recursive: true });
  fs.writeFileSync(path.join(root, "desktop", "node_modules", "react", "package.json"), "{}");
  fs.writeFileSync(path.join(root, "desktop", "node_modules", "esbuild", "package.json"), "{}");
  const skipCalls = [];
  const resPresent = runSetup({
    projectRoot: root,
    json: true,
    env: { ...process.env, OPENAI_API_KEY: "test-key" },
    platform: "win32",
    nodeVersion: "22.19.0",
    spawnSyncImpl: (cmd, args, opts) => {
      skipCalls.push({ cmd, args, opts });
      return { status: 0, stdout: "", stderr: "" };
    },
    stdout: () => {}
  });
  assert.equal(resPresent.ok, true);
  assert.equal(
    skipCalls.some((c) => path.resolve(c.opts.cwd ?? "") === path.resolve(path.join(root, "desktop"))),
    false,
    "must not run npm install in desktop when react & esbuild are already present"
  );
  assert.equal(
    resPresent.steps.find((s) => s.name === "Desktop dependencies")?.ok,
    true
  );

  // 3. Doctor 失败时（非 --json）仍须打印完整 formatDoctorReport
  fs.rmSync(path.join(root, ".pi", "extensions", "provider.ts"), { force: true });
  const failLines = [];
  const resFail = runSetup({
    projectRoot: root,
    json: false,
    env: { ...process.env, OPENAI_API_KEY: "test-key" },
    nodeVersion: "18.0.0",
    spawnSyncImpl: () => ({ status: 0, stdout: "", stderr: "" }),
    stdout: (line) => failLines.push(line)
  });
  assert.equal(resFail.ok, false);
  const fullOutput = failLines.join("\n");
  assert.match(fullOutput, /Equaxis doctor/);
  assert.match(fullOutput, /FAIL\s+Node\.js/);
  assert.match(fullOutput, /FAIL\s+Extension contracts/);
  assert.match(fullOutput, /NOT READY/);
});

test("I4/I10: README、docs/PROVIDER.md 与 CHANGELOG.md 语义准确且无冗余 Unreleased 小节", () => {
  const readmeEn = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8");
  const readmeZh = fs.readFileSync(path.join(repoRoot, "README.zh-CN.md"), "utf8");
  const providerDoc = fs.readFileSync(path.join(repoRoot, "docs", "PROVIDER.md"), "utf8");
  const changelog = fs.readFileSync(path.join(repoRoot, "CHANGELOG.md"), "utf8");

  assert.equal(readmeEn.includes("# first run only"), false);
  assert.match(readmeEn, /--approve\s+# approve high-risk actions for this run/);
  assert.equal(readmeZh.includes("# 仅首次"), false);
  assert.match(readmeZh, /--approve\s+# 仅对本次运行生效/);

  assert.match(providerDoc, /~\/\.equaxis\/agent\/settings\.json/);
  assert.match(providerDoc, /EQUAXIS_AGENT_DIR/);
  assert.match(providerDoc, /~\/\.equaxis\/agent\/auth\.json/);
  assert.match(providerDoc, /\.equaxis\/auth\.json/);

  assert.match(changelog, /^## \[1\.5\.0\]/m);
  assert.match(changelog, /^## \[1\.0\.0\]/m);
  assert.match(changelog, /^## \[0\.6\.0\]/m);
  assert.match(changelog, /^## \[0\.5\.0\]/m);
  assert.equal(/^## \[Unreleased\]/m.test(changelog), false, "CHANGELOG.md must not retain redundant ## [Unreleased] headings");
});

test("显式 EQUAXIS_AGENT_DIR 不串读宿主目录，且损坏 JSON 配置文件输出脱敏路径告警", (t) => {
  const sandbox = makeTempDir(t, "equaxis-isolated-cli-");
  const hostHome = path.join(sandbox, "host-home");
  const eqAgentDir = path.join(sandbox, "isolated-eq-agent");
  const piAgentDir = path.join(sandbox, "ignored-pi-agent");
  const workspace = path.join(sandbox, "ws");

  fs.mkdirSync(path.join(hostHome, ".equaxis", "agent"), { recursive: true });
  fs.mkdirSync(path.join(hostHome, ".pi", "agent"), { recursive: true });
  fs.mkdirSync(eqAgentDir, { recursive: true });
  fs.mkdirSync(piAgentDir, { recursive: true });
  fs.mkdirSync(path.join(workspace, ".equaxis"), { recursive: true });
  fs.writeFileSync(path.join(workspace, ".equaxis", "equaxis.json"), JSON.stringify({ schemaVersion: 1 }), "utf8");

  // 宿主目录同时存在 auth.json、models.json 与 magpie.json
  fs.writeFileSync(
    path.join(hostHome, ".equaxis", "agent", "auth.json"),
    JSON.stringify({ anthropic: { type: "api_key", key: "sk-ant-host-leak-guard" } }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(hostHome, ".pi", "agent", "auth.json"),
    JSON.stringify({ openai: { type: "api_key", key: "sk-openai-host-leak-guard" } }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(hostHome, ".equaxis", "agent", "models.json"),
    JSON.stringify({
      providers: {
        "host-only-gw": { api: "openai-completions", baseUrl: "http://127.0.0.1:4901/v1", models: [{ id: "host-m1" }] }
      }
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(hostHome, ".equaxis", "magpie.json"),
    JSON.stringify({
      defaultProvider: "magpie",
      defaultModel: "host/magpie-model",
      baseUrl: "http://127.0.0.1:4902/v1",
      apiKey: "sk-host-magpie-secret",
      models: [{ id: "host/magpie-model" }]
    }),
    "utf8"
  );
  // PI_CODING_AGENT_DIR 内也放有凭据，验证 EQUAXIS_AGENT_DIR 优先级更高且不会读取 PI_CODING_AGENT_DIR
  fs.writeFileSync(
    path.join(piAgentDir, "auth.json"),
    JSON.stringify({ deepseek: { type: "api_key", key: "sk-pi-dir-ignored" } }),
    "utf8"
  );

  const isolatedEnv = cleanProviderEnv({
    HOME: hostHome,
    USERPROFILE: hostHome,
    EQUAXIS_HOME: hostHome,
    EQUAXIS_AGENT_DIR: eqAgentDir,
    PI_CODING_AGENT_DIR: piAgentDir
  });

  // 1) resolveCliPiAgentDir 优先 EQUAXIS_AGENT_DIR
  assert.equal(path.resolve(resolveCliPiAgentDir(isolatedEnv)), path.resolve(eqAgentDir));

  // 2) 空 EQUAXIS_AGENT_DIR 不串读宿主 auth.json / models.json / magpie.json / PI_CODING_AGENT_DIR
  assert.equal(checkProviderCredentials("anthropic", { cwd: workspace, projectRoot: workspace, env: isolatedEnv }).ok, false);
  assert.equal(checkProviderCredentials("openai", { cwd: workspace, projectRoot: workspace, env: isolatedEnv }).ok, false);
  assert.equal(checkProviderCredentials("deepseek", { cwd: workspace, projectRoot: workspace, env: isolatedEnv }).ok, false);
  assert.equal(checkProviderCredentials("magpie", { cwd: workspace, projectRoot: workspace, env: isolatedEnv }).ok, false);
  assert.equal(detectCliProviderCredentials({ cwd: workspace, projectRoot: workspace, env: isolatedEnv }).ok, false);

  const isolatedCatalog = loadCliModelCatalog({ env: isolatedEnv });
  assert.equal(isolatedCatalog.has("host-only-gw"), false, "显式 EQUAXIS_AGENT_DIR 不得合并宿主 models.json");
  assert.equal(isolatedCatalog.has("magpie"), false, "显式 EQUAXIS_AGENT_DIR 不得合并宿主 magpie.json");

  const docClean = runDoctor({
    projectRoot: workspace,
    cwd: workspace,
    env: isolatedEnv,
    userExtensionsDir: path.join(sandbox, "empty-ext")
  });
  const credCheck = docClean.checks.find((c) => c.id === "provider-credentials");
  assert.ok(credCheck);
  assert.match(credCheck.detail, /none detected locally/);

  // 3) 损坏 auth.json 时记录含完整文件路径且脱敏密钥的告警
  const corruptAuthPath = path.join(eqAgentDir, "auth.json");
  const secretSnippet = "sk-proj-corrupt_secret_never_leak_99887766";
  fs.writeFileSync(corruptAuthPath, `{"openai":{"key":"${secretSnippet}"`, "utf8");

  const capturedWarns = [];
  const origWarn = console.warn;
  console.warn = (...args) => capturedWarns.push(args.map((a) => String(a)).join(" "));
  let docCorrupt;
  try {
    checkProviderCredentials("openai", { cwd: workspace, projectRoot: workspace, env: isolatedEnv });
    docCorrupt = runDoctor({
      projectRoot: workspace,
      cwd: workspace,
      env: isolatedEnv,
      userExtensionsDir: path.join(sandbox, "empty-ext")
    });
  } finally {
    console.warn = origWarn;
  }

  assert.ok(
    capturedWarns.some((line) => line.includes(corruptAuthPath)),
    `expected corrupt JSON warning with path ${corruptAuthPath}, got: ${JSON.stringify(capturedWarns)}`
  );
  assert.equal(capturedWarns.join("\n").includes(secretSnippet), false);
  const corruptCredCheck = docCorrupt.checks.find((c) => c.id === "provider-credentials");
  assert.equal(corruptCredCheck?.warning, true);
  assert.ok(corruptCredCheck?.detail.includes(corruptAuthPath));
});

test("safeStorage 锁定条目防误报：checkProviderCredentials / detectCliProviderCredentials / runDoctor / formatters 真实报告锁定态", (t) => {
  const sandbox = makeTempDir(t, "equaxis-vault-lock-");
  const agentDir = path.join(sandbox, "agent");
  const workspace = path.join(sandbox, "workspace");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  fs.writeFileSync(
    path.join(agentDir, "auth.json"),
    JSON.stringify({
      deepseek: {
        type: "api_key",
        key: "${EQUAXIS_VAULT_KEY_DEEPSEEK_11223344}",
        storage: "equaxis-safe-storage",
        encryptedKey: "AQAAencryptedPayload"
      }
    }),
    "utf8"
  );

  const env = cleanProviderEnv({
    HOME: sandbox,
    USERPROFILE: sandbox,
    EQUAXIS_HOME: sandbox,
    EQUAXIS_AGENT_DIR: agentDir
  });

  // 1) checkProviderCredentials 与 detectCliProviderCredentials 不得对锁定条目误报 ok: true
  const checked = checkProviderCredentials("deepseek", { cwd: workspace, projectRoot: workspace, env });
  assert.equal(checked.ok, false);
  assert.equal(checked.locked, true);
  assert.equal(checked.reason, "desktop-vault-locked");
  assert.equal(checked.envVar, "EQUAXIS_VAULT_KEY_DEEPSEEK_11223344");

  const detectedLocked = detectCliProviderCredentials({
    defaultMain: { provider: "deepseek", model: "deepseek-chat" },
    cwd: workspace,
    projectRoot: workspace,
    env
  });
  assert.equal(detectedLocked.ok, false);
  assert.equal(detectedLocked.locked, true);
  assert.equal(detectedLocked.provider, "deepseek");

  // 2) 全量扫描时应跳过 locked 的 deepseek 并命中另一条可用凭据
  fs.writeFileSync(
    path.join(agentDir, "auth.json"),
    JSON.stringify({
      deepseek: {
        type: "api_key",
        key: "${EQUAXIS_VAULT_KEY_DEEPSEEK_11223344}",
        storage: "equaxis-safe-storage",
        encryptedKey: "AQAAencryptedPayload"
      },
      openai: { type: "api_key", key: "sk-plain-openai-key" }
    }),
    "utf8"
  );
  const detectedPlain = detectCliProviderCredentials({
    cwd: workspace,
    projectRoot: workspace,
    env
  });
  assert.deepEqual(detectedPlain, { ok: true, provider: "openai", source: "auth.json" });

  // 3) 恢复仅 locked auth.json + models.json 存在 magpie 时，runDoctor 与 formatter 均显式标出 safeStorage 锁定提示
  fs.writeFileSync(
    path.join(agentDir, "auth.json"),
    JSON.stringify({
      deepseek: {
        type: "api_key",
        key: "${EQUAXIS_VAULT_KEY_DEEPSEEK_11223344}",
        storage: "equaxis-safe-storage",
        encryptedKey: "AQAAencryptedPayload"
      }
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        magpie: { api: "openai-completions", baseUrl: "http://127.0.0.1:3425/v1", apiKey: "magpie-key", models: [{ id: "auto/ds" }] }
      }
    }),
    "utf8"
  );
  const doc = runDoctor({
    projectRoot: workspace,
    cwd: workspace,
    env,
    userExtensionsDir: path.join(sandbox, "empty-ext")
  });
  const docCred = doc.checks.find((c) => c.id === "provider-credentials");
  assert.equal(docCred?.warning, true);
  assert.match(docCred?.detail ?? "", /magpie \(models\.json\)/);
  assert.match(docCred?.detail ?? "", /deepseek locked by Desktop safeStorage/);

  // 4) 注入环境变量 DEEPSEEK_API_KEY 后恢复 ok: true
  const envUnlocked = checkProviderCredentials("deepseek", {
    cwd: workspace,
    projectRoot: workspace,
    env: { ...env, DEEPSEEK_API_KEY: "sk-env-deepseek" }
  });
  assert.deepEqual(envUnlocked, { ok: true, provider: "deepseek", source: "DEEPSEEK_API_KEY" });

  // 5) CLI formatter 展示 locked 状态，不得渲染 + ready 或 available
  const statusText = formatPrettyStatusReport({
    version: "1.5.0",
    profile: "full",
    profileSource: "config",
    doctor: doc,
    credCheck: checked
  });
  assert.match(statusText, /Desktop safeStorage/);
  assert.doesNotMatch(statusText, /available \(/);

  const modelListText = formatPrettyModelList({
    slots: [{ slot: "main", label: "Main", fallback: "none", configured: true, provider: "deepseek", model: "deepseek-chat", resolved: "deepseek/deepseek-chat" }],
    catalogSize: 1,
    agentDir,
    credsByProvider: new Map([["deepseek", checked]])
  });
  assert.match(modelListText, /locked \(Desktop safeStorage/);
  assert.doesNotMatch(modelListText, /ready \(/);
});

test("Wave2 CLI regressions: equaxis.mjs stays executable, versions list ignores flag payload, and -p is boolean", (t) => {
  const equaxisScript = path.join(repoRoot, "scripts", "equaxis.mjs");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(equaxisScript).mode & 0o777, 0o755);
  }
  const source = fs.readFileSync(equaxisScript, "utf8");
  assert.equal(/FLAGS_WITH_VALUE\s*=\s*new Set\([^)]*"-p"/.test(source), false, "-p must not be in FLAGS_WITH_VALUE");

  const ws = makeTempDir(t, "equaxis-cli-versions-");
  const env = { ...process.env, EQUAXIS_HOME: path.join(ws, "home") };
  const res = spawnSync(process.execPath, [equaxisScript, "versions", "list", "--json"], {
    cwd: ws,
    env,
    encoding: "utf8",
    windowsHide: true
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const parsed = JSON.parse(res.stdout);
  assert.ok(Array.isArray(parsed), `expected array from versions list --json, got: ${res.stdout}`);
});

test("AT-TUI-07 回归：--mode print / --mode=print 转换为 Pi 1.8.0 兼容 --print 且真实 CLI 子进程执行通过", async (t) => {
  // 1) translateEquaxisPromptArgs 覆盖全部模式转换与透传边界
  assert.deepEqual(
    translateEquaxisPromptArgs(["--no-banner", "--mode", "print", "--no-session", "-p", "hi"]),
    ["--print", "--no-session", "-p", "hi"]
  );
  assert.deepEqual(translateEquaxisPromptArgs(["--mode=print", "hello"]), ["--print", "hello"]);
  assert.deepEqual(
    translateEquaxisPromptArgs(["--mode", "PRINT", "--prompt", "hello"]),
    ["--print", "--", "hello"]
  );
  assert.deepEqual(translateEquaxisPromptArgs(["--mode", "json", "-p", "hi"]), ["--mode", "json", "-p", "hi"]);
  assert.deepEqual(translateEquaxisPromptArgs(["--mode=json", "-p", "hi"]), ["--mode", "json", "-p", "hi"]);
  assert.deepEqual(translateEquaxisPromptArgs(["--mode", "rpc"]), ["--mode", "rpc"]);
  assert.deepEqual(translateEquaxisPromptArgs(["--mode=rpc"]), ["--mode", "rpc"]);
  assert.deepEqual(translateEquaxisPromptArgs(["--mode", "interactive"]), []);
  assert.deepEqual(translateEquaxisPromptArgs(["--mode=interactive"]), []);
  assert.deepEqual(translateEquaxisPromptArgs(["--", "--mode", "print"]), ["--", "--mode", "print"]);
  assert.deepEqual(translateEquaxisPromptArgs(["--mode", "bogus"]), ["--mode", "bogus"]);

  // 2) 真实 Pi 1.8.0 CLI 子进程 + 本地回环 OpenAI 兼容 mock 服务端端到端验证 --mode print 与 --mode=print
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const chunk1 = {
        id: "chatcmpl-print-test",
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "mock-print-model",
        choices: [{ index: 0, delta: { role: "assistant", content: "PRINT_MODE_OK" }, finish_reason: null }]
      };
      const chunk2 = {
        id: "chatcmpl-print-test",
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "mock-print-model",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }
      };
      res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
      res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;

  const sandbox = makeTempDir(t, "equaxis-mode-print-");
  const isoHome = path.join(sandbox, "home");
  const agentDir = path.join(isoHome, ".equaxis", "agent");
  const ws = path.join(sandbox, "ws");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "local-mock": {
          api: "openai-completions",
          baseUrl: `http://127.0.0.1:${port}/v1`,
          apiKey: "local-mock-key",
          models: [{ id: "mock-print-model", name: "Mock Print Model" }]
        }
      }
    }),
    "utf8"
  );

  const env = cleanProviderEnv({
    HOME: isoHome,
    USERPROFILE: isoHome,
    EQUAXIS_HOME: isoHome,
    EQUAXIS_E2E_HOME: isoHome,
    EQUAXIS_AGENT_DIR: agentDir,
    PI_CODING_AGENT_DIR: agentDir,
    NO_COLOR: "1"
  });

  for (const modeArgs of [
    ["--mode", "print", "--no-session", "-p", "hi"],
    ["--mode=print", "--no-session", "hi"]
  ]) {
    const run = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          cliPath,
          "--no-banner",
          "--offline",
          "--profile",
          "raw",
          "--provider",
          "local-mock",
          "--model",
          "mock-print-model",
          ...modeArgs
        ],
        {
          cwd: ws,
          env,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true
        }
      );
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
        reject(new Error(`timed out running --mode print (${JSON.stringify(modeArgs)})`));
      }, 30_000);
      child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
      child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
      child.once("error", (err) => { clearTimeout(timer); reject(err); });
      child.once("close", (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
    });
    assert.equal(run.status, 0, `args=${JSON.stringify(modeArgs)} failed: stderr=${run.stderr}`);
    assert.doesNotMatch(run.stderr, /Invalid mode/i);
    assert.match(run.stdout, /PRINT_MODE_OK/);
  }
});
