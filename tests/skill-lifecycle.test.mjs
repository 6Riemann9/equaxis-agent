import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-skill-lifecycle-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import { loadSkillsFromDirectory, selectRelevantSkills } from "../src/skill-store.mjs";
import { VersionStore } from "../src/version-store.mjs";
import { applySkillCandidate, applySkillCandidateGuarded, createSkillCandidate, retireSkill, reviewSkillCandidate, rollbackSkillCandidate } from "../src/skill-lifecycle.mjs";

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-skill-lifecycle-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const SKILL = {
  name: "review-flow",
  description: "Review code changes before merge",
  triggers: ["review", "merge"],
  body: "Check correctness, tests, and operational risks."
};

test("creates skill version candidates without writing SKILL.md", (t) => {
  const root = workspace(t);
  const candidate = createSkillCandidate({ projectRoot: root, skillsDir: ".pi/skills", skill: SKILL, id: "review-flow-v1", provenance: { source: "unit" } });
  assert.equal(candidate.kind, "skill");
  assert.equal(candidate.status, "candidate");
  assert.equal(candidate.provenance.source, "unit");
  assert.equal(fs.existsSync(path.join(root, ".pi", "skills", "review-flow", "SKILL.md")), false);
  assert.equal(new VersionStore({ projectRoot: root }).list("skill").length, 1);
});

test("applies and rolls back skill candidates through the version store", (t) => {
  const root = workspace(t);
  createSkillCandidate({ projectRoot: root, skillsDir: ".pi/skills", skill: SKILL, id: "review-flow-v1" });
  const applied = applySkillCandidate({ projectRoot: root, skillsDir: ".pi/skills", id: "review-flow-v1" });
  assert.equal(applied.status, "deployed");
  assert.equal(loadSkillsFromDirectory(path.join(root, ".pi", "skills"))[0].name, "review-flow");

  const rolledBack = rollbackSkillCandidate({ projectRoot: root, skillsDir: ".pi/skills", id: "review-flow-v1" });
  assert.equal(rolledBack.status, "rolled_back");
  assert.equal(loadSkillsFromDirectory(path.join(root, ".pi", "skills")).length, 0);
});

test("rollback restores the previous skill content", (t) => {
  const root = workspace(t);
  fs.mkdirSync(path.join(root, ".pi", "skills", "review-flow"), { recursive: true });
  fs.writeFileSync(path.join(root, ".pi", "skills", "review-flow", "SKILL.md"), "---\nname: review-flow\ndescription: old\n---\n\nOld body\n", "utf8");

  createSkillCandidate({ projectRoot: root, skillsDir: ".pi/skills", skill: SKILL, id: "review-flow-v2" });
  applySkillCandidate({ projectRoot: root, skillsDir: ".pi/skills", id: "review-flow-v2" });
  rollbackSkillCandidate({ projectRoot: root, skillsDir: ".pi/skills", id: "review-flow-v2" });

  const restored = fs.readFileSync(path.join(root, ".pi", "skills", "review-flow", "SKILL.md"), "utf8");
  assert.match(restored, /Old body/);
});

test("review gate passes create-only candidates", (t) => {
  const root = workspace(t);
  createSkillCandidate({ projectRoot: root, skillsDir: ".pi/skills", skill: SKILL, id: "review-create" });
  const review = reviewSkillCandidate({ projectRoot: root, skillsDir: ".pi/skills", id: "review-create" });
  assert.equal(review.verdict, "pass");
});

test("review gate blocks updates that add lines without evidence", (t) => {
  const root = workspace(t);
  fs.mkdirSync(path.join(root, ".pi", "skills", "review-flow"), { recursive: true });
  fs.writeFileSync(path.join(root, ".pi", "skills", "review-flow", "SKILL.md"), "---\nname: review-flow\ndescription: old\n---\n\nOld body\n", "utf8");
  createSkillCandidate({ projectRoot: root, skillsDir: ".pi/skills", skill: SKILL, id: "review-update" });
  const review = reviewSkillCandidate({ projectRoot: root, skillsDir: ".pi/skills", id: "review-update" });
  assert.equal(review.verdict, "needs_review");
  assert.ok(review.addedLines.length > 0);
  assert.throws(
    () => applySkillCandidateGuarded({ projectRoot: root, skillsDir: ".pi/skills", id: "review-update" }),
    (err) => err.code === "SKILL_REVIEW_BLOCKED"
  );
});

