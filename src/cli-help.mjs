/**
 * Equaxis CLI 分组帮助、版本展示与子命令用法纠错渲染。
 */
import { formatEquaxisBanner } from "./cli-banner.mjs";
import {
  createTerminalStyle,
  detectTerminalCapabilities,
  padDisplay,
  renderErrorBox,
  renderKeyValue,
  renderSectionHeader
} from "./cli-terminal.mjs";

export const HELP_TOPICS = Object.freeze({
  doctor: {
    group: "Core & Health",
    summary: "Run deep runtime, config, provider, sandbox & protocol checks",
    usage: "equaxis doctor [--profile <raw|minimal|standard|full>] [--json]",
    examples: ["equaxis doctor", "equaxis doctor --json"]
  },
  status: {
    group: "Core & Health",
    summary: "Show concise overview of runtime health, Hub Daemon & default model",
    usage: "equaxis status [--json]",
    examples: ["equaxis status", "equaxis status --json"]
  },
  setup: {
    group: "Core & Health",
    summary: "Check toolchain, install missing dependencies & verify workspace health",
    usage: "equaxis setup [--json]",
    examples: ["equaxis setup", "equaxis setup --json"]
  },
  model: {
    group: "Models & Config",
    summary: "Inspect models and choose optional roles including critic and challenge",
    usage: "equaxis model <list|catalog|set|main|unset> [...args] [--json]",
    examples: [
      "equaxis model list",
      "equaxis model catalog openai",
      "equaxis model main deepseek deepseek-chat",
      "equaxis model set dream deepseek deepseek-reasoner"
    ]
  },
  config: {
    group: "Models & Config",
    summary: "Inspect layered config (~/.equaxis / .equaxis/equaxis.json) or run migrations",
    usage: "equaxis config <view|migrate> [--write] [--json]",
    examples: ["equaxis config view", "equaxis config migrate --write"]
  },
  hub: {
    group: "Runtime & Hub",
    summary: "Manage detached local Hub Daemon (start, stop, status, attach, detach)",
    usage: "equaxis hub <start|stop|status|attach|detach|rotate-log> [options]",
    examples: ["equaxis hub status", "equaxis hub start", "equaxis hub stop"]
  },
  pa: {
    group: "Runtime & Hub",
    summary: "Run local PA relay or link this machine for instant mobile remote control",
    usage: "equaxis pa <up|relay|link|connect|status> [options]",
    examples: ["equaxis pa up", "equaxis pa link --relay https://... --token eqpa_...", "equaxis pa connect"]
  },
  runtime: {
    group: "Runtime & Hub",
    summary: "Print detailed runtime status dashboard or telemetry diagnostics",
    usage: "equaxis runtime <dashboard|status> [--json]",
    examples: ["equaxis runtime status", "equaxis runtime dashboard --json"]
  },
  protocols: {
    group: "Runtime & Hub",
    summary: "Verify protocol adapters (ACP / MCP / local integrations)",
    usage: "equaxis protocols verify",
    examples: ["equaxis protocols verify"]
  },
  resources: {
    group: "Runtime & Hub",
    summary: "Read a URI through registered Equaxis resource providers",
    usage: "equaxis resources read <uri> [--json]",
    examples: ["equaxis resources read equaxis://health"]
  },
  teleport: {
    group: "Session & Diagnostics",
    summary: "Inspect, lock, transfer or release session teleport handoff state",
    usage: "equaxis teleport <session-id> [--to <target>] [--status|--release] [--json]",
    examples: ["equaxis teleport sess-1 --status", "equaxis teleport sess-1 --to desktop"]
  },
  diagnostics: {
    group: "Session & Diagnostics",
    summary: "Export redacted telemetry & doctor diagnostic bundle",
    usage: "equaxis diagnostics [--json]",
    examples: ["equaxis diagnostics", "equaxis diagnostics --json > diag.json"]
  },
  versions: {
    group: "Session & Diagnostics",
    summary: "List or append workspace snapshot version candidates",
    usage: "equaxis versions <list|add> [<json|@file>]",
    examples: ["equaxis versions list"]
  },
  ext: {
    group: "Extensions",
    summary: "Scaffold, validate and pack Equaxis extensions (ext init | validate | pack)",
    usage: "equaxis ext <init|validate|pack> [target] [--dir <dir>] [--out-dir <dir>] [--json]",
    examples: [
      "equaxis ext init my-tool",
      "equaxis ext validate ./my-tool",
      "equaxis ext pack ./my-tool --out-dir ./dist"
    ]
  },
  help: {
    group: "Session & Diagnostics",
    summary: "Display top-level CLI help or detailed usage for one subcommand",
    usage: "equaxis help [subcommand]",
    examples: ["equaxis help", "equaxis help model", "equaxis hub --help"]
  }
});

const GROUP_ORDER = Object.freeze([
  "Core & Health",
  "Models & Config",
  "Runtime & Hub",
  "Extensions",
  "Session & Diagnostics"
]);

