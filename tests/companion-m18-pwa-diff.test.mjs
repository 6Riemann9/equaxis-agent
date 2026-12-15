import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { after, before, test } from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-companion-m18-home-");
});
after(async () => {
  await suiteHome?.restore();
});
import { readApprovalDecision, writeApprovalDecision, writeApprovalRequest } from "../src/approval-queue.mjs";
import {
  EVENT_SEVERITIES,
  createNotifier,
  inferEventSeverity,
  queryNotificationAudit,
  redactTargetUrl,
  verifyNotificationAuditChain
} from "../src/companion-notify.mjs";
import { COMPANION_PWA_ASSETS } from "../src/companion-pwa.mjs";
import {
  APP_JS,
  buildInteractiveDiffFormHtml,
  buildOfflineApprovalHtml,
  createOfflineApprovalQueue
} from "../src/companion-pwa/client.mjs";
import {
  DEFAULT_MAX_HUNK_LINES,
  createHunkDiffState,
  escapeHtml,
  fromArtifactDiff,
  parseUnifiedDiff,
  renderHunkDiffHtml,
  toggleFileState,
  toggleHunkState
} from "../src/companion-pwa/hunk-diff.mjs";
import { CompanionStore } from "../src/companion-store.mjs";
import { startCompanionWebhook } from "../src/companion-webhook.mjs";

const ADMIN = ["fixture", "m18", "admin", "credential"].join("-");
const authHeaders = (token = ADMIN) => ({ authorization: `Bearer ${token}` });

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "companion-m18-pwa-"));
}

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

// ---- 1. 事件分级推送、静默过滤与紧急告警穿透 ----

test("m18-7 notify: severity inference, low-level silent filter, and urgent bypass", async () => {
  const store = CompanionStore.open(tmpRoot());
  assert.deepEqual(EVENT_SEVERITIES, ["critical", "action_required", "info", "debug"]);
  assert.equal(inferEventSeverity({ kind: "budget_exceeded" }), "critical");
  assert.equal(inferEventSeverity({ kind: "task_failed" }), "critical");
  assert.equal(inferEventSeverity({ kind: "approval_required" }), "action_required");
  assert.equal(inferEventSeverity({ kind: "task_completed" }), "info");
  assert.equal(inferEventSeverity({ kind: "heartbeat" }), "debug");
  assert.equal(inferEventSeverity({ kind: "task_completed", severity: "debug" }), "debug");

  const sent = [];
  const notifier = createNotifier({
    store,
    retryBaseMs: 0,
    env: { COMPANION_WEBHOOK_URL: "https://hooks.example.com/companion" },
    routing: {
      channels: {
        feed: { minSeverity: "info" },
        webhook: { minSeverity: "action_required", quiet: true, bypassSeverities: ["critical"] }
      }
    },
    fetchImpl: async (url, init) => {
      sent.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200 };
    }
  });

  // debug 被 feed 与 webhook 共同静默过滤
  const debugRes = await notifier({ kind: "task_progress", teammate: { name: "scout" }, task: { id: "t-dbg" } });
  assert.equal(debugRes.feed, false);
  assert.equal(debugRes.webhook, false);
  assert.equal(debugRes.filtered, true);

  // info 写入 feed，但因 webhook quiet=true 且 minSeverity=action_required 而静默
  const infoRes = await notifier({ kind: "task_completed", teammate: { name: "scout" }, task: { id: "t-info", result: "ok" } });
  assert.equal(infoRes.feed, true);
  assert.equal(infoRes.webhook, false);

  // action_required 在 quiet=true 且不在 bypassSeverities 时仍被静默
  const actionRes = await notifier({ kind: "approval_required", teammate: { name: "scout" }, toolName: "bash", reason: "confirm" });
  assert.equal(actionRes.webhook, false);

  // critical 紧急告警穿透 quiet 限制直达 webhook
  const critRes = await notifier({
    kind: "budget_exceeded",
    teammate: { name: "scout" },
    task: { id: "t-crit", error: "cap reached" }
  });
  assert.equal(critRes.webhook, true);
  assert.equal(critRes.bypassed, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.severity, "critical");

  const bypassedAudits = notifier.queryAudit({ channel: "webhook", bypassed: true });
  assert.equal(bypassedAudits.length, 1);
  assert.equal(bypassedAudits[0].severity, "critical");
  assert.equal(bypassedAudits[0].outcome, "delivered");
});

