import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { resetTelemetryHubs } from "../src/extension-runtime-services.mjs";
import {
  EQUAXIS_IDENTITY_AND_CONTROLS,
  EQUAXIS_TOOL_CONTROL_LINES,
  buildEquaxisSystemPrompt,
  compactColdStartSkillsSection,
  resolvePromptToolNames,
  stripPiBranding,
  truncateAtWordBoundary
} from "../src/harness/system-prompt.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { buildSystemPrompt } = await import(
  pathToFileURL(
    path.join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "core", "system-prompt.js")
  ).href
);

function buildFixtureUpstreamPrompt({ includeCustomDocs = false } = {}) {
  const customDocs = includeCustomDocs ? "\n<docs>\nInternal design guide: keep changes reversible.\n</docs>" : "";
  return buildSystemPrompt({
    cwd: "/workspace/equaxis-demo",
    selectedTools: ["read", "bash"],
    toolSnippets: {
      read: "Read file contents",
      bash: "Execute commands"
    },
    appendSystemPrompt: includeCustomDocs ? customDocs.trim() : "",
    contextFiles: [{ path: "AGENTS.md", content: "Keep edits minimal." }]
  });
}

test("buildEquaxisSystemPrompt strips upstream Pi branding and keeps KV prefix byte-stable", () => {
  const upstreamPrompt = buildFixtureUpstreamPrompt({ includeCustomDocs: true });
  assert.match(upstreamPrompt, /(?:operating|running) inside pi/i);
  assert.match(upstreamPrompt, /Pi documentation \(/);
  assert.equal(
    stripPiBranding("You are an expert coding assistant operating inside pi, a coding agent harness."),
    "You are Equaxis, an expert coding assistant."
  );
  assert.equal(
    stripPiBranding("- You can inspect PI_* environment variables for current model and session details."),
    "- You can inspect EQUAXIS_* environment variables for current model and session details."
  );

  const first = buildEquaxisSystemPrompt(upstreamPrompt, { includeControls: true });
  const second = buildEquaxisSystemPrompt(upstreamPrompt, { includeControls: true });

  assert.equal(first, second, "system prompt transformation must remain byte-stable for KV cache hits");
  assert.ok(first.startsWith("You are Equaxis, an expert coding assistant."));
  assert.doesNotMatch(first, /\bpi\b/i);
  assert.ok(!first.includes("Pi documentation"));
  assert.ok(!first.includes("Reliability Harness"));

  // Preserve non-Pi prompt sections and custom <docs>
  assert.ok(first.includes("<tools>"));
  assert.ok(first.includes("<rules>"));
  assert.ok(first.includes("<project_context>"));
  assert.ok(first.includes("<cwd>\n/workspace/equaxis-demo\n</cwd>"));
  assert.ok(first.includes("<docs>\nInternal design guide: keep changes reversible.\n</docs>"));

  // Include Equaxis self-introduction guidance & controls
  assert.ok(first.includes("introduce yourself naturally and concisely as Equaxis"));
  assert.ok(first.includes("<equaxis_controls>"));
  assert.ok(first.includes("respond in the user's language"));
  assert.ok(first.includes("never claim a test, build, or command passed unless you actually executed it"));
  assert.ok(first.includes("never fabricate or guess file paths, symbols"));
  assert.ok(first.endsWith(EQUAXIS_IDENTITY_AND_CONTROLS));
});

test("buildEquaxisSystemPrompt with includeControls=false strips Pi branding without appending controls", () => {
  const upstreamPrompt = buildFixtureUpstreamPrompt();
  const sanitizedOnly = buildEquaxisSystemPrompt(upstreamPrompt, { includeControls: false });

  assert.ok(sanitizedOnly.startsWith("You are Equaxis, an expert coding assistant."));
  assert.doesNotMatch(sanitizedOnly, /\bpi\b/i);
  assert.ok(!sanitizedOnly.includes("<equaxis_controls>"));

  const customPrompt = "You are a specialized verifier.\n\n\nFollow project checks strictly.\n";
  assert.equal(stripPiBranding(customPrompt), customPrompt);
  assert.equal(buildEquaxisSystemPrompt(customPrompt, { includeControls: false }), customPrompt);
  assert.equal(buildEquaxisSystemPrompt("", { includeControls: true }), EQUAXIS_IDENTITY_AND_CONTROLS);
});

test("reliability-harness before_agent_start rewrites upstream Pi system prompt in normal and off modes", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sysprompt-it-"));
  const prevCwd = process.cwd();
  const prevHome = process.env.EQUAXIS_HOME;
  const prevDesktopMode = process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
  process.env.EQUAXIS_HOME = path.join(workspace, ".equaxis-home");
  delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;

  t.after(async () => {
    await resetTelemetryHubs();
    process.chdir(prevCwd);
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    if (prevDesktopMode === undefined) delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
    else process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = prevDesktopMode;
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  process.chdir(workspace);
  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "reliability-harness.ts")],
    workspace,
    path.join(workspace, ".pi", "agent")
  );

  const harness = loaded.extensions.find((ext) => path.basename(ext.path) === "reliability-harness.ts");
  assert.ok(harness, "reliability-harness.ts should load");
  loaded.runtime.appendEntry = () => {};

  const beforeStart = (harness.handlers.get("before_agent_start") ?? [])[0];
  const sessionStart = (harness.handlers.get("session_start") ?? [])[0];
  const modeCmd = harness.commands.get("equaxis-mode")?.handler;
  assert.ok(typeof beforeStart === "function");
  assert.ok(typeof sessionStart === "function");
  assert.ok(typeof modeCmd === "function");

  const makeCtx = () => ({
    cwd: workspace,
    hasUI: false,
    sessionManager: {
      getSessionId: () => "sysprompt-it-sess",
      getBranch: () => [],
      getEntries: () => []
    },
    ui: { setStatus() {}, notify() {} }
  });

  const ctx = makeCtx();
  await sessionStart({ type: "session_start", reason: "startup" }, ctx);

  const rawPrompt = buildFixtureUpstreamPrompt();
  const activeRes = await beforeStart(
    { type: "before_agent_start", messageType: "user", prompt: "你是谁", systemPrompt: rawPrompt },
    ctx
  );
  assert.ok(activeRes?.systemPrompt);
  assert.ok(activeRes.systemPrompt.startsWith("You are Equaxis, an expert coding assistant."));
  assert.doesNotMatch(activeRes.systemPrompt, /\bpi\b/i);
  assert.ok(!activeRes.systemPrompt.includes("Reliability Harness"));
  assert.ok(activeRes.systemPrompt.includes("<equaxis_controls>"));

  // Switch harness mode to off: still strips upstream Pi branding, omits controls block,
  // and returns undefined when custom systemPrompt already contains no Pi branding.
  await modeCmd("off", ctx);
  const offRes = await beforeStart(
    { type: "before_agent_start", messageType: "user", prompt: "hi", systemPrompt: rawPrompt },
    ctx
  );
  assert.ok(offRes?.systemPrompt);
  assert.ok(offRes.systemPrompt.startsWith("You are Equaxis, an expert coding assistant."));
  assert.doesNotMatch(offRes.systemPrompt, /\bpi\b/i);
  assert.ok(!offRes.systemPrompt.includes("<equaxis_controls>"));

  const cleanCustomRes = await beforeStart(
    { type: "before_agent_start", messageType: "user", prompt: "hi", systemPrompt: "You are a custom assistant." },
    ctx
  );
  assert.equal(cleanCustomRes, undefined);
});

