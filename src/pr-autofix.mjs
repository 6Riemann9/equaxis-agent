import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_AUTOFIX_MAX_COST_USD,
  DEFAULT_AUTOFIX_MAX_ROUNDS,
  MAX_AUTOFIX_COST_USD,
  MAX_AUTOFIX_ROUNDS,
  MIN_AUTOFIX_ROUNDS,
  PR_VIEW_JSON_FIELDS,
  REVIEW_THREADS_GRAPHQL,
  buildAutofixPlanPayload,
  buildSafeWorktreeBranch,
  clampAutofixRounds,
  collectRawReviewsAndComments,
  createUnavailablePrSnapshot,
  evaluateAutoMergeGate as evaluateAutoMergeGateCore,
  isGhAuthError,
  isGhMissingError,
  isNoPrError,
  normalizeExecOutput,
  parsePrStatusSnapshot,
  resolveCostBrakeState,
  truncateTailLines,
  validateBranchName,
  validatePrNumber,
  validateRunId
} from "#protocol/pr-core";

const execFileAsync = promisify(execFile);

export {
  DEFAULT_AUTOFIX_MAX_COST_USD,
  DEFAULT_AUTOFIX_MAX_ROUNDS,
  MAX_AUTOFIX_COST_USD,
  MAX_AUTOFIX_ROUNDS,
  MIN_AUTOFIX_ROUNDS,
  clampAutofixRounds,
  parsePrStatusSnapshot,
  validateBranchName,
  validatePrNumber
};

/**
 * 默认受控命令执行器：强制禁用 shell 拼接，防止命令注入。
 */
export async function defaultExecImpl(command, args = [], options = {}) {
  const { stdout = "", stderr = "" } = await execFileAsync(command, args, {
    cwd: options.cwd,
    encoding: "utf8",
    timeout: options.timeout ?? 15_000,
    maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
    windowsHide: true,
    shell: false,
    env: {
      ...process.env,
      GH_PROMPT_DISABLED: "1",
      GIT_TERMINAL_PROMPT: "0"
    }
  });
  return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
}

function validateCwd(cwd) {
  const raw = typeof cwd === "string" ? cwd.trim() : "";
  if (!raw || raw.includes("\0") || /[\r\n]/.test(raw)) {
    throw new Error("无效的工作区路径 cwd");
  }
  return path.resolve(raw);
}

async function runExec(execImpl, command, args, cwd, timeoutMs = 15_000) {
  const runner = typeof execImpl === "function" ? execImpl : defaultExecImpl;
  const raw = await runner(command, args, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    shell: false
  });
  return normalizeExecOutput(raw);
}

async function fetchReviewThreadsBestEffort(cwd, prNumber, execImpl, timeoutMs) {
  try {
    const out = await runExec(
      execImpl,
      "gh",
      [
        "api",
        "graphql",
        "-f",
        `query=${REVIEW_THREADS_GRAPHQL}`,
        "-F",
        "owner={owner}",
        "-F",
        "repo={repo}",
        "-F",
        `number=${prNumber}`
      ],
      cwd,
      timeoutMs
    );
    if (!out.stdout.trim()) return null;
    const parsed = JSON.parse(out.stdout);
    const nodes = parsed?.data?.repository?.pullRequest?.reviewThreads?.nodes;
    return Array.isArray(nodes) ? nodes : null;
  } catch {
    return null;
  }
}

/**
 * 探测当前分支（或指定分支/PR 编号）关联的 GitHub PR 实时快照。
 * 无 `gh` CLI 或当前分支未关联 PR 时静默返回 `hasPr: false`（不抛异常）。
 */
