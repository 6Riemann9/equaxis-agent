/**
 * Equaxis 人机协同 RSI（Human-in-the-Loop Recursive Self-Improvement）统一引擎。
 *
 * 严格不变量：
 * 1. 所有信号分析（遥测摩擦聚类、策略热点审计、模型路由建议、记忆漂移扫描、提案归因评估）均为只读或仅写入待审账本；
 * 2. 绝不绕过人类审批直接改写项目源码、规则、技能或用户个人模型选择（严守“模型由用户决定”红线）；
 * 3. 尊重人类历史驳回批注与去重指纹，避免反复推送已否决提案。
 */

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  analyzeProjectFriction,
  compareRsiWindowMetrics,
  openProjectTelemetryReadOnly
} from "#observability";
import { resolveProjectRuntimeDir } from "#protocol/equaxis-paths";
import { detectMemoryDrift, resolveMemoryRoot, scanMemoryFiles } from "#memory";
import {
  aggregateExecutionStats,
  auditPolicyHotspots,
  recommendModelRouting
} from "./adaptive-router.mjs";
import { loadEquaxisConfig } from "./equaxis-config.mjs";
import {
  createProposal,
  listProposals,
  recordProposalOutcome
} from "./refine-store.mjs";
import { VersionStore } from "./version-store.mjs";

function slugifySkillName(raw) {
  const slug = String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "workflow-guard";
}

function readL1DecisionsReadOnly(projectRoot, traceDir) {
  const dir = resolveProjectRuntimeDir(projectRoot, { rawDir: traceDir, defaultSubdir: "" });
  const file = path.join(dir, "l1-decisions.jsonl");
  if (!fs.existsSync(file)) return [];
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 10 * 1024 * 1024) return [];
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
    const records = [];
    for (const line of lines.slice(-2000)) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === "object") records.push(parsed);
      } catch {
        // catch-ok: 忽略损坏的单行 L1 审计日志以免中断整体巡检
      }
    }
    return records;
  } catch {
    // catch-ok: 读取 L1 审计日志失败时返回空数组，避免阻断只读 RSI 巡检
    return [];
  }
}

function scanMemoryDriftReadOnly(projectRoot, cfg) {
  try {
    const memoryRoot = resolveMemoryRoot({
      cwd: projectRoot,
      storage: cfg.memory?.storage ?? "project-global",
      rootDir: cfg.memory?.rootDir ?? ".equaxis/memory"
    });
    if (!fs.existsSync(memoryRoot)) {
      return { totalNotes: 0, drifted: [] };
    }
    const notes = scanMemoryFiles(memoryRoot, { maxFiles: Infinity, includeWiki: true });
    if (!notes.length) return { totalNotes: 0, drifted: [] };
    const checked = detectMemoryDrift(notes, projectRoot);
    const drifted = checked
      .filter((note) => note.drift && (note.drift.status === "drifted" || note.drift.status === "missing"))
      .map((note) => ({
        relPath: note.relPath,
        name: note.name || note.relPath,
        status: note.drift.status,
        warning: note.drift.warning,
        relatedFiles: note.relatedFiles ?? []
      }));
    return { totalNotes: notes.length, drifted };
  } catch {
    // catch-ok: 记忆目录不存在或不可读时降级为空漂移集合
    return { totalNotes: 0, drifted: [] };
  }
}

function buildRecommendationFingerprint(source, key) {
  return `${source}:${createHash("sha256").update(String(key)).digest("hex").slice(0, 12)}`;
}

