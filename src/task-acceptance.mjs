import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertPathInsideProjectOrRuntime } from "#protocol/equaxis-paths";
import { assertSafePathSegments } from "#protocol/path-safety";
import { containsSecretInValue } from "#protocol/secrets";
import { redactWorkspaceText } from "#protocol/workspace-events";
import { testResult, testScope } from "./repair-context.mjs";

// These fields describe an intent. Only an observed terminal result may add
// verification data. Nothing here schedules, replays or executes a command.
const fields = ["criteria", "verify", "cwd", "files", "ruledOut", "blocker"];
const statusNames = { untested: "待验证", passed: "测试通过", failed: "测试失败", inconclusive: "证据不足", stale: "证据已失效" };
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const single = (value, max) => redactWorkspaceText(value, max, { singleLine: true });
const MAX_RULED_OUT = 12;

function exact(value, max) {
  if (
    typeof value !== "string" ||
    single(value, max) !== value.trim() ||
    /[\r\n\t]/.test(value) ||
    containsSecretInValue(value)
  ) {
    throw new Error("Use a short single-line verification command or path without secrets.");
  }
  return value.trim();
}

function projectFile(value) {
  const file = exact(value, 320);
  const parts = assertSafePathSegments(file, { allowAbsolute: false, rejectTraversal: true });
  if (!parts.length) throw new Error("Provide a project-relative file.");
  return parts.join("/");
}

function optionalProjectSubdir(value) {
  if (value === undefined || value === null || value === "") return "";
  const dir = exact(value, 240);
  if (!dir || dir === ".") return "";
  const parts = assertSafePathSegments(dir, { allowAbsolute: false, rejectTraversal: true });
  return parts.join("/");
}

export function hasVerificationGate(a) {
  return Boolean(a && typeof a.verify === "string" && a.verify.trim());
}

function definition(input) {
  if (!Array.isArray(input.files ?? []) || input.files?.length > 24) throw new Error("Expected up to 24 files.");
  if (!Array.isArray(input.ruledOut ?? []) || input.ruledOut?.length > MAX_RULED_OUT) {
    throw new Error(`Expected up to ${MAX_RULED_OUT} ruled-out hypotheses.`);
  }
  if (containsSecretInValue([input.criteria, input.blocker, input.ruledOut])) {
    throw new Error("Omit secrets from task notes.");
  }
  const cwd = optionalProjectSubdir(input.cwd);
  const files = [...new Set((input.files ?? []).map(projectFile))].sort();
  const verify = exact(input.verify ?? "", 512);
  if (verify && files.length === 0) {
    throw new Error('Task verification command ("verify") also requires project-relative "files"; provide "files" or omit "verify".');
  }
  return {
    criteria: single(input.criteria, 320),
    files,
    verify,
    ...(cwd ? { cwd } : {}),
    ruledOut: [...new Set((input.ruledOut ?? []).map((s) => single(s, 160)).filter(Boolean))].slice(-MAX_RULED_OUT),
    blocker: single(input.blocker, 240)
  };
}

const scope = (a, title) => hash([title, a.criteria, a.verify, a.cwd ?? "", a.files]);

function parseLeadingCdCommand(command) {
  if (typeof command !== "string") return null;
  const scoped = testScope(command);
  const match = /^cd\s+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;&|]+))\s*&&\s*(.+)$/i.exec(scoped);
  if (!match) return null;
  const rawDir = (match[1] ?? match[2] ?? match[3] ?? "").trim();
  const rest = (match[4] ?? "").trim();
  if (!rawDir || !rest) return null;
  return { rawDir, rest };
}

// 允许无害目录前缀（cd . &&）或匹配声明的 monorepo 子目录 cwd；拒绝未声明的跨目录 cd 或复合 && 串联
function localCommand(command, declaredCwd = "", baseRelCwd = "") {
  if (typeof command !== "string") return false;
  const scoped = testScope(command);
  const cdParsed = parseLeadingCdCommand(scoped);
  if (cdParsed) {
    if (cdParsed.rest.includes("&&") || /^cd\s/i.test(cdParsed.rest)) return false;
    const rawPosix = cdParsed.rawDir.replaceAll("\\", "/");
    if (path.posix.isAbsolute(rawPosix) || /^[A-Za-z]:/.test(rawPosix)) return false;
    const joined = baseRelCwd ? path.posix.join(baseRelCwd, rawPosix) : rawPosix;
    const normalized = path.posix.normalize(joined).replace(/\/+$/, "");
    if (normalized === ".." || normalized.startsWith("../")) return false;
    const effectiveDir = normalized === "." ? "" : normalized;
    return effectiveDir === (declaredCwd ?? "");
  }
  return !/^cd\s/i.test(scoped) && !scoped.includes("&&");
}

