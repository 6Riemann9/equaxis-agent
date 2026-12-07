import { nowIso } from "./records.mjs";

export function buildBudgetSummary(teammates, budget) {
  const teamBudgetUsd = budget?.teamBudgetUsd ?? null;
  const teamSpendUsd = Number(
    teammates.reduce((sum, entry) => sum + (Number(entry.stats?.totalCostUsd) || 0), 0).toFixed(6)
  );
  return {
    teamBudgetUsd,
    teamSpendUsd,
    teamRemainingUsd: teamBudgetUsd !== null ? Number(Math.max(0, teamBudgetUsd - teamSpendUsd).toFixed(6)) : null,
    teamExceeded: teamBudgetUsd !== null && teamSpendUsd >= teamBudgetUsd,
    updatedAt: budget?.updatedAt ?? null,
    teammates: teammates.map((entry) => {
      const spendUsd = Number((Number(entry.stats?.totalCostUsd) || 0).toFixed(6));
      const limit = entry.budgetUsd ?? null;
      return {
        name: entry.name,
        budgetUsd: limit,
        spendUsd,
        remainingUsd: limit !== null ? Number(Math.max(0, limit - spendUsd).toFixed(6)) : null,
        exceeded: limit !== null && spendUsd >= limit
      };
    })
  };
}

export function evaluateBudgetCheck(teammates, budget, teammateOrName) {
  const teammate = typeof teammateOrName === "string"
    ? teammates.find((entry) => entry.name === teammateOrName)
    : teammates.find((entry) => entry.id === teammateOrName?.id || entry.name === teammateOrName?.name);
  if (teammate && teammate.budgetUsd !== null && teammate.budgetUsd !== undefined) {
    const spendUsd = Number((Number(teammate.stats?.totalCostUsd) || 0).toFixed(6));
    if (spendUsd >= teammate.budgetUsd) {
      return {
        allowed: false,
        scope: "teammate",
        limitUsd: teammate.budgetUsd,
        spendUsd,
        reason: `teammate @${teammate.name} budget exceeded ($${spendUsd.toFixed(4)} >= $${teammate.budgetUsd.toFixed(4)})`
      };
    }
  }
  const teamLimit = budget?.teamBudgetUsd ?? null;
  if (teamLimit !== null && teamLimit !== undefined) {
    const teamSpendUsd = Number(
      teammates.reduce((sum, entry) => sum + (Number(entry.stats?.totalCostUsd) || 0), 0).toFixed(6)
    );
    if (teamSpendUsd >= teamLimit) {
      return {
        allowed: false,
        scope: "team",
        limitUsd: teamLimit,
        spendUsd: teamSpendUsd,
        reason: `team budget exceeded ($${teamSpendUsd.toFixed(4)} >= $${teamLimit.toFixed(4)})`
      };
    }
  }
  return { allowed: true, scope: null, limitUsd: null, spendUsd: 0, reason: null };
}

export function buildCollaborationTopologySnapshot({ teammates, queue, messages, budget }) {
  const byId = new Map(teammates.map((t) => [t.id, t]));
  const tasksByTeammate = new Map();
  for (const task of queue) {
    if (!tasksByTeammate.has(task.teammateId)) tasksByTeammate.set(task.teammateId, []);
    tasksByTeammate.get(task.teammateId).push(task);
  }

  const nodes = teammates.map((t) => {
    const mine = tasksByTeammate.get(t.id) ?? [];
    return {
      id: t.id,
      name: t.name,
      persona: t.persona,
      model: t.model ?? null,
      hiredBy: t.hiredBy ?? null,
      budgetUsd: t.budgetUsd ?? null,
      spendUsd: Number((Number(t.stats?.totalCostUsd) || 0).toFixed(6)),
      stats: { ...t.stats },
      activeTasks: mine.filter((task) => task.status === "running" || task.status === "cancelling").length,
      pendingTasks: mine.filter((task) => task.status === "pending").length
    };
  });

  const edgeMap = new Map();
  const bumpEdge = (from, to, kind, at) => {
    if (!from || !to) return;
    const key = `${from}->${to}:${kind}`;
    const current = edgeMap.get(key) ?? { from, to, kind, count: 0, lastAt: null };
    current.count += 1;
    if (at && (!current.lastAt || String(at) > String(current.lastAt))) current.lastAt = at;
    edgeMap.set(key, current);
  };

  for (const teammate of teammates) {
    if (teammate.hiredBy) bumpEdge(teammate.hiredBy, teammate.name, "hire", teammate.createdAt);
  }

  const chains = [];
  for (const task of queue) {
    const target = byId.get(task.teammateId)?.name ?? null;
    if (!target) continue;
    const runSource = String(task.runSource ?? "");
    const delegator = task.delegatedFrom
      ?? task.handoff?.from
      ?? (runSource.startsWith("delegated:") ? runSource.slice("delegated:".length) : null);
    if (delegator) {
      bumpEdge(delegator, target, "delegate", task.createdAt);
      chains.push({
        taskId: task.id,
        from: delegator,
        to: target,
        parentTaskId: task.parentTaskId ?? task.handoff?.fromTaskId ?? null,
        status: task.status,
        depth: Number(task.handoff?.depth) || 1,
        createdAt: task.createdAt
      });
    } else if (runSource.startsWith("report:")) {
      bumpEdge(runSource.slice("report:".length), target, "report", task.createdAt);
    }
  }

  for (const message of messages) {
    if (message.from && message.from !== "human") {
      bumpEdge(message.from, message.to, "message", message.at);
    }
  }

  const edges = [...edgeMap.values()].sort(
    (a, b) => b.count - a.count || a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.kind.localeCompare(b.kind)
  );
  const budgetSummary = buildBudgetSummary(teammates, budget);

  return {
    generatedAt: nowIso(),
    nodes,
    edges,
    chains: chains.slice(-50),
    budget: {
      teamBudgetUsd: budgetSummary.teamBudgetUsd,
      teamSpendUsd: budgetSummary.teamSpendUsd,
      teamExceeded: budgetSummary.teamExceeded
    },
    summary: {
      teammates: nodes.length,
      edges: edges.length,
      hires: edges.filter((e) => e.kind === "hire").reduce((s, e) => s + e.count, 0),
      delegations: edges.filter((e) => e.kind === "delegate").reduce((s, e) => s + e.count, 0),
      messages: edges.filter((e) => e.kind === "message").reduce((s, e) => s + e.count, 0),
      reports: edges.filter((e) => e.kind === "report").reduce((s, e) => s + e.count, 0)
    }
  };
}
