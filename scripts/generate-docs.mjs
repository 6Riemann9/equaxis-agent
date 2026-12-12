#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { scanExtensionCommandRegistrations } from "./check-extension-commands.mjs";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const CLI_REFERENCE_REL = "docs/CLI_REFERENCE.md";
export const CONFIG_REFERENCE_REL = "docs/CONFIG_REFERENCE.md";

const GROUP_ORDER = [
  "Core & Health",
  "Models & Config",
  "Runtime & Hub",
  "Extensions",
  "Session & Diagnostics"
];

const BUILTIN_TUI_SHORTCUTS = [
  { key: "ctrl+k", owner: ".pi/extensions/equaxis-tui.ts", description: "Open Equaxis Command Palette (`/cmd`)" },
  { key: "f2", owner: ".pi/extensions/settings-panel.ts", description: "Open Equaxis Settings Center (`/config`)" },
  { key: "ctrl+o", owner: "Pi TUI", description: "Expand or collapse tool output and thinking blocks" },
  { key: "alt+s", owner: "Pi TUI", description: "Stash or restore current prompt draft" },
  { key: "escape", owner: "Pi TUI", description: "Abort active generation or close overlay" },
  { key: "ctrl+c", owner: "Pi TUI", description: "Cancel active turn / exit CLI" }
];

function readJson(absPath) {
  return JSON.parse(fs.readFileSync(absPath, "utf8").replace(/^\uFEFF/, ""));
}

async function importRepoModule(repoRoot, relPath) {
  const candidate = path.join(repoRoot, relPath);
  const resolved = fs.existsSync(candidate) ? candidate : path.join(DEFAULT_ROOT, relPath);
  const url = pathToFileURL(resolved);
  if (path.resolve(repoRoot) !== path.resolve(DEFAULT_ROOT) && fs.existsSync(candidate)) {
    const st = fs.statSync(resolved);
    url.searchParams.set("v", `${st.mtimeMs}-${st.size}`);
  }
  return import(url.href);
}

function escapeCell(text) {
  return String(text ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/\r?\n+/g, " ")
    .replace(/\|/g, "\\|")
    .trim();
}

function formatCodeList(items, emptyLabel = "—") {
  if (!Array.isArray(items) || items.length === 0) return emptyLabel;
  return items.map((item) => `\`${item}\``).join(", ");
}

function formatDefaultValue(value) {
  if (value === undefined) return "*(optional)*";
  if (typeof value === "string") return value === "" ? '`""`' : `\`${JSON.stringify(value)}\``;
  if (typeof value === "number" || typeof value === "boolean" || value === null) return `\`${String(value)}\``;
  if (Array.isArray(value)) {
    if (value.length === 0) return "`[]`";
    const json = JSON.stringify(value);
    return json.length <= 64 ? `\`${json}\`` : `\`${json.slice(0, 61)}...\``;
  }
  const json = JSON.stringify(value);
  return json.length <= 64 ? `\`${json}\`` : `\`${json.slice(0, 61)}...\``;
}

