import { parseWorkflowYaml } from "./yaml-lite.mjs";

export const WORKFLOW_NODE_KINDS = Object.freeze(["plan", "implement", "review", "eval", "gate", "repair", "merge"]);
export const READ_ONLY_NODE_KINDS = Object.freeze(["plan", "review"]);
const VALID_KIND_SET = new Set(WORKFLOW_NODE_KINDS);
const READ_ONLY_KIND_SET = new Set(READ_ONLY_NODE_KINDS);
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MUTATING_OR_SHELL_TOOLS = new Set([
  "*", "write", "write_file", "edit", "edit_file", "multi_edit", "delete_file", "apply_patch",
  "notebook_edit", "ast_rename", "bash", "powershell", "pwsh", "shell", "sh", "zsh", "dash",
  "cmd", "cmd.exe", "terminal_exec", "run_command", "exec_command", "execute_command",
  "shell_exec", "bash_exec", "pwsh_exec", "powershell_exec", "win_shell"
]);
const MUTATING_TOOL_PREFIX_RE = /^(write|edit|delete|patch|bash|shell|powershell|pwsh|cmd|run_command|exec_command)/;

const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const roundCost = (n) => Number(Number(n).toFixed(6));

function assertNoForbiddenKeys(value, trail = "$") {
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertNoForbiddenKeys(item, `${trail}[${idx}]`));
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      throw new Error(`Forbidden key "${key}" detected at ${trail} (prototype pollution guard)`);
    }
    assertNoForbiddenKeys(value[key], `${trail}.${key}`);
  }
}

function assertBudget(val, label) {
  if (val === undefined || val === null) return null;
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
    throw new Error(`Invalid ${label}: expected non-negative finite number, got ${String(val)}`);
  }
  return roundCost(val);
}

function assertTimeout(val, label) {
  if (val === undefined || val === null) return null;
  if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) {
    throw new Error(`Invalid ${label}: expected positive finite number, got ${String(val)}`);
  }
  return val;
}

function normalizeStringArray(raw, label) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error(`Invalid ${label}: expected string[]`);
  return raw.map((item, idx) => {
    if (typeof item !== "string" || !item.trim()) throw new Error(`Invalid ${label}[${idx}]: expected non-empty string`);
    return item.trim();
  });
}

function normalizeWorktree(raw, nodeId) {
  if (raw === undefined || raw === null) return false;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  throw new Error(`Invalid worktree on node "${nodeId}": expected boolean or non-empty string`);
}

function isMutatingOrShellTool(toolName) {
  const norm = toolName.trim().toLowerCase();
  return MUTATING_OR_SHELL_TOOLS.has(norm) || MUTATING_TOOL_PREFIX_RE.test(norm);
}

function normalizeNode(rawNode, index, defaultMaxRetries, readOnlyPolicy, warnings, onWarning) {
  if (!isPlainObject(rawNode)) throw new Error(`Workflow node[${index}] must be an object`);
  const id = typeof rawNode.id === "string" ? rawNode.id.trim() : "";
  if (!id) throw new Error(`Workflow node[${index}] requires a non-empty string "id"`);

  const kind = typeof rawNode.kind === "string" ? rawNode.kind.trim().toLowerCase() : "";
  if (!VALID_KIND_SET.has(kind)) throw new Error(`Invalid kind "${rawNode.kind}" on node "${id}"`);

  const dependsOn = normalizeStringArray(rawNode.dependsOn, `nodes["${id}"].dependsOn`);
  const allowedTools = normalizeStringArray(rawNode.allowedTools, `nodes["${id}"].allowedTools`);

  if (READ_ONLY_KIND_SET.has(kind)) {
    for (const tool of allowedTools) {
      if (!isMutatingOrShellTool(tool)) continue;
      const msg = `Read-only node "${id}" (kind="${kind}") cannot declare mutating/shell tool "${tool}"`;
      if (readOnlyPolicy !== "warn") throw new Error(msg);
      const warning = { code: "READ_ONLY_TOOL_PRIVILEGE", nodeId: id, kind, tool, message: msg };
      warnings.push(warning);
      if (typeof onWarning === "function") onWarning(warning);
    }
  }

  let modelSlot = null;
  if (rawNode.modelSlot !== undefined && rawNode.modelSlot !== null) {
    if (typeof rawNode.modelSlot !== "string" || !rawNode.modelSlot.trim()) {
      throw new Error(`Invalid modelSlot on node "${id}": expected non-empty string`);
    }
    modelSlot = rawNode.modelSlot.trim();
  }

  let onFail = null;
  if (rawNode.onFail !== undefined && rawNode.onFail !== null) {
    if (!isPlainObject(rawNode.onFail)) throw new Error(`Invalid onFail on node "${id}": expected object`);
    const routeTo = typeof rawNode.onFail.routeTo === "string" ? rawNode.onFail.routeTo.trim() : "";
    if (!routeTo) throw new Error(`Invalid onFail.routeTo on node "${id}": expected non-empty string`);
    const rawRetries = rawNode.onFail.maxRetries;
    let maxRetries = defaultMaxRetries;
    if (rawRetries !== undefined && rawRetries !== null) {
      if (typeof rawRetries !== "number" || !Number.isInteger(rawRetries) || rawRetries < 0) {
        throw new Error(`Invalid onFail.maxRetries on node "${id}": expected non-negative integer`);
      }
      maxRetries = rawRetries;
    }
    onFail = { routeTo, maxRetries };
  }

  return {
    id,
    kind,
    dependsOn,
    modelSlot,
    maxBudgetUsd: assertBudget(rawNode.maxBudgetUsd, `nodes["${id}"].maxBudgetUsd`),
    timeoutMs: assertTimeout(rawNode.timeoutMs, `nodes["${id}"].timeoutMs`),
    allowedTools,
    worktree: normalizeWorktree(rawNode.worktree, id),
    onFail
  };
}

