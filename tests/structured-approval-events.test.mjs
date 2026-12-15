import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import * as protocolIndex from "#protocol";
import * as approvalEventsProtocol from "#protocol/approval-events";
import {
  APPROVAL_PROTOCOL_VERSION,
  EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
  STRUCTURED_APPROVAL_KINDS,
  createApprovalRequestEvent,
  createSandboxEscalationEvent,
  encodeStructuredApprovalStatus,
  parseLegacyApprovalMeta,
  parseStructuredApprovalStatus,
  validateStructuredApprovalEvent
} from "#protocol/approval-events";
import {
  DESKTOP_IMPORT_REPO_MODULE_ALLOWLIST,
  checkArchitectureDeps,
  extractModuleSpecifiers
} from "../scripts/check-arch-deps.mjs";
import { resetTelemetryHubs } from "../src/extension-runtime-services.mjs";
import { resolveDefaultBashShell } from "#sandbox/session";
import { requestToolApproval } from "../src/harness/approval-flow.mjs";
import { initialHarnessState } from "../src/harness/session-state.mjs";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-struct-appr-home-");
});
test.after(async () => {
  await resetTelemetryHubs();
  await suiteHome?.restore();
});
import { trustWorkspace } from "../src/workspace-trust.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

test("packages/protocol/approval-events.mjs 零内部依赖、支持 require(esm) 与 #protocol 聚合导出一致", () => {
  const absFile = path.join(repoRoot, "packages", "protocol", "approval-events.mjs");
  const code = fs.readFileSync(absFile, "utf8");
  const specs = extractModuleSpecifiers(code, absFile);
  assert.ok(specs.length > 0, "approval-events.mjs 应仅导入 node:* 内建模块");
  for (const item of specs) {
    assert.equal(
      item.specifier.startsWith("node:"),
      true,
      `approval-events.mjs:${item.line} 禁止导入非 node:* 模块: ${item.specifier}`
    );
  }

  // 验证无 Top-Level Await，可被 Node 原生 createRequire 同步加载
  const req = createRequire(import.meta.url);
  const reqMod = req(absFile);
  assert.equal(reqMod.APPROVAL_PROTOCOL_VERSION, 1);
  assert.equal(reqMod.EQUAXIS_PROTOCOL_EVENT_STATUS_KEY, "equaxis.event");
  assert.equal(typeof reqMod.createApprovalRequestEvent, "function");
  assert.equal(typeof reqMod.createSandboxEscalationEvent, "function");
  assert.equal(typeof reqMod.validateStructuredApprovalEvent, "function");
  assert.equal(typeof reqMod.encodeStructuredApprovalStatus, "function");
  assert.equal(typeof reqMod.parseStructuredApprovalStatus, "function");
  assert.equal(typeof reqMod.parseLegacyApprovalMeta, "function");

  // 验证 #protocol 聚合导出与子路径导出完全一致
  assert.equal(protocolIndex.APPROVAL_PROTOCOL_VERSION, approvalEventsProtocol.APPROVAL_PROTOCOL_VERSION);
  assert.equal(
    protocolIndex.EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
    approvalEventsProtocol.EQUAXIS_PROTOCOL_EVENT_STATUS_KEY
  );
  assert.equal(protocolIndex.STRUCTURED_APPROVAL_KINDS, approvalEventsProtocol.STRUCTURED_APPROVAL_KINDS);
  assert.equal(protocolIndex.createApprovalRequestEvent, approvalEventsProtocol.createApprovalRequestEvent);
  assert.equal(protocolIndex.createSandboxEscalationEvent, approvalEventsProtocol.createSandboxEscalationEvent);
  assert.equal(
    protocolIndex.validateStructuredApprovalEvent,
    approvalEventsProtocol.validateStructuredApprovalEvent
  );
  assert.equal(
    protocolIndex.encodeStructuredApprovalStatus,
    approvalEventsProtocol.encodeStructuredApprovalStatus
  );
  assert.equal(
    protocolIndex.parseStructuredApprovalStatus,
    approvalEventsProtocol.parseStructuredApprovalStatus
  );
  assert.equal(protocolIndex.parseLegacyApprovalMeta, approvalEventsProtocol.parseLegacyApprovalMeta);

  // 验证 check-arch-deps 白名单与全仓边界检查通过
  assert.equal(DESKTOP_IMPORT_REPO_MODULE_ALLOWLIST.has("packages/protocol/approval-events.mjs"), true);
  const archReport = checkArchitectureDeps({ repoRoot });
  assert.equal(archReport.ok, true, JSON.stringify(archReport));
});

