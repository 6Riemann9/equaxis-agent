#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as acorn from "acorn";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const KERNEL_PACKAGES = new Set(["protocol", "sandbox", "memory", "observability"]);

/**
 * Desktop 主进程经 paths.ts::importRepoModule 允许按需桥接的根仓公共入口白名单。
 * 严禁绕过公开入口私引 packages/<pkg> 内部未导出实现文件。
 */
export const DESKTOP_IMPORT_REPO_MODULE_ALLOWLIST = new Set([
  "node_modules/@earendil-works/pi-coding-agent/dist/index.js",
  "packages/protocol/index.mjs",
  "packages/protocol/permission.mjs",
  "packages/protocol/sandbox-spec.mjs",
  "packages/protocol/teleport.mjs",
  "packages/protocol/hooks-schema.mjs",
  "packages/protocol/approval-events.mjs",
  "packages/protocol/workspace-events.mjs",
  "packages/protocol/pr-core.mjs",
  "packages/protocol/ssh-core.mjs",
  "packages/protocol/equaxis-paths.mjs",
  "packages/protocol/personal-space.mjs",
  "packages/protocol/pa-personal-sync.mjs",
  "packages/protocol/channel-gateway.mjs",
  "packages/protocol/schedule-spec.mjs",
  "packages/memory/index.mjs",
  "packages/observability/index.mjs",
  "packages/sandbox/index.mjs",
  "packages/sandbox/probe.mjs",
  "packages/sandbox/process-tree.mjs",
  "packages/sandbox/shadow-checkpoint.mjs",
  "packages/sandbox/worktree.mjs",
  "src/equaxis-config.mjs",
  "src/refine-store.mjs",
  "src/rsi-engine.mjs",
  "src/goal-state.mjs",
  "src/skill-lifecycle.mjs",
  "src/scheduled-tasks-store.mjs",
  "src/task-store.mjs",
  "src/checkpoint-manager.mjs",
  "src/swarm/swarm-client.mjs",
  "src/policy.mjs",
  "src/runtime-doctor.mjs",
  "src/approval-queue.mjs",
  "src/model-slots.mjs",
  "src/runtime-profiles.mjs",
  "src/extension-compat.mjs",
  "src/extension-marketplace.mjs",
  "src/extension-runtime-services.mjs",
  "src/companion-store.mjs",
  "src/browser-runtime.mjs",
  "src/pa-relay/config.mjs",
  "src/pa-relay/protocol.mjs",
  "src/pa-relay/session-store.mjs",
  "src/pa-relay/local-relay.mjs",
  "src/personal/index.mjs"
]);

