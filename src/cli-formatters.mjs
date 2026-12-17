/**
 * Equaxis CLI 人类可读格式化器（Twilight Ink 配色，与 `--json` 纯净 JSON 路径完全隔离）。
 */
import {
  createTerminalStyle,
  detectTerminalCapabilities,
  padDisplay,
  renderCallout,
  renderKeyValue,
  renderSectionHeader,
  renderStatusPill
} from "./cli-terminal.mjs";

const DOCTOR_REMEDIATIONS = Object.freeze({
  "pi-dependency": "Run `equaxis setup` or `npm ci` in the Equaxis runtime root",
  "runtime-files": "Ensure `packages/*` and runtime extensions manifest exist in runtimeRoot",
  "unified-config": "Run `equaxis config migrate --write` or check `.equaxis/equaxis.json` syntax",
  "extension-contracts": "Run `npm run check` to identify broken extension manifests",
  "provider-credentials": "Run `/login` inside Equaxis or set DEEPSEEK_API_KEY / OPENAI_API_KEY / ~/.equaxis/agent/auth.json"
});

/**
 * 渲染美化版 `equaxis doctor` 分组自检报告。
 */
export function formatPrettyDoctorReport(report, { caps = detectTerminalCapabilities() } = {}) {
  const s = createTerminalStyle(caps);
  const g = s.glyphs;
  const checks = Array.isArray(report?.checks) ? report.checks : [];
  const warnings = checks.filter((c) => c.warning && (c.ok ?? c.status)).length;
  const passed = checks.filter((c) => !c.warning && Boolean(c.ok ?? c.status)).length;
  const failed = checks.filter((c) => !(c.ok ?? c.status));
  const summaryBadge = !report?.ok ? renderStatusPill("fail", "NOT READY", caps)
    : warnings ? renderStatusPill("warn", "READY WITH WARNINGS (" + warnings + ")", caps)
    : renderStatusPill("ready", "READY", caps);

  const lines = [
    "",
    renderSectionHeader("Equaxis Doctor", {
      caps,
      subtitle: `${passed}/${checks.length} checks passed${report?.runtimeProfile ? ` ${g.dot} ${report.runtimeProfile}` : ""}`
    }),
    `  Status  ${summaryBadge}`,
    ""
  ];

  const grouped = new Map();
  for (const check of checks) {
    const cat = String(check.category ?? "general");
    if (!grouped.has(cat)) grouped.set(cat, []);
    grouped.get(cat).push(check);
  }

  for (const [category, items] of grouped.entries()) {
    lines.push(`  ${s.muted(category.toUpperCase())}`);
    for (const check of items) {
      const ok = Boolean(check.ok ?? check.status);
      const icon = !ok ? s.error(g.error) : check.warning ? s.warning(g.warn) : s.success(g.ok);
      const name = ok ? s.text(padDisplay(check.name ?? check.id, 22)) : s.error(padDisplay(check.name ?? check.id, 22));
      const detail = ok ? s.muted(check.detail ?? "") : s.text(check.detail ?? "");
      lines.push(`    ${icon} ${name} ${detail}`);
    }
    lines.push("");
  }

  if (failed.length > 0) {
    const nextSteps = failed
      .map((item) => DOCTOR_REMEDIATIONS[item.id] ?? `Inspect "${item.name ?? item.id}": ${item.detail}`)
      .filter((v, i, arr) => arr.indexOf(v) === i);
    lines.push(
      renderCallout({
        tone: "warning",
        title: `${failed.length} check(s) require attention`,
        nextSteps,
        caps
      }),
      ""
    );
  }

  return lines.join("\n");
}

/**
 * 渲染 `equaxis status` 一站式运行概览。
 */