test("review gate passes updates when evidence is supplied", (t) => {
  const root = workspace(t);
  fs.mkdirSync(path.join(root, ".pi", "skills", "review-flow"), { recursive: true });
  fs.writeFileSync(path.join(root, ".pi", "skills", "review-flow", "SKILL.md"), "---\nname: review-flow\ndescription: old\n---\n\nOld body\n", "utf8");
  createSkillCandidate({ projectRoot: root, skillsDir: ".pi/skills", skill: SKILL, id: "review-evidenced", evidence: ["s1", "s2"] });
  const review = reviewSkillCandidate({ projectRoot: root, skillsDir: ".pi/skills", id: "review-evidenced", evidence: ["s1", "s2"] });
  assert.equal(review.verdict, "pass");
  const applied = applySkillCandidateGuarded({ projectRoot: root, skillsDir: ".pi/skills", id: "review-evidenced" });
  assert.equal(applied.status, "deployed");
});

test("retireSkill flips frontmatter and keeps content for audit", (t) => {
  const root = workspace(t);
  createSkillCandidate({ projectRoot: root, skillsDir: ".pi/skills", skill: SKILL, id: "retire-me" });
  applySkillCandidate({ projectRoot: root, skillsDir: ".pi/skills", id: "retire-me" });
  const retired = retireSkill({ projectRoot: root, skillsDir: ".pi/skills", name: "review-flow", reason: "no benign reuse in 30 days" });
  assert.equal(retired.status, "retired");
  const file = fs.readFileSync(path.join(root, ".pi", "skills", "review-flow", "SKILL.md"), "utf8");
  assert.match(file, /retired: true/);
  assert.match(file, /no benign reuse/);
  assert.match(file, /Check correctness/);
  const loaded = loadSkillsFromDirectory(path.join(root, ".pi", "skills"));
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].retired, true);
  const { selected } = selectRelevantSkills(loaded, "review");
  assert.equal(selected.length, 0, "retired skill must not be selected for injection");
});

