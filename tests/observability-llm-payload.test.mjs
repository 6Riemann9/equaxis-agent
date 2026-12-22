import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import {
  createLlmPayloadStore,
  normalizeLocalLlmIoMode,
  normalizeProviderRequestPayload,
  openProjectTelemetryReadOnly,
  readTraceLlmPayloads
} from "#observability";
import { DEFAULT_EQUAXIS_CONFIG, loadEquaxisConfig } from "../src/equaxis-config.mjs";
import {
  createExtensionRuntimeServices,
  getWorkspaceTelemetryHub,
  resetTelemetryHubs
} from "../src/extension-runtime-services.mjs";
import { trustWorkspace } from "../src/workspace-trust.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SECRET_OPENAI = ["sk", "proj", "payload_secret_openai_9876543210"].join("-");
const SECRET_ANTHROPIC = ["sk", "ant", "api03_payload_secret_1234567890"].join("-");
const SECRET_BEARER = "Bearer payload_super_secret_bearer_xyz987";
const SECRET_PEM = [
  "-----BEGIN RSA PRIVATE KEY-----",
  "MIIBOgIBAAJBALeBPayloadTestKeyBody",
  "-----END RSA PRIVATE KEY-----"
].join("\n");
const SAMPLE_CODE = "export function computeHash(input) {\n  return input.trim().toLowerCase();\n}";

function makeTmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

test("config defaults, merge, and validation for captureLocalLlmIo, maxPayloadDirBytes, and maxPayloadFiles", (t) => {
  assert.equal(DEFAULT_EQUAXIS_CONFIG.observability.captureLocalLlmIo, "off");
  assert.equal(DEFAULT_EQUAXIS_CONFIG.observability.maxPayloadDirBytes, 100 * 1024 * 1024);
  assert.equal(DEFAULT_EQUAXIS_CONFIG.observability.maxPayloadFiles, 200);

  const root = makeTmpDir(t, "equaxis-llm-io-cfg-");
  fs.mkdirSync(path.join(root, ".pi"), { recursive: true });
  const cfgPath = path.join(root, ".pi", "equaxis.json");

  for (const mode of ["off", "redacted", "raw"]) {
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 1,
        observability: {
          captureLocalLlmIo: mode,
          maxPayloadDirBytes: 25 * 1024 * 1024,
          maxPayloadFiles: 350
        }
      }),
      "utf8"
    );
    const untrustedLoaded = loadEquaxisConfig(root, { trustProjectConfig: false });
    assert.equal(untrustedLoaded.observability.captureLocalLlmIo, "off");
    const loaded = loadEquaxisConfig(root, { trustProjectConfig: true });
    assert.equal(loaded.observability.captureLocalLlmIo, mode);
    assert.equal(loaded.observability.maxPayloadDirBytes, 25 * 1024 * 1024);
    assert.equal(loaded.observability.maxPayloadFiles, 350);
  }

  const invalidCases = [
    [{ captureLocalLlmIo: "full" }, /observability\.captureLocalLlmIo/],
    [{ captureLocalLlmIo: true }, /observability\.captureLocalLlmIo/],
    [{ maxPayloadDirBytes: 5 * 1024 * 1024 - 1 }, /observability\.maxPayloadDirBytes/],
    [{ maxPayloadDirBytes: 2 * 1024 * 1024 * 1024 + 1 }, /observability\.maxPayloadDirBytes/],
    [{ maxPayloadDirBytes: 10_000_000.5 }, /observability\.maxPayloadDirBytes/],
    [{ maxPayloadFiles: 9 }, /observability\.maxPayloadFiles/],
    [{ maxPayloadFiles: 5001 }, /observability\.maxPayloadFiles/],
    [{ maxPayloadFiles: "200" }, /observability\.maxPayloadFiles/]
  ];
  for (const [obsOverride, pattern] of invalidCases) {
    fs.writeFileSync(cfgPath, JSON.stringify({ schemaVersion: 1, observability: obsOverride }), "utf8");
    assert.throws(() => loadEquaxisConfig(root, { trustProjectConfig: true }), pattern, JSON.stringify(obsOverride));
  }

  assert.equal(normalizeLocalLlmIoMode("off"), "off");
  assert.equal(normalizeLocalLlmIoMode(" RAW "), "raw");
  assert.equal(normalizeLocalLlmIoMode("Redacted"), "redacted");
  assert.equal(normalizeLocalLlmIoMode("invalid"), "off");
  assert.equal(normalizeLocalLlmIoMode(undefined), "off");

  // 默认未配置 captureLocalLlmIo 时默认关闭且不落盘 payloads/
  const defaultWs = makeTmpDir(t, "equaxis-llm-io-default-off-");
  const defaultHome = makeTmpDir(t, "equaxis-llm-io-default-home-");
  fs.mkdirSync(path.join(defaultWs, ".equaxis"), { recursive: true });
  fs.writeFileSync(
    path.join(defaultWs, ".equaxis", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, observability: { storage: "workspace" } }),
    "utf8"
  );
  const defaultCfg = loadEquaxisConfig(defaultWs);
  assert.equal(defaultCfg.observability.captureLocalLlmIo, "off");
  const defaultSvc = createExtensionRuntimeServices({
    cwd: defaultWs,
    extensionId: "default-off-check",
    homeDir: defaultHome
  });
  t.after(async () => {
    await defaultSvc.dispose();
  });
  assert.equal(defaultSvc.llmPayloads.mode, "off");
  const defaultSkip = defaultSvc.llmPayloads.recordRequest({
    traceId: "d".repeat(32),
    payload: { messages: [{ role: "user", content: "should not persist" }] }
  });
  assert.equal(defaultSkip.skipped, true);
  assert.equal(fs.existsSync(path.join(defaultWs, ".equaxis", "runtime", "telemetry", "payloads")), false);
});