function mergeRuledOut(previousList, incomingList) {
  if (incomingList === undefined) return previousList ?? [];
  if (!Array.isArray(incomingList)) return incomingList;
  // 显式传空数组 [] 表示主动清空；非空数组则与既有条目去重追加合并，避免丢失先前排除结论
  if (incomingList.length === 0) return [];
  const merged = [...(Array.isArray(previousList) ? previousList : []), ...incomingList];
  const dedup = [...new Set(merged.map((s) => single(s, 160)).filter(Boolean))];
  return dedup.slice(-MAX_RULED_OUT);
}

export function patchAcceptance(previous, input, oldTitle) {
  if (!previous && !fields.some((k) => input[k] !== undefined)) return undefined;
  const merged = Object.fromEntries(
    fields.map((k) => {
      if (k === "ruledOut") return [k, mergeRuledOut(previous?.ruledOut, input.ruledOut)];
      return [k, input[k] !== undefined ? input[k] : previous?.[k]];
    })
  );
  const next = definition(merged);
  const same = previous && scope(previous, oldTitle) === scope(next, single(input.title ?? oldTitle, 256));
  const result = !hasVerificationGate(next)
    ? { status: "untested" }
    : same
      ? previous.result
      : {
          status: !previous || previous.result.status === "untested" ? "untested" : "stale"
        };
  return { ...next, result };
}

function salvageAcceptanceDefinition(raw) {
  try {
    return definition(raw ?? {});
  } catch {
    // catch-ok: 定义字段部分损坏时逐项抢救，避免清空 verify/files/criteria 导致验收门禁被绕过
  }
  const safeFiles = [];
  if (Array.isArray(raw?.files)) {
    for (const entry of raw.files) {
      try {
        const f = projectFile(entry);
        if (!safeFiles.includes(f)) safeFiles.push(f);
        if (safeFiles.length >= 24) break;
      } catch {
        // catch-ok: 跳过单条非法路径，保留其余合法关联文件
      }
    }
  }
  safeFiles.sort();
  let safeVerify = "";
  if (typeof raw?.verify === "string" && raw.verify.trim()) {
    try {
      safeVerify = exact(raw.verify, 512);
    } catch {
      // catch-ok: 退化为单行脱敏文本，仍保留 verify 门禁不丢失
      safeVerify = single(raw.verify, 512);
    }
  }
  let safeCwd = "";
  if (typeof raw?.cwd === "string" && raw.cwd.trim()) {
    try {
      safeCwd = optionalProjectSubdir(raw.cwd);
    } catch {
      // catch-ok: 丢弃非法 cwd，保留其余门禁字段
    }
  }
  const safeCriteria = typeof raw?.criteria === "string" ? single(raw.criteria, 320) : "";
  const safeBlocker = typeof raw?.blocker === "string" ? single(raw.blocker, 240) : "";
  const safeRuledOut = Array.isArray(raw?.ruledOut)
    ? [...new Set(raw.ruledOut.map((s) => single(s, 160)).filter(Boolean))].slice(-MAX_RULED_OUT)
    : [];
  return {
    criteria: safeCriteria,
    files: safeFiles,
    verify: safeVerify,
    ...(safeCwd ? { cwd: safeCwd } : {}),
    ruledOut: safeRuledOut,
    blocker: safeBlocker
  };
}

