import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-approval-queue-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import { resolveProjectRuntimeDir } from "#protocol/equaxis-paths";
import {
  approvalDecisionPath,
  approvalRequestPath,
  approvalRoot,
  cleanupApprovals,
  listApprovalHistory,
  listL1Decisions,
  listPendingApprovals,
  readApprovalDecision,
  recordL1Decision,
  writeApprovalDecision,
  writeApprovalRequest
} from "../src/approval-queue.mjs";

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-approval-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("recordL1Decision appends auditable pass-through decisions", (t) => {
  const root = workspace(t);
  const filePath = recordL1Decision(root, ".pi/runtime", {
    toolCallId: "call-1",
    toolName: "read",
    risk: "low",
    reason: "read-only operation",
    ruleVersion: "abc123"
  });
  assert.ok(filePath.endsWith("l1-decisions.jsonl"));
  const content = fs.readFileSync(filePath, "utf8").trim();
  const entry = JSON.parse(content);
  assert.equal(entry.toolName, "read");
  assert.equal(entry.risk, "low");
  assert.equal(entry.ruleVersion, "abc123");
  assert.ok(entry.decidedAt);
});

test("listL1Decisions returns newest first", (t) => {
  const root = workspace(t);
  recordL1Decision(root, ".pi/runtime", { toolCallId: "a", toolName: "read", risk: "low", ruleVersion: "v1" });
  recordL1Decision(root, ".pi/runtime", { toolCallId: "b", toolName: "write", risk: "medium", ruleVersion: "v2" });
  const decisions = listL1Decisions(root, ".pi/runtime");
  assert.equal(decisions.length, 2);
  assert.equal(decisions[0].toolCallId, "b");
  assert.equal(decisions[1].toolCallId, "a");
});

test("listL1Decisions tolerates corrupt lines and empty trail", (t) => {
  const root = workspace(t);
  assert.deepEqual(listL1Decisions(root, ".pi/runtime"), []);
  fs.mkdirSync(path.join(root, ".pi", "runtime", "approvals"), { recursive: true });
  fs.writeFileSync(path.join(root, ".pi", "runtime", "approvals", "l1-decisions.jsonl"), "not json\n{\"toolCallId\":\"ok\"}\n", "utf8");
  const decisions = listL1Decisions(root, ".pi/runtime");
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].toolCallId, "ok");
});

test("approvalRoot, paths and write/read/list/cleanup handle full L2 queue lifecycle and boundaries", (t) => {
  const root = workspace(t);
  const base = approvalRoot(root);
  assert.equal(base, path.join(resolveProjectRuntimeDir(root), "approvals"));
  assert.deepEqual(listPendingApprovals(root), []);
  assert.deepEqual(listApprovalHistory(root), []);
  assert.equal(cleanupApprovals(root), 0);
  assert.equal(readApprovalDecision(root, ".pi/runtime", "missing"), null);

  // safeId 清洗危险路径字符
  const reqPathSanitized = approvalRequestPath(base, "../bad:id");
  const decPathSanitized = approvalDecisionPath(base, "../bad:id");
  assert.equal(path.dirname(reqPathSanitized), path.join(base, "requests"));
  assert.equal(path.dirname(decPathSanitized), path.join(base, "decisions"));
  assert.match(path.basename(reqPathSanitized), /^\.\._bad_id\.json$/);

  // 写入多个请求（验证 risk 修剪、缺失字段默认值、排序与过期过滤）
  const p1 = writeApprovalRequest(root, ".pi/runtime", {
    requestId: "req-1",
    toolName: "bash",
    summary: "run script",
    reason: "high risk",
    risk: "  high  "
  });
  const p2 = writeApprovalRequest(root, ".pi/runtime", {
    requestId: "req-2",
    toolName: "write",
    risk: "   "
  });
  const pExpired = writeApprovalRequest(root, ".pi/runtime", {
    requestId: "req-expired",
    toolName: "bash"
  });

  // 人为拉大时间戳保证确定性顺序与过期判定
  const j1 = JSON.parse(fs.readFileSync(p1, "utf8"));
  j1.requestedAt = new Date(Date.now() - 10_000).toISOString();
  fs.writeFileSync(p1, JSON.stringify(j1));
  const j2 = JSON.parse(fs.readFileSync(p2, "utf8"));
  j2.requestedAt = new Date(Date.now() - 5_000).toISOString();
  fs.writeFileSync(p2, JSON.stringify(j2));
  const jExp = JSON.parse(fs.readFileSync(pExpired, "utf8"));
  jExp.requestedAt = new Date(Date.now() - 600_000).toISOString();
  fs.writeFileSync(pExpired, JSON.stringify(jExp));

  // 写入干扰损坏文件及无 requestId 文件应被容错跳过
  fs.writeFileSync(path.join(base, "requests", "corrupt.json"), "{bad", "utf8");
  fs.writeFileSync(path.join(base, "requests", "no-id.json"), JSON.stringify({ toolName: "bash" }), "utf8");

  assert.equal(j1.risk, "high");
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(p2, "utf8")), "risk"), false);

  const pending = listPendingApprovals(root, ".pi/runtime", 60_000);
  assert.deepEqual(pending.map((r) => r.requestId), ["req-1", "req-2"]);
  assert.ok(pending.every((r) => Number.isFinite(r.ageMs) && r.ageMs >= 0));

  // 非法决策直接拒绝
  assert.throws(() => writeApprovalDecision(root, ".pi/runtime", "req-1", "maybe"), /approve or deny/);

  // note 截断 500 字符、空 note 不写入、clientDecisionId 可选落盘
  const longNote = "x".repeat(600);
  writeApprovalDecision(root, ".pi/runtime", "req-1", "approve", {
    clientDecisionId: "cli-d1",
    note: `  ${longNote}  `
  });
  writeApprovalDecision(root, ".pi/runtime", "req-2", "deny", { note: "   " });

  const d1 = readApprovalDecision(root, ".pi/runtime", "req-1");
  const d2 = readApprovalDecision(root, ".pi/runtime", "req-2");
  assert.equal(d1.decision, "approve");
  assert.equal(d1.clientDecisionId, "cli-d1");
  assert.equal(d1.note.length, 500);
  assert.equal(d2.decision, "deny");
  assert.equal(Object.hasOwn(d2, "note"), false);

  // 修改 decidedAt 测 listApprovalHistory 倒序及 limit 与脏记录过滤
  const d1File = approvalDecisionPath(base, "req-1");
  const d2File = approvalDecisionPath(base, "req-2");
  fs.writeFileSync(d1File, JSON.stringify({ ...d1, decidedAt: "2026-01-01T00:00:01.000Z" }));
  fs.writeFileSync(d2File, JSON.stringify({ ...d2, decidedAt: "2026-01-01T00:00:02.000Z" }));
  fs.writeFileSync(path.join(base, "decisions", "invalid.json"), JSON.stringify({ requestId: "x", decision: "unknown" }));
  const historyAll = listApprovalHistory(root, ".pi/runtime", 10);
  assert.deepEqual(historyAll.map((h) => h.requestId), ["req-2", "req-1"]);
  assert.equal(listApprovalHistory(root, ".pi/runtime", 1).length, 1);

  // 已决定请求不再出现于 pending
  assert.deepEqual(listPendingApprovals(root, ".pi/runtime", 60_000), []);

  // 插入一个尚有效且未决的 req-live，再加一个非 json 干扰文件，校验 cleanupApprovals 精准清理已决/过期/损坏项并保留 live 与非 json
  const pLive = writeApprovalRequest(root, ".pi/runtime", { requestId: "req-live", toolName: "edit" });
  fs.writeFileSync(path.join(base, "requests", "keep.txt"), "note", "utf8");
  const removed = cleanupApprovals(root, ".pi/runtime", 60_000);
  assert.equal(removed, 5); // req-1, req-2, req-expired, corrupt.json, no-id.json
  assert.equal(fs.existsSync(pLive), true);
  assert.equal(fs.existsSync(path.join(base, "requests", "keep.txt")), true);
  assert.equal(listL1Decisions(root, ".pi/runtime", 1).length <= 1, true);
});