export function formatPrettyStatusReport(payload, { caps = detectTerminalCapabilities() } = {}) {
  const s = createTerminalStyle(caps);
  const g = s.glyphs;
  const docChecks = payload?.doctor?.checks ?? [];
  const docPassed = docChecks.filter((c) => Boolean(c.ok ?? c.status)).length;
  const mainSlot = (payload?.modelSlots ?? []).find((item) => item.slot === "main");
  const hub = payload?.hub ?? {};
  const hubText = hub.running
    ? `${s.success(g.ok)} running (${hub.url ?? `pid ${hub.pid}`}, ${hub.activeClients?.length ?? 0} client(s), ${hub.detachedSessions?.length ?? 0} detached)`
    : hub.stale
      ? `${s.warning(g.warn)} stopped (stale lock cleaned on next start)`
      : `${s.dim(g.dot)} stopped`;

  const cred = payload?.credCheck;
  const credText = cred?.ok
    ? `${s.success(g.ok)} available (${cred.source})`
    : cred?.locked
      ? `${s.warning(g.warn)} ${cred.provider ? `${cred.provider} ` : ""}locked by Desktop safeStorage (not readable by standalone CLI; set API key env var or run in Equaxis Desktop)`
      : `${s.warning(g.warn)} no local API key / OAuth token detected`;

  const lines = [
    "",
    renderSectionHeader("Equaxis Status", {
      caps,
      subtitle: payload?.version ? `v${payload.version}` : ""
    }),
    renderKeyValue(
      [
        ["Profile", `${s.accent(payload.profile ?? "full")} ${s.dim(`(${payload.profileSource ?? "config"})`)}`],
        ["Workspace", payload.projectRoot ?? process.cwd()],
        ["Runtime Root", payload.runtimeRoot ?? "-"],
        [
          "Health",
          `${renderStatusPill(payload.doctor?.ok ? "ready" : "fail", payload.doctor?.ok ? "READY" : "DEGRADED", caps)} ${s.dim(`(${docPassed}/${docChecks.length})`)}`
        ],
        ["Hub Daemon", hubText],
        ["Main Model", mainSlot?.resolved ? s.text(mainSlot.resolved) : s.muted("session default (unset)")],
        ["Credentials", credText]
      ],
      { caps, keyWidth: 16 }
    ),
    ""
  ];

  const hints = [];
  if (!payload.doctor?.ok) hints.push("equaxis doctor          inspect failing checks");
  if (!cred?.ok) hints.push("equaxis model catalog   find configured providers or run /login");
  if (!hub.running) hints.push("equaxis hub start       start background Hub Daemon");
  if (hints.length > 0) {
    lines.push(renderCallout({ tone: "info", title: "Suggested actions", nextSteps: hints, caps }), "");
  }

  return lines.join("\n");
}

/**
 * 渲染 `equaxis model list` 槽位与状态表。
 */
export function formatPrettyModelList(
  {
    slots = [],
    catalogSize = 0,
    agentDir = "",
    credsByProvider = new Map(),
    caps: inlineCaps
  } = {},
  { caps = inlineCaps ?? detectTerminalCapabilities() } = {}
) {
  const s = createTerminalStyle(caps);
  const g = s.glyphs;
  const lines = [
    "",
    renderSectionHeader("Model Slots", { caps, subtitle: `${catalogSize} provider(s)` })
  ];

  for (const slot of slots) {
    const rule = !slot.configured && slot.reviewRule?.enabled ? slot.reviewRule : null;
    const modelText = slot.resolved ?? (rule ? rule.provider + "/" + rule.model : s.dim("-"));
    let statusBadge;
    if (slot.error) {
      statusBadge = `${s.error(g.error)} ${s.error(slot.error)}`;
    } else if (rule) {
      statusBadge = s.accent(`dynamic · ${rule.metric} >= ${rule.threshold}`);
    } else if (!slot.configured) {
      statusBadge = s.muted("session default");
    } else if (slot.unverified) {
      statusBadge = `${s.warning(g.warn)} unverified id (remote/custom)`;
    } else {
      const cred = slot.provider ? credsByProvider.get(slot.provider) : null;
      statusBadge = cred?.ok
        ? `${s.success(g.ok)} ready (${cred.source})`
        : cred?.locked
          ? `${s.warning(g.warn)} locked (Desktop safeStorage — set env var or run in Desktop)`
          : `${s.warning(g.warn)} key not found`;
    }
    lines.push(`  ${s.accent(padDisplay(slot.slot, 10))} ${padDisplay(modelText, 40)} ${statusBadge}`);
    const fallbackText = rule ? "otherwise follows the active session" :
      slot.fallback === "none" ? "primary session model" : `falls back to ${slot.fallback}`;
    lines.push(`  ${" ".repeat(10)} ${s.dim(`${slot.label} ${g.dot} ${fallbackText}`)}`);
  }

  lines.push("", `  ${s.muted("Catalog source:")} ${s.dim(agentDir)}`, "");
  return lines.join("\n");
}

export function formatPrettyModelCatalog(providers = [], { caps = detectTerminalCapabilities() } = {}) {
  const s = createTerminalStyle(caps);
  const g = s.glyphs;
  const lines = ["", renderSectionHeader("Provider Catalog", { caps, subtitle: `${providers.length} providers` })];
  for (const p of providers) {
    const cred = p.creds?.ok
      ? `${s.success(g.ok)} ${p.creds.source}`
      : p.creds?.locked
        ? `${s.warning(g.warn)} locked (Desktop safeStorage)`
        : s.dim("no local key");
    lines.push(`  ${s.text(padDisplay(p.name, 26))} ${s.muted(padDisplay(`${p.count} models`, 12, "right"))}  ${cred}`);
  }
  lines.push(
    "",
    `  ${s.dim(g.info)} Inspect models: equaxis model catalog <provider>`,
    `  ${s.dim(g.info)} Set slot:       equaxis model set <slot> <provider> <model>`,
    ""
  );
  return lines.join("\n");
}