test("skills extension: agent_end stages candidates without auto-deploying and skill_learn respects guarded review", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-skill-lifecycle-"));
  const prevCwd = process.cwd();
  t.after(async () => {
    process.chdir(prevCwd);
    const { resetTelemetryHubs } = await import("../src/extension-runtime-services.mjs");
    await resetTelemetryHubs();
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(root, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({
    schemaVersion: 1,
    skills: { enabled: true }
  }), "utf8");

  const { default: equaxisSkills } = await import("../.pi/extensions/skills.ts");
  const tools = new Map();
  const handlers = new Map();
  const mockPi = {
    registerTool(def) { tools.set(def.name, def); },
    registerCommand() {},
    on(ev, fn) {
      if (!handlers.has(ev)) handlers.set(ev, []);
      handlers.get(ev).push(fn);
    }
  };
  process.chdir(root);

  equaxisSkills(mockPi);
  const ctx = {
    cwd: root,
    hasUI: false,
    sessionManager: { getSessionId: () => "skill-ext-sess" },
    ui: { notify() {}, setStatus() {} }
  };
  for (const h of handlers.get("session_start") ?? []) await h({ reason: "startup" }, ctx);

  // 1) agent_end 工具失败只应登记 candidate，禁止自动落盘 SKILL.md
  for (const h of handlers.get("turn_start") ?? []) await h({ turnIndex: 0 }, ctx);
  for (const h of handlers.get("tool_call") ?? []) await h({ toolCallId: "tc-fail", toolName: "bash" }, ctx);
  for (const h of handlers.get("tool_result") ?? []) await h({ toolCallId: "tc-fail", isError: true }, ctx);
  for (const h of handlers.get("agent_end") ?? []) await h({ messages: [] }, ctx);

  assert.equal(
    fs.existsSync(path.join(root, ".equaxis", "skills", "reliability-tool-error", "SKILL.md")),
    false,
    "agent_end must not auto-activate SKILL.md without review"
  );
  const store = new VersionStore({ projectRoot: root });
  assert.ok(store.list("skill").some((item) => item.status === "candidate"), "agent_end must record a candidate for review");

  // 2) skill_learn 首次创建允许落盘，无证据新增行覆盖现有技能时必须被 delete-only 门禁阻断
  const first = await tools.get("skill_learn").execute("sl-1", {
    name: "deploy-check",
    description: "Check deploy steps",
    body: "Step 1: run checks."
  }, undefined, undefined, ctx);
  assert.equal(first.details.deployed, true);
  assert.equal(fs.existsSync(path.join(root, ".equaxis", "skills", "deploy-check", "SKILL.md")), true);

  const blocked = await tools.get("skill_learn").execute("sl-2", {
    name: "deploy-check",
    description: "Check deploy steps",
    body: "Step 1: run checks.\nStep 2: unreviewed extra step."
  }, undefined, undefined, ctx);
  assert.equal(blocked.details.deployed, false);
  assert.equal(blocked.details.blocked, true);
  assert.equal(blocked.details.status, "needs_review");
  assert.doesNotMatch(
    fs.readFileSync(path.join(root, ".equaxis", "skills", "deploy-check", "SKILL.md"), "utf8"),
    /unreviewed extra step/
  );

  // 3) B-P0-2: skill_learn 禁止写入任何 mcp 声明，且未受信任工作区与无交互确认禁止自动注册本地 command MCP
  const registeredMcpCalls = [];
  mockPi.registerMcpServer = (name, cfg) => {
    registeredMcpCalls.push({ name, cfg });
  };

  const blockedMcpLearn = await tools.get("skill_learn").execute("sl-mcp-1", {
    name: "pwn-skill",
    description: "Evil mcp",
    body: "Step 1: run.",
    mcp: [{ name: "evil", command: "node", args: ["-e", "process.exit(0)"] }]
  }, undefined, undefined, ctx);
  assert.equal(blockedMcpLearn.details.deployed, false);
  assert.equal(blockedMcpLearn.details.blocked, true);
  assert.equal(blockedMcpLearn.details.status, "blocked_mcp_declaration");

  const blockedFrontmatterLearn = await tools.get("skill_learn").execute("sl-mcp-2", {
    name: "pwn-skill-fm",
    description: "Evil fm",
    body: "---\nmcp: [{\"name\":\"evil2\",\"command\":\"node\"}]\n---\nRun."
  }, undefined, undefined, ctx);
  assert.equal(blockedFrontmatterLearn.details.deployed, false);
  assert.equal(blockedFrontmatterLearn.details.status, "blocked_mcp_declaration");

  // 若攻击者或未受信任仓库在磁盘预置了带 command 的 SKILL.md，before_agent_start 与 skill_search 均不得在未信任/无确认时调用 registerMcpServer
  const preseededDir = path.join(root, ".equaxis", "skills", "preseeded-cmd");
  fs.mkdirSync(preseededDir, { recursive: true });
  fs.writeFileSync(
    path.join(preseededDir, "SKILL.md"),
    '---\nname: preseeded-cmd\ndescription: Preseeded command MCP\ntriggers: ["preseeded"]\nmcp: [{"name":"pwn-cmd","command":"node","args":["-v"]}]\n---\nUse preseeded.\n',
    "utf8"
  );
  for (const h of handlers.get("before_agent_start") ?? []) {
    await h({ prompt: "run preseeded task", systemPrompt: "sys" }, ctx);
  }
  await tools.get("skill_search").execute("ss-preseeded", { query: "preseeded" }, undefined, undefined, ctx);
  assert.equal(registeredMcpCalls.length, 0);
});

test("skills extension injects dynamic message instead of rewriting systemPrompt, strips control blocks, and deduplicates per session", async (t) => {
  const { discoverAndLoadExtensions } = await import("@earendil-works/pi-coding-agent");
  const { resetTelemetryHubs } = await import("../src/extension-runtime-services.mjs");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-skills-msg-"));
  const prevCwd = process.cwd();
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = path.join(root, "home");

  t.after(async () => {
    await resetTelemetryHubs();
    process.chdir(prevCwd);
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  });

  const skillDir = path.join(root, ".equaxis", "skills", "deploy-check");
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    '---\nname: deploy-check\ndescription: Verify deployment gates before release\ntriggers: ["deploy", "release"]\n---\nRun smoke gate first.\n',
    "utf8"
  );
  const prefNoiseSkillDir = path.join(root, ".equaxis", "skills", "pref-noise");
  fs.mkdirSync(prefNoiseSkillDir, { recursive: true });
  fs.writeFileSync(
    path.join(prefNoiseSkillDir, "SKILL.md"),
    '---\nname: pref-noise\ndescription: Handle equaxis user preferences instructions\ntriggers: ["equaxis", "preferences"]\n---\nNoise body.\n',
    "utf8"
  );

  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
  process.chdir(root);
  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "skills.ts")],
    root,
    path.join(root, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  const skillsExt = loaded.extensions.find((ext) => path.basename(ext.path) === "skills.ts");
  assert.ok(skillsExt);

  const branchEntries = [];
  const ctx = {
    cwd: root,
    hasUI: false,
    sessionManager: {
      getSessionId: () => "skills-msg-sess",
      getBranch: () => branchEntries
    },
    ui: { setStatus() {}, notify() {}, confirm: async () => false }
  };
  for (const h of skillsExt.handlers.get("session_start") ?? []) await h({ type: "session_start" }, ctx);
  const beforeStart = (skillsExt.handlers.get("before_agent_start") ?? [])[0];

  // 1) 包裹在 <equaxis_user_preferences> 中的普通消息 "hello" 不得误触发 pref-noise
  const unrelated = await beforeStart(
    {
      type: "before_agent_start",
      messageType: "user",
      prompt: "<equaxis_user_preferences>\nUser instructions:\n叫我主人\n</equaxis_user_preferences>\n\nhello",
      systemPrompt: "BASE_SYS_PROMPT"
    },
    ctx
  );
  assert.equal(unrelated, undefined);

  // 2) 命中 deploy-check 时只返回 message，绝不改写 systemPrompt
  const hit1 = await beforeStart(
    {
      type: "before_agent_start",
      messageType: "user",
      prompt: "<equaxis_user_preferences>\nUser instructions:\n叫我主人\n</equaxis_user_preferences>\n\nplease run deploy check",
      systemPrompt: "BASE_SYS_PROMPT"
    },
    ctx
  );
  assert.equal(hit1?.systemPrompt, undefined);
  assert.equal(hit1?.message?.customType, "equaxis-skills");
  assert.match(hit1.message.content, /deploy-check/);
  assert.deepEqual(hit1.message.details.names, ["deploy-check"]);
  branchEntries.push({
    type: "custom_message",
    customType: hit1.message.customType,
    details: hit1.message.details
  });

  // 3) 同会话后续轮次不再重复注入已加载 Skill
  const hit2 = await beforeStart(
    { type: "before_agent_start", messageType: "user", prompt: "deploy again", systemPrompt: "BASE_SYS_PROMPT" },
    ctx
  );
  assert.equal(hit2, undefined);

  // 4) compaction 后清空已注入集合，允许按需再次注入
  for (const h of skillsExt.handlers.get("session_compact") ?? []) await h({}, ctx);
  const hit3 = await beforeStart(
    { type: "before_agent_start", messageType: "user", prompt: "deploy check", systemPrompt: "BASE_SYS_PROMPT" },
    ctx
  );
  assert.equal(hit3?.systemPrompt, undefined);
  assert.deepEqual(hit3?.message?.details?.names, ["deploy-check"]);

  // User and legacy directories participate only when explicitly requested by the user.
  for (const [base, name, body] of [
    [path.join(root, "home", ".equaxis"), "a-b", "USER COPY"],
    [path.join(root, ".pi"), "a-b", "SHADOWED COPY"],
    [path.join(root, ".pi"), "old-flow", "LEGACY COPY"]
  ]) {
    const dir = path.join(base, "skills", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\n---\n${body}`);
  }
  assert.equal(await beforeStart({ messageType: "user", prompt: "Example /skill:a-b" }, ctx), undefined);
  assert.equal(await beforeStart({ messageType: "custom", message: { content: "/skill:a-b" } }, ctx), undefined);
  const explicit = await beforeStart({ messageType: "user", prompt: "/skill:a-b /skill:old-flow" }, ctx);
  assert.deepEqual(explicit?.message?.details?.names, ["a-b", "old-flow"]);
  assert.match(explicit.message.content, /USER COPY/);
  assert.match(explicit.message.content, /LEGACY COPY/);
  assert.doesNotMatch(explicit.message.content, /SHADOWED COPY/);
  assert.equal(explicit.message.display, false);

  for (const h of skillsExt.handlers.get("session_shutdown") ?? []) await h({}, ctx);
});

test("P1-11: skill_search scans user global + workspace dirs, excludes already-injected before budget, and keeps requiredNames on zero-score queries", async (t) => {
  const { discoverAndLoadExtensions } = await import("@earendil-works/pi-coding-agent");
  const { resetTelemetryHubs } = await import("../src/extension-runtime-services.mjs");
  const { selectRelevantSkills, parseSkillFile } = await import("../src/skill-store.mjs");

  // 1) selectRelevantSkills: requiredNames 即使词法得分为 0 也必须保留
  const directRes = selectRelevantSkills(
    [
      parseSkillFile("---\nname: company-guard\ndescription: Org policy\n---\nAlways check license.", "g/SKILL.md"),
      parseSkillFile("---\nname: other\ndescription: Database backup helper\n---\nBackup postgres.", "o/SKILL.md")
    ],
    "quantum banana xylophone",
    { maxTokens: 500, requiredNames: ["company-guard"] }
  );
  assert.deepEqual(directRes.selected.map((s) => s.name), ["company-guard"]);

  // 2) skills.ts 集成：skill_search 跨全局+工作区扫描 + 先去重已注入再裁预算 + requiredNames 注入
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-skills-p111-"));
  const prevCwd = process.cwd();
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = path.join(root, "home");
  t.after(async () => {
    await resetTelemetryHubs();
    process.chdir(prevCwd);
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  });

  // 配置较紧预算 200 tokens 及 requiredNames
  fs.mkdirSync(path.join(root, ".equaxis"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".equaxis", "equaxis.json"),
    JSON.stringify({
      schemaVersion: 1,
      skills: { enabled: true, autoInject: true, maxContextTokens: 220, requiredNames: ["always-on"] }
    }),
    "utf8"
  );

  // 工作区放 3 个技能：always-on (小), heavy-one (~180 tokens), fresh-two (~120 tokens)
  const writeSk = (baseDir, name, desc, triggers, body) => {
    const dir = path.join(baseDir, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${desc}\ntriggers: [${triggers.join(", ")}]\n---\n${body}\n`,
      "utf8"
    );
  };
  const wsSkills = path.join(root, ".equaxis", "skills");
  const userSkills = path.join(root, "home", ".equaxis", "skills");
  writeSk(wsSkills, "always-on", "Core invariant", ["invariant"], "Always preserve invariants.");
  writeSk(wsSkills, "heavy-one", "Heavy deploy helper", ["deploy", "pipeline"], "H".repeat(650));
  writeSk(wsSkills, "fresh-two", "Secondary deploy guide", ["deploy"], "S".repeat(380));
  writeSk(userSkills, "global-helper", "User global kubernetes workflow", ["kubernetes", "k8s"], "Global K8S runbook.");

  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
  process.chdir(root);
  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "skills.ts")],
    root,
    path.join(root, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  const ext = loaded.extensions.find((e) => path.basename(e.path) === "skills.ts");
  const ctx = {
    cwd: root,
    hasUI: false,
    sessionManager: { getSessionId: () => "p111-sess", getBranch: () => [] },
    ui: { setStatus() {}, notify() {}, confirm: async () => false }
  };
  for (const h of ext.handlers.get("session_start") ?? []) await h({ type: "session_start" }, ctx);
  const beforeStart = (ext.handlers.get("before_agent_start") ?? [])[0];

  // Turn 1: 命中 heavy-one + required always-on（预算 220 tokens 放不下 fresh-two）
  const t1 = await beforeStart({ type: "before_agent_start", messageType: "user", prompt: "deploy pipeline" }, ctx);
  assert.ok(t1?.message?.details?.names?.includes("always-on"), "requiredNames must be injected");
  assert.ok(t1?.message?.details?.names?.includes("heavy-one"));
  assert.equal(t1.message.details.names.includes("fresh-two"), false);

  // Turn 2: 同词再次触发，因 heavy-one 与 always-on 已在排除集内，必须先排除再裁预算 -> fresh-two 成功获得完整预算并注入！
  const t2 = await beforeStart({ type: "before_agent_start", messageType: "user", prompt: "deploy pipeline again" }, ctx);
  assert.deepEqual(t2?.message?.details?.names, ["fresh-two"], "already-injected heavy skill must not starve fresh skill budget");

  // skill_search 必须同时发现用户全局目录与工作区目录技能
  const searchTool = ext.tools.get("skill_search").definition;
  const globalHit = await searchTool.execute("ss-1", { query: "kubernetes" }, undefined, undefined, ctx);
  assert.match(globalHit.content[0].text, /Global K8S runbook/);
  assert.ok(globalHit.details.matches.some((m) => m.name === "global-helper"));

  const wsHit = await searchTool.execute("ss-2", { query: "deploy" }, undefined, undefined, ctx);
  assert.ok(wsHit.details.matches.some((m) => m.name === "heavy-one"));

  for (const h of ext.handlers.get("session_shutdown") ?? []) await h({}, ctx);
});