test("createApprovalRequestEvent / createSandboxEscalationEvent 构造、正则脱敏与有界截断", () => {
  assert.equal(APPROVAL_PROTOCOL_VERSION, 1);
  assert.equal(EQUAXIS_PROTOCOL_EVENT_STATUS_KEY, "equaxis.event");
  assert.deepEqual(STRUCTURED_APPROVAL_KINDS, ["approval.request", "sandbox.escalation"]);

  const fakeOpenAiKey = ["sk", "proj", "1234567890abcdef12345678"].join("-");
  const fakeAnthropicKey = ["sk", "ant", "api03", "abcdefghijklmnop1234"].join("-");
  const fakePem = [
    "-----BEGIN RSA PRIVATE KEY-----",
    "MIIBOgIBAAJBALeB1234567890secretkeybody",
    "-----END RSA PRIVATE KEY-----"
  ].join("\n");
  const fakeUri = "https://admin:super_secret_pw@registry.example.com/pkg";

  const apr = createApprovalRequestEvent({
    approvalId: "tc-redact-1\n\r\tignored-line",
    toolCallId: "tc-redact-1",
    toolName: "bash",
    risk: "high",
    reason: `curl with Bearer ${fakeOpenAiKey} and api_key=${fakeAnthropicKey}`,
    summary: `Key:\n${fakePem}\nURI: ${fakeUri}\nPayload: ${"x".repeat(2500)}`,
    rememberForSession: false,
    createdAt: "2026-12-04T12:00:00.000Z"
  });

  assert.equal(apr.version, 1);
  assert.equal(apr.kind, "approval.request");
  assert.equal(apr.isEscalation, false);
  assert.equal(apr.toolName, "bash");
  assert.equal(apr.risk, "high");
  assert.equal(apr.createdAt, "2026-12-04T12:00:00.000Z");
  assert.equal(apr.approvalId.includes("\n"), false);
  assert.equal(apr.reason.includes(fakeOpenAiKey), false);
  assert.equal(apr.reason.includes(fakeAnthropicKey), false);
  assert.match(apr.reason, /Bearer \[REDACTED\]/);
  assert.equal(apr.summary.includes("MIIBOgIBAAJBALeB"), false);
  assert.equal(apr.summary.includes("super_secret_pw"), false);
  assert.ok(apr.summary.length <= 1024);
  assert.ok(apr.reason.length <= 512);

  // 验证 UTF-16 代理对边界截断不会产生孤立高代理码位（\uFFFD）
  const emojiSummary = "🚀".repeat(700);
  const emojiEv = createApprovalRequestEvent({
    approvalId: "tc-emoji",
    toolName: "write",
    summary: emojiSummary
  });
  assert.ok(emojiEv.summary.length <= 1024);
  assert.equal(emojiEv.summary.includes("\uFFFD"), false);
  assert.equal(Buffer.from(emojiEv.summary, "utf8").toString("utf8"), emojiEv.summary);

  // 验证 Sandbox Escalation 事件字段覆盖（含从 kind=network 自动映射至 escalationKind）
  const esc = createSandboxEscalationEvent({
    id: "esc-net-01",
    kind: "network",
    toolCallId: "tc-net-01",
    reason: `Blocked outbound connection with Bearer ${fakeOpenAiKey}`,
    blockedTarget: "https://user:topsecret@api.example.com:443",
    currentTier: "os-sandbox",
    requestedTier: "os-sandbox",
    rememberForSession: true
  });
  assert.equal(esc.version, 1);
  assert.equal(esc.kind, "sandbox.escalation");
  assert.equal(esc.approvalId, "esc-net-01");
  assert.equal(esc.toolCallId, "tc-net-01");
  assert.equal(esc.toolName, "sandbox_escalation");
  assert.equal(esc.isEscalation, true);
  assert.equal(esc.escalationKind, "network");
  assert.equal(esc.currentTier, "os-sandbox");
  assert.equal(esc.requestedTier, "os-sandbox");
  assert.equal(esc.rememberForSession, true);
  assert.equal(esc.blockedTarget?.includes("topsecret"), false);
  assert.match(esc.blockedTarget ?? "", /https:\/\/user:\[REDACTED\]@api\.example\.com:443/);
  assert.equal(esc.reason.includes(fakeOpenAiKey), false);
});

