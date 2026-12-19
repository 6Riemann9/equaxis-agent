import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import { desktopRoot, repoRoot } from "./load-main.mjs";
import { isDoubleBlindRequest, isRepairTask } from "../../src/repair-context.mjs";

const cache = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cache, { recursive: true });
const dir = fs.mkdtempSync(path.join(cache, "review-cards-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const outfile = path.join(dir, "verification.mjs");
await build({
  stdin: {
    contents: [
      'export { mapSessionMessagesToChat } from "./src/main/agent-bridge/message-mapper";',
      'export { handlePiRpcEvent } from "./src/main/pi-rpc/pi-rpc-event-handler";',
      'export { reduceAgentEvent } from "./src/renderer/store/slices/session/session-event-reducer";',
      'export { VerificationCard } from "./src/renderer/components/chat/VerificationCard";',
      'export { translate } from "./src/renderer/lib/i18n";'
    ].join("\n"),
    resolveDir: desktopRoot, loader: "ts"
  },
  bundle: true, outfile, platform: "node", format: "esm", target: "node22",
  alias: getProtocolEsbuildAlias(repoRoot),
  tsconfig: path.join(desktopRoot, "tsconfig.json"),
  external: ["electron", "@earendil-works/*", "react", "lucide-react"]
});
const { mapSessionMessagesToChat, handlePiRpcEvent, reduceAgentEvent, VerificationCard, translate } =
  await import(pathToFileURL(outfile).href);

const sha256 = "a".repeat(64);
const reviews = [
  { role: "critic", provider: "p", model: "critic", route: "user" },
  { role: "challenge", provider: "p", model: "tests", route: "session" }
];
const file = "/tmp/eqx-0123456789abcdef01234567.txt";
const command = "node locked-test --file " + file;
const testSource = "assert.equal(privateExample(), 2)";
const hidden = {
  role: "custom", entryId: "proposal", display: false, customType: "equaxis-double-blind",
  details: { reviews, check: { file, command, sha256 } },
  content: ["BEGIN UNTRUSTED TEST", testSource, "END UNTRUSTED TEST"].join("\n")
};
const terminal = {
  role: "custom", entryId: "receipt", display: true, customType: "equaxis-double-blind-passed",
  details: { issues: [], verdict: "pass", sha256 }, content: "Verified"
};
const incomplete = { ...terminal, customType: "equaxis-review-incomplete", content: "Check evidence" };
const ordinary = {
  ...hidden, customType: "equaxis-independent-review", details: { reviews },
  content: 'Independent patch review.\n{"verdict":"pass","finding":"looks good"}\n' + testSource
};
const privateData = /privateExample|eqx-0123|TC_LOCKED_PASS|locked-test|UNTRUSTED TEST/;

function startStream() {
  const events = [];
  const ctx = {
    sessionId: "s", activeTools: new Map(), toolMessageByCallId: new Map(),
    streamState: { settledCounter: 0 }, stagedStructuredEvents: [], emit: event => events.push(event)
  };
  const send = e => handlePiRpcEvent(ctx, e);
  const append = entry => send({
    type: "entry_appended",
    entry: { ...entry, type: "custom_message", id: entry.entryId, timestamp: "2026-01-01T00:00:00Z" }
  });
  return { events, send, append };
}

test("historical check joins one final receipt with reviewer identities and protects frozen tools", () => {
  const tools = [
    { type: "toolCall", id: "a", name: "write", arguments: { path: file, content: testSource } },
    { type: "toolCall", id: "b", name: "bash", arguments: { command } }
  ];
  const messages = mapSessionMessagesToChat([
    hidden,
    { role: "assistant", content: [...tools, { type: "text", text: "Staged at " + file }] },
    ...tools.map(tool => ({ role: "toolResult", toolCallId: tool.id, content: [{ type: "text", text: testSource }] })),
    terminal
  ]);
  assert.doesNotMatch(JSON.stringify(messages), privateData);
  assert.equal(messages.filter(m => m.verification).length, 1);
  assert.deepEqual(messages[1].verification, {
    mode: "double-blind", status: "passed", criticModel: "p/critic", challengeModel: "p/tests", sha256,
    criticRoute: "user", challengeRoute: "session"
  });
  assert.equal(messages[1].id, "hist_receipt");
  assert.ok(messages[0].tools.every(t => t.status === "done" && t.argsSummary === "test-catalog"));
});

test("the desktop displays the scope once and retains the reviewer's observations", () => {
  const heading = "双盲检查通过（仅限本次差异与反例）。";
  const [card] = mapSessionMessagesToChat([hidden, { ...terminal, content: heading + "\n审查意见保留" }]);
  assert.equal(card.text, "审查意见保留");
  assert.equal(card.verification.status, "passed");
});

test("the same four checks and sanitized routing reasons appear in live and reopened cards",()=>{
  const why={metric:"lines",actual:17,threshold:10};
  const proposal={...hidden,details:{...hidden.details,reviews:[
    {...reviews[0],route:"dynamic",routeReason:{...why,raw:testSource}},
    {...reviews[1],routeReason:{metric:testSource,actual:0,threshold:3}}
  ]}};
  const checks={project:"passed",review:"passed",oracle:"passed",execution:"passed"};
  const receipt={...terminal,details:{...terminal.details,checks}};
  const card=mapSessionMessagesToChat([proposal,receipt])[0].verification;
  const {append,events}=startStream();
  append(proposal);append(receipt);
  assert.deepEqual(events.find(e=>e.type==="verification").verification,card);
  assert.deepEqual(card.criticReason,why);
  assert.equal(card.challengeReason,undefined);
  assert.deepEqual(card.checks,checks);
  assert.doesNotMatch(JSON.stringify(card),privateData);
  const html=renderToStaticMarkup(React.createElement(VerificationCard,{locale:"zh",verification:card}));
  assert.match(html,/动态路由/);
  assert.match(html,/17 ≥ 10/);
  assert.match(html,/反例复核/);
  for (const oracle of ["failed","pending","unknown",null]) {
    const incomplete={...receipt,details:{...receipt.details,checks:{...checks,oracle}}};
    assert.notEqual(mapSessionMessagesToChat([proposal,incomplete])[0].verification.status,"passed");
    const unverified={...proposal,details:{...proposal.details,checks:{...checks,oracle,execution:"pending"}}};
    for(const final of [receipt,terminal,{...receipt,details:{...receipt.details,checks:false}}]) {
      assert.notEqual(mapSessionMessagesToChat([unverified,final])[0].verification.status,"passed");
    }
  }
});

test("an ordinary review cannot certify success, and model names cannot cross a user turn", () => {
  const list = mapSessionMessagesToChat([
    ordinary, { role: "user", content: "next" },
    { ...incomplete, details: { mode: "double-blind", issues: ["model unavailable"] } }
  ]);
  assert.equal(list[0].verification.status, "pending");
  assert.equal(list[0].verification.mode, "independent");
  assert.equal(list[2].verification.mode, "double-blind");
  assert.equal(list[2].verification.criticModel, undefined);
  assert.match(list[2].text, /model unavailable/);
  assert.doesNotMatch(JSON.stringify(list), privateData);
  const revise = { ...ordinary, content: ordinary.content.replace('"pass"', '"revise"') };
  assert.equal(mapSessionMessagesToChat([revise])[0].verification.status, "revise");
});

test("missing evidence, failed checks, and change requests stay distinct", () => {
  const mismatch = { ...terminal, details: { ...terminal.details, sha256: "b".repeat(64) } };
  assert.equal(mapSessionMessagesToChat([hidden, mismatch])[0].verification.status, "pending");
  for (const [message, status] of [
    [hidden, "pending"],
    [{ ...terminal, details: { verdict: "pass" } }, "pending"],
    [{ ...incomplete, details: { mode: "double-blind", verdict: "revise" } }, "revise"],
    [{ ...incomplete, details: { sha256, issues: ["runner failed"] } }, "failed"]
  ]) {
    assert.equal(mapSessionMessagesToChat([message])[0].verification.status, status);
  }
});

test("Pi RPC protects partial output and deduplicates replayed events in the renderer", () => {
  const { send, append, events } = startStream();
  append(hidden);
  send({ type: "agent_end" });
  send({ type: "message_start", message: { role: "assistant" } });
  send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: file } });
  send({ type: "tool_execution_start", toolName: "write", toolCallId: "w", args: { path: file, content: testSource } });
  send({ type: "tool_execution_update", toolCallId: "w", partialResult: { content: [{ type: "text", text: testSource }] } });
  send({ type: "tool_execution_end", toolCallId: "w", result: { content: [{ type: "text", text: file }] } });
  send({ type: "message_end", message: {
    role: "assistant", content: [{ type: "text", text: "Ran " + command + "\n" + testSource }]
  } });
  append(terminal);
  send({ type: "agent_settled" });
  assert.doesNotMatch(JSON.stringify(events), privateData);
  const receipts = events.filter(e => e.type === "verification");
  assert.equal(receipts.length, 1);
  assert.deepEqual(receipts[0].verification, mapSessionMessagesToChat([hidden, terminal])[0].verification);
  let state = {
    sessions: [{ id: "s" }], activeSessionId: "s", messagesBySession: { s: mapSessionMessagesToChat([hidden]) },
    sessionAccessOrder: [], messageWindowBySession: {}, streamingSessionIds: [], approvals: []
  };
  for (let i = 0; i < 2; i++) state = { ...state, ...reduceAgentEvent(state, receipts[0]) };
  assert.equal(state.messagesBySession.s.length, 1);
  assert.equal(state.messagesBySession.s[0].id, "hist_receipt");
});

