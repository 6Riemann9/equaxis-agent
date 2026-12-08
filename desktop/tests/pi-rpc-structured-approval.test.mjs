import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const {
  EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
  createApprovalRequestEvent,
  createApprovalResolvedEvent,
  createSandboxEscalationEvent,
  encodeStructuredApprovalStatus
} = await import(
  pathToFileURL(path.join(repoRoot, "packages", "protocol", "approval-events.mjs")).href
);
const {
  addSessionApprovalRule,
  listSessionApprovalRules,
  revokeSessionApprovalRule
} = await import(
  pathToFileURL(path.join(repoRoot, "src", "harness", "approval-rules.mjs")).href
);

const RETRYABLE_RM_CODES = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]);

async function removeDirWithRetry(dirPath, maxAttempts = 14) {
  if (!dirPath) return;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await fs.promises.rm(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = err && typeof err === "object" ? err.code : "";
      if (code === "ENOENT") return;
      if (!RETRYABLE_RM_CODES.has(code) || attempt === maxAttempts - 1) throw err;
      await new Promise((resolve) => setTimeout(resolve, Math.min(200, 25 * (attempt + 1))));
    }
  }
}

// 严禁修改 desktop/tests/load-main.mjs：测试内独立使用 esbuild 编译至 os.tmpdir()
const tmpBuildDir = fs.mkdtempSync(
  path.join(os.tmpdir(), `equaxis-pi-rpc-struct-appr-${process.pid}-`)
);

after(async () => {
  await removeDirWithRetry(tmpBuildDir);
});

await build({
  entryPoints: [path.join(desktopRoot, "src", "main", "pi-rpc-adapter.ts")],
  outdir: tmpBuildDir,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  splitting: false,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["electron", "ws", "@earendil-works/*", "fsevents"],
  logLevel: "silent"
});

const piRpcAdapterMod = await import(
  pathToFileURL(path.join(tmpBuildDir, "pi-rpc-adapter.mjs")).href
);
const {
  PiRpcAdapter,
  getApprovalEventsProtocolDiagnostics,
  getApprovalEventsProtocolSource,
  isApprovalEventsProtocolLoaded,
  preloadApprovalEventsProtocol
} = piRpcAdapterMod;

function createFakeRpc(writtenLines) {
  let listener = null;
  return {
    process: {
      pid: 0,
      stdin: {
        writable: true,
        destroyed: false,
        write: (chunk) => writtenLines.push(JSON.parse(String(chunk).trim()))
      },
      once: () => {}
    },
    start: async () => {},
    stop: async () => {},
    onEvent: (cb) => {
      listener = cb;
      return () => {
        listener = null;
      };
    },
    emitFake: (ev) => listener?.(ev),
    getStderr: () => "",
    prompt: async () => "started",
    abort: async () => {},
    compact: async () => ({}),
    setModel: async (provider, id) => ({ provider, id }),
    setThinkingLevel: async () => {},
    getState: async () => ({}),
    getAvailableModels: async () => [],
    getCommands: async () => []
  };
}

test("PiRpcAdapter 命中 packages/protocol/approval-events.mjs 单一事实源并彻底移除手写 parseApprovalMeta", async () => {
  const sourceCode = fs.readFileSync(
    path.join(desktopRoot, "src", "main", "pi-rpc-adapter.ts"),
    "utf8"
  );
  assert.equal(
    /\bfunction\s+parseApprovalMeta\b/.test(sourceCode),
    false,
    "pi-rpc-adapter.ts 必须彻底删除原手写 parseApprovalMeta 函数"
  );

  const preloaded = await preloadApprovalEventsProtocol(repoRoot);
  assert.equal(preloaded, true);
  assert.equal(isApprovalEventsProtocolLoaded(repoRoot), true);
  assert.equal(getApprovalEventsProtocolSource(repoRoot), "packages/protocol/approval-events.mjs");
  assert.equal(
    getApprovalEventsProtocolDiagnostics(repoRoot).modulePath,
    path.join(repoRoot, "packages", "protocol", "approval-events.mjs")
  );
});