test("BUG-016: tool_search and tool_schedule controls render strictly based on active/deferred tools", () => {
  const minimalPrompt = buildFixtureUpstreamPrompt();
  const minimalOut = buildEquaxisSystemPrompt(minimalPrompt, { includeControls: true });
  assert.equal(minimalOut.includes("tool_schedule"), false);
  assert.equal(minimalOut.includes("tool_search"), false);

  const searchOnlyPrompt = `${minimalPrompt.replace(
    "- bash: Execute commands",
    "- bash: Execute commands\n- tool_search: Discover deferred tools"
  )}\n<rules>\nSpecialty tools (swarm, lsp_query, skill_search) start deferred.\n</rules>`;
  const searchOnlyOut = buildEquaxisSystemPrompt(searchOnlyPrompt, { includeControls: true });
  assert.equal(searchOnlyOut.includes(EQUAXIS_TOOL_CONTROL_LINES.tool_search), true);
  assert.equal(searchOnlyOut.includes("tool_schedule"), false);
  assert.deepEqual([...resolvePromptToolNames(searchOnlyPrompt)].includes("tool_search"), true);

  const scheduledOut = buildEquaxisSystemPrompt(minimalPrompt, {
    includeControls: true,
    deferredTools: ["tool_schedule", "tool_search"]
  });
  assert.equal(scheduledOut.includes(EQUAXIS_TOOL_CONTROL_LINES.tool_search), true);
  assert.equal(scheduledOut.includes(EQUAXIS_TOOL_CONTROL_LINES.tool_schedule), true);
});

