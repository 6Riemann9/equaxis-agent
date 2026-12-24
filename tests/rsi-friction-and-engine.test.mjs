import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  analyzeProjectFriction,
  clusterFrictionSignals,
  compareRsiWindowMetrics,
  extractFrictionSignals,
  resolveTelemetryRoot
} from "#observability";
import { resolveMemoryRoot } from "#memory";
import {
  approveAndApplyProposal,
  createProposal,
  listProposals,
  rejectProposal
} from "../src/refine-store.mjs";
import {
  draftProposalFromRecommendation,
  runRsiScan
} from "../src/rsi-engine.mjs";
import { createSkillCandidate } from "../src/skill-lifecycle.mjs";
import { resolveApprovalDialogEntry } from "../src/hub-daemon/rpc-helpers.mjs";
import { requestToolApproval } from "../src/harness/approval-flow.mjs";

function makeTempProject(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-home-`));
  return {
    root,
    home,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  };
}

function withEquaxisHome(homeDir, fn) {
  const prev = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = homeDir;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prev;
  }
}

test("摩擦信号提取自动脱敏密钥并按确定性签名聚类与升级严重度", () => {
  const baseTs = Date.parse("2026-12-20T10:00:00.000Z");
  const events = [
    {
      timestamp: new Date(baseTs).toISOString(),
      event: "tool_result",
      traceId: "tr-1",
      sessionId: "s-1",
      data: {
        toolName: "bash",
        isError: true,
        errorSignature: "ECONNREFUSED Authorization: Bearer sk-1234567890abcdef1234567890abcdef"
      }
    },
    {
      timestamp: new Date(baseTs + 1000).toISOString(),
      event: "tool_result",
      traceId: "tr-2",
      sessionId: "s-2",
      data: {
        toolName: "bash",
        isError: true,
        errorSignature: "ECONNREFUSED Authorization: Bearer sk-abcdef1234567890abcdef1234567890"
      }
    },
    {
      timestamp: new Date(baseTs + 2000).toISOString(),
      event: "tool_result",
      traceId: "tr-3",
      sessionId: "s-3",
      data: {
        toolName: "bash",
        isError: true,
        errorSignature: "ECONNREFUSED Authorization: Bearer sk-9999999999abcdef9999999999abcdef"
      }
    },
    {
      timestamp: new Date(baseTs + 2200).toISOString(),
      event: "tool_result",
      traceId: "tr-3b",
      sessionId: "s-3",
      data: {
        toolName: "bash",
        isError: true,
        errorSignature: "ECONNREFUSED Authorization: Bearer sk-aaaaaaaaaaabcdefaaaaaaaaaaabcdef"
      }
    },
    {
      timestamp: new Date(baseTs + 2400).toISOString(),
      event: "tool_result",
      traceId: "tr-3c",
      sessionId: "s-3",
      data: {
        toolName: "bash",
        isError: true,
        errorSignature: "ECONNREFUSED Authorization: Bearer sk-bbbbbbbbbbabcdefbbbbbbbbbbabcdef"
      }
    },
    {
      timestamp: new Date(baseTs + 3000).toISOString(),
      event: "loop_guard_intervention",
      traceId: "tr-4",
      sessionId: "s-3",
      data: {
        toolName: "edit",
        level: "stop",
        reason: "repeated identical error with ghp_1234567890abcdefghijklmnopqrstuvwxyz"
      }
    },
    {
      timestamp: new Date(baseTs + 4000).toISOString(),
      event: "turn_no_progress",
      traceId: "tr-5",
      sessionId: "s-4",
      data: { consecutiveFailedTurns: 3 }
    },
    {
      timestamp: new Date(baseTs + 5000).toISOString(),
      event: "approval_denied_rephrase",
      traceId: "tr-6",
      sessionId: "s-4",
      data: { toolName: "bash", ruleId: "deny-reset", userReason: "Avoid destructive reset" }
    }
  ];

  const signals = extractFrictionSignals(events);
  assert.ok(signals.length >= 6, `应提取出全部 6 条摩擦信号，实际 ${signals.length}`);

  // 全局不变量：任何信号与聚类中均绝不可泄露原始密钥
  const serializedSignals = JSON.stringify(signals);
  assert.equal(serializedSignals.includes("sk-1234567890"), false);
  assert.equal(serializedSignals.includes("ghp_1234567890"), false);

  const clusters = clusterFrictionSignals(signals);
  const bashCluster = clusters.find((c) => c.toolName === "bash" && c.category === "repeated_tool_error");
  assert.ok(bashCluster, "应聚类出 bash repeated_tool_error 摩擦簇");
  assert.equal(bashCluster.count, 5, "脱敏后 5 次同类报错应归并进同一确定性簇");
  assert.equal(bashCluster.severity, "high", "重复 >= 5 次同类工具报错应自动升级为 high 严重度");
  assert.match(bashCluster.clusterId, /^fric_[a-f0-9]+$/);

  const report = analyzeProjectFriction(events);
  assert.equal(report.totalEventsScanned, events.length);
  assert.ok(report.highSeverityClusters >= 1);
});

test("compareRsiWindowMetrics 严格执行最低样本量防假提升，并准确区分 improved / degraded / neutral", () => {
  const appliedAt = "2026-12-20T12:00:00.000Z";
  const appliedMs = Date.parse(appliedAt);
  const makeToolEvent = (offsetMs, isError, latencyMs = 100) => ({
    timestamp: new Date(appliedMs + offsetMs).toISOString(),
    event: "tool_result",
    traceId: `tr-${offsetMs}`,
    data: { toolName: "bash", isError, durationMs: latencyMs }
  });

  // 样本不足 -> insufficient_data
  const tiny = compareRsiWindowMetrics(
    [makeToolEvent(-60_000, true), makeToolEvent(60_000, false)],
    { appliedAt, minWindowToolCalls: 3 }
  );
  assert.equal(tiny.verdict, "insufficient_data");

  // 生效前 4/5 失败，生效后 0/5 失败 -> improved
  const improvedEvents = [
    makeToolEvent(-50_000, true),
    makeToolEvent(-40_000, true),
    makeToolEvent(-30_000, true),
    makeToolEvent(-20_000, true),
    makeToolEvent(-10_000, false),
    makeToolEvent(10_000, false),
    makeToolEvent(20_000, false),
    makeToolEvent(30_000, false),
    makeToolEvent(40_000, false),
    makeToolEvent(50_000, false)
  ];
  const improved = compareRsiWindowMetrics(improvedEvents, { appliedAt, minWindowToolCalls: 3 });
  assert.equal(improved.verdict, "improved");
  assert.ok(improved.deltas.toolSuccessRateDelta > 0.5);

  // 生效前全成功，生效后 4/5 失败 -> degraded
  const degradedEvents = [
    makeToolEvent(-50_000, false),
    makeToolEvent(-40_000, false),
    makeToolEvent(-30_000, false),
    makeToolEvent(-20_000, false),
    makeToolEvent(10_000, true),
    makeToolEvent(20_000, true),
    makeToolEvent(30_000, true),
    makeToolEvent(40_000, true)
  ];
  const degraded = compareRsiWindowMetrics(degradedEvents, { appliedAt, minWindowToolCalls: 3 });
  assert.equal(degraded.verdict, "degraded");
  assert.ok(degraded.deltas.toolSuccessRateDelta < -0.5);
});

test("runRsiScan 打通真实 events.jsonl、漂移记忆、待审技能、已应用归因，且尊重人类驳回指纹抑制", () => {
  const env = makeTempProject("equaxis-rsi-engine-");
  try {
    withEquaxisHome(env.home, () => {
      // 1. 准备真实漂移记忆（关联的代码模块已删除，确定性触发 detectMemoryDrift missing 告警）
      const memoryRoot = resolveMemoryRoot({ cwd: env.root, storage: "project-global" });
      fs.mkdirSync(memoryRoot, { recursive: true });
      const notePath = path.join(memoryRoot, "arch-note.md");
      fs.writeFileSync(
        notePath,
        [
          "---",
          "name: app-architecture",
          "description: Core architecture summary",
          "type: project",
          "related_files: [removed-module.mjs]",
          "---",
          "removed-module.mjs exports legacy handler."
        ].join("\n"),
        "utf8"
      );

      // 2. 写入真实遥测 events.jsonl（含应用提案前后的工具调用，用于归因 + 摩擦聚类）
      const telemetryDir = resolveTelemetryRoot({ cwd: env.root });
      fs.mkdirSync(telemetryDir, { recursive: true });

      // 创建一个已应用的提示词提案（时间戳设为 t0）
      const applied = createProposal({
        projectRoot: env.root,
        kind: "prompt",
        target: ".equaxis/instructions.md",
        content: "# Guard\nAlways verify paths before running shell commands.\n",
        reason: "Initial test proposal"
      });
      approveAndApplyProposal({ projectRoot: env.root, id: applied.id, approvedBy: "human" });

      const appliedRecord = listProposals({ projectRoot: env.root }).find((p) => p.id === applied.id);
      assert.ok(appliedRecord?.appliedAt);
      const appliedMs = Date.parse(appliedRecord.appliedAt);

      const telemetryLines = [
        // 生效前 4 次 bash 同类报错（同时形成高危摩擦簇）
        ...[1, 2, 3, 4].map((i) => ({
          timestamp: new Date(appliedMs - i * 10_000).toISOString(),
          event: "tool_result",
          traceId: `tr-pre-${i}`,
          sessionId: `s-pre-${i}`,
          data: { toolName: "bash", isError: true, durationMs: 120, errorSignature: "ENOENT missing config" }
        })),
        // 生效后 4 次成功
        ...[1, 2, 3, 4].map((i) => ({
          timestamp: new Date(appliedMs + i * 10_000).toISOString(),
          event: "tool_result",
          traceId: `tr-post-${i}`,
          sessionId: `s-post-${i}`,
          data: { toolName: "bash", isError: false, durationMs: 80 }
        }))
      ];
      fs.writeFileSync(
        path.join(telemetryDir, "events.jsonl"),
        telemetryLines.map((e) => JSON.stringify(e)).join("\n") + "\n",
        "utf8"
      );

      // 3. 放入一个待审技能候选
      createSkillCandidate({
        projectRoot: env.root,
        skillName: "recover-bash-enoent",
        description: "Verify config existence before running build script",
        content: "# recover-bash-enoent\nCheck config file first.\n",
        evidence: ["tr-pre-1", "tr-pre-2"]
      });

      // 4. 运行统一 RSI 巡检
      const report = runRsiScan({ projectRoot: env.root, persistOutcomes: true });
      assert.equal(report.summary.eventsScanned, 8);
      assert.ok(report.summary.frictionClusters >= 1);
      assert.equal(report.summary.driftedMemories, 1);
      assert.equal(report.summary.pendingSkillCandidates, 1);
      assert.equal(report.summary.appliedProposals, 1);
      assert.equal(report.summary.improvedProposals, 1);
      assert.ok(report.recommendations.length >= 1, "应产出至少 1 条可审核改进建议");

      // 5. 将第一条推荐一键转入待审提案，随后人类带批注驳回
      const targetRec = report.recommendations[0];
      const drafted = draftProposalFromRecommendation({
        projectRoot: env.root,
        recommendation: targetRec
      });
      assert.equal(drafted.status, "pending");
      assert.equal(drafted.fingerprint, targetRec.fingerprint);

      rejectProposal({
        projectRoot: env.root,
        id: drafted.id,
        approvedBy: "human",
        humanNotes: "已通过 CI 脚本解决，不再需要此类提示词提案"
      });

      // 6. 再次巡检：已被人类驳回的指纹绝不应重复推荐
      const reportAfterReject = runRsiScan({ projectRoot: env.root, persistOutcomes: false });
      assert.equal(
        reportAfterReject.recommendations.some((r) => r.fingerprint === targetRec.fingerprint),
        false,
        "人类已驳回的指纹不得被重复推荐"
      );
    });
  } finally {
    env.cleanup();
  }
});

test("Deny & Steer 纠偏原因端到端贯通：RPC 审批裁决 -> approval-flow blockReason -> 遥测 userReason -> RSI 摩擦信号", async () => {
  const env = makeTempProject("equaxis-deny-steer-");
  try {
    const sentResponses = [];
    const emittedEvents = [];
    const pendingDialogs = new Map([
      [
        "apr-steer-1",
        {
          id: "req-1",
          approvalId: "apr-steer-1",
          toolName: "bash",
          summary: "rm -rf dist",
          risk: "high",
          isApproval: true,
          method: "select",
          options: ["Approve this call", "Deny this call", "Deny and rephrase this call"]
        }
      ]
    ]);

    // 1. Hub Daemon / Pi RPC 审批裁决携带用户纠偏说明
    const handled = resolveApprovalDialogEntry({
      pendingApprovalDialogs: pendingDialogs,
      approvalId: "apr-steer-1",
      decision: "deny",
      responseValue: "不要删整个 dist，仅清理 dist/cache 目录",
      sendExtensionUiResponse: (id, payload) => sentResponses.push({ id, payload }),
      emit: (ev) => emittedEvents.push(ev),
      sessionId: "sess-steer-1"
    });
    assert.equal(handled, true);
    assert.equal(sentResponses.length, 1);
    assert.equal(sentResponses[0].payload.value, "Deny and rephrase: 不要删整个 dist，仅清理 dist/cache 目录");

    // 2. 将该回执喂入真实 requestToolApproval，验证返回给模型的 blockReason 与写入遥测的 userReason
    const traced = [];
    const state = {
      mode: "enforce",
      phase: "planning",
      approvedCalls: 0,
      blockedCalls: 0,
      denyRephraseCountThisTurn: 0,
      sessionApprovalRules: []
    };
    const res = await requestToolApproval({
      event: { toolCallId: "tc-1", toolName: "bash", input: { command: "rm -rf dist" } },
      ctx: {
        hasUI: true,
        mode: "rpc",
        ui: {
          notify() {},
          setStatus() {},
          async select() {
            return sentResponses[0].payload.value;
          }
        },
        sessionManager: { getSessionId: () => "sess-steer-1" }
      },
      state,
      config: {
        traceDir: ".equaxis/telemetry",
        approval: { denyRephrase: true, maxDenyRephrasePerTurn: 2, timeoutMs: 5000, webQueue: { enabled: false } }
      },
      projectRoot: env.root,
      classification: { risk: "high", reason: "destructive shell delete", approval: true, ruleId: "shell.rm" },
      decision: { target: "bash", risk: "high" },
      trace: (_ctx, eventName, data) =>
        traced.push({ timestamp: new Date().toISOString(), event: eventName, traceId: "tr-steer", sessionId: "sess-steer-1", data }),
      updateStatus() {}
    });

    assert.equal(res.approved, false);
    assert.equal(res.rephrase, true);
    assert.match(res.block.reason, /不要删整个 dist，仅清理 dist\/cache 目录/);

    const rephraseEv = traced.find((e) => e.event === "approval_denied_rephrase");
    assert.ok(rephraseEv, "必须发射 approval_denied_rephrase 遥测事件");
    assert.equal(rephraseEv.data.userReason, "不要删整个 dist，仅清理 dist/cache 目录");

    // 3. 遥测事件直接被 RSI 摩擦挖掘捕获为 high 严重度 approval_friction 信号
    const signals = extractFrictionSignals(traced);
    const hit = signals.find((s) => s.category === "approval_friction");
    assert.ok(hit, "RSI 摩擦挖掘器必须捕获 approval_denied_rephrase");
    assert.equal(hit.severity, "high");
    assert.match(hit.summary, /不要删整个 dist，仅清理 dist\/cache 目录/);
  } finally {
    env.cleanup();
  }
});