test("validateStructuredApprovalEvent 与 encode/parseStructuredApprovalStatus 严格校验与安全防降级", () => {
  const validEsc = createSandboxEscalationEvent({
    approvalId: "esc-roundtrip-1",
    escalationKind: "filesystem",
    reason: "Write outside sandbox root",
    blockedTarget: "/etc/hosts",
    currentTier: "os-sandbox",
    requestedTier: "host",
    rememberForSession: false
  });

  const encoded = encodeStructuredApprovalStatus(validEsc);
  assert.ok(encoded.startsWith("equaxis.event:v1:"));

  const decoded = parseStructuredApprovalStatus(EQUAXIS_PROTOCOL_EVENT_STATUS_KEY, encoded);
  assert.deepEqual(decoded, validEsc);

  // 非协议 statusKey 或空状态文本必须返回 null
  assert.equal(parseStructuredApprovalStatus("equaxis", encoded), null);
  assert.equal(parseStructuredApprovalStatus("sandbox", encoded), null);
  assert.equal(parseStructuredApprovalStatus(EQUAXIS_PROTOCOL_EVENT_STATUS_KEY, undefined), null);
  assert.equal(parseStructuredApprovalStatus(EQUAXIS_PROTOCOL_EVENT_STATUS_KEY, ""), null);
  assert.equal(parseStructuredApprovalStatus(EQUAXIS_PROTOCOL_EVENT_STATUS_KEY, "   "), null);
  assert.equal(parseStructuredApprovalStatus(EQUAXIS_PROTOCOL_EVENT_STATUS_KEY, JSON.stringify(validEsc)), null);
  assert.equal(parseStructuredApprovalStatus(EQUAXIS_PROTOCOL_EVENT_STATUS_KEY, "equaxis.event:v1:{broken"), null);

  // 严禁将 sandbox.escalation 降级篡改为 isEscalation: false
  const downgraded = { ...validEsc, isEscalation: false };
  const downgradeCheck = validateStructuredApprovalEvent(downgraded);
  assert.equal(downgradeCheck.ok, false);
  assert.ok(downgradeCheck.errors.some((e) => e.includes("isEscalation")));
  assert.equal(
    parseStructuredApprovalStatus(
      EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
      `equaxis.event:v1:${JSON.stringify(downgraded)}`
    ),
    null
  );

  // 非法字段与缺失必要字段校验
  assert.equal(validateStructuredApprovalEvent(null).ok, false);
  assert.equal(validateStructuredApprovalEvent({ version: 99, kind: "approval.request", approvalId: "a", toolName: "bash" }).ok, false);
  assert.equal(validateStructuredApprovalEvent({ kind: "unknown", approvalId: "a", toolName: "bash" }).ok, false);
  assert.equal(validateStructuredApprovalEvent({ kind: "approval.request", approvalId: "  ", toolName: "bash" }).ok, false);
  assert.equal(validateStructuredApprovalEvent({ kind: "approval.request", approvalId: "a", toolName: "" }).ok, false);
  assert.equal(validateStructuredApprovalEvent({ kind: "approval.request", approvalId: "a", toolName: "bash", risk: "critical" }).ok, false);
  assert.equal(validateStructuredApprovalEvent({ kind: "approval.request", approvalId: "a", toolName: "bash", createdAt: "not-a-date" }).ok, false);

  // validateStructuredApprovalEvent 同时对直接输入的未脱敏对象执行脱敏与截断
  const sanitizedCheck = validateStructuredApprovalEvent({
    version: 1,
    kind: "approval.request",
    approvalId: "apr-sanitize-1",
    toolName: "bash",
    risk: "MEDIUM",
    reason: `Authorization: Bearer ${["sk", "live", "abcdef1234567890"].join("-")}`,
    summary: "s".repeat(1500)
  });
  assert.equal(sanitizedCheck.ok, true);
  assert.equal(sanitizedCheck.event?.risk, "medium");
  assert.equal(sanitizedCheck.event?.reason.includes("abcdef1234567890"), false);
  assert.ok((sanitizedCheck.event?.summary.length ?? 0) <= 1024);
});