test("结构化 sandbox.escalation 在 auto 模式下即使无标题标志也严禁自动批准，仅沙箱内 bypass 放行", async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-rpc-stealth-esc-"));
  t.after(async () => removeDirWithRetry(ws));

  const stealthEscalation = createSandboxEscalationEvent({
    approvalId: "esc-stealth-01",
    toolCallId: "tc-stealth-01",
    reason: "Sandbox denied outbound request to api.partner.dev",
    summary: "Allow outbound network access to api.partner.dev?",
    escalationKind: "network",
    blockedTarget: "api.partner.dev:443",
    currentTier: "os-sandbox",
    requestedTier: "os-sandbox"
  });

  // 1) auto 模式下发送无 [sandbox-escalation] 文案的 confirm，依赖结构化事件阻断自动批准
  const autoWrites = [];
  const autoRpc = createFakeRpc(autoWrites);
  const autoEvents = [];
  const adapterAuto = new PiRpcAdapter({
    repoRoot,
    sandboxed: false,
    loadPiModule: async () => ({ RpcClient: function () { return autoRpc; } })
  });
  adapterAuto.onEvent((ev) => autoEvents.push(ev));
  t.after(() => adapterAuto.stop());

  await adapterAuto.start({ sessionId: "s-auto-esc", cwd: ws, permissionMode: "auto" });

  // 混入无关 statusKey，不得干扰结构化队列
  autoRpc.emitFake({
    type: "extension_ui_request",
    id: "st-noise",
    method: "setStatus",
    statusKey: "equaxis",
    statusText: "Equaxis enforce · planning"
  });
  autoRpc.emitFake({
    type: "extension_ui_request",
    id: "st-esc",
    method: "setStatus",
    statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
    statusText: encodeStructuredApprovalStatus(stealthEscalation)
  });
  autoRpc.emitFake({
    type: "extension_ui_request",
    id: "req-stealth-confirm",
    method: "confirm",
    title: "Confirmation required",
    message: "Proceed with operation?"
  });

  assert.equal(autoWrites.length, 0, "auto 模式下结构化 sandbox.escalation 严禁自动放行");
  const pending = adapterAuto.getPendingApprovals();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, "esc-stealth-01");
  assert.equal(pending[0].toolName, "sandbox_escalation");
  assert.equal(pending[0].summary, "Allow outbound network access to api.partner.dev?");

  const reqEvt = autoEvents.find((ev) => ev.type === "approval_requested");
  assert.equal(reqEvt?.approval.id, "esc-stealth-01");

  assert.equal(adapterAuto.resolveApprovalDialog("esc-stealth-01", "approve"), true);
  assert.deepEqual(autoWrites[0], {
    type: "extension_ui_response",
    id: "req-stealth-confirm",
    confirmed: true
  });

  // 2) 非沙箱宿主 bypass 模式同样严禁自动批准
  const hostBypassWrites = [];
  const hostBypassRpc = createFakeRpc(hostBypassWrites);
  const adapterHostBypass = new PiRpcAdapter({
    repoRoot,
    isSandboxed: () => false,
    loadPiModule: async () => ({ RpcClient: function () { return hostBypassRpc; } })
  });
  t.after(() => adapterHostBypass.stop());
  await adapterHostBypass.start({ sessionId: "s-host-bypass", cwd: ws, permissionMode: "bypass" });
  hostBypassRpc.emitFake({
    type: "extension_ui_request",
    id: "st-host-byp",
    method: "setStatus",
    statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
    statusText: encodeStructuredApprovalStatus(stealthEscalation)
  });
  hostBypassRpc.emitFake({
    type: "extension_ui_request",
    id: "req-host-byp",
    method: "confirm",
    title: "Plain prompt",
    message: "Allow?"
  });
  assert.equal(hostBypassWrites.length, 0);
  assert.equal(adapterHostBypass.getPendingApprovals().length, 1);

  // 3) 真正隔离沙箱内的 bypass 允许自动放行
  const sbxBypassWrites = [];
  const sbxBypassRpc = createFakeRpc(sbxBypassWrites);
  const adapterSbxBypass = new PiRpcAdapter({
    repoRoot,
    isSandboxed: () => true,
    loadPiModule: async () => ({ RpcClient: function () { return sbxBypassRpc; } })
  });
  t.after(() => adapterSbxBypass.stop());
  await adapterSbxBypass.start({ sessionId: "s-sbx-bypass", cwd: ws, permissionMode: "bypass" });
  sbxBypassRpc.emitFake({
    type: "extension_ui_request",
    id: "st-sbx-byp",
    method: "setStatus",
    statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
    statusText: encodeStructuredApprovalStatus(stealthEscalation)
  });
  sbxBypassRpc.emitFake({
    type: "extension_ui_request",
    id: "req-sbx-byp",
    method: "confirm",
    title: "Plain prompt",
    message: "Allow?"
  });
  assert.deepEqual(sbxBypassWrites[0], {
    type: "extension_ui_response",
    id: "req-sbx-byp",
    confirmed: true
  });
});