function validateDagTopology(nodes, nodeMap) {
  const dependents = new Map(nodes.map((n) => [n.id, []]));
  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      if (dep === node.id) throw new Error(`Self-dependency detected on node "${node.id}"`);
      if (!nodeMap.has(dep)) throw new Error(`Unknown dependency "${dep}" referenced by node "${node.id}"`);
      dependents.get(dep).push(node.id);
    }
    if (node.onFail) {
      const target = nodeMap.get(node.onFail.routeTo);
      if (!target) throw new Error(`Unknown onFail.routeTo target "${node.onFail.routeTo}" on node "${node.id}"`);
      if (target.id === node.id) throw new Error(`Node "${node.id}" cannot route onFail to itself`);
      if (target.kind === "merge") throw new Error(`Node "${node.id}" cannot route onFail to merge node "${target.id}"`);
    }
  }

  // 三色 DFS 检测 DAG 循环依赖并生成拓扑顺序
  const state = new Map();
  const stack = [];
  const topoOrder = [];
  const visit = (id) => {
    state.set(id, 1);
    stack.push(id);
    for (const dep of nodeMap.get(id).dependsOn) {
      const depState = state.get(dep);
      if (depState === 1) throw new Error(`Circular dependency detected in workflow DAG: ${[...stack.slice(stack.indexOf(dep)), dep].join(" -> ")}`);
      if (!depState) visit(dep);
    }
    stack.pop();
    state.set(id, 2);
    topoOrder.push(id);
  };
  for (const node of nodes) {
    if (!state.get(node.id)) visit(node.id);
  }
  return { dependents, topoOrder };
}

/**
 * 解析并静态校验 `.equaxis/workflows/*.yaml` 声明式 Swarm DAG 工作流定义。
 * 强制校验空图、重名节点、未知依赖、DFS 环路、负预算、非法超时与只读节点工具越权。
 */