// Snapshots can come from an older session, a fork or a partially written
// project file. Invalid records are kept pending instead of breaking the UI.
export function readAcceptanceItems(items) {
  return items.map((item) => {
    const a = item.acceptance;
    if (!a) return item;
    try {
      const saved = a.result;
      const status = Object.hasOwn(statusNames, saved?.status) ? saved.status : "untested";
      const result = { status };
      if (saved?.toolCallId) result.toolCallId = exact(saved.toolCallId, 160);
      if (Number.isSafeInteger(saved?.exitCode)) result.exitCode = saved.exitCode;
      if (Array.isArray(saved?.failedTests)) {
        result.failedTests = saved.failedTests.map((t) => single(t, 160)).filter(Boolean).slice(0, 10);
      }
      if (typeof saved?.failureDigest === "string" && saved.failureDigest.trim()) {
        result.failureDigest = redactWorkspaceText(saved.failureDigest, 400);
      }
      if (typeof saved?.logPath === "string" && saved.logPath.trim()) {
        result.logPath = single(saved.logPath, 320);
      }
      if (status === "passed") {
        if (
          !result.toolCallId ||
          !Array.isArray(saved.stamps) ||
          saved.stamps.length !== a.files?.length ||
          saved.stamps.some((s) => typeof s !== "string" || !/^[0-9a-f]{64}$/.test(s))
        ) {
          throw new Error("Incomplete test receipt.");
        }
        result.scope = saved.scope;
        result.stamps = saved.stamps;
      }
      if (status === "stale" && Array.isArray(saved.changed)) {
        result.changed = saved.changed.slice(0, 24).map(projectFile);
      }
      return { ...item, acceptance: { ...definition(a), result } };
    } catch {
      return { ...item, acceptance: { ...salvageAcceptanceDefinition(a), result: { status: "inconclusive" } } };
    }
  });
}

/**
 * 基于真实文件内容 SHA-256 计算文件指纹（逐段 lstat 拒绝 symlink 逃逸），
 * 替代脆弱的 ctimeNs，彻底避免杀软扫描/touch/备份导致的无内容变动误报 stale。
 */
function stamp(root, relative) {
  try {
    let p = root;
    let stat;
    for (const name of projectFile(relative).split("/")) {
      p = path.join(p, name);
      stat = fs.lstatSync(p, { bigint: true });
      if (stat.isSymbolicLink()) return null;
    }
    if (!stat?.isFile()) return null;
    const h = createHash("sha256");
    h.update(fs.readFileSync(p));
    return h.digest("hex");
  } catch {
    return null;
  }
}

/**
 * 刷新任务图验收状态，并执行多跳 DAG 级联暂停：
 * 若前置 A 变 stale/重开，则直接或间接依赖 A 的活跃任务（B -> C）均暂停为 blocked。
 */
export function refreshAcceptance(graph, root) {
  const reopened = new Set();
  let dirty = false;
  const items = graph.items.map((item) => {
    const a = item.acceptance;
    if (!a) return item;
    let next = a;
    const result = a.result;
    if (result?.status === "passed") {
      const files = Array.isArray(a.files) && a.files.length <= 24 ? a.files : [];
      const changed = files.filter((file, i) => !result.stamps?.[i] || stamp(root, file) !== result.stamps[i]);
      if (!files.length || !a.verify || !localCommand(a.verify, a.cwd ?? "") || changed.length || result.scope !== scope(a, item.title)) {
        next = { ...a, result: { status: "stale", changed } };
        dirty = true;
      }
    }
    if (((hasVerificationGate(next) && next.result?.status !== "passed") || next.blocker) && item.status === "completed") {
      reopened.add(item.id);
      dirty = true;
      return { ...item, acceptance: next, status: "pending" };
    }
    return next === a ? item : { ...item, acceptance: next };
  });
  if (!dirty) return graph;

  // 多跳传播：沿着 blockedBy 向上游传递暂停信号
  const affected = new Set(reopened);
  let grew = true;
  while (grew) {
    grew = false;
    for (const item of items) {
      if (!affected.has(item.id) && item.blockedBy?.some((id) => affected.has(id))) {
        affected.add(item.id);
        grew = true;
      }
    }
  }

  return {
    ...graph,
    items: items.map((item) =>
      item.status === "in_progress" && item.blockedBy?.some((id) => affected.has(id))
        ? { ...item, status: "blocked" }
        : item
    )
  };
}

