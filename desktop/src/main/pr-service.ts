import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type {
  PrAutoMergeGateCheck,
  PrAutoMergeInput,
  PrAutoMergeResult,
  PrAutofixInput,
  PrAutofixResult,
  PrAutofixStep,
  PrCheckItem,
  PrStatusSnapshot
} from "../shared/protocol.js";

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

export interface PrExecOptions {
  cwd: string;
  encoding?: BufferEncoding;
  timeout?: number;
  windowsHide?: boolean;
  shell?: boolean;
}

export type PrExecResult = string | { stdout?: string; stderr?: string };

export type PrExecImpl = (
  command: string,
  args: string[],
  options: PrExecOptions
) => Promise<PrExecResult> | PrExecResult;

export interface PrServiceOptions {
  execImpl?: PrExecImpl;
  timeoutMs?: number;
  createWorktreeImpl?: (params: {
    cwd: string;
    branch: string;
    prNumber: number;
  }) => Promise<{ ok: boolean; path?: string; error?: string }>;
  resolveEquaxisGateImpl?: (cwd: string) => Promise<boolean>;
}

interface RawPrReview {
  author?: string | { login?: string };
  state?: string;
  stateUpper?: string;
  body?: string;
}

interface RawReviewThread {
  isResolved?: boolean;
  comments?: { nodes?: Array<Record<string, any>> } | Array<Record<string, any>>;
  body?: string;
  path?: string;
  line?: number;
  author?: string | { login?: string };
}

interface FailedCheckDiagnostic {
  name: string;
  workflowName?: string;
  conclusion?: string;
  detailsUrl?: string;
  runId?: string;
  logExcerpt?: string;
}

interface UnresolvedReviewDiagnostic {
  author: string;
  state: string;
  path?: string;
  line?: number;
  body: string;
}

/**
 * 默认受控子进程执行器：禁用 shell 拼接并显式设置超时，杜绝命令注入。
 */
