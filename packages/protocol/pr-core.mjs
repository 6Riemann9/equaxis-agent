/**
 * GitHub PR 生命周期快照解析、参数白名单校验、/autofix-pr 规划与受控 Auto-Merge 门禁（零依赖单一事实源）。
 * 由 `src/pr-autofix.mjs` 与 `desktop/src/main/pr-service.ts` 共同消费。
 */

export const DEFAULT_AUTOFIX_MAX_ROUNDS = 3;
export const MIN_AUTOFIX_ROUNDS = 1;
export const MAX_AUTOFIX_ROUNDS = 5;
export const DEFAULT_AUTOFIX_MAX_COST_USD = 2.0;
export const MAX_AUTOFIX_COST_USD = 50.0;

export const PR_VIEW_JSON_FIELDS = [
  "number", "title", "url", "state", "isDraft", "headRefName", "baseRefName",
  "mergeable", "mergeStateStatus", "reviewDecision", "statusCheckRollup",
  "latestReviews", "reviews", "comments"
].join(",");

export const REVIEW_THREADS_GRAPHQL = `
query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 50) {
        nodes { isResolved isOutdated comments(first: 1) { nodes { body path line author { login } } } }
      }
    }
  }
}`.trim();

const SAFE_BRANCH_RE = /^(?!-)(?!.*\.\.)(?!.*@\{)(?!.*\/\/)[A-Za-z0-9._/-]+$/;
const SAFE_RUN_ID_RE = /^[1-9]\d{0,18}$/;
const DIRECT_CHECK_STATUSES = new Set(["pass", "fail", "pending", "skipped"]);
const PENDING_CHECK_STATUSES = new Set(["QUEUED", "IN_PROGRESS", "WAITING", "PENDING", "REQUESTED"]);
const FAILED_CHECK_CONCLUSIONS = new Set([
  "FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE", "ERROR"
]);

/** 严格校验 GitHub PR 编号，仅允许正整数，防止参数注入。 */
export function validatePrNumber(prNumber) {
  if (typeof prNumber === "number") {
    if (!Number.isInteger(prNumber) || prNumber <= 0 || prNumber > 2_147_483_647) {
      throw new Error(`非法的 PR 编号: ${String(prNumber)}`);
    }
    return prNumber;
  }
  if (typeof prNumber === "string") {
    const trimmed = prNumber.trim();
    if (!/^[1-9]\d{0,9}$/.test(trimmed)) throw new Error(`非法的 PR 编号: ${prNumber}`);
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > 2_147_483_647) {
      throw new Error(`非法的 PR 编号: ${prNumber}`);
    }
    return parsed;
  }
  throw new Error("缺少有效的 PR 编号");
}

