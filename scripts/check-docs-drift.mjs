#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { generateDocs } from "./generate-docs.mjs";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const REQUIRED_HANDBOOK_DOCS = Object.freeze([
  "docs/INSTALL.md",
  "docs/QUICKSTART.md",
  "docs/CLI_REFERENCE.md",
  "docs/CONFIG_REFERENCE.md",
  "docs/DESKTOP_GUIDE.md",
  "docs/SWARM_AND_TODOS.md",
  "docs/HOOKS_AND_MCP.md",
  "docs/EXTENSION_DEV_GUIDE.md",
  "docs/TROUBLESHOOTING.md",
  "docs/UPGRADING.md",
  "docs/EXTENSION_COMPATIBILITY.md"
]);

export const REQUIRED_DOC_INDEX_LINKS = Object.freeze([
  ...REQUIRED_HANDBOOK_DOCS,
  "docs/history/README.md"
]);

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readUtf8(absPath) {
  return fs.readFileSync(absPath, "utf8").replace(/^\uFEFF/, "");
}

async function importRuntimeProfiles(repoRoot) {
  const candidate = path.join(repoRoot, "src", "runtime-profiles.mjs");
  const resolved = fs.existsSync(candidate) ? candidate : path.join(DEFAULT_ROOT, "src", "runtime-profiles.mjs");
  const url = pathToFileURL(resolved);
  if (path.resolve(repoRoot) !== path.resolve(DEFAULT_ROOT) && fs.existsSync(candidate)) {
    const st = fs.statSync(resolved);
    url.searchParams.set("v", `${st.mtimeMs}-${st.size}`);
  }
  const mod = await import(url.href);
  return mod.RUNTIME_PROFILES ?? {};
}

function walkFiles(dir, { excludeRelPrefixes = [] } = {}, baseRoot = dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(baseRoot, full).replace(/\\/g, "/");
    if (excludeRelPrefixes.some((p) => rel === p || rel.startsWith(`${p}/`))) continue;
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, { excludeRelPrefixes }, baseRoot));
    } else if (entry.isFile()) {
      out.push({ abs: full, rel });
    }
  }
  return out;
}

function extractMarkdownTableRow(markdown, rowKey) {
  const rowRe = new RegExp(`^\\|\\s*\`?${escapeRegex(rowKey)}\`?(?:\\s*\\*[（(][^）)]*[）)]\\*)?\\s*\\|.*$`, "m");
  const match = rowRe.exec(markdown);
  return match ? match[0] : null;
}

function extractDocumentationSection(markdown) {
  const marker = '<a id="documentation-map"></a>';
  const idx = markdown.indexOf(marker);
  if (idx === -1) return markdown;
  return markdown.slice(idx);
}

function checkPiBadgesAndVersion(readmeFiles, piVersion, violations) {
  if (!piVersion) {
    violations.push({
      rule: "pi-version-missing",
      file: "package.json",
      message: "package.json is missing dependencies['@earendil-works/pi-coding-agent']"
    });
    return;
  }

  const badgeRe = new RegExp(`pi%20kernel-${escapeRegex(piVersion)}-`, "i");
  const codeRe = new RegExp(`<code>@earendil-works/pi-coding-agent</code>\\s*<code>${escapeRegex(piVersion)}</code>`);

  for (const { rel, content } of readmeFiles) {
    if (!badgeRe.test(content)) {
      violations.push({
        rule: "pi-badge-drift",
        file: rel,
        message: `${rel} Pi badge does not match package.json @earendil-works/pi-coding-agent (${piVersion})`
      });
    }
    if (!codeRe.test(content)) {
      violations.push({
        rule: "pi-inline-version-drift",
        file: rel,
        message: `${rel} inline Pi version does not match ${piVersion}`
      });
    }
  }
}

