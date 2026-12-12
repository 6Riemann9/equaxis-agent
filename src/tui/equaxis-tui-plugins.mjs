/**
 * Equaxis 外部 Pi 社区 TUI 插件解析与自动让位策略模块。
 * 目标：
 * - 支持在 `--no-extensions` 治理基线下，按配置白名单安全接入社区 TUI 插件；
 * - 检测到外部完整 TUI 壳（如 pi-open-tui-fixed / pi-tui-footer / pi-powerline-footer / pi-beautiful-tui）时自动让位，
 *   避免双 Header/Footer 抢占；而 pi-md-render 等纯内容增强插件则可与 Equaxis TUI 2.0 叠加共存。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** 会接管 Header/Footer/Editor 的社区 TUI 壳插件名列表 */
export const KNOWN_EXTERNAL_TUI_SHELLS = Object.freeze([
  "pi-open-tui",
  "pi-open-tui-fixed",
  "pi-tui-footer",
  "pi-powerline-footer",
  "@false00/pi-powerline",
  "pi-beautiful-tui"
]);

/** 实测兼容 @earendil-works/pi-coding-agent@1.8.0 的推荐社区插件清单 */
export const RECOMMENDED_COMMUNITY_PLUGINS = Object.freeze([
  {
    name: "pi-tui-footer",
    kind: "tui-shell",
    piRange: ">=1.0.0",
    summary: "极简无脏底色圆角工具框、圆角编辑器、模块化 Footer 与 TPS 速率显示",
    installHint: "npm install pi-tui-footer",
    conflictNote: "完整 TUI 壳；加载后 Equaxis TUI 会自动让位布局，保留沙箱与主题支持"
  },
  {
    name: "pi-open-tui-fixed",
    kind: "tui-shell",
    piRange: ">=1.5.0",
    summary: "OpenCode 风格双栏仪表盘、Starship 多行状态栏与事件驱动稳健刷新",
    installHint: "npm install pi-open-tui-fixed",
    conflictNote: "完整 TUI 壳；加载后 Equaxis TUI 会自动让位布局"
  },
  {
    name: "pi-powerline-footer",
    kind: "tui-shell",
    piRange: ">=0.81.0",
    summary: "Powerlevel10k 彩色分段状态栏、渐变启动屏与 Alt+S 草稿暂存",
    installHint: "npm install pi-powerline-footer",
    conflictNote: "完整 TUI 壳；推荐搭配 Nerd Font 以获得最佳箭形分段效果"
  },
  {
    name: "pi-beautiful-tui",
    kind: "tui-shell",
    piRange: ">=0.80.0",
    summary: "多套高饱和主题皮肤与思考深度边框色彩联动",
    installHint: "npm install pi-beautiful-tui",
    conflictNote: "完整 TUI 壳；加载后 Equaxis TUI 会自动让位布局"
  },
  {
    name: "pi-md-render",
    kind: "content-enhancer",
    piRange: ">=1.0.0",
    summary: "纯内容增强：流式 Markdown/表格渲染、Shell 输出语法着色、终端内联 LaTeX 公式",
    installHint: "npm install pi-md-render",
    conflictNote: "非互斥插件；可与内置 Equaxis TUI 2.0 无缝叠加共存"
  }
]);

/**
 * 解析环境变量中的扩展路径列表（逗号或分号分隔）。
 * @param {unknown} raw
 * @returns {string[]}
 */
