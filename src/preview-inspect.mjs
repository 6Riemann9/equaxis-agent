const ALLOWED_LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const ERROR_CONSOLE_LEVELS = new Set(["error", "pageerror", "exception", "uncaught", "assert", "fatal"]);
const WARNING_CONSOLE_LEVELS = new Set(["warning", "warn"]);
const RUNTIME_EXCEPTION_RE =
  /\b(uncaught|syntaxerror|referenceerror|typeerror|rangeerror|urierror|evalerror|unhandled\s*promise|runtimeerror)\b/i;

function clampInt(value, min, max, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

/**
 * 严格校验本地应用预览 URL：仅允许无内嵌凭据的 http/https 回环地址
 * （localhost / 127.0.0.1 / [::1]），拦截远端域名、私网/云元数据 IP 与危险协议。
 */
export function validateLoopbackPreviewUrl(rawUrl) {
  const raw = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!raw || raw.includes("\0") || /[\r\n]/.test(raw)) {
    throw new Error("Preview URL must be a non-empty http/https loopback URL");
  }
  if (!/^https?:\/\//i.test(raw)) {
    throw new Error(`Unsupported preview URL protocol (only http/https allowed): ${raw}`);
  }

  const authority = raw.replace(/^https?:\/\//i, "").split(/[/?#]/)[0];
  if (authority.includes("@")) {
    throw new Error("Preview URLs containing embedded credentials are blocked");
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid preview URL: ${raw}`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported preview URL protocol "${parsed.protocol}" (only http/https allowed)`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Preview URLs containing embedded credentials are blocked");
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `Preview inspect only allows loopback hosts (localhost, 127.0.0.1, [::1]), got "${parsed.hostname}"`
    );
  }

  return parsed.toString();
}

function normalizeConsoleErrors(rawLogs, limit) {
  if (!Array.isArray(rawLogs)) return [];
  const filtered = [];
  for (const entry of rawLogs) {
    if (!entry || typeof entry !== "object") continue;
    const rawLevel = String(entry.level ?? entry.type ?? "").trim().toLowerCase();
    if (!ERROR_CONSOLE_LEVELS.has(rawLevel) && !WARNING_CONSOLE_LEVELS.has(rawLevel)) continue;
    const level = ERROR_CONSOLE_LEVELS.has(rawLevel) && rawLevel !== "error" ? "error" : rawLevel;
    filtered.push({
      level,
      text: String(entry.text ?? ""),
      ...(typeof entry.url === "string" && entry.url ? { url: entry.url } : {}),
      ...(entry.timestamp !== undefined ? { timestamp: entry.timestamp } : {})
    });
  }
  return filtered.slice(-limit);
}

function normalizeFailedRequests(rawRequests, limit) {
  if (!Array.isArray(rawRequests)) return [];
  const failed = [];
  for (const req of rawRequests) {
    if (!req || typeof req !== "object") continue;
    const status = typeof req.status === "number" ? req.status : null;
    const rawErr = typeof req.errorText === "string" ? req.errorText.trim() : "";
    const isHttpError = status !== null && status >= 400;
    const isNetworkError = rawErr.length > 0 || req.failed === true || req.ok === false;
    if (!isHttpError && !isNetworkError) continue;

    failed.push({
      url: String(req.url ?? ""),
      method: String(req.method ?? "GET"),
      resourceType: String(req.resourceType ?? ""),
      status,
      errorText: rawErr || (req.failed === true || req.ok === false ? "failed" : null),
      ...(req.timestamp !== undefined ? { timestamp: req.timestamp } : {})
    });
  }
  return failed.slice(-limit);
}