function formatSchemaConstraints(schema) {
  if (!schema || typeof schema !== "object") return "any";
  const parts = [];
  if (Object.hasOwn(schema, "const")) {
    parts.push(`const \`${JSON.stringify(schema.const)}\``);
  } else if (Array.isArray(schema.enum)) {
    parts.push(`enum: ${schema.enum.map((v) => `\`${JSON.stringify(v)}\``).join(" \\| ")}`);
  } else if (Array.isArray(schema.type)) {
    parts.push(schema.type.join(" \\| "));
  } else if (schema.type === "array") {
    const itemType = schema.items?.type ?? "any";
    parts.push(`array<${Array.isArray(itemType) ? itemType.join("\\|") : itemType}>`);
  } else if (schema.type) {
    parts.push(String(schema.type));
  } else {
    parts.push("any");
  }

  const bounds = [];
  if (schema.minimum !== undefined) bounds.push(`min ${schema.minimum}`);
  if (schema.maximum !== undefined) bounds.push(`max ${schema.maximum}`);
  if (schema.minLength !== undefined) bounds.push(`minLen ${schema.minLength}`);
  if (schema.maxLength !== undefined) bounds.push(`maxLen ${schema.maxLength}`);
  if (bounds.length > 0) parts.push(`(${bounds.join(", ")})`);
  if (schema.deprecated) parts.push("*(deprecated)*");
  return parts.join(" ");
}

function inferTypeFromDefault(value) {
  if (Array.isArray(value)) return "array";
  if (value === null) return "null";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function isPlainObject(val) {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

function collectConfigRows({ schemaNode, defaultNode, prefix = "", requiredSet = new Set(), sectionMetaMap }) {
  const rows = [];
  const schemaProps = isPlainObject(schemaNode?.properties) ? schemaNode.properties : null;
  const defaultObj = isPlainObject(defaultNode) ? defaultNode : null;
  const keys = [];
  const seen = new Set();

  if (schemaProps) {
    for (const k of Object.keys(schemaProps)) {
      if (!seen.has(k)) {
        seen.add(k);
        keys.push(k);
      }
    }
  }
  if (defaultObj) {
    for (const k of Object.keys(defaultObj)) {
      if (!seen.has(k)) {
        seen.add(k);
        keys.push(k);
      }
    }
  }

  for (const key of keys) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    const childSchema = schemaProps?.[key];
    const hasDefault = defaultObj ? Object.hasOwn(defaultObj, key) : false;
    const childDefault = hasDefault ? defaultObj[key] : undefined;
    const isRequired = requiredSet.has(key);

    const hasNestedProps = isPlainObject(childSchema?.properties);
    const isDynamicMap =
      childSchema?.type === "object" &&
      !hasNestedProps &&
      Boolean(childSchema.additionalProperties);
    const shouldRecurseDefault =
      !childSchema &&
      isPlainObject(childDefault) &&
      Object.keys(childDefault).length > 0 &&
      key !== "env" &&
      key !== "headers";

    if (hasNestedProps || shouldRecurseDefault) {
      const childRequired = new Set(Array.isArray(childSchema?.required) ? childSchema.required : []);
      rows.push(
        ...collectConfigRows({
          schemaNode: childSchema ?? null,
          defaultNode: childDefault,
          prefix: fullKey,
          requiredSet: childRequired,
          sectionMetaMap
        })
      );
      continue;
    }

    const typeText = childSchema
      ? formatSchemaConstraints(childSchema)
      : isDynamicMap
        ? "object (map)"
        : inferTypeFromDefault(childDefault);
    const meta = sectionMetaMap.get(fullKey);
    const notes = [];
    if (isRequired) notes.push("Required");
    if (childSchema?.deprecated) notes.push("Deprecated");
    if (meta?.hotReload === false) notes.push("Restart/reload required");
    if (meta?.description) notes.push(meta.description);

    rows.push({
      key: fullKey,
      typeText,
      defaultText: formatDefaultValue(childDefault),
      notes: notes.length > 0 ? escapeCell(notes.join(" · ")) : "—"
    });
  }

  return rows;
}

function buildCliReferenceMarkdown({
  knownSubcommands,
  helpTopics,
  runtimeProfiles,
  contracts,
  scannedCommands,
  scannedShortcuts
}) {
  const lines = [
    "<!-- AUTO-GENERATED by scripts/generate-docs.mjs; run `npm run docs:gen` to regenerate. -->",
    "",
    "# Equaxis CLI Reference",
    "",
    "Authoritative CLI, runtime profile, extension contract, slash command, and keyboard shortcut reference generated directly from source.",
    "",
    "Sources of truth: `src/cli-subcommands.mjs`, `src/cli-help.mjs`, `src/runtime-profiles.mjs`, `.pi/extensions/contracts.json`, and AST-scanned `.pi/extensions/*.ts` registrations.",
    "",
    "---",
    "",
    "## 1. Entrypoints & Global Flags",
    "",
    "```bash",
    "equaxis [prompt]                  # Launch interactive TUI 2.0 or send an initial prompt",
    "equaxis <command> [options]       # Run an Equaxis local management subcommand",
    "npm run equaxis -- [args]         # Run from a source checkout",
    "```",
    "",
    "| Flag | Description |",
    "|---|---|",
    "| `--profile <name>` | Select runtime profile (`raw` \\| `minimal` \\| `standard` \\| `full`); overrides `EQUAXIS_PROFILE` and `.equaxis/equaxis.json` |",
    "| `-p, --prompt <text>` | Pass an explicit prompt without subcommand ambiguity (also `--prompt=<text>`) |",
    "| `--mode <mode>` | Execution mode: `interactive` \\| `json` \\| `rpc` \\| `print` |",
    "| `--acp` | Start Equaxis as an Agent Client Protocol (ACP) stdio server |",
    "| `--doctor` | Run startup, contract, sandbox, credential, and extension-trust health checks |",
    "| `--diagnostics` | Export redacted telemetry and doctor diagnostic bundle |",
    "| `--json` | Emit machine-readable JSON without ANSI banners |",
    "| `--no-banner` | Suppress the startup geometric banner |",
    "| `-v, --version` | Print Equaxis and Node.js versions |",
    "| `-h, --help` | Show CLI overview or `equaxis <command> --help` |",
    "",
    "Exit codes: `0` success, `1` runtime/command failure, `2` invalid CLI usage or Levenshtein `<= 2` subcommand typo guard (`did you mean ...?`).",
    "",
    "---",
    "",
    "## 2. CLI Subcommands (`KNOWN_SUBCOMMANDS` & `HELP_TOPICS`)",
    "",
    `Registered subcommands (${knownSubcommands.length}): ${formatCodeList(knownSubcommands)}.`,
    ""
  ];

  const covered = new Set();
  for (const group of GROUP_ORDER) {
    const entries = Object.entries(helpTopics).filter(([, meta]) => meta?.group === group);
    if (entries.length === 0) continue;
    lines.push(`### ${group}`, "", "| Subcommand | Usage | Summary | Examples |", "|---|---|---|---|");
    for (const [cmd, meta] of entries) {
      covered.add(cmd);
      const examples = Array.isArray(meta.examples) && meta.examples.length > 0
        ? meta.examples.map((ex) => `\`${ex}\``).join("<br />")
        : "—";
      lines.push(
        `| \`${cmd}\` | \`${escapeCell(meta.usage)}\` | ${escapeCell(meta.summary)} | ${examples} |`
      );
    }
    lines.push("");
  }

  const uncovered = knownSubcommands.filter((cmd) => !covered.has(cmd));
  if (uncovered.length > 0) {
    lines.push("### Additional Subcommands", "");
    for (const cmd of uncovered) {
      lines.push(`- \`${cmd}\``);
    }
    lines.push("");
  }

  lines.push(
    "### Extended Subcommand Actions",
    "",
    "- `equaxis ext init <name> [--dir <path>] [--force] [--json]` — Scaffold `<name>.ts`, `<name>.contract.json`, and `<name>.test.mjs`.",
    "- `equaxis ext validate [target] [--host-root <dir>] [--pi-version <ver>] [--json]` — Validate schema, `<= 800`-line limit, command/shortcut collisions, AST permissions, and Pi compatibility matrix.",
    "- `equaxis ext pack [target] [--out-dir <dir>] [--json]` — Fail-closed validate and pack deterministic `<id>-<version>.equaxis-ext.json.gz` with SHA-256 digests.",
    "- `equaxis hub <start|stop|status|attach|detach|rotate-log>` — Manage the detached loopback Hub Daemon (`127.0.0.1:30143` default, `X-Equaxis-Token`).",
    "- `equaxis runtime <dashboard|status|ssh|pr>` — Inspect doctor dashboard, dry-run SSH remote workspace status, or current branch PR status.",
    "",
    "---",
    "",
    "## 3. Runtime Profiles (`src/runtime-profiles.mjs`)",
    "",
    "Profiles filter optional extensions (`degrade`). Unless `raw` is chosen, `fatal` core contracts (`provider`, `reliability`) always load.",
    "",
    "| Profile | Explicit Extension IDs (`RUNTIME_PROFILES`) | Resolution Rule |",
    "|---|---|---|"
  );

  for (const [name, profile] of Object.entries(runtimeProfiles)) {
    const idsText = profile.extensionIds === null
      ? "All manifest contracts (`null`)"
      : formatCodeList(profile.extensionIds, "`[]` (none)");
    const rule = name === "raw"
      ? "Returns `null` (`0` Equaxis extensions)"
      : name === "full"
        ? "Loads all contracts in `.pi/extensions/contracts.json` minus `extensions.disabled`"
        : "Loads `fatal` contracts + listed IDs + `extensions.enabled` minus `extensions.disabled`";
    lines.push(`| \`${name}\` | ${idsText} | ${rule} |`);
  }

  lines.push(
    "",
    "---",
    "",
    "## 4. Extension Contracts (`.pi/extensions/contracts.json`)",
    "",
    `Manifest ` +
      `\`schemaVersion: ${contracts.schemaVersion}\`, ` +
      `\`manifestVersion: ${contracts.manifestVersion ?? 1}\`, ` +
      `\`piRange: "${contracts.piRange ?? "*"}"\`, ` +
      `\`${(contracts.extensions ?? []).length}\` contracted extensions.`,
    "",
    "| Extension ID | Entry | Failure Mode | Tools | Commands |",
    "|---|---|---|---|---|"
  );

  for (const ext of contracts.extensions ?? []) {
    const provides = Array.isArray(ext.provides) ? ext.provides : [];
    const tools = provides.filter((p) => p.startsWith("tool:")).map((p) => p.slice(5));
    const cmds = provides.filter((p) => p.startsWith("command:")).map((p) => `/${p.slice(8)}`);
    lines.push(
      `| \`${ext.id}\` | \`${escapeCell(ext.entry)}\` | \`${ext.failureMode}\` | ${formatCodeList(tools)} | ${formatCodeList(cmds)} |`
    );
  }

  const commandMap = new Map();
  for (const item of scannedCommands) {
    if (!item.name || item.dynamic) continue;
    if (!commandMap.has(item.name)) {
      commandMap.set(item.name, { name: item.name, owner: item.ownerExtension, source: "AST" });
    }
  }
  for (const ext of contracts.extensions ?? []) {
    for (const cap of ext.provides ?? []) {
      if (typeof cap === "string" && cap.startsWith("command:")) {
        const name = cap.slice(8);
        if (!commandMap.has(name)) {
          commandMap.set(name, { name, owner: `.pi/extensions/${ext.entry}`, source: "contracts.json" });
        }
      }
    }
  }
  const sortedCommands = [...commandMap.values()].sort((a, b) => a.name.localeCompare(b.name));

  lines.push(
    "",
    "---",
    "",
    "## 5. Interactive Slash Commands & Keyboard Shortcuts",
    "",
    `Total extension slash commands discovered (${sortedCommands.length}):`,
    "",
    "| Slash Command | Owner Extension | Discovery |",
    "|---|---|---|"
  );

  for (const cmd of sortedCommands) {
    lines.push(`| \`/${cmd.name}\` | \`${escapeCell(cmd.owner)}\` | ${cmd.source} |`);
  }

  const shortcutRows = new Map();
  for (const sc of scannedShortcuts) {
    if (!sc.name || sc.dynamic) continue;
    const key = sc.name.toLowerCase();
    const builtin = BUILTIN_TUI_SHORTCUTS.find((b) => b.key === key);
    shortcutRows.set(key, {
      key,
      owner: sc.ownerExtension,
      description: builtin?.description ?? "Registered via `pi.registerShortcut`"
    });
  }
  for (const b of BUILTIN_TUI_SHORTCUTS) {
    if (!shortcutRows.has(b.key)) shortcutRows.set(b.key, b);
  }

  lines.push("", "### Keyboard Shortcuts", "", "| Shortcut | Owner / Layer | Action |", "|---|---|---|");
  for (const sc of shortcutRows.values()) {
    lines.push(`| \`${sc.key}\` | \`${escapeCell(sc.owner)}\` | ${escapeCell(sc.description)} |`);
  }

  lines.push("");
  return `${lines.join("\n")}`;
}

function buildConfigReferenceMarkdown({ schema, defaults, configSections }) {
  const sectionMetaMap = new Map();
  for (const sec of configSections ?? []) {
    for (const item of sec.keys ?? []) {
      if (item?.key) sectionMetaMap.set(item.key, item);
    }
  }

  const lines = [
    "<!-- AUTO-GENERATED by scripts/generate-docs.mjs; run `npm run docs:gen` to regenerate. -->",
    "",
    "# Equaxis Configuration Reference",
    "",
    "Authoritative configuration reference generated directly from `.pi/equaxis.schema.json` and `src/config/defaults.mjs` (`DEFAULT_EQUAXIS_CONFIG`).",
    "",
    "---",
    "",
    "## 1. Configuration Layers & Precedence",
    "",
    "Equaxis resolves unified configuration (`schemaVersion: 1`) from lowest to highest priority (`src/equaxis-config.mjs`):",
    "",
    "1. **Built-in Defaults**: `DEFAULT_EQUAXIS_CONFIG` in `src/config/defaults.mjs`.",
    "2. **Bundled Package Defaults**: `<packageRoot>/.pi/equaxis.json` (when running against an external workspace).",
    "3. **Global User Config**: `~/.equaxis/config.json` (shared across workspaces).",
    "4. **Project Config**: `<workspace>/.equaxis/equaxis.json` (highest file precedence; falls back to legacy `.pi/equaxis.json`).",
    "",
    "### Merge & Validation Rules",
    "",
    "- **Fail-Closed Unknown Keys**: `mergeConfig` rejects unknown keys at load time so typos fail fast instead of silently drifting.",
    "- **Safety Array Union Merge**: `reliability.protectPaths`, `reliability.approval.externalEditRoots`, and `reliability.commandAllowlist.extraCommands` merge by union (`unionArrays`), ensuring custom entries never accidentally drop built-in protections.",
    "- **Model Settings Separation**: Primary model selection (`defaultProvider`, `defaultModel`, `defaultThinkingLevel`, `enabledModels`) lives in user `~/.equaxis/agent/settings.json` (or `$EQUAXIS_AGENT_DIR/settings.json`, migrating cleanly from legacy `~/.pi/agent/settings.json`) and optional workspace `<cwd>/.equaxis/settings.json`. Repository `.pi/settings.json` must remain free of `defaultProvider`/`defaultModel`.",
    "- **CLI Inspection & Migration**:",
    "  ```bash",
    "  equaxis config view --json        # Inspect resolved layers and effective config",
    "  equaxis config migrate            # Dry-run schema v0 -> v1 and deprecated-field migration",
    "  equaxis config migrate --write    # Apply migration cleanly to .equaxis/equaxis.json",
    "  ```",
    "",
    "---",
    "",
    "## 2. Unified Config Schema & Defaults (`.equaxis/equaxis.json`)",
    ""
  ];

  const topKeys = [];
  const seenTop = new Set();
  for (const k of Object.keys(schema.properties ?? {})) {
    if (!seenTop.has(k)) {
      seenTop.add(k);
      topKeys.push(k);
    }
  }
  for (const k of Object.keys(defaults ?? {})) {
    if (!seenTop.has(k)) {
      seenTop.add(k);
      topKeys.push(k);
    }
  }

  for (const topKey of topKeys) {
    const schemaProp = schema.properties?.[topKey];
    const defaultVal = defaults?.[topKey];
    const hasNestedSchema = isPlainObject(schemaProp?.properties);
    const hasNestedDefault = isPlainObject(defaultVal) && Object.keys(defaultVal).length > 0;

    if (!hasNestedSchema && !hasNestedDefault) {
      lines.push(
        `### \`${topKey}\``,
        "",
        "| Key | Type / Constraints | Default | Notes |",
        "|---|---|---|---|",
        `| \`${topKey}\` | ${formatSchemaConstraints(schemaProp)} | ${formatDefaultValue(defaultVal)} | ${(schema.required ?? []).includes(topKey) ? "Required" : "—"} |`,
        ""
      );
      continue;
    }

    const rows = collectConfigRows({
      schemaNode: schemaProp ?? null,
      defaultNode: defaultVal,
      prefix: topKey,
      requiredSet: new Set(Array.isArray(schemaProp?.required) ? schemaProp.required : []),
      sectionMetaMap
    });
    lines.push(
      `### \`${topKey}\``,
      "",
      "| Key | Type / Constraints | Default | Notes |",
      "|---|---|---|---|"
    );
    for (const row of rows) {
      lines.push(`| \`${row.key}\` | ${row.typeText} | ${row.defaultText} | ${row.notes} |`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

function normalizeEol(text) {
  return String(text ?? "").replace(/\r\n/g, "\n");
}

/**
 * 幂等生成 `docs/CLI_REFERENCE.md` 与 `docs/CONFIG_REFERENCE.md` 并支持 `--write` / `--check`。
 */
export async function generateDocs({ repoRoot = DEFAULT_ROOT, write = false } = {}) {
  const resolvedRoot = path.resolve(repoRoot);
  const contractsPath = fs.existsSync(path.join(resolvedRoot, ".pi/extensions/contracts.json"))
    ? path.join(resolvedRoot, ".pi/extensions/contracts.json")
    : path.join(DEFAULT_ROOT, ".pi/extensions/contracts.json");
  const schemaPath = fs.existsSync(path.join(resolvedRoot, ".pi/equaxis.schema.json"))
    ? path.join(resolvedRoot, ".pi/equaxis.schema.json")
    : path.join(DEFAULT_ROOT, ".pi/equaxis.schema.json");

  const [subcommandsMod, helpMod, profilesMod, defaultsMod, sectionsMod] = await Promise.all([
    importRepoModule(resolvedRoot, "src/cli-subcommands.mjs"),
    importRepoModule(resolvedRoot, "src/cli-help.mjs"),
    importRepoModule(resolvedRoot, "src/runtime-profiles.mjs"),
    importRepoModule(resolvedRoot, "src/config/defaults.mjs"),
    importRepoModule(resolvedRoot, "src/config-sections.mjs")
  ]);

  const contracts = readJson(contractsPath);
  const schema = readJson(schemaPath);
  const scanRoot = fs.existsSync(path.join(resolvedRoot, ".pi", "extensions"))
    ? resolvedRoot
    : DEFAULT_ROOT;
  const scanned = scanExtensionCommandRegistrations({
    repoRoot: scanRoot,
    includeVendor: false,
    followLocalHelpers: true
  });

  const expectedCli = buildCliReferenceMarkdown({
    knownSubcommands: subcommandsMod.KNOWN_SUBCOMMANDS ?? [],
    helpTopics: helpMod.HELP_TOPICS ?? {},
    runtimeProfiles: profilesMod.RUNTIME_PROFILES ?? {},
    contracts,
    scannedCommands: scanned.commands ?? [],
    scannedShortcuts: scanned.shortcuts ?? []
  });

  const expectedConfig = buildConfigReferenceMarkdown({
    schema,
    defaults: defaultsMod.DEFAULT_EQUAXIS_CONFIG ?? {},
    configSections: sectionsMod.CONFIG_SECTIONS ?? []
  });

  const targets = [
    { relPath: CLI_REFERENCE_REL, expected: expectedCli },
    { relPath: CONFIG_REFERENCE_REL, expected: expectedConfig }
  ];

  const files = [];
  for (const item of targets) {
    const absPath = path.join(resolvedRoot, item.relPath);
    const exists = fs.existsSync(absPath);
    const actual = exists ? normalizeEol(fs.readFileSync(absPath, "utf8")) : "";
    const changed = !exists || actual !== item.expected;
    if (write && changed) {
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, item.expected, "utf8");
    }
    files.push({
      relPath: item.relPath,
      path: absPath,
      exists,
      changed,
      written: Boolean(write && changed)
    });
  }

  const anyChanged = files.some((f) => f.changed);
  return {
    ok: write ? true : !anyChanged,
    repoRoot: resolvedRoot,
    write: Boolean(write),
    changed: anyChanged,
    files
  };
}