function buildDraftSkillMarkdown({ slug, title, triggers, summary, traceIds }) {
  const cleanTriggers = [...new Set(triggers.filter(Boolean))].slice(0, 6);
  const evidence = traceIds.slice(0, 5);
  const lines = [
    "---",
    `name: ${slug}`,
    `description: ${title.replace(/[\r\n:]+/g, " ").trim().slice(0, 140)}`,
    `triggers: [${cleanTriggers.join(", ")}]`,
    "category: rsi-guardrail",
    ...(evidence.length ? [`evidence: [${evidence.join(", ")}]`] : []),
    "source: rsi-friction-miner",
    "---",
    "",
    `# ${title}`,
    "",
    "## 观察到的运行摩擦",
    summary,
    "",
    "## 建议执行步骤（请人审修订后再批准）",
    "1. 执行对应操作前先确认前置条件、路径或参数完整性。",
    "2. 若同类报错再次出现，记录根因到任务 `ruledOut` 并切换排查策略，避免重复尝试。",
    "3. 完成变更后运行最小定向验证命令确认现象消除。",
    ""
  ];
  return lines.join("\n");
}

function readInstructionsDraft(projectRoot, sectionHeading, bulletText) {
  const rel = ".equaxis/instructions.md";
  const abs = path.join(projectRoot, rel);
  let existing = "";
  try {
    if (fs.existsSync(abs) && fs.lstatSync(abs).isFile()) {
      existing = fs.readFileSync(abs, "utf8");
    }
  } catch {
    existing = "";
  }
  const addition = `\n## ${sectionHeading}\n- ${bulletText}\n`;
  if (!existing.trim()) {
    return `# Project Collaboration Rules\n${addition}`;
  }
  return `${existing.trimEnd()}\n${addition}`;
}

/**
 * 为所有已应用的历史 Refine 提案计算生效前后对照窗口归因（并可选写回账本）。
 * @param {{ projectRoot?: string; includeArchives?: boolean; windowHours?: number; minWindowToolCalls?: number; persist?: boolean; events?: Array<Record<string, any>> }} [options]
 */
export function evaluateAppliedProposals({
  projectRoot = process.cwd(),
  includeArchives = true,
  windowHours = 72,
  minWindowToolCalls = 3,
  persist = true,
  events: injectedEvents
} = {}) {
  const root = fs.realpathSync(projectRoot);
  const cfg = loadEquaxisConfig(root);
  const events = Array.isArray(injectedEvents)
    ? injectedEvents
    : openProjectTelemetryReadOnly({
        cwd: root,
        storage: cfg.observability?.storage ?? "project-global",
        rootDir: cfg.observability?.rootDir ?? "",
        limit: 4000,
        includeArchives
      }).events;

  const proposals = listProposals({ projectRoot: root });
  const results = [];
  for (const proposal of proposals) {
    if (proposal.status !== "applied") continue;
    const appliedAt = proposal.appliedAt || proposal.reviewedAt || proposal.createdAt;
    if (!appliedAt) continue;
    const outcome = compareRsiWindowMetrics(events, {
      appliedAt,
      windowHours,
      minWindowToolCalls,
      slowToolThresholdMs: cfg.reliability?.costBrake?.slowToolThresholdMs ?? 15_000
    });
    if (persist) {
      try {
        recordProposalOutcome({ projectRoot: root, id: proposal.id, outcome });
      } catch {
        // catch-ok: 并发锁竞争时仍返回只读归因结果，不阻断巡检
      }
    }
    results.push({
      proposalId: proposal.id,
      target: proposal.target,
      kind: proposal.kind,
      appliedAt,
      outcome
    });
  }
  return results;
}

/**
 * 运行完整的人机协同 RSI 巡检（只读感知 + 诊断推荐生成，不自动落盘改文件或改模型配置）。
 * @param {{ projectRoot?: string; includeArchives?: boolean; maxRecommendations?: number; windowHours?: number; minWindowToolCalls?: number; persistOutcomes?: boolean; events?: Array<Record<string, any>>; approvalHistory?: Array<Record<string, any>> }} [options]
 */