export function parseEnvExtensionList(raw) {
  const str = String(raw ?? "").trim();
  if (!str) return [];
  const seen = new Set();
  const out = [];
  for (const part of str.split(/[,;]+/)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function isExplicitPathSpecifier(spec) {
  return (
    spec.startsWith(".") ||
    spec.startsWith("/") ||
    spec.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/.test(spec) ||
    /\.(ts|tsx|mjs|js|cjs)$/i.test(spec)
  );
}

function expandPackageRootEntries(pkgDir) {
  const pkgJsonPath = path.join(pkgDir, "package.json");
  if (fs.existsSync(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
      if (Array.isArray(pkg?.pi?.extensions) && pkg.pi.extensions.length > 0) {
        const candidates = [];
        for (const rel of pkg.pi.extensions) {
          if (typeof rel !== "string" || !rel.trim()) continue;
          const abs = path.resolve(pkgDir, rel);
          if (fs.existsSync(abs)) candidates.push(abs);
        }
        if (candidates.length > 0) return candidates;
      }
      if (typeof pkg?.main === "string" && pkg.main.trim()) {
        const mainAbs = path.resolve(pkgDir, pkg.main);
        if (fs.existsSync(mainAbs)) return [mainAbs];
      }
    } catch {
      // catch-ok: package.json 解析失败时继续回退常见入口文件或包目录本身。
    }
  }
  for (const entry of ["index.ts", "index.js", "index.mjs", "dist/index.js"]) {
    const abs = path.join(pkgDir, entry);
    if (fs.existsSync(abs)) return [abs];
  }
  return [pkgDir];
}

function findPackageDirs(pkgName, searchRoots) {
  const out = [];
  for (const root of searchRoots) {
    if (!root) continue;
    const candidate = path.join(root, "node_modules", pkgName);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        out.push(candidate);
      }
    } catch {
      // catch-ok: 不可访问的 node_modules 搜索路径静默跳过，尝试下一个候选目录。
    }
  }
  return out;
}

/**
 * 解析并去重所有配置的第三方 UI 扩展（支持文件路径与 npm 包名）。
 * 当 `allowProjectExtensions === false`（未受信任工作区）时，忽略项目配置文件注入与项目目录内本地路径/node_modules 解析。
 * @param {{ unifiedConfig?: any, env?: Record<string, string | undefined>, cwd?: string, agentDir?: string, homeDir?: string, allowProjectExtensions?: boolean }} [options]
 * @returns {{ requested: string[], resolved: string[], unresolved: string[] }}
 */
export function resolveExternalUiExtensions({
  unifiedConfig,
  env = process.env,
  cwd = process.cwd(),
  agentDir = "",
  homeDir = os.homedir(),
  allowProjectExtensions = true
} = {}) {
  const fromConfig =
    allowProjectExtensions && Array.isArray(unifiedConfig?.ui?.externalExtensions)
      ? unifiedConfig.ui.externalExtensions.map((x) => String(x ?? "").trim()).filter(Boolean)
      : [];
  const fromEnv = parseEnvExtensionList(env?.EQUAXIS_EXTRA_EXTENSIONS);
  const requested = [...new Set([...fromConfig, ...fromEnv])];

  if (requested.length === 0) {
    return { requested: [], resolved: [], unresolved: [] };
  }

  const resolvedCwd = path.resolve(cwd || process.cwd());
  const resolvedHome = homeDir || os.homedir();
  const globalAgentRoots = [
    agentDir ? path.resolve(agentDir) : "",
    path.join(resolvedHome, ".equaxis", "agent"),
    path.join(resolvedHome, ".pi", "agent")
  ].filter(Boolean);
  const searchRoots = allowProjectExtensions
    ? [resolvedCwd, path.join(resolvedCwd, ".equaxis"), path.join(resolvedCwd, ".pi"), ...globalAgentRoots]
    : [...globalAgentRoots];

  const resolved = [];
  const seenResolved = new Set();
  const unresolved = [];

  const pushResolved = (targetPath) => {
    const norm = path.resolve(targetPath);
    if (seenResolved.has(norm)) return;
    seenResolved.add(norm);
    resolved.push(norm);
  };

  for (const spec of requested) {
    if (isExplicitPathSpecifier(spec)) {
      if (!allowProjectExtensions) {
        // 未受信任工作区禁止按工作区相对或本地绝对路径直接加载任意代码扩展
        unresolved.push(spec);
        continue;
      }
      const target = path.resolve(resolvedCwd, spec);
      if (fs.existsSync(target)) {
        try {
          if (fs.statSync(target).isDirectory()) {
            for (const entry of expandPackageRootEntries(target)) {
              pushResolved(entry);
            }
          } else {
            pushResolved(target);
          }
        } catch {
          // catch-ok: stat 检查异常时仍以文件存在结果为准，直接交由 Pi 扩展加载器处理。
          pushResolved(target);
        }
      } else {
        unresolved.push(spec);
      }
      continue;
    }

    const pkgDirs = findPackageDirs(spec, searchRoots);
    if (pkgDirs.length === 0) {
      unresolved.push(spec);
      continue;
    }
    for (const entry of expandPackageRootEntries(pkgDirs[0])) {
      pushResolved(entry);
    }
  }

  return { requested, resolved, unresolved };
}

