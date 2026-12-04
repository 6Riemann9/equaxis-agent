import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DEFAULT_AUTOFIX_MAX_ROUNDS = 3;
export const MIN_AUTOFIX_ROUNDS = 1;
export const MAX_AUTOFIX_ROUNDS = 5;
export const DEFAULT_AUTOFIX_MAX_COST_USD = 2.0;
export const MAX_AUTOFIX_COST_USD = 50.0;

const PR_VIEW_JSON_FIELDS = [
  "number",
  "title",
  "url",
  "state",
  "isDraft",
  "headRefName",
  "baseRefName",
  "mergeable",
  "mergeStateStatus",
  "reviewDecision",
  "statusCheckRollup",
  "latestReviews",
  "reviews",
  "comments"
].join(",");

const REVIEW_THREADS_GRAPHQL = `
query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 50) {
        nodes {
          isResolved
          isOutdated
          comments(first: 1) {
            nodes {
              body
              path
              line
              author {
                login
              }
            }
          }
        }
      }
    }
  }
}`.trim();

const SAFE_BRANCH_RE = /^(?!-)(?!.*\.\.)(?!.*@\{)(?!.*\/\/)[A-Za-z0-9._/-]+$/;
const SAFE_RUN_ID_RE = /^[1-9]\d{0,18}$/;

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

/**
 * 校验工作目录路径安全（拒绝空值、NUL 字节与控制字符）。
 */
function validateCwd(cwd) {
  const raw = typeof cwd === "string" ? cwd.trim() : "";
  if (!raw || raw.includes("\0") || /[\r\n]/.test(raw)) {
    throw new Error("无效的工作区路径 cwd");
  }
  return path.resolve(raw);
}

/**
 * 严格校验 GitHub PR 编号，仅允许正整数，防止参数注入。
 */
export function validatePrNumber(prNumber) {
  if (typeof prNumber === "number") {
    if (!Number.isInteger(prNumber) || prNumber <= 0 || prNumber > 2_147_483_647) {
      throw new Error(`非法的 PR 编号: ${String(prNumber)}`);
    }
    return prNumber;
  }
  if (typeof prNumber === "string") {
    const trimmed = prNumber.trim();
    if (!/^[1-9]\d{0,9}$/.test(trimmed)) {
      throw new Error(`非法的 PR 编号: ${prNumber}`);
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > 2_147_483_647) {
      throw new Error(`非法的 PR 编号: ${prNumber}`);
    }
    return parsed;
  }
  throw new Error("缺少有效的 PR 编号");
}

/**
 * 严格校验 Git 分支名称，防止 `-` 前缀选项注入及路径/Shell 特殊字符。
 */
export function validateBranchName(branch) {
  const raw = typeof branch === "string" ? branch.trim() : "";
  if (
    !raw ||
    raw.length > 255 ||
    raw.startsWith("-") ||
    raw.startsWith("/") ||
    raw.endsWith("/") ||
    raw.endsWith(".") ||
    raw.endsWith(".lock") ||
    raw.includes("\\") ||
    raw.includes("\0") ||
    /[\x00-\x1f\x7f\s~^:?*[\];&|$`<>()"']/.test(raw) ||
    !SAFE_BRANCH_RE.test(raw)
  ) {
    throw new Error(`非法的 Git 分支名称: ${String(branch ?? "")}`);
  }
  return raw;
}

/**
 * 校验 GitHub Actions Run ID（纯数字正整数）。
 */
function validateRunId(runId) {
  const raw = typeof runId === "number" ? String(runId) : typeof runId === "string" ? runId.trim() : "";
  if (!SAFE_RUN_ID_RE.test(raw)) {
    return null;
  }
  return raw;
}

/**
 * 将 `maxRounds` 夹紧至受控区间 `[1, 5]`，默认值为 `3`。
 */
export function clampAutofixRounds(maxRounds) {
  if (maxRounds === undefined || maxRounds === null || maxRounds === "") {
    return DEFAULT_AUTOFIX_MAX_ROUNDS;
  }
  const num = Number(maxRounds);
  if (!Number.isFinite(num)) {
    return DEFAULT_AUTOFIX_MAX_ROUNDS;
  }
  return Math.min(MAX_AUTOFIX_ROUNDS, Math.max(MIN_AUTOFIX_ROUNDS, Math.trunc(num)));
}

/**
 * 将执行器返回值标准化为 `{ stdout, stderr }` 文本。
 */
function normalizeExecOutput(output) {
  if (typeof output === "string") {
    return { stdout: output, stderr: "" };
  }
  if (output && typeof output === "object") {
    return {
      stdout: String(output.stdout ?? ""),
      stderr: String(output.stderr ?? "")
    };
  }
  return { stdout: "", stderr: "" };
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

function isGhMissingError(err) {
  const code = err?.code;
  const msg = `${err?.message ?? ""} ${err?.stderr ?? ""}`;
  return (
    code === "ENOENT" ||
    /\bgh\b.*(?:not found|not recognized|cannot find|no such file)/i.test(msg)
  );
}

function isNoPrError(err) {
  const msg = `${err?.message ?? ""} ${err?.stderr ?? ""}`;
  return /no pull requests found|could not find any pull requests|not a git repository|no git remotes|head branch .* not found/i.test(
    msg
  );
}

function isGhAuthError(err) {
  const msg = `${err?.message ?? ""} ${err?.stderr ?? ""}`;
  return /not logged into any github|gh auth login|authentication failed|http 401/i.test(msg);
}

function extractRunIdFromUrl(detailsUrl) {
  if (typeof detailsUrl !== "string") return undefined;
  const match = /\/actions\/runs\/([1-9]\d{0,18})(?:\/|$|\?)/i.exec(detailsUrl);
  return match?.[1];
}

function normalizeCheckItem(entry) {
  if (!entry || typeof entry !== "object") return null;
  const name = String(entry.name ?? entry.context ?? "unknown-check").trim() || "unknown-check";
  const workflowName =
    typeof entry.workflowName === "string" && entry.workflowName.trim()
      ? entry.workflowName.trim()
      : undefined;
  const detailsUrl =
    typeof entry.detailsUrl === "string" && entry.detailsUrl.trim()
      ? entry.detailsUrl.trim()
      : typeof entry.targetUrl === "string" && entry.targetUrl.trim()
        ? entry.targetUrl.trim()
        : typeof entry.link === "string" && entry.link.trim()
          ? entry.link.trim()
          : undefined;
  const runId =
    validateRunId(entry.runId) ?? (detailsUrl ? extractRunIdFromUrl(detailsUrl) : undefined);

  // 已标准化的 PrCheckItem 形态直接校验透传
  const directStatus = String(entry.status ?? "").toLowerCase();
  if (
    directStatus === "pass" ||
    directStatus === "fail" ||
    directStatus === "pending" ||
    directStatus === "skipped"
  ) {
    return {
      name,
      status: directStatus,
      ...(typeof entry.conclusion === "string" && entry.conclusion
        ? { conclusion: entry.conclusion }
        : {}),
      ...(workflowName ? { workflowName } : {}),
      ...(detailsUrl ? { detailsUrl } : {}),
      ...(runId ? { runId } : {})
    };
  }

  const rawStatus = String(entry.status ?? "").trim().toUpperCase();
  const rawConclusion = String(entry.conclusion ?? "").trim().toUpperCase();
  const rawState = String(entry.state ?? entry.bucket ?? "").trim().toUpperCase();

  let status = "pending";
  let conclusion = rawConclusion || rawState || rawStatus || undefined;

  if (
    rawStatus === "QUEUED" ||
    rawStatus === "IN_PROGRESS" ||
    rawStatus === "WAITING" ||
    rawStatus === "PENDING" ||
    rawStatus === "REQUESTED"
  ) {
    status = "pending";
    conclusion = rawConclusion || rawStatus;
  } else if (rawConclusion) {
    if (rawConclusion === "SUCCESS") {
      status = "pass";
    } else if (rawConclusion === "NEUTRAL" || rawConclusion === "SKIPPED") {
      status = "skipped";
    } else if (
      rawConclusion === "FAILURE" ||
      rawConclusion === "TIMED_OUT" ||
      rawConclusion === "CANCELLED" ||
      rawConclusion === "ACTION_REQUIRED" ||
      rawConclusion === "STARTUP_FAILURE" ||
      rawConclusion === "STALE" ||
      rawConclusion === "ERROR"
    ) {
      status = "fail";
    } else {
      status = "pending";
    }
  } else if (rawState) {
    if (rawState === "SUCCESS" || rawState === "PASS") {
      status = "pass";
    } else if (rawState === "SKIPPING" || rawState === "SKIPPED" || rawState === "NEUTRAL") {
      status = "skipped";
    } else if (rawState === "FAILURE" || rawState === "ERROR" || rawState === "FAIL") {
      status = "fail";
    } else {
      status = "pending";
    }
  } else if (rawStatus === "COMPLETED") {
    status = "pending";
  }

  return {
    name,
    status,
    ...(conclusion ? { conclusion } : {}),
    ...(workflowName ? { workflowName } : {}),
    ...(detailsUrl ? { detailsUrl } : {}),
    ...(runId ? { runId } : {})
  };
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
    if (failed > 0) ciStatus = "fail";
    else if (pending > 0) ciStatus = "pending";
    else ciStatus = "pass";
  } else if (
    explicitCiStatus === "pass" ||
    explicitCiStatus === "fail" ||
    explicitCiStatus === "pending"
  ) {
    ciStatus = explicitCiStatus;
  }

  return {
    ciStatus,
    checksSummary: {
      total: checks.length,
      passed,
      failed,
      pending,
      skipped
    }
  };
}

function extractLatestReviews(raw) {
  if (Array.isArray(raw.latestReviews) && raw.latestReviews.length > 0) {
    return raw.latestReviews;
  }
  if (!Array.isArray(raw.reviews) || raw.reviews.length === 0) {
    return [];
  }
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
    if (
      state === "COMMENTED" &&
      prev &&
      (prev.stateUpper === "APPROVED" || prev.stateUpper === "CHANGES_REQUESTED")
    ) {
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
  if (hasChangesRequested) {
    return { reviewDecision: "CHANGES_REQUESTED", hasChangesRequested: true };
  }

  const rawDecision = String(raw.reviewDecision ?? "").trim().toUpperCase();
  if (rawDecision === "CHANGES_REQUESTED") {
    return { reviewDecision: "CHANGES_REQUESTED", hasChangesRequested: true };
  }
  if (rawDecision === "APPROVED" || rawDecision === "REVIEW_REQUIRED") {
    return { reviewDecision: rawDecision, hasChangesRequested: false };
  }

  const hasApproved = latestReviews.some(
    (r) => String(r?.state ?? r?.stateUpper ?? "").trim().toUpperCase() === "APPROVED"
  );
  if (hasApproved) {
    return { reviewDecision: "APPROVED", hasChangesRequested: false };
  }

  return { reviewDecision: "NONE", hasChangesRequested: false };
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

function createUnavailableSnapshot({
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

/**
 * 解析 `gh pr view --json ...` 输出或已有快照对象，生成标准化 PR 生命周期快照。
 */
export function parsePrStatusSnapshot(rawInput, options = {}) {
  const ghAvailable = options.ghAvailable ?? true;
  let raw = rawInput;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      return createUnavailableSnapshot({
        ghAvailable,
        branch: options.branch ?? "",
        reason: "PR 状态响应为空"
      });
    }
    try {
      raw = JSON.parse(trimmed);
    } catch {
      return createUnavailableSnapshot({
        ghAvailable,
        branch: options.branch ?? "",
        reason: "无法解析 PR 状态 JSON"
      });
    }
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.hasPr === false) {
    return createUnavailableSnapshot({
      ghAvailable,
      branch: String(raw?.branch ?? options.branch ?? ""),
      reason: String(raw?.reason ?? options.reason ?? "当前分支未关联 GitHub PR")
    });
  }

  const num = Number(raw.number);
  if (!Number.isInteger(num) || num <= 0) {
    return createUnavailableSnapshot({
      ghAvailable,
      branch: String(raw.headRefName ?? raw.branch ?? options.branch ?? ""),
      reason: "未检测到有效 PR 编号"
    });
  }

  const rawChecks = Array.isArray(raw.statusCheckRollup)
    ? raw.statusCheckRollup
    : Array.isArray(raw.checks)
      ? raw.checks
      : [];
  const checks = rawChecks.map(normalizeCheckItem).filter(Boolean);
  const { ciStatus, checksSummary } = summarizeChecks(checks, raw.ciStatus);

  const latestReviews = extractLatestReviews(raw);
  const { reviewDecision } = normalizeReviewDecision(raw, latestReviews);
  const unresolvedCommentCount = resolveUnresolvedCommentCount(raw, latestReviews);

  const rawState = String(raw.state ?? "OPEN").trim().toUpperCase();
  const state =
    rawState === "OPEN" || rawState === "CLOSED" || rawState === "MERGED"
      ? rawState
      : "UNKNOWN";

  const rawMergeable = String(raw.mergeable ?? "UNKNOWN").trim().toUpperCase();
  const mergeable =
    rawMergeable === "MERGEABLE" || rawMergeable === "CONFLICTING"
      ? rawMergeable
      : "UNKNOWN";

  const headRefName = String(raw.headRefName ?? raw.branch ?? options.branch ?? "").trim();
  const baseRefName = String(raw.baseRefName ?? "").trim();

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
    baseRefName,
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
      return createUnavailableSnapshot({
        ghAvailable: false,
        branch: branch ?? "",
        reason: "未检测到 GitHub CLI (gh)"
      });
    }
    if (isGhAuthError(err)) {
      return createUnavailableSnapshot({
        ghAvailable: true,
        branch: branch ?? "",
        reason: "GitHub CLI 尚未认证，请先执行 gh auth login"
      });
    }
    if (isNoPrError(err)) {
      return createUnavailableSnapshot({
        ghAvailable: true,
        branch: branch ?? "",
        reason: "当前分支未关联 GitHub PR"
      });
    }
    return createUnavailableSnapshot({
      ghAvailable: true,
      branch: branch ?? "",
      reason: err instanceof Error ? err.message : String(err)
    });
  }

  let parsedRaw;
  try {
    parsedRaw = JSON.parse(rawJsonText);
  } catch {
    return createUnavailableSnapshot({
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

function truncateTailLines(text, maxLines, maxChars) {
  const lines = String(text ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => line.length > 0);
  const tail = lines.slice(-maxLines).join("\n");
  if (tail.length <= maxChars) return tail;
  return `...(已截断前部日志)\n${tail.slice(-maxChars)}`;
}

function collectRawReviewsAndComments(rawPr) {
  const collected = [];
  if (!rawPr || typeof rawPr !== "object") return collected;

  if (Array.isArray(rawPr.reviewThreads)) {
    for (const thread of rawPr.reviewThreads) {
      if (!thread || thread.isResolved !== false) continue;
      const node = thread.comments?.nodes?.[0] ?? thread.comments?.[0] ?? thread;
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
    : Array.isArray(rawPr.reviews)
      ? rawPr.reviews
      : [];
  for (const rev of reviewSources) {
    if (!rev || typeof rev !== "object") continue;
    const state = String(rev.state ?? "").trim().toUpperCase();
    const body = String(rev.body ?? "").trim();
    if (state !== "CHANGES_REQUESTED" && !(state === "COMMENTED" && body)) continue;
    collected.push({
      author: String(rev.author?.login ?? rev.author ?? "reviewer"),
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
    // 尝试通过 REST / GraphQL 补全未解决 Review 意见详情（Mock 不支持时静默跳过）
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
        // 离线测试或权限受限时忽略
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
    summaryLines.push(
      `失败检查项: ${failedChecks.map((c) => c.name).join("、")}`
    );
  }
  if (boundedReviews.length > 0) {
    summaryLines.push(
      `待处理审阅意见: ${boundedReviews.length} 条`
    );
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

function buildSafeWorktreeBranch(prNumber, headBranch, explicitBranch) {
  if (explicitBranch !== undefined && String(explicitBranch).trim()) {
    return validateBranchName(explicitBranch);
  }
  const slug = String(headBranch || "branch")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "branch";
  return validateBranchName(`autofix/pr-${prNumber}-${slug}`);
}

function resolveCostBrakeState(options) {
  const cfg = options.costBrake && typeof options.costBrake === "object" ? options.costBrake : {};
  const enabled = cfg.enabled !== false;
  const rawMax =
    options.maxCostUsd !== undefined
      ? options.maxCostUsd
      : cfg.maxCostUsd !== undefined
        ? cfg.maxCostUsd
        : cfg.maxSessionCostUsd;

  let maxCostUsd = DEFAULT_AUTOFIX_MAX_COST_USD;
  if (rawMax !== undefined && rawMax !== null && rawMax !== "") {
    const parsed = Number(rawMax);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      maxCostUsd = 0;
    } else {
      maxCostUsd = Math.min(MAX_AUTOFIX_COST_USD, Math.max(0.01, Number(parsed.toFixed(4))));
    }
  }

  const spentRaw = Number(options.spentUsd ?? cfg.spentUsd ?? 0);
  const spentUsd = Number.isFinite(spentRaw) && spentRaw > 0 ? Number(spentRaw.toFixed(6)) : 0;
  const remainingUsd = Number(Math.max(0, maxCostUsd - spentUsd).toFixed(6));
  const triggered = enabled && (maxCostUsd <= 0 || spentUsd >= maxCostUsd);

  return {
    enabled,
    maxCostUsd,
    spentUsd,
    remainingUsd,
    triggered
  };
}

/**
 * 规划 `/autofix-pr` 隔离 Worktree 修复计划：
 * 1) 强制在隔离 Worktree 中执行，绝不污染主工作树；
 * 2) 受 `maxRounds`（默认 3，夹紧至 [1, 5]）与 `costBrake`（USD 上限）双重约束。
 */
export function buildAutofixPrPlan(options = {}) {
  const cwd = validateCwd(options.cwd ?? process.cwd());
  const pr = parsePrStatusSnapshot(options.pr);
  if (!pr.hasPr || !pr.number) {
    throw new Error(pr.reason ?? "无法为不存在 PR 的分支构建 /autofix-pr 修复计划");
  }

  const prNumber = validatePrNumber(pr.number);
  const maxRounds = clampAutofixRounds(options.maxRounds);
  const rawRound = Number(options.currentRound ?? 1);
  const currentRound = Number.isFinite(rawRound) && rawRound >= 1 ? Math.trunc(rawRound) : 1;
  const costBrake = resolveCostBrakeState(options);

  const headBranch = pr.headRefName || pr.branch || "HEAD";
  const worktreeBranch = buildSafeWorktreeBranch(prNumber, headBranch, options.worktreeBranch);
  const worktreePath =
    typeof options.worktreePath === "string" && options.worktreePath.trim()
      ? path.resolve(options.worktreePath.trim())
      : path.join(cwd, ".equaxis", "worktrees", `autofix-pr-${prNumber}`);

  const failureCtx = options.failureContext ?? {};
  const failedChecks = Array.isArray(failureCtx.failedChecks)
    ? failureCtx.failedChecks
    : pr.checks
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

  let blocked = false;
  let blockReason;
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
          : `当前未发现显式失败日志（CI: ${pr.ciStatus}，未解决评论: ${pr.unresolvedCommentCount}），执行增量一致性复查。`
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

  const failurePromptSection = [];
  for (const check of failedChecks.slice(0, 5)) {
    const header = `- [CI 失败] ${check.name}${check.conclusion ? ` (${check.conclusion})` : ""}`;
    failurePromptSection.push(header);
    if (check.logExcerpt) {
      failurePromptSection.push(`\`\`\`\n${check.logExcerpt}\n\`\`\``);
    }
  }
  for (const rev of unresolvedReviews.slice(0, 10)) {
    const loc = rev.path ? ` (${rev.path}${rev.line ? `:${rev.line}` : ""})` : "";
    failurePromptSection.push(`- [Review @${rev.author}]${loc}: ${rev.body}`);
  }

  const prompt = [
    `/autofix-pr PR #${prNumber}（${pr.title || headBranch}）`,
    `请严格在隔离 Worktree（${worktreePath}，分支 ${worktreeBranch}）中执行修复，严禁直接修改主工作区。`,
    `轮数约束：当前第 ${currentRound} 轮 / 最大 ${maxRounds} 轮；成本熔断：上限 $${costBrake.maxCostUsd.toFixed(2)} USD（已用 $${costBrake.spentUsd.toFixed(4)}）。`,
    failurePromptSection.length > 0
      ? `\n待修复上下文：\n${failurePromptSection.join("\n")}`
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
    url: pr.url,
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

/**
 * 严格校验受控 Auto-Merge 四重门禁（缺一不可）：
 * 1) CI 全绿（无失败与 pending 检查项）；
 * 2) 必需审查通过（APPROVED）且无未解决评审意见 / CHANGES_REQUESTED；
 * 3) `equaxisGatePassed === true`；
 * 4) `userAutoMergeEnabled === true` 且无合并冲突（`MERGEABLE`）。
 */
export function evaluateAutoMergeGate({
  pr: rawPr,
  equaxisGatePassed = false,
  userAutoMergeEnabled = false
} = {}) {
  const pr = parsePrStatusSnapshot(rawPr);
  const reasons = [];

  const prOpenAndReady = Boolean(
    pr.hasPr && pr.number && pr.state === "OPEN" && !pr.isDraft
  );
  if (!pr.hasPr || !pr.number) {
    reasons.push("未关联有效的 GitHub PR");
  } else {
    if (pr.state !== "OPEN") {
      reasons.push(`PR 当前状态为 ${pr.state}，仅 OPEN 状态允许合并`);
    }
    if (pr.isDraft) {
      reasons.push("Draft PR 不允许自动合并");
    }
  }

  // 条件 1：CI 全绿（无失败、无 pending）
  const hasFailedCheck = pr.checks.some((c) => c.status === "fail");
  const hasPendingCheck = pr.checks.some((c) => c.status === "pending");
  const ciGreen = pr.ciStatus === "pass" && !hasFailedCheck && !hasPendingCheck;
  if (!ciGreen) {
    if (hasFailedCheck || pr.ciStatus === "fail") {
      reasons.push("CI 检查未全绿：存在失败的检查项");
    } else if (hasPendingCheck || pr.ciStatus === "pending") {
      reasons.push("CI 检查尚未完成：存在等待或运行中的检查项");
    } else {
      reasons.push("CI 检查缺失或尚未通过");
    }
  }

  // 条件 2：必需审查通过且无未解决 review / changes_requested
  const hasChangesRequested = pr.reviewDecision === "CHANGES_REQUESTED";
  const hasUnresolvedReviews = pr.unresolvedCommentCount > 0;
  const reviewApproved =
    pr.reviewDecision === "APPROVED" && !hasChangesRequested && !hasUnresolvedReviews;
  if (!reviewApproved) {
    if (hasChangesRequested) {
      reasons.push("存在未解决的修改请求（CHANGES_REQUESTED）");
    } else if (pr.reviewDecision !== "APPROVED") {
      reasons.push(`必需的代码审查尚未通过（当前状态：${pr.reviewDecision}）`);
    }
    if (hasUnresolvedReviews) {
      reasons.push(`存在 ${pr.unresolvedCommentCount} 条未解决的评审评论`);
    }
  }

  // 条件 3：Equaxis 门禁通过
  const equaxisOk = equaxisGatePassed === true;
  if (!equaxisOk) {
    reasons.push("Equaxis 本地治理门禁未通过（equaxisGatePassed !== true）");
  }

  // 条件 4：用户显式开启 Auto-Merge 且无合并冲突（MERGEABLE）
  const userEnabled = userAutoMergeEnabled === true;
  if (!userEnabled) {
    reasons.push("用户未显式开启受控 Auto-Merge 开关");
  }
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
    checks: {
      ciGreen,
      reviewApproved,
      equaxisGatePassed: equaxisOk,
      userAutoMergeEnabled: userEnabled,
      mergeable: isMergeable,
      prOpenAndReady
    }
  };
}