test("parseLegacyApprovalMeta 单版本回退解析普通审批、沙箱提权与凭据脱敏", () => {
  const normal = parseLegacyApprovalMeta(
    "[approval:tc-leg-1] High-risk bash action: destructive delete",
    "rm -rf /tmp/x && curl -H 'Authorization: Bearer my-secret-token-12345'",
    "fallback-1"
  );
  assert.equal(normal.kind, "approval.request");
  assert.equal(normal.approvalId, "tc-leg-1");
  assert.equal(normal.toolCallId, "tc-leg-1");
  assert.equal(normal.toolName, "bash");
  assert.equal(normal.isEscalation, false);
  assert.equal(normal.summary.includes("my-secret-token-12345"), false);

  const esc = parseLegacyApprovalMeta(
    "[sandbox-escalation] [approval:tc-leg-esc] Sandbox Escalation (network)",
    "Allow outbound access to api.example.com?",
    "fallback-2"
  );
  assert.equal(esc.kind, "sandbox.escalation");
  assert.equal(esc.approvalId, "tc-leg-esc");
  assert.equal(esc.toolName, "sandbox_escalation");
  assert.equal(esc.isEscalation, true);
  assert.equal(esc.escalationKind, "network");
});

test("requestToolApproval 在调用 select 前通过 setStatus 发送结构化事件并在 finally 清理（含异常场景）", async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-flow-structured-"));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));

  const config = {
    traceDir: ".pi/runtime",
    approval: { webQueue: { enabled: false, timeoutMs: 5000 }, denyRephrase: false, batchPerTurn: false }
  };
  const state = initialHarnessState("enforce");
  const timeline = [];

  const ctx = {
    cwd: ws,
    hasUI: true,
    ui: {
      notify: () => {},
      setStatus: (key, text) => timeline.push({ op: "setStatus", key, text }),
      select: async (title) => {
        timeline.push({ op: "select", title });
        return "Approve this call";
      }
    }
  };

  const token = ["sk", "proj", "approvalflowsecret123456"].join("-");
  const res = await requestToolApproval({
    event: { toolCallId: "tc-flow-1", toolName: "bash", input: { command: `curl -H "Bearer ${token}" https://example.com` } },
    ctx,
    state,
    config,
    projectRoot: ws,
    classification: { risk: "high", reason: "network shell command", approval: true },
    decision: { toolCallId: "tc-flow-1", toolName: "bash" },
    trace: () => {},
    updateStatus: () => {}
  });

  assert.equal(res.approved, true);
  assert.equal(timeline.length, 4);
  assert.equal(timeline[0].op, "setStatus");
  assert.equal(timeline[0].key, EQUAXIS_PROTOCOL_EVENT_STATUS_KEY);
  assert.equal(timeline[1].op, "select");
  assert.equal(timeline[2].op, "setStatus");
  assert.equal(timeline[2].key, EQUAXIS_PROTOCOL_EVENT_STATUS_KEY);
  const resolved = parseStructuredApprovalStatus(timeline[2].key, timeline[2].text);
  assert.equal(resolved?.kind, "approval.resolved");
  assert.equal(resolved?.approvalId, "tc-flow-1");
  assert.equal(resolved?.outcome, "approved");
  assert.equal(timeline[3].op, "setStatus");
  assert.equal(timeline[3].key, EQUAXIS_PROTOCOL_EVENT_STATUS_KEY);
  assert.equal(timeline[3].text, undefined);

  const parsed = parseStructuredApprovalStatus(timeline[0].key, timeline[0].text);
  assert.ok(parsed);
  assert.equal(parsed.kind, "approval.request");
  assert.equal(parsed.approvalId, "tc-flow-1");
  assert.equal(parsed.toolCallId, "tc-flow-1");
  assert.equal(parsed.toolName, "bash");
  assert.equal(parsed.risk, "high");
  assert.equal(parsed.isEscalation, false);
  assert.equal(parsed.summary.includes(token), false);

  // select 抛错时安全捕获、复位 state.phase、记录审计且 finally 仍必须清理 status（P1-17）
  const errTimeline = [];
  const errTraceEvents = [];
  const errRes = await requestToolApproval({
    event: { toolCallId: "tc-flow-err", toolName: "write", input: { path: "a.txt" } },
    ctx: {
      cwd: ws,
      hasUI: true,
      ui: {
        notify: () => {},
        setStatus: (key, text) => errTimeline.push({ op: "setStatus", key, text }),
        select: async () => {
          errTimeline.push({ op: "select" });
          throw new Error("dialog aborted");
        }
      }
    },
    state,
    config,
    projectRoot: ws,
    classification: { risk: "medium", reason: "write outside", approval: true },
    decision: { toolCallId: "tc-flow-err" },
    trace: (_ctx, eventName, payload) => errTraceEvents.push({ eventName, payload }),
    updateStatus: () => {}
  });
  assert.equal(errRes.approved, false);
  assert.equal(errRes.outcome, "cancelled");
  assert.equal(errRes.block?.block, true);
  assert.match(errRes.block?.reason ?? "", /dialog aborted/);
  assert.equal(state.phase, "planning");
  assert.ok(
    errTraceEvents.some((e) => e.eventName === "approval_cancelled" && e.payload?.outcome === "cancelled"),
    "select 抛错必须记录 approval_cancelled 审计事件"
  );
  assert.equal(errTimeline[0].op, "setStatus");
  assert.equal(typeof errTimeline[0].text, "string");
  assert.equal(errTimeline[2].op, "setStatus");
  const errResolved = parseStructuredApprovalStatus(errTimeline[2].key, errTimeline[2].text);
  assert.equal(errResolved?.kind, "approval.resolved");
  assert.equal(errResolved?.outcome, "cancelled");
  assert.equal(errTimeline[3].op, "setStatus");
  assert.equal(errTimeline[3].text, undefined);
});

