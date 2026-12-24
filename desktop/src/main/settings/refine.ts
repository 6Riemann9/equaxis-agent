import fs from "node:fs";
import type {
  MemoryDreamRollbackResult,
  MemoryDreamStatusResult,
  RefineAction,
  RefineCreateInput,
  RefineEditInput,
  RefineProposal,
  RefineProposalDetail,
  RefineResult,
  RefineVerifyResult,
  RsiScanReport,
  SkillCandidateReviewInput,
  SkillsCandidatesResult
} from "../../shared/protocol.js";
import type { SettingsOpsContext } from "../desktop-runtime/settings-ops.js";
import { importRepoModule } from "../paths.js";

type Action = "approveAndApplyProposal" | "rejectProposal" | "rollbackProposal";
type Review = (input: { projectRoot: string; id: string; approvedBy: "human"; humanNotes?: string }) => { conflict?: boolean };
type RefineStoreModule = Record<Action, Review> & {
  listProposals(input: { projectRoot: string }): RefineProposal[];
  getProposalDetail(input: { projectRoot: string; id: string }): RefineProposalDetail;
  createProposal(input: Record<string, unknown>): RefineProposal;
  editProposal(input: Record<string, unknown>): RefineProposal;
  verifyProposal(input: { projectRoot: string; id: string }): { id: string; verification: RefineVerifyResult["verification"] };
};

interface RsiEngineModule {
  runRsiScan(input: { projectRoot: string; includeArchives?: boolean; persistOutcomes?: boolean }): RsiScanReport;
}

interface SkillLifecycleModule {
  listSkillCandidates(input: { projectRoot: string }): SkillsCandidatesResult["candidates"];
  listRetiredSkills(input: { projectRoot: string }): SkillsCandidatesResult["retired"];
  applySkillCandidate(input: { projectRoot: string; id: string; decision?: Record<string, unknown> }): unknown;
  rejectSkillCandidate(input: { projectRoot: string; id: string; reason?: string }): unknown;
  rollbackSkillCandidate(input: { projectRoot: string; id: string; decision?: Record<string, unknown> }): unknown;
  retireSkill(input: { projectRoot: string; name: string; reason: string }): unknown;
}

interface MemoryKernelModule {
  resolveMemoryRoot(input: { cwd: string; storage?: string; rootDir?: string }): string;
  scanMemoryFiles(root: string, opts?: Record<string, unknown>): Array<{ relPath: string; name?: string; relatedFiles?: string[] }>;
  detectMemoryDrift(notes: unknown[], cwd: string): Array<{ relPath: string; name?: string; relatedFiles?: string[]; drift?: { status: string; warning: string } }>;
  listDreamHistory(root: string, opts?: { limit?: number }): Array<Record<string, unknown>>;
  rollbackDreamCycle(root: string, opts?: { cycleId?: string }): {
    ok?: boolean;
    cycleId?: string;
    restoredFiles?: string[] | number;
    removedFiles?: string[] | number;
    error?: string;
  };
}

interface EquaxisConfigModule {
  loadEquaxisConfig(root: string): { memory?: { storage?: string; rootDir?: string } };
}

export async function listRefineProposals(ctx: SettingsOpsContext, cwd: string): Promise<RefineProposal[]> {
  const projectRoot = ctx.workspaceAuth.assertAuthorizedWorkspace(cwd);
  const store = await importRepoModule<RefineStoreModule>("src/refine-store.mjs", ctx.repoRoot);
  return store.listProposals({ projectRoot });
}

export async function getRefineProposalDetail(
  ctx: SettingsOpsContext,
  { cwd, id }: { cwd: string; id: string }
): Promise<RefineProposalDetail> {
  const projectRoot = ctx.workspaceAuth.assertAuthorizedWorkspace(cwd);
  const store = await importRepoModule<RefineStoreModule>("src/refine-store.mjs", ctx.repoRoot);
  return store.getProposalDetail({ projectRoot, id });
}

export async function createRefineProposal(
  ctx: SettingsOpsContext,
  input: RefineCreateInput
): Promise<{ proposal: RefineProposal; proposals: RefineProposal[] }> {
  const projectRoot = ctx.workspaceAuth.assertAuthorizedWorkspace(input.cwd);
  const store = await importRepoModule<RefineStoreModule>("src/refine-store.mjs", ctx.repoRoot);
  const proposal = store.createProposal({
    projectRoot,
    kind: input.kind,
    target: input.target,
    content: input.content,
    dotPath: input.dotPath,
    value: input.value,
    reason: input.reason,
    title: input.title,
    source: input.source ?? "manual",
    fingerprint: input.fingerprint,
    evidence: input.evidence
  });
  return { proposal, proposals: store.listProposals({ projectRoot }) };
}