test("结构化队列支持按 approvalId 精确匹配、队首回退、空 statusText 清理、容量上限与协议层回退", async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-rpc-queue-match-"));
  t.after(async () => removeDirWithRetry(ws));

  const writes = [];
  const rpc = createFakeRpc(writes);
  const adapter = new PiRpcAdapter({
    repoRoot,
    sandboxed: false,
    loadPiModule: async () => ({ RpcClient: function () { return rpc; } })
  });
  t.after(() => adapter.stop());

  await adapter.start({ sessionId: "s-queue", cwd: ws, permissionMode: "default" });

  // 1) 并发入队 apr-a 与 apr-b，先到达 [approval:apr-b] 必须优先匹配 apr-b
  const evA = createApprovalRequestEvent({
    approvalId: "apr-a",
    toolCallId: "apr-a",
    toolName: "write",
    risk: "medium",
    reason: "Write file A",
    summary: "src/a.ts"
  });
  const evB = createApprovalRequestEvent({
    approvalId: "apr-b",
    toolCallId: "apr-b",
    toolName: "bash",
    risk: "high",
    reason: "Run command B",
    summary: "npm run build"
  });
  rpc.emitFake({
    type: "extension_ui_request",
    id: "st-a",
    method: "setStatus",
    statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
    statusText: encodeStructuredApprovalStatus(evA)
  });
  rpc.emitFake({
    type: "extension_ui_request",
    id: "st-b",
    method: "setStatus",
    statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
    statusText: encodeStructuredApprovalStatus(evB)
  });

  rpc.emitFake({
    type: "extension_ui_request",
    id: "req-select-b",
    method: "select",
    title: "[approval:apr-b] Choose",
    options: ["Approve this call", "Deny this call"]
  });
  // 紧接着到达无任何 tag 的 confirm，应消费剩余队首 apr-a
  rpc.emitFake({
    type: "extension_ui_request",
    id: "req-confirm-a",
    method: "confirm",
    title: "Opaque prompt",
    message: "Proceed?"
  });

  const pending = adapter.getPendingApprovals();
  assert.equal(pending.length, 2);
  const itemB = pending.find((p) => p.id === "apr-b");
  const itemA = pending.find((p) => p.id === "apr-a");
  assert.equal(itemB?.toolName, "bash");
  assert.equal(itemB?.risk, "high");
  assert.equal(itemB?.summary, "npm run build");
  assert.equal(itemA?.toolName, "write");
  assert.equal(itemA?.risk, "medium");
  assert.equal(itemA?.summary, "src/a.ts");

  adapter.resolveApprovalDialog("apr-b", "approve");
  adapter.resolveApprovalDialog("apr-a", "deny");

  // 2) statusText 为空或 undefined 时清理待消费结构化事件，后续 confirm 走协议层 parseLegacyApprovalMeta 回退
  rpc.emitFake({
    type: "extension_ui_request",
    id: "st-cleared",
    method: "setStatus",
    statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
    statusText: encodeStructuredApprovalStatus(evA)
  });
  rpc.emitFake({
    type: "extension_ui_request",
    id: "st-clear-empty",
    method: "setStatus",
    statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
    statusText: undefined
  });
  // 损坏的 statusText 跳过，不破坏正常状态
  rpc.emitFake({
    type: "extension_ui_request",
    id: "st-corrupt",
    method: "setStatus",
    statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
    statusText: "equaxis.event:v1:{corrupt"
  });
  rpc.emitFake({
    type: "extension_ui_request",
    id: "req-legacy",
    method: "confirm",
    title: "[approval:legacy-1] Legacy dialog",
    message: "Legacy summary"
  });

  const legacyPending = adapter.getPendingApprovals();
  assert.equal(legacyPending.length, 1);
  assert.equal(legacyPending[0].id, "legacy-1");
  assert.equal(legacyPending[0].summary, "Legacy summary");
  adapter.resolveApprovalDialog("legacy-1", "approve");

  // 3) 大量连续 setStatus 不超过容量上限（32），且保留最新事件
  for (let i = 0; i < 45; i += 1) {
    rpc.emitFake({
      type: "extension_ui_request",
      id: `st-flood-${i}`,
      method: "setStatus",
      statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
      statusText: encodeStructuredApprovalStatus(
        createApprovalRequestEvent({
          approvalId: `apr-flood-${i}`,
          toolName: "bash",
          summary: `cmd-${i}`
        })
      )
    });
  }
  rpc.emitFake({
    type: "extension_ui_request",
    id: "req-flood-latest",
    method: "select",
    approvalId: "apr-flood-44",
    title: "Flood check",
    options: ["Approve this call", "Deny this call"]
  });
  assert.equal(adapter.getPendingApprovals()[0]?.id, "apr-flood-44");
});