test("normalizeProviderRequestPayload unifies OpenAI Chat/DeepSeek, OpenAI Responses, Anthropic Messages, and Google Gemini", () => {
  // 1) OpenAI Chat Completions / DeepSeek
  const openaiChat = normalizeProviderRequestPayload({
    model: "deepseek-reasoner",
    temperature: 0.2,
    max_completion_tokens: 4096,
    stream: true,
    reasoning_effort: "high",
    tools: [
      { type: "function", function: { name: "read", description: "read file", parameters: { type: "object", properties: { huge: { description: "x".repeat(4000) } } } } },
      { type: "function", function: { name: "bash", description: "run shell", parameters: { type: "object" } } }
    ],
    messages: [
      { role: "system", content: "You are Equaxis." },
      { role: "developer", content: "Be concise." },
      { role: "user", content: "Inspect app.mjs" },
      {
        role: "assistant",
        reasoning_content: "Let me inspect app.mjs first.",
        content: "Calling read tool.",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"app.mjs"}' } }]
      },
      { role: "tool", tool_call_id: "call_1", content: SAMPLE_CODE }
    ]
  });
  assert.equal(openaiChat.protocol, "openai-chat");
  assert.equal(openaiChat.model, "deepseek-reasoner");
  assert.equal(openaiChat.systemPrompt, "You are Equaxis.\n\nBe concise.");
  assert.deepEqual(openaiChat.toolNames, ["read", "bash"]);
  assert.equal(openaiChat.toolCount, 2);
  assert.equal(openaiChat.params.temperature, 0.2);
  assert.equal(openaiChat.params.max_completion_tokens, 4096);
  assert.equal(openaiChat.params.stream, true);
  assert.equal(openaiChat.params.reasoning_effort, "high");
  assert.equal(openaiChat.messageCount, 3);
  assert.equal(openaiChat.messages[0].role, "user");
  assert.equal(openaiChat.messages[1].thinking, "Let me inspect app.mjs first.");
  assert.equal(openaiChat.messages[1].toolCalls[0].name, "read");
  assert.equal(openaiChat.messages[1].toolCalls[0].argumentsText, '{"path":"app.mjs"}');
  assert.equal(openaiChat.messages[2].role, "tool");
  assert.equal(openaiChat.messages[2].toolCallId, "call_1");
  assert.equal(openaiChat.messages[2].toolName, "read");
  assert.equal(openaiChat.messages[2].text, SAMPLE_CODE);
  assert.equal(JSON.stringify(openaiChat).includes("x".repeat(500)), false, "must not duplicate giant tool JSON schema");

  // 2) OpenAI Responses API
  const openaiResponses = normalizeProviderRequestPayload({
    model: "gpt-5",
    instructions: "Responses system instructions.",
    max_output_tokens: 8192,
    reasoning: { effort: "medium" },
    stream: true,
    tools: [
      { type: "function", name: "grep", parameters: { type: "object" } },
      { type: "web_search_preview" }
    ],
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "Find TODOs" }] },
      { type: "reasoning", summary: [{ type: "summary_text", text: "Searching repository for TODOs." }] },
      { type: "function_call", call_id: "fc_1", name: "grep", arguments: '{"pattern":"TODO"}' },
      { type: "function_call_output", call_id: "fc_1", output: "src/a.mjs:1: // TODO" }
    ]
  });
  assert.equal(openaiResponses.protocol, "openai-responses");
  assert.equal(openaiResponses.systemPrompt, "Responses system instructions.");
  assert.deepEqual(openaiResponses.toolNames, ["grep", "web_search_preview"]);
  assert.equal(openaiResponses.params.max_output_tokens, 8192);
  assert.deepEqual(openaiResponses.params.reasoning, { effort: "medium" });
  assert.equal(openaiResponses.messages.length, 4);
  assert.equal(openaiResponses.messages[0].text, "Find TODOs");
  assert.equal(openaiResponses.messages[1].thinking, "Searching repository for TODOs.");
  assert.equal(openaiResponses.messages[2].toolCalls[0].id, "fc_1");
  assert.equal(openaiResponses.messages[2].toolCalls[0].name, "grep");
  assert.equal(openaiResponses.messages[3].role, "tool");
  assert.equal(openaiResponses.messages[3].toolCallId, "fc_1");
  assert.equal(openaiResponses.messages[3].toolName, "grep");

  // 3) Anthropic Messages API
  const anthropic = normalizeProviderRequestPayload({
    model: "claude-sonnet-4-5",
    max_tokens: 16384,
    thinking: { type: "enabled", budget_tokens: 8192 },
    system: [
      { type: "text", text: "Anthropic base prompt.", cache_control: { type: "ephemeral" } },
      { type: "text", text: "Project rules." }
    ],
    tools: [{ name: "edit", description: "edit file", input_schema: { type: "object" } }],
    messages: [
      { role: "user", content: "Fix bug" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Need to edit file." },
          { type: "text", text: "Editing now." },
          { type: "tool_use", id: "toolu_01", name: "edit", input: { path: "a.ts", oldText: "1", newText: "2" } }
        ]
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_01", content: [{ type: "text", text: "Updated a.ts" }] },
          { type: "text", text: "Now run tests." }
        ]
      }
    ]
  });
  assert.equal(anthropic.protocol, "anthropic");
  assert.equal(anthropic.systemPrompt, "Anthropic base prompt.\n\nProject rules.");
  assert.deepEqual(anthropic.toolNames, ["edit"]);
  assert.deepEqual(anthropic.params.thinking, { type: "enabled", budget_tokens: 8192 });
  assert.equal(anthropic.messages.length, 4);
  assert.equal(anthropic.messages[1].thinking, "Need to edit file.");
  assert.equal(anthropic.messages[1].toolCalls[0].id, "toolu_01");
  assert.equal(anthropic.messages[2].role, "tool");
  assert.equal(anthropic.messages[2].toolCallId, "toolu_01");
  assert.equal(anthropic.messages[2].toolName, "edit");
  assert.equal(anthropic.messages[2].text, "Updated a.ts");
  assert.equal(anthropic.messages[3].role, "user");
  assert.equal(anthropic.messages[3].text, "Now run tests.");

  // 4) Google Gemini (both REST and @google/genai SDK shapes)
  const geminiRest = normalizeProviderRequestPayload({
    model: "gemini-2.5-pro",
    systemInstruction: { parts: [{ text: "Gemini system rule." }] },
    generationConfig: { temperature: 0.3, maxOutputTokens: 4096 },
    tools: [{ functionDeclarations: [{ name: "read", parameters: {} }, { name: "write", parameters: {} }] }],
    contents: [
      { role: "user", parts: [{ text: "Check README" }] },
      {
        role: "model",
        parts: [
          { text: "Thinking about README...", thought: true },
          { functionCall: { id: "g_1", name: "read", args: { path: "README.md" } } }
        ]
      },
      {
        role: "user",
        parts: [{ functionResponse: { id: "g_1", name: "read", response: { output: "# Hello" } } }]
      }
    ]
  });
  assert.equal(geminiRest.protocol, "gemini");
  assert.equal(geminiRest.systemPrompt, "Gemini system rule.");
  assert.deepEqual(geminiRest.toolNames, ["read", "write"]);
  assert.equal(geminiRest.params.temperature, 0.3);
  assert.equal(geminiRest.params.maxOutputTokens, 4096);
  assert.equal(geminiRest.messages.length, 3);
  assert.equal(geminiRest.messages[1].role, "assistant");
  assert.equal(geminiRest.messages[1].thinking, "Thinking about README...");
  assert.equal(geminiRest.messages[1].toolCalls[0].name, "read");
  assert.equal(geminiRest.messages[2].role, "tool");
  assert.equal(geminiRest.messages[2].toolName, "read");
  assert.equal(geminiRest.messages[2].text, "# Hello");

  const geminiSdk = normalizeProviderRequestPayload({
    model: "gemini-2.5-flash",
    config: {
      systemInstruction: "SDK system instruction.",
      temperature: 0.5,
      thinkingConfig: { includeThoughts: true, thinkingBudget: 2048 },
      tools: [{ functionDeclarations: [{ name: "find" }] }]
    },
    contents: [{ role: "user", parts: [{ text: "Locate files" }] }]
  });
  assert.equal(geminiSdk.protocol, "gemini");
  assert.equal(geminiSdk.systemPrompt, "SDK system instruction.");
  assert.deepEqual(geminiSdk.toolNames, ["find"]);
  assert.deepEqual(geminiSdk.params.thinkingConfig, { includeThoughts: true, thinkingBudget: 2048 });

  // 5) Truncation preserves rawChars and never splits surrogate pairs
  const longEmoji = "🚀".repeat(120);
  const truncated = normalizeProviderRequestPayload(
    { messages: [{ role: "user", content: longEmoji }] },
    { maxMessageChars: 61 }
  );
  assert.equal(truncated.messages[0].rawChars, longEmoji.length);
  assert.ok(truncated.messages[0].text.endsWith("... [TRUNCATED]"));
  assert.ok(truncated.messages[0].text.length <= 61);
  assert.equal(truncated.messages[0].text.includes("\uFFFD"), false);
});