function parseCliArgs(argv = []) {
  let write = false;
  let check = false;
  let json = false;
  let repoRoot = DEFAULT_ROOT;

  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === "--write") write = true;
    else if (tok === "--check") check = true;
    else if (tok === "--json") json = true;
    else if (tok === "--root" && argv[i + 1]) repoRoot = path.resolve(argv[++i]);
    else if (tok.startsWith("--root=")) repoRoot = path.resolve(tok.slice("--root=".length));
    else throw new Error(`Unknown argument: ${tok}`);
  }
  if (write && check) throw new Error("Cannot pass both --write and --check");
  return { write, check: check || !write, json, repoRoot };
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(process.argv[1]));
  } catch {
    // catch-ok: realpath fallback to file URL comparison when argv[1] is a symlink or virtual path
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
})();

if (isEntrypoint) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const report = await generateDocs({ repoRoot: opts.repoRoot, write: opts.write });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else if (opts.write) {
      const updated = report.files.filter((f) => f.written).map((f) => f.relPath);
      process.stdout.write(
        updated.length > 0
          ? `generate-docs: updated ${updated.join(", ")}\n`
          : `generate-docs: OK (${report.files.length} files already up to date)\n`
      );
    } else if (report.ok) {
      process.stdout.write(`generate-docs: OK (${report.files.length} generated docs in sync)\n`);
    } else {
      const drifted = report.files.filter((f) => f.changed).map((f) => f.relPath);
      process.stderr.write(
        `generate-docs: OUT OF SYNC (${drifted.join(", ")}); run 'npm run docs:gen'\n`
      );
    }
    process.exitCode = report.ok ? 0 : 1;
  } catch (err) {
    process.stderr.write(`generate-docs: FAILED - ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