test("脱离根仓（repoRoot 指向不存在目录）时安全兜底可用且保持相同安全边界", async (t) => {
  const missingRepoRoot = path.join(os.tmpdir(), `equaxis-missing-root-${process.pid}-${Date.now()}`);
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-rpc-offline-fallback-"));
  t.after(async () => removeDirWithRetry(ws));

  assert.equal(await preloadApprovalEventsProtocol(missingRepoRoot), false);
  assert.equal(getApprovalEventsProtocolSource(missingRepoRoot), "fallback");

  const writes = [];
  const rpc = createFakeRpc(writes);
  const adapter = new PiRpcAdapter({
    repoRoot: missingRepoRoot,
    sandboxed: false,
    loadPiModule: async () => ({ RpcClient: function () { return rpc; } })
  });
  t.after(() => adapter.stop());

  await adapter.start({ sessionId: "s-offline", cwd: ws, permissionMode: "auto" });

  const secret = ["sk", "proj", "offlinefallbacksecret123"].join("-");
  const esc = createSandboxEscalationEvent({
    approvalId: "esc-offline-1",
    escalationKind: "filesystem",
    reason: `Blocked write with Bearer ${secret}`,
    summary: `Allow host write with Bearer ${secret}?`
  });

  rpc.emitFake({
    type: "extension_ui_request",
    id: "st-off",
    method: "setStatus",
    statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
    statusText: encodeStructuredApprovalStatus(esc)
  });
  rpc.emitFake({
    type: "extension_ui_request",
    id: "req-off",
    method: "confirm",
    title: "Plain confirm",
    message: "Proceed?"
  });

  // 离线兜底也必须在 auto 模式下阻断结构化 sandbox.escalation 并完成凭据脱敏
  assert.equal(writes.length, 0);
  const pending = adapter.getPendingApprovals();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, "esc-offline-1");
  assert.equal(pending[0].summary.includes(secret), false);
});

