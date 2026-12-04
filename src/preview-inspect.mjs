const ALLOWED_LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function clampInt(value, min, max, fallback) {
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
    const level = String(entry.level ?? entry.type ?? "").trim().toLowerCase();
    if (level !== "error" && level !== "warning" && level !== "warn") continue;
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