export async function defaultPrExecImpl(
  command: string,
  args: string[],
  options: PrExecOptions
): Promise<{ stdout: string; stderr: string }> {
  const { stdout = "", stderr = "" } = await execFileAsync(command, args, {
    cwd: options.cwd,
    encoding: "utf8",
    timeout: options.timeout ?? 15_000,
    maxBuffer: 8 * 1024 * 1024,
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

function validateCwd(cwd: string): string {
  const raw = typeof cwd === "string" ? cwd.trim() : "";
  if (!raw || raw.includes("\0") || /[\r\n]/.test(raw)) {
    throw new Error("无效的工作区路径 cwd");
  }
  return path.resolve(raw);
}

/**
 * 严格校验 PR 编号为安全正整数，防止参数注入。
 */
export function validatePrNumber(prNumber: unknown): number {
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
 * 严格校验 Git 分支名称，拦截 `-` 前缀选项注入及危险字符。
 */
export function validateBranchName(branch: unknown): string {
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

function validateMergeMethod(method: unknown): "squash" | "merge" | "rebase" {
  if (method === undefined || method === null || method === "") {
    return "squash";
  }
  if (method === "squash" || method === "merge" || method === "rebase") {
    return method;
  }
  throw new Error(`非法的合并策略: ${String(method)}`);
}

function validateRunId(runId: unknown): string | undefined {
  const raw = typeof runId === "number" ? String(runId) : typeof runId === "string" ? runId.trim() : "";
  return SAFE_RUN_ID_RE.test(raw) ? raw : undefined;
}

/**
 * 将 `maxRounds` 夹紧至 `[1, 5]`，默认值为 `3`。
 */
export function clampAutofixRounds(maxRounds: unknown): number {
  if (maxRounds === undefined || maxRounds === null || maxRounds === "") {
    return DEFAULT_AUTOFIX_MAX_ROUNDS;
  }
  const num = Number(maxRounds);
  if (!Number.isFinite(num)) {
    return DEFAULT_AUTOFIX_MAX_ROUNDS;
  }
  return Math.min(MAX_AUTOFIX_ROUNDS, Math.max(MIN_AUTOFIX_ROUNDS, Math.trunc(num)));
}

function normalizeExecOutput(output: PrExecResult): { stdout: string; stderr: string } {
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

async function runExec(
  execImpl: PrExecImpl,
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number
): Promise<{ stdout: string; stderr: string }> {
  const raw = await execImpl(command, args, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    shell: false
  });
  return normalizeExecOutput(raw);
}

function isGhMissingError(err: unknown): boolean {
  const obj = err as { code?: unknown; message?: unknown; stderr?: unknown } | null;
  const msg = `${String(obj?.message ?? "")} ${String(obj?.stderr ?? "")}`;
  return (
    obj?.code === "ENOENT" ||
    /\bgh\b.*(?:not found|not recognized|cannot find|no such file)/i.test(msg)
  );
}

function isNoPrError(err: unknown): boolean {
  const obj = err as { message?: unknown; stderr?: unknown } | null;
  const msg = `${String(obj?.message ?? "")} ${String(obj?.stderr ?? "")}`;
  return /no pull requests found|could not find any pull requests|not a git repository|no git remotes|head branch .* not found/i.test(
    msg
  );
}

function isGhAuthError(err: unknown): boolean {
  const obj = err as { message?: unknown; stderr?: unknown } | null;
  const msg = `${String(obj?.message ?? "")} ${String(obj?.stderr ?? "")}`;
  return /not logged into any github|gh auth login|authentication failed|http 401/i.test(msg);
}

function extractRunIdFromUrl(detailsUrl: string): string | undefined {
  const match = /\/actions\/runs\/([1-9]\d{0,18})(?:\/|$|\?)/i.exec(detailsUrl);
  return match?.[1];
}

function normalizeCheckItem(entry: unknown): PrCheckItem | null {
  if (!entry || typeof entry !== "object") return null;
  const obj = entry as Record<string, any>;
  const name = String(obj.name ?? obj.context ?? "unknown-check").trim() || "unknown-check";
  const workflowName =
    typeof obj.workflowName === "string" && obj.workflowName.trim()
      ? obj.workflowName.trim()
      : undefined;
  const detailsUrl =
    typeof obj.detailsUrl === "string" && obj.detailsUrl.trim()
      ? obj.detailsUrl.trim()
      : typeof obj.targetUrl === "string" && obj.targetUrl.trim()
        ? obj.targetUrl.trim()
        : typeof obj.link === "string" && obj.link.trim()
          ? obj.link.trim()
          : undefined;
  const runId = validateRunId(obj.runId) ?? (detailsUrl ? extractRunIdFromUrl(detailsUrl) : undefined);

  const directStatus = String(obj.status ?? "").toLowerCase();
  if (
    directStatus === "pass" ||
    directStatus === "fail" ||
    directStatus === "pending" ||
    directStatus === "skipped"
  ) {
    return {
      name,
      status: directStatus,
      ...(typeof obj.conclusion === "string" && obj.conclusion ? { conclusion: obj.conclusion } : {}),
      ...(workflowName ? { workflowName } : {}),
      ...(detailsUrl ? { detailsUrl } : {}),
      ...(runId ? { runId } : {})
    };
  }

  const rawStatus = String(obj.status ?? "").trim().toUpperCase();
  const rawConclusion = String(obj.conclusion ?? "").trim().toUpperCase();
  const rawState = String(obj.state ?? obj.bucket ?? "").trim().toUpperCase();

  let status: PrCheckItem["status"] = "pending";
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

function summarizeChecks(
  checks: PrCheckItem[],
  explicitCiStatus?: unknown
): {
  ciStatus: PrStatusSnapshot["ciStatus"];
  checksSummary: PrStatusSnapshot["checksSummary"];
} {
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

  let ciStatus: PrStatusSnapshot["ciStatus"] = "none";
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

function extractLatestReviews(raw: Record<string, any>): RawPrReview[] {
  if (Array.isArray(raw.latestReviews) && raw.latestReviews.length > 0) {
    return raw.latestReviews as RawPrReview[];
  }
  if (!Array.isArray(raw.reviews) || raw.reviews.length === 0) {
    return [];
  }
  const byAuthor = new Map<string, RawPrReview>();
  let anonIdx = 0;
  for (const rev of raw.reviews as RawPrReview[]) {
    if (!rev || typeof rev !== "object") continue;
    const author =
      typeof rev.author === "string"
        ? rev.author
        : String(rev.author?.login ?? `reviewer-${(anonIdx += 1)}`);
    const state = String(rev.state ?? "").trim().toUpperCase();
    if (!state || state === "PENDING") continue;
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

function normalizeReviewDecision(
  raw: Record<string, any>,
  latestReviews: RawPrReview[]
): PrStatusSnapshot["reviewDecision"] {
  const hasChangesRequested = latestReviews.some(
    (r) => String(r?.state ?? r?.stateUpper ?? "").trim().toUpperCase() === "CHANGES_REQUESTED"
  );
  if (hasChangesRequested) {
    return "CHANGES_REQUESTED";
  }

  const rawDecision = String(raw.reviewDecision ?? "").trim().toUpperCase();
  if (rawDecision === "CHANGES_REQUESTED") {
    return "CHANGES_REQUESTED";
  }
  if (rawDecision === "APPROVED" || rawDecision === "REVIEW_REQUIRED") {
    return rawDecision;
  }

  const hasApproved = latestReviews.some(
    (r) => String(r?.state ?? r?.stateUpper ?? "").trim().toUpperCase() === "APPROVED"
  );
  if (hasApproved) {
    return "APPROVED";
  }

  return "NONE";
}

function resolveUnresolvedCommentCount(
  raw: Record<string, any>,
  latestReviews: RawPrReview[]
): number {
  if (
    typeof raw.unresolvedCommentCount === "number" &&
    Number.isFinite(raw.unresolvedCommentCount) &&
    raw.unresolvedCommentCount >= 0
  ) {
    return Math.trunc(raw.unresolvedCommentCount);
  }
  if (Array.isArray(raw.reviewThreads)) {
    return (raw.reviewThreads as RawReviewThread[]).filter(
      (t) => t && t.isResolved === false
    ).length;
  }
  if (Array.isArray(raw.reviewComments)) {
    return (raw.reviewComments as Array<Record<string, any>>).filter(
      (c) => c && c.resolved !== true
    ).length;
  }
  return latestReviews.filter(
    (r) => String(r?.state ?? r?.stateUpper ?? "").trim().toUpperCase() === "CHANGES_REQUESTED"
  ).length;
}

function createUnavailableSnapshot(options: {
  ghAvailable?: boolean;
  branch?: string;
  reason?: string;
} = {}): PrStatusSnapshot {
  const branch = options.branch ?? "";
  return {
    available: false,
    ghAvailable: options.ghAvailable ?? true,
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
    reason: options.reason ?? "当前分支未关联 GitHub PR",
    fetchedAt: new Date().toISOString()
  };
}

/**
 * 解析 `gh pr view` JSON 或已有快照对象，返回标准化 `PrStatusSnapshot`。
 */
export function parsePrStatusSnapshot(
  rawInput: unknown,
  options: { ghAvailable?: boolean; branch?: string; reason?: string } = {}
): PrStatusSnapshot {
  const ghAvailable = options.ghAvailable ?? true;
  let raw = rawInput;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      return createUnavailableSnapshot({
        ghAvailable,
        branch: options.branch,
        reason: "PR 状态响应为空"
      });
    }
    try {
      raw = JSON.parse(trimmed);
    } catch {
      return createUnavailableSnapshot({
        ghAvailable,
        branch: options.branch,
        reason: "无法解析 PR 状态 JSON"
      });
    }
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createUnavailableSnapshot({
      ghAvailable,
      branch: options.branch,
      reason: options.reason
    });
  }

  const obj = raw as Record<string, any>;
  if (obj.hasPr === false) {
    return createUnavailableSnapshot({
      ghAvailable,
      branch: String(obj.branch ?? options.branch ?? ""),
      reason: String(obj.reason ?? options.reason ?? "当前分支未关联 GitHub PR")
    });
  }

  const num = Number(obj.number);
  if (!Number.isInteger(num) || num <= 0) {
    return createUnavailableSnapshot({
      ghAvailable,
      branch: String(obj.headRefName ?? obj.branch ?? options.branch ?? ""),
      reason: "未检测到有效 PR 编号"
    });
  }

  const rawChecks = Array.isArray(obj.statusCheckRollup)
    ? obj.statusCheckRollup
    : Array.isArray(obj.checks)
      ? obj.checks
      : [];
  const checks = rawChecks.map(normalizeCheckItem).filter((item): item is PrCheckItem => item !== null);
  const { ciStatus, checksSummary } = summarizeChecks(checks, obj.ciStatus);
  const latestReviews = extractLatestReviews(obj);
  const reviewDecision = normalizeReviewDecision(obj, latestReviews);
  const unresolvedCommentCount = resolveUnresolvedCommentCount(obj, latestReviews);

  const rawState = String(obj.state ?? "OPEN").trim().toUpperCase();
  const state: PrStatusSnapshot["state"] =
    rawState === "OPEN" || rawState === "CLOSED" || rawState === "MERGED"
      ? rawState
      : "UNKNOWN";

  const rawMergeable = String(obj.mergeable ?? "UNKNOWN").trim().toUpperCase();
  const mergeable: PrStatusSnapshot["mergeable"] =
    rawMergeable === "MERGEABLE" || rawMergeable === "CONFLICTING"
      ? rawMergeable
      : "UNKNOWN";

  const headRefName = String(obj.headRefName ?? obj.branch ?? options.branch ?? "").trim();
  const baseRefName = String(obj.baseRefName ?? "").trim();

  return {
    available: true,
    ghAvailable,
    hasPr: true,
    branch: headRefName || String(options.branch ?? ""),
    number: num,
    title: String(obj.title ?? "").trim(),
    url: String(obj.url ?? "").trim(),
    state,
    isDraft: Boolean(obj.isDraft),
    baseRefName,
    headRefName,
    mergeable,
    mergeStateStatus: String(obj.mergeStateStatus ?? "UNKNOWN").trim().toUpperCase(),
    reviewDecision,
    ciStatus,
    checks,
    checksSummary,
    unresolvedCommentCount,
    fetchedAt: new Date().toISOString()
  };
}

function truncateTailLines(text: string, maxLines: number, maxChars: number): string {
  const lines = String(text ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => line.length > 0);
  const tail = lines.slice(-maxLines).join("\n");
  if (tail.length <= maxChars) return tail;
  return `...(已截断前部日志)\n${tail.slice(-maxChars)}`;
}

function collectRawReviewsAndComments(rawPr: Record<string, any> | null): UnresolvedReviewDiagnostic[] {
  const collected: UnresolvedReviewDiagnostic[] = [];
  if (!rawPr || typeof rawPr !== "object") return collected;

  if (Array.isArray(rawPr.reviewThreads)) {
    for (const thread of rawPr.reviewThreads as RawReviewThread[]) {
      if (!thread || thread.isResolved !== false) continue;
      const node = Array.isArray(thread.comments)
        ? thread.comments[0]
        : thread.comments?.nodes?.[0] ?? thread;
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
    ? (rawPr.latestReviews as RawPrReview[])
    : Array.isArray(rawPr.reviews)
      ? (rawPr.reviews as RawPrReview[])
      : [];
  for (const rev of reviewSources) {
    if (!rev || typeof rev !== "object") continue;
    const state = String(rev.state ?? "").trim().toUpperCase();
    const body = String(rev.body ?? "").trim();
    if (state !== "CHANGES_REQUESTED" && !(state === "COMMENTED" && body)) continue;
    collected.push({
      author:
        typeof rev.author === "string"
          ? rev.author
          : String(rev.author?.login ?? "reviewer"),
      state: state || "COMMENTED",
      body: body || "请求修改（CHANGES_REQUESTED）"
    });
  }

  if (Array.isArray(rawPr.reviewComments)) {
    for (const c of rawPr.reviewComments as Array<Record<string, any>>) {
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

function buildSafeWorktreeBranch(prNumber: number, headBranch: string, explicitBranch?: string): string {
  if (explicitBranch !== undefined && explicitBranch.trim()) {
    return validateBranchName(explicitBranch);
  }
  const slug =
    String(headBranch || "branch")
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "branch";
  return validateBranchName(`autofix/pr-${prNumber}-${slug}`);
}

function resolveCostBrakeState(input: { maxCostUsd?: number; spentUsd?: number }) {
  let maxCostUsd = DEFAULT_AUTOFIX_MAX_COST_USD;
  if (input.maxCostUsd !== undefined && input.maxCostUsd !== null) {
    const parsed = Number(input.maxCostUsd);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      maxCostUsd = 0;
    } else {
      maxCostUsd = Math.min(MAX_AUTOFIX_COST_USD, Math.max(0.01, Number(parsed.toFixed(4))));
    }
  }

  const spentRaw = Number(input.spentUsd ?? 0);
  const spentUsd = Number.isFinite(spentRaw) && spentRaw > 0 ? Number(spentRaw.toFixed(6)) : 0;
  const remainingUsd = Number(Math.max(0, maxCostUsd - spentUsd).toFixed(6));
  const triggered = maxCostUsd <= 0 || spentUsd >= maxCostUsd;

  return {
    enabled: true,
    maxCostUsd,
    spentUsd,
    remainingUsd,
    triggered
  };
}

/**
 * 严格校验四重受控 Auto-Merge 门禁（缺一不可）：
 * 1) CI 全绿（无失败或 pending）；
 * 2) 必需审查通过且无未解决 review / `CHANGES_REQUESTED`；
 * 3) `equaxisGatePassed === true`；
 * 4) `userAutoMergeEnabled === true` 且无合并冲突（`MERGEABLE`）。
 */
export function evaluateAutoMergeGate(options: {
  pr: unknown;
  equaxisGatePassed: boolean;
  userAutoMergeEnabled: boolean;
}): {
  allowed: boolean;
  reasons: string[];
  gate: PrAutoMergeGateCheck;
  pr: PrStatusSnapshot;
} {
  const pr = parsePrStatusSnapshot(options.pr);
  const reasons: string[] = [];

  const prOpenAndReady = Boolean(pr.hasPr && pr.number && pr.state === "OPEN" && !pr.isDraft);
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

  const equaxisOk = options.equaxisGatePassed === true;
  if (!equaxisOk) {
    reasons.push("Equaxis 本地治理门禁未通过（equaxisGatePassed !== true）");
  }

  const userEnabled = options.userAutoMergeEnabled === true;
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

/**
 * 桌面端自包含 GitHub PR 生命周期与受控自动修复/合并服务。
 * 支持注入 `execImpl` 离线单测与受控 `gh` 命令参数白名单校验。
 */
export class PrService {
  private readonly execImpl: PrExecImpl;
  private readonly timeoutMs: number;
  private readonly createWorktreeImpl?: PrServiceOptions["createWorktreeImpl"];
  private readonly resolveEquaxisGateImpl?: PrServiceOptions["resolveEquaxisGateImpl"];

  constructor(options: PrServiceOptions = {}) {
    this.execImpl = options.execImpl ?? defaultPrExecImpl;
    this.timeoutMs =
      typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs)
        ? Math.max(1000, Math.trunc(options.timeoutMs))
        : 15_000;
    this.createWorktreeImpl = options.createWorktreeImpl;
    this.resolveEquaxisGateImpl = options.resolveEquaxisGateImpl;
  }

  private async fetchRawPr(params: {
    cwd: string;
    branch?: string;
    prNumber?: number;
  }): Promise<{ snapshot: PrStatusSnapshot; raw: Record<string, any> | null }> {
    const cwd = validateCwd(params.cwd);
    const branch = params.branch !== undefined ? validateBranchName(params.branch) : undefined;
    const prNumber = params.prNumber !== undefined ? validatePrNumber(params.prNumber) : undefined;

    const args = ["pr", "view"];
    if (prNumber !== undefined) {
      args.push(String(prNumber));
    } else if (branch !== undefined) {
      args.push(branch);
    }
    args.push("--json", PR_VIEW_JSON_FIELDS);

    let rawJsonText = "";
    try {
      const res = await runExec(this.execImpl, "gh", args, cwd, this.timeoutMs);
      rawJsonText = res.stdout;
    } catch (err) {
      if (isGhMissingError(err)) {
        return {
          snapshot: createUnavailableSnapshot({
            ghAvailable: false,
            branch: branch ?? "",
            reason: "未检测到 GitHub CLI (gh)"
          }),
          raw: null
        };
      }
      if (isGhAuthError(err)) {
        return {
          snapshot: createUnavailableSnapshot({
            ghAvailable: true,
            branch: branch ?? "",
            reason: "GitHub CLI 尚未认证，请先执行 gh auth login"
          }),
          raw: null
        };
      }
      if (isNoPrError(err)) {
        return {
          snapshot: createUnavailableSnapshot({
            ghAvailable: true,
            branch: branch ?? "",
            reason: "当前分支未关联 GitHub PR"
          }),
          raw: null
        };
      }
      return {
        snapshot: createUnavailableSnapshot({
          ghAvailable: true,
          branch: branch ?? "",
          reason: err instanceof Error ? err.message : String(err)
        }),
        raw: null
      };
    }

    let parsedRaw: Record<string, any>;
    try {
      parsedRaw = JSON.parse(rawJsonText) as Record<string, any>;
    } catch {
      return {
        snapshot: createUnavailableSnapshot({
          ghAvailable: true,
          branch: branch ?? "",
          reason: "gh pr view 返回内容非合法 JSON"
        }),
        raw: null
      };
    }

    if (
      parsedRaw &&
      typeof parsedRaw === "object" &&
      parsedRaw.reviewThreads === undefined &&
      parsedRaw.unresolvedCommentCount === undefined &&
      Number.isInteger(Number(parsedRaw.number)) &&
      Number(parsedRaw.number) > 0
    ) {
      const threads = await this.fetchReviewThreadsBestEffort(cwd, Number(parsedRaw.number));
      if (threads) {
        parsedRaw.reviewThreads = threads;
      }
    }

    return {
      snapshot: parsePrStatusSnapshot(parsedRaw, { ghAvailable: true, branch }),
      raw: parsedRaw
    };
  }

  private async fetchReviewThreadsBestEffort(
    cwd: string,
    prNumber: number
  ): Promise<RawReviewThread[] | null> {
    try {
      const out = await runExec(
        this.execImpl,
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
        this.timeoutMs
      );
      if (!out.stdout.trim()) return null;
      const parsed = JSON.parse(out.stdout) as Record<string, any>;
      const nodes = parsed?.data?.repository?.pullRequest?.reviewThreads?.nodes;
      return Array.isArray(nodes) ? (nodes as RawReviewThread[]) : null;
    } catch {
      return null;
    }
  }

  /**
   * 获取指定工作区当前分支关联 PR 的实时生命周期快照。
   */
  async getPrStatus(params: {
    cwd: string;
    branch?: string;
    prNumber?: number;
  }): Promise<PrStatusSnapshot> {
    const { snapshot } = await this.fetchRawPr(params);
    return snapshot;
  }

  /**
   * 触发 `/autofix-pr` 诊断与隔离 Worktree 修复计划生成（受轮数与成本熔断约束）。
   */
  async runAutofix(input: PrAutofixInput): Promise<PrAutofixResult> {
    const cwd = validateCwd(input.cwd);
    const { snapshot, raw } = await this.fetchRawPr({
      cwd,
      branch: input.branch,
      prNumber: input.prNumber
    });

    const maxRounds = clampAutofixRounds(input.maxRounds);
    const rawRound = Number(input.currentRound ?? 1);
    const currentRound = Number.isFinite(rawRound) && rawRound >= 1 ? Math.trunc(rawRound) : 1;
    const costBrake = resolveCostBrakeState({
      maxCostUsd: input.maxCostUsd,
      spentUsd: input.spentUsd
    });

    if (!snapshot.hasPr || !snapshot.number) {
      const fallbackBranch = input.branch ? validateBranchName(input.branch) : "";
      return {
        ok: false,
        blocked: true,
        blockReason: snapshot.reason ?? "当前分支未关联 GitHub PR",
        prNumber: 0,
        branch: fallbackBranch,
        url: "",
        isolatedWorktree: true,
        worktreeBranch: fallbackBranch || "autofix/unassigned",
        worktreePath: path.join(cwd, ".equaxis", "worktrees", "autofix-pr"),
        maxRounds,
        currentRound,
        costBrake,
        failedChecks: [],
        unresolvedReviews: [],
        steps: [],
        summary: snapshot.reason ?? "当前分支未关联 GitHub PR，无法规划 /autofix-pr",
        prompt: "",
        generatedAt: new Date().toISOString()
      };
    }

    const prNumber = validatePrNumber(snapshot.number);
    const headBranch = snapshot.headRefName || snapshot.branch || "HEAD";
    const worktreeBranch = buildSafeWorktreeBranch(prNumber, headBranch, input.worktreeBranch);
    let worktreePath =
      typeof input.worktreePath === "string" && input.worktreePath.trim()
        ? path.resolve(input.worktreePath.trim())
        : path.join(cwd, ".equaxis", "worktrees", `autofix-pr-${prNumber}`);

    // 采集失败 CI 日志（按 runId 去重）
    const failedItems = snapshot.checks.filter((c) => c.status === "fail").slice(0, 5);
    const failedChecks: FailedCheckDiagnostic[] = [];
    const fetchedLogs = new Map<string, string>();
    for (const item of failedItems) {
      let logExcerpt = "";
      const runId = validateRunId(item.runId);
      if (runId) {
        if (fetchedLogs.has(runId)) {
          logExcerpt = fetchedLogs.get(runId) ?? "";
        } else {
          try {
            const logRes = await runExec(
              this.execImpl,
              "gh",
              ["run", "view", runId, "--log-failed"],
              cwd,
              this.timeoutMs
            );
            logExcerpt = truncateTailLines(logRes.stdout || logRes.stderr, 80, 4000);
          } catch {
            logExcerpt = "";
          }
          fetchedLogs.set(runId, logExcerpt);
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

    const unresolvedReviews = collectRawReviewsAndComments(raw).slice(0, 20);
    if (unresolvedReviews.length === 0 && snapshot.unresolvedCommentCount > 0) {
      try {
        const apiRes = await runExec(
          this.execImpl,
          "gh",
          ["api", `repos/{owner}/{repo}/pulls/${prNumber}/comments`],
          cwd,
          this.timeoutMs
        );
        if (apiRes.stdout.trim()) {
          const parsedComments = JSON.parse(apiRes.stdout);
          if (Array.isArray(parsedComments)) {
            unresolvedReviews.push(
              ...collectRawReviewsAndComments({ reviewComments: parsedComments }).slice(0, 20)
            );
          }
        }
      } catch {
        // 离线测试或受限仓库忽略
      }
    }

    let blocked = false;
    let blockReason: string | undefined;
    if (costBrake.triggered) {
      blocked = true;
      blockReason =
        costBrake.maxCostUsd <= 0
          ? "触发 Cost Brake 成本熔断：maxCostUsd 预算为 0 USD，禁止继续修复"
          : `触发 Cost Brake 成本熔断：已消耗 $${costBrake.spentUsd.toFixed(4)} 达到上限 $${costBrake.maxCostUsd.toFixed(2)}`;
    } else if (currentRound > maxRounds) {
      blocked = true;
      blockReason = `已达到 /autofix-pr 最大修复轮数上限（第 ${currentRound} 轮 > 上限 ${maxRounds} 轮）`;
    }

    if (!blocked && input.createWorktree && this.createWorktreeImpl) {
      try {
        const wtRes = await this.createWorktreeImpl({
          cwd,
          branch: worktreeBranch,
          prNumber
        });
        if (!wtRes.ok) {
          blocked = true;
          blockReason = wtRes.error || "创建隔离 Worktree 失败（fail-closed）";
        } else if (wtRes.path) {
          worktreePath = wtRes.path;
        }
      } catch (err) {
        blocked = true;
        blockReason = err instanceof Error ? err.message : String(err);
      }
    }

    const steps: PrAutofixStep[] = [
      {
        id: "isolate-worktree",
        kind: "worktree",
        title: "创建或进入隔离 Worktree",
        detail: `强制在独立 Worktree (${worktreePath}) 与分支 ${worktreeBranch} 中隔离修复，主工作区保持只读。`
      },
      {
        id: "diagnose-failures",
        kind: "diagnose",
        title: "分析失败 CI 日志与审阅意见",
        detail:
          failedChecks.length > 0 || unresolvedReviews.length > 0
            ? `已采集 ${failedChecks.length} 项失败检查（${failedChecks.map((c) => c.name).join("、") || "无"}）与 ${unresolvedReviews.length} 条未解决评审意见。`
            : `当前无显式失败日志（CI: ${snapshot.ciStatus}，未解决评论: ${snapshot.unresolvedCommentCount}），执行全面一致性核查。`
      },
      {
        id: "bounded-fix-loop",
        kind: "fix",
        title: `受控修复循环（第 ${Math.min(currentRound, maxRounds)}/${maxRounds} 轮）`,
        detail: `受 maxRounds=${maxRounds} 与 Cost Brake ($${costBrake.maxCostUsd.toFixed(2)} USD) 双重约束，仅进行最小范围修复。`
      },
      {
        id: "local-verify",
        kind: "verify",
        title: "执行本地门禁验证",
        detail: "在隔离 Worktree 内执行类型检查、架构边界检查与单元测试，禁止放松断言。"
      },
      {
        id: "push-and-recheck",
        kind: "push",
        title: "推送提交并复检 PR 门禁",
        detail: "校验通过后推送并复检 CI、必需审查与 Equaxis 门禁状态（Auto-Merge 默认保持关闭）。"
      }
    ];

    const contextLines: string[] = [];
    for (const check of failedChecks) {
      contextLines.push(`- [CI 失败] ${check.name}${check.conclusion ? ` (${check.conclusion})` : ""}`);
      if (check.logExcerpt) {
        contextLines.push(`\`\`\`\n${check.logExcerpt}\n\`\`\``);
      }
    }
    for (const rev of unresolvedReviews) {
      const loc = rev.path ? ` (${rev.path}${rev.line ? `:${rev.line}` : ""})` : "";
      contextLines.push(`- [Review @${rev.author}]${loc}: ${rev.body}`);
    }

    const prompt = [
      `/autofix-pr PR #${prNumber}（${snapshot.title || headBranch}）`,
      `请在隔离 Worktree（${worktreePath}，分支 ${worktreeBranch}）中执行定位与修复，严禁直接修改主工作区。`,
      `约束参数：第 ${currentRound}/${maxRounds} 轮；Cost Brake 上限 $${costBrake.maxCostUsd.toFixed(2)} USD（已花费 $${costBrake.spentUsd.toFixed(4)}）。`,
      contextLines.length > 0
        ? `\n待处理问题列表：\n${contextLines.join("\n")}`
        : "\n当前无具体失败日志，请校验当前分支与 PR 门禁状态。"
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

  /**
   * 受控 Auto-Merge：仅当四重门禁（CI 全绿、必需审查通过且无未解决评论、Equaxis 门禁、用户显式开启且无冲突）
   * 全部通过时才执行 `gh pr merge`；任意条件不满足时拦截并返回明确原因。
   */
  async autoMerge(input: PrAutoMergeInput): Promise<PrAutoMergeResult> {
    const cwd = validateCwd(input.cwd);
    const mergeMethod = validateMergeMethod(input.mergeMethod);
    const { snapshot } = await this.fetchRawPr({
      cwd,
      branch: input.branch,
      prNumber: input.prNumber
    });

    const equaxisGatePassed =
      typeof input.equaxisGatePassed === "boolean"
        ? input.equaxisGatePassed
        : this.resolveEquaxisGateImpl
          ? await this.resolveEquaxisGateImpl(cwd).catch(() => false)
          : false;

    const evaluated = evaluateAutoMergeGate({
      pr: snapshot,
      equaxisGatePassed,
      userAutoMergeEnabled: input.userAutoMergeEnabled === true
    });

    if (!evaluated.allowed || !snapshot.number) {
      return {
        ok: false,
        merged: false,
        allowed: false,
        prNumber: snapshot.number,
        mergeMethod,
        reasons: evaluated.reasons,
        gate: evaluated.gate,
        pr: snapshot
      };
    }

    const prNumber = validatePrNumber(snapshot.number);
    const commandArgs = ["pr", "merge", String(prNumber), `--${mergeMethod}`];
    if (input.deleteBranch) {
      commandArgs.push("--delete-branch");
    }

    if (input.dryRun) {
      return {
        ok: true,
        merged: false,
        allowed: true,
        prNumber,
        mergeMethod,
        reasons: [],
        gate: evaluated.gate,
        pr: snapshot,
        commandArgs
      };
    }

    try {
      const mergeRes = await runExec(this.execImpl, "gh", commandArgs, cwd, this.timeoutMs);
      const output = (mergeRes.stdout || mergeRes.stderr).trim();
      return {
        ok: true,
        merged: true,
        allowed: true,
        prNumber,
        mergeMethod,
        reasons: [],
        gate: evaluated.gate,
        pr: snapshot,
        commandArgs,
        ...(output ? { output } : {})
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        merged: false,
        allowed: true,
        prNumber,
        mergeMethod,
        reasons: [`执行 gh pr merge 失败: ${errMsg}`],
        gate: evaluated.gate,
        pr: snapshot,
        commandArgs
      };
    }
  }
}
