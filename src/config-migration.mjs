import fs from "node:fs";
import path from "node:path";
import { loadEquaxisConfig, unifiedConfigPath } from "./equaxis-config.mjs";
import { resolveProjectConfigReadPath } from "#protocol/equaxis-paths";

const DEPRECATED_PYTHON_MEMORY_FIELDS = ["pythonCommand", "defaultWing", "defaultRoom", "requestTimeoutMs"];

function readJsonIfPresent(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function stableJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function collectDeprecatedNotices(raw) {
  const deprecatedRemoved = [];
  const notices = [];
  const mem = raw?.memory;
  if (mem && typeof mem === "object" && !Array.isArray(mem)) {
    for (const key of DEPRECATED_PYTHON_MEMORY_FIELDS) {
      if (Object.hasOwn(mem, key)) {
        deprecatedRemoved.push(`memory.${key}`);
      }
    }
    if (mem.backend === "native") {
      deprecatedRemoved.push("memory.backend=native");
      notices.push("Legacy memory.backend=\"native\" migrated to \"file\" (pure-Node 4-layer file memory).");
    }
    if (deprecatedRemoved.some((k) => k.startsWith("memory.") && k !== "memory.backend=native")) {
      notices.push(
        `Removed obsolete Python memory bridge fields (${deprecatedRemoved
          .filter((k) => k !== "memory.backend=native")
          .join(", ")}).`
      );
    }
  }
  const rel = raw?.reliability;
  if (rel && typeof rel === "object" && !Array.isArray(rel) && Object.hasOwn(rel, "eval")) {
    deprecatedRemoved.push("reliability.eval");
    notices.push("Removed obsolete reliability.eval fields (cohort, versionId).");
  }
  return { deprecatedRemoved, notices };
}

export function runConfigMigration(options = {}) {
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const readPath = resolveProjectConfigReadPath(projectRoot, "equaxis.json");
  const configPath = unifiedConfigPath(projectRoot);
  const before = readJsonIfPresent(readPath);
  const { deprecatedRemoved, notices } = collectDeprecatedNotices(before);
  const config = loadEquaxisConfig(projectRoot);
  const beforeText = before ? stableJson(before) : "";
  const afterText = stableJson(config);
  const changed = beforeText !== afterText || deprecatedRemoved.length > 0;
  const dryRun = options.dryRun !== false;
  if (!dryRun) {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, afterText, "utf8");
  }
  return {
    ok: true,
    path: configPath,
    dryRun,
    written: !dryRun,
    changed,
    schemaVersion: config.schemaVersion,
    deprecatedRemoved,
    notices,
    config
  };
}

export function formatConfigMigrationReport(report) {
  const lines = [
    "Equaxis config migration",
    `Path: ${report.path}`,
    `Schema: ${report.schemaVersion}`,
    `Changed: ${report.changed ? "yes" : "no"}`,
    `Written: ${report.written ? "yes" : "no"}`
  ];
  if (Array.isArray(report.deprecatedRemoved) && report.deprecatedRemoved.length > 0) {
    lines.push(`Removed legacy fields: ${report.deprecatedRemoved.join(", ")}`);
  }
  for (const notice of report.notices ?? []) {
    lines.push(`Notice: ${notice}`);
  }
  return lines.join("\n");
}