export function parseAndValidateWorkflowDag(input, options = {}) {
  const raw = typeof input === "string" ? parseWorkflowYaml(input) : input;
  if (!isPlainObject(raw)) throw new Error("Workflow definition must be a YAML mapping or object");
  assertNoForbiddenKeys(raw);

  if (typeof raw.version !== "number" || !Number.isFinite(raw.version) || raw.version < 1) {
    throw new Error(`Invalid workflow version: expected >= 1, got ${String(raw.version)}`);
  }
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) throw new Error('Workflow requires a non-empty string "name"');

  const maxTotalBudgetUsd = assertBudget(raw.maxTotalBudgetUsd, "maxTotalBudgetUsd");
  let maxRepairLoops = 3;
  if (raw.maxRepairLoops !== undefined && raw.maxRepairLoops !== null) {
    if (typeof raw.maxRepairLoops !== "number" || !Number.isInteger(raw.maxRepairLoops) || raw.maxRepairLoops < 0) {
      throw new Error(`Invalid maxRepairLoops: expected non-negative integer, got ${String(raw.maxRepairLoops)}`);
    }
    maxRepairLoops = raw.maxRepairLoops;
  }
  if (!Array.isArray(raw.nodes) || raw.nodes.length === 0) {
    throw new Error("Workflow DAG must contain a non-empty nodes[] array");
  }

  const readOnlyPolicy = options.readOnlyPolicy === "warn" || options.strictReadOnly === false ? "warn" : "block";
  const warnings = [];
  const nodeMap = new Map();
  const nodes = [];
  for (let i = 0; i < raw.nodes.length; i += 1) {
    const node = normalizeNode(raw.nodes[i], i, maxRepairLoops, readOnlyPolicy, warnings, options.onWarning);
    if (nodeMap.has(node.id)) throw new Error(`Duplicate workflow node id "${node.id}"`);
    nodeMap.set(node.id, node);
    nodes.push(node);
  }

  const { dependents, topoOrder } = validateDagTopology(nodes, nodeMap);
  return {
    validated: true,
    version: raw.version,
    name,
    maxTotalBudgetUsd,
    maxRepairLoops,
    nodes,
    nodeMap,
    dependents,
    topoOrder,
    warnings
  };
}

function normalizeRunStatus(rawResult, timedOut) {
  if (timedOut) return "timeout";
  const raw = typeof rawResult?.status === "string" ? rawResult.status.trim().toLowerCase() : "";
  if (raw === "fail" || raw === "failed" || raw === "error") return "fail";
  if (raw === "pass" || raw === "ok" || raw === "success" || raw === "completed") return "pass";
  return rawResult?.error ? "fail" : "pass";
}

const VERIFICATION_NODE_KINDS = new Set(["review", "eval", "gate"]);

function computeRecheckNodes(workflow, repairTargetId, failureNodeId) {
  const recheck = new Set([failureNodeId]);
  const forwardReachable = new Set();
  const collectDown = (id, seen) => {
    for (const childId of workflow.dependents.get(id) ?? []) {
      const child = workflow.nodeMap.get(childId);
      if (!child || child.kind === "repair" || child.kind === "merge" || seen.has(childId)) continue;
      seen.add(childId);
      collectDown(childId, seen);
    }
  };
  collectDown(repairTargetId, forwardReachable);
  // 凡位于 repairTargetId 下游的全部非 merge/repair 节点（含同级兄弟评估门禁）都依赖旧版上游输出，必须全部重检
  for (const id of forwardReachable) recheck.add(id);

  // 对于 kind="repair" 修复节点，修复动作会改写工作区代码：
  // 同步作废并重检共享上游或汇聚至同一 downstream merge 的全部兄弟验证门禁（review/eval/gate），
  // 同时跳过早于非验证前置产物的早期评审（如 plan -> review_plan -> implement）。
  const repairTarget = workflow.nodeMap.get(repairTargetId);
  if (repairTarget?.kind === "repair") {
    const collectAncestors = (startId, seen) => {
      const node = workflow.nodeMap.get(startId);
      for (const depId of node?.dependsOn ?? []) {
        if (seen.has(depId)) continue;
        seen.add(depId);
        collectAncestors(depId, seen);
      }
    };
    const failureAncestors = new Set();
    collectAncestors(failureNodeId, failureAncestors);

    const strictlyBeforeProducer = new Set();
    for (const ancId of failureAncestors) {
      const anc = workflow.nodeMap.get(ancId);
      if (anc && !VERIFICATION_NODE_KINDS.has(anc.kind)) {
        collectAncestors(ancId, strictlyBeforeProducer);
      }
    }

    const candidates = new Set();
    for (const ancId of failureAncestors) {
      if (strictlyBeforeProducer.has(ancId)) continue;
      collectDown(ancId, candidates);
    }
    const downstreamMerges = new Set();
    const visitDownAll = (id, visited = new Set()) => {
      for (const childId of workflow.dependents.get(id) ?? []) {
        if (visited.has(childId)) continue;
        visited.add(childId);
        const child = workflow.nodeMap.get(childId);
        if (child?.kind === "merge") downstreamMerges.add(childId);
        visitDownAll(childId, visited);
      }
    };
    visitDownAll(failureNodeId);
    for (const mergeId of downstreamMerges) {
      collectAncestors(mergeId, candidates);
    }
    for (const candId of candidates) {
      const cand = workflow.nodeMap.get(candId);
      if (cand && cand.kind !== "merge" && cand.kind !== "repair" && !VERIFICATION_NODE_KINDS.has(cand.kind)) {
        collectAncestors(candId, strictlyBeforeProducer);
      }
    }

    for (const candId of candidates) {
      const cand = workflow.nodeMap.get(candId);
      if (!cand || !VERIFICATION_NODE_KINDS.has(cand.kind)) continue;
      if (strictlyBeforeProducer.has(candId)) continue;
      recheck.add(candId);
      collectDown(candId, recheck);
    }
  }

  collectDown(failureNodeId, recheck);
  return [...recheck];
}

