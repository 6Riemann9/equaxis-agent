import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_GIT_EXCLUDE_RULES,
  ensureGitInfoExcludeRules,
  migrateLegacyPiAgentDirIfNeeded,
  projectSlugForRoot,
  resolveEquaxisAgentDir,
  resolveProjectCanonicalRoot,
  resolveProjectRuntimeDir
} from "#protocol/equaxis-paths";
import { RISK, classifyToolCall } from "../src/policy.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function makeTmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function initGitRepo(dir) {
  execFileSync("git", ["init"], { cwd: dir, windowsHide: true, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, windowsHide: true, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Equaxis Test"], { cwd: dir, windowsHide: true, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "README.md"), "# temp\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir, windowsHide: true, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, windowsHide: true, stdio: "ignore" });
}

test("fresh and legacy-only homes remain idempotent across startup", t => {
  const homeDir = makeTmp(t, "equaxis-fresh-");
  const migrate = () => migrateLegacyPiAgentDirIfNeeded({ homeDir, env: {} });
  const from = path.join(homeDir, ".pi", "agent");
  const to = path.join(homeDir, ".equaxis", "agent");
  for (let attempt = 0; attempt < 2; attempt++) assert.equal(migrate().reason, "no-legacy-dir");
  assert.equal(fs.existsSync(to), false);
  fs.mkdirSync(from, { recursive: true });
  fs.writeFileSync(path.join(from, "settings.json"), '{"theme":"dark"}');
  assert.equal(migrate().copiedFiles, 1);
  assert.equal(migrate().reason, "already-migrated");
  assert.equal(fs.readFileSync(path.join(to, "settings.json"), "utf8"), '{"theme":"dark"}');
  assert.equal(fs.readFileSync(path.join(from, "settings.json"), "utf8"), '{"theme":"dark"}');
});

test("partial migration retries missing files without overwriting new settings", t => {
  const homeDir = makeTmp(t, "equaxis-retry-");
  const migrate = () => migrateLegacyPiAgentDirIfNeeded({ homeDir, env: {} });
  const from = path.join(homeDir, ".pi", "agent");
  const to = path.join(homeDir, ".equaxis", "agent");
  const marker = path.join(to, ".equaxis-migrated.json");
  fs.mkdirSync(path.join(from, "sessions"), { recursive: true });
  fs.writeFileSync(path.join(from, "settings.json"), "{}");
  fs.writeFileSync(path.join(from, "sessions", "one.jsonl"), "one");
  fs.mkdirSync(to, { recursive: true });
  // A real filesystem conflict interrupts copying after settings.json.
  fs.writeFileSync(path.join(to, "sessions"), "blocked");
  assert.equal(migrate().reason, "error");
  assert.equal(fs.existsSync(marker), false);
  assert.equal(fs.readFileSync(path.join(to, "settings.json"), "utf8"), "{}");
  fs.writeFileSync(path.join(to, "settings.json"), '{"theme":"new"}');
  fs.renameSync(path.join(to, "sessions"), path.join(to, "sessions.bak"));
  fs.writeFileSync(marker, '{"version":');
  assert.equal(migrate().copiedFiles, 1);
  assert.equal(migrate().reason, "already-migrated");
  assert.equal(fs.readFileSync(path.join(to, "settings.json"), "utf8"), '{"theme":"new"}');
  assert.equal(fs.readFileSync(path.join(to, "sessions", "one.jsonl"), "utf8"), "one");
});

test("migrateLegacyPiAgentDirIfNeeded: 非破坏性、不覆盖新文件、幂等迁移 ~/.pi/agent -> ~/.equaxis/agent", (t) => {
  const base = makeTmp(t, "equaxis-migrate-agent-");
  const homeDir = path.join(base, "home");
  const legacyDir = path.join(homeDir, ".pi", "agent");
  const targetDir = path.join(homeDir, ".equaxis", "agent");

  fs.mkdirSync(path.join(legacyDir, "sessions", "--ws--"), { recursive: true });
  fs.mkdirSync(path.join(legacyDir, "skills", "demo"), { recursive: true });
  fs.writeFileSync(path.join(legacyDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "legacy-k" } }), "utf8");
  fs.writeFileSync(path.join(legacyDir, "models.json"), JSON.stringify({ providers: { custom: { baseUrl: "http://127.0.0.1:4000/v1", models: [] } } }), "utf8");
  fs.writeFileSync(path.join(legacyDir, "settings.json"), JSON.stringify({ defaultProvider: "old-prov" }), "utf8");
  fs.writeFileSync(path.join(legacyDir, "sessions", "--ws--", "s1.jsonl"), '{"type":"session"}\n', "utf8");
  fs.writeFileSync(path.join(legacyDir, "skills", "demo", "SKILL.md"), "# demo skill\n", "utf8");

  // 目标目录提前写入较新的 settings.json，迁移绝不可覆盖
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(targetDir, "settings.json"), JSON.stringify({ defaultProvider: "new-prov" }), "utf8");

  assert.equal(path.resolve(resolveEquaxisAgentDir(homeDir, {})), path.resolve(targetDir));

  const first = migrateLegacyPiAgentDirIfNeeded({ homeDir, env: {} });
  assert.equal(first.migrated, true);
  assert.ok(first.copiedFiles >= 4);

  // 新目录拥有迁移文件且保留已有较新配置
  assert.equal(JSON.parse(fs.readFileSync(path.join(targetDir, "auth.json"), "utf8")).anthropic.key, "legacy-k");
  assert.equal(JSON.parse(fs.readFileSync(path.join(targetDir, "settings.json"), "utf8")).defaultProvider, "new-prov");
  assert.equal(fs.readFileSync(path.join(targetDir, "sessions", "--ws--", "s1.jsonl"), "utf8"), '{"type":"session"}\n');
  assert.equal(fs.readFileSync(path.join(targetDir, "skills", "demo", "SKILL.md"), "utf8"), "# demo skill\n");
  assert.equal(fs.existsSync(path.join(targetDir, ".equaxis-migrated.json")), true);

  // 旧 ~/.pi/agent 源目录必须完好保留，绝不删除
  assert.equal(fs.existsSync(path.join(legacyDir, "auth.json")), true);
  assert.equal(fs.existsSync(path.join(legacyDir, "settings.json")), true);

  // 第二次调用严格幂等
  const second = migrateLegacyPiAgentDirIfNeeded({ homeDir, env: {} });
  assert.equal(second.migrated, false);
  assert.equal(second.reason, "already-migrated");

  // 显式指定自定义目录时自动跳过
  const skipped = migrateLegacyPiAgentDirIfNeeded({ env: { EQUAXIS_AGENT_DIR: path.join(base, "custom-agent") } });
  assert.equal(skipped.migrated, false);
  assert.equal(skipped.reason, "custom-agent-dir");
});