function buildInspectSummary({ url, title, snapshot, consoleErrors, failedRequests, hasScreenshot }) {
  const lines = [
    `Preview Inspect: ${url}${title ? ` (${title})` : ""}`,
    `DOM Snapshot: ${snapshot.text.length} chars${snapshot.truncated ? " [truncated]" : ""}, ${snapshot.interactive.length} interactive elements`
  ];

  if (consoleErrors.length === 0) {
    lines.push("Console Errors/Warnings: 0");
  } else {
    lines.push(`Console Errors/Warnings (${consoleErrors.length}):`);
    for (const entry of consoleErrors.slice(-10)) {
      const loc = entry.url ? ` (${entry.url})` : "";
      lines.push(`  - [${entry.level}] ${entry.text}${loc}`);
    }
  }

  if (failedRequests.length === 0) {
    lines.push("Failed Network Requests: 0");
  } else {
    lines.push(`Failed Network Requests (${failedRequests.length}):`);
    for (const req of failedRequests.slice(-10)) {
      const outcome = req.status !== null ? `HTTP ${req.status}` : req.errorText || "failed";
      const extraErr = req.status !== null && req.errorText ? ` (${req.errorText})` : "";
      lines.push(`  - ${req.method} ${req.url} -> ${outcome}${extraErr}`);
    }
  }

  if (hasScreenshot) {
    lines.push("Screenshot: PNG attached");
  }

  if (snapshot.text) {
    lines.push("", "DOM Text:", snapshot.text);
  }

  if (snapshot.interactive.length > 0) {
    lines.push("", "Interactive Elements:");
    for (const el of snapshot.interactive.slice(0, 20)) {
      const idPart = el?.id ? `#${el.id}` : "";
      const labelPart = el?.label ? ` "${el.label}"` : "";
      lines.push(`  - ${el?.role || "element"}${idPart}${labelPart}`);
    }
  }

  return lines.join("\n");
}

/**
 * 校验本地回环预览地址后驱动 BrowserController 导航、采集 DOM 快照、
 * 聚合 Console error/warning 与失败 Network 请求，并可选采集 PNG 截图。
 */
export async function inspectPreviewPage(controller, options = {}) {
  if (
    !controller ||
    typeof controller.navigate !== "function" ||
    typeof controller.snapshot !== "function"
  ) {
    throw new Error("A valid BrowserController instance is required");
  }

  const opts = options && typeof options === "object" ? options : {};
  const validatedUrl = validateLoopbackPreviewUrl(opts.url);
  const maxChars = clampInt(opts.maxChars, 1, 30000, 6000);
  const consoleLimit = clampInt(opts.consoleLimit, 1, 200, 50);
  const networkLimit = clampInt(opts.networkLimit, 1, 200, 50);
  const includeScreenshot = Boolean(opts.includeScreenshot);

  const nav = await controller.navigate(validatedUrl);
  if (nav && typeof nav.url === "string" && nav.url.trim() && nav.url !== "about:blank") {
    validateLoopbackPreviewUrl(nav.url);
  }

  const rawSnapshot = await controller.snapshot({ maxChars });
  if (
    rawSnapshot &&
    typeof rawSnapshot === "object" &&
    typeof rawSnapshot.url === "string" &&
    rawSnapshot.url.trim() &&
    rawSnapshot.url !== "about:blank"
  ) {
    validateLoopbackPreviewUrl(rawSnapshot.url);
  }

  const rawText = typeof rawSnapshot === "string" ? rawSnapshot : String(rawSnapshot?.text ?? "");
  const finalUrl = String((typeof rawSnapshot === "object" && rawSnapshot?.url) || nav?.url || validatedUrl);
  const finalTitle = String((typeof rawSnapshot === "object" && rawSnapshot?.title) || nav?.title || "");

  const snapshot = {
    url: finalUrl,
    title: finalTitle,
    text: rawText.slice(0, maxChars),
    interactive: Array.isArray(rawSnapshot?.interactive) ? rawSnapshot.interactive : [],
    truncated: rawText.length > maxChars
  };

  const rawConsole =
    typeof controller.getConsoleLogs === "function"
      ? await controller.getConsoleLogs({ limit: 200 })
      : [];
  const rawNetwork =
    typeof controller.getNetworkRequests === "function"
      ? await controller.getNetworkRequests({ limit: 200 })
      : [];

  const consoleErrors = normalizeConsoleErrors(rawConsole, consoleLimit);
  const failedRequests = normalizeFailedRequests(rawNetwork, networkLimit);

  let screenshotBase64;
  if (includeScreenshot && typeof controller.screenshot === "function") {
    const shot = await controller.screenshot({ fullPage: Boolean(opts.fullPage) });
    const data = shot?.dataBase64 ?? shot?.screenshotBase64 ?? "";
    if (typeof data === "string" && data.trim().length > 0) {
      screenshotBase64 = data;
    }
  }

  const summary = buildInspectSummary({
    url: finalUrl,
    title: finalTitle,
    snapshot,
    consoleErrors,
    failedRequests,
    hasScreenshot: Boolean(screenshotBase64)
  });

  return {
    ok: true,
    url: finalUrl,
    title: finalTitle,
    snapshot,
    consoleErrors,
    failedRequests,
    ...(screenshotBase64 ? { screenshotBase64 } : {}),
    summary
  };
}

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