test("真实子进程 stdio RPC 端到端链路：requestToolApproval -> setStatus(equaxis.event) -> PiRpcAdapter -> extension_ui_response", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-rpc-real-flow-"));
  const mockCliPath = path.join(tempDir, "real-approval-flow-rpc.mjs");
  const approvalFlowUrl = pathToFileURL(path.join(repoRoot, "src", "harness", "approval-flow.mjs")).href;
  const sessionStateUrl = pathToFileURL(path.join(repoRoot, "src", "harness", "session-state.mjs")).href;
  const resultPath = path.join(tempDir, "approval-outcome.json");

  fs.writeFileSync(
    mockCliPath,
    `
import fs from "node:fs";
import readline from "node:readline";
import { requestToolApproval } from ${JSON.stringify(approvalFlowUrl)};
import { initialHarnessState } from ${JSON.stringify(sessionStateUrl)};

const pendingDialogs = new Map();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

const ctx = {
  cwd: process.cwd(),
  hasUI: true,
  ui: {
    notify: (message, notifyType) => {
      send({ type: "extension_ui_request", id: "n-" + Date.now(), method: "notify", message, notifyType });
    },
    setStatus: (statusKey, statusText) => {
      send({ type: "extension_ui_request", id: "st-" + Date.now(), method: "setStatus", statusKey, statusText });
    },
    select: (title, options, opts) => {
      const id = "dlg-" + Date.now();
      return new Promise((resolve) => {
        pendingDialogs.set(id, (resp) => {
          resolve(resp.cancelled ? undefined : resp.value);
        });
        send({ type: "extension_ui_request", id, method: "select", title, options, timeout: opts?.timeout });
      });
    }
  }
};

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "extension_ui_response") {
    const resolver = pendingDialogs.get(msg.id);
    if (resolver) {
      pendingDialogs.delete(msg.id);
      resolver(msg);
    }
    return;
  }
  if (msg.type === "prompt") {
    send({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    send({ type: "agent_start" });
    const state = initialHarnessState("enforce");
    const outcome = await requestToolApproval({
      event: { toolCallId: "tc-real-rpc-1", toolName: "bash", input: { command: "rm -rf /tmp/demo" } },
      ctx,
      state,
      config: { traceDir: ".pi/runtime", approval: { webQueue: { enabled: false, timeoutMs: 5000 } } },
      projectRoot: process.cwd(),
      classification: { risk: "high", reason: "destructive command", approval: true },
      decision: { toolCallId: "tc-real-rpc-1", toolName: "bash" },
      trace: () => {},
      updateStatus: () => {}
    });
    fs.writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify(outcome), "utf8");
    send({ type: "agent_end" });
    send({ type: "agent_settled" });
    return;
  }
  send({ id: msg.id, type: "response", command: msg.type, success: true, data: {} });
});
    `.trim(),
    "utf8"
  );

  const adapter = new PiRpcAdapter({
    repoRoot,
    cliPath: mockCliPath,
    sandboxed: false
  });
  const events = [];
  adapter.onEvent((ev) => events.push(ev));
  t.after(async () => {
    await adapter.stop();
    await removeDirWithRetry(tempDir);
  });

  await adapter.start({
    sessionId: "real-flow-rpc-sess",
    cwd: tempDir,
    permissionMode: "default"
  });
  await adapter.prompt({ message: "trigger real approval-flow" });

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && adapter.getPendingApprovals().length === 0) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const pending = adapter.getPendingApprovals();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, "tc-real-rpc-1");
  assert.equal(pending[0].toolName, "bash");
  assert.equal(pending[0].summary, "rm -rf /tmp/demo");

  assert.equal(adapter.resolveApprovalDialog("tc-real-rpc-1", "approve"), true);

  while (Date.now() < deadline && !fs.existsSync(resultPath)) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const outcome = JSON.parse(fs.readFileSync(resultPath, "utf8"));
  assert.equal(outcome.approved, true);
});