/** 严格校验 Git 分支名称，防止 `-` 前缀选项注入及路径/Shell 特殊字符。 */
export function validateBranchName(branch) {
  const raw = typeof branch === "string" ? branch.trim() : "";
  if (
    !raw || raw.length > 255 || raw.startsWith("-") || raw.startsWith("/") ||
    raw.endsWith("/") || raw.endsWith(".") || raw.endsWith(".lock") ||
    raw.includes("\\") || raw.includes("\0") ||
    /[\x00-\x1f\x7f\s~^:?*[\];&|$`<>()"']/.test(raw) || !SAFE_BRANCH_RE.test(raw)
  ) {
    throw new Error(`非法的 Git 分支名称: ${String(branch ?? "")}`);
  }
  return raw;
}

/** 校验并标准化 PR 合并策略。 */
export function validateMergeMethod(method) {
  if (method === undefined || method === null || method === "") return "squash";
  if (method === "squash" || method === "merge" || method === "rebase") return method;
  throw new Error(`非法的合并策略: ${String(method)}`);
}

/** 校验 GitHub Actions Run ID（纯数字正整数）。 */
export function validateRunId(runId) {
  const raw = typeof runId === "number" ? String(runId) : typeof runId === "string" ? runId.trim() : "";
  return SAFE_RUN_ID_RE.test(raw) ? raw : undefined;
}

/** 将 `maxRounds` 夹紧至受控区间 `[1, 5]`，默认值为 `3`。 */
export function clampAutofixRounds(maxRounds) {
  if (maxRounds === undefined || maxRounds === null || maxRounds === "") return DEFAULT_AUTOFIX_MAX_ROUNDS;
  const num = Number(maxRounds);
  if (!Number.isFinite(num)) return DEFAULT_AUTOFIX_MAX_ROUNDS;
  return Math.min(MAX_AUTOFIX_ROUNDS, Math.max(MIN_AUTOFIX_ROUNDS, Math.trunc(num)));
}

/** 将执行器返回值标准化为 `{ stdout, stderr }` 文本。 */
export function normalizeExecOutput(output) {
  if (typeof output === "string") return { stdout: output, stderr: "" };
  if (output && typeof output === "object") {
    return { stdout: String(output.stdout ?? ""), stderr: String(output.stderr ?? "") };
  }
  return { stdout: "", stderr: "" };
}

export function isGhMissingError(err) {
  const msg = `${String(err?.message ?? "")} ${String(err?.stderr ?? "")}`;
  return err?.code === "ENOENT" || /\bgh\b.*(?:not found|not recognized|cannot find|no such file)/i.test(msg);
}

export function isNoPrError(err) {
  const msg = `${String(err?.message ?? "")} ${String(err?.stderr ?? "")}`;
  return /no pull requests found|could not find any pull requests|not a git repository|no git remotes|head branch .* not found/i.test(msg);
}

export function isGhAuthError(err) {
  const msg = `${String(err?.message ?? "")} ${String(err?.stderr ?? "")}`;
  return /not logged into any github|gh auth login|authentication failed|http 401/i.test(msg);
}

export function extractRunIdFromUrl(detailsUrl) {
  if (typeof detailsUrl !== "string") return undefined;
  return /\/actions\/runs\/([1-9]\d{0,18})(?:\/|$|\?)/i.exec(detailsUrl)?.[1];
}

function firstTrimmedString(...candidates) {
  for (const val of candidates) {
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return undefined;
}

function normalizeCheckItem(entry) {
  if (!entry || typeof entry !== "object") return null;
  const name = String(entry.name ?? entry.context ?? "unknown-check").trim() || "unknown-check";
  const workflowName = firstTrimmedString(entry.workflowName);
  const detailsUrl = firstTrimmedString(entry.detailsUrl, entry.targetUrl, entry.link);
  const runId = validateRunId(entry.runId) ?? (detailsUrl ? extractRunIdFromUrl(detailsUrl) : undefined);
  const meta = {
    ...(workflowName ? { workflowName } : {}),
    ...(detailsUrl ? { detailsUrl } : {}),
    ...(runId ? { runId } : {})
  };

  const directStatus = String(entry.status ?? "").toLowerCase();
  if (DIRECT_CHECK_STATUSES.has(directStatus)) {
    return {
      name,
      status: directStatus,
      ...(typeof entry.conclusion === "string" && entry.conclusion ? { conclusion: entry.conclusion } : {}),
      ...meta
    };
  }

  const rawStatus = String(entry.status ?? "").trim().toUpperCase();
  const rawConclusion = String(entry.conclusion ?? "").trim().toUpperCase();
  const rawState = String(entry.state ?? entry.bucket ?? "").trim().toUpperCase();

  let status = "pending";
  let conclusion = rawConclusion || rawState || rawStatus || undefined;

  if (PENDING_CHECK_STATUSES.has(rawStatus)) {
    status = "pending";
    conclusion = rawConclusion || rawStatus;
  } else if (rawConclusion) {
    if (rawConclusion === "SUCCESS") status = "pass";
    else if (rawConclusion === "NEUTRAL" || rawConclusion === "SKIPPED") status = "skipped";
    else if (FAILED_CHECK_CONCLUSIONS.has(rawConclusion)) status = "fail";
  } else if (rawState) {
    if (rawState === "SUCCESS" || rawState === "PASS") status = "pass";
    else if (rawState === "SKIPPING" || rawState === "SKIPPED" || rawState === "NEUTRAL") status = "skipped";
    else if (rawState === "FAILURE" || rawState === "ERROR" || rawState === "FAIL") status = "fail";
  } else if (rawStatus === "COMPLETED") {
    status = "pending";
  }

  return { name, status, ...(conclusion ? { conclusion } : {}), ...meta };
}

function summarizeChecks(checks, explicitCiStatus) {
  let passed = 0;
  let failed = 0;
  let pending = 0;
  let skipped = 0;

  for (const item of checks) {
    if (item.status === "pass") passed += 1;
    else if (item.status === "fail") failed += 1;
    else if (item.status === "skipped") skipped += 1;
    else pending += 1;
  }

  let ciStatus = "none";
  if (checks.length > 0) {
    ciStatus = failed > 0 ? "fail" : pending > 0 ? "pending" : "pass";
  } else if (explicitCiStatus === "pass" || explicitCiStatus === "fail" || explicitCiStatus === "pending") {
    ciStatus = explicitCiStatus;
  }

  return { ciStatus, checksSummary: { total: checks.length, passed, failed, pending, skipped } };
}

function extractLatestReviews(raw) {
  if (Array.isArray(raw.latestReviews) && raw.latestReviews.length > 0) return raw.latestReviews;
  if (!Array.isArray(raw.reviews) || raw.reviews.length === 0) return [];
  const byAuthor = new Map();
  let anonIdx = 0;
  for (const rev of raw.reviews) {
    if (!rev || typeof rev !== "object") continue;
    const author =
      typeof rev.author === "string"
        ? rev.author
        : String(rev.author?.login ?? `reviewer-${(anonIdx += 1)}`);
    const state = String(rev.state ?? "").trim().toUpperCase();
    if (!state || state === "PENDING") continue;
    // COMMENTED 不覆盖同一审阅者早先给出的明确 APPROVED / CHANGES_REQUESTED 结论
    const prev = byAuthor.get(author);
    if (state === "COMMENTED" && prev && (prev.stateUpper === "APPROVED" || prev.stateUpper === "CHANGES_REQUESTED")) {
      continue;
    }
    byAuthor.set(author, { ...rev, stateUpper: state });
  }
  return [...byAuthor.values()];
}

function normalizeReviewDecision(raw, latestReviews) {
  const hasChangesRequested = latestReviews.some(
    (r) => String(r?.state ?? r?.stateUpper ?? "").trim().toUpperCase() === "CHANGES_REQUESTED"
  );
  if (hasChangesRequested) return "CHANGES_REQUESTED";

  const rawDecision = String(raw.reviewDecision ?? "").trim().toUpperCase();
  if (rawDecision === "CHANGES_REQUESTED") return "CHANGES_REQUESTED";
  if (rawDecision === "APPROVED" || rawDecision === "REVIEW_REQUIRED") return rawDecision;

  const hasApproved = latestReviews.some(
    (r) => String(r?.state ?? r?.stateUpper ?? "").trim().toUpperCase() === "APPROVED"
  );
  return hasApproved ? "APPROVED" : "NONE";
}

function resolveUnresolvedCommentCount(raw, latestReviews) {
  if (
    typeof raw.unresolvedCommentCount === "number" &&
    Number.isFinite(raw.unresolvedCommentCount) &&
    raw.unresolvedCommentCount >= 0
  ) {
    return Math.trunc(raw.unresolvedCommentCount);
  }
  if (Array.isArray(raw.reviewThreads)) {
    return raw.reviewThreads.filter((t) => t && t.isResolved === false).length;
  }
  if (Array.isArray(raw.reviewComments)) {
    return raw.reviewComments.filter((c) => c && c.resolved !== true).length;
  }
  return latestReviews.filter(
    (r) => String(r?.state ?? r?.stateUpper ?? "").trim().toUpperCase() === "CHANGES_REQUESTED"
  ).length;
}

/** 构造无关联 PR 或不可用状态下的标准化降级快照。 */
export function createUnavailablePrSnapshot({
  ghAvailable = true,
  branch = "",
  reason = "当前分支未关联 GitHub PR"
} = {}) {
  return {
    available: false,
    ghAvailable,
    hasPr: false,
    branch,
    number: null,
    title: "",
    url: "",
    state: "UNKNOWN",
    isDraft: false,
    baseRefName: "",
    headRefName: branch,
    mergeable: "UNKNOWN",
    mergeStateStatus: "UNKNOWN",
    reviewDecision: "NONE",
    ciStatus: "none",
    checks: [],
    checksSummary: { total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 },
    unresolvedCommentCount: 0,
    reason,
    fetchedAt: new Date().toISOString()
  };
}

/** 解析 `gh pr view --json ...` 输出或已有快照对象，生成标准化 PR 生命周期快照。 */
export function parsePrStatusSnapshot(rawInput, options = {}) {
  const ghAvailable = options.ghAvailable ?? true;
  let raw = rawInput;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      return createUnavailablePrSnapshot({ ghAvailable, branch: options.branch ?? "", reason: "PR 状态响应为空" });
    }
    try {
      raw = JSON.parse(trimmed);
    } catch {
      return createUnavailablePrSnapshot({ ghAvailable, branch: options.branch ?? "", reason: "无法解析 PR 状态 JSON" });
    }
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.hasPr === false) {
    return createUnavailablePrSnapshot({
      ghAvailable,
      branch: String(raw?.branch ?? options.branch ?? ""),
      reason: String(raw?.reason ?? options.reason ?? "当前分支未关联 GitHub PR")
    });
  }

  const num = Number(raw.number);
  if (!Number.isInteger(num) || num <= 0) {
    return createUnavailablePrSnapshot({
      ghAvailable,
      branch: String(raw.headRefName ?? raw.branch ?? options.branch ?? ""),
      reason: "未检测到有效 PR 编号"
    });
  }

  const rawChecks = Array.isArray(raw.statusCheckRollup)
    ? raw.statusCheckRollup
    : Array.isArray(raw.checks) ? raw.checks : [];
  const checks = rawChecks.map(normalizeCheckItem).filter(Boolean);
  const { ciStatus, checksSummary } = summarizeChecks(checks, raw.ciStatus);
  const latestReviews = extractLatestReviews(raw);
  const reviewDecision = normalizeReviewDecision(raw, latestReviews);
  const unresolvedCommentCount = resolveUnresolvedCommentCount(raw, latestReviews);

  const rawState = String(raw.state ?? "OPEN").trim().toUpperCase();
  const state = rawState === "OPEN" || rawState === "CLOSED" || rawState === "MERGED" ? rawState : "UNKNOWN";
  const rawMergeable = String(raw.mergeable ?? "UNKNOWN").trim().toUpperCase();
  const mergeable = rawMergeable === "MERGEABLE" || rawMergeable === "CONFLICTING" ? rawMergeable : "UNKNOWN";
  const headRefName = String(raw.headRefName ?? raw.branch ?? options.branch ?? "").trim();

  return {
    available: true,
    ghAvailable,
    hasPr: true,
    branch: headRefName || String(options.branch ?? ""),
    number: num,
    title: String(raw.title ?? "").trim(),
    url: String(raw.url ?? "").trim(),
    state,
    isDraft: Boolean(raw.isDraft),
    baseRefName: String(raw.baseRefName ?? "").trim(),
    headRefName,
    mergeable,
    mergeStateStatus: String(raw.mergeStateStatus ?? "UNKNOWN").trim().toUpperCase(),
    reviewDecision,
    ciStatus,
    checks,
    checksSummary,
    unresolvedCommentCount,
    fetchedAt: new Date().toISOString()
  };
}

export function truncateTailLines(text, maxLines, maxChars) {
  const tail = String(text ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => line.length > 0)
    .slice(-maxLines)
    .join("\n");
  return tail.length <= maxChars ? tail : `...(已截断前部日志)\n${tail.slice(-maxChars)}`;
}

export function collectRawReviewsAndComments(rawPr) {
  const collected = [];
  if (!rawPr || typeof rawPr !== "object") return collected;

  if (Array.isArray(rawPr.reviewThreads)) {
    for (const thread of rawPr.reviewThreads) {
      if (!thread || thread.isResolved !== false) continue;
      const node = Array.isArray(thread.comments) ? thread.comments[0] : thread.comments?.nodes?.[0] ?? thread;
      const body = String(node?.body ?? "").trim();
      if (!body) continue;
      collected.push({
        author: String(node?.author?.login ?? node?.author ?? "reviewer"),
        state: "UNRESOLVED_THREAD",
        ...(typeof node?.path === "string" && node.path ? { path: node.path } : {}),
        ...(typeof node?.line === "number" ? { line: node.line } : {}),
        body
      });
    }
  }

  const reviewSources = Array.isArray(rawPr.latestReviews)
    ? rawPr.latestReviews
    : Array.isArray(rawPr.reviews) ? rawPr.reviews : [];
  for (const rev of reviewSources) {
    if (!rev || typeof rev !== "object") continue;
    const state = String(rev.state ?? "").trim().toUpperCase();
    const body = String(rev.body ?? "").trim();
    if (state !== "CHANGES_REQUESTED" && !(state === "COMMENTED" && body)) continue;
    collected.push({
      author: typeof rev.author === "string" ? rev.author : String(rev.author?.login ?? "reviewer"),
      state: state || "COMMENTED",
      body: body || "请求修改（CHANGES_REQUESTED）"
    });
  }

  if (Array.isArray(rawPr.reviewComments)) {
    for (const c of rawPr.reviewComments) {
      if (!c || c.resolved === true) continue;
      const body = String(c.body ?? "").trim();
      if (!body) continue;
      collected.push({
        author: String(c.user?.login ?? c.author?.login ?? c.author ?? "reviewer"),
        state: "REVIEW_COMMENT",
        ...(typeof c.path === "string" && c.path ? { path: c.path } : {}),
        ...(typeof c.line === "number" ? { line: c.line } : {}),
        body
      });
    }
  }

  return collected;
}

export function buildSafeWorktreeBranch(prNumber, headBranch, explicitBranch) {
  if (explicitBranch !== undefined && String(explicitBranch).trim()) {
    return validateBranchName(explicitBranch);
  }
  const slug = String(headBranch || "branch")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "branch";
  return validateBranchName(`autofix/pr-${prNumber}-${slug}`);
}

export function resolveCostBrakeState(options = {}) {
  const cfg = options.costBrake && typeof options.costBrake === "object" ? options.costBrake : {};
  const enabled = cfg.enabled !== false;
  const rawMax = options.maxCostUsd ?? cfg.maxCostUsd ?? cfg.maxSessionCostUsd;

  let maxCostUsd = DEFAULT_AUTOFIX_MAX_COST_USD;
  if (rawMax !== undefined && rawMax !== null && rawMax !== "") {
    const parsed = Number(rawMax);
    maxCostUsd = !Number.isFinite(parsed) || parsed <= 0
      ? 0
      : Math.min(MAX_AUTOFIX_COST_USD, Math.max(0.01, Number(parsed.toFixed(4))));
  }

  const spentRaw = Number(options.spentUsd ?? cfg.spentUsd ?? 0);
  const spentUsd = Number.isFinite(spentRaw) && spentRaw > 0 ? Number(spentRaw.toFixed(6)) : 0;
  const remainingUsd = Number(Math.max(0, maxCostUsd - spentUsd).toFixed(6));
  const triggered = enabled && (maxCostUsd <= 0 || spentUsd >= maxCostUsd);
  return { enabled, maxCostUsd, spentUsd, remainingUsd, triggered };
}

/** 评估修复轮数与 Cost Brake 上限，并组装 `/autofix-pr` 执行计划、步骤与诊断提示词。 */
export function buildAutofixPlanPayload({
  snapshot,
  worktreeBranch,
  worktreePath,
  maxRounds,
  currentRound,
  costBrake,
  failedChecks = [],
  unresolvedReviews = [],
  blocked: externalBlocked = false,
  blockReason: externalBlockReason
}) {
  const prNumber = validatePrNumber(snapshot.number);
  const headBranch = snapshot.headRefName || snapshot.branch || "HEAD";

  let blocked = Boolean(externalBlocked);
  let blockReason = externalBlockReason;
  if (!blocked) {
    if (costBrake.triggered) {
      blocked = true;
      blockReason =
        costBrake.maxCostUsd <= 0
          ? "触发 Cost Brake 成本熔断：maxCostUsd 预算为 0 USD，禁止继续修复"
          : `触发 Cost Brake 成本熔断：当前消耗 $${costBrake.spentUsd.toFixed(4)} 已达到上限 $${costBrake.maxCostUsd.toFixed(2)}`;
    } else if (currentRound > maxRounds) {
      blocked = true;
      blockReason = `已达到 /autofix-pr 最大修复轮数上限（第 ${currentRound} 轮 > 上限 ${maxRounds} 轮）`;
    }
  }

  const steps = [
    {
      id: "isolate-worktree",
      kind: "worktree",
      title: "创建或进入隔离 Worktree",
      detail: `强制在独立 Worktree (${worktreePath}) 与隔离分支 ${worktreeBranch} 上检出 ${headBranch}，主工作区保持只读隔离。`
    },
    {
      id: "diagnose-failures",
      kind: "diagnose",
      title: "分析失败 CI 日志与审阅意见",
      detail:
        failedChecks.length > 0 || unresolvedReviews.length > 0
          ? `定位 ${failedChecks.length} 项失败检查（${failedChecks.map((c) => c.name).join("、") || "无"}）及 ${unresolvedReviews.length} 条未解决审阅意见。`
          : `当前未发现显式失败日志（CI: ${snapshot.ciStatus}，未解决评论: ${snapshot.unresolvedCommentCount}），执行增量一致性复查。`
    },
    {
      id: "bounded-fix-loop",
      kind: "fix",
      title: `受控修复循环（第 ${Math.min(currentRound, maxRounds)}/${maxRounds} 轮）`,
      detail: `受 maxRounds=${maxRounds} 与 Cost Brake ($${costBrake.maxCostUsd.toFixed(2)} USD) 约束，仅对根因做最小高质修改。`
    },
    {
      id: "local-verify",
      kind: "verify",
      title: "运行本地门禁校验",
      detail: "在隔离 Worktree 内依次通过类型检查、架构边界检查与相关测试，严禁跳过断言。"
    },
    {
      id: "push-and-recheck",
      kind: "push",
      title: "推送修复提交并复检 PR 门禁",
      detail: "校验全绿后推送到 PR 远端分支并复检 CI、必需审查与 Equaxis 门禁（Auto-Merge 需人工显式开启）。"
    }
  ];

  const contextLines = [];
  for (const check of failedChecks) {
    contextLines.push(`- [CI 失败] ${check.name}${check.conclusion ? ` (${check.conclusion})` : ""}`);
    if (check.logExcerpt) contextLines.push(`\`\`\`\n${check.logExcerpt}\n\`\`\``);
  }
  for (const rev of unresolvedReviews) {
    const loc = rev.path ? ` (${rev.path}${rev.line ? `:${rev.line}` : ""})` : "";
    contextLines.push(`- [Review @${rev.author}]${loc}: ${rev.body}`);
  }

  const prompt = [
    `/autofix-pr PR #${prNumber}（${snapshot.title || headBranch}）`,
    `请严格在隔离 Worktree（${worktreePath}，分支 ${worktreeBranch}）中执行修复，严禁直接修改主工作区。`,
    `轮数约束：当前第 ${currentRound} 轮 / 最大 ${maxRounds} 轮；成本熔断：上限 $${costBrake.maxCostUsd.toFixed(2)} USD（已用 $${costBrake.spentUsd.toFixed(4)}）。`,
    contextLines.length > 0
      ? `\n待修复上下文：\n${contextLines.join("\n")}`
      : "\n当前无失败检查日志或未解决审阅正文，请核查 PR 状态并补齐所需检查。"
  ].join("\n");

  const summary = blocked
    ? `PR #${prNumber} 自动修复已拦截：${blockReason}`
    : `PR #${prNumber} 隔离修复计划就绪（Worktree: ${worktreeBranch}，第 ${currentRound}/${maxRounds} 轮，预算上限 $${costBrake.maxCostUsd.toFixed(2)}）`;

  return {
    ok: !blocked,
    blocked,
    ...(blockReason ? { blockReason } : {}),
    prNumber,
    branch: headBranch,
    url: snapshot.url,
    isolatedWorktree: true,
    worktreeBranch,
    worktreePath,
    maxRounds,
    currentRound,
    costBrake,
    failedChecks,
    unresolvedReviews,
    steps,
    summary,
    prompt,
    generatedAt: new Date().toISOString()
  };
}