// ---- 2. Webhook 重试、脱敏不可抵赖审计链与 HTTP 过滤查询 ----

test("m18-7 notify audit: retries, URL/secret redaction, hash-chain verification, and HTTP /notifications/audit", async () => {
  const root = tmpRoot();
  const store = CompanionStore.open(path.join(root, "companion"));
  store.createTeammate({ name: "builder", persona: "ships code" });
  const secretToken = "tok_live_super_secret_987654321";
  const hmacSecret = "whsec_abcdef1234567890_never_leak";
  const rawWebhookUrl = `https://user:basicpass@hooks.example.com/webhooks/12345/${secretToken}?token=${secretToken}&env=prod`;
  const tgToken = "123456:ABCdefGHIjklMNOpqrsTUVwxyz1234567";

  const redacted = redactTargetUrl(rawWebhookUrl);
  assert.ok(!redacted.includes(secretToken), "secret token must be stripped from URL");
  assert.ok(!redacted.includes("basicpass"), "userinfo password must be stripped");
  assert.match(redacted, /\[REDACTED\]/);

  let attempts = 0;
  let capturedSig = null;
  const notifier = createNotifier({
    store,
    maxRetries: 2,
    retryBaseMs: 1,
    env: {
      COMPANION_WEBHOOK_URL: rawWebhookUrl,
      COMPANION_WEBHOOK_SECRET: hmacSecret,
      COMPANION_TELEGRAM_TOKEN: tgToken,
      COMPANION_TELEGRAM_CHAT_ID: "42"
    },
    fetchImpl: async (url, init) => {
      if (new URL(String(url)).hostname === "api.telegram.org") {
        throw new Error(`telegram failed for ${url} with token ${tgToken}`);
      }
      attempts += 1;
      capturedSig = init.headers["x-companion-signature-256"];
      if (attempts < 3) return { ok: false, status: 503 };
      return { ok: true, status: 202 };
    }
  });

  const report = await notifier({
    kind: "task_completed",
    teammate: { name: "builder" },
    task: { id: "task-audit-1", status: "done", result: "shipped" }
  });
  assert.equal(report.webhook, true);
  assert.equal(report.telegram, false);
  assert.equal(attempts, 3);
  assert.match(capturedSig, /^sha256=[a-f0-9]{64}$/);

  const audits = notifier.queryAudit({ limit: 50 });
  const webhookEntry = audits.find((a) => a.channel === "webhook");
  assert.ok(webhookEntry);
  assert.match(webhookEntry.auditId, /^aud_/);
  assert.equal(webhookEntry.severity, "info");
  assert.equal(webhookEntry.httpStatus, 202);
  assert.equal(webhookEntry.retries, 2);
  assert.equal(webhookEntry.attempts, 3);
  assert.match(webhookEntry.digest, /^sha256=[a-f0-9]{64}$|^sha256:[a-f0-9]{64}$/);
  assert.ok(webhookEntry.timestamp);

  // 确认审计文件全量内容绝不泄露任何 token / secret / password
  const auditFile = path.join(store.rootDir, "notification-audit.jsonl");
  const rawAuditDisk = fs.readFileSync(auditFile, "utf8");
  assert.ok(!rawAuditDisk.includes(secretToken));
  assert.ok(!rawAuditDisk.includes(hmacSecret));
  assert.ok(!rawAuditDisk.includes("basicpass"));
  assert.ok(!rawAuditDisk.includes(tgToken));

  // 校验哈希链完整性并验证篡改可被检测
  const allAsc = queryNotificationAudit(auditFile, { order: "asc", limit: 100 });
  assert.equal(verifyNotificationAuditChain(allAsc).valid, true);
  const tampered = structuredClone(allAsc);
  tampered[0].httpStatus = 999;
  assert.equal(verifyNotificationAuditChain(tampered).valid, false);

  // 通过 companion-webhook HTTP 接口鉴权查询、过滤并验证路由管理 + SSE 分级订阅
  const webhook = await startCompanionWebhook({ store, credential: ADMIN, port: 0, projectRoot: root, ssePollMs: 40, notifier });
  const base = `http://${webhook.host}:${webhook.port}`;
  try {
    assert.equal((await fetch(`${base}/notifications/audit`)).status, 401);
    const { mint } = store.issueTeammateCredential("builder");
    const resFilter = await fetch(`${base}/notifications/audit?channel=webhook&severity=info`, { headers: authHeaders() });
    assert.equal(resFilter.status, 200);
    const body = await resFilter.json();
    assert.equal(body.chainValid, true);
    assert.equal(body.entries.length, 1);
    assert.equal(body.entries[0].auditId, webhookEntry.auditId);

    // 按 outcome=failed 过滤 Telegram 失败记录并验证无 token 泄露
    const failedRes = await fetch(`${base}/notifications/audit?channel=telegram&outcome=failed`, { headers: authHeaders() });
    const failedBody = await failedRes.json();
    assert.equal(failedBody.entries.length, 1);
    assert.ok(!JSON.stringify(failedBody).includes(tgToken));

    // 按 routing 配置与 /notifications/dispatch 派发调试/紧急事件
    const routingSet = await fetch(`${base}/notifications/routing`, {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ minSeverity: "action_required", quiet: true, bypassSeverities: ["critical"] })
    });
    assert.equal(routingSet.status, 200);

    const dispDebug = await fetch(`${base}/notifications/dispatch`, {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ kind: "heartbeat", severity: "debug", teammate: { name: "builder" } })
    });
    assert.equal((await dispDebug.json()).report.filtered, true);

    const dispCrit = await fetch(`${base}/notifications/dispatch`, {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ kind: "budget_exceeded", teammate: { name: "builder" }, task: { id: "t-crit-2", error: "over" } })
    });
    const critPayload = await dispCrit.json();
    assert.equal(critPayload.report.bypassed, true);

    const bypassedQuery = await fetch(`${base}/notifications/audit?bypassed=true&minSeverity=critical`, { headers: authHeaders() });
    const bypassedJson = await bypassedQuery.json();
    assert.ok(bypassedJson.entries.some((e) => e.taskId === "t-crit-2" && e.bypassed === true));

    // SSE 按级别订阅过滤：quiet=1&bypass=critical 过滤普通 feed，穿透 budget_exceeded
    const ac = new AbortController();
    const sseRes = await fetch(`${base}/events?quiet=1&bypass=critical`, { headers: authHeaders(), signal: ac.signal });
    assert.equal(sseRes.status, 200);
    setTimeout(() => {
      store.appendFeed({ at: new Date().toISOString(), kind: "task_completed", severity: "info", teammate: "builder", text: "quiet-hidden" });
      store.appendFeed({ at: new Date().toISOString(), kind: "budget_exceeded", severity: "critical", teammate: "builder", text: "urgent-pierced" });
    }, 30);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = "";
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !sseBuf.includes("urgent-pierced")) {
      const step = await Promise.race([
        reader.read(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("sse timeout")), 1500))
      ]);
      if (step.done) break;
      sseBuf += decoder.decode(step.value, { stream: true });
    }
    ac.abort();
    await reader.cancel().catch(() => {});
    assert.ok(sseBuf.includes("urgent-pierced"), "critical event must penetrate quiet SSE stream");
    assert.ok(!sseBuf.includes("quiet-hidden"), "info event must be silenced in quiet SSE stream");

    const scopedDenied = await fetch(`${base}/notifications/audit`, { headers: authHeaders(mint) });
    assert.equal(scopedDenied.status, 403);
  } finally {
    await webhook.close();
  }
});