test("[P0-07] staged approval events never hijack ask_user dialogs and are cleared on approval.resolved", async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-rpc-ask-user-iso-"));
  t.after(async () => removeDirWithRetry(ws));

  const writes = [];
  const rpc = createFakeRpc(writes);
  const adapter = new PiRpcAdapter({
    repoRoot,
    sandboxed: false,
    loadPiModule: async () => ({ RpcClient: function () { return rpc; } })
  });
  const events = [];
  adapter.onEvent((ev) => events.push(ev));
  t.after(() => adapter.stop());

  await adapter.start({ sessionId: "s-ask-iso", cwd: ws, permissionMode: "plan" });

  // 1) 暂存待审批事件，随后先后触发 select ask_user（无 tool_start 与有 tool_start），都不得吞并队列
  const aprEv = createApprovalRequestEvent({
    approvalId: "apr-stay-1",
    toolCallId: "apr-stay-1",
    toolName: "bash",
    risk: "high",
    reason: "Run dangerous cmd",
    summary: "rm -rf /tmp/x"
  });
  rpc.emitFake({
    type: "extension_ui_request",
    id: "st-stay-1",
    method: "setStatus",
    statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
    statusText: encodeStructuredApprovalStatus(aprEv)
  });

  rpc.emitFake({
    type: "extension_ui_request",
    id: "ask-sel-1",
    method: "select",
    title: "Select target database",
    options: ["PostgreSQL", "SQLite"]
  });
  rpc.emitFake({
    type: "tool_execution_start",
    toolCallId: "tc-ask-run",
    toolName: "ask_user",
    args: { question: "Proceed?" }
  });
  rpc.emitFake({
    type: "extension_ui_request",
    id: "ask-cfm-1",
    method: "confirm",
    title: "Confirm preference",
    message: "Use TypeScript?"
  });

  // plan 模式下 ask_user 绝不能被当作审批拦截
  assert.equal(writes.length, 0);
  const pending = adapter.getPendingApprovals();
  assert.equal(pending.length, 2);
  assert.equal(pending[0].interactionKind, "ask_user");
  assert.equal(pending[1].interactionKind, "ask_user");

  assert.equal(adapter.resolveApprovalDialog("ask-sel-1", "approve", "PostgreSQL"), true);
  assert.equal(adapter.resolveApprovalDialog("ask-cfm-1", "approve"), true);

  // 2) 仍保留着的 apr-stay-1 在随后真正到达时可被完整匹配（未受 ask_user 干扰）
  rpc.emitFake({
    type: "tool_execution_end",
    toolCallId: "tc-ask-run",
    toolName: "ask_user",
    result: { content: [{ type: "text", text: "done" }] },
    isError: false
  });
  rpc.emitFake({
    type: "extension_ui_request",
    id: "req-stay-1",
    method: "select",
    title: "[approval:apr-stay-1] High-risk bash action",
    options: ["Approve this call", "Deny this call"]
  });
  const blockedStayNotice = events.filter((e) => e.type === "system_notice").at(-1);
  assert.ok(blockedStayNotice?.message.includes("rm -rf /tmp/x"));

  // 发送 approval.resolved 清理队列后，不透明 confirm 不得再拾取 apr-stay-2
  const aprEv2 = createApprovalRequestEvent({
    approvalId: "apr-stay-2",
    toolCallId: "apr-stay-2",
    toolName: "bash",
    risk: "high",
    reason: "Deploy",
    summary: "npm run deploy"
  });
  rpc.emitFake({
    type: "extension_ui_request",
    id: "st-stay-2",
    method: "setStatus",
    statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
    statusText: encodeStructuredApprovalStatus(aprEv2)
  });
  rpc.emitFake({
    type: "extension_ui_request",
    id: "st-res-2",
    method: "setStatus",
    statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
    statusText: encodeStructuredApprovalStatus(
      createApprovalResolvedEvent({
        approvalId: "apr-stay-2",
        toolCallId: "apr-stay-2",
        toolName: "bash",
        outcome: "approved",
        reason: "Resolved externally"
      })
    )
  });
  rpc.emitFake({
    type: "extension_ui_request",
    id: "req-after-res-2",
    method: "confirm",
    title: "Plain check",
    message: "Continue?"
  });
  assert.equal(
    events.some((e) => e.type === "system_notice" && e.message.includes("npm run deploy")),
    false
  );
  const afterResItem = adapter.getPendingApprovals().find((p) => p.id === "req-after-res-2");
  assert.equal(afterResItem?.interactionKind, "ask_user");
  assert.equal(afterResItem?.summary, "Continue?");
});