async function clearControllerDiagnostics(controller) {
  if (typeof controller.clearDiagnostics === "function") {
    await controller.clearDiagnostics();
    return;
  }
  if (typeof controller.resetLogs === "function") {
    await controller.resetLogs();
    return;
  }
  // 兼容 BrowserController 累积环形缓冲区：每轮复测前清空上轮记录，防止陈旧错误污染下一轮判定
  if (
    Array.isArray(controller.consoleLogs) &&
    Array.isArray(controller.networkRequests) &&
    controller.networkById instanceof Map
  ) {
    controller.consoleLogs.length = 0;
    controller.networkRequests.length = 0;
    controller.networkById.clear();
  }
}

function extractDiagnoseOptions(options, inspectOptions) {
  const base = {};
  const keys = [
    "includeWarnings",
    "requireNonEmptyText",
    "minTextLength",
    "requireInteractive",
    "minInteractiveElements",
    "minInteractive",
    "requiredText",
    "forbiddenText",
    "domAssertions",
    "ignoreConsolePatterns",
    "ignoreNetworkUrls",
    "ignoreFavicon"
  ];
  for (const source of [inspectOptions, options, inspectOptions?.diagnoseOptions, options?.diagnoseOptions]) {
    if (!source || typeof source !== "object") continue;
    for (const key of keys) {
      if (source[key] !== undefined) {
        base[key] = source[key];
      }
    }
  }
  return base;
}

/**
 * 编排 App Preview 自动自修闭环：
 * 观测页面 -> diagnosePreviewIssues 诊断异常 -> 若不健康且未达 maxAttempts 上限则调用 applyFix -> 二次观测复测。
 * 对 maxAttempts 强制夹紧到 1..10 防止死循环。
 */
export async function runPreviewSelfHealLoop(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const { controller, onDiagnose, applyFix } = opts;

  if (
    !controller ||
    typeof controller.navigate !== "function" ||
    typeof controller.snapshot !== "function"
  ) {
    throw new Error("A valid BrowserController instance is required");
  }

  const inspectOpts = opts.inspectOptions && typeof opts.inspectOptions === "object" ? opts.inspectOptions : {};
  const validatedUrl = validateLoopbackPreviewUrl(opts.url ?? inspectOpts.url);
  const limit = clampInt(opts.maxAttempts, 1, 10, 3);
  const diagnoseOpts = extractDiagnoseOptions(opts, inspectOpts);

  const history = [];
  let initialDiagnosis = null;
  let finalDiagnosis = null;
  let healed = false;

  for (let attempt = 1; attempt <= limit; attempt += 1) {
    await clearControllerDiagnostics(controller);

    const inspectResult = await inspectPreviewPage(controller, {
      ...inspectOpts,
      url: validatedUrl
    });
    const diagnosis = diagnosePreviewIssues(inspectResult, diagnoseOpts);

    if (!initialDiagnosis) initialDiagnosis = diagnosis;
    finalDiagnosis = diagnosis;

    if (typeof onDiagnose === "function") {
      await onDiagnose(diagnosis, attempt, inspectResult);
    }

    const entry = {
      attempt,
      url: inspectResult.url,
      healthy: diagnosis.healthy,
      issueCount: diagnosis.issueCount,
      inspectResult,
      diagnosis,
      fixApplied: false
    };
    history.push(entry);

    if (diagnosis.healthy) {
      healed = true;
      break;
    }

    if (attempt >= limit || typeof applyFix !== "function") {
      break;
    }

    const fixResult = await applyFix(diagnosis, attempt, inspectResult);
    entry.fixApplied = true;
    if (fixResult !== undefined) {
      entry.fixResult = fixResult;
    }
  }

  return {
    healed,
    attempts: history.length,
    initialDiagnosis,
    finalDiagnosis,
    history
  };
}