function walkFiles(dir, { exts = /\.(mjs|js|cjs)$/, excludeDirs = new Set() } = {}) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", "dist", "target", ".git"].includes(entry.name)) continue;
    if (excludeDirs.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, { exts, excludeDirs }));
    } else if (entry.isFile() && exts.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * 保留字符串与换行符位置，移除 JS/TS 单行与块级注释，避免注释样例误触发扫描。
 */
function stripCommentsPreservingLines(code) {
  let out = "";
  let i = 0;
  let quote = null;
  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < code.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      out += "  ";
      i += 2;
      while (i < code.length && code[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < code.length && !(code[i] === "*" && code[i + 1] === "/")) {
        out += code[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      if (i < code.length) {
        out += "  ";
        i += 2;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

/**
 * 使用 acorn AST 解析 JS/MJS/CJS 模块中的所有静态 import、export-from 与字面量动态 import。
 */
export function extractModuleSpecifiers(code, _filePath = "<memory>") {
  const ast = acorn.parse(code, {
    ecmaVersion: "latest",
    sourceType: "module",
    locations: true
  });
  const specs = [];
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (
      (node.type === "ImportDeclaration" ||
        node.type === "ExportNamedDeclaration" ||
        node.type === "ExportAllDeclaration") &&
      node.source &&
      typeof node.source.value === "string"
    ) {
      specs.push({
        specifier: node.source.value,
        line: node.source.loc?.start?.line ?? node.loc?.start?.line ?? 1
      });
    } else if (
      node.type === "ImportExpression" &&
      node.source?.type === "Literal" &&
      typeof node.source.value === "string"
    ) {
      specs.push({
        specifier: node.source.value,
        line: node.source.loc?.start?.line ?? node.loc?.start?.line ?? 1
      });
    }
    for (const key of Object.keys(node)) {
      if (key === "loc" || key === "start" || key === "end") continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (const item of val) visit(item);
      } else if (val && typeof val === "object" && typeof val.type === "string") {
        visit(val);
      }
    }
  };
  visit(ast);
  return specs;
}

/**
 * 对 TS/TSX 文件做轻量 import / export-from / 动态 import() 及 importRepoModule() 字面量扫描。
 */
export function extractTsModuleSpecifiers(code) {
  const clean = stripCommentsPreservingLines(code);
  const specs = [];

  // 1. import ... from "..." / export ... from "..."
  const fromRe = /\b(?:import|export)\b[\s\S]*?\bfrom\s*(['"])([^'"\r\n]+)\1/g;
  let match;
  while ((match = fromRe.exec(clean)) !== null) {
    specs.push({ specifier: match[2], line: lineNumberAt(clean, match.index), kind: "import" });
  }

  // 2. 副作用导入 import "..."
  const sideEffectRe = /(?:^|[;\r\n])\s*import\s*(?:type\s+)?(['"])([^'"\r\n]+)\1/g;
  while ((match = sideEffectRe.exec(clean)) !== null) {
    specs.push({ specifier: match[2], line: lineNumberAt(clean, match.index), kind: "import" });
  }

  // 3. 动态 import("...")
  const dynamicImportRe = /\bimport\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/g;
  while ((match = dynamicImportRe.exec(clean)) !== null) {
    specs.push({ specifier: match[2], line: lineNumberAt(clean, match.index), kind: "dynamic-import" });
  }

  // 4. Desktop 主进程 importRepoModule<...>("...") 跨仓动态调用扫描（支持多行泛型嵌套）
  const callRe = /\bimportRepoModule\b/g;
  while ((match = callRe.exec(clean)) !== null) {
    const startIdx = match.index;
    const prefix = clean.slice(Math.max(0, startIdx - 48), startIdx);
    // 跳过 import/export 声明与函数定义本身
    if (/(?:function\s+|import\s+\{[^}]*|export\s+\{[^}]*)$/.test(prefix)) continue;

    let cursor = startIdx + "importRepoModule".length;
    while (cursor < clean.length && /\s/.test(clean[cursor])) cursor += 1;
    if (clean[cursor] === "<") {
      let depth = 1;
      cursor += 1;
      let q = null;
      while (cursor < clean.length && depth > 0) {
        const ch = clean[cursor];
        if (q) {
          if (ch === "\\" && cursor + 1 < clean.length) {
            cursor += 2;
            continue;
          }
          if (ch === q) q = null;
        } else if (ch === "'" || ch === '"' || ch === "`") {
          q = ch;
        } else if (ch === "<") {
          depth += 1;
        } else if (ch === ">" && clean[cursor - 1] !== "=") {
          depth -= 1;
        }
        cursor += 1;
      }
      while (cursor < clean.length && /\s/.test(clean[cursor])) cursor += 1;
    }

    if (clean[cursor] !== "(") continue;
    cursor += 1;
    while (cursor < clean.length && /\s/.test(clean[cursor])) cursor += 1;
    const line = lineNumberAt(clean, startIdx);
    const quoteChar = clean[cursor];
    if (quoteChar === "'" || quoteChar === '"') {
      const endQuote = clean.indexOf(quoteChar, cursor + 1);
      if (endQuote !== -1 && !clean.slice(cursor + 1, endQuote).includes("\n")) {
        specs.push({
          specifier: clean.slice(cursor + 1, endQuote),
          line,
          kind: "importRepoModule"
        });
        continue;
      }
    }
    specs.push({
      specifier: "<non-literal>",
      line,
      kind: "importRepoModule-dynamic"
    });
  }

  return specs;
}

function ownerPackageOfRel(relPath) {
  const norm = relPath.replace(/\\/g, "/");
  const match = /^packages\/([^/]+)\//.exec(norm);
  if (match) return match[1];
  if (norm.startsWith("scripts/")) return "__scripts__";
  if (norm.startsWith("src/")) return "__src__";
  if (norm.startsWith(".pi/extensions/")) return "__extensions__";
  if (norm.startsWith("desktop/src/")) return "__desktop__";
  return "__other__";
}

function readPackageImports(repoRoot) {
  const pkgFile = path.join(repoRoot, "package.json");
  if (!fs.existsSync(pkgFile)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
    return parsed?.imports && typeof parsed.imports === "object" ? parsed.imports : {};
  } catch {
    return null;
  }
}

function matchImportPattern(specifier, importsMap) {
  if (!importsMap) return null;
  const pickTarget = (val) => {
    if (typeof val === "string") return val;
    if (val && typeof val === "object") {
      return val.node ?? val.import ?? val.default ?? null;
    }
    return null;
  };
  if (Object.hasOwn(importsMap, specifier)) {
    const target = pickTarget(importsMap[specifier]);
    return target ? { matchedKey: specifier, relTarget: target } : null;
  }
  for (const [pattern, val] of Object.entries(importsMap)) {
    const starIdx = pattern.indexOf("*");
    if (starIdx === -1) continue;
    const prefix = pattern.slice(0, starIdx);
    const suffix = pattern.slice(starIdx + 1);
    if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
    const wildcard = specifier.slice(prefix.length, specifier.length - suffix.length);
    if (!wildcard) continue;
    const targetPattern = pickTarget(val);
    if (!targetPattern) continue;
    const starTargetIdx = targetPattern.indexOf("*");
    return {
      matchedKey: pattern,
      relTarget:
        starTargetIdx === -1
          ? targetPattern
          : `${targetPattern.slice(0, starTargetIdx)}${wildcard}${targetPattern.slice(starTargetIdx + 1)}`
    };
  }
  return null;
}

function resolveImportTarget(fromFile, specifier, repoRoot, importsMap) {
  if (specifier.startsWith("#")) {
    const parts = specifier.slice(1).split("/");
    const pkg = parts[0];
    const sub = parts.slice(1).join("/");
    const fallbackFile = sub
      ? path.resolve(repoRoot, "packages", pkg, `${sub}.mjs`)
      : path.resolve(repoRoot, "packages", pkg, "index.mjs");
    const mapped = matchImportPattern(specifier, importsMap);
    const targetFile = mapped ? path.resolve(repoRoot, mapped.relTarget) : fallbackFile;
    return {
      kind: "subpath",
      pkg,
      declaredInPackageJson: importsMap === null ? true : Boolean(mapped),
      targetFile
    };
  }
  if (specifier.startsWith(".")) {
    const targetFile = path.resolve(path.dirname(fromFile), specifier);
    const rel = path.relative(repoRoot, targetFile).replace(/\\/g, "/");
    return {
      kind: "relative",
      pkg: ownerPackageOfRel(rel),
      relPath: rel,
      targetFile
    };
  }
  return { kind: "external", specifier };
}

/**
 * 校验 packages/* 微内核单向无环边界，并扩围审计 scripts/、src/、.pi/extensions/ 与 desktop/src/。
 */
export function checkArchitectureDeps({ repoRoot = DEFAULT_ROOT } = {}) {
  const resolvedRoot = path.resolve(repoRoot);
  const importsMap = readPackageImports(resolvedRoot);

  const files = [
    ...walkFiles(path.join(resolvedRoot, "packages"), { exts: /\.(mjs|js|cjs)$/ }),
    ...walkFiles(path.join(resolvedRoot, "scripts"), { exts: /\.(mjs|js|cjs)$/ }),
    ...walkFiles(path.join(resolvedRoot, "src"), { exts: /\.(mjs|js|cjs)$/ }),
    ...walkFiles(path.join(resolvedRoot, ".pi", "extensions"), {
      exts: /\.(ts|tsx|mjs|js|cjs)$/,
      excludeDirs: new Set(["vendor"])
    }),
    ...walkFiles(path.join(resolvedRoot, "desktop", "src"), { exts: /\.(ts|tsx|mjs|js|cjs)$/ })
  ];

  const violations = [];
  const pkgGraph = new Map();
  const ensureNode = (pkg) => {
    if (!pkgGraph.has(pkg)) pkgGraph.set(pkg, new Set());
    return pkgGraph.get(pkg);
  };

  for (const absFile of files) {
    const relFile = path.relative(resolvedRoot, absFile).replace(/\\/g, "/");
    const owner = ownerPackageOfRel(relFile);
    const isKernelPkg = !owner.startsWith("__") && (KERNEL_PACKAGES.has(owner) || relFile.startsWith("packages/"));
    if (isKernelPkg) ensureNode(owner);

    let code = "";
    try {
      code = fs.readFileSync(absFile, "utf8");
    } catch (err) {
      violations.push({
        file: relFile,
        line: 1,
        specifier: "",
        reason: `Unreadable file: ${err instanceof Error ? err.message : String(err)}`
      });
      continue;
    }

    let specs = [];
    try {
      if (/\.(ts|tsx)$/.test(absFile)) {
        specs = extractTsModuleSpecifiers(code);
      } else {
        specs = extractModuleSpecifiers(code, relFile);
      }
    } catch (err) {
      violations.push({
        file: relFile,
        line: 1,
        specifier: "",
        reason: `AST parse failure: ${err instanceof Error ? err.message : String(err)}`
      });
      continue;
    }

    for (const item of specs) {
      const { specifier, line, kind: callKind } = item;

      // Desktop 动态 importRepoModule 白名单检查
      if (callKind === "importRepoModule-dynamic") {
        violations.push({
          file: relFile,
          line,
          specifier,
          reason: "Desktop importRepoModule() must use a static string literal in the approved allowlist"
        });
        continue;
      }
      if (callKind === "importRepoModule") {
        const normalizedSpec = specifier.replace(/\\/g, "/").replace(/^\.\//, "");
        if (!DESKTOP_IMPORT_REPO_MODULE_ALLOWLIST.has(normalizedSpec)) {
          violations.push({
            file: relFile,
            line,
            specifier,
            reason: `Desktop importRepoModule("${normalizedSpec}") is forbidden outside the approved public bridge allowlist`
          });
        }
        continue;
      }

      const target = resolveImportTarget(absFile, specifier, resolvedRoot, importsMap);
      if (target.kind === "external") continue;

      if (isKernelPkg) {
        // packages/* 内部禁止相对路径逃逸到其他 packages/* 或 src/ 或 desktop/
        if (target.kind === "relative") {
          if (target.pkg !== owner) {
            violations.push({
              file: relFile,
              line,
              specifier,
              reason: `packages/${owner} must not relative-import "${target.relPath}" outside its own package boundary`
            });
          }
          continue;
        }

        // #subpath 规则校验
        if (target.kind === "subpath") {
          if (owner === "protocol") {
            violations.push({
              file: relFile,
              line,
              specifier,
              reason: `packages/protocol must be zero-dependency across internal packages (forbidden import: "${specifier}")`
            });
            continue;
          }
          if (["sandbox", "memory", "observability"].includes(owner)) {
            if (target.pkg !== "protocol") {
              violations.push({
                file: relFile,
                line,
                specifier,
                reason: `packages/${owner} may only import #protocol/* (forbidden parallel dependency: "${specifier}")`
              });
              continue;
            }
          }
          if (importsMap !== null && !target.declaredInPackageJson) {
            violations.push({
              file: relFile,
              line,
              specifier,
              reason: `Undeclared package subpath import "${specifier}" in package.json#imports`
            });
            continue;
          }
          if (importsMap !== null && !fs.existsSync(target.targetFile)) {
            violations.push({
              file: relFile,
              line,
              specifier,
              reason: `Broken package subpath import "${specifier}" (target not found: ${path.relative(resolvedRoot, target.targetFile).replace(/\\/g, "/")})`
            });
            continue;
          }
          if (target.pkg !== owner) {
            ensureNode(owner).add(target.pkg);
          }
        }
        continue;
      }

      // 外围层：scripts/、src/、.pi/extensions/、desktop/src/
      if (target.kind === "subpath") {
        if (importsMap !== null && !target.declaredInPackageJson) {
          violations.push({
            file: relFile,
            line,
            specifier,
            reason: `Undeclared package subpath import "${specifier}" in package.json#imports`
          });
        } else if (importsMap !== null && !fs.existsSync(target.targetFile)) {
          violations.push({
            file: relFile,
            line,
            specifier,
            reason: `Broken package subpath import "${specifier}" (target not found: ${path.relative(resolvedRoot, target.targetFile).replace(/\\/g, "/")})`
          });
        }
        continue;
      }

      if (target.kind === "relative") {
        // 严禁任何外围模块直接相对路径私引 packages/<pkg>/*.mjs
        if (target.relPath.startsWith("packages/")) {
          const pkgName = target.pkg && !target.pkg.startsWith("__") ? target.pkg : "protocol";
          violations.push({
            file: relFile,
            line,
            specifier,
            reason: `relative-import to "${target.relPath}" is forbidden outside packages/; use #${pkgName} subpath import instead`
          });
          continue;
        }

        // desktop/src 严禁静态相对导入根仓 src/ 或 .pi/，需通过 #protocol 或白名单 importRepoModule
        if (owner === "__desktop__" && (target.relPath.startsWith("src/") || target.relPath.startsWith(".pi/"))) {
          violations.push({
            file: relFile,
            line,
            specifier,
            reason: `desktop/src must not static relative-import "${target.relPath}"; use #protocol or importRepoModule`
          });
        }
      }
    }
  }

  // DFS 检测 packages/* 之间是否存在任何循环依赖
  const visitState = new Map(); // 0/undefined=unvisited, 1=visiting, 2=done
  const cycles = [];
  const stack = [];

  const dfs = (node) => {
    visitState.set(node, 1);
    stack.push(node);
    for (const next of pkgGraph.get(node) ?? []) {
      const state = visitState.get(next);
      if (state === 1) {
        const idx = stack.indexOf(next);
        cycles.push([...stack.slice(idx), next]);
      } else if (!state) {
        dfs(next);
      }
    }
    stack.pop();
    visitState.set(node, 2);
  };

  for (const node of pkgGraph.keys()) {
    if (!visitState.get(node)) dfs(node);
  }

  return {
    ok: violations.length === 0 && cycles.length === 0,
    filesChecked: files.length,
    packages: [...pkgGraph.keys()].sort(),
    violations,
    cycles
  };
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  const report = checkArchitectureDeps({ repoRoot: DEFAULT_ROOT });
  if (!report.ok) {
    for (const v of report.violations) {
      console.error(`[arch-deps] ${v.file}:${v.line}: ${v.reason}`);
    }
    for (const c of report.cycles) {
      console.error(`[arch-deps] Circular dependency detected: ${c.join(" -> ")}`);
    }
    process.exit(1);
  }
  console.log(
    `arch-deps: OK (${report.filesChecked} files checked across packages [${report.packages.join(", ")}])`
  );
}