// ---- 3. 离线审批队列状态机：暂存、序列化、幂等去重、按序回放、409 收敛与退避重试 ----

test("m18-7 offline queue: staging, persistence, idempotency, ordered replay, backoff, and 409 convergence", async () => {
  const storage = makeMemoryStorage();
  const submitted = [];
  let nowMs = 1_000_000;
  let mode = "ok";

  const convergedEvents = [];
  const queue = createOfflineApprovalQueue({
    storage,
    online: false,
    baseDelayMs: 100,
    maxDelayMs: 1000,
    maxRetries: 3,
    now: () => nowMs,
    onConverged: (entry) => convergedEvents.push(entry),
    submit: async (entry) => {
      submitted.push({ requestId: entry.requestId, decision: entry.decision, clientDecisionId: entry.clientDecisionId });
      if (mode === "transient_once" && entry.attempts === 0) {
        const err = new Error("gateway timeout");
        err.status = 503;
        throw err;
      }
      if (entry.requestId === "req-conflict") {
        return { status: 409, conflict: true, existingDecision: "deny" };
      }
      return { ok: true, decided: true };
    }
  });

  // 离线暂存与 clientDecisionId 幂等去重
  const r1 = queue.enqueue({ requestId: "req-1", decision: "approve", clientDecisionId: "cid-1" });
  const r1Dup = queue.enqueue({ requestId: "req-1", decision: "approve", clientDecisionId: "cid-1" });
  assert.equal(r1.deduplicated, false);
  assert.equal(r1Dup.deduplicated, true);
  assert.equal(queue.list().length, 1);

  queue.enqueue({ requestId: "req-conflict", decision: "approve", clientDecisionId: "cid-2" });
  queue.enqueue({ requestId: "req-3", decision: "deny", clientDecisionId: "cid-3" });
  assert.equal(queue.list().length, 3);

  // 序列化与反序列化恢复（含从 submitting 状态安全复位）
  const rawSnap = JSON.parse(queue.serialize());
  rawSnap.items[0].status = "submitting";
  const restored = createOfflineApprovalQueue({
    storage: makeMemoryStorage(),
    initialState: JSON.stringify(rawSnap),
    online: false,
    baseDelayMs: 5,
    maxRetries: 3,
    submit: async (entry) => {
      submitted.push({ requestId: entry.requestId, clientDecisionId: entry.clientDecisionId });
      if (entry.requestId === "req-conflict") return { status: 409, conflict: true, existingDecision: "deny" };
      return { ok: true };
    },
    onConverged: (entry) => convergedEvents.push(entry)
  });
  assert.equal(restored.list().length, 3);
  assert.equal(restored.list()[0].status, "queued");
  // 已存在 clientDecisionId 恢复后再次入队仍然幂等去重
  assert.equal(restored.enqueue({ requestId: "req-1", decision: "approve", clientDecisionId: "cid-1" }).deduplicated, true);

  // 重连自动按序回放提交 + 409 收敛
  const replay = await restored.setOnline(true);
  assert.equal(replay.synced, 2);
  assert.equal(replay.converged, 1);
  assert.equal(restored.list().length, 0);
  assert.deepEqual(
    submitted.map((s) => s.requestId),
    ["req-1", "req-conflict", "req-3"],
    "must replay strictly in FIFO enqueue order"
  );
  assert.equal(convergedEvents.length, 1);
  assert.equal(convergedEvents[0].existingDecision, "deny");
  restored.destroy();

  // 退避重试验证：连续两次失败指数退避 (100ms -> 200ms)，第 3 次成功或达上限进入 failed
  let backoffCalls = 0;
  const scheduled = [];
  const backoffQueue = createOfflineApprovalQueue({
    online: true,
    baseDelayMs: 100,
    backoffFactor: 2,
    maxRetries: 3,
    now: () => nowMs,
    setTimer: (fn, ms) => {
      const h = { fn, ms };
      scheduled.push(h);
      return h;
    },
    clearTimer: () => {},
    submit: async () => {
      backoffCalls += 1;
      if (backoffCalls < 3) throw Object.assign(new Error("network down"), { status: 503 });
      return { ok: true };
    }
  });
  backoffQueue.enqueue({ requestId: "req-retry", decision: "approve", clientDecisionId: "cid-retry" });
  const pass1 = await backoffQueue.flush();
  assert.equal(pass1.deferred, 1);
  assert.equal(backoffQueue.list()[0].status, "retry_wait");
  assert.equal(backoffQueue.list()[0].retryDelayMs, 100);

  nowMs += 100;
  const pass2 = await backoffQueue.flush();
  assert.equal(pass2.deferred, 1);
  assert.equal(backoffQueue.list()[0].retryDelayMs, 200);

  nowMs += 200;
  const pass3 = await backoffQueue.flush();
  assert.equal(pass3.synced, 1);
  assert.equal(backoffQueue.list().length, 0);
  assert.equal(scheduled.length, 2);
  backoffQueue.destroy();
  queue.destroy();
});

