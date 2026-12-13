import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { desktopRoot, loadMainModule, loadRendererLibModule, loadSharedModule } from "./load-main.mjs";

const { isDesktopPoint, mascotBounds, speechBounds } = await loadMainModule("mascot-bounds");
const { MascotSpeech } = await loadMainModule("mascot-speech");
const { readDesktopSettings, updateDesktopSettings } = await loadMainModule("desktop-settings");
const { MASCOT_ACTIONS, MASCOT_FACES, mascotSource, supportsPose } = await loadSharedModule("mascot");
const { sessionGesture, completedReply, activityRemark, finishRemark } = await loadRendererLibModule("mascot-activity");

test("mascot settings survive reopening and reject invalid or incompatible outfits and poses", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-mascot-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "settings.json");
  fs.writeFileSync(file, '{"appearance":{"motion":"reduced"}}');
  const initial = readDesktopSettings(file);
  assert.deepEqual(initial.mascot, { enabled: true, animated: true, size: "medium", pose: "auto", outfit: "jade", chatter: "normal" });
  updateDesktopSettings({ mascot: { enabled: false, animated: false, pose: "think", chatter: "important" } }, file);
  updateDesktopSettings({ mascot: { size: "small", outfit: "../../", enabled: "no", chatter: "invalid" } }, file);
  assert.deepEqual(readDesktopSettings(file).mascot, {
    enabled: false, animated: false, size: "small", pose: "think", outfit: "jade", chatter: "important"
  });
  updateDesktopSettings({ mascot: { outfit: "office" } }, file);
  assert.equal(readDesktopSettings(file).mascot.pose, "auto");
  assert.equal(readDesktopSettings(file).appearance.motion, "reduced");
});

test("each supported gesture ships an animated webp and a still frame for reduced motion", () => {
  for (const outfit of ["jade", "office"]) {
    for (const pose of [...MASCOT_ACTIONS, ...MASCOT_FACES]) {
      const supported = outfit === "jade" || MASCOT_ACTIONS.includes(pose);
      assert.equal(supportsPose(outfit, pose), supported);
      if (!supported) continue;
      for (const animated of [false, true]) {
        const file = path.join(desktopRoot, "public", mascotSource(outfit, pose, animated));
        const bytes = fs.readFileSync(file);
        assert.equal(bytes.toString("ascii", 8, 12), "WEBP", file);
        assert.equal(bytes.includes(Buffer.from("ANIM")), animated, file);
      }
    }
  }
});

test("the mascot stays inside the work area, even on a secondary display with negative coordinates", () => {
  const work = { x: -1920, y: -240, width: 1920, height: 1040 };
  assert.deepEqual(mascotBounds(work, 208), { x: -240, y: 568, width: 208, height: 208 });
  assert.deepEqual(mascotBounds(work, 208, { x: -3400, y: 880 }), { x: -1920, y: 592, width: 208, height: 208 });
  assert.deepEqual(mascotBounds(work, 208, { x: -712, y: 32 }), { x: -712, y: 32, width: 208, height: 208 });
  assert.ok(isDesktopPoint({ x: -4000, y: 0 }));
  for (const invalid of [null, {}, { x: 1e12, y: 3 }, { x: "0", y: 2 }, { x: Infinity, y: 0 }]) {
    assert.equal(isDesktopPoint(invalid), false);
  }
});

const state = { messages: [], running: false, stopping: false, awaitingApproval: false };
const user = { role: "user", text: "hello" };
const reply = { role: "assistant", text: "done" };

test("chatter debounces tools, limits progress tips and lets approvals interrupt immediately", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const speech = new MascotSpeech(() => {});
  const active = () => speech.bubble("zh")?.kind;
  const tick = (ms) => t.mock.timers.tick(ms);
  speech.configure("normal");
  speech.say("read");
  tick(250);
  speech.say("edit");
  tick(500);
  assert.equal(active(), undefined);
  tick(100);
  assert.equal(active(), "edit");
  tick(5200);
  assert.equal(active(), undefined);
  speech.say("test");
  tick(18799);
  assert.equal(active(), undefined);
  tick(1);
  assert.equal(active(), "test");
  speech.say("approval");
  assert.equal(active(), "approval");
  speech.say(null);
  assert.equal(active(), undefined);
  speech.configure("important");
  speech.say("read");
  tick(30000);
  assert.equal(active(), undefined);
  speech.say("review");
  assert.equal(active(), "review");
  speech.configure("chatty");
  speech.say("test");
  tick(600);
  assert.equal(active(), "test");
  speech.say("command");
  tick(8000);
  assert.equal(active(), "command");
  speech.configure("off");
  speech.say("approval");
  tick(30000);
  assert.equal(active(), undefined);
});