export async function editRefineProposal(
  ctx: SettingsOpsContext,
  input: RefineEditInput
): Promise<{ proposal: RefineProposal; proposals: RefineProposal[] }> {
  const projectRoot = ctx.workspaceAuth.assertAuthorizedWorkspace(input.cwd);
  const store = await importRepoModule<RefineStoreModule>("src/refine-store.mjs", ctx.repoRoot);
  const proposal = store.editProposal({
    projectRoot,
    id: input.id,
    editedBy: "human",
    ...(input.content !== undefined ? { content: input.content } : {}),
    ...(input.value !== undefined ? { value: input.value } : {}),
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.humanNotes !== undefined ? { humanNotes: input.humanNotes } : {})
  });
  return { proposal, proposals: store.listProposals({ projectRoot }) };
}

export async function verifyRefineProposal(
  ctx: SettingsOpsContext,
  { cwd, id }: { cwd: string; id: string }
): Promise<RefineVerifyResult> {
  const projectRoot = ctx.workspaceAuth.assertAuthorizedWorkspace(cwd);
  const store = await importRepoModule<RefineStoreModule>("src/refine-store.mjs", ctx.repoRoot);
  const res = store.verifyProposal({ projectRoot, id });
  return { id: res.id, verification: res.verification, proposals: store.listProposals({ projectRoot }) };
}

export async function scanRsiSignals(
  ctx: SettingsOpsContext,
  params: { cwd: string; includeArchives?: boolean; persistOutcomes?: boolean }
): Promise<RsiScanReport> {
  const projectRoot = ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd);
  const rsi = await importRepoModule<RsiEngineModule>("src/rsi-engine.mjs", ctx.repoRoot);
  return rsi.runRsiScan({
    projectRoot,
    includeArchives: params.includeArchives ?? true,
    persistOutcomes: params.persistOutcomes ?? true
  });
}

export async function reviewRefineProposal(
  ctx: SettingsOpsContext,
  { cwd, id, humanNotes }: RefineAction,
  action: Action
): Promise<RefineResult> {
  const projectRoot = ctx.workspaceAuth.assertAuthorizedWorkspace(cwd);
  const store = await importRepoModule<RefineStoreModule>("src/refine-store.mjs", ctx.repoRoot);
  const result = store[action]({
    projectRoot,
    id,
    approvedBy: "human",
    ...(humanNotes ? { humanNotes } : {})
  });
  if (!result.conflict && action !== "rejectProposal") ctx.agentBridge.invalidateIdleRuntimes?.();
  return { conflict: !!result.conflict, proposals: store.listProposals({ projectRoot }) };
}

export async function listSkillCandidatesOps(
  ctx: SettingsOpsContext,
  cwd: string
): Promise<SkillsCandidatesResult> {
  const projectRoot = ctx.workspaceAuth.assertAuthorizedWorkspace(cwd);
  const lifecycle = await importRepoModule<SkillLifecycleModule>("src/skill-lifecycle.mjs", ctx.repoRoot);
  return {
    candidates: lifecycle.listSkillCandidates({ projectRoot }),
    retired: lifecycle.listRetiredSkills({ projectRoot })
  };
}

export async function reviewSkillCandidateOps(
  ctx: SettingsOpsContext,
  input: SkillCandidateReviewInput
): Promise<SkillsCandidatesResult> {
  const projectRoot = ctx.workspaceAuth.assertAuthorizedWorkspace(input.cwd);
  const lifecycle = await importRepoModule<SkillLifecycleModule>("src/skill-lifecycle.mjs", ctx.repoRoot);
  if (input.action === "approve") {
    lifecycle.applySkillCandidate({
      projectRoot,
      id: input.id,
      decision: { action: "deploy", reason: input.reason || "approved in Equaxis Desktop" }
    });
    ctx.agentBridge.invalidateIdleRuntimes?.();
  } else if (input.action === "reject") {
    lifecycle.rejectSkillCandidate({
      projectRoot,
      id: input.id,
      reason: input.reason || "rejected in Equaxis Desktop"
    });
  } else {
    lifecycle.rollbackSkillCandidate({
      projectRoot,
      id: input.id,
      decision: { action: "rollback", reason: input.reason || "rolled back in Equaxis Desktop" }
    });
    ctx.agentBridge.invalidateIdleRuntimes?.();
  }
  return {
    candidates: lifecycle.listSkillCandidates({ projectRoot }),
    retired: lifecycle.listRetiredSkills({ projectRoot })
  };
}

export async function retireSkillOps(
  ctx: SettingsOpsContext,
  input: { cwd: string; name: string; reason: string }
): Promise<SkillsCandidatesResult> {
  const projectRoot = ctx.workspaceAuth.assertAuthorizedWorkspace(input.cwd);
  const lifecycle = await importRepoModule<SkillLifecycleModule>("src/skill-lifecycle.mjs", ctx.repoRoot);
  lifecycle.retireSkill({
    projectRoot,
    name: input.name,
    reason: input.reason || "retired by human review"
  });
  ctx.agentBridge.invalidateIdleRuntimes?.();
  return {
    candidates: lifecycle.listSkillCandidates({ projectRoot }),
    retired: lifecycle.listRetiredSkills({ projectRoot })
  };
}

