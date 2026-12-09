import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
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
    skills: { rootDir: ".pi/skills" }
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
    fs.existsSync(path.join(root, ".pi", "skills", "reliability-tool-error", "SKILL.md")),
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
  assert.equal(fs.existsSync(path.join(root, ".pi", "skills", "deploy-check", "SKILL.md")), true);

  const blocked = await tools.get("skill_learn").execute("sl-2", {
    name: "deploy-check",
    description: "Check deploy steps",
    body: "Step 1: run checks.\nStep 2: unreviewed extra step."
  }, undefined, undefined, ctx);
  assert.equal(blocked.details.deployed, false);
  assert.equal(blocked.details.blocked, true);
  assert.equal(blocked.details.status, "needs_review");
  assert.doesNotMatch(
    fs.readFileSync(path.join(root, ".pi", "skills", "deploy-check", "SKILL.md"), "utf8"),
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
  const preseededDir = path.join(root, ".pi", "skills", "preseeded-cmd");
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