test("m18-7 server + queue: POST /approval/:id enforces clientDecisionId idempotency and 409 conflict convergence", async () => {
  const root = tmpRoot();
  const store = CompanionStore.open(path.join(root, "companion"));
  store.createTeammate({ name: "scout" });
  writeApprovalRequest(root, ".pi/runtime", { requestId: "req-race", toolName: "bash", reason: "risky", summary: "rm -rf x" });
  writeApprovalRequest(root, ".pi/runtime", { requestId: "req-idem", toolName: "write", reason: "risky", summary: "write x" });

  // 他端（例如桌面端）率先裁决 req-race 为 deny
  writeApprovalDecision(root, ".pi/runtime", "req-race", "deny");

  const webhook = await startCompanionWebhook({ store, credential: ADMIN, port: 0, projectRoot: root, traceDir: ".pi/runtime" });
  const base = `http://${webhook.host}:${webhook.port}`;
  try {
    const converged = [];
    const queue = createOfflineApprovalQueue({
      online: false,
      onConverged: (e) => converged.push(e),
      submit: async (entry) => {
        const res = await fetch(`${base}/approval/${encodeURIComponent(entry.requestId)}`, {
          method: "POST",
          headers: { ...authHeaders(), "content-type": "application/json" },
          body: JSON.stringify({ decision: entry.decision, clientDecisionId: entry.clientDecisionId })
        });
        const body = await res.json();
        if (res.status === 409) return { status: 409, conflict: true, ...body };
        if (!res.ok) throw Object.assign(new Error(body.error), { status: res.status });
        return body;
      }
    });

    queue.enqueue({ requestId: "req-race", decision: "approve", clientDecisionId: "mobile-1" });
    queue.enqueue({ requestId: "req-idem", decision: "approve", clientDecisionId: "mobile-2" });

    const res = await queue.setOnline(true);
    assert.equal(res.converged, 1);
    assert.equal(res.synced, 1);
    assert.equal(converged[0].existingDecision, "deny");
    // 原桌面裁决未被覆盖
    assert.equal(readApprovalDecision(root, ".pi/runtime", "req-race").decision, "deny");

    // 同一 clientDecisionId 幂等重放应返回 200 idempotent: true，而不同 clientDecisionId 返回 409
    const idemReplay = await fetch(`${base}/approval/req-idem`, {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ decision: "approve", clientDecisionId: "mobile-2" })
    });
    assert.equal(idemReplay.status, 200);
    assert.equal((await idemReplay.json()).idempotent, true);

    const otherClient = await fetch(`${base}/approval/req-idem`, {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ decision: "deny", clientDecisionId: "tablet-9" })
    });
    assert.equal(otherClient.status, 409);
    queue.destroy();
  } finally {
    await webhook.close();
  }
});

