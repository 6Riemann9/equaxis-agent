export const ERROR_CONSOLE_LEVELS = new Set(["error", "pageerror", "exception", "uncaught", "assert", "fatal"]);
export const WARNING_CONSOLE_LEVELS = new Set(["warning", "warn"]);
const RUNTIME_EXCEPTION_RE =
  /\b(uncaught|syntaxerror|referenceerror|typeerror|rangeerror|urierror|evalerror|unhandled\s*promise|runtimeerror)\b/i;

function toArray(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function matchesPattern(text, pattern) {
  if (pattern instanceof RegExp) {
    const flags = pattern.flags.replace(/g/g, "");
    return new RegExp(pattern.source, flags).test(text);
  }
  if (typeof pattern === "string" && pattern.length > 0) {
    return text.includes(pattern);
  }
  return false;
}

function matchesAnyPattern(text, patterns) {
  for (const pat of toArray(patterns)) {
    if (matchesPattern(text, pat)) return true;
  }
  return false;
}

function collectConsoleIssues(inspectResult, opts) {
  const rawLogs = Array.isArray(inspectResult.consoleErrors)
    ? inspectResult.consoleErrors
    : Array.isArray(inspectResult.consoleLogs)
      ? inspectResult.consoleLogs
      : [];
  const includeWarnings = Boolean(opts.includeWarnings);
  const issues = [];

  for (const entry of rawLogs) {
    if (!entry || typeof entry !== "object") continue;
    const rawLevel = String(entry.level ?? entry.type ?? "").trim().toLowerCase();
    const isError = ERROR_CONSOLE_LEVELS.has(rawLevel);
    const isWarning = WARNING_CONSOLE_LEVELS.has(rawLevel);
    if (!isError && !(includeWarnings && isWarning)) continue;

    const rawText = String(entry.text ?? "");
    const text = rawText.trim() || "(empty console error)";
    if (matchesAnyPattern(rawText, opts.ignoreConsolePatterns)) continue;

    const isRuntimeException =
      RUNTIME_EXCEPTION_RE.test(rawText) ||
      Boolean(entry.isUncaught || entry.stack) ||
      rawLevel === "pageerror" ||
      rawLevel === "exception" ||
      rawLevel === "uncaught";

    const loc = typeof entry.url === "string" && entry.url ? ` (${entry.url})` : "";
    issues.push({
      kind: isError ? "console_error" : "console_warning",
      severity: isError ? "error" : "warning",
      message: `${text}${loc}`,
      detail: {
        level: rawLevel,
        text: rawText,
        isRuntimeException,
        ...(typeof entry.url === "string" && entry.url ? { url: entry.url } : {}),
        ...(typeof entry.lineNumber === "number" && Number.isFinite(entry.lineNumber)
          ? { lineNumber: entry.lineNumber }
          : {}),
        ...(typeof entry.columnNumber === "number" && Number.isFinite(entry.columnNumber)
          ? { columnNumber: entry.columnNumber }
          : {}),
        ...(entry.timestamp !== undefined ? { timestamp: entry.timestamp } : {})
      }
    });
  }

  return issues;
}

function collectNetworkIssues(inspectResult, opts) {
  const rawReqs = Array.isArray(inspectResult.failedRequests)
    ? inspectResult.failedRequests
    : Array.isArray(inspectResult.networkRequests)
      ? inspectResult.networkRequests
      : [];
  const issues = [];

  for (const req of rawReqs) {
    if (!req || typeof req !== "object") continue;
    const status = typeof req.status === "number" && Number.isFinite(req.status) ? req.status : null;
    const rawErr = typeof req.errorText === "string" ? req.errorText.trim() : "";
    const isHttpError = status !== null && status >= 400;
    const isNetworkError = rawErr.length > 0 || req.failed === true || req.ok === false;
    if (!isHttpError && !isNetworkError) continue;

    const reqUrl = String(req.url ?? "");
    if (opts.ignoreFavicon === true && /\/favicon\.ico(?:[?#]|$)/i.test(reqUrl)) continue;
    if (matchesAnyPattern(reqUrl, opts.ignoreNetworkUrls)) continue;

    const method = String(req.method ?? "GET").toUpperCase();
    const resourceType = String(req.resourceType ?? "");
    const errorText = rawErr || (req.failed === true || req.ok === false ? "failed" : null);
    const outcome = status !== null ? `HTTP ${status}` : errorText || "network failure";
    const extraErr = status !== null && errorText ? ` (${errorText})` : "";

    issues.push({
      kind: "network_error",
      severity: "error",
      message: `${method} ${reqUrl || "(unknown URL)"} -> ${outcome}${extraErr}`,
      detail: {
        url: reqUrl,
        method,
        resourceType,
        status,
        errorText,
        ...(req.timestamp !== undefined ? { timestamp: req.timestamp } : {})
      }
    });
  }

  return issues;
}

function normalizeSnapshotForDiagnosis(inspectResult) {
  const raw = inspectResult.snapshot && typeof inspectResult.snapshot === "object" ? inspectResult.snapshot : null;
  if (!raw) {
    return {
      url: String(inspectResult.url ?? ""),
      title: String(inspectResult.title ?? ""),
      text: "",
      interactive: [],
      truncated: false
    };
  }
  return {
    url: String(raw.url ?? inspectResult.url ?? ""),
    title: String(raw.title ?? inspectResult.title ?? ""),
    text: typeof raw.text === "string" ? raw.text : String(raw.text ?? ""),
    interactive: Array.isArray(raw.interactive) ? raw.interactive : [],
    truncated: Boolean(raw.truncated)
  };
}

function formatDomAssertionIssue({ rule, message, severity = "error", detail = {} }) {
  return {
    kind: "dom_assertion",
    severity: severity === "warning" ? "warning" : "error",
    message: String(message || `DOM assertion failed: ${rule}`),
    detail: { rule, ...detail }
  };
}

function normalizeCheckCallbackResult(result, { rule, defaultMessage, defaultSeverity = "error" }) {
  if (result === true || result === undefined || result === null) return null;
  if (result === false) {
    return formatDomAssertionIssue({ rule, message: defaultMessage, severity: defaultSeverity });
  }
  if (typeof result === "string") {
    return result.trim()
      ? formatDomAssertionIssue({ rule, message: result.trim(), severity: defaultSeverity })
      : null;
  }
  if (typeof result === "object") {
    const passed = result.ok ?? result.passed ?? result.valid;
    if (passed === true) return null;
    if (passed === false || result.message) {
      return formatDomAssertionIssue({
        rule: String(result.rule ?? result.name ?? rule),
        message: result.message || defaultMessage,
        severity: result.severity ?? defaultSeverity,
        detail: result.detail && typeof result.detail === "object" ? result.detail : {}
      });
    }
  }
  return null;
}

function checkNonEmptyText(snapshot, { rule = "requireNonEmptyText", severity = "error", message } = {}) {
  if (snapshot.text.trim().length > 0) return null;
  return formatDomAssertionIssue({
    rule,
    severity,
    message: message || "DOM snapshot text is empty (possible blank page or failed mount)",
    detail: { textLength: 0 }
  });
}

function checkMinTextLength(snapshot, minLen, { rule = "minTextLength", severity = "error", message } = {}) {
  const threshold = Number(minLen);
  const actual = snapshot.text.trim().length;
  if (!Number.isFinite(threshold) || threshold <= 0 || actual >= threshold) return null;
  return formatDomAssertionIssue({
    rule,
    severity,
    message: message || `DOM snapshot text length (${actual}) is below minimum (${threshold})`,
    detail: { actual, expectedMin: threshold }
  });
}

function checkMinInteractive(
  snapshot,
  minCount,
  { rule = "minInteractiveElements", severity = "error", message } = {}
) {
  const threshold = Number(minCount);
  const actual = snapshot.interactive.length;
  if (!Number.isFinite(threshold) || threshold <= 0 || actual >= threshold) return null;
  return formatDomAssertionIssue({
    rule,
    severity,
    message: message || `Interactive element count (${actual}) is below required minimum (${threshold})`,
    detail: { actual, expectedMin: threshold }
  });
}

function checkRequiredText(snapshot, patterns, { rule = "requiredText", severity = "error", message } = {}) {
  const issues = [];
  for (const pat of toArray(patterns)) {
    if (!matchesPattern(snapshot.text, pat)) {
      issues.push(
        formatDomAssertionIssue({
          rule,
          severity,
          message: message || `DOM snapshot missing required text: ${String(pat)}`,
          detail: { expected: String(pat) }
        })
      );
    }
  }
  return issues;
}

function checkForbiddenText(snapshot, patterns, { rule = "forbiddenText", severity = "error", message } = {}) {
  const issues = [];
  for (const pat of toArray(patterns)) {
    if (matchesPattern(snapshot.text, pat)) {
      issues.push(
        formatDomAssertionIssue({
          rule,
          severity,
          message: message || `DOM snapshot contains forbidden text: ${String(pat)}`,
          detail: { forbidden: String(pat) }
        })
      );
    }
  }
  return issues;
}

function checkInteractiveMatch(snapshot, spec, { rule, severity = "error", message } = {}) {
  const matched = snapshot.interactive.some((el) => {
    if (!el || typeof el !== "object") return false;
    if (spec.role !== undefined && String(el.role ?? "") !== String(spec.role)) return false;
    if (spec.id !== undefined && String(el.id ?? "") !== String(spec.id)) return false;
    if (spec.label !== undefined && !matchesPattern(String(el.label ?? ""), spec.label)) return false;
    return true;
  });
  if (matched) return null;
  const descriptor = {
    ...(spec.role !== undefined ? { role: spec.role } : {}),
    ...(spec.id !== undefined ? { id: spec.id } : {}),
    ...(spec.label !== undefined ? { label: String(spec.label) } : {})
  };
  return formatDomAssertionIssue({
    rule,
    severity,
    message: message || `DOM snapshot missing expected interactive element (${JSON.stringify(descriptor)})`,
    detail: descriptor
  });
}

function evaluateDeclarativeAssertion(spec, snapshot, inspectResult, index) {
  const rule = String(spec.name ?? spec.rule ?? spec.type ?? `domAssertion[${index}]`);
  const severity = spec.severity === "warning" ? "warning" : "error";
  const meta = { rule, severity, message: spec.message };

  if (typeof spec.check === "function") {
    try {
      const outcome = spec.check(snapshot, inspectResult);
      const issue = normalizeCheckCallbackResult(outcome, {
        rule,
        defaultMessage: spec.message || `DOM assertion "${rule}" failed`,
        defaultSeverity: severity
      });
      return issue ? [issue] : [];
    } catch (err) {
      return [
        formatDomAssertionIssue({
          rule,
          severity,
          message: spec.message || (err instanceof Error ? err.message : String(err)),
          detail: { error: err instanceof Error ? err.message : String(err) }
        })
      ];
    }
  }

  const type = String(spec.type ?? "").trim().toLowerCase();
  if (type === "non-empty-text" || type === "nonemptytext") {
    const issue = checkNonEmptyText(snapshot, meta);
    return issue ? [issue] : [];
  }

  if (type === "min-text-length" || type === "mintextlength" || spec.minTextLength !== undefined) {
    const issue = checkMinTextLength(snapshot, spec.minTextLength ?? spec.value ?? spec.min ?? 1, meta);
    return issue ? [issue] : [];
  }

  if (
    type === "min-interactive" ||
    type === "mininteractive" ||
    type === "requireinteractive" ||
    type === "has-interactive" ||
    spec.minInteractive !== undefined ||
    spec.minInteractiveElements !== undefined
  ) {
    const issue = checkMinInteractive(
      snapshot,
      spec.minInteractiveElements ?? spec.minInteractive ?? spec.value ?? spec.min ?? 1,
      meta
    );
    return issue ? [issue] : [];
  }

  if (
    type === "required-text" ||
    type === "requiredtext" ||
    type === "hastext" ||
    spec.requiredText !== undefined
  ) {
    return checkRequiredText(snapshot, spec.requiredText ?? spec.value ?? spec.pattern, meta);
  }

  if (
    type === "forbidden-text" ||
    type === "forbiddentext" ||
    type === "notext" ||
    spec.forbiddenText !== undefined
  ) {
    return checkForbiddenText(snapshot, spec.forbiddenText ?? spec.value ?? spec.pattern, meta);
  }

  if (
    type === "interactive-match" ||
    type === "hasinteractiveelement" ||
    spec.role !== undefined ||
    spec.id !== undefined ||
    spec.label !== undefined
  ) {
    const issue = checkInteractiveMatch(snapshot, spec, meta);
    return issue ? [issue] : [];
  }

  return [];
}

function collectDomIssues(inspectResult, opts) {
  const snapshot = normalizeSnapshotForDiagnosis(inspectResult);
  const issues = [];

  if (opts.requireNonEmptyText === true) {
    const issue = checkNonEmptyText(snapshot);
    if (issue) issues.push(issue);
  }

  const minTextIssue = checkMinTextLength(snapshot, opts.minTextLength);
  if (minTextIssue) issues.push(minTextIssue);

  const minInteractiveIssue = checkMinInteractive(
    snapshot,
    opts.minInteractiveElements ?? opts.minInteractive ?? (opts.requireInteractive ? 1 : 0)
  );
  if (minInteractiveIssue) issues.push(minInteractiveIssue);

  issues.push(...checkRequiredText(snapshot, opts.requiredText));
  issues.push(...checkForbiddenText(snapshot, opts.forbiddenText));

  const assertions = toArray(opts.domAssertions);
  for (let i = 0; i < assertions.length; i += 1) {
    const assertion = assertions[i];
    if (typeof assertion === "function") {
      const rule = assertion.name || `domAssertion[${i}]`;
      try {
        const outcome = assertion(snapshot, inspectResult);
        const issue = normalizeCheckCallbackResult(outcome, {
          rule,
          defaultMessage: `DOM assertion "${rule}" failed`
        });
        if (issue) issues.push(issue);
      } catch (err) {
        issues.push(
          formatDomAssertionIssue({
            rule,
            message: err instanceof Error ? err.message : String(err),
            detail: { error: err instanceof Error ? err.message : String(err) }
          })
        );
      }
    } else if (assertion && typeof assertion === "object") {
      issues.push(...evaluateDeclarativeAssertion(assertion, snapshot, inspectResult, i));
    }
  }

  return issues;
}

function buildRepairPrompt({ url, title, issues }) {
  if (issues.length === 0) return "";
  const consoleCount = issues.filter(
    (item) => item.kind === "console_error" || item.kind === "console_warning"
  ).length;
  const networkCount = issues.filter((item) => item.kind === "network_error").length;
  const domCount = issues.filter((item) => item.kind === "dom_assertion").length;

  const lines = [
    `Preview self-check detected ${issues.length} issue(s) on ${url || "(unknown URL)"}${title ? ` (${title})` : ""}.`,
    `Breakdown: console=${consoleCount}, network=${networkCount}, dom=${domCount}.`,
    "",
    "Detected issues:"
  ];

  issues.forEach((issue, index) => {
    lines.push(`${index + 1}. [${issue.kind}/${issue.severity}] ${issue.message}`);
  });

  lines.push(
    "",
    "Please inspect the corresponding frontend files or local API routes, fix the root cause(s) above, and re-run preview inspection to verify 0 errors."
  );

  return lines.join("\n");
}

/**
 * 结构化聚合页面观测结果中的 Console error（含运行时异常/语法错误）、
 * 失败 Network 请求（status >= 400 或网络错误）与可选 DOM 健康断言，
 * 返回统一健康报告与可直接驱动修复的自修提示词。
 */
export function diagnosePreviewIssues(inspectResult, options = {}) {
  if (!inspectResult || typeof inspectResult !== "object") {
    throw new Error("A valid preview inspection result object is required");
  }
  const opts = options && typeof options === "object" ? options : {};

  const issues = [
    ...collectConsoleIssues(inspectResult, opts),
    ...collectNetworkIssues(inspectResult, opts),
    ...collectDomIssues(inspectResult, opts)
  ];

  const healthy = issues.length === 0;
  const repairPrompt = buildRepairPrompt({
    url: String(inspectResult.url ?? inspectResult.snapshot?.url ?? ""),
    title: String(inspectResult.title ?? inspectResult.snapshot?.title ?? ""),
    issues
  });

  return {
    healthy,
    issueCount: issues.length,
    issues,
    repairPrompt
  };
}