test("writeApprovalDecision publishes atomically via same-dir temp + rename retry and enforces exclusive writes", (t) => {
  const root = workspace(t);
  const base = approvalRoot(root, ".pi/runtime");

  // 1) 重试 Windows EPERM / EBUSY 重命名错误且不遗留临时文件
  let renameAttempts = 0;
  const decPath = writeApprovalDecision(root, ".pi/runtime", "req-atomic-1", "approve", {
    clientDecisionId: "cli-atomic",
    renameSyncImpl(from, to) {
      renameAttempts += 1;
      if (renameAttempts === 1) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      if (renameAttempts === 2) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      fs.renameSync(from, to);
    }
  });
  assert.equal(renameAttempts, 3);
  assert.equal(readApprovalDecision(root, ".pi/runtime", "req-atomic-1")?.decision, "approve");
  assert.equal(fs.readdirSync(path.dirname(decPath)).some((f) => f.endsWith(".tmp")), false);

  // 2) exclusive: true 首次发布成功，二次写入原子抛 EEXIST 且不覆写既有决策
  writeApprovalDecision(root, ".pi/runtime", "req-excl-1", "approve", { exclusive: true });
  assert.throws(
    () => writeApprovalDecision(root, ".pi/runtime", "req-excl-1", "deny", { exclusive: true }),
    (err) => err?.code === "EEXIST"
  );
  assert.equal(readApprovalDecision(root, ".pi/runtime", "req-excl-1")?.decision, "approve");
  assert.equal(fs.readdirSync(path.join(base, "decisions")).some((f) => f.endsWith(".tmp")), false);
});

test("recordL1Decision rotates l1-decisions.jsonl by size and records optional sessionId/decision", (t) => {
  const root = workspace(t);
  const longReason = "policy-reason-".repeat(25);
  for (let i = 0; i < 20; i += 1) {
    recordL1Decision(
      root,
      ".pi/runtime",
      {
        toolCallId: `rot-${i}`,
        toolName: "bash",
        risk: "high",
        reason: `${longReason}-${i}`,
        ruleVersion: "v-rot",
        sessionId: "sess-l1-rot",
        decision: i % 2 === 0 ? "allow" : "block"
      },
      { maxFileBytes: 4096, maxFiles: 3 }
    );
  }
  const base = approvalRoot(root, ".pi/runtime");
  assert.equal(fs.existsSync(path.join(base, "l1-decisions.1.jsonl")), true, "expected rotated archive file");

  const all = listL1Decisions(root, ".pi/runtime", 50);
  assert.equal(all.length, 20);
  assert.equal(all[0].toolCallId, "rot-19");
  assert.equal(all[0].sessionId, "sess-l1-rot");
  assert.equal(all[0].decision, "block");
  assert.equal(all[19].toolCallId, "rot-0");
  assert.equal(all[19].decision, "allow");
});