test(".pi/extensions/sandbox.ts 在 handleEscalation 调用 confirm 前发出 sandbox.escalation 结构化状态并在结束后发送 approval.resolved", async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sbx-structured-"));
  const prevCwd = process.cwd();
  const prevHome = process.env.EQUAXIS_HOME;
  const prevExecEnv = process.env.EQUAXIS_DESKTOP_EXECUTION_ENV;
  const prevDesktopPermMode = process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
  process.env.EQUAXIS_HOME = path.join(ws, ".equaxis-home");
  trustWorkspace(ws);
  delete process.env.EQUAXIS_DESKTOP_EXECUTION_ENV;
  delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;

  fs.mkdirSync(path.join(ws, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, ".pi", "equaxis.json"),
    JSON.stringify({
      schemaVersion: 1,
      sandbox: {
        enabled: true,
        defaultTier: "host",
        network: { policy: "allowlist", allowedHosts: ["allowed.example.com"] },
        escalation: { mode: "prompt", rememberApprovedHosts: false }
      }
    }),
    "utf8"
  );

  let sbxExt;
  t.after(async () => {
    process.chdir(prevCwd);
    for (const h of sbxExt?.handlers?.get("session_shutdown") ?? []) {
      await h({}, { cwd: ws, hasUI: false });
    }
    await resetTelemetryHubs();
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
    if (prevExecEnv === undefined) delete process.env.EQUAXIS_DESKTOP_EXECUTION_ENV;
    else process.env.EQUAXIS_DESKTOP_EXECUTION_ENV = prevExecEnv;
    if (prevDesktopPermMode === undefined) delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
    else process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = prevDesktopPermMode;
    try {
      fs.rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // catch-ok: Windows 子进程退出后临时目录句柄偶发短暂占用，最佳努力清理
    }
  });

  process.chdir(ws);
  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions", "sandbox.ts")],
    ws,
    path.join(ws, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  sbxExt = loaded.extensions.find((e) => path.basename(e.path) === "sandbox.ts");
  assert.ok(sbxExt);

  const uiTimeline = [];
  const ctx = {
    cwd: ws,
    hasUI: true,
    sessionManager: {
      getSessionId: () => "sbx-struct-sess",
      getBranch: () => [],
      getSessionFile: () => undefined
    },
    ui: {
      notify: () => {},
      setStatus: (key, text) => uiTimeline.push({ op: "setStatus", key, text }),
      confirm: async (title, body) => {
        uiTimeline.push({ op: "confirm", title, body });
        return false;
      }
    }
  };
  for (const h of sbxExt.handlers.get("session_start") ?? []) await h({ reason: "startup" }, ctx);

  const probeFile = path.join(ws, "probe-net.cjs");
  fs.writeFileSync(
    probeFile,
    [
      "const http = require('http');",
      "const u = new URL(process.env.HTTP_PROXY);",
      "const req = http.request({ host: u.hostname, port: u.port, path: 'http://blocked.example.com/' }, (r) => {",
      "  r.resume();",
      "  process.exit(r.statusCode === 200 ? 0 : 1);",
      "});",
      "req.on('error', () => process.exit(1));",
      "req.end();"
    ].join("\n"),
    "utf8"
  );
  const shellCfg = resolveDefaultBashShell();
  const exeToken = JSON.stringify(process.execPath.replace(/\\/g, "/"));
  const probeCmd =
    shellCfg.kind === "powershell" || shellCfg.kind === "pwsh"
      ? `& ${exeToken} "probe-net.cjs"`
      : `${exeToken} "probe-net.cjs"`;
  await sbxExt.tools.get("bash").definition.execute("tc-sbx-struct", { command: probeCmd }, undefined, undefined, ctx);

  const eventIdx = uiTimeline.findIndex(
    (entry) => entry.op === "setStatus" && entry.key === EQUAXIS_PROTOCOL_EVENT_STATUS_KEY && typeof entry.text === "string"
  );
  const confirmIdx = uiTimeline.findIndex((entry) => entry.op === "confirm");
  const resolvedIdx = uiTimeline.findIndex(
    (entry, idx) =>
      idx > confirmIdx &&
      entry.op === "setStatus" &&
      entry.key === EQUAXIS_PROTOCOL_EVENT_STATUS_KEY &&
      typeof entry.text === "string"
  );
  const unscopedClearIdx = uiTimeline.findIndex(
    (entry, idx) =>
      idx > confirmIdx &&
      entry.op === "setStatus" &&
      entry.key === EQUAXIS_PROTOCOL_EVENT_STATUS_KEY &&
      entry.text === undefined
  );

  assert.notEqual(eventIdx, -1, "expected equaxis.event setStatus before confirm");
  assert.notEqual(confirmIdx, -1, "expected confirm prompt");
  assert.ok(eventIdx < confirmIdx, "setStatus must be emitted before confirm");
  assert.ok(resolvedIdx > confirmIdx, "approval.resolved must be emitted after confirm");
  assert.equal(
    unscopedClearIdx,
    -1,
    "must not emit unscoped setStatus(undefined) that wipes sibling concurrent approvals"
  );

  const parsedEsc = parseStructuredApprovalStatus(uiTimeline[eventIdx].key, uiTimeline[eventIdx].text);
  assert.ok(parsedEsc);
  assert.equal(parsedEsc.kind, "sandbox.escalation");
  assert.equal(parsedEsc.isEscalation, true);
  assert.equal(parsedEsc.escalationKind, "network");
  assert.equal(parsedEsc.toolName, "sandbox_escalation");
  assert.equal(parsedEsc.toolCallId, "tc-sbx-struct");
  assert.equal(parsedEsc.rememberForSession, false);
  assert.match(parsedEsc.blockedTarget ?? "", /blocked\.example\.com/);

  const parsedResolved = parseStructuredApprovalStatus(uiTimeline[resolvedIdx].key, uiTimeline[resolvedIdx].text);
  assert.ok(parsedResolved);
  assert.equal(parsedResolved.kind, "approval.resolved");
  assert.equal(parsedResolved.approvalId, parsedEsc.approvalId);
  assert.equal(parsedResolved.toolCallId, "tc-sbx-struct");
  assert.equal(parsedResolved.toolName, "sandbox_escalation");
  assert.equal(parsedResolved.outcome, "denied");
});