// ---- 4. 自适应 Hunk 折叠 Diff 解析、状态切换与移动端防 XSS 渲染 ----

test("m18-7 hunk-diff: parses multi-file diff, collapses oversized/binary/large, toggles, and prevents XSS", () => {
  const bigLines = Array.from({ length: DEFAULT_MAX_HUNK_LINES + 5 }, (_, i) => `+added line ${i + 1}`).join("\n");
  const evilLine = `<script>alert("xss")</script><img src=x onerror="pwn()">`;
  const unifiedDiff = [
    "diff --git a/src/small.js b/src/small.js",
    "index 111..222 100644",
    "--- a/src/small.js",
    "+++ b/src/small.js",
    "@@ -1,3 +1,4 @@ fn()",
    " const ok = 1;",
    "-const oldVal = '--';",
    "+const newVal = '--- not a file header';",
    `+${evilLine}`,
    "diff --git a/src/huge-hunk.js b/src/huge-hunk.js",
    "--- a/src/huge-hunk.js",
    "+++ b/src/huge-hunk.js",
    `@@ -1,0 +1,${DEFAULT_MAX_HUNK_LINES + 5} @@`,
    bigLines,
    "diff --git a/assets/logo.png b/assets/logo.png",
    "Binary files a/assets/logo.png and b/assets/logo.png differ",
    'diff --git "a/<svg onload=alert(1)>.txt" "b/<svg onload=alert(1)>.txt"',
    '--- "a/<svg onload=alert(1)>.txt"',
    '+++ "b/<svg onload=alert(1)>.txt"',
    "@@ -1,1 +1,1 @@ <script>hdr()</script>",
    "-old",
    "+new"
  ].join("\n");

  const parsed = parseUnifiedDiff(unifiedDiff, {
    fileSizes: { "src/huge-hunk.js": 200 * 1024 } // 显式超大文件测试
  });
  assert.equal(parsed.files.length, 4);
  assert.equal(parsed.files[0].path, "src/small.js");
  assert.equal(parsed.files[0].hunks[0].defaultCollapsed, false);
  assert.equal(parsed.files[1].isLarge, true);
  assert.equal(parsed.files[1].collapsedByDefault, true);
  assert.equal(parsed.files[1].hunks[0].oversized, true);
  assert.equal(parsed.files[1].hunks[0].defaultCollapsed, true);
  assert.equal(parsed.files[2].isBinary, true);
  assert.equal(parsed.files[2].collapsedByDefault, true);

  // 未传入 fileSizes 时也必须按 > 40 行折叠超大 hunk
  const parsedOnlyHunk = parseUnifiedDiff(unifiedDiff);
  assert.equal(parsedOnlyHunk.files[1].hunks[0].oversized, true);
  assert.equal(parsedOnlyHunk.files[1].hunks[0].defaultCollapsed, true);

  let diffState = createHunkDiffState(parsedOnlyHunk);
  const initialHtml = renderHunkDiffHtml(parsedOnlyHunk, { state: diffState });
  assert.match(initialHtml, /Collapsed oversized hunk/);
  assert.match(initialHtml, /Binary file collapsed by default/);
  // 防 XSS 严格转义断言
  assert.ok(!initialHtml.includes("<script>"));
  assert.ok(!initialHtml.includes("<img "));
  assert.ok(!initialHtml.includes("<svg "));
  assert.match(initialHtml, /&lt;script&gt;alert\(&quot;xss&quot;\)&lt;\/script&gt;/);

  // 切换超大 hunk 展开状态后可见新增行内容
  const hugeHunkId = parsedOnlyHunk.files[1].hunks[0].id;
  diffState = toggleHunkState(diffState, hugeHunkId, true);
  const expandedHtml = renderHunkDiffHtml(parsedOnlyHunk, { state: diffState });
  assert.match(expandedHtml, /added line 45/);

  // 切换二进制文件展开状态后可展开提示
  diffState = toggleFileState(diffState, parsedOnlyHunk.files[2].fileId, true);
  const binOpenHtml = renderHunkDiffHtml(parsedOnlyHunk, { state: diffState });
  assert.match(binOpenHtml, /Binary file diff cannot be displayed/);

  // fromArtifactDiff 转换 & 交互式 HTML 片段转义
  const artParsed = fromArtifactDiff({
    path: 'a"b<script>.js',
    mode: "modified",
    hunks: [{ type: "context", text: "a" }, { type: "added", text: "<img src=x onerror=alert(1)>" }]
  });
  assert.equal(artParsed.files[0].additions, 1);

  const formHtml = buildInteractiveDiffFormHtml({
    diff: unifiedDiff,
    pending: [{ requestId: 'req-"<script>', toolName: "bash<img src=x>" }],
    queueState: { items: [{ requestId: "req-1", decision: "approve", clientDecisionId: "c1", status: "queued" }], resolved: [] },
    online: false
  });
  assert.ok(!formHtml.includes("<script>"));
  assert.match(formHtml, /data-offline-approval-form="1"/);
  assert.equal(escapeHtml("`\"'<>&"), "&#96;&quot;&#39;&lt;&gt;&amp;");
  assert.match(buildOfflineApprovalHtml({ online: true }), /Online/);
});