test("BUG-016: compactColdStartSkillsSection caps cold-start global skills while keeping prefix byte-stable", () => {
  const globalSkillBlocks = Array.from({ length: 29 }, (_, idx) => {
    const topic = idx === 17 ? "equaxis-demo edits minimal checklist" : `unrelated domain workflow ${idx}`;
    return [
      "  <skill>",
      `    <name>global-skill-${String(idx).padStart(2, "0")}</name>`,
      `    <description>Extensive verbose documentation for ${topic}: ${"detail ".repeat(55)}</description>`,
      `    <location>C:/Users/demo/.agents/skills/global-skill-${idx}/SKILL.md</location>`,
      "  </skill>"
    ].join("\n");
  }).join("\n");

  const projectSkillBlock = [
    "  <skill>",
    "    <name>repo-local-check</name>",
    "    <description>Workspace specific release checklist</description>",
    "    <location>/workspace/equaxis-demo/.pi/skills/repo-local-check/SKILL.md</location>",
    "  </skill>"
  ].join("\n");

  const upstream = [
    buildFixtureUpstreamPrompt(),
    "<skills>",
    "The following skills provide specialized instructions for specific tasks.",
    "<available_skills>",
    projectSkillBlock,
    globalSkillBlocks,
    "</available_skills>",
    "</skills>",
    "<cwd>\n/workspace/equaxis-demo\n</cwd>"
  ].join("\n\n");

  assert.ok(upstream.length > 14000);
  const first = buildEquaxisSystemPrompt(upstream, { includeControls: true });
  const second = buildEquaxisSystemPrompt(upstream, { includeControls: true });
  assert.equal(first, second, "budgeted prompt must remain byte-stable across calls");
  assert.ok(first.length < 7000, `expected compacted prompt < 7000 chars, got ${first.length}`);

  const prefixBeforeSkills = (text) => text.slice(0, text.indexOf("<skills>"));
  const sanitizedFull = stripPiBranding(upstream);
  assert.equal(prefixBeforeSkills(first), prefixBeforeSkills(sanitizedFull));

  assert.equal(first.includes("<name>repo-local-check</name>"), true, "project-local skill must be preserved");
  assert.equal(first.includes("<name>global-skill-17</name>"), true, "project_context relevant global skill should rank first");
  assert.match(first, /<omitted_global_skills count="\d+"/);

  const offPrompt = compactColdStartSkillsSection(upstream, { globalSkillsPolicy: "off" });
  assert.equal(offPrompt.includes("repo-local-check"), true);
  assert.equal(offPrompt.includes("global-skill-00"), false);

  const fullPrompt = compactColdStartSkillsSection(upstream, { globalSkillsPolicy: "full" });
  assert.equal(fullPrompt, upstream);
});

test("Issue #211: tool_search rules deduplicate inside <equaxis_controls> and skills truncate at word boundaries", () => {
  assert.equal(
    truncateAtWordBoundary("Review the changes since Standards specification debugging workflow", 36),
    "Review the changes since..."
  );
  assert.equal(truncateAtWordBoundary("Short text", 36), "Short text");

  const dupCatalogPrompt = `${buildFixtureUpstreamPrompt().replace(
    "- bash: Execute commands",
    "- bash: Execute commands\n- tool_search: Find deferred tools"
  )}\n<rules>\n- Deferred specialty tools (web_search, browser_action) start hidden; call tool_search to activate them before use.\n</rules>`;
  const out = buildEquaxisSystemPrompt(dupCatalogPrompt, { includeControls: true });
  assert.equal(out.includes(EQUAXIS_TOOL_CONTROL_LINES.tool_search), false);
  assert.equal(out.includes("</equaxis_controls>"), true);

  const skillSample = [
    "<skills>",
    "<available_skills>",
    ...Array.from({ length: 10 }, (_, idx) =>
      [
        "  <skill>",
        `    <name>skill-${idx}</name>`,
        "    <description>Review the changes since Standards debugging workflow across modules</description>",
        `    <location>C:/Users/demo/.agents/skills/skill-${idx}/SKILL.md</location>`,
        "  </skill>"
      ].join("\n")
    ),
    "</available_skills>",
    "</skills>"
  ].join("\n");
  const compacted = compactColdStartSkillsSection(skillSample, {
    cwd: "/workspace/other",
    maxGlobalSkills: 2,
    maxGlobalSkillsChars: 2000,
    maxGlobalSkillDescChars: 36
  });
  assert.doesNotMatch(compacted, /\bStand\.\.\./);
  assert.match(compacted, /<description>Review the changes since\.\.\.<\/description>/);
  // omitted_global_skills 必须完整保留被省略 Skill 名称列表并按字典序稳定排列
  const omittedLine = compacted.match(/<omitted_global_skills[^>]*>([\s\S]*?)<\/omitted_global_skills>/)?.[1] ?? "";
  for (let idx = 2; idx < 10; idx += 1) {
    assert.equal(omittedLine.includes(`skill-${idx}`), true, `omitted index should include skill-${idx}`);
  }
  assert.equal(omittedLine.includes("skill-0"), false);

  // maxContextTokens 联动冷启动全局 Skill 预算，且相同输入下字节级完全稳定
  const smallBudget = compactColdStartSkillsSection(skillSample, {
    cwd: "/workspace/other",
    maxContextTokens: 1200
  });
  const smallBudgetAgain = compactColdStartSkillsSection(skillSample, {
    cwd: "/workspace/other",
    maxContextTokens: 1200
  });
  assert.equal(smallBudget, smallBudgetAgain);
  assert.equal((smallBudget.match(/<skill>/g) ?? []).length, 4);

  const largeBudget = compactColdStartSkillsSection(skillSample, {
    cwd: "/workspace/other",
    maxContextTokens: 4200
  });
  assert.equal((largeBudget.match(/<skill>/g) ?? []).length, 10);
});
