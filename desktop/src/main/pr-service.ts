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
  evaluateAutoMergeGate,
  isGhAuthError,
  isGhMissingError,
  isNoPrError,
  normalizeExecOutput,
  parsePrStatusSnapshot,
  resolveCostBrakeState,
  truncateTailLines,
  validateBranchName,
  validateMergeMethod,
  validatePrNumber,
  validateRunId,
  type PrFailedCheckDiagnostic
} from "#protocol/pr-core";
import type {
  PrAutoMergeInput,
  PrAutoMergeResult,
  PrAutofixInput,
  PrAutofixResult,
  PrStatusSnapshot
} from "../shared/protocol.js";

const execFileAsync = promisify(execFile);

export {
  DEFAULT_AUTOFIX_MAX_COST_USD,
  DEFAULT_AUTOFIX_MAX_ROUNDS,
  MAX_AUTOFIX_COST_USD,
  MAX_AUTOFIX_ROUNDS,
  MIN_AUTOFIX_ROUNDS,
  clampAutofixRounds,
  evaluateAutoMergeGate,
  parsePrStatusSnapshot,
  validateBranchName,
  validatePrNumber
};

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

/**
 * 桌面端 GitHub PR 生命周期与受控自动修复/合并服务（复用 `#protocol/pr-core` 纯核心）。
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
          snapshot: createUnavailablePrSnapshot({
            ghAvailable: false,
            branch: branch ?? "",
            reason: "未检测到 GitHub CLI (gh)"
          }),
          raw: null
        };
      }
      if (isGhAuthError(err)) {
        return {
          snapshot: createUnavailablePrSnapshot({
            ghAvailable: true,
            branch: branch ?? "",
            reason: "GitHub CLI 尚未认证，请先执行 gh auth login"
          }),
          raw: null
        };
      }
      if (isNoPrError(err)) {
        return {
          snapshot: createUnavailablePrSnapshot({
            ghAvailable: true,
            branch: branch ?? "",
            reason: "当前分支未关联 GitHub PR"
          }),
          raw: null
        };
      }
      return {
        snapshot: createUnavailablePrSnapshot({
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
        snapshot: createUnavailablePrSnapshot({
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
  ): Promise<Array<Record<string, unknown>> | null> {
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
      return Array.isArray(nodes) ? nodes : null;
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
    const failedChecks: PrFailedCheckDiagnostic[] = [];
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
        // catch-ok: 离线测试或受限仓库时静默忽略附加 REST 评论抓取
      }
    }

    let blocked = false;
    let blockReason: string | undefined;
    if (!costBrake.triggered && currentRound <= maxRounds && input.createWorktree && this.createWorktreeImpl) {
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

    return buildAutofixPlanPayload({
      snapshot,
      worktreeBranch,
      worktreePath,
      maxRounds,
      currentRound,
      costBrake,
      failedChecks,
      unresolvedReviews,
      blocked,
      blockReason
    });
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