function extractCliExtensionSpecs(cliArgs = []) {
  const specs = [];
  for (let i = 0; i < cliArgs.length; i += 1) {
    const arg = String(cliArgs[i] ?? "");
    if (arg === "--") break;
    if (arg === "-e" || arg === "--extension") {
      if (i + 1 < cliArgs.length) {
        specs.push(String(cliArgs[i + 1]));
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("--extension=")) {
      specs.push(arg.slice("--extension=".length));
      continue;
    }
    if (arg.startsWith("-e=")) {
      specs.push(arg.slice("-e=".length));
    }
  }
  return specs;
}

function matchExternalShellName(spec) {
  const normalized = String(spec ?? "").replace(/\\/g, "/").toLowerCase();
  if (!normalized) return null;
  for (const shellName of KNOWN_EXTERNAL_TUI_SHELLS) {
    const lower = shellName.toLowerCase();
    const esc = lower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const boundaryRe = new RegExp(`(?:^|/|node_modules/)${esc}(?:$|/|@|\\.)`, "i");
    if (normalized === lower || boundaryRe.test(normalized)) {
      return shellName;
    }
  }
  return null;
}

/**
 * 判定内置 Equaxis TUI 2.0（Header/Footer/Editor/ToolCards）是否应主动让位给外部社区 TUI 壳。
 * @param {{ unifiedConfig?: any, cliArgs?: string[], env?: Record<string, string | undefined>, externalExtensions?: string[] }} [options]
 * @returns {{ yieldUi: boolean, reason: string, matchedShell?: string }}
 */
export function shouldYieldBuiltinTui({
  unifiedConfig,
  cliArgs = [],
  env = process.env,
  externalExtensions = []
} = {}) {
  if (unifiedConfig?.ui?.builtinTui === false) {
    return { yieldUi: true, reason: "config.ui.builtinTui=false" };
  }
  if (String(env?.EQUAXIS_NO_BUILTIN_TUI ?? "").trim() === "1") {
    return { yieldUi: true, reason: "EQUAXIS_NO_BUILTIN_TUI=1" };
  }
  if (String(env?.EQUAXIS_TUI_MODE ?? "").trim().toLowerCase() === "external") {
    return { yieldUi: true, reason: "EQUAXIS_TUI_MODE=external" };
  }

  const allExternal = [
    ...(Array.isArray(externalExtensions) ? externalExtensions : []),
    ...(Array.isArray(unifiedConfig?.ui?.externalExtensions) ? unifiedConfig.ui.externalExtensions : []),
    ...parseEnvExtensionList(env?.EQUAXIS_EXTRA_EXTENSIONS),
    ...extractCliExtensionSpecs(cliArgs)
  ];

  for (const spec of allExternal) {
    const matched = matchExternalShellName(spec);
    if (matched) {
      return {
        yieldUi: true,
        reason: `external TUI shell detected (${matched})`,
        matchedShell: matched
      };
    }
  }

  return { yieldUi: false, reason: "builtin" };
}