export async function fetchCurrentBranchPrStatus(options = {}) {
  const cwd = validateCwd(options.cwd ?? process.cwd());
  const branch = options.branch !== undefined ? validateBranchName(options.branch) : undefined;
  const prNumber = options.prNumber !== undefined ? validatePrNumber(options.prNumber) : undefined;
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : 15_000;
  const execImpl = options.execImpl ?? defaultExecImpl;

  const args = ["pr", "view"];
  if (prNumber !== undefined) {
    args.push(String(prNumber));
  } else if (branch !== undefined) {
    args.push(branch);
  }
  args.push("--json", PR_VIEW_JSON_FIELDS);

  let rawJsonText = "";
  try {
    const res = await runExec(execImpl, "gh", args, cwd, timeoutMs);
    rawJsonText = res.stdout;
  } catch (err) {
    if (isGhMissingError(err)) {
      return createUnavailablePrSnapshot({
        ghAvailable: false,
        branch: branch ?? "",
        reason: "未检测到 GitHub CLI (gh)"
      });
    }
    if (isGhAuthError(err)) {
      return createUnavailablePrSnapshot({
        ghAvailable: true,
        branch: branch ?? "",
        reason: "GitHub CLI 尚未认证，请先执行 gh auth login"
      });
    }
    if (isNoPrError(err)) {
      return createUnavailablePrSnapshot({
        ghAvailable: true,
        branch: branch ?? "",
        reason: "当前分支未关联 GitHub PR"
      });
    }
    return createUnavailablePrSnapshot({
      ghAvailable: true,
      branch: branch ?? "",
      reason: err instanceof Error ? err.message : String(err)
    });
  }

  let parsedRaw;
  try {
    parsedRaw = JSON.parse(rawJsonText);
  } catch {
    return createUnavailablePrSnapshot({
      ghAvailable: true,
      branch: branch ?? "",
      reason: "gh pr view 返回内容非合法 JSON"
    });
  }

  if (
    options.fetchReviewThreads !== false &&
    parsedRaw &&
    typeof parsedRaw === "object" &&
    parsedRaw.reviewThreads === undefined &&
    parsedRaw.unresolvedCommentCount === undefined &&
    Number.isInteger(Number(parsedRaw.number)) &&
    Number(parsedRaw.number) > 0
  ) {
    const threads = await fetchReviewThreadsBestEffort(
      cwd,
      Number(parsedRaw.number),
      execImpl,
      timeoutMs
    );
    if (threads) {
      parsedRaw.reviewThreads = threads;
    }
  }

  return parsePrStatusSnapshot(parsedRaw, { ghAvailable: true, branch });
}

/**
 * 采集 PR 失败的 GitHub Actions 日志与最新未解决 Review 意见，用于 `/autofix-pr` 诊断上下文。
 */
export async function collectPrFailureContext(options = {}) {
  const cwd = validateCwd(options.cwd ?? process.cwd());
  const execImpl = options.execImpl ?? defaultExecImpl;
  const maxFailedChecks = Math.max(1, Math.min(10, Number(options.maxFailedChecks ?? 5) || 5));
  const maxLogLines = Math.max(10, Math.min(400, Number(options.maxLogLines ?? 80) || 80));
  const maxLogChars = Math.max(500, Math.min(20_000, Number(options.maxLogChars ?? 4000) || 4000));
  const maxComments = Math.max(1, Math.min(50, Number(options.maxComments ?? 20) || 20));
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : 15_000;

  let snapshot = options.pr ? parsePrStatusSnapshot(options.pr) : null;
  let rawPrSource = options.pr && typeof options.pr === "object" ? options.pr : null;

  if (!snapshot || !snapshot.hasPr) {
    snapshot = await fetchCurrentBranchPrStatus({
      cwd,
      branch: options.branch,
      prNumber: options.prNumber,
      execImpl,
      timeoutMs,
      fetchReviewThreads: true
    });
    rawPrSource = null;
  }

  if (!snapshot.hasPr || !snapshot.number) {
    return {
      prNumber: null,
      branch: snapshot.branch,
      title: "",
      url: "",
      failedChecks: [],
      unresolvedReviews: [],
      summaryText: snapshot.reason ?? "当前分支未关联 GitHub PR"
    };
  }

  const prNumber = validatePrNumber(snapshot.number);
  const failedItems = snapshot.checks
    .filter((item) => item.status === "fail")
    .slice(0, maxFailedChecks);

  const failedChecks = [];
  const fetchedRunLogs = new Map();
  for (const item of failedItems) {
    let logExcerpt = "";
    const runId = validateRunId(item.runId);
    if (runId) {
      if (fetchedRunLogs.has(runId)) {
        logExcerpt = fetchedRunLogs.get(runId);
      } else {
        try {
          const logOut = await runExec(
            execImpl,
            "gh",
            ["run", "view", runId, "--log-failed"],
            cwd,
            timeoutMs
          );
          logExcerpt = truncateTailLines(logOut.stdout || logOut.stderr, maxLogLines, maxLogChars);
        } catch {
          logExcerpt = "";
        }
        fetchedRunLogs.set(runId, logExcerpt);
      }
    }
    failedChecks.push({
      name: item.name,
      ...(item.workflowName ? { workflowName: item.workflowName } : {}),
      ...(item.conclusion ? { conclusion: item.conclusion } : {}),
      ...(item.detailsUrl ? { detailsUrl: item.detailsUrl } : {}),
      ...(runId ? { runId } : {}),
      ...(logExcerpt ? { logExcerpt } : {})
    });
  }

  const unresolvedReviews = collectRawReviewsAndComments(rawPrSource);
  if (unresolvedReviews.length === 0 && snapshot.unresolvedCommentCount > 0) {
    const threads = await fetchReviewThreadsBestEffort(cwd, prNumber, execImpl, timeoutMs);
    if (threads) {
      unresolvedReviews.push(...collectRawReviewsAndComments({ reviewThreads: threads }));
    }
    if (unresolvedReviews.length === 0) {
      try {
        const apiOut = await runExec(
          execImpl,
          "gh",
          ["api", `repos/{owner}/{repo}/pulls/${prNumber}/comments`],
          cwd,
          timeoutMs
        );
        if (apiOut.stdout.trim()) {
          const parsedComments = JSON.parse(apiOut.stdout);
          if (Array.isArray(parsedComments)) {
            unresolvedReviews.push(...collectRawReviewsAndComments({ reviewComments: parsedComments }));
          }
        }
      } catch {
        // catch-ok: 离线测试或权限受限时忽略 REST 评审评论抓取
      }
    }
  }

  const boundedReviews = unresolvedReviews.slice(0, maxComments);
  const summaryLines = [
    `PR #${prNumber}: ${snapshot.title || "(无标题)"} [${snapshot.headRefName || snapshot.branch} -> ${snapshot.baseRefName || "main"}]`,
    `CI 状态: ${snapshot.ciStatus} (${snapshot.checksSummary.passed}/${snapshot.checksSummary.total} 通过, ${snapshot.checksSummary.failed} 失败, ${snapshot.checksSummary.pending} 进行中)`,
    `审查状态: ${snapshot.reviewDecision}，未解决评论: ${Math.max(snapshot.unresolvedCommentCount, boundedReviews.length)}`
  ];
  if (failedChecks.length > 0) {
    summaryLines.push(`失败检查项: ${failedChecks.map((c) => c.name).join("、")}`);
  }
  if (boundedReviews.length > 0) {
    summaryLines.push(`待处理审阅意见: ${boundedReviews.length} 条`);
  }

  return {
    prNumber,
    branch: snapshot.headRefName || snapshot.branch,
    title: snapshot.title,
    url: snapshot.url,
    failedChecks,
    unresolvedReviews: boundedReviews,
    summaryText: summaryLines.join("\n")
  };
}

