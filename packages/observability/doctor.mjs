import fs from "node:fs";
import path from "node:path";
import { createHealthCheckResult } from "#protocol/telemetry";

/**
 * Doctor 健康探针注册表：反转依赖，由各模块向其注册自检探针，不再反向硬编码导入全仓模块。
 */
export function createDoctorRegistry() {
  const probes = new Map();

  function register(id, name, checkFn, category = "runtime") {
    const cleanId = String(id ?? "").trim();
    const cleanName = String(name ?? cleanId).trim();
    if (!cleanId) throw new Error("Doctor probe id is required");
    if (typeof checkFn !== "function") throw new Error("Doctor checkFn must be a function");
    probes.set(cleanId, { id: cleanId, name: cleanName || cleanId, checkFn, category });
    return cleanId;
  }

  function unregister(id) {
    return probes.delete(String(id ?? "").trim());
  }

  function list() {
    return [...probes.values()].map(({ id, name, category }) => ({ id, name, category }));
  }

  function normalizeOutcome(probe, raw) {
    if (raw && typeof raw === "object") {
      const ok = Boolean(raw.ok ?? raw.status);
      return createHealthCheckResult({
        id: probe.id,
        name: raw.name ?? probe.name,
        warning: raw.warning === true,
        ok,
        detail: raw.detail ?? (ok ? "ok" : "failed"),
        category: raw.category ?? probe.category
      });
    }
    const ok = Boolean(raw);
    return createHealthCheckResult({
      id: probe.id,
      name: probe.name,
      ok,
      detail: ok ? "ok" : "failed",
      category: probe.category
    });
  }

  function runAll(ctx = {}) {
    const checks = [];
    for (const probe of probes.values()) {
      try {
        const result = probe.checkFn(ctx);
        if (result && typeof result.then === "function") {
          if (typeof result.catch === "function") {
            result.catch(() => {
              // catch-ok: 同步 runAll 不消费异步探针结果，挂载兜底 catch 防止 unhandledRejection
            });
          }
          checks.push(
            createHealthCheckResult({
              id: probe.id,
              name: probe.name,
              ok: false,
              detail: "async probe requires runAllAsync(ctx)",
              category: probe.category
            })
          );
          continue;
        }
        checks.push(normalizeOutcome(probe, result));
      } catch (err) {
        checks.push(
          createHealthCheckResult({
            id: probe.id,
            name: probe.name,
            ok: false,
            detail: err instanceof Error ? err.message : String(err),
            category: probe.category
          })
        );
      }
    }
    return {
      ok: checks.every((c) => c.ok),
      projectRoot: path.resolve(ctx.projectRoot ?? process.cwd()),
      runtimeRoot: path.resolve(ctx.runtimeRoot ?? ctx.projectRoot ?? process.cwd()),
      cwd: path.resolve(ctx.cwd ?? ctx.projectRoot ?? process.cwd()),
      checks
    };
  }

  async function runAllAsync(ctx = {}) {
    const checks = [];
    for (const probe of probes.values()) {
      try {
        const result = await probe.checkFn(ctx);
        checks.push(normalizeOutcome(probe, result));
      } catch (err) {
        checks.push(
          createHealthCheckResult({
            id: probe.id,
            name: probe.name,
            ok: false,
            detail: err instanceof Error ? err.message : String(err),
            category: probe.category
          })
        );
      }
    }
    return {
      ok: checks.every((c) => c.ok),
      projectRoot: path.resolve(ctx.projectRoot ?? process.cwd()),
      runtimeRoot: path.resolve(ctx.runtimeRoot ?? ctx.projectRoot ?? process.cwd()),
      cwd: path.resolve(ctx.cwd ?? ctx.projectRoot ?? process.cwd()),
      checks
    };
  }

  return {
    register,
    unregister,
    list,
    runAll,
    runAllAsync
  };
}

/**
 * 返回最基础的纯运行时健康探针集合（仅检查 Node 版本与工作区可读性）。
 */
export function createBasicRuntimeChecks() {
  return [
    {
      id: "node-version",
      name: "Node.js",
      category: "runtime",
      checkFn(ctx = {}) {
        const ver = String(ctx.nodeVersion ?? process.versions.node);
        const [major, minor] = ver.split(".").map(Number);
        const ok = major > 22 || (major === 22 && minor >= 19);
        return {
          ok,
          detail: ok ? `v${ver}` : `v${ver}; requires >=22.19.0`
        };
      }
    },
    {
      id: "workspace-readable",
      name: "Workspace access",
      category: "runtime",
      checkFn(ctx = {}) {
        const target = path.resolve(ctx.cwd ?? ctx.projectRoot ?? process.cwd());
        try {
          fs.accessSync(target, fs.constants.R_OK);
          return { ok: true, detail: target };
        } catch (err) {
          return {
            ok: false,
            detail: err instanceof Error ? err.message : String(err)
          };
        }
      }
    }
  ];
}

/**
 * 格式化 Doctor 自检报告，兼容原有可读输出形态。
 */
export function formatDoctorReport(report) {
  const runtimeRoot = report.runtimeRoot ?? report.projectRoot ?? process.cwd();
  const lines = ["Equaxis doctor", `Runtime: ${runtimeRoot}`];
  if (report.projectRoot && report.projectRoot !== runtimeRoot) {
    lines.push(`Project: ${report.projectRoot} (data-only; runtime from package)`);
  }
  lines.push(`Workspace: ${report.cwd ?? runtimeRoot}`, "");
  let warnings = 0;
  for (const item of report.checks ?? []) {
    const ok = Boolean(item.ok ?? item.status);
    const status = !ok ? "FAIL" : item.warning ? "WARN" : "PASS";
    if (status === "WARN") warnings++;
    lines.push(`${status}  ${item.name}: ${item.detail}`);
  }
  lines.push("", !report.ok ? "NOT READY" : warnings ? `READY WITH WARNINGS (${warnings})` : "READY");
  return lines.join("\n");
}
