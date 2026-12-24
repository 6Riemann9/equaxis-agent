/**
 * 多代理编排统一选型路由器（Single Source of Truth）：
 * 将 Equaxis 既有的三套多代理系统——Subagent Engine（一次性/DAG 子代理）、
 * Swarm（单任务共享公告板 + 隔离 Worktree 协同团队）与 Companion（跨会话持久 AI 队友）——
 * 收敛到唯一确定性路由决策函数与元数据表，消除模型与 UI 的选型抖动。
 */

export const ORCHESTRATION_MODES = Object.freeze({
  subagent: Object.freeze({
    mode: "subagent",
    name: "Subagent Engine",
    lifecycle: "ephemeral",
    scope: "in-session",
    sharedBoard: false,
    supportsWorktree: true,
    crossSession: false,
    primaryTools: Object.freeze([
      "subagent_spawn",
      "subagent_schedule",
      "subagent_wait",
      "subagent_check"
    ]),
    defaultTool: "subagent_spawn",
    summary:
      "One-shot or DAG-scheduled isolated in-session subagent execution (no shared message board, evidence-checked, no-replay guard).",
    whenToUse: Object.freeze([
      "Single-shot investigation, verification, or scoped implementation delegated from the current session",
      "Fan-out / DAG pipeline of independent sub-tasks that report structured results back to the parent",
      "Optional worktree isolation for a single sub-task without peer-to-peer message board overhead"
    ])
  }),
  swarm: Object.freeze({
    mode: "swarm",
    name: "Swarm",
    lifecycle: "collaborative",
    scope: "in-session",
    sharedBoard: true,
    supportsWorktree: true,
    crossSession: false,
    primaryTools: Object.freeze([
      "swarm",
      "post_message",
      "read_board",
      "swarm_wait"
    ]),
    defaultTool: "swarm",
    summary:
      "Single-task multi-agent team collaborating via a shared message board with isolated Git worktrees for concurrent writers.",
    whenToUse: Object.freeze([
      "Multiple named agents must coordinate, negotiate interfaces, or loop on author <-> verifier reviews via a shared board",
      "Multiple concurrent code writers require isolated Git worktrees with coordinator diff/merge lifecycle",
      "Collaborative task execution scoped to the current session/task"
    ])
  }),
  companion: Object.freeze({
    mode: "companion",
    name: "Companion",
    lifecycle: "persistent",
    scope: "cross-session",
    sharedBoard: false,
    supportsWorktree: false,
    crossSession: true,
    primaryTools: Object.freeze([
      "companion_submit_task",
      "companion_create_teammate",
      "companion_send_message",
      "companion_routines",
      "companion_task_status"
    ]),
    defaultTool: "companion_submit_task",
    summary:
      "Cross-session persistent AI teammates with dedicated workspaces, inbox messaging, recurring routines, and asynchronous task queues.",
    whenToUse: Object.freeze([
      "Long-lived AI teammate whose workspace, persona, and task queue must outlive the current session",
      "Recurring scheduled routines or asynchronous inbox delegation across sessions",
      "Persistent specialist teammate operating independently in the background"
    ])
  })
});

const COMPANION_TEXT_RE =
  /\b(companion|cross[- ]?session|persistent teammate|teammate inbox|routine|outlive|long[- ]?lived)\b|跨会话|持久.*队友|长期.*队友|常驻.*队友|定时巡检|例行任务|队友收件箱/i;
const COMPANION_CREATE_RE =
  /\b(create|hire|new teammate|define persona|onboard teammate)\b|创建.*队友|新建.*队友|雇佣.*队友/i;
const COMPANION_ROUTINE_RE =
  /\b(routine|recurring|every \d+\s*[mhd]|schedule teammate)\b|例行|定时巡检|定期巡检|周期.*队友/i;
const COMPANION_MESSAGE_RE =
  /\b(send message to teammate|leave a message|teammate inbox|inbox message)\b|发消息给.*队友|队友收件箱|留言给.*队友/i;

const SWARM_TEXT_RE =
  /\b(swarm|shared board|message board|peer review|multi[- ]?agent team|coordinator|worktree merge)\b|公告板|消息板|多代理协作|协作团队|分工协作|互相审查|多\s*worktree/i;