test("System prompt SHA deduplication, redacted/raw/off privacy modes, and HTTP error fallback pairing", (t) => {
  const dir = makeTmpDir(t, "equaxis-llm-store-modes-");
  const traceId = "a".repeat(32);

  // 1) redacted mode: dedup systemPrompt, redact secrets, preserve source/prompt & numeric budget_tokens
  const storeRedacted = createLlmPayloadStore({ dir, mode: "redacted" });
  const sysPrompt = `System prompt with code:\n${SAMPLE_CODE}\nKey=${SECRET_OPENAI}`;

  const r1 = storeRedacted.recordRequest({
    traceId,
    sessionId: "sess-1",
    spanId: "1".repeat(16),
    turnIndex: 1,
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    payload: {
      system: sysPrompt,
      thinking: { type: "enabled", budget_tokens: 16384 },
      tools: [{ name: "bash" }],
      messages: [{ role: "user", content: `Run with ${SECRET_BEARER} and code:\n${SAMPLE_CODE}` }]
    }
  });
  assert.equal(r1.ok, true);
  assert.ok(r1.recordId);
  assert.ok(r1.systemPromptSha);

  storeRedacted.recordResponse({
    recordId: r1.recordId,
    traceId,
    sessionId: "sess-1",
    spanId: "1".repeat(16),
    turnIndex: 1,
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    httpStatus: 200,
    durationMs: 320,
    message: {
      role: "assistant",
      stopReason: "toolUse",
      usage: { input: 500, output: 120, cacheRead: 200, cacheWrite: 0, totalTokens: 820 },
      content: [
        { type: "thinking", thinking: `Check key ${SECRET_ANTHROPIC} before editing computeHash.` },
        { type: "text", text: `Using ${SAMPLE_CODE}` },
        { type: "toolCall", id: "tc-1", name: "bash", arguments: { cmd: `echo ${SECRET_OPENAI}` } }
      ]
    },
    toolResults: [
      {
        role: "toolResult",
        toolCallId: "tc-1",
        toolName: "bash",
        content: [{ type: "text", text: `Output:\n${SECRET_PEM}\ncomputeHash OK` }],
        isError: false
      }
    ]
  });

  // Second turn with identical system prompt + expanded history (re-using new store instance to test restart dedup)
  const storeRedactedReloaded = createLlmPayloadStore({ dir, mode: "redacted" });
  const r2 = storeRedactedReloaded.recordRequest({
    traceId,
    sessionId: "sess-1",
    spanId: "2".repeat(16),
    turnIndex: 2,
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    payload: {
      system: sysPrompt,
      tools: [{ name: "bash" }],
      messages: [
        { role: "user", content: `Run with ${SECRET_BEARER} and code:\n${SAMPLE_CODE}` },
        { role: "assistant", content: "Done step 1" },
        { role: "user", content: "Now step 2" }
      ]
    }
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.systemPromptSha, r1.systemPromptSha);

  // HTTP 500 error fallback for turn 2
  storeRedactedReloaded.recordResponse({
    recordId: r2.recordId,
    traceId,
    sessionId: "sess-1",
    spanId: "2".repeat(16),
    turnIndex: 2,
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    httpStatus: 500,
    durationMs: 85,
    stopReason: "error",
    error: `HTTP 500 upstream failure (${SECRET_OPENAI})`
  });

  // Inspect raw JSONL file: only 1 system_prompt line despite 2 turns across 2 store instances, and 0 raw secrets
  const payloadFile = path.join(dir, "payloads", `${traceId}.jsonl`);
  assert.equal(fs.existsSync(payloadFile), true);
  const rawContent = fs.readFileSync(payloadFile, "utf8");
  const parsedLines = rawContent.trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(parsedLines.filter((l) => l.kind === "system_prompt").length, 1, "system prompt must be deduplicated to 1 line");
  assert.equal(parsedLines.filter((l) => l.kind === "llm_request").length, 2);
  assert.equal(parsedLines.filter((l) => l.kind === "llm_response").length, 2);

  for (const leaked of [
    "payload_secret_openai_9876543210",
    "payload_secret_1234567890",
    "payload_super_secret_bearer_xyz987",
    "MIIBOgIBAAJBALeBPayloadTestKeyBody"
  ]) {
    assert.equal(rawContent.includes(leaked), false, `redacted mode must not leak ${leaked}`);
  }
  assert.match(rawContent, /computeHash/, "redacted mode must preserve source code and prompt body");

  // Verify readTraceLlmPayloads pairing, params preservation, and newMessageStartIndex
  const readRes = readTraceLlmPayloads({ dir, traceId, sessionId: "sess-1" });
  assert.equal(readRes.found, true);
  assert.equal(readRes.mode, "redacted");
  assert.equal(Object.keys(readRes.systemPrompts).length, 1);
  assert.equal(readRes.systemPrompts[r1.systemPromptSha].redactedCount, 1);
  assert.equal(readRes.exchanges.length, 2);

  const ex0 = readRes.exchanges[0];
  assert.equal(ex0.recordId, r1.recordId);
  assert.equal(ex0.newMessageStartIndex, 0);
  assert.equal(ex0.httpStatus, 200);
  assert.equal(ex0.durationMs, 320);
  assert.equal(ex0.stopReason, "toolUse");
  assert.deepEqual(ex0.params.thinking, { type: "enabled", budget_tokens: 16384 });
  assert.match(ex0.output.thinking, /\[REDACTED\]/);
  assert.match(ex0.output.thinking, /computeHash/);
  assert.match(ex0.output.text, /computeHash/);
  assert.equal(ex0.output.toolCalls.length, 1);
  assert.match(ex0.output.toolCalls[0].argumentsText, /\[REDACTED\]/);
  assert.equal(ex0.output.toolResults.length, 1);
  assert.match(ex0.output.toolResults[0].text, /computeHash OK/);
  assert.equal(ex0.output.usage.totalTokens, 820);
  // req(1 bearer) + resp(1 anthropic thinking + 1 openai toolCall + 1 pem toolResult) = 4，与 systemPrompts[sha].redactedCount(1) 正交
  assert.equal(ex0.redactedCount, 4);

  const ex1 = readRes.exchanges[1];
  assert.equal(ex1.recordId, r2.recordId);
  assert.equal(ex1.newMessageStartIndex, 1, "index 0 user message matches previous turn, new messages start at 1");
  assert.equal(ex1.httpStatus, 500);
  assert.equal(ex1.stopReason, "error");
  assert.match(ex1.output.error, /HTTP 500/);
  assert.doesNotMatch(ex1.output.error, /payload_secret_openai_9876543210/);
  // req(1 bearer) + resp(1 openai error) = 2，不重复叠加已去重的 systemPrompt.redactedCount
  assert.equal(ex1.redactedCount, 2);

  // 2) raw mode: retains verbatim content and secrets with redactedCount === 0
  const rawDir = makeTmpDir(t, "equaxis-llm-store-raw-");
  const storeRaw = createLlmPayloadStore({ dir: rawDir, mode: "raw" });
  const rawReq = storeRaw.recordRequest({
    traceId,
    payload: { messages: [{ role: "user", content: `raw secret ${SECRET_OPENAI}` }] }
  });
  storeRaw.recordResponse({
    recordId: rawReq.recordId,
    traceId,
    message: { role: "assistant", content: [{ type: "text", text: `echo ${SECRET_BEARER}` }] }
  });
  const rawRead = readTraceLlmPayloads({ dir: rawDir, traceId });
  assert.equal(rawRead.found, true);
  assert.equal(rawRead.mode, "raw");
  assert.equal(rawRead.exchanges[0].redactedCount, 0);
  assert.match(rawRead.exchanges[0].inputMessages[0].text, /payload_secret_openai_9876543210/);
  assert.match(rawRead.exchanges[0].output.text, /payload_super_secret_bearer_xyz987/);

  // 3) off mode: zero disk writes and zero directory creation
  const offDir = makeTmpDir(t, "equaxis-llm-store-off-");
  const storeOff = createLlmPayloadStore({ dir: offDir, mode: "off" });
  const offReq = storeOff.recordRequest({
    traceId,
    payload: { messages: [{ role: "user", content: "must not write" }] }
  });
  const offResp = storeOff.recordResponse({
    recordId: "ignored",
    traceId,
    message: { role: "assistant", content: [{ type: "text", text: "must not write" }] }
  });
  assert.equal(offReq.ok, true);
  assert.equal(offReq.skipped, true);
  assert.equal(offResp.ok, true);
  assert.equal(offResp.skipped, true);
  assert.equal(fs.existsSync(path.join(offDir, "payloads")), false);
});

test("rolling eviction by maxFiles and maxDirBytes, plus readTraceLlmPayloads fallback pairing, session filtering, and traversal protection", (t) => {
  // 1) Eviction by maxFiles (mtime oldest first)
  const filesDir = makeTmpDir(t, "equaxis-llm-evict-files-");
  const fileStore = createLlmPayloadStore({ dir: filesDir, mode: "raw", maxFiles: 3, maxDirBytes: 10 * 1024 * 1024 });
  const payloadsPath = path.join(filesDir, "payloads");
  for (let i = 1; i <= 5; i += 1) {
    const tid = `trace_${i}`;
    fileStore.recordRequest({
      traceId: tid,
      payload: { messages: [{ role: "user", content: `msg ${i}` }] }
    });
    const f = path.join(payloadsPath, `${tid}.jsonl`);
    const ts = new Date(1_700_000_000_000 + i * 10_000);
    fs.utimesSync(f, ts, ts);
  }
  const remainingFiles = fs.readdirSync(payloadsPath).filter((n) => n.endsWith(".jsonl")).sort();
  assert.deepEqual(remainingFiles, ["trace_3.jsonl", "trace_4.jsonl", "trace_5.jsonl"]);

  // 2) Eviction by maxDirBytes
  const bytesDir = makeTmpDir(t, "equaxis-llm-evict-bytes-");
  const byteStore = createLlmPayloadStore({ dir: bytesDir, mode: "raw", maxFiles: 50, maxDirBytes: 1600 });
  const bytesPayloadsPath = path.join(bytesDir, "payloads");
  for (let i = 1; i <= 5; i += 1) {
    const tid = `btrace_${i}`;
    byteStore.recordRequest({
      traceId: tid,
      payload: { messages: [{ role: "user", content: `payload-${i}-${"A".repeat(450)}` }] }
    });
    const f = path.join(bytesPayloadsPath, `${tid}.jsonl`);
    const ts = new Date(1_700_000_000_000 + i * 10_000);
    fs.utimesSync(f, ts, ts);
  }
  const remainingByteFiles = fs.readdirSync(bytesPayloadsPath).filter((n) => n.endsWith(".jsonl"));
  const totalBytes = remainingByteFiles.reduce(
    (sum, name) => sum + fs.statSync(path.join(bytesPayloadsPath, name)).size,
    0
  );
  assert.ok(remainingByteFiles.includes("btrace_5.jsonl"), "newest active trace file must be retained");
  assert.equal(remainingByteFiles.includes("btrace_1.jsonl"), false, "oldest trace file must be evicted");
  assert.ok(totalBytes <= 1600, `expected totalBytes <= 1600, got ${totalBytes}`);

  // 3) Fallback pairing by spanId / turnIndex, sessionId filtering, retry error clearing, corrupt lines, and path traversal safety
  const pairDir = makeTmpDir(t, "equaxis-llm-pair-");
  const pairTrace = "b".repeat(32);
  const pFile = path.join(pairDir, "payloads", `${pairTrace}.jsonl`);
  fs.mkdirSync(path.dirname(pFile), { recursive: true });
  const lines = [
    JSON.stringify({ v: 1, kind: "system_prompt", sha256: "sha-s1", chars: 5, redactedCount: 0, text: "SYS-1" }),
    JSON.stringify({ v: 1, kind: "system_prompt", sha256: "sha-s2", chars: 5, redactedCount: 0, text: "SYS-2" }),
    "{corrupt jsonl line",
    JSON.stringify({ v: 1, kind: "llm_request", recordId: "rec-span", traceId: pairTrace, sessionId: "sess-A", spanId: "span-1", turnIndex: 1, timestamp: "2026-12-15T00:00:01.000Z", mode: "redacted", systemPromptSha: "sha-s1", systemPromptChars: 5, messageCount: 1, totalChars: 10, toolCount: 0, toolNames: [], params: {}, messages: [{ index: 0, role: "user", text: "Hi A", rawChars: 4 }], redactedCount: 0 }),
    JSON.stringify({ v: 1, kind: "llm_response", traceId: pairTrace, sessionId: "sess-A", spanId: "span-1", timestamp: "2026-12-15T00:00:02.000Z", mode: "redacted", httpStatus: 429, stopReason: "error", error: "HTTP 429", redactedCount: 0 }),
    JSON.stringify({ v: 1, kind: "llm_response", traceId: pairTrace, sessionId: "sess-A", spanId: "span-1", timestamp: "2026-12-15T00:00:03.000Z", mode: "redacted", httpStatus: 200, stopReason: "stop", text: "Recovered A", redactedCount: 0 }),
    JSON.stringify({ v: 1, kind: "llm_request", recordId: "rec-turn", traceId: pairTrace, sessionId: "sess-A", turnIndex: 2, timestamp: "2026-12-15T00:00:04.000Z", mode: "redacted", systemPromptSha: "sha-s1", systemPromptChars: 5, messageCount: 1, totalChars: 10, toolCount: 0, toolNames: [], params: {}, messages: [{ index: 0, role: "user", text: "Turn 2 A", rawChars: 8 }], redactedCount: 0 }),
    JSON.stringify({ v: 1, kind: "llm_response", traceId: pairTrace, sessionId: "sess-A", turnIndex: 2, timestamp: "2026-12-15T00:00:05.000Z", mode: "redacted", httpStatus: 200, stopReason: "stop", text: "Paired by turnIndex", redactedCount: 0 }),
    JSON.stringify({ v: 1, kind: "llm_request", recordId: "rec-other", traceId: pairTrace, sessionId: "sess-B", spanId: "span-b", turnIndex: 1, timestamp: "2026-12-15T00:00:06.000Z", mode: "redacted", systemPromptSha: "sha-s2", systemPromptChars: 5, messageCount: 1, totalChars: 10, toolCount: 0, toolNames: [], params: {}, messages: [{ index: 0, role: "user", text: "Hi B", rawChars: 4 }], redactedCount: 0 })
  ];
  fs.writeFileSync(pFile, `${lines.join("\n")}\n`, "utf8");

  const sessA = readTraceLlmPayloads({ dir: pairDir, traceId: pairTrace, sessionId: "sess-A" });
  assert.equal(sessA.found, true);
  assert.equal(sessA.exchanges.length, 2);
  assert.equal(sessA.exchanges[0].output.text, "Recovered A");
  assert.equal(sessA.exchanges[0].output.error, undefined, "later 200 response must clear transient 429 error");
  assert.equal(sessA.exchanges[1].output.text, "Paired by turnIndex");
  assert.deepEqual(Object.keys(sessA.systemPrompts), ["sha-s1"]);

  const traversal = readTraceLlmPayloads({ dir: pairDir, traceId: "../../etc/passwd" });
  assert.equal(traversal.found, false);
  assert.deepEqual(traversal.exchanges, []);
});

test("runtime integration: harness-panel + reliability-harness capture sidecar payloads while keeping events.jsonl metadata-only", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-llm-e2e-"));
  const workspace = path.join(base, "ws");
  const homeDir = path.join(base, "home");
  fs.mkdirSync(path.join(workspace, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, ".pi", "equaxis.json"),
    JSON.stringify({
      schemaVersion: 1,
      observability: {
        storage: "workspace",
        captureLocalLlmIo: "redacted"
      }
    }),
    "utf8"
  );

  const prevHome = process.env.EQUAXIS_HOME;
  const prevCwd = process.cwd();
  process.env.EQUAXIS_HOME = homeDir;
  process.chdir(workspace);
  trustWorkspace(workspace, { homeDir });

  t.after(async () => {
    await resetTelemetryHubs();
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    process.chdir(prevCwd);
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // Verify persist=false disables sidecar capture cleanly
  const memSvc = createExtensionRuntimeServices({ cwd: workspace, extensionId: "no-persist", persist: false, homeDir });
  assert.equal(memSvc.llmPayloads.mode, "off");
  const skipped = memSvc.llmPayloads.recordRequest({ traceId: "c".repeat(32), payload: { messages: [{ role: "user", content: "hi" }] } });
  assert.equal(skipped.skipped, true);
  await memSvc.dispose();
  assert.equal(fs.existsSync(path.join(workspace, ".equaxis", "runtime", "telemetry", "payloads")), false);

  const loaded = await discoverAndLoadExtensions(
    [
      path.join(repoRoot, ".pi", "extensions", "reliability-harness.ts"),
      path.join(repoRoot, ".pi", "extensions", "harness-panel.ts")
    ],
    workspace,
    path.join(repoRoot, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  loaded.runtime.appendEntry = () => {};

  const reliabilityExt = loaded.extensions.find((e) => path.basename(e.path) === "reliability-harness.ts");
  const panelExt = loaded.extensions.find((e) => path.basename(e.path) === "harness-panel.ts");
  assert.ok(reliabilityExt && panelExt);

  const ctx = {
    cwd: workspace,
    hasUI: false,
    model: { provider: "openai", id: "gpt-4o" },
    sessionManager: {
      getSessionId: () => "e2e-payload-sess",
      getBranch: () => [],
      getLeafId: () => "leaf-1"
    },
    ui: {
      theme: { fg: (_c, s) => String(s), bold: (s) => String(s) },
      notify: () => {},
      setStatus: () => {},
      setWidget: () => {}
    }
  };

  for (const h of reliabilityExt.handlers.get("session_start") ?? []) await h({ reason: "startup" }, ctx);
  for (const h of panelExt.handlers.get("session_start") ?? []) await h({ reason: "startup" }, ctx);

  // Turn 1: full request -> HTTP 200 -> turn_end with thinking/text/toolCall/toolResults
  for (const h of reliabilityExt.handlers.get("turn_start") ?? []) await h({ turnIndex: 1 }, ctx);
  for (const h of panelExt.handlers.get("turn_start") ?? []) await h({ turnIndex: 1 }, ctx);
  for (const h of panelExt.handlers.get("before_provider_request") ?? []) {
    await h(
      {
        payload: {
          model: "gpt-4o",
          temperature: 0.1,
          tools: [{ type: "function", function: { name: "read", parameters: { type: "object" } } }],
          messages: [
            { role: "system", content: `UNIQUE_SYSTEM_PROMPT_BODY ${SECRET_OPENAI}` },
            { role: "user", content: `UNIQUE_USER_PROMPT_BODY ${SAMPLE_CODE}` }
          ]
        }
      },
      ctx
    );
  }
  for (const h of panelExt.handlers.get("after_provider_response") ?? []) {
    await h({ status: 200, headers: {} }, ctx);
  }
  const turn1EndEvent = {
    turnIndex: 1,
    message: {
      role: "assistant",
      provider: "openai",
      model: "gpt-4o",
      stopReason: "toolUse",
      usage: { input: 100, output: 50, cacheRead: 20, cacheWrite: 0, totalTokens: 170 },
      content: [
        { type: "thinking", thinking: `UNIQUE_THINKING_BODY ${SECRET_BEARER}` },
        { type: "text", text: "UNIQUE_ASSISTANT_REPLY_BODY" },
        { type: "toolCall", id: "tc-read-1", name: "read", arguments: { path: "src/app.mjs" } }
      ]
    },
    toolResults: [
      {
        role: "toolResult",
        toolCallId: "tc-read-1",
        toolName: "read",
        content: [{ type: "text", text: `UNIQUE_TOOL_RESULT_BODY ${SAMPLE_CODE}` }],
        isError: false
      }
    ],
    messageEntryId: "msg-entry-1",
    toolResultEntryIds: ["tool-entry-1"]
  };
  for (const h of reliabilityExt.handlers.get("turn_end") ?? []) await h(turn1EndEvent, ctx);
  for (const h of panelExt.handlers.get("turn_end") ?? []) await h(turn1EndEvent, ctx);

  // Turn 2: same system prompt -> HTTP 502 error without turn_end body
  for (const h of reliabilityExt.handlers.get("turn_start") ?? []) await h({ turnIndex: 2 }, ctx);
  for (const h of panelExt.handlers.get("turn_start") ?? []) await h({ turnIndex: 2 }, ctx);
  for (const h of panelExt.handlers.get("before_provider_request") ?? []) {
    await h(
      {
        payload: {
          model: "gpt-4o",
          messages: [
            { role: "system", content: `UNIQUE_SYSTEM_PROMPT_BODY ${SECRET_OPENAI}` },
            { role: "user", content: `UNIQUE_USER_PROMPT_BODY ${SAMPLE_CODE}` },
            { role: "assistant", content: "UNIQUE_ASSISTANT_REPLY_BODY" },
            { role: "user", content: "UNIQUE_TURN2_FOLLOWUP" }
          ]
        }
      },
      ctx
    );
  }
  for (const h of panelExt.handlers.get("after_provider_response") ?? []) {
    await h({ status: 502, headers: {} }, ctx);
  }

  const hub = getWorkspaceTelemetryHub(workspace);
  const memEvents = hub.query();
  const ro = openProjectTelemetryReadOnly({ cwd: workspace, storage: "workspace", homeDir });
  assert.equal(ro.exists, true);

  // events.jsonl & in-memory telemetry must remain strictly metadata-only!
  const allEventJson = `${JSON.stringify(memEvents)}\n${JSON.stringify(ro.events)}`;
  for (const forbidden of [
    "UNIQUE_SYSTEM_PROMPT_BODY",
    "UNIQUE_USER_PROMPT_BODY",
    "UNIQUE_THINKING_BODY",
    "UNIQUE_ASSISTANT_REPLY_BODY",
    "UNIQUE_TOOL_RESULT_BODY",
    "UNIQUE_TURN2_FOLLOWUP",
    "payload_secret_openai_9876543210",
    "payload_super_secret_bearer_xyz987"
  ]) {
    assert.equal(allEventJson.includes(forbidden), false, `events.jsonl must never contain ${forbidden}`);
  }

  // Pointers must exist on provider_response and turn_end
  const providerResponses = ro.events.filter((e) => e.event === "provider_response");
  assert.equal(providerResponses.length, 2);
  assert.ok(providerResponses[0].data.llmPayloadRecordId);
  assert.ok(providerResponses[0].data.systemPromptSha);
  assert.equal(providerResponses[1].data.systemPromptSha, providerResponses[0].data.systemPromptSha);

  const turnEnds = ro.events.filter((e) => e.event === "turn_end");
  assert.equal(turnEnds.length, 1);
  assert.equal(turnEnds[0].data.llmPayloadRecordId, providerResponses[0].data.llmPayloadRecordId);

  // Read back sidecar payload file
  const traceId = providerResponses[0].traceId;
  const sidecar = readTraceLlmPayloads({ dir: ro.dir, traceId, sessionId: "e2e-payload-sess" });
  assert.equal(sidecar.found, true);
  assert.equal(Object.keys(sidecar.systemPrompts).length, 1);
  const sysEntry = sidecar.systemPrompts[providerResponses[0].data.systemPromptSha];
  assert.match(sysEntry.text, /UNIQUE_SYSTEM_PROMPT_BODY/);
  assert.match(sysEntry.text, /\[REDACTED\]/);
  assert.doesNotMatch(sysEntry.text, /payload_secret_openai_9876543210/);

  assert.equal(sidecar.exchanges.length, 2);
  assert.equal(sidecar.exchanges[0].recordId, providerResponses[0].data.llmPayloadRecordId);
  assert.equal(sidecar.exchanges[0].httpStatus, 200);
  assert.equal(sidecar.exchanges[0].output.text, "UNIQUE_ASSISTANT_REPLY_BODY");
  assert.match(sidecar.exchanges[0].output.thinking, /UNIQUE_THINKING_BODY Bearer \[REDACTED\]/);
  assert.equal(sidecar.exchanges[0].output.toolCalls[0].name, "read");
  assert.match(sidecar.exchanges[0].output.toolResults[0].text, /UNIQUE_TOOL_RESULT_BODY/);
  assert.match(sidecar.exchanges[0].output.toolResults[0].text, /computeHash/);

  assert.equal(sidecar.exchanges[1].recordId, providerResponses[1].data.llmPayloadRecordId);
  assert.equal(sidecar.exchanges[1].newMessageStartIndex, 1);
  assert.equal(sidecar.exchanges[1].httpStatus, 502);
  assert.equal(sidecar.exchanges[1].stopReason, "error");
  assert.equal(sidecar.exchanges[1].output.error, "HTTP 502");

  for (const h of panelExt.handlers.get("session_shutdown") ?? []) await h({ reason: "quit" }, ctx);
  for (const h of reliabilityExt.handlers.get("session_shutdown") ?? []) await h({ reason: "quit" }, ctx);
});

test("long-task prefix-delta storage eliminates O(N^2) payload bloat while preserving exact reconstruction, compaction keyframes, and session isolation", (t) => {
  const dir = makeTmpDir(t, "equaxis-llm-delta-");
  const traceId = "c".repeat(32);
  const store = createLlmPayloadStore({ dir, mode: "redacted" });

  // 1) 50 轮持续增长的长任务 + 第 30 轮模拟上下文压缩重置前缀
  const history = [];
  let naiveFullChars = 0;
  for (let turn = 1; turn <= 50; turn += 1) {
    if (turn === 30) {
      history.length = 0;
      history.push({ role: "user", content: `[compacted summary at turn 30] ${"S".repeat(600)}` });
    }
    const secretTag = turn === 1 || turn === 35 ? ` ${SECRET_BEARER}` : "";
    history.push({ role: "user", content: `turn-${turn}-user-${"U".repeat(500)}${secretTag}` });
    history.push({ role: "assistant", content: `turn-${turn}-assistant-${"A".repeat(500)}` });
    for (const m of history) naiveFullChars += m.content.length;

    const req = store.recordRequest({
      traceId,
      sessionId: "sess-main",
      spanId: `span-${turn}`,
      turnIndex: turn,
      provider: "deepseek",
      model: "deepseek-v4-flash",
      payload: {
        system: "Long task system prompt.",
        messages: history.map((m) => ({ ...m }))
      }
    });
    assert.equal(req.ok, true);

    // 交错写入同一 traceId 下另一个子会话，验证 delta 链绝不跨 sessionId
    if (turn === 10 || turn === 20) {
      const subReq = store.recordRequest({
        traceId,
        sessionId: "sess-sub",
        spanId: `sub-span-${turn}`,
        turnIndex: turn,
        provider: "deepseek",
        model: "deepseek-v4-flash",
        payload: {
          system: "Subagent prompt.",
          messages: [{ role: "user", content: `sub-msg-${turn}` }]
        }
      });
      assert.equal(subReq.ok, true);
    }
  }

  const payloadFile = path.join(dir, "payloads", `${traceId}.jsonl`);
  const rawBytes = fs.statSync(payloadFile).size;
  // 50 轮未去重总字符 > 650 KB；增量前缀存储必须保持线性 O(N) 体积（显著低于 1/4 朴素全量体积）
  assert.ok(
    rawBytes < naiveFullChars * 0.25,
    `expected O(N) delta storage (< ${Math.round(naiveFullChars * 0.25)} bytes), got ${rawBytes} bytes`
  );

  const rawText = fs.readFileSync(payloadFile, "utf8");
  assert.equal(rawText.includes("payload_super_secret_bearer_xyz987"), false, "delta storage must not leak secrets");

  const reqLines = rawText
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l))
    .filter((l) => l.kind === "llm_request" && l.sessionId === "sess-main");
  assert.equal(reqLines.length, 50);
  assert.equal(reqLines[0].prefixFromRecordId, undefined, "turn 1 must be a full keyframe");
  assert.equal(reqLines[1].prefixFromRecordId, reqLines[0].recordId, "turn 2 must delta off turn 1");
  assert.equal(reqLines[1].prefixCount, 2);
  assert.equal(reqLines[1].messages.length, 2, "turn 2 on-disk line must store only the 2 delta messages");
  assert.equal(reqLines[29].prefixFromRecordId, undefined, "post-compaction turn 30 must write a fresh keyframe");
  assert.equal(reqLines[30].prefixFromRecordId, reqLines[29].recordId, "turn 31 must delta off post-compaction keyframe");

  // 只读还原主会话与子会话均必须精确重建完整 inputMessages、messageCount、newMessageStartIndex 与 redactedCount
  const mainRead = readTraceLlmPayloads({ dir, traceId, sessionId: "sess-main" });
  assert.equal(mainRead.found, true);
  assert.equal(mainRead.exchanges.length, 50);
  assert.equal(mainRead.exchanges[0].inputMessages.length, 2);
  assert.equal(mainRead.exchanges[0].redactedCount, 1);
  assert.equal(mainRead.exchanges[28].inputMessages.length, 58);
  assert.equal(mainRead.exchanges[28].messageCount, 58);
  assert.equal(mainRead.exchanges[28].newMessageStartIndex, 56);
  assert.equal(mainRead.exchanges[28].redactedCount, 1, "prefix redaction count must stay accurate across delta chain");
  assert.match(mainRead.exchanges[28].inputMessages[0].text, /^turn-1-user-/);
  assert.match(mainRead.exchanges[28].inputMessages[57].text, /^turn-29-assistant-/);

  // 压缩后的第 30 轮与后续第 50 轮完整还原
  assert.equal(mainRead.exchanges[29].inputMessages.length, 3);
  assert.equal(mainRead.exchanges[29].newMessageStartIndex, 0);
  assert.equal(mainRead.exchanges[29].redactedCount, 0);
  assert.equal(mainRead.exchanges[49].inputMessages.length, 43);
  assert.equal(mainRead.exchanges[49].newMessageStartIndex, 41);
  assert.equal(mainRead.exchanges[49].redactedCount, 1, "turn 35 secret must persist in redactedCount through turn 50");
  assert.match(mainRead.exchanges[49].inputMessages[0].text, /^\[compacted summary at turn 30\]/);
  assert.match(mainRead.exchanges[49].inputMessages[42].text, /^turn-50-assistant-/);

  const subRead = readTraceLlmPayloads({ dir, traceId, sessionId: "sess-sub" });
  assert.equal(subRead.found, true);
  assert.equal(subRead.exchanges.length, 2);
  assert.equal(subRead.exchanges[0].inputMessages[0].text, "sub-msg-10");
  assert.equal(subRead.exchanges[1].inputMessages[0].text, "sub-msg-20");
});

test("Wave 4: payload store prunes during same-file appends, enforces single-file byte cap, and harness-panel closes dangling activeLlmSpan on pre-header failure", async (t) => {
  // 1) 向同一活跃 Trace 文件持续追加（非 isNewFile）也必须按字节/周期触发目录裁剪，且受单文件上限保护防 OOM
  const capDir = makeTmpDir(t, "equaxis-llm-cap-");
  const store = createLlmPayloadStore({
    dir: capDir,
    mode: "raw",
    maxFiles: 50,
    maxDirBytes: 2900,
    maxFileBytes: 2200
  });
  const payloadsPath = path.join(capDir, "payloads");

  // 先写入两个较旧的 Trace 文件（合计 ~1700B，连同 active 首轮 ~700B 共 ~2400B <= 2600B）
  for (let i = 1; i <= 2; i += 1) {
    const oldTid = `old_trace_${i}`;
    store.recordRequest({
      traceId: oldTid,
      payload: { messages: [{ role: "user", content: `old-${i}-${"X".repeat(600)}` }] }
    });
    const f = path.join(payloadsPath, `${oldTid}.jsonl`);
    const ts = new Date(1_700_000_000_000 + i * 10_000);
    fs.utimesSync(f, ts, ts);
  }

  // 对同一个 activeTrace 连续追加多轮：第 1 次（isNewFile=true）不超 2600B 保留旧文件，第 2 次起（isNewFile=false）触发目录裁剪
  const activeTid = "active_long_trace";
  let sawTruncated = false;
  for (let turn = 1; turn <= 12; turn += 1) {
    const res = store.recordRequest({
      traceId: activeTid,
      sessionId: "sess-cap",
      turnIndex: turn,
      payload: { messages: [{ role: "user", content: `turn-${turn}-${"Y".repeat(450)}` }] }
    });
    if (turn === 1) {
      assert.equal(
        fs.existsSync(path.join(payloadsPath, "old_trace_1.jsonl")),
        true,
        "after initial new-file write (total <= maxDirBytes), old_trace_1 should still exist"
      );
    }
    if (res.truncated) sawTruncated = true;
  }

  const remaining = fs.readdirSync(payloadsPath).filter((n) => n.endsWith(".jsonl"));
  const activeSize = fs.statSync(path.join(payloadsPath, `${activeTid}.jsonl`)).size;
  assert.equal(sawTruncated, true, "single-file byte cap must trigger truncation on runaway trace file");
  assert.ok(activeSize <= 2200, `active trace file must stay <= maxFileBytes (2200), got ${activeSize}`);
  assert.equal(remaining.includes("old_trace_1.jsonl"), false, "same-file appends must still prune older trace files");

  // 2) harness-panel: 响应头返回前失败（有 before_provider_request 但无 after_provider_response）时，
  //    turn_end / session_start 的 resetActiveLlmPayloadState() 必须同步关闭悬空 activeLlmSpan 并清零 activeLlmStartedAt
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-panel-dangling-"));
  const workspace = path.join(base, "ws");
  const homeDir = path.join(base, "home");
  fs.mkdirSync(path.join(workspace, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, ".pi", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, observability: { storage: "workspace", captureLocalLlmIo: "redacted" } }),
    "utf8"
  );
  const prevHome = process.env.EQUAXIS_HOME;
  const prevCwd = process.cwd();
  process.env.EQUAXIS_HOME = homeDir;
  process.chdir(workspace);
  t.after(() => {
    process.chdir(prevCwd);
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    fs.rmSync(base, { recursive: true, force: true });
  });

  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "harness-panel.ts")],
    workspace,
    path.join(repoRoot, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  const panelExt = loaded.extensions.find((e) => path.basename(e.path) === "harness-panel.ts");
  assert.ok(panelExt, "harness-panel extension must load");

  const fire = async (eventName, eventPayload, ctx) => {
    for (const h of panelExt.handlers.get(eventName) ?? []) {
      await h(eventPayload, ctx);
    }
  };
  const ctx = {
    cwd: workspace,
    hasUI: false,
    mode: "rpc",
    model: { provider: "openai", id: "gpt-4o" },
    sessionManager: { getSessionId: () => "sess-preheader", getLeafId: () => "leaf-1" },
    ui: { setStatus() {}, setWidget() {}, notify() {} }
  };

  await fire("session_start", { reason: "startup" }, ctx);
  // 请求发起，但响应头返回前断连 -> 直接进入 turn_end（未触发 after_provider_response）
  await fire("turn_start", { turnIndex: 1 }, ctx);
  await fire("before_provider_request", { payload: { messages: [{ role: "user", content: "fail before headers" }] } }, ctx);
  await new Promise((r) => setTimeout(r, 30));
  await fire("turn_end", { turnIndex: 1, message: { stopReason: "error", errorMessage: "ECONNRESET before headers" } }, ctx);

  // 随后紧接着触发一次没有先经过 before_provider_request 的 after_provider_response（模拟异常乱序）
  // 因为 activeLlmStartedAt 已在 turn_end 被清零，durationMs 必须为 undefined 而非跨越之前停顿的畸变耗时
  await new Promise((r) => setTimeout(r, 50));
  await fire("after_provider_response", { status: 200 }, ctx);
  await fire("session_shutdown", { reason: "exit" }, ctx);

  const telEventsPath = path.join(workspace, ".equaxis", "runtime", "telemetry", "events.jsonl");
  const events = fs.readFileSync(telEventsPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const orphanResp = events.find((e) => e.source === "harness-panel" && e.event === "provider_response");
  assert.ok(orphanResp);
  assert.equal(
    orphanResp.durationMs,
    undefined,
    `activeLlmStartedAt must be reset on turn_end so stale start timestamp cannot distort durationMs (got ${orphanResp.durationMs})`
  );
  // 校验悬空 LLM span 已被关闭为 error 状态（而非泄漏或由 session_shutdown 补关）
  const spansPath = path.join(workspace, ".equaxis", "runtime", "telemetry", "spans.jsonl");
  if (fs.existsSync(spansPath)) {
    const spans = fs.readFileSync(spansPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const chatSpan = spans.find((s) => s.name === "chat gpt-4o");
    assert.ok(chatSpan, "pre-header failed chat span must be closed and flushed");
    assert.equal(chatSpan.status, "error");
    assert.match(chatSpan.statusMessage ?? "", /ECONNRESET before headers/);
  }
});

test("llm-payload-store resets writtenSystemPromptsByTrace when payload JSONL file is removed externally", (t) => {
  const dir = makeTmpDir(t, "equaxis-llm-reset-sys-");
  const store = createLlmPayloadStore({ dir, mode: "redacted" });
  const traceId = "trace-reset-sys-01";
  const payload = {
    system: "You are a concise verification assistant.",
    messages: [{ role: "user", content: "hello" }]
  };

  const first = store.recordRequest({ traceId, sessionId: "s1", provider: "openai", model: "gpt-4o", payload });
  assert.equal(first.ok, true);
  assert.ok(first.systemPromptSha);

  const traceFile = path.join(dir, "payloads", `${traceId}.jsonl`);
  assert.equal(fs.existsSync(traceFile), true);
  const firstLines = fs.readFileSync(traceFile, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(firstLines.some((entry) => entry.kind === "system_prompt"), true);

  // Delete the payload file to simulate external pruning/rotation
  fs.unlinkSync(traceFile);
  assert.equal(fs.existsSync(traceFile), false);

  const second = store.recordRequest({ traceId, sessionId: "s1", provider: "openai", model: "gpt-4o", payload });
  assert.equal(second.ok, true);
  const secondLines = fs.readFileSync(traceFile, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(
    secondLines.some((entry) => entry.kind === "system_prompt" && entry.sha256 === first.systemPromptSha),
    true,
    "recreated payload file must re-emit system_prompt record"
  );
});