/**
 * 规划 `/autofix-pr` 隔离 Worktree 修复计划：
 * 1) 强制在隔离 Worktree 中执行，绝不污染主工作树；
 * 2) 受 `maxRounds`（默认 3，夹紧至 [1, 5]）与 `costBrake`（USD 上限）双重约束。
 */
export function buildAutofixPrPlan(options = {}) {
  const cwd = validateCwd(options.cwd ?? process.cwd());
  const snapshot = parsePrStatusSnapshot(options.pr);
  if (!snapshot.hasPr || !snapshot.number) {
    throw new Error(snapshot.reason ?? "无法为不存在 PR 的分支构建 /autofix-pr 修复计划");
  }

  const prNumber = validatePrNumber(snapshot.number);
  const maxRounds = clampAutofixRounds(options.maxRounds);
  const rawRound = Number(options.currentRound ?? 1);
  const currentRound = Number.isFinite(rawRound) && rawRound >= 1 ? Math.trunc(rawRound) : 1;
  const costBrake = resolveCostBrakeState(options);

  const headBranch = snapshot.headRefName || snapshot.branch || "HEAD";
  const worktreeBranch = buildSafeWorktreeBranch(prNumber, headBranch, options.worktreeBranch);
  const worktreePath =
    typeof options.worktreePath === "string" && options.worktreePath.trim()
      ? path.resolve(options.worktreePath.trim())
      : path.join(cwd, ".equaxis", "worktrees", `autofix-pr-${prNumber}`);

  const failureCtx = options.failureContext ?? {};
  const failedChecks = Array.isArray(failureCtx.failedChecks)
    ? failureCtx.failedChecks
    : snapshot.checks
        .filter((c) => c.status === "fail")
        .map((c) => ({
          name: c.name,
          ...(c.workflowName ? { workflowName: c.workflowName } : {}),
          ...(c.conclusion ? { conclusion: c.conclusion } : {}),
          ...(c.detailsUrl ? { detailsUrl: c.detailsUrl } : {}),
          ...(c.runId ? { runId: c.runId } : {})
        }));
  const unresolvedReviews = Array.isArray(failureCtx.unresolvedReviews)
    ? failureCtx.unresolvedReviews
    : [];

  return buildAutofixPlanPayload({
    snapshot,
    worktreeBranch,
    worktreePath,
    maxRounds,
    currentRound,
    costBrake,
    failedChecks,
    unresolvedReviews
  });
}

/**
 * 严格校验受控 Auto-Merge 四重门禁，并保持 CLI `checks` 与协议 `gate` 双字段向后兼容。
 */
export function evaluateAutoMergeGate(options = {}) {
  const res = evaluateAutoMergeGateCore(options);
  return {
    allowed: res.allowed,
    reasons: res.reasons,
    checks: res.gate,
    gate: res.gate,
    pr: res.pr
  };
}
