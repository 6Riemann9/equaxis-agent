import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_GIT_EXCLUDE_RULES,
  defaultUserSkillsDir,
  ensureGitInfoExcludeRules,
  migrateLegacyPiAgentDirIfNeeded,
  projectSlugForRoot,
  resolveEquaxisAgentDir,
  resolveProjectCanonicalRoot,
  resolveProjectRuntimeDir
} from "#protocol/equaxis-paths";
import { fileURLToPath } from "node:url";
import { RISK, classifyToolCall } from "../src/policy.mjs";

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

  // 显式指定自定义目录时自动跳过（含同时传入 homeDir 时也必须尊重显式 agentDir 并跳过默认迁移）
  const skipped = migrateLegacyPiAgentDirIfNeeded({ env: { EQUAXIS_AGENT_DIR: path.join(base, "custom-agent") } });
  assert.equal(skipped.migrated, false);
  assert.equal(skipped.reason, "custom-agent-dir");

  const homeWithLegacy = path.join(base, "home-redirected");
  fs.mkdirSync(path.join(homeWithLegacy, ".pi", "agent"), { recursive: true });
  fs.writeFileSync(path.join(homeWithLegacy, ".pi", "agent", "settings.json"), '{"theme":"old"}', "utf8");
  const customEq = path.join(base, "eq-explicit-agent");
  const customPi = path.join(base, "pi-fallback-agent");
  const dualResolved = resolveEquaxisAgentDir(homeWithLegacy, {
    EQUAXIS_AGENT_DIR: customEq,
    PI_CODING_AGENT_DIR: customPi
  });
  assert.equal(path.resolve(dualResolved), path.resolve(customEq));
  const tildeResolved = resolveEquaxisAgentDir(homeWithLegacy, {
    EQUAXIS_AGENT_DIR: "~/tilde-eq-agent",
    PI_CODING_AGENT_DIR: "~/tilde-pi-agent"
  });
  assert.equal(path.resolve(tildeResolved), path.resolve(path.join(homeWithLegacy, "tilde-eq-agent")));

  const skippedWithHome = migrateLegacyPiAgentDirIfNeeded({
    homeDir: homeWithLegacy,
    env: { EQUAXIS_AGENT_DIR: customEq, PI_CODING_AGENT_DIR: customPi }
  });
  assert.equal(skippedWithHome.migrated, false);
  assert.equal(skippedWithHome.reason, "custom-agent-dir");
  assert.equal(path.resolve(skippedWithHome.targetDir), path.resolve(customEq));
  assert.equal(fs.existsSync(path.join(homeWithLegacy, ".equaxis", "agent", "settings.json")), false);
});

test("migrateLegacyPiAgentDirIfNeeded: 原子复制防半截残缺文件、skills 迁至 ~/.equaxis/skills 及 desktop-projects.json 无覆盖迁移", (t) => {
  const base = makeTmp(t, "equaxis-m20-migrate-");
  const homeDir = path.join(base, "home");
  const legacyAgent = path.join(homeDir, ".pi", "agent");
  const legacyRootSkills = path.join(homeDir, ".pi", "skills");
  const targetAgent = path.join(homeDir, ".equaxis", "agent");
  const targetSkills = defaultUserSkillsDir(homeDir, {});
  const targetProjects = path.join(homeDir, ".equaxis", "desktop-projects.json");

  fs.mkdirSync(path.join(legacyAgent, "skills", "from-agent"), { recursive: true });
  fs.mkdirSync(path.join(legacyAgent, "skills", "shared"), { recursive: true });
  fs.mkdirSync(path.join(legacyRootSkills, "from-root"), { recursive: true });
  fs.mkdirSync(path.join(legacyRootSkills, "shared"), { recursive: true });
  fs.writeFileSync(path.join(legacyAgent, "auth.json"), '{"openai":{"type":"api_key","key":"sk-atomic"}}', "utf8");
  fs.writeFileSync(path.join(legacyAgent, "skills", "from-agent", "SKILL.md"), "# from agent\n", "utf8");
  fs.writeFileSync(path.join(legacyAgent, "skills", "shared", "SKILL.md"), "# from agent shared\n", "utf8");
  fs.writeFileSync(path.join(legacyRootSkills, "from-root", "SKILL.md"), "# from root\n", "utf8");
  fs.writeFileSync(path.join(legacyRootSkills, "shared", "SKILL.md"), "# from root shared\n", "utf8");
  fs.writeFileSync(
    path.join(legacyAgent, "desktop-projects.json"),
    JSON.stringify({ version: 1, projects: [{ id: "p1", name: "Proj1", path: base }] }),
    "utf8"
  );

  // 目标 skills 已有同名文件时不得覆写
  fs.mkdirSync(path.join(targetSkills, "shared"), { recursive: true });
  fs.writeFileSync(path.join(targetSkills, "shared", "SKILL.md"), "# existing new\n", "utf8");

  // 1) 模拟写盘中途发生磁盘错误：目标文件不得留下半截残缺内容，且同目录 .tmp-* 临时文件必须被清理
  const origWriteSync = fs.writeSync;
  let injectedCrash = false;
  fs.writeSync = (...args) => {
    if (!injectedCrash) {
      injectedCrash = true;
      throw Object.assign(new Error("ENOSPC simulated write failure"), { code: "ENOSPC" });
    }
    return origWriteSync.apply(fs, args);
  };
  let failedRes;
  try {
    failedRes = migrateLegacyPiAgentDirIfNeeded({ homeDir, env: {} });
  } finally {
    fs.writeSync = origWriteSync;
  }
  assert.equal(failedRes.migrated, false);
  assert.equal(failedRes.reason, "error");
  assert.equal(fs.existsSync(path.join(targetAgent, "auth.json")), false, "中断不得留下半截目标文件");
  assert.equal(
    fs.readdirSync(targetAgent).some((name) => name.includes(".tmp-")),
    false,
    "中断异常后必须清理临时文件"
  );

  // 2) 重试后完整迁移：agent 文件、skills 到 ~/.equaxis/skills（no-clobber）与 desktop-projects.json 到 ~/.equaxis/desktop-projects.json
  const retryRes = migrateLegacyPiAgentDirIfNeeded({ homeDir, env: {} });
  assert.equal(retryRes.migrated, true);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(targetAgent, "auth.json"), "utf8")).openai.key,
    "sk-atomic"
  );
  assert.equal(fs.readFileSync(path.join(targetSkills, "from-agent", "SKILL.md"), "utf8"), "# from agent\n");
  assert.equal(fs.readFileSync(path.join(targetSkills, "from-root", "SKILL.md"), "utf8"), "# from root\n");
  assert.equal(fs.readFileSync(path.join(targetSkills, "shared", "SKILL.md"), "utf8"), "# existing new\n");
  assert.equal(
    JSON.parse(fs.readFileSync(targetProjects, "utf8")).projects[0].name,
    "Proj1"
  );

  // 3) 仅存在 ~/.equaxis/agent/desktop-projects.json 时也能无覆盖迁移到 ~/.equaxis/desktop-projects.json
  const eqOnlyHome = path.join(base, "eq-only-home");
  fs.mkdirSync(path.join(eqOnlyHome, ".equaxis", "agent"), { recursive: true });
  fs.writeFileSync(
    path.join(eqOnlyHome, ".equaxis", "agent", "desktop-projects.json"),
    JSON.stringify({ version: 1, projects: [{ id: "p2", name: "EqOnly", path: base }] }),
    "utf8"
  );
  const eqOnlyRes = migrateLegacyPiAgentDirIfNeeded({ homeDir: eqOnlyHome, env: {} });
  assert.equal(eqOnlyRes.migrated, true);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(eqOnlyHome, ".equaxis", "desktop-projects.json"), "utf8")).projects[0].name,
    "EqOnly"
  );
});

