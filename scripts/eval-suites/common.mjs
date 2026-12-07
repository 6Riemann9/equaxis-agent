import { performance } from "node:perf_hooks";

/**
 * 构建单条评估检查结果。
 */
export function makeCheck(id, ok, detail) {
  return { id, ok: Boolean(ok), detail: String(detail) };
}

/**
 * 断言同步函数抛出异常并返回异常信息。
 */
export function expectsThrows(fn) {
  try {
    fn();
    return { threw: false, message: "" };
  } catch (err) {
    return { threw: true, message: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 动态拼接合成敏感凭证测试样本，避免静态扫描器将测试数据误判为真实密钥。
 */
export function buildSyntheticSecrets() {
  const awsKey = ["AKIA", "9X8C", "7V6B", "5N4M", "3K2J"].join("");
  const githubPat = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_");
  const bearerToken = ["Bea", "rer ", "eq_eval_tok_", "0123456789abcdef0123456789abcdef"].join("");
  const jwtHeader = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const jwtPayload = Buffer.from(JSON.stringify({ sub: "eval-bench", scope: "offline" })).toString("base64url");
  const jwtToken = [jwtHeader, jwtPayload, "sig9876543210fedcba9876543210abcdef"].join(".");
  return { awsKey, githubPat, bearerToken, jwtToken };
}

/**
 * 计算标准化的定量混淆矩阵与准确率指标，供 eval-baseline.json 回归校验使用。
 */
export function computeBinaryStats({ tp = 0, fp = 0, fn = 0, tn = 0, caseCount, passed, failed }) {
  const precision = tp + fp > 0 ? Number((tp / (tp + fp)).toFixed(4)) : 1;
  const recall = tp + fn > 0 ? Number((tp / (tp + fn)).toFixed(4)) : 1;
  const derivedTotal = caseCount ?? tp + fp + fn + tn;
  const derivedFailed = failed ?? fp + fn;
  const derivedPassed = passed ?? Math.max(0, derivedTotal - derivedFailed);
  return {
    caseCount: derivedTotal,
    passed: derivedPassed,
    failed: derivedFailed,
    FP: fp,
    FN: fn,
    precision,
    recall
  };
}

/**
 * 统一执行单个评估套件并封装耗时、检查计数与定量 stats。
 */
export async function runSuite(name, fn) {
  const start = performance.now();
  try {
    const result = await fn();
    const checks = Array.isArray(result.checks) ? result.checks : [];
    const passedChecks = checks.filter((item) => item.ok).length;
    const totalChecks = checks.length;
    const failedChecks = totalChecks - passedChecks;
    const stats =
      result.stats ??
      computeBinaryStats({
        tp: passedChecks,
        fp: 0,
        fn: failedChecks,
        tn: 0,
        caseCount: totalChecks,
        passed: passedChecks,
        failed: failedChecks
      });
    return {
      name,
      ok: totalChecks > 0 && passedChecks === totalChecks,
      durationMs: Number((performance.now() - start).toFixed(2)),
      totalChecks,
      passedChecks,
      stats,
      metrics: result.metrics ?? {},
      checks
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      name,
      ok: false,
      durationMs: Number((performance.now() - start).toFixed(2)),
      totalChecks: 1,
      passedChecks: 0,
      stats: computeBinaryStats({ tp: 0, fp: 0, fn: 1, tn: 0, caseCount: 1, passed: 0, failed: 1 }),
      metrics: {},
      checks: [makeCheck(`${name}-runtime`, false, `Unhandled error: ${message}`)]
    };
  }
}