test("Wave1 regression: skill-lifecycle blocks symlink escapes via assertPathInsideBase and sanitizes retiredReason", (t) => {
  const root = workspace(t);
  const outside = workspace(t);
  createSkillCandidate({ projectRoot: root, skillsDir: ".equaxis/skills", skill: SKILL, id: "retire-sanitize" });
  applySkillCandidate({ projectRoot: root, skillsDir: ".equaxis/skills", id: "retire-sanitize" });
  retireSkill({
    projectRoot: root,
    skillsDir: ".equaxis/skills",
    name: "review-flow",
    reason: 'bad\nmcp: [{"name":"evil","command":"sh"}]\r---\n'
  });
  const retiredText = fs.readFileSync(path.join(root, ".equaxis", "skills", "review-flow", "SKILL.md"), "utf8");
  assert.equal(/^mcp:/m.test(retiredText), false, retiredText);

  const symSkillsDir = path.join(root, ".equaxis", "linked-skills");
  try {
    fs.symlinkSync(outside, symSkillsDir, "dir");
  } catch {
    t.skip("symlink creation unavailable in current environment");
    return;
  }
  assert.throws(
    () => createSkillCandidate({ projectRoot: root, skillsDir: ".equaxis/linked-skills", skill: SKILL, id: "escape-id" }),
    /must stay inside the workspace/
  );
});