test("[P0-07] session approval rule revocation syncs by shared signature and handles isRunning queue/flush", async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-rpc-rule-revoke-"));
  t.after(async () => removeDirWithRetry(ws));

  const writes = [];
  const rpcPrompts = [];
  let rejectWhileBusy = false;
  const baseRpc = createFakeRpc(writes);
  const rpc = {
    ...baseRpc,
    getCommands: async () => [{ name: "approval-rules", description: "Manage rules", source: "extension" }],
    prompt: async (msg) => {
      if (rejectWhileBusy && String(msg).startsWith("/approval-rules")) {
        throw new Error("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp').");
      }
      rpcPrompts.push(String(msg));
      return "handled";
    }
  };

  const adapter = new PiRpcAdapter({
    repoRoot,
    sandboxed: false,
    loadPiModule: async () => ({ RpcClient: function () { return rpc; } })
  });
  t.after(() => adapter.stop());

  await adapter.start({ sessionId: "s-revoke", cwd: ws, permissionMode: "default" });

  // 1) 在 Harness 侧与 Desktop 侧各自记录同 signature 的规则（ID 前缀分别为 sar- 与 sar_）
  const harnessState = { sessionApprovalRules: [] };
  const harnessRule = addSessionApprovalRule(harnessState, {
    toolName: "bash",
    signature: "bash:git push",
    summary: "git push origin feature"
  });
  assert.ok(harnessRule.id.startsWith("sar-"));

  const ev1 = createApprovalRequestEvent({
    approvalId: "apr-sig-1",
    toolCallId: "apr-sig-1",
    toolName: "bash",
    risk: "high",
    reason: "Push to remote",
    summary: "git push origin feature",
    sessionSignature: "bash:git push"
  });
  rpc.emitFake({
    type: "extension_ui_request",
    id: "st-sig-1",
    method: "setStatus",
    statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
    statusText: encodeStructuredApprovalStatus(ev1)
  });
  rpc.emitFake({
    type: "extension_ui_request",
    id: "dlg-sig-1",
    method: "select",
    title: "[approval:apr-sig-1] High-risk bash action",
    options: ["Approve this call", "Approve for this session", "Deny this call"]
  });

  assert.equal(adapter.resolveApprovalDialog("apr-sig-1", "approve_session"), true);
  const desktopRules = adapter.listSessionApprovalRules();
  assert.equal(desktopRules.length, 1);
  assert.ok(desktopRules[0].id.startsWith("sar_"));
  assert.equal(desktopRules[0].signature, "bash:git push");

  // 2) 运行中撤销（支持立即执行路径）：按 Desktop ID 撤销应提取并发送 signature，同步撤销 Harness 规则
  rpc.emitFake({ type: "agent_start" });
  const removed1 = await adapter.revokeSessionApprovalRule(desktopRules[0].id);
  assert.equal(removed1, 1);
  assert.equal(adapter.listSessionApprovalRules().length, 0);
  assert.equal(rpcPrompts.at(-1), "/approval-rules revoke bash:git push");
  assert.equal(revokeSessionApprovalRule(harnessState, "bash:git push"), true);
  assert.equal(listSessionApprovalRules(harnessState).length, 0);

  // 3) 运行中若底层 RPC 暂拒并发 prompt，撤销命令应排队并在 agent_settled 时自动补发
  const ev2 = createApprovalRequestEvent({
    approvalId: "apr-sig-2",
    toolCallId: "apr-sig-2",
    toolName: "bash",
    risk: "high",
    reason: "Push tag",
    summary: "git push --tags",
    sessionSignature: "bash:git push --tags"
  });
  rpc.emitFake({
    type: "extension_ui_request",
    id: "st-sig-2",
    method: "setStatus",
    statusKey: EQUAXIS_PROTOCOL_EVENT_STATUS_KEY,
    statusText: encodeStructuredApprovalStatus(ev2)
  });
  rpc.emitFake({
    type: "extension_ui_request",
    id: "dlg-sig-2",
    method: "select",
    title: "[approval:apr-sig-2] High-risk bash action",
    options: ["Approve this call", "Approve for this session", "Deny this call"]
  });
  assert.equal(adapter.resolveApprovalDialog("apr-sig-2", "approve_session"), true);
  const desktopRule2 = adapter.listSessionApprovalRules()[0];

  rejectWhileBusy = true;
  const countBeforeQueue = rpcPrompts.length;
  const removed2 = await adapter.revokeSessionApprovalRule(desktopRule2.id);
  assert.equal(removed2, 1);
  assert.equal(rpcPrompts.length, countBeforeQueue, "busy rejection should keep revocation queued");

  rejectWhileBusy = false;
  rpc.emitFake({ type: "agent_settled" });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(
    rpcPrompts.at(-1),
    "/approval-rules revoke bash:git push --tags",
    "queued revocation must flush immediately on agent_settled"
  );
});