const PARALLEL_TEXT_RE =
  /\b(dag|fan[- ]?out|parallel|concurrent|pipeline|batch of subagents|multiple workers?)\b|并行|并发|多路|流水线|同时处理/i;

const WORKTREE_TEXT_RE =
  /\b(worktree|isolated branch|separate worktree)\b|独立分支|隔离工作树|隔离\s*worktree/i;

function normalizeTaskText(raw) {
  return typeof raw === "string" ? raw.trim() : "";
}

function normalizeParallelCount(raw) {
  if (raw === undefined || raw === null || raw === "") return 1;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 1) return 1;
  return Math.floor(num);
}

function selectCompanionTool(task) {
  if (COMPANION_CREATE_RE.test(task)) return "companion_create_teammate";
  if (COMPANION_ROUTINE_RE.test(task)) return "companion_routines";
  if (COMPANION_MESSAGE_RE.test(task)) return "companion_send_message";
  return "companion_submit_task";
}

function selectSubagentTool(parallelCount, task) {
  if (parallelCount >= 2 || PARALLEL_TEXT_RE.test(task)) {
    return "subagent_schedule";
  }
  return "subagent_spawn";
}

function buildAlternativeEntry(mode, parallelCount, task, whenInstead) {
  const meta = ORCHESTRATION_MODES[mode];
  const recommendedTool =
    mode === "subagent"
      ? selectSubagentTool(parallelCount, task)
      : mode === "companion"
        ? selectCompanionTool(task)
        : meta.defaultTool;
  return {
    mode: meta.mode,
    lifecycle: meta.lifecycle,
    recommendedTool,
    whenInstead
  };
}

/**
 * 确定性路由多代理编排模式：在 Subagent Engine / Swarm / Companion 之间返回唯一权威选型。
 *
 * 优先级：
 * 1. 跨会话持久化（`persistentAcrossSessions === true` 或任务语义明确要求持久队友/跨会话）→ `companion`
 * 2. 共享公告板协同（`needsSharedBoard === true`）或多并发隔离 Worktree 协作（`needsIsolatedWorktree && parallelCount >= 2`）或任务语义明确要求团队公告板协同 → `swarm`
 * 3. 会话内一次性或 DAG 并行子任务（含单代理可选 worktree）→ `subagent`（单任务 `subagent_spawn`，多路/DAG `subagent_schedule`）
 *
 * @param {{
 *   task?: string;
 *   needsSharedBoard?: boolean;
 *   needsIsolatedWorktree?: boolean;
 *   persistentAcrossSessions?: boolean;
 *   parallelCount?: number;
 * }} [input]
 * @returns {{
 *   mode: "subagent" | "swarm" | "companion";
 *   lifecycle: "ephemeral" | "collaborative" | "persistent";
 *   recommendedTool: string;
 *   rationale: string;
 *   alternatives: Array<{
 *     mode: "subagent" | "swarm" | "companion";
 *     lifecycle: "ephemeral" | "collaborative" | "persistent";
 *     recommendedTool: string;
 *     whenInstead: string;
 *   }>;
 *   signals: {
 *     parallelCount: number;
 *     needsSharedBoard: boolean;
 *     needsIsolatedWorktree: boolean;
 *     persistentAcrossSessions: boolean;
 *   };
 * }}
 */