export function formatPrettyProviderModels(providerName, creds, models = [], { caps = detectTerminalCapabilities() } = {}) {
  const s = createTerminalStyle(caps);
  const g = s.glyphs;
  const credStatus = creds?.ok
    ? `${s.success(g.ok)} key via ${creds.source}`
    : creds?.locked
      ? `${s.warning(g.warn)} locked by Desktop safeStorage (set API key env var or run in Equaxis Desktop)`
      : `${s.warning(g.warn)} no local key`;
  const lines = [
    "",
    renderSectionHeader(providerName, { caps, subtitle: `${models.length} models` }),
    `  Auth: ${credStatus}`,
    ""
  ];
  for (const model of models) {
    lines.push(`  ${s.accent(padDisplay(model.id, 38))} ${s.muted(model.name ?? "")}`);
  }
  lines.push("", `  ${s.dim(g.info)} equaxis model set <slot> ${providerName} <model-id>`, "");
  return lines.join("\n");
}

export function formatPrettyDiagnosticSummary(bundle, { caps = detectTerminalCapabilities() } = {}) {
  const s = createTerminalStyle(caps);
  const m = bundle?.metrics ?? {};
  const lines = [
    "",
    renderSectionHeader("Equaxis Diagnostics", { caps, subtitle: bundle?.generatedAt ?? "" }),
    renderKeyValue(
      [
        ["Project", bundle?.projectRoot ?? "-"],
        [
          "Doctor",
          `${renderStatusPill(bundle?.doctor?.ok ? "ready" : "fail", bundle?.doctor?.ok ? "READY" : "NOT READY", caps)} (${bundle?.doctor?.checks?.length ?? 0} checks)`
        ],
        [
          "Telemetry",
          `${m.totalEvents ?? 0} events · errors=${m.errorCount ?? 0} · blocked=${m.blockedCount ?? 0} · tools=${m.toolCalls ?? 0} · cost=$${Number(m.costUsd ?? 0).toFixed(4)}`
        ],
        ["Redactions", `${bundle?.redactions?.total ?? 0} applied`]
      ],
      { caps, keyWidth: 14 }
    ),
    "",
    `  ${s.dim("Run `equaxis diagnostics --json` to export the full redacted JSON bundle.")}`,
    ""
  ];
  return lines.join("\n");
}

export function formatPrettyConfigView({ effective, paths, schemaVersion }, { caps = detectTerminalCapabilities() } = {}) {
  const s = createTerminalStyle(caps);
  const lines = [
    "",
    renderSectionHeader("Equaxis Config", { caps, subtitle: `schema v${schemaVersion ?? 1}` }),
    renderKeyValue(
      [
        ["Profile", effective?.runtime?.profile ?? "full"],
        ["Reliability", effective?.reliability?.mode ?? "enforce"],
        ["Sandbox Tier", effective?.sandbox?.defaultTier ?? "os-sandbox"],
        ["Memory", effective?.memory?.enabled ? "enabled" : "disabled"],
        ["Global File", paths?.global ?? "-"],
        ["Project File", paths?.project ?? "-"]
      ],
      { caps, keyWidth: 14 }
    ),
    "",
    `  ${s.dim("Run `equaxis config view --json` for full merged JSON layers.")}`,
    ""
  ];
  return lines.join("\n");
}

/**
 * 渲染未检测到可用凭据（区分 Desktop `safeStorage` 锁定与未配置密钥）的 CLI 提示文案。
 */
export function formatMissingCredentialNotice(credCheck, { isTTY = false, isStructuredLaunch = false, caps = detectTerminalCapabilities() } = {}) {
  if (credCheck?.locked) {
    const provider = credCheck.provider || "provider";
    const envHint = credCheck.envHint || `${String(provider).toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`;
    if (isTTY && !isStructuredLaunch) {
      return renderCallout({
        tone: "warning",
        title: `Provider "${provider}" key is locked by Desktop safeStorage`,
        lines: ["Encrypted credentials saved by Equaxis Desktop cannot be decrypted by the standalone CLI."],
        nextSteps: [`Set ${envHint} in your environment`, "Or launch from Equaxis Desktop", "equaxis model catalog"],
        caps
      });
    }
    return `Equaxis: provider "${provider}" credentials in auth.json are locked by Desktop safeStorage and unreadable in standalone CLI — set ${envHint} or run from Equaxis Desktop.`;
  }
  if (isTTY && !isStructuredLaunch) {
    return renderCallout({ tone: "warning", title: "No provider key found", lines: ["Run /login inside Equaxis or configure an API key before sending prompts."], nextSteps: ["equaxis model catalog", "/login"], caps });
  }
  return "Equaxis: no provider key found — run /login inside the agent (or the Models picker in Equaxis Desktop) to pick a provider.";
}