test("bubbles reserve space on the free side without moving or resizing the figure", () => {
  const work = { x: -1920, y: -240, width: 1920, height: 1040 };
  const original = mascotBounds(work, 208);
  const above = speechBounds(work, original);
  assert.equal(above.side, "above");
  assert.equal(above.rect.y + above.rect.height, original.y + original.height);
  assert.equal(above.rect.width, 208);
  const top = { ...original, y: -238 };
  const below = speechBounds(work, top);
  assert.equal(below.side, "below");
  assert.equal(below.rect.y, top.y);
  assert.equal(speechBounds({ ...top, height: 209 }, top).side, null);
});

test("remarks describe only active work and never expose arguments or stale commands", () => {
  const running = { ...state, running: true };
  const tool = (name, argsSummary, extra = {}) => ({ ...reply, tools: [{ name, argsSummary, status: "running", ...extra }] });
  const cue = (...messages) => activityRemark({ ...running, messages });
  assert.equal(activityRemark(state), null);
  assert.equal(cue(user, tool("edit", "private.ts")), "edit");
  assert.equal(cue(user, tool("bash", "npm run test:unit -- private.ts")), "test");
  assert.equal(cue(user, tool("bash", "cargo build")), "build");
  assert.equal(cue(user, tool("bash", "cat test.txt")), "command");
  assert.equal(cue(tool("edit", "private.ts"), user), "working");
  assert.equal(cue(user, tool("bash", "npm test", { approval: { status: "pending" } })), "approval");
  assert.equal(activityRemark({ ...running, awaitingApproval: true, stopping: true }), null);
  assert.equal(finishRemark({ ...state, messages: [user, reply] }), "done");
  assert.equal(finishRemark({ ...state, messages: [user, tool("bash", "npm test", { status: "error" })] }), "issue");
  assert.equal(finishRemark({ ...state, messages: [user, tool("bash", "npm test", { status: "error", approval: { decision: "deny" } })] }), null);
  assert.equal(finishRemark({ ...state, messages: [user, { ...reply, aborted: true }] }), null);
});

test("mascot follows only the current turn, with stopping and pending decisions taking priority", () => {
  const running = { ...state, messages: [user], running: true };
  assert.equal(sessionGesture(state), "wave");
  assert.equal(sessionGesture(running), "read");
  assert.equal(sessionGesture({ ...running, messages: [user, { ...reply, streaming: true }] }), "type");
  const tool = { ...reply, tools: [{ status: "running" }] };
  assert.equal(sessionGesture({ ...running, messages: [user, tool] }), "type");
  assert.equal(sessionGesture({ ...running, messages: [tool, user] }), "read");
  assert.equal(sessionGesture({ ...running, awaitingApproval: true }), "offer");
  assert.equal(sessionGesture({ ...running, awaitingApproval: true, stopping: true }), "rest");
  assert.equal(sessionGesture({ ...state, messages: [user, { ...reply, planPending: true }] }), "offer");
  assert.equal(sessionGesture({ ...state, messages: [user, reply] }), "rest");
});

test("cheering requires a completed reply without cancelled, failed or denied work", () => {
  const done = { ...state, messages: [user, reply] };
  assert.ok(completedReply(done));
  assert.equal(completedReply({ ...done, running: true }), false);
  for (const patch of [
    { aborted: true }, { streaming: true }, { planPending: true }, { text: "  " },
    { tools: [{ status: "error" }] }, { tools: [{ status: "done", approval: { decision: "deny" } }] },
    { tools: [{ status: "done", execution: { exitCode: 1 } }] }
  ]) {
    assert.equal(completedReply({ ...state, messages: [user, { ...reply, ...patch }] }), false);
  }
});