test("scripts/equaxis.mjs 优先 EQUAXIS_AGENT_DIR 并在迁移失败时向 stderr 输出含路径的脱敏警告", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const cliPath = path.join(repoRoot, "scripts", "equaxis.mjs");
  const base = makeTmp(t, "equaxis-cli-env-prio-");
  const eqAgentDir = path.join(base, "eq-agent");
  const piAgentDir = path.join(base, "pi-agent");
  const failHome = path.join(base, "fail-home");
  fs.mkdirSync(eqAgentDir, { recursive: true });
  fs.mkdirSync(piAgentDir, { recursive: true });
  fs.mkdirSync(path.join(failHome, ".pi", "agent", "sessions"), { recursive: true });
  fs.writeFileSync(path.join(failHome, ".pi", "agent", "sessions", "s1.jsonl"), "{}\n", "utf8");
  fs.mkdirSync(path.join(failHome, ".equaxis", "agent"), { recursive: true });
  // 同名文件阻塞 sessions 目录迁移，触发 reason === "error"
  fs.writeFileSync(path.join(failHome, ".equaxis", "agent", "sessions"), "blocker", "utf8");

  const prioRes = spawnSync(process.execPath, [cliPath, "status", "--json"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: base,
      USERPROFILE: base,
      EQUAXIS_HOME: base,
      EQUAXIS_AGENT_DIR: eqAgentDir,
      PI_CODING_AGENT_DIR: piAgentDir,
      NO_COLOR: "1"
    },
    encoding: "utf8",
    windowsHide: true
  });
  assert.equal(prioRes.status, 0, `status failed: ${prioRes.stderr}`);
  const statusJson = JSON.parse(prioRes.stdout);
  assert.equal(path.resolve(statusJson.agentDir), path.resolve(eqAgentDir));

  const errRes = spawnSync(process.execPath, [cliPath, "status", "--json"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: failHome,
      USERPROFILE: failHome,
      EQUAXIS_HOME: failHome,
      EQUAXIS_AGENT_DIR: "",
      PI_CODING_AGENT_DIR: "",
      NO_COLOR: "1"
    },
    encoding: "utf8",
    windowsHide: true
  });
  assert.equal(errRes.status, 0, `status with migration warn should still succeed: ${errRes.stderr}`);
  assert.match(errRes.stderr, /legacy agent dir migration failed/);
  assert.ok(errRes.stderr.includes(".pi"), "stderr warning must mention source path");
  assert.ok(errRes.stderr.includes(".equaxis"), "stderr warning must mention target path");
  // stdout 仍保持纯 JSON
  assert.doesNotThrow(() => JSON.parse(errRes.stdout));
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
  assert.equal(fs.realpathSync.native(wtExclude.excludePath), fs.realpathSync.native(excludeFile));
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