function checkReadmeProfileTables(readmeFiles, runtimeProfiles, violations) {
  for (const { rel, content } of readmeFiles) {
    for (const requiredProfile of ["raw", "minimal", "standard", "full"]) {
      const row = extractMarkdownTableRow(content, requiredProfile);
      if (!row) {
        violations.push({
          rule: "readme-profile-missing",
          file: rel,
          message: `${rel} is missing Runtime Profile table row for "${requiredProfile}"`
        });
        continue;
      }
      if (requiredProfile === "minimal" || requiredProfile === "standard") {
        const expectedIds = runtimeProfiles?.[requiredProfile]?.extensionIds ?? [];
        for (const extId of expectedIds) {
          const tokenRe = new RegExp(`\`${escapeRegex(extId)}\``);
          if (!tokenRe.test(row)) {
            violations.push({
              rule: "readme-profile-drift",
              file: rel,
              message: `${rel} "${requiredProfile}" profile row is missing extension ID \`${extId}\` from src/runtime-profiles.mjs`
            });
          }
        }
      }
    }
  }
}

function checkDocsExistAndLinked(resolvedRoot, readmeFiles, violations) {
  for (const relDoc of REQUIRED_DOC_INDEX_LINKS) {
    const absDoc = path.join(resolvedRoot, relDoc);
    if (!fs.existsSync(absDoc) || !fs.statSync(absDoc).isFile()) {
      violations.push({
        rule: "missing-required-doc",
        file: relDoc,
        message: `Required documentation file is missing: ${relDoc}`
      });
    }
  }

  for (const { rel, content } of readmeFiles) {
    const navSection = extractDocumentationSection(content);
    for (const relDoc of REQUIRED_DOC_INDEX_LINKS) {
      const linkRe = new RegExp(`\\((?:\\./)?${escapeRegex(relDoc)}\\)`);
      if (!linkRe.test(navSection)) {
        violations.push({
          rule: "missing-readme-doc-link",
          file: rel,
          message: `${rel} documentation navigation is missing link to ${relDoc}`
        });
      }
    }
  }
}