test("hub-daemon rpc-helpers 解析 equaxis.event:v1: 与 Medium/Low 风险并在 PiRpcSessionBackend setMode 时下发 /mode", async (t) => {
  const { parseApprovalMetaFallback, parseStructuredStatusApproval } = await import(
    "../src/hub-daemon/rpc-helpers.mjs"
  );
  const { createDefaultPiRpcSessionBackend } = await import("../src/hub-daemon/pi-rpc-backend.mjs");

  const encoded = encodeStructuredApprovalStatus(
    createApprovalRequestEvent({
      approvalId: "apr-v1-med",
      toolCallId: "tc-med-9",
      toolName: "mcp__github__list_prs",
      risk: "medium",
      reason: "External MCP read",
      summary: "mcp__github__list_prs (list PRs)",
      rememberForSession: true
    })
  );
  const decoded = parseStructuredStatusApproval(encoded);
  assert.ok(decoded);
  assert.equal(decoded.approvalId, "apr-v1-med");
  assert.equal(decoded.toolName, "mcp__github__list_prs");
  assert.equal(decoded.risk, "medium");

  const medFallback = parseApprovalMetaFallback(
    "[approval:tc-2] Medium-risk web_crawl action: external domain",
    "Crawl docs"
  );
  assert.equal(medFallback.risk, "medium");
  assert.equal(medFallback.toolName, "web_crawl");

  const lowFallback = parseApprovalMetaFallback("Low-risk read action: check readme", "");
  assert.equal(lowFallback.risk, "low");
  assert.equal(lowFallback.toolName, "read");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-hub-setmode-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const mockCli = path.join(tmpDir, "mock-mode-cli.mjs");
  fs.writeFileSync(
    mockCli,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === "get_commands") {
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "get_commands", success: true, data: { commands: [{ name: "mode" }] } }) + "\\n");
    return;
  }
  if (cmd.type === "prompt" && String(cmd.message).startsWith("/mode ")) {
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "extension_ui_request", id: "st-1", method: "setStatus", statusKey: "equaxis.event", statusText: ${JSON.stringify(encoded)} }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "extension_ui_request", id: "sel-1", method: "select", title: "[approval:apr-v1-med] Medium-risk mcp__github__list_prs action", message: "Inspect PR", options: ["Approve this call", "Deny"] }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: cmd.type, success: true }) + "\\n");
});
`.trim(),
    "utf8"
  );

  const events = [];
  const backend = createDefaultPiRpcSessionBackend({ cliPath: mockCli });
  backend.onEvent((ev) => events.push(ev));
  t.after(() => backend.stop().catch(() => {}));

  await backend.start({ sessionId: "sess-mode", cwd: tmpDir, permissionMode: "default" });
  const synced = await backend.setMode("acceptEdits");
  assert.equal(synced, true);
  await new Promise((r) => setTimeout(r, 80));

  const aprEvent = events.find((e) => e.type === "approval_requested");
  assert.ok(aprEvent, "expected approval_requested event after setMode");
  assert.equal(aprEvent.approval.id, "apr-v1-med");
  assert.equal(aprEvent.approval.risk, "medium");
  assert.equal(aprEvent.approval.toolName, "mcp__github__list_prs");
  await backend.stop();
});