test("ensureGitInfoExcludeRules: 幂等写入 .git/info/exclude（含 linked worktree），零篡改 .gitignore，且遵守跳过边界", (t) => {
  const base = makeTmp(t, "equaxis-git-exclude-");
  const repoDir = path.join(base, "external-repo");
  const wtDir = path.join(base, "external-repo-wt");
  const nonGitDir = path.join(base, "plain-dir");
  const fakeOwnRoot = path.join(base, "fake-own-pkg");
  const nmCacheDir = path.join(repoDir, "node_modules", ".cache", "sandbox-ws");

  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(nonGitDir, { recursive: true });
  fs.mkdirSync(fakeOwnRoot, { recursive: true });
  fs.mkdirSync(nmCacheDir, { recursive: true });

  initGitRepo(repoDir);
  initGitRepo(fakeOwnRoot);
  fs.writeFileSync(path.join(repoDir, ".gitignore"), "dist/\n", "utf8");
  execFileSync("git", ["worktree", "add", "-b", "feat/exclude-check", wtDir], {
    cwd: repoDir,
    windowsHide: true,
    stdio: "ignore"
  });

  // 1) 普通 git 仓首次写入 + 重复幂等 + 保留 .gitignore
  const r1 = ensureGitInfoExcludeRules(repoDir, { ownPackageRoot: fakeOwnRoot });
  assert.equal(r1.updated, true);
  const excludeFile = path.join(repoDir, ".git", "info", "exclude");
  const content1 = fs.readFileSync(excludeFile, "utf8");
  for (const rule of DEFAULT_GIT_EXCLUDE_RULES) {
    assert.ok(content1.includes(rule), `exclude 必须包含 ${rule}`);
  }
  assert.equal(content1.match(/# >>> equaxis-managed >>>/g)?.length, 1);

  const r2 = ensureGitInfoExcludeRules(repoDir, { ownPackageRoot: fakeOwnRoot });
  assert.equal(r2.updated, false);
  assert.equal(fs.readFileSync(path.join(repoDir, ".git", "info", "exclude"), "utf8"), content1);
  assert.equal(fs.readFileSync(path.join(repoDir, ".gitignore"), "utf8"), "dist/\n");
  assert.equal(fs.existsSync(path.join(repoDir, ".pi")), false);

  // 2) linked worktree 同样解析到共享 commonDir/.git/info/exclude 且不损坏 .git 指针文件
  const wtExclude = ensureGitInfoExcludeRules(wtDir, { ownPackageRoot: fakeOwnRoot });
  assert.equal(path.resolve(wtExclude.excludePath), path.resolve(excludeFile));
  assert.equal(wtExclude.updated, false);
  assert.equal(wtExclude.reason, "already-up-to-date");
  assert.equal(fs.statSync(path.join(wtDir, ".git")).isFile(), true);

  // 3) 边界跳过：node_modules 内部沙箱、ownPackageRoot、全局 scratch-sessions 与非 git 目录均跳过
  assert.equal(ensureGitInfoExcludeRules(nmCacheDir, { ownPackageRoot: fakeOwnRoot }).reason, "not-git-repo");
  assert.equal(ensureGitInfoExcludeRules(fakeOwnRoot, { ownPackageRoot: fakeOwnRoot }).reason, "own-package-root");
  assert.equal(ensureGitInfoExcludeRules(nonGitDir, { ownPackageRoot: fakeOwnRoot }).reason, "not-git-repo");

  const homeScratch = path.join(base, "home", ".equaxis", "scratch-sessions", "s-1");
  fs.mkdirSync(homeScratch, { recursive: true });
  assert.equal(ensureGitInfoExcludeRules(homeScratch, { homeDir: path.join(base, "home") }).reason, "internal-equaxis-storage");

  // 4) node_modules 内部目录在分桶隔离下不得向上碰撞父 git 仓库根目录
  const nmWsA = path.join(repoDir, "node_modules", ".cache", "ws-a");
  const nmWsB = path.join(repoDir, "node_modules", ".cache", "ws-b");
  fs.mkdirSync(nmWsA, { recursive: true });
  fs.mkdirSync(nmWsB, { recursive: true });
  assert.notEqual(resolveProjectCanonicalRoot(nmWsA), resolveProjectCanonicalRoot(repoDir));
  assert.notEqual(projectSlugForRoot(resolveProjectCanonicalRoot(nmWsA)), projectSlugForRoot(resolveProjectCanonicalRoot(nmWsB)));
  assert.equal(fs.existsSync(path.join(repoDir, ".pi")), false);
  const rtDir = resolveProjectRuntimeDir(repoDir, { homeDir: path.join(base, "home"), defaultSubdir: "tasks" });
  assert.ok(rtDir.startsWith(path.join(base, "home", ".equaxis", "projects")));
  assert.equal(fs.existsSync(path.join(repoDir, ".pi")), false);
});

test("policy.mjs 严密拦截对 ~/.equaxis/agent/** 与 .equaxis/auth.json 的越权读写（同时放行显式 skills 读）", async (t) => {
  const base = makeTmp(t, "equaxis-policy-eq-");
  const prevEqAgent = process.env.EQUAXIS_AGENT_DIR;
  const fakeAgentDir = path.join(base, "isolated-home", ".equaxis", "agent");
  process.env.EQUAXIS_AGENT_DIR = fakeAgentDir;
  t.after(() => {
    if (prevEqAgent === undefined) delete process.env.EQUAXIS_AGENT_DIR;
    else process.env.EQUAXIS_AGENT_DIR = prevEqAgent;
  });

  const blockedCases = [
    ["read", { path: "~/.equaxis/agent/auth.json" }],
    ["write", { path: "~/.equaxis/agent/models.json", content: "{}" }],
    ["edit", { path: ".equaxis/auth.json", oldText: "a", newText: "b" }],
    ["bash", { command: "cat ~/.equaxis/agent/auth.json" }],
    ["bash", { command: 'python3 -c \'print(open("~/.equaxis/agent/auth.json").read())\'' }],
    ["powershell", { command: "Get-Content $env:EQUAXIS_AGENT_DIR/auth.json" }],
    ["read", { path: `${fakeAgentDir}/auth.json` }],
    ["bash", { command: "ls ~/.e*/auth.json" }]
  ];

  for (const [toolName, input] of blockedCases) {
    const verdict = classifyToolCall(toolName, input, {}, base);
    assert.equal(verdict.risk, RISK.BLOCKED, `应阻断 ${toolName}: ${JSON.stringify(input)}`);
  }

  // 显式读取 skill 文件保持允许
  const skillRead = classifyToolCall("read", { path: "~/.equaxis/agent/skills/demo/SKILL.md" }, {}, base);
  assert.notEqual(skillRead.risk, RISK.BLOCKED);
});

test("desktop WorkspaceAuthManager 激活外部 Git 仓时自动写 .git/info/exclude 且不破坏本仓或非 Git 目录", async (t) => {
  const base = makeTmp(t, "equaxis-ws-auth-");
  const extGit = path.join(base, "ext-project");
  fs.mkdirSync(extGit, { recursive: true });
  initGitRepo(extGit);

  const { withProtocolEsbuildOptions } = await import(
    pathToFileURL(path.join(REPO_ROOT, "desktop", "scripts", "protocol-alias.mjs")).href
  );
  const { build } = await import(
    pathToFileURL(path.join(REPO_ROOT, "desktop", "node_modules", "esbuild", "lib", "main.js")).href
  );
  const outFile = path.join(base, "ws-auth.mjs");
  await build(
    withProtocolEsbuildOptions(
      {
        entryPoints: [path.join(REPO_ROOT, "desktop", "src", "main", "desktop-runtime", "workspace-auth.ts")],
        outfile: outFile,
        bundle: true,
        platform: "node",
        format: "esm",
        packages: "external",
        logLevel: "silent"
      },
      REPO_ROOT
    )
  );
  const mod = await import(pathToFileURL(outFile).href);
  const mgr = new mod.WorkspaceAuthManager({
    defaultCwd: extGit,
    projectsFile: path.join(base, "projects.json"),
    scratchSessionsDir: path.join(base, "scratch"),
    repoRoot: REPO_ROOT
  });
  mgr.authorizeWorkspace(extGit, { initialWorkspace: true });
  const excludeText = fs.readFileSync(path.join(extGit, ".git", "info", "exclude"), "utf8");
  assert.ok(excludeText.includes(".equaxis/runtime/"));
  assert.equal(fs.existsSync(path.join(extGit, ".pi")), false);
  assert.equal(fs.existsSync(path.join(extGit, ".gitignore")), false);
});

test("sandbox.ts 工具子进程剥离内部 PI_* 环境变量并映射干净的 EQUAXIS_* 元数据", async (t) => {
  const { withIsolatedHome } = await import("./helpers/isolated-home.mjs");
  withIsolatedHome(t, "equaxis-sandbox-env-home-");
  const base = makeTmp(t, "equaxis-sandbox-env-");
  const ws = path.join(base, "ws");
  fs.mkdirSync(path.join(ws, ".equaxis"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, ".equaxis", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, sandbox: { enabled: false } }),
    "utf8"
  );

  const injected = {
    PI_CODING_AGENT: "true",
    PI_CODING_AGENT_DIR: path.join(base, ".equaxis", "agent"),
    PI_SESSION_FILE: path.join(base, ".equaxis", "agent", "sessions", "s1.jsonl"),
    PI_SESSION_ID: "sess-strip-test-1",
    PI_PROVIDER: "anthropic",
    PI_MODEL: "claude-sonnet",
    PI_REASONING_LEVEL: "high"
  };
  const saved = new Map();
  for (const [k, v] of Object.entries(injected)) {
    saved.set(k, process.env[k]);
    process.env[k] = v;
  }
  const prevPermMode = process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
  process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = "zen";
  const prevEqVars = ["EQUAXIS_AGENT_DIR", "EQUAXIS_SESSION_FILE", "EQUAXIS_SESSION_ID", "EQUAXIS_PROVIDER", "EQUAXIS_MODEL", "EQUAXIS_REASONING_LEVEL"].map(
    (k) => [k, process.env[k]]
  );
  for (const [k] of prevEqVars) delete process.env[k];

  t.after(async () => {
    if (prevPermMode === undefined) delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
    else process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = prevPermMode;
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const [k, v] of prevEqVars) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    const { resetTelemetryHubs } = await import("../src/extension-runtime-services.mjs");
    await resetTelemetryHubs();
  });

  const { default: sandboxExtension } = await import("../.pi/extensions/sandbox.ts");
  const tools = new Map();
  const handlers = new Map();
  sandboxExtension({
    registerTool(def) { tools.set(def.name, def); },
    registerCommand() {},
    on(ev, fn) {
      if (!handlers.has(ev)) handlers.set(ev, []);
      handlers.get(ev).push(fn);
    },
    events: { on() {}, emit() {} }
  });
  t.after(async () => {
    for (const h of handlers.get("session_shutdown") ?? []) {
      await h({});
    }
  });

  const bashTool = tools.get("bash");
  assert.ok(bashTool, "sandbox extension must register bash tool");
  const cmd = `"${process.execPath}" -e "console.log(JSON.stringify({pi: Object.keys(process.env).filter(k => k.startsWith('PI_')), sid: process.env.EQUAXIS_SESSION_ID, prov: process.env.EQUAXIS_PROVIDER, model: process.env.EQUAXIS_MODEL, agentDir: process.env.EQUAXIS_AGENT_DIR}))"`;
  const result = await bashTool.execute("tc-env-strip", { command: cmd }, undefined, undefined, {
    cwd: ws,
    hasUI: false,
    model: { provider: "anthropic", id: "claude-sonnet" },
    sessionManager: {
      getSessionId: () => "sess-strip-test-1",
      getSessionFile: () => injected.PI_SESSION_FILE
    }
  });
  const text = result.content.map((c) => c.text ?? "").join("\n");
  const jsonLine = text.split(/\r?\n/).find((line) => line.trim().startsWith("{"));
  assert.ok(jsonLine, `expected JSON output from bash tool, got: ${text}`);
  const parsed = JSON.parse(jsonLine);
  assert.deepEqual(parsed.pi, []);
  assert.equal(parsed.sid, "sess-strip-test-1");
  assert.equal(parsed.prov, "anthropic");
  assert.equal(parsed.model, "claude-sonnet");
  assert.equal(parsed.agentDir, injected.PI_CODING_AGENT_DIR);
  // 主进程 process.env 保持完整不受影响
  assert.equal(process.env.PI_SESSION_ID, "sess-strip-test-1");
});