function hasStalePi130Assertion(line) {
  if (/pi%20kernel-1\.3\.0/i.test(line)) return true;
  if (/<code>(?:@earendil-works\/)?pi-(?:coding-agent|ai|tui)<\/code>\s*<code>1\.3\.0<\/code>/i.test(line)) {
    return true;
  }
  const directPiMention = /\bPi(?:\s+内核|\s+核心内核|\s+kernel)?\s+`?1\.3\.0`?/i;
  if (directPiMention.test(line)) return true;

  const pkgMention = /@earendil-works\/pi-(?:coding-agent|ai|tui)[`'"\s:@]*1\.3\.0\b/i;
  if (pkgMention.test(line) && !/(?:>=|<=|>|<|\^|~)\s*1\.3\.0/.test(line)) {
    return true;
  }
  return false;
}

function checkActiveDocsHygiene(resolvedRoot, violations) {
  const rootDocs = ["README.md", "README.zh-CN.md", "CONTRIBUTING.md", "SECURITY.md", "SUPPORT.md"];
  const activeFiles = [];
  for (const rel of rootDocs) {
    const abs = path.join(resolvedRoot, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      activeFiles.push({ abs, rel });
    }
  }
  const docsFiles = walkFiles(
    path.join(resolvedRoot, "docs"),
    { excludeRelPrefixes: ["history"] },
    path.join(resolvedRoot, "docs")
  )
    .filter((item) => item.rel.endsWith(".md"))
    .map((item) => ({ abs: item.abs, rel: `docs/${item.rel}` }));

  activeFiles.push(...docsFiles);

  for (const { abs, rel } of activeFiles) {
    const lines = readUtf8(abs).split(/\r?\n/);
    lines.forEach((line, idx) => {
      const lineNo = idx + 1;
      if (hasStalePi130Assertion(line)) {
        violations.push({
          rule: "stale-pi-1.3.0",
          file: `${rel}:${lineNo}`,
          message: `Active doc contains stale Pi 1.3.0 badge or current-version assertion`
        });
      }
      if (line.includes(".pi/reliability.json")) {
        const isLegacyNote = /(?:legacy|deprecated|obsolete|migrate|migration|旧版|废弃|迁移)/i.test(line);
        const claimsPrimary = /(?:primary|main\s+config|主配置)/i.test(line);
        if (!isLegacyNote || claimsPrimary) {
          violations.push({
            rule: "stale-reliability-json",
            file: `${rel}:${lineNo}`,
            message: `Active doc references .pi/reliability.json as active/primary configuration`
          });
        }
      }
      if (line.includes("@equaxis/agent")) {
        violations.push({
          rule: "fake-package-name",
          file: `${rel}:${lineNo}`,
          message: `Active doc uses invalid package name "@equaxis/agent" (expected "equaxis-agent")`
        });
      }
    });
  }
}

function checkCommunityGovernance(resolvedRoot, violations) {
  const templates = [];
  const prTpl = path.join(resolvedRoot, ".github", "PULL_REQUEST_TEMPLATE.md");
  if (fs.existsSync(prTpl)) templates.push({ abs: prTpl, rel: ".github/PULL_REQUEST_TEMPLATE.md" });

  const issueDir = path.join(resolvedRoot, ".github", "ISSUE_TEMPLATE");
  for (const item of walkFiles(issueDir, {}, issueDir)) {
    templates.push({ abs: item.abs, rel: `.github/ISSUE_TEMPLATE/${item.rel}` });
  }

  for (const rootGov of ["CONTRIBUTING.md", "SECURITY.md", "SUPPORT.md"]) {
    const abs = path.join(resolvedRoot, rootGov);
    if (fs.existsSync(abs)) templates.push({ abs, rel: rootGov });
  }

  for (const { abs, rel } of templates) {
    const content = readUtf8(abs);
    if (/\bpytest\b/i.test(content)) {
      violations.push({
        rule: "template-stale-pytest",
        file: rel,
        message: `${rel} must not reference pytest`
      });
    }
    if (/python\s+version/i.test(content)) {
      violations.push({
        rule: "template-stale-python-version",
        file: rel,
        message: `${rel} must not contain "Python version" field`
      });
    }
  }

  const securityPath = path.join(resolvedRoot, "SECURITY.md");
  if (fs.existsSync(securityPath)) {
    const secText = readUtf8(securityPath);
    if (/Alternative:\s*open a draft issue titled\s*`?\[SECURITY\]`?/i.test(secText)) {
      violations.push({
        rule: "security-draft-issue-misleading",
        file: "SECURITY.md",
        message: "SECURITY.md still contains misleading '[SECURITY]' draft issue instruction; point to GitHub PVR"
      });
    }
  }

  for (const legacyTpl of ["bug_report.md", "feature_request.md"]) {
    const rel = `.github/ISSUE_TEMPLATE/${legacyTpl}`;
    if (fs.existsSync(path.join(resolvedRoot, rel))) {
      violations.push({
        rule: "legacy-md-issue-template",
        file: rel,
        message: `Legacy markdown template ${rel} should be removed in favor of YAML issue forms`
      });
    }
  }
  for (const reqTpl of ["config.yml", "bug_report.yml", "feature_request.yml"]) {
    const rel = `.github/ISSUE_TEMPLATE/${reqTpl}`;
    if (!fs.existsSync(path.join(resolvedRoot, rel))) {
      violations.push({
        rule: "missing-issue-template",
        file: rel,
        message: `Missing required issue template file: ${rel}`
      });
    }
  }
  if (!fs.existsSync(path.join(resolvedRoot, ".github", "CODEOWNERS"))) {
    violations.push({
      rule: "missing-codeowners",
      file: ".github/CODEOWNERS",
      message: "Missing .github/CODEOWNERS"
    });
  }
}

function checkNpmIgnoreRules(resolvedRoot, violations) {
  const npmIgnorePath = path.join(resolvedRoot, ".npmignore");
  if (!fs.existsSync(npmIgnorePath)) {
    violations.push({
      rule: "missing-npmignore",
      file: ".npmignore",
      message: "Missing .npmignore"
    });
    return;
  }
  const lines = readUtf8(npmIgnorePath)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));

  const hasHistoryExclude = lines.some((l) => l === "docs/history/" || l === "docs/history" || l === "docs/history/**");
  const hasChapter7Exclude = lines.some((l) => l.includes("CHAPTER_7_MODEL_POST_TRAINING_STUDY_GUIDE.md"));
  if (!hasHistoryExclude) {
    violations.push({
      rule: "npmignore-history-missing",
      file: ".npmignore",
      message: ".npmignore must exclude docs/history/"
    });
  }
  if (!hasChapter7Exclude) {
    violations.push({
      rule: "npmignore-chapter7-missing",
      file: ".npmignore",
      message: ".npmignore must exclude CHAPTER_7_MODEL_POST_TRAINING_STUDY_GUIDE.md"
    });
  }
}

/**
 * 校验文档与仓库源码/配置/包清单之间是否存在漂移或陈旧内容。
 *
 * @param {{ repoRoot?: string }} [options]
 */
export async function checkDocsDrift({ repoRoot = DEFAULT_ROOT } = {}) {
  const resolvedRoot = path.resolve(repoRoot);
  const violations = [];

  const pkgPath = path.join(resolvedRoot, "package.json");
  let piVersion = null;
  if (!fs.existsSync(pkgPath)) {
    violations.push({ rule: "missing-package-json", file: "package.json", message: "Missing package.json" });
  } else {
    try {
      const pkg = JSON.parse(readUtf8(pkgPath));
      piVersion = pkg?.dependencies?.["@earendil-works/pi-coding-agent"] ?? null;
    } catch (err) {
      violations.push({
        rule: "invalid-package-json",
        file: "package.json",
        message: `Failed to parse package.json: ${err instanceof Error ? err.message : String(err)}`
      });
    }
  }

  const readmeFiles = [];
  for (const rel of ["README.md", "README.zh-CN.md"]) {
    const abs = path.join(resolvedRoot, rel);
    if (!fs.existsSync(abs)) {
      violations.push({ rule: "missing-readme", file: rel, message: `Missing ${rel}` });
    } else {
      readmeFiles.push({ rel, abs, content: readUtf8(abs) });
    }
  }

  checkPiBadgesAndVersion(readmeFiles, piVersion, violations);

  const runtimeProfiles = await importRuntimeProfiles(resolvedRoot);
  checkReadmeProfileTables(readmeFiles, runtimeProfiles, violations);

  const genReport = await generateDocs({ repoRoot: resolvedRoot, write: false });
  for (const fileInfo of genReport.files) {
    if (fileInfo.changed) {
      violations.push({
        rule: "generated-docs-drift",
        file: fileInfo.relPath,
        message: `${fileInfo.relPath} is out of sync with source; run 'npm run docs:gen'`
      });
    }
  }

  checkDocsExistAndLinked(resolvedRoot, readmeFiles, violations);
  checkActiveDocsHygiene(resolvedRoot, violations);
  checkCommunityGovernance(resolvedRoot, violations);
  checkNpmIgnoreRules(resolvedRoot, violations);

  return {
    ok: violations.length === 0,
    repoRoot: resolvedRoot,
    violationCount: violations.length,
    violations
  };
}

function parseCliArgs(argv = []) {
  let json = false;
  let repoRoot = DEFAULT_ROOT;
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === "--json") json = true;
    else if (tok === "--root" && argv[i + 1]) repoRoot = path.resolve(argv[++i]);
    else if (tok.startsWith("--root=")) repoRoot = path.resolve(tok.slice("--root=".length));
    else throw new Error(`Unknown argument: ${tok}`);
  }
  return { json, repoRoot };
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(process.argv[1]));
  } catch {
    // catch-ok: realpath fallback to URL match when argv[1] is a symlink or virtual path
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
})();

if (isEntrypoint) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const report = await checkDocsDrift({ repoRoot: opts.repoRoot });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else if (report.ok) {
      process.stdout.write(`docs-drift: OK (0 violations)\n`);
    } else {
      for (const v of report.violations) {
        process.stderr.write(`[docs-drift] [${v.rule}] ${v.file}: ${v.message}\n`);
      }
      process.stderr.write(`docs-drift: FAILED (${report.violationCount} violation(s))\n`);
    }
    process.exitCode = report.ok ? 0 : 1;
  } catch (err) {
    process.stderr.write(`docs-drift: ERROR - ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