/** 严格校验受控 Auto-Merge 四重门禁（CI 全绿、必需审查通过且无未解决评论、Equaxis 门禁通过、用户开启且 MERGEABLE）。 */
export function evaluateAutoMergeGate({
  pr: rawPr,
  equaxisGatePassed = false,
  userAutoMergeEnabled = false
} = {}) {
  const pr = parsePrStatusSnapshot(rawPr);
  const reasons = [];

  const prOpenAndReady = Boolean(pr.hasPr && pr.number && pr.state === "OPEN" && !pr.isDraft);
  if (!pr.hasPr || !pr.number) {
    reasons.push("未关联有效的 GitHub PR");
  } else {
    if (pr.state !== "OPEN") reasons.push(`PR 当前状态为 ${pr.state}，仅 OPEN 状态允许合并`);
    if (pr.isDraft) reasons.push("Draft PR 不允许自动合并");
  }

  const hasFailedCheck = pr.checks.some((c) => c.status === "fail");
  const hasPendingCheck = pr.checks.some((c) => c.status === "pending");
  const ciGreen = pr.ciStatus === "pass" && !hasFailedCheck && !hasPendingCheck;
  if (!ciGreen) {
    if (hasFailedCheck || pr.ciStatus === "fail") reasons.push("CI 检查未全绿：存在失败的检查项");
    else if (hasPendingCheck || pr.ciStatus === "pending") reasons.push("CI 检查尚未完成：存在等待或运行中的检查项");
    else reasons.push("CI 检查缺失或尚未通过");
  }

  const hasChangesRequested = pr.reviewDecision === "CHANGES_REQUESTED";
  const hasUnresolvedReviews = pr.unresolvedCommentCount > 0;
  const reviewApproved = pr.reviewDecision === "APPROVED" && !hasChangesRequested && !hasUnresolvedReviews;
  if (!reviewApproved) {
    if (hasChangesRequested) reasons.push("存在未解决的修改请求（CHANGES_REQUESTED）");
    else if (pr.reviewDecision !== "APPROVED") reasons.push(`必需的代码审查尚未通过（当前状态：${pr.reviewDecision}）`);
    if (hasUnresolvedReviews) reasons.push(`存在 ${pr.unresolvedCommentCount} 条未解决的评审评论`);
  }

  const equaxisOk = equaxisGatePassed === true;
  if (!equaxisOk) reasons.push("Equaxis 本地治理门禁未通过（equaxisGatePassed !== true）");

  const userEnabled = userAutoMergeEnabled === true;
  if (!userEnabled) reasons.push("用户未显式开启受控 Auto-Merge 开关");

  const isMergeable = pr.mergeable === "MERGEABLE";
  if (!isMergeable) {
    reasons.push(
      pr.mergeable === "CONFLICTING"
        ? "PR 存在合并冲突（CONFLICTING）"
        : `PR 可合并状态未就绪（当前状态：${pr.mergeable}）`
    );
  }

  return {
    allowed: reasons.length === 0,
    reasons,
    gate: {
      ciGreen,
      reviewApproved,
      equaxisGatePassed: equaxisOk,
      userAutoMergeEnabled: userEnabled,
      mergeable: isMergeable,
      prOpenAndReady
    },
    pr
  };
}