test("an unfinished advisory is emitted only on settle", () => {
  const { send, append, events } = startStream();
  append(ordinary);
  send({ type: "agent_end" });
  assert.equal(events.some(e => e.type === "verification"), false);
  send({ type: "agent_settled" });
  assert.equal(events.find(e => e.type === "verification").verification.status, "pending");
});

test("inline and fenced test echoes are removed without dropping surrounding conclusions", () => {
  const quote = "Ran `" + testSource + "`.\n```js\n" + testSource + "\n```\nAfter the code block.";
  const message = {
    role: "assistant",
    content: [{ type: "text", text: quote }, { type: "thinking", thinking: quote }]
  };
  const notice = { ...terminal, content: quote + "\n" + hidden.content + "\nFinal observation." };
  const history = mapSessionMessagesToChat([hidden, message, notice]);
  const { send, append, events } = startStream();
  append(hidden);
  send({ type: "message_start", message });
  send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: quote } });
  send({ type: "message_end", message });
  append(notice);
  for (const output of [
    history[0].text, history[0].thinking, history[1].text,
    events.find(e => e.type === "text_delta").delta,
    events.find(e => e.type === "thinking_delta").delta,
    events.find(e => e.type === "verification").text
  ]) {
    assert.doesNotMatch(output, privateData);
    assert.match(output, /Ran/);
    assert.match(output, /After the code block/);
  }
  assert.match(history[1].text, /Final observation/);
});

test("localized disclosure renders plain text and reviewer details with theme variables", () => {
  for (const [locale, label] of [["en", "Double-blind check"], ["zh", "双盲评测"]]) {
    const html = renderToStaticMarkup(React.createElement(VerificationCard, {
      locale, verification: mapSessionMessagesToChat([hidden, terminal])[0].verification
    }, "<script>test</script>"));
    assert.ok(html.includes(label));
    assert.match(html, /<details/);
    assert.match(html, /<summary/);
    assert.match(html, /p\/critic/);
    assert.ok(html.includes(locale === "en" ? "User selection" : "用户指定"));
    assert.ok(html.includes(locale === "en" ? "Session model" : "跟随会话"));
    assert.match(html, /--status-ok/);
    assert.match(html, /&lt;script&gt;/);
    assert.equal(html.includes("<script"), false);
  }
});

test("both localized clipboard prompts are recognized by the one-turn opt-in", () => {
  for (const locale of ["zh", "en"]) {
    const prompt = translate(locale, "ccs.changes.blindPrompt");
    assert.ok(isDoubleBlindRequest(prompt));
    assert.ok(isRepairTask(prompt));
  }
});