export function routeOrchestrationMode(input = {}) {
  const safeInput = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const task = normalizeTaskText(safeInput.task);
  const parallelCount = normalizeParallelCount(safeInput.parallelCount);

  const explicitPersistent =
    typeof safeInput.persistentAcrossSessions === "boolean"
      ? safeInput.persistentAcrossSessions
      : undefined;
  const explicitSharedBoard =
    typeof safeInput.needsSharedBoard === "boolean"
      ? safeInput.needsSharedBoard
      : undefined;
  const explicitWorktree =
    typeof safeInput.needsIsolatedWorktree === "boolean"
      ? safeInput.needsIsolatedWorktree
      : undefined;

  const inferredPersistent = explicitPersistent ?? COMPANION_TEXT_RE.test(task);
  const inferredSharedBoard = explicitSharedBoard ?? SWARM_TEXT_RE.test(task);
  const inferredWorktree = explicitWorktree ?? WORKTREE_TEXT_RE.test(task);
  const hasParallelSignal = parallelCount >= 2 || PARALLEL_TEXT_RE.test(task);

  const signals = {
    parallelCount,
    needsSharedBoard: inferredSharedBoard,
    needsIsolatedWorktree: inferredWorktree,
    persistentAcrossSessions: inferredPersistent
  };

  // 1. 跨会话持久队友：仅 Companion 支持跨会话状态、独立工作区、Inbox 与 Routine
  if (inferredPersistent) {
    const recommendedTool = selectCompanionTool(task);
    const reasonParts = [
      explicitPersistent === true
        ? "persistentAcrossSessions=true requires cross-session persistence"
        : "task description indicates a cross-session persistent teammate or recurring routine"
    ];
    if (inferredSharedBoard) {
      reasonParts.push(
        "note: Companion uses per-teammate inboxes and delegation rather than an ephemeral shared board"
      );
    }
    return {
      mode: "companion",
      lifecycle: ORCHESTRATION_MODES.companion.lifecycle,
      recommendedTool,
      rationale: `Selected Companion (persistent): ${reasonParts.join("; ")}.`,
      alternatives: [
        buildAlternativeEntry(
          "swarm",
          parallelCount,
          task,
          "Use Swarm instead if all work finishes inside one session and workers need a shared message board or isolated Git worktrees."
        ),
        buildAlternativeEntry(
          "subagent",
          parallelCount,
          task,
          "Use Subagent Engine instead for ephemeral in-session sub-tasks that do not need to outlive this session."
        )
      ],
      signals
    };
  }

  // 2. 会话内多代理协同：显式/语义共享公告板，或多并发隔离 Worktree 写入需要 Swarm 协调合并
  const multiWriterWorktree = inferredWorktree && hasParallelSignal;
  if (inferredSharedBoard || multiWriterWorktree) {
    const reasonParts = [];
    if (explicitSharedBoard === true) {
      reasonParts.push("needsSharedBoard=true requires shared board messaging and @mention handoffs");
    } else if (inferredSharedBoard) {
      reasonParts.push("task description calls for multi-agent team coordination or shared board reviews");
    }
    if (multiWriterWorktree) {
      reasonParts.push(
        `parallel isolated Git worktrees (parallelCount=${parallelCount}) require Swarm worktree isolation and merge coordination`
      );
    }
    return {
      mode: "swarm",
      lifecycle: ORCHESTRATION_MODES.swarm.lifecycle,
      recommendedTool: ORCHESTRATION_MODES.swarm.defaultTool,
      rationale: `Selected Swarm (collaborative): ${reasonParts.join("; ")}.`,
      alternatives: [
        buildAlternativeEntry(
          "subagent",
          parallelCount,
          task,
          "Use Subagent Engine instead if sub-tasks are independent and can report back to the parent without peer board coordination."
        ),
        buildAlternativeEntry(
          "companion",
          parallelCount,
          task,
          "Use Companion instead if these agents must persist across sessions with dedicated workspaces, inboxes, or recurring routines."
        )
      ],
      signals
    };
  }

  // 3. 默认收敛为受控一次性/DAG 子代理：最小协调开销、内置证据校验与禁止重放保护
  const recommendedTool = selectSubagentTool(parallelCount, task);
  const reasonParts = [];
  if (recommendedTool === "subagent_schedule") {
    reasonParts.push(
      `parallel/DAG in-session work (parallelCount=${parallelCount}) without shared board coordination fits subagent_schedule`
    );
  } else if (inferredWorktree) {
    reasonParts.push(
      "single isolated sub-task with optional worktree fits subagent_spawn without Swarm board overhead"
    );
  } else {
    reasonParts.push(
      "scoped ephemeral in-session sub-task without shared board or cross-session persistence fits subagent_spawn"
    );
  }

  return {
    mode: "subagent",
    lifecycle: ORCHESTRATION_MODES.subagent.lifecycle,
    recommendedTool,
    rationale: `Selected Subagent Engine (ephemeral): ${reasonParts.join("; ")}.`,
    alternatives: [
      buildAlternativeEntry(
        "swarm",
        parallelCount,
        task,
        "Switch to Swarm if workers need a shared message board, iterative peer reviews, or multiple parallel isolated Git worktrees."
      ),
      buildAlternativeEntry(
        "companion",
        parallelCount,
        task,
        "Switch to Companion if the agent must persist across sessions with its own workspace, inbox, or scheduled routines."
      )
    ],
    signals
  };
}