async function invokeNodeWithTimeout(runNode, ctx, timeoutMs, parentSignal) {
  const nodeAbort = new AbortController();
  const onParentAbort = () => nodeAbort.abort(parentSignal.reason);
  parentSignal.addEventListener("abort", onParentAbort, { once: true });
  let timerId = null;
  let timedOut = false;

  try {
    const execPromise = Promise.resolve().then(() => runNode({ ...ctx, signal: nodeAbort.signal }));
    // catch-ok: 超时分支接管后防止迟到的底层拒绝引发 unhandledRejection
    execPromise.catch(() => {});
    if (timeoutMs === null) {
      return { rawResult: await execPromise, timedOut: false, thrownError: null };
    }
    const rawResult = await Promise.race([
      execPromise,
      new Promise((_, reject) => {
        timerId = setTimeout(() => {
          timedOut = true;
          const err = new Error(`Node "${ctx.node.id}" timed out after ${timeoutMs}ms`);
          err.code = "NODE_TIMEOUT";
          nodeAbort.abort(err);
          reject(err);
        }, timeoutMs);
      })
    ]);
    return { rawResult, timedOut: false, thrownError: null };
  } catch (err) {
    return { rawResult: null, timedOut, thrownError: err };
  } finally {
    if (timerId !== null) clearTimeout(timerId);
    parentSignal.removeEventListener("abort", onParentAbort);
  }
}

/**
 * 执行声明式 Swarm DAG 工作流：
 * - 同层就绪节点并发扇出（fan-out），汇聚节点等待全部上游通过（fan-in）；
 * - 追踪节点耗时、超时熔断与单节点/总预算刹车；
 * - Fail-gate 失败立即拦截下游 `merge`，向 `onFail.routeTo` 注入结构化诊断并重跑门禁，直至通过或触发安全中止。
 */