export function runRsiScan({
  projectRoot = process.cwd(),
  includeArchives = true,
  maxRecommendations = 12,
  windowHours = 72,
  minWindowToolCalls = 3,
  persistOutcomes = false,
  events: injectedEvents,
  approvalHistory: injectedApprovals
} = {}) {
  const root = fs.realpathSync(projectRoot);
  const cfg = loadEquaxisConfig(root);

  const telemetry = Array.isArray(injectedEvents)
    ? { events: injectedEvents, exists: injectedEvents.length > 0, filePath: "" }
    : openProjectTelemetryReadOnly({
        cwd: root,
        storage: cfg.observability?.storage ?? "project-global",
        rootDir: cfg.observability?.rootDir ?? "",
        limit: 4000,
        includeArchives
      });

  const events = telemetry.events ?? [];
  const friction = analyzeProjectFriction(events, {
    slowToolThresholdMs: cfg.reliability?.costBrake?.slowToolThresholdMs ?? 15_000
  });

  // 1) 审批热点与过宽白名单审计（真正接线 adaptive-router.mjs）
  const approvalHistory = Array.isArray(injectedApprovals)
    ? injectedApprovals
    : readL1DecisionsReadOnly(root, cfg.reliability?.traceDir);
  const policyAudit = auditPolicyHotspots({
    approvalHistory,
    allowlistRules: cfg.reliability?.commandAllowlist?.extraCommands ?? [],
    minSamples: 3
  });

  // 2) 模型路由纯建议（严格 mode: "suggest"，绝不擅自改写用户模型）
  const executionStats = aggregateExecutionStats(events);
  const routingAdvice = recommendModelRouting({
    stats: executionStats,
    mode: "suggest",
    minSamples: 3
  });

  // 3) 记忆漂移扫描
  const memoryDrift = scanMemoryDriftReadOnly(root, cfg);

  // 4) 待审技能候选统计
  let pendingSkillCandidates = [];
  try {
    const versionStore = new VersionStore({ projectRoot: root });
    pendingSkillCandidates = versionStore
      .list("skill")
      .filter((item) => item.status === "candidate" || item.status === "reviewed")
      .map((item) => ({
        id: item.id,
        skillName: item.metadata?.skillName ?? item.id,
        status: item.status,
        createdAt: item.createdAt,
        description: item.metadata?.description ?? ""
      }));
  } catch {
    pendingSkillCandidates = [];
  }

  // 5) 历史提案与生效归因评估
  const existingProposals = listProposals({ projectRoot: root });
  const rejectedFingerprints = new Set(
    existingProposals
      .filter((p) => p.status === "rejected" && p.fingerprint)
      .map((p) => p.fingerprint)
  );
  const activeFingerprints = new Set(
    existingProposals
      .filter((p) => (p.status === "pending" || p.status === "applied") && p.fingerprint)
      .map((p) => p.fingerprint)
  );
  const appliedOutcomes = evaluateAppliedProposals({
    projectRoot: root,
    includeArchives,
    windowHours,
    minWindowToolCalls,
    persist: persistOutcomes,
    events
  });

  // 6) 生成去重、带证据血缘的人审候选推荐
  const recommendations = [];
  const pushRec = (rec) => {
    if (recommendations.length >= maxRecommendations) return;
    if (rejectedFingerprints.has(rec.fingerprint) || activeFingerprints.has(rec.fingerprint)) return;
    if (recommendations.some((item) => item.fingerprint === rec.fingerprint)) return;
    recommendations.push(rec);
  };

  for (const cluster of friction.clusters) {
    const fingerprint = buildRecommendationFingerprint("friction", cluster.clusterId);
    if (cluster.category === "repeated_tool_error" || cluster.category === "loop_guard_intervention") {
      const slug = slugifySkillName(`guard-${cluster.toolName || cluster.category}-${cluster.clusterId.slice(-4)}`);
      const title = `沉淀防复发技能：${cluster.toolName || cluster.category}`;
      pushRec({
        id: `rec_${cluster.clusterId}`,
        source: "friction_miner",
        severity: cluster.severity,
        fingerprint,
        title,
        summary: cluster.summary,
        draft: {
          kind: "skill",
          target: `.equaxis/skills/${slug}/SKILL.md`,
          title,
          reason: `根据遥测摩擦聚类 ${cluster.clusterId}（出现 ${cluster.count} 次）：${cluster.summary}`,
          content: buildDraftSkillMarkdown({
            slug,
            title,
            triggers: [cluster.toolName || "", cluster.category.replaceAll("_", " ")],
            summary: cluster.summary,
            traceIds: cluster.traceIds
          }),
          source: "friction_miner",
          fingerprint,
          evidence: {
            clusterId: cluster.clusterId,
            traceIds: cluster.traceIds,
            summary: cluster.summary,
            metrics: { occurrences: cluster.count }
          }
        }
      });
    } else if (cluster.category === "approval_friction" || cluster.category === "user_steer_correction" || cluster.category === "review_or_acceptance_failure") {
      const title = `补充项目协作规范：缓解 ${cluster.category}`;
      pushRec({
        id: `rec_${cluster.clusterId}`,
        source: "friction_miner",
        severity: cluster.severity,
        fingerprint,
        title,
        summary: cluster.summary,
        draft: {
          kind: "prompt",
          target: ".equaxis/instructions.md",
          title,
          reason: `根据运行摩擦聚类 ${cluster.clusterId}（出现 ${cluster.count} 次）：${cluster.summary}`,
          content: readInstructionsDraft(
            root,
            `RSI 协作约束 (${cluster.clusterId})`,
            `针对近期高频摩擦「${cluster.summary}」，执行前先确认范围并优先采用只读探索或小步样板验证。`
          ),
          source: "friction_miner",
          fingerprint,
          evidence: {
            clusterId: cluster.clusterId,
            traceIds: cluster.traceIds,
            summary: cluster.summary,
            metrics: { occurrences: cluster.count }
          }
        }
      });
    } else if (cluster.category === "slow_or_costly_path") {
      const currentSlow = Number(cfg.reliability?.costBrake?.slowToolThresholdMs ?? 15_000);
      const title = `记录慢路径诊断：${cluster.toolName || "tool"}`;
      pushRec({
        id: `rec_${cluster.clusterId}`,
        source: "friction_miner",
        severity: cluster.severity,
        fingerprint,
        title,
        summary: cluster.summary,
        draft: {
          kind: "note",
          target: `slow-path/${cluster.toolName || "tool"}`,
          title,
          reason: `当前慢工具阈值 ${currentSlow}ms 下命中 ${cluster.count} 次瓶颈：${cluster.summary}`,
          content: `慢路径聚类 ${cluster.clusterId}\n摘要：${cluster.summary}\n建议：缩小单次命令作用域或启用定向测试/分页检索。`,
          source: "friction_miner",
          fingerprint,
          evidence: {
            clusterId: cluster.clusterId,
            traceIds: cluster.traceIds,
            summary: cluster.summary,
            metrics: { occurrences: cluster.count, thresholdMs: currentSlow }
          }
        }
      });
    }
  }

  for (const patch of policyAudit.tighteningPatches.slice(0, 4)) {
    const fingerprint = buildRecommendationFingerprint("policy_audit", `${patch.ruleId}:${patch.issue}`);
    const title = `策略收紧建议：${patch.ruleId} (${patch.issue})`;
    pushRec({
      id: `rec_pol_${fingerprint.slice(-8)}`,
      source: "policy_audit",
      severity: patch.issue === "overly_broad_allowlist" ? "high" : "medium",
      fingerprint,
      title,
      summary: patch.rationale,
      draft: {
        kind: "note",
        target: `policy-audit/${patch.ruleId}`,
        title,
        reason: patch.rationale,
        content: [
          `规则 ID：${patch.ruleId}`,
          `问题类型：${patch.issue}`,
          `当前模式：${patch.currentPattern}`,
          `建议动作：${patch.suggestedAction}`,
          `建议模式：${patch.suggestedPattern}`,
          "",
          "说明：安全策略受内核不可自改红线保护，需由人工确认后在项目/个人配置中应用。"
        ].join("\n"),
        source: "policy_audit",
        fingerprint,
        evidence: {
          summary: patch.rationale
        }
      }
    });
  }

  if (memoryDrift.drifted.length > 0) {
    const samplePaths = memoryDrift.drifted.slice(0, 5).map((d) => d.relPath);
    const fingerprint = buildRecommendationFingerprint("memory_drift", samplePaths.join("|"));
    const title = `记忆漂移修复清单（${memoryDrift.drifted.length} 篇过时）`;
    pushRec({
      id: `rec_drift_${fingerprint.slice(-8)}`,
      source: "memory_drift",
      severity: memoryDrift.drifted.length >= 3 ? "high" : "medium",
      fingerprint,
      title,
      summary: `检测到 ${memoryDrift.drifted.length} 篇项目记忆关联代码已变动或缺失：${samplePaths.join(", ")}`,
      draft: {
        kind: "note",
        target: "memory-drift/review",
        title,
        reason: `发现 ${memoryDrift.drifted.length} 篇已漂移记忆笔记，建议核对后运行 /memory-dream 或更新对应笔记`,
        content: memoryDrift.drifted
          .slice(0, 12)
          .map((d) => `- [${d.status}] ${d.relPath}: ${d.warning}`)
          .join("\n"),
        source: "memory_drift",
        fingerprint,
        evidence: {
          summary: `drifted=${memoryDrift.drifted.length}/${memoryDrift.totalNotes}`,
          metrics: { driftedNotes: memoryDrift.drifted.length, totalNotes: memoryDrift.totalNotes }
        }
      }
    });
  }

  return {
    scannedAt: new Date().toISOString(),
    projectRoot: root,
    summary: {
      eventsScanned: friction.totalEventsScanned,
      frictionSignals: friction.totalSignals,
      frictionClusters: friction.clusterCount,
      highSeverityClusters: friction.highSeverityClusters,
      policyHotspots: policyAudit.hotspotCount,
      routingSuggestions: routingAdvice.recommendations.length,
      driftedMemories: memoryDrift.drifted.length,
      pendingSkillCandidates: pendingSkillCandidates.length,
      pendingProposals: existingProposals.filter((p) => p.status === "pending").length,
      appliedProposals: appliedOutcomes.length,
      degradedProposals: appliedOutcomes.filter((item) => item.outcome.verdict === "degraded").length,
      improvedProposals: appliedOutcomes.filter((item) => item.outcome.verdict === "improved").length
    },
    frictionClusters: friction.clusters,
    policyHotspots: policyAudit.tighteningPatches,
    routingSuggestions: routingAdvice.recommendations,
    memoryDrift: memoryDrift.drifted,
    pendingSkillCandidates,
    appliedOutcomes,
    recommendations
  };
}

/**
 * 将单条 RSI 巡检推荐或诊断发现一键写入待人工审核的 Refine 提案账本（绝不自动生效）。
 */
export function draftProposalFromRecommendation({ projectRoot, recommendation }) {
  if (!recommendation || typeof recommendation !== "object") {
    throw new Error("recommendation is required");
  }
  const draft = recommendation.draft ?? recommendation;
  return createProposal({
    projectRoot,
    kind: draft.kind,
    target: draft.target,
    content: draft.content,
    dotPath: draft.dotPath,
    value: draft.value,
    reason: draft.reason,
    title: draft.title ?? recommendation.title,
    source: draft.source ?? recommendation.source ?? "friction_miner",
    fingerprint: draft.fingerprint ?? recommendation.fingerprint,
    evidence: draft.evidence
  });
}