function terminalInfo(event, root) {
  if (!["bash", "powershell"].includes(event?.toolName) || typeof event?.input?.command !== "string") {
    return { cmd: "", relCwd: "", valid: false };
  }
  const cmd = event.input.command.trim();
  if (!cmd) return { cmd: "", relCwd: "", valid: false };
  const resolvedRoot = path.resolve(root);
  if (event?.input?.cwd !== undefined) {
    if (typeof event.input.cwd !== "string") return { cmd: "", relCwd: "", valid: false };
    const absCwd = path.resolve(resolvedRoot, event.input.cwd);
    const rel = path.relative(resolvedRoot, absCwd).replaceAll("\\", "/");
    if (rel.startsWith("..") || path.isAbsolute(rel)) return { cmd: "", relCwd: "", valid: false };
    return { cmd, relCwd: rel === "." ? "" : rel, valid: true };
  }
  return { cmd, relCwd: "", valid: true };
}

function readSpilledOutputSafe(root, spilledPath) {
  if (typeof spilledPath !== "string" || !spilledPath.trim()) return null;
  try {
    const { absPath } = assertPathInsideProjectOrRuntime(spilledPath, root, { baseDirForRelative: root });
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) return null;
    return fs.readFileSync(absPath, "utf8");
  } catch {
    return null;
  }
}

export function beginTaskTest(graph, root, event) {
  const { cmd, relCwd, valid } = terminalInfo(event, root);
  if (!valid || !cmd || !event.toolCallId) return;
  const cdParsed = parseLeadingCdCommand(cmd);
  let effectiveRelCwd = relCwd;
  let innerCmd = cmd;
  if (cdParsed) {
    const resolvedRoot = path.resolve(root);
    const baseAbs = path.resolve(resolvedRoot, relCwd || ".");
    const targetAbs = path.resolve(baseAbs, cdParsed.rawDir);
    const rel = path.relative(resolvedRoot, targetAbs).replaceAll("\\", "/");
    if (rel.startsWith("..") || path.isAbsolute(rel)) return;
    effectiveRelCwd = rel === "." ? "" : rel;
    innerCmd = cdParsed.rest;
  }
  const cmdScope = testScope(cmd);
  const innerScope = testScope(innerCmd);
  const tracked = new Map();
  for (const item of graph.items) {
    const a = item.acceptance;
    if (item.status === "cancelled" || !a?.verify || !a.files?.length || a.files.length > 24) continue;
    const expectedCwd = a.cwd ?? "";
    if (expectedCwd !== effectiveRelCwd) continue;
    const verifyScope = testScope(a.verify);
    const matched =
      a.verify === cmd ||
      verifyScope === cmdScope ||
      (cdParsed && (a.verify === innerCmd || verifyScope === innerScope));
    if (!matched) continue;
    tracked.set(item.id, {
      scope: scope(a, item.title),
      declaredCwd: expectedCwd,
      stamps: a.files.map((file) => stamp(root, file))
    });
  }
  if (tracked.size) {
    return { cmd, relCwd, tool: event.toolName, id: event.toolCallId, root, sessionId: graph.sessionId, tracked };
  }
}

function extractFailureDigest(rawText) {
  const lines = String(rawText ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /(?:FAIL|AssertionError|TypeError|SyntaxError|error TS\d+|error\[E\d+\]|^✖|^--- FAIL|Command exited with code)/i.test(l));
  if (lines.length === 0) return "";
  return redactWorkspaceText(lines.slice(0, 6).join(" | "), 400);
}

