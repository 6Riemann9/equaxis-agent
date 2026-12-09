import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

const extensionPath = path.join(process.cwd(), ".pi", "extensions", "companion.ts");
const source = fs.readFileSync(extensionPath, "utf8");

/**
 * The in-session extension is the surface a user actually meets. It fell
 * behind the CLI once (five M0 tools while M1–M14 landed), so the tool set
 * and the /companion subcommands are pinned here: adding a capability
 * without exposing it should be a deliberate choice, not an oversight.
 */

function toolNames() {
  return [...source.matchAll(/pi\.registerTool\(\{\s*\n\s*name: "([a-z_]+)"/g)].map((match) => match[1]);
}

test("m15 extension: exposes every companion capability, not just M0", () => {
  const names = new Set(toolNames());
  const required = [
    // M0 data plane
    "companion_create_teammate",
    "companion_list_teammates",
    "companion_submit_task",
    "companion_send_message",
    "companion_task_status",
    // M1–M14 capabilities
    "companion_logs",
    "companion_artifacts",
    "companion_routines",
    "companion_credentials",
    "companion_approvals",
    "companion_backends",
    "companion_template",
    // M19–M20 capabilities
    "companion_patch",
    "companion_revert",
    "companion_topology"
  ];
  const missing = required.filter((name) => !names.has(name));
  assert.deepEqual(missing, [], `missing tools: ${missing.join(", ")}`);
});

test("m15 extension: every tool has a description and a schema", () => {
  const blocks = source.split("pi.registerTool({").slice(1);
  assert.ok(blocks.length >= 15, `expected at least 15 tools, found ${blocks.length}`);
  for (const block of blocks) {
    const name = block.match(/name: "([a-z_]+)"/)?.[1] ?? "(unnamed)";
    assert.match(block, /description: "/, `${name} must describe itself`);
    assert.match(block, /parameters: Type\./, `${name} must declare parameters`);
    assert.match(block, /async execute\(/, `${name} must implement execute`);
  }
});

test("m15 extension: /companion covers the new subcommands", () => {
  const command = source.match(/pi\.registerCommand\("companion",[\s\S]*?\n  \}\);/)?.[0] ?? "";
  for (const subcommand of ["logs", "files", "patch", "revert", "topology", "budget", "routines", "creds", "approvals", "backends", "export", "reset"]) {
    assert.match(command, new RegExp(`case "${subcommand}"`), `/companion must handle ${subcommand}`);
  }
});

test("m15 extension: the high-risk approval path is a real human gate", () => {
  // The tool must not approve anything silently: decisions require an id and
  // land through the same decision file the harness polls.
  assert.match(source, /writeApprovalDecision\(root, traceDir, String\(params\.requestId\)/);
  assert.match(source, /if \(!params\.requestId\)/);
});

test("m15 extension: no capability is reachable only through the CLI worker", () => {
  // Sanity: the extension imports the same modules the CLI uses, rather than
  // re-implementing behaviour with different semantics.
  for (const module of [
    "companion-store.mjs",
    "companion-templates.mjs",
    "#sandbox/probe",
    "companion-artifacts.mjs",
    "approval-queue.mjs",
    "duration.mjs",
    "equaxis-config.mjs"
  ]) {
    assert.match(source, new RegExp(module.replace(".", "\\.")), `extension must reuse ${module}`);
  }
});

test("B-P0-3: companion_approvals 在无交互 UI 或用户拒绝确认时绝不落盘审批决策", async (t) => {
  const os = await import("node:os");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-comp-gate-"));
  const prevCwd = process.cwd();
  t.after(async () => {
    process.chdir(prevCwd);
    const { resetTelemetryHubs } = await import("../src/extension-runtime-services.mjs");
    await resetTelemetryHubs();
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(root, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(root, ".pi", "equaxis.json"), JSON.stringify({ schemaVersion: 1 }), "utf8");
  process.chdir(root);

  const { default: equaxisCompanion } = await import("../.pi/extensions/companion.ts");
  const tools = new Map();
  equaxisCompanion({
    registerTool(def) { tools.set(def.name, def); },
    registerCommand() {},
    on() {}
  });
  const approvalsTool = tools.get("companion_approvals");
  const decisionsDir = path.join(root, ".pi", "runtime", "approvals", "decisions");

  // 1) 无交互 UI（如无头队友/子代理）调用 approve 必须被拒且零决策文件落盘
  const noUiRes = await approvalsTool.execute("c1", { action: "approve", requestId: "req-p03" }, undefined, undefined, {
    cwd: root,
    hasUI: false
  });
  assert.equal(noUiRes.details.blocked, true);
  assert.equal(fs.existsSync(path.join(decisionsDir, "req-p03.json")), false);

  // 2) 有 UI 但用户在 confirm 弹窗拒绝时同样绝不写盘
  const declinedRes = await approvalsTool.execute("c2", { action: "approve", requestId: "req-p03" }, undefined, undefined, {
    cwd: root,
    hasUI: true,
    ui: { confirm: async () => false }
  });
  assert.equal(declinedRes.details.cancelled, true);
  assert.equal(fs.existsSync(path.join(decisionsDir, "req-p03.json")), false);
});