export async function executeSwarmWorkflowDag(workflowInput, { runNode, now = () => Date.now(), onEvent = () => {} } = {}) {
  if (typeof runNode !== "function") throw new TypeError("executeSwarmWorkflowDag requires a runNode function");
  const workflow = workflowInput?.validated && workflowInput.nodeMap instanceof Map
    ? workflowInput
    : parseAndValidateWorkflowDag(workflowInput);

  const states = new Map(
    workflow.nodes.map((n) => [n.id, { status: n.kind === "repair" ? "standby" : "pending", attempts: 0, generation: 0, result: null, blockedByRepair: false }])
  );
  let totalCostUsd = 0;
  let repairCycles = 0;
  let mergeExecuted = false;
  let halted = null;
  const gateRetryCounts = new Map();
  const trace = [];
  const inFlight = new Map();
  const pendingTriggers = [];
  const abortController = new AbortController();

  const emit = (ev) => {
    try {
      onEvent(ev);
    } catch {
      // catch-ok: 观测事件回调异常不应中断工作流主调度
    }
  };
  const halt = (status, reason) => {
    if (halted) return;
    halted = { status, reason };
    abortController.abort(new Error(reason));
  };
  const snapshotResults = () => {
    const out = {};
    for (const [id, st] of states.entries()) if (st.result) out[id] = st.result;
    return out;
  };
  const overTotalBudget = () => workflow.maxTotalBudgetUsd !== null && totalCostUsd > workflow.maxTotalBudgetUsd + 1e-9;
  const exhaustedRepairBudget = () => workflow.maxTotalBudgetUsd !== null && totalCostUsd >= workflow.maxTotalBudgetUsd - 1e-9;
  const isRepairActive = () => workflow.nodes.some((n) => states.get(n.id).blockedByRepair || (n.kind === "repair" && inFlight.has(n.id)));

  const startNode = (node, repairCtx = null) => {
    if (halted || inFlight.has(node.id)) return;
    if (overTotalBudget()) {
      halt("budget_exceeded", `Workflow total cost (${totalCostUsd}) exceeded maxTotalBudgetUsd (${workflow.maxTotalBudgetUsd})`);
      return;
    }

    const st = states.get(node.id);
    st.status = "running";
    st.attempts += 1;
    const attempt = st.attempts;
    const runGeneration = st.generation;
    const startedAt = now();
    if (node.kind === "merge") mergeExecuted = true;
    emit({ type: "node.start", nodeId: node.id, kind: node.kind, attempt, repairContext: repairCtx });

    const upstreamResults = {};
    for (const dep of node.dependsOn) upstreamResults[dep] = states.get(dep)?.result ?? null;
    const remainingBudgetUsd = workflow.maxTotalBudgetUsd !== null ? Math.max(0, roundCost(workflow.maxTotalBudgetUsd - totalCostUsd)) : null;

    const task = (async () => {
      const { rawResult, timedOut, thrownError } = await invokeNodeWithTimeout(
        runNode,
        { node, attempt, repairContext: repairCtx, upstreamResults, allResults: snapshotResults(), remainingBudgetUsd },
        node.timeoutMs,
        abortController.signal
      );

      const finishedAt = now();
      const durationMs = Math.max(0, finishedAt - startedAt);
      const rawCost = Number(rawResult?.costUsd ?? 0);
      const costUsd = Number.isFinite(rawCost) && rawCost > 0 ? roundCost(rawCost) : 0;
      totalCostUsd = roundCost(totalCostUsd + costUsd);

      const errorMsg = thrownError
        ? thrownError instanceof Error ? thrownError.message : String(thrownError)
        : rawResult?.error ? String(rawResult.error) : null;
      const status = thrownError ? (timedOut ? "timeout" : "fail") : normalizeRunStatus(rawResult, timedOut);
      const diagnostics = rawResult?.diagnostics ?? (errorMsg ? { message: errorMsg } : undefined);

      const traceEntry = {
        seq: trace.length + 1, nodeId: node.id, kind: node.kind, attempt, status, durationMs, costUsd, totalCostUsdAfter: totalCostUsd, startedAt, finishedAt,
        ...(diagnostics !== undefined ? { diagnostics } : {}), ...(repairCtx ? { repairContext: repairCtx } : {}), ...(errorMsg ? { error: errorMsg } : {})
      };
      trace.push(traceEntry);
      const isSuperseded = st.generation !== runGeneration;
      if (!isSuperseded) {
        st.result = {
          nodeId: node.id, kind: node.kind, status, attempt, costUsd, durationMs, output: rawResult?.output ?? null,
          ...(diagnostics !== undefined ? { diagnostics } : {}), ...(errorMsg ? { error: errorMsg } : {})
        };
      }
      emit({ type: "node.complete", ...traceEntry });

      if (node.maxBudgetUsd !== null && costUsd > node.maxBudgetUsd + 1e-9) {
        if (!isSuperseded) st.status = "fail";
        emit({ type: "budget.brake", scope: "node", nodeId: node.id, costUsd, maxBudgetUsd: node.maxBudgetUsd, totalCostUsd });
        halt("budget_exceeded", `Node "${node.id}" exceeded maxBudgetUsd (${costUsd} > ${node.maxBudgetUsd})`);
        return;
      }
      if (overTotalBudget()) {
        if (!isSuperseded) st.status = status === "pass" ? "pass" : "fail";
        emit({ type: "budget.brake", scope: "workflow", nodeId: node.id, costUsd, totalCostUsd, maxTotalBudgetUsd: workflow.maxTotalBudgetUsd });
        halt("budget_exceeded", `Workflow total cost (${totalCostUsd}) exceeded maxTotalBudgetUsd (${workflow.maxTotalBudgetUsd})`);
        return;
      }

      if (isSuperseded) {
        // 本轮执行已因上游回流修复作废，保留成本/轨迹但不覆盖新代状态或以过时超时中止流水线
        return;
      }

      if (timedOut) {
        st.status = "fail";
        halt("timeout", errorMsg || `Node "${node.id}" timed out after ${node.timeoutMs}ms`);
        return;
      }

      if (status === "pass") {
        st.status = node.kind === "repair" ? "standby" : "pass";
        if (repairCtx?.recheckNodes) {
          for (const targetId of repairCtx.recheckNodes) {
            const targetState = states.get(targetId);
            if (!targetState) continue;
            targetState.generation += 1;
            targetState.status = "pending";
            targetState.blockedByRepair = false;
          }
          emit({ type: "repair.complete", repairNodeId: node.id, failureNodeId: repairCtx.failureNodeId, recheckNodes: repairCtx.recheckNodes });
        }
        return;
      }

      st.status = "fail";
      if (!node.onFail?.routeTo) {
        halt("failed", errorMsg || `Node "${node.id}" failed without onFail handler`);
        return;
      }

      emit({ type: "gate.fail", nodeId: node.id, kind: node.kind, diagnostics, attempt });
      const nodeFailCount = (gateRetryCounts.get(node.id) ?? 0) + 1;
      const maxNodeRetries = node.onFail.maxRetries ?? workflow.maxRepairLoops;
      if (repairCycles >= workflow.maxRepairLoops || nodeFailCount > maxNodeRetries) {
        halt("max_repairs_exceeded", `Gate "${node.id}" exceeded max repair loops (${repairCycles}/${workflow.maxRepairLoops})`);
        return;
      }
      if (exhaustedRepairBudget()) {
        emit({ type: "budget.brake", scope: "workflow", nodeId: node.id, totalCostUsd, maxTotalBudgetUsd: workflow.maxTotalBudgetUsd });
        halt("budget_exceeded", `Workflow budget exhausted (${totalCostUsd}/${workflow.maxTotalBudgetUsd}) before repair loop`);
        return;
      }

      repairCycles += 1;
      gateRetryCounts.set(node.id, nodeFailCount);
      const recheckNodes = computeRecheckNodes(workflow, node.onFail.routeTo, node.id);
      for (const targetId of recheckNodes) {
        const targetState = states.get(targetId);
        if (!targetState) continue;
        targetState.blockedByRepair = true;
        if (targetId !== node.id) targetState.generation += 1;
      }
      const payload = {
        failureNodeId: node.id, failureKind: node.kind, diagnostics, attempt: nodeFailCount, totalRepairCycle: repairCycles, recheckNodes
      };
      emit({ type: "repair.route", fromNodeId: node.id, toNodeId: node.onFail.routeTo, ...payload });
      pendingTriggers.push({ targetNodeId: node.onFail.routeTo, repairContext: payload });
    })();

    inFlight.set(node.id, task.finally(() => inFlight.delete(node.id)));
  };

  emit({ type: "workflow.start", name: workflow.name, version: workflow.version, nodeCount: workflow.nodes.length });

  while (!halted) {
    const deferred = [];
    while (pendingTriggers.length > 0 && !halted) {
      const trigger = pendingTriggers.shift();
      const targetNode = workflow.nodeMap.get(trigger.targetNodeId);
      if (!targetNode) continue;
      if (inFlight.has(targetNode.id)) deferred.push(trigger);
      else startNode(targetNode, trigger.repairContext);
    }
    pendingTriggers.push(...deferred);
    if (halted) break;

    const repairActive = isRepairActive();
    for (const node of workflow.nodes) {
      if (halted) break;
      if (node.kind === "repair") continue;
      if (node.kind === "merge" && (repairActive || pendingTriggers.length > 0)) continue;
      const st = states.get(node.id);
      if (st.status !== "pending" || st.blockedByRepair || inFlight.has(node.id)) continue;
      if (node.dependsOn.every((depId) => states.get(depId)?.status === "pass")) startNode(node);
    }

    if (halted) break;
    if (inFlight.size === 0) {
      if (pendingTriggers.length > 0) continue;
      if (workflow.nodes.filter((n) => n.kind !== "repair").every((n) => states.get(n.id).status === "pass")) break;
      halt("failed", "Workflow stalled with unresolved dependencies or blocked gates");
      break;
    }
    await Promise.race(inFlight.values());
  }

  if (inFlight.size > 0) await Promise.allSettled([...inFlight.values()]);

  const summary = {
    ok: !halted,
    status: halted ? halted.status : "completed",
    workflowName: workflow.name,
    version: workflow.version,
    totalCostUsd,
    maxTotalBudgetUsd: workflow.maxTotalBudgetUsd,
    repairCycles,
    mergeExecuted,
    haltedReason: halted?.reason ?? null,
    results: snapshotResults(),
    trace,
    warnings: workflow.warnings
  };
  emit({ type: "workflow.complete", ...summary });
  return summary;
}