export function finishTaskTest(graph, root, event, ticket) {
  const info = terminalInfo(event, root);
  if (
    !ticket ||
    ticket.root !== root ||
    ticket.sessionId !== graph.sessionId ||
    ticket.tool !== event.toolName ||
    ticket.id !== event.toolCallId ||
    ticket.cmd !== info.cmd ||
    (ticket.relCwd ?? "") !== info.relCwd
  ) {
    return graph;
  }

  const receipt = event.details?.equaxisExecution;
  const error =
    event.isError !== false ||
    receipt?.blockedBySandbox ||
    (receipt?.exitCode !== undefined && receipt.exitCode !== 0);
  const exitCode = Number.isSafeInteger(receipt?.exitCode) ? receipt.exitCode : error ? 1 : 0;

  // 解耦大输出溢写死锁：优先采用溢写前由完整原文算出的 equaxisTestVerdict，其次直读磁盘溢写原文，最后回退事件正文
  const preVerdict = event.details?.equaxisTestVerdict;
  const spilledPath = typeof event.details?.spilledOutputPath === "string" ? event.details.spilledOutputPath : "";
  let parsedTest = null;
  let failureDigest = "";

  if (preVerdict && typeof preVerdict === "object" && Array.isArray(preVerdict.keys)) {
    parsedTest = {
      failed: Boolean(preVerdict.failed),
      incomplete: Boolean(preVerdict.incomplete),
      names: Array.isArray(preVerdict.names) ? preVerdict.names : []
    };
    failureDigest = typeof preVerdict.failureDigest === "string" ? redactWorkspaceText(preVerdict.failureDigest, 400) : "";
  } else {
    const spilledFull = event.details?.contextHygieneSpilled ? readSpilledOutputSafe(root, spilledPath) : null;
    const text = spilledFull ?? (event.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
    parsedTest = testResult(ticket.cmd, text, error, event.toolName);
    if (parsedTest?.failed || error) failureDigest = extractFailureDigest(text);
  }

  // 仅当既没有 preVerdict 也未能读回完整溢写原文、或底层本身发生硬截断时才判定因截断证据不足
  const unresolvedSpill = Boolean(event.details?.contextHygieneSpilled && !preVerdict && !readSpilledOutputSafe(root, spilledPath));

  let updated = false;
  const items = graph.items.map((item) => {
    const t = ticket.tracked.get(item.id);
    const a = item.acceptance;
    if (!t || !a || item.status === "cancelled" || t.scope !== scope(a, item.title)) return item;
    const isCommandLocal = localCommand(ticket.cmd, t.declaredCwd ?? "", ticket.relCwd ?? "");
    const status =
      !parsedTest ||
      parsedTest.incomplete ||
      !isCommandLocal ||
      event.details?.truncation?.truncated ||
      unresolvedSpill
        ? "inconclusive"
        : parsedTest.failed || error
          ? "failed"
          : "passed";
    updated = true;
    const failedTests = status === "failed" && Array.isArray(parsedTest?.names) ? parsedTest.names.slice(0, 10) : [];
    const result = {
      status,
      toolCallId: single(ticket.id, 160),
      scope: t.scope,
      exitCode,
      ...(status === "passed" ? { stamps: t.stamps } : {}),
      ...(failedTests.length > 0 ? { failedTests } : {}),
      ...(status !== "passed" && failureDigest ? { failureDigest } : {}),
      ...(spilledPath ? { logPath: single(spilledPath, 320) } : {})
    };
    return { ...item, acceptance: { ...a, result } };
  });
  return updated ? refreshAcceptance({ ...graph, items }, root) : graph;
}

export function acceptanceLines(a) {
  if (!a) return [];
  const gated = hasVerificationGate(a);
  const status = a.result?.status;
  return [
    gated
      ? [statusNames[status] ?? "待验证", a.criteria].filter(Boolean).join(" · ")
      : (a.criteria || ""),
    gated && a.result?.changed?.length ? "需复查 " + a.result.changed.join(", ") : "",
    gated && status === "failed" && a.result?.failedTests?.length ? "失败用例 " + a.result.failedTests.slice(0, 5).join(", ") : "",
    gated && status !== "passed" && a.result?.failureDigest ? "失败摘要 " + a.result.failureDigest : "",
    a.blocker ? "阻塞 " + a.blocker : "",
    a.verify ? "验证命令 " + (a.cwd ? `[cwd=${a.cwd}] ` : "") + a.verify : "",
    a.files?.length ? "关联文件 " + a.files.join(", ") : "",
    a.ruledOut?.length ? "已排除 " + a.ruledOut.join(" · ") : ""
  ].filter(Boolean);
}

// Public task interfaces have a bounded human-readable evidence field.
// Do not expose fingerprints or internal terminal receipts to clients.
export function projectTaskGraph(graph) {
  return {
    ...graph,
    items: graph.items.map((item) => {
      const { acceptance, ...plain } = item;
      if (!acceptance) return plain;
      const lines = acceptanceLines(acceptance);
      if (item.evidence) lines.push("备注 " + item.evidence);
      return { ...plain, evidence: redactWorkspaceText(lines.join("\n"), 1024) };
    })
  };
}
