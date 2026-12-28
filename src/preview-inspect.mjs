import {
  ERROR_CONSOLE_LEVELS,
  WARNING_CONSOLE_LEVELS,
  diagnosePreviewIssues
} from "./preview-inspect/diagnose.mjs";

export { diagnosePreviewIssues };

const ALLOWED_LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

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
      ...(typeof entry.lineNumber === "number" && Number.isFinite(entry.lineNumber)
        ? { lineNumber: entry.lineNumber }
        : {}),
      ...(typeof entry.columnNumber === "number" && Number.isFinite(entry.columnNumber)
        ? { columnNumber: entry.columnNumber }
        : {}),
      ...(entry.isUncaught === true ? { isUncaught: true } : {}),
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

  if (snapshot.collapsibles) {
    lines.push("", `Collapsible Regions (${snapshot.collapsibles.length})`);
    for (const region of snapshot.collapsibles) {
      const state = region.expandedAfter ? "expanded" : region.expansionRequested ? "expansion failed" : "closed";
      const flags = [state, region.emptyWhenExpanded && "emptyWhenExpanded", region.restoreFailed && "restore failed"].filter(Boolean);
      lines.push(`  - ${region.selector} [${flags.join(", ")}] ${region.summary}`);
      if (region.contentPreviewAfterExpand) lines.push("    " + region.contentPreviewAfterExpand);
    }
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

  const rawSnapshot = await controller.snapshot({
    maxChars, includeCollapsibles: opts.includeCollapsibles,
    expandCollapsibles: opts.expandCollapsibles, restoreCollapsed: opts.restoreCollapsed
  });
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
    ...(Array.isArray(rawSnapshot?.collapsibles) ? { collapsibles: rawSnapshot.collapsibles } : {}),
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