// ---- 5. PWA 资源体积、编译与沙盒联动实测 ----

test("m18-7 pwa integration: file line budgets, vm script compilation, and offline queue + hunk toggle in sandbox", () => {
  const countLines = (rel) => fs.readFileSync(path.resolve(process.cwd(), rel), "utf8").split(/\r?\n/).length;
  assert.ok(countLines("src/companion-pwa/hunk-diff.mjs") <= 320, "hunk-diff.mjs must be <= 320 lines");
  assert.ok(countLines("src/companion-pwa/client.mjs") <= 550, "client.mjs must be <= 550 lines");
  assert.ok(countLines("src/companion-pwa.mjs") <= 780, "companion-pwa.mjs must be <= 780 lines");

  assert.equal(COMPANION_PWA_ASSETS["/app.js"].body, APP_JS);
  assert.doesNotThrow(() => new vm.Script(APP_JS, { filename: "app.js" }));

  // 在模拟 DOM 沙盒中实测运行 APP_JS 导出的 __companionHunkDiff 与离线审批状态机
  const elements = new Map();
  const stubEl = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        innerHTML: "",
        textContent: "",
        value: "",
        hidden: false,
        disabled: false,
        style: {},
        classList: { add() {}, remove() {}, contains: () => false },
        addEventListener() {},
        querySelector: () => null
      });
    }
    return elements.get(id);
  };
  const storage = makeMemoryStorage();
  storage.setItem("companion-token", "test-tok");
  const ctx = {
    localStorage: storage,
    navigator: { onLine: false, serviceWorker: { register: async () => {} } },
    document: {
      hidden: true,
      body: { classList: { add() {}, remove() {} } },
      getElementById: (id) => stubEl(id),
      addEventListener() {}
    },
    fetch: async () => { throw new Error("offline"); },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    encodeURIComponent,
    URL,
    TextDecoder,
    AbortController,
    crypto
  };
  vm.runInNewContext(APP_JS, ctx, { filename: "app.js" });
  assert.equal(typeof ctx.createOfflineApprovalQueue, "function");
  assert.equal(typeof ctx.__companionHunkDiff.parseUnifiedDiff, "function");
  assert.equal(typeof ctx.buildOfflineApprovalHtml, "function");

  // 实测沙盒内 renderApprovals + 离线审批入队 + Hunk 折叠 Diff 展开切换
  vm.runInContext(`
    const diffSample = [
      "--- a/app.js",
      "+++ b/app.js",
      "@@ -1,0 +1,45 @@",
      ...Array.from({ length: 45 }, (_, i) => "+line " + (i + 1))
    ].join("\\n");
    const oq = getOfflineQueue();
    oq.enqueue({ requestId: "req-sbx-1", decision: "approve", clientDecisionId: "sbx-cid-1" });
    renderApprovals({
      pending: [{ requestId: "req-sbx-1", toolName: "write", reason: "patch", ageMs: 1000, diff: diffSample }],
      history: []
    });
    const htmlBefore = $("panel-body").innerHTML;
    if (!htmlBefore.includes("Collapsed oversized hunk")) throw new Error("expected collapsed oversized hunk");
    if (!htmlBefore.includes("queued: approve")) throw new Error("expected queued badge");
    const view = state.diffViews["apr-req-sbx-1"];
    view.state = __companionHunkDiff.toggleHunkState(view.state, "f-0-h-0", true);
    const htmlAfter = __companionHunkDiff.renderHunkDiffHtml(view.parsed, { state: view.state });
    if (!htmlAfter.includes("line 45")) throw new Error("expected expanded hunk line 45");
  `, ctx);
});