/**
 * 渲染 `equaxis --version` / `-v` 输出。
 */
export function renderCliVersion({
  version = "0.0.0",
  runtimeVersion = null,
  piVersion = null,
  nodeVersion = process.versions.node,
  json = false,
  caps = detectTerminalCapabilities()
} = {}) {
  const payload = {
    name: "equaxis",
    version,
    runtimeVersion: runtimeVersion ?? piVersion ?? null,
    nodeVersion
  };
  if (json) {
    return `${JSON.stringify(payload, null, 2)}\n`;
  }
  const s = createTerminalStyle(caps);
  const g = s.glyphs;
  const parts = [`${s.accent(g.diamond)} ${s.bold("equaxis")} v${version}`];
  parts.push(s.dim(`node v${nodeVersion}`));
  return `${parts.join(` ${s.dim(g.dot)} `)}\n`;
}

/**
 * 渲染总览帮助或指定子命令详情。
 */
export function renderCliHelp(topic = null, { version, profile, caps = detectTerminalCapabilities() } = {}) {
  const s = createTerminalStyle(caps);
  const g = s.glyphs;

  if (topic) {
    const key = String(topic).trim().toLowerCase();
    const entry = HELP_TOPICS[key];
    if (!entry) {
      return renderSubcommandUsageError(null, `Unknown help topic "${topic}".`, { caps });
    }
    const lines = [
      "",
      renderSectionHeader(`equaxis ${key}`, { caps, subtitle: entry.group }),
      "",
      `  ${s.text(entry.summary)}`,
      "",
      `  ${s.muted("Usage")}     ${s.accent(entry.usage)}`
    ];
    if (entry.examples?.length) {
      lines.push("", `  ${s.muted("Examples")}`);
      for (const ex of entry.examples) {
        lines.push(`    ${s.dim(g.info)} ${ex}`);
      }
    }
    lines.push("", `  ${s.dim("Run `equaxis --help` to list all commands.")}`, "");
    return `${lines.join("\n")}\n`;
  }

  const lines = [
    formatEquaxisBanner({ caps, version, profile }),
    renderSectionHeader("Usage", { caps }),
    `  equaxis ${s.accent("[prompt]")}                Launch interactive TUI or run with initial prompt`,
    `  equaxis ${s.info("<command>")} [options]     Run an Equaxis management subcommand`,
    ""
  ];

  for (const groupName of GROUP_ORDER) {
    lines.push(renderSectionHeader(groupName, { caps }));
    const entries = Object.entries(HELP_TOPICS).filter(([, meta]) => meta.group === groupName);
    for (const [cmd, meta] of entries) {
      lines.push(`  ${s.accent(padDisplay(cmd, 15))} ${s.text(meta.summary)}`);
    }
    lines.push("");
  }

  lines.push(renderSectionHeader("Global Flags", { caps }));
  lines.push(
    renderKeyValue(
      [
        ["--profile <name>", "Runtime profile: raw | minimal | standard | full"],
        ["-p, --prompt <text>", "Pass an explicit prompt without subcommand ambiguity"],
        ["--mode <mode>", "Execution mode: interactive | json | rpc | print"],
        ["--acp", "Start Equaxis as an Agent Client Protocol stdio server"],
        ["--doctor / --diagnostics", "Print runtime doctor checks or export redacted diagnostics"],
        ["--json", "Emit machine-readable pure JSON without ANSI banners"],
        ["--no-banner", "Suppress startup geometric banner"],
        ["-v, --version", "Print Equaxis and Node.js versions"],
        ["-h, --help", "Show this help or `equaxis <command> --help`"]
      ],
      { caps, keyWidth: 26 }
    ),
    "",
    renderSectionHeader("Quick Start", { caps }),
    `  ${s.dim(g.info)} equaxis setup                      Check toolchain and local workspace`,
    `  ${s.dim(g.info)} equaxis status                     Inspect health, Hub Daemon and active model`,
    `  ${s.dim(g.info)} equaxis model catalog              Discover providers with configured API keys`,
    `  ${s.dim(g.info)} equaxis -p "explain repo"          Start a one-off prompt without ambiguity`,
    ""
  );

  return lines.join("\n");
}

/**
 * 渲染缺省参数或非法子动作时的退出码 2 友好提示。
 */
export function renderSubcommandUsageError(topic, detail, { caps = detectTerminalCapabilities() } = {}) {
  const entry = topic ? HELP_TOPICS[topic] : null;
  const nextSteps = entry
    ? [entry.usage, ...(entry.examples?.slice(0, 2) ?? []), `equaxis help ${topic}`]
    : ["equaxis --help"];
  return `${renderErrorBox(topic ? `Invalid usage for "${topic}"` : "Invalid Equaxis CLI usage", detail, nextSteps, caps)}\n`;
}