function normalizeDreamHistory(raw: Array<Record<string, unknown>>): MemoryDreamStatusResult["history"] {
  return raw.map((item) => ({
    cycleId: String(item.cycleId ?? item.id ?? ""),
    startedAt: String(item.startedAt ?? item.at ?? ""),
    ...(typeof item.finishedAt === "string" ? { finishedAt: item.finishedAt } : {}),
    status: String(item.status ?? "unknown"),
    ...(typeof item.sessionsConsolidated === "number" ? { sessionsConsolidated: item.sessionsConsolidated } : {}),
    ...(typeof item.notesUpdated === "number" ? { notesUpdated: item.notesUpdated } : {}),
    ...(typeof item.snapshotId === "string" ? { snapshotId: item.snapshotId } : {}),
    ...(item.rolledBack === true ? { rolledBack: true } : {})
  })).filter((item) => item.cycleId.length > 0);
}

export async function getMemoryDreamStatusOps(
  ctx: SettingsOpsContext,
  cwd: string
): Promise<MemoryDreamStatusResult> {
  const projectRoot = ctx.workspaceAuth.assertAuthorizedWorkspace(cwd);
  const [mem, cfgMod] = await Promise.all([
    importRepoModule<MemoryKernelModule>("packages/memory/index.mjs", ctx.repoRoot),
    importRepoModule<EquaxisConfigModule>("src/equaxis-config.mjs", ctx.repoRoot)
  ]);
  const cfg = cfgMod.loadEquaxisConfig(projectRoot);
  const memoryRoot = mem.resolveMemoryRoot({
    cwd: projectRoot,
    storage: cfg.memory?.storage ?? "project-global",
    rootDir: cfg.memory?.rootDir ?? ".equaxis/memory"
  });
  if (!fs.existsSync(memoryRoot)) {
    return { ok: true, history: [], drifted: [], totalNotes: 0 };
  }
  const history = normalizeDreamHistory(mem.listDreamHistory(memoryRoot, { limit: 12 }) ?? []);
  const notes = mem.scanMemoryFiles(memoryRoot, { maxFiles: Infinity, includeWiki: true });
  const checked = mem.detectMemoryDrift(notes, projectRoot);
  const drifted = checked
    .filter((n) => n.drift && (n.drift.status === "drifted" || n.drift.status === "missing"))
    .map((n) => ({
      relPath: n.relPath,
      name: n.name || n.relPath,
      status: n.drift!.status,
      warning: n.drift!.warning,
      relatedFiles: n.relatedFiles ?? []
    }));
  return { ok: true, history, drifted, totalNotes: notes.length };
}

export async function rollbackMemoryDreamOps(
  ctx: SettingsOpsContext,
  input: { cwd: string; cycleId?: string }
): Promise<MemoryDreamRollbackResult> {
  const projectRoot = ctx.workspaceAuth.assertAuthorizedWorkspace(input.cwd);
  const [mem, cfgMod] = await Promise.all([
    importRepoModule<MemoryKernelModule>("packages/memory/index.mjs", ctx.repoRoot),
    importRepoModule<EquaxisConfigModule>("src/equaxis-config.mjs", ctx.repoRoot)
  ]);
  const cfg = cfgMod.loadEquaxisConfig(projectRoot);
  const memoryRoot = mem.resolveMemoryRoot({
    cwd: projectRoot,
    storage: cfg.memory?.storage ?? "project-global",
    rootDir: cfg.memory?.rootDir ?? ".equaxis/memory"
  });
  if (!fs.existsSync(memoryRoot)) {
    return { ok: false, error: "Memory directory not initialized", history: [] };
  }
  try {
    const res = mem.rollbackDreamCycle(memoryRoot, input.cycleId ? { cycleId: input.cycleId } : {});
    const history = normalizeDreamHistory(mem.listDreamHistory(memoryRoot, { limit: 12 }) ?? []);
    return {
      ok: res?.ok !== false,
      cycleId: res?.cycleId,
      restoredFiles: Array.isArray(res?.restoredFiles) ? res.restoredFiles.length : Number(res?.restoredFiles ?? 0),
      removedFiles: Array.isArray(res?.removedFiles) ? res.removedFiles.length : Number(res?.removedFiles ?? 0),
      ...(res?.error ? { error: res.error } : {}),
      history
    };
  } catch (err) {
    const history = normalizeDreamHistory(mem.listDreamHistory(memoryRoot, { limit: 12 }) ?? []);
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      history
    };
  }
}
