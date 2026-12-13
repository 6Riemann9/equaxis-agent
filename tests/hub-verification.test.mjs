import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createDefaultPiRpcSessionBackend } from "../src/hub-daemon/pi-rpc-backend.mjs";

// Exercise Hub's newline-delimited Pi RPC stream without launching a model or a terminal.
async function openStream(t) {
  const events = [];
  let child;
  const send = event => child.stdout.write(JSON.stringify(event) + "\n");
  const backend = createDefaultPiRpcSessionBackend({
    spawnImpl() {
      child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null, signalCode: null
      });
      child.stdin.on("data", chunk => {
        const { type, id } = JSON.parse(String(chunk));
        send({ type: "response", id, command: type, success: true, data: {} });
      });
      return child;
    }
  });
  t.after(() => backend.stop());
  backend.onEvent(event => events.push(event));
  await backend.start({ sessionId: "first" });
  return { send, events, backend };
}

const timestamp = "2026-12-12T02:03:04.000Z";
const check = { file: "/tmp/private-case.txt", command: "execute-private-case" };
const proposal = {
  type: "entry_appended",
  entry: {
    type: "custom_message", id: "proposal", timestamp, customType: "equaxis-double-blind",
    display: false, content: "BEGIN UNTRUSTED TEST\nprivate-case source\nEND UNTRUSTED TEST",
    details: { check, reviews: [{ role: "critic", provider: "local", model: "chosen" }] }
  }
};

test("Hub waits for the double-blind receipt and suppresses only the locked tools", async t => {
  const { send, events } = await openStream(t);
  send(proposal);
  send({ type: "agent_end" });
  assert.equal(events.some(e => e.type === "verification"), false);

  send({ type: "tool_execution_start", toolCallId: "w", toolName: "write",
    args: { path: check.file, content: "private-case source" } });
  send({ type: "tool_execution_start", toolCallId: "b", toolName: "bash", args: { command: check.command } });
  send({ type: "tool_execution_start", toolCallId: "other", toolName: "bash", args: { command: "pwd" } });
  send({ type: "tool_execution_update", toolCallId: "other", partialResult: "ordinary" });
  send({ type: "tool_execution_end", toolCallId: "other", result: "normal output" });

  for (const toolCallId of ["w", "b"]) {
    send({ type: "tool_execution_update", toolCallId, partialResult: "private-case running" });
    send({ type: "tool_execution_end", toolCallId, durationMs: 42, result: {
      output: "private-case output",
      details: { diff: "+private-case", equaxisExecution: { effectiveTier: "container" } }
    } });
    const { tool } = events.find(e => e.type === "tool_start" && e.tool.id === toolCallId);
    assert.equal(tool.argsSummary, "test-catalog");
    assert.ok(!("filePath" in tool || "diffAdded" in tool));
    const end = events.find(e => e.type === "tool_end" && e.toolId === toolCallId);
    assert.equal(end.output, "");
    assert.equal(end.status, "done");
    assert.equal(end.durationMs, 42);
    assert.ok(!("execution" in end || "diffAdded" in end || "diffRemoved" in end));
  }
  assert.deepEqual(events.filter(e => e.type === "tool_update").map(e => e.output), ["ordinary"]);
  assert.equal(events.find(e => e.type === "tool_end" && e.toolId === "other").output, "normal output");
  const sha256 = "a".repeat(64);
  send({ type: "entry_appended", entry: {
    type: "custom_message", customType: "equaxis-double-blind-passed", display: true, timestamp,
    id: "receipt", content: "双盲检查通过。", details: { sha256, verdict: "pass", issues: [] }
  } });
  send({ type: "agent_settled" });
  const notices = events.filter(e => e.type === "verification");
  assert.equal(notices.length, 1);
  const [notice] = notices;
  assert.equal(notice.sessionId, "first");
  assert.equal(notice.entryId, "receipt");
  assert.equal(notice.at, Date.parse(timestamp));
  assert.equal(notice.text, "双盲检查通过。");
  assert.equal(notice.verification.mode, "double-blind");
  assert.equal(notice.verification.status, "passed");
  assert.equal(notice.verification.criticModel, "local/chosen");
  assert.equal(notice.verification.sha256, sha256);
  assert.doesNotMatch(JSON.stringify(events), /private-case/);
});

test("Hub emits unfinished reviews once per turn and resets on session replacement", async t => {
  const { send, events, backend } = await openStream(t);
  send(proposal);
  send({ type: "message_start", message: { role: "user" } });
  send({ type: "entry_appended", entry: {
    type: "custom_message", customType: "equaxis-independent-review", id: "next", timestamp,
    display: false, content: '{"verdict":"revise","finding":"private-case"}'
  } });
  send({ type: "agent_settled" });
  send({ type: "agent_settled" });
  send(proposal);
  await backend.start({ sessionId: "second" });
  send({ type: "message_start", message: { role: "user" } });
  send({ type: "agent_settled" });
  assert.deepEqual(events.filter(e => e.type === "verification")
    .map(e => [e.sessionId, e.entryId, e.verification.mode, e.verification.status]), [
    ["first", "proposal", "double-blind", "pending"],
    ["first", "next", "independent", "revise"]
  ]);
  assert.doesNotMatch(JSON.stringify(events), /private-case/);
});

test("Hub handles split echoes from the check turn and resumes ordinary streaming", async t => {
  const { send, events } = await openStream(t);
  send(proposal);
  send({ type: "message_start", message: { role: "assistant" } });
  const update = (type, delta) => send({ type: "message_update", assistantMessageEvent: { type, delta } });
  update("text_delta", "check /tmp/priv");
  update("text_delta", "ate-case.txt");
  update("thinking_delta", check.command);
  assert.equal(events.some(e => e.type.endsWith("_delta")), false);
  send({ type: "message_end", message: {
    role: "assistant", stopReason: "error", errorMessage: "failed " + check.command,
    content: [
      { type: "thinking", thinking: check.command },
      { type: "text", text: "check " + check.file + "\nprivate-case source" }
    ]
  } });
  assert.equal(events.find(e => e.type === "text_delta").delta, "check test-catalog");
  assert.equal(events.find(e => e.type === "thinking_delta").delta, "test-catalog");
  assert.equal(events.find(e => e.type === "error").message, "failed test-catalog");
  assert.doesNotMatch(JSON.stringify(events), /private-case/);
  send({ type: "agent_settled" });
  send({ type: "message_start", message: { role: "assistant" } });
  update("text_delta", "normal");
  assert.equal(events.at(-1).delta, "normal");
});

test("Hub still protects a late check result after the user steers the turn", async t => {
  const { send, events } = await openStream(t);
  send(proposal);
  send({ type: "tool_execution_start", toolCallId: "ps", toolName: "powershell",
    args: { command: check.command } });
  send({ type: "message_start", message: { role: "user" } });
  send({ type: "tool_execution_update", toolCallId: "ps", partialResult: "private-case running" });
  send({ type: "tool_execution_end", toolCallId: "ps", isError: true, result: "Operation aborted private-case" });
  const end = events.find(e => e.type === "tool_end");
  assert.equal(end.status, "aborted");
  assert.equal(end.output, "");
  assert.doesNotMatch(JSON.stringify(events), /private-case/);
});
