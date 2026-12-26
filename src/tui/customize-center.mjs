/**
 * Equaxis CLI 扩展/技能/连接器/Hooks 生态工作台（对标桌面端 CustomizeView + CustomizeTabs + HooksOrchestratorPanel）：
 * - 标签 1「扩展插件」：读取 contracts.json、runtime.profile 与 enabled/disabled；fatal 核心锁定不可关，Space/Enter 持久化。
 * - 标签 2「技能」：扫描 ~/.equaxis/skills 与 .pi/skills SKILL.md（含 realpath 防符号链接越界），支持筛选、启停与 Enter 插入 /skill:<name>。
 * - 标签 3「连接器与 MCP」：聚合 8 大内置连接器、MCP 服务及桌面端 ~/.equaxis/desktop-connector-policies.json（allow/ask/block 循环同步）。
 * - 标签 4「Hooks 编排」：基于 #protocol/hooks-schema 读取全局与项目 hooks.json，展示五大事件并支持 Space/Enter 启停持久化。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Input, fuzzyFilter, matchesKey } from "@earendil-works/pi-tui";
import { HOOKS_CONFIG_SCHEMA_VERSION, HOOK_LIFECYCLE_EVENTS, globalHooksConfigPath, projectHooksConfigPath, projectHooksWritePath, validateHooksConfig } from "#protocol/hooks-schema";
import { resolveProjectConfigWritePath } from "#protocol/equaxis-paths";
import { DEFAULT_EQUAXIS_CONFIG, loadEquaxisConfigLayers, mergeConfig, migrateEquaxisConfig, validateEquaxisConfig } from "../equaxis-config.mjs";
import {
  SLIM_ENGINEERING_DISABLED_EXTENSIONS,
  evaluateExtensionContractStates
} from "../runtime-profiles.mjs";
import { ownPackageRoot } from "../runtime-root.mjs";
import { parseSkillFile } from "../skill-store.mjs";
import { defaultThemeAdapter, truncateAnsiWidth } from "./equaxis-tui-view.mjs";
import { fitOverlayWidth, renderActiveAnchorRow, renderEmptyState, renderMetricBadge, renderOverlayBox, renderSourceBadge, renderTabStrip, renderTogglePill, renderTwoPaneLayout } from "./overlay-frame.mjs";

export const CUSTOMIZE_TABS = Object.freeze(["plugins", "skills", "connectors", "hooks"]);
export const CONNECTOR_DECISIONS = Object.freeze(["allow", "ask", "block"]);
export const CONNECTOR_DECISION_LABELS = Object.freeze({ allow: "放行 (allow)", ask: "询问 (ask)", block: "拦截 (block)" });
const DECISION_TONES = Object.freeze({ allow: "success", ask: "warning", block: "error" });
const SAFE_POLICY_KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*(?:[:/](?:\*|[A-Za-z0-9_][A-Za-z0-9._-]*))?$/;

export const PLUGIN_LABELS_ZH = Object.freeze({
  provider: "模型服务商网关", reliability: "会话可靠性与恢复", "memory-tools": "记忆读写工具",
  "project-rules": "项目规则与约定", "plan-mode": "架构规划只读模式", "subagent-orchestrator": "Subagent 编排",
  advisor: "顾问审查策略", dream: "记忆自动整理", skills: "技能目录与注入",
  "context-pruning": "上下文裁剪压缩", "mcp-bridge": "MCP 协议桥接", "lsp-adapter": "LSP 代码智能",
  "dap-adapter": "DAP 调试适配器", browser: "托管浏览器控制", "web-crawler": "SSRF 网页抓取",
  "rust-native": "Rust 原生引擎", "git-worktree": "Git Worktree 隔离", companion: "Companion 协同",
  "hook-runtime": "Hooks 运行时", "settings-panel": "旧版设置面板"
});

export const EQUAXIS_BUILTIN_CONNECTORS = Object.freeze([
  { id: "mcp-bridge", name: "MCP & 协议工具桥接", desc: "对接外部 MCP Server 与协议工具路由", defaultPolicy: "ask", tools: ["advisor_consult", "lsp_probe", "dap_probe"] },
  { id: "lsp-adapter", name: "LSP 语言服务器", desc: "代码跳转、类型检查与符号诊断", defaultPolicy: "allow", tools: ["lsp_probe", "diagnostics"] },
  { id: "dap-adapter", name: "DAP 调试适配器", desc: "断点调试、变量求值与栈帧检查", defaultPolicy: "ask", tools: ["dap_probe", "breakpoints"] },
  { id: "memory-mcp", name: "文件记忆与 Wiki", desc: "跨会话结构化记忆检索与归档", defaultPolicy: "allow", tools: ["memory"] },
  { id: "rust-native", name: "Equaxis Rust 原生引擎", desc: "高性能文件树、全文检索、Diff 与 PTY", defaultPolicy: "allow", tools: ["fs.tree", "fs.search", "git.diff", "pty.spawn"] },
  { id: "browser", name: "托管 / CDP 浏览器", desc: "真实浏览器自动化、表单交互与截图", defaultPolicy: "ask", tools: ["browser_action"] },
  { id: "web-crawler", name: "SSRF 防护网页搜索与抓取", desc: "多引擎联网检索、代理/TUN 兼容与正文提纯", defaultPolicy: "ask", tools: ["web_search", "web_crawl", "web_fetch"] },
  { id: "companion", name: "Companion 协同扩展", desc: "多任务协同委派与动态工具发现", defaultPolicy: "allow", tools: ["companion_submit_task", "tool_search"] }
]);

const BUILTIN_CONNECTOR_MAP = new Map(EQUAXIS_BUILTIN_CONNECTORS.map((c) => [c.id, c]));

function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    // catch-ok: 配置或清单文件缺失/损坏时回退 null，保证工作台稳定降级。
    return null;
  }
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp`);
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* catch-ok: 尽力清理失败临时文件。 */ }
    throw err;
  }
}

function realpathSafe(targetPath) {
  try { return fs.realpathSync(targetPath); } catch { /* catch-ok: 无法解析 realpath 时退回词法路径。 */ return path.resolve(targetPath); }
}

function isInsideRoot(candidatePath, rootPath) {
  const rel = path.relative(rootPath, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function writeValidatedEquaxisScope(filePath, mutator, seedPath = null) {
  const sourcePath = fs.existsSync(filePath)
    ? filePath
    : (seedPath && fs.existsSync(seedPath) ? seedPath : filePath);
  const next = structuredClone(readJsonSafe(sourcePath) ?? {});
  mutator(next);
  validateEquaxisConfig(mergeConfig(DEFAULT_EQUAXIS_CONFIG, migrateEquaxisConfig(next, filePath)));
  atomicWriteJson(filePath, next);
  return next;
}

/** 解析生态工作台全部配置与清单路径（支持测试环境全路径沙箱注入）。 */
export function resolveCustomizePaths(options = {}) {
  const homeDir = path.resolve(options.homeDir || os.homedir()), cwd = path.resolve(options.cwd || process.cwd());
  const projectContracts = path.join(cwd, ".pi", "extensions", "contracts.json");
  const contractsPath = path.resolve(options.contractsPath || (fs.existsSync(projectContracts) ? projectContracts : path.join(ownPackageRoot(), ".pi", "extensions", "contracts.json")));
  return {
    homeDir, cwd, contractsPath,
    globalConfigPath: path.resolve(options.globalConfigPath || path.join(homeDir, ".equaxis", "config.json")),
    projectConfigPath: resolveProjectConfigWritePath(cwd, "equaxis.json"),
    userSkillsDir: path.resolve(options.userSkillsDir || path.join(homeDir, ".equaxis", "skills")),
    projectSkillsDir: path.resolve(options.projectSkillsDir || path.join(cwd, ".equaxis", "skills")),
    legacyProjectSkillsDir: path.join(cwd, ".pi", "skills"),
    userMcpFile: path.resolve(options.userMcpFile || path.join(homeDir, ".equaxis", "mcp-servers.json")),
    projectEquaxisMcpFile: path.join(cwd, ".equaxis", "mcp.json"),
    projectPiMcpFile: path.join(cwd, ".pi", "mcp.json"),
    projectRootMcpFile: path.join(cwd, ".mcp.json"),
    connectorPoliciesFile: path.resolve(options.connectorPoliciesFile || path.join(homeDir, ".equaxis", "desktop-connector-policies.json")),
    globalHooksFile: path.resolve(options.globalHooksFile || globalHooksConfigPath(homeDir)),
    projectHooksFile: path.resolve(options.projectHooksFile || projectHooksConfigPath(cwd)),
    projectHooksWriteFile: path.resolve(options.projectHooksFile || projectHooksWritePath(cwd))
  };
}

/** 读取扩展插件清单、当前 Profile 与启停状态（统一经 evaluateExtensionContractStates 单一事实源计算）。 */
export function loadPluginsState(options = {}) {
  const paths = resolveCustomizePaths(options);
  const layers = loadEquaxisConfigLayers(paths.cwd, { globalConfigPath: paths.globalConfigPath });
  const contracts = Array.isArray(readJsonSafe(paths.contractsPath)?.extensions) ? readJsonSafe(paths.contractsPath).extensions : [];
  const profile = layers.effective?.runtime?.profile ?? "full";
  const effectiveExt = layers.effective?.extensions ?? {};
  const env = options.env ?? process.env;
  const evaluated = evaluateExtensionContractStates({
    profile,
    extensionsConfig: effectiveExt,
    contracts,
    env
  });
  const projExts = layers.project?.extensions, globExts = layers.global?.extensions;

  const plugins = evaluated.items.map((item) => {
    const c = item.contract;
    const source = (layers.projectTrusted && (projExts?.enabled?.includes(item.id) || projExts?.disabled?.includes(item.id))) ? "project"
      : (globExts?.enabled?.includes(item.id) || globExts?.disabled?.includes(item.id)) ? "global"
        : item.disabledBySlim ? "slim" : "default";
    return {
      id: item.id, labelZh: PLUGIN_LABELS_ZH[item.id] ?? item.id, entry: c.entry, failureMode: c.failureMode ?? "warn",
      fatal: item.fatal, enabled: item.active, active: item.active,
      slimPresetManaged: item.slimPresetManaged, disabledBySlim: item.disabledBySlim,
      provides: Array.isArray(c.provides) ? c.provides : [], requires: Array.isArray(c.requires) ? c.requires : [],
      note: c.promptImpact?.notes ?? "", source
    };
  }).sort((a, b) => Number(b.fatal) - Number(a.fatal) || Number(b.enabled) - Number(a.enabled) || a.id.localeCompare(b.id));

  return {
    paths,
    profile: evaluated.profile,
    projectTrusted: Boolean(layers.projectTrusted),
    slim: evaluated.slimState.enabled,
    slimConfigured: evaluated.slimState.configured,
    slimSource: evaluated.slimState.source,
    slimExtensionIds: evaluated.slimExtensionIds,
    plugins
  };
}

/** 切换轻量工程瘦身预设（extensions.slim）并持久化到 project / global 配置（auto 且未受信任项目直写全局）。 */
export function toggleSlimPresetState(options = {}) {
  const { scope = "project" } = options;
  const snapshot = loadPluginsState(options);
  const nextSlim = options.slim !== undefined ? Boolean(options.slim) : !snapshot.slimConfigured;
  const resolvedScope =
    scope === "global"
      ? "global"
      : scope === "auto"
        ? (snapshot.projectTrusted ? "project" : "global")
        : "project";
  const targetFile = resolvedScope === "global" ? snapshot.paths.globalConfigPath : snapshot.paths.projectConfigPath;
  const seedFile = resolvedScope === "project" ? path.join(snapshot.paths.cwd, ".pi", "equaxis.json") : null;
  writeValidatedEquaxisScope(targetFile, (doc) => {
    const ext = (doc.extensions && typeof doc.extensions === "object" && !Array.isArray(doc.extensions)) ? doc.extensions : {};
    ext.slim = nextSlim;
    doc.extensions = ext;
  }, seedFile);
  return { ok: true, slim: nextSlim, scope: resolvedScope, file: targetFile, state: loadPluginsState(options) };
}

/** 切换扩展插件开关（fatal 核心锁定扩展严禁关闭，支持 project / global 持久化）。 */
export function togglePluginState(options = {}) {
  const { pluginId, scope = "project" } = options;
  const snapshot = loadPluginsState(options), item = snapshot.plugins.find((p) => p.id === pluginId);
  if (!item) throw new Error(`未知扩展插件: ${pluginId}`);
  const nextEnabled = options.enabled !== undefined ? Boolean(options.enabled) : !item.enabled;
  if (item.fatal && !nextEnabled) throw new Error(`核心扩展 "${pluginId}" 为 fatal 级别（[核心锁定]），禁止关闭`);
  const targetFile = scope === "global" ? snapshot.paths.globalConfigPath : snapshot.paths.projectConfigPath;
  const seedFile = scope === "project" ? path.join(snapshot.paths.cwd, ".pi", "equaxis.json") : null;
  const isSlimManaged = SLIM_ENGINEERING_DISABLED_EXTENSIONS.includes(pluginId);
  writeValidatedEquaxisScope(targetFile, (doc) => {
    const ext = (doc.extensions && typeof doc.extensions === "object" && !Array.isArray(doc.extensions)) ? doc.extensions : {};
    const en = new Set(Array.isArray(ext.enabled) ? ext.enabled : []), dis = new Set(Array.isArray(ext.disabled) ? ext.disabled : []);
    if (nextEnabled) {
      dis.delete(pluginId);
      if (snapshot.profile !== "full" || (snapshot.slim && isSlimManaged)) en.add(pluginId);
    } else {
      const wasExplicitEnabled = en.has(pluginId);
      en.delete(pluginId);
      if (!(snapshot.slim && isSlimManaged && wasExplicitEnabled)) dis.add(pluginId);
    }
    ext.enabled = [...en]; ext.disabled = [...dis]; doc.extensions = ext;
  }, seedFile);
  return { ok: true, id: pluginId, enabled: nextEnabled, file: targetFile, state: loadPluginsState(options) };
}

/** 扫描 ~/.equaxis/skills 与 .pi/skills 下的 SKILL.md（含 path.resolve + realpath 防符号链接越界）。 */
export function scanSkillsWorkspace(options = {}) {
  const paths = resolveCustomizePaths(options);
  const layers = loadEquaxisConfigLayers(paths.cwd, { globalConfigPath: paths.globalConfigPath });
  const skillsCfg = layers.effective?.skills ?? {};
  const roots = [
    { scope: "global", dir: paths.userSkillsDir },
    { scope: "project", dir: paths.projectSkillsDir },
    ...(paths.legacyProjectSkillsDir && paths.legacyProjectSkillsDir !== paths.projectSkillsDir
      ? [{ scope: "project", dir: paths.legacyProjectSkillsDir }]
      : [])
  ];
  const cfgRoot = typeof skillsCfg.rootDir === "string" && skillsCfg.rootDir.trim() ? path.resolve(paths.cwd, skillsCfg.rootDir.trim()) : null;
  if (cfgRoot && !roots.some((r) => r.dir === cfgRoot)) roots.push({ scope: "project", dir: cfgRoot });

  const byName = new Map(), rejectedEscapes = [];
  for (const root of roots) {
    if (!fs.existsSync(root.dir)) continue;
    const resolvedRoot = path.resolve(root.dir), realRoot = realpathSafe(resolvedRoot);
    const inspectDir = (dirPath, depth) => {
      const resolvedDir = path.resolve(dirPath), realDir = realpathSafe(resolvedDir);
      if (!isInsideRoot(resolvedDir, resolvedRoot) || !isInsideRoot(realDir, realRoot)) {
        rejectedEscapes.push({ path: dirPath, reason: "symlink-escape" }); return;
      }
      let entries;
      try { entries = fs.readdirSync(dirPath, { withFileTypes: true }); } catch { /* catch-ok: 无权限目录跳过。 */ return; }
      for (const entry of entries) {
        const full = path.join(dirPath, entry.name);
        if (entry.name === "SKILL.md") {
          const resolvedFile = path.resolve(full), realFile = realpathSafe(resolvedFile);
          if (!isInsideRoot(resolvedFile, resolvedRoot) || !isInsideRoot(realFile, realRoot)) {
            rejectedEscapes.push({ path: full, reason: "symlink-escape" }); continue;
          }
          try {
            const parsed = parseSkillFile(fs.readFileSync(realFile, "utf8"), resolvedFile);
            byName.set(parsed.name, {
              name: parsed.name, description: parsed.description || "（无描述）", category: parsed.category || "通用",
              triggers: parsed.triggers ?? [], dontUse: parsed.dontUse ?? [], retired: Boolean(parsed.retired),
              filePath: resolvedFile, source: root.scope,
              summaryLines: parsed.body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 6)
            });
          } catch { /* catch-ok: 单个 SKILL.md 解析失败不阻断工作台。 */ }
        } else if (depth < 2 && (entry.isDirectory() || entry.isSymbolicLink()) && !entry.name.startsWith(".")) {
          inspectDir(full, depth + 1);
        }
      }
    };
    inspectDir(root.dir, 0);
  }
  return {
    paths,
    settings: { enabled: skillsCfg.enabled !== false, autoInject: skillsCfg.autoInject !== false, requiredNames: Array.isArray(skillsCfg.requiredNames) ? skillsCfg.requiredNames : [] },
    skills: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)), rejectedEscapes
  };
}

/** 更新 skills.enabled / skills.autoInject 并持久化到 Equaxis 配置。 */
export function updateSkillsSettings(options = {}) {
  const paths = resolveCustomizePaths(options);
  const targetFile = options.scope === "global" ? paths.globalConfigPath : paths.projectConfigPath;
  const seedFile = options.scope === "global" ? null : path.join(paths.cwd, ".pi", "equaxis.json");
  writeValidatedEquaxisScope(targetFile, (doc) => {
    const s = (doc.skills && typeof doc.skills === "object" && !Array.isArray(doc.skills)) ? doc.skills : {};
    if (options.enabled !== undefined) s.enabled = Boolean(options.enabled);
    if (options.autoInject !== undefined) s.autoInject = Boolean(options.autoInject);
    doc.skills = s;
  }, seedFile);
  return { ok: true, file: targetFile, state: scanSkillsWorkspace(options) };
}

function readDesktopPoliciesMap(filePath) {
  const doc = readJsonSafe(filePath);
  const raw = doc?.policies && typeof doc.policies === "object" && !Array.isArray(doc.policies) ? doc.policies : doc;
  const policies = {};
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw)) if (SAFE_POLICY_KEY_RE.test(k) && CONNECTOR_DECISIONS.includes(v)) policies[k] = v;
  }
  return policies;
}

function collectMcpServers(paths) {
  const files = [
    { source: "global", file: paths.userMcpFile },
    { source: "project", file: paths.projectPiMcpFile },
    { source: "project", file: paths.projectEquaxisMcpFile },
    { source: "project", file: paths.projectRootMcpFile }
  ];
  const out = new Map();
  const add = (name, cfg, source, file) => {
    const policyKey = SAFE_POLICY_KEY_RE.test(`mcp:${name}`) ? `mcp:${name}` : name;
    out.set(policyKey, {
      id: policyKey, name: `MCP · ${name}`, kind: "mcp", source, filePath: file,
      desc: cfg.url ? `URL: ${cfg.url}` : `CMD: ${[cfg.command, ...(cfg.args ?? [])].filter(Boolean).join(" ")}`,
      tools: Array.isArray(cfg.tools) ? cfg.tools : []
    });
  };
  for (const { source, file } of files) {
    const doc = readJsonSafe(file);
    if (!doc) continue;
    if (doc.mcpServers && typeof doc.mcpServers === "object" && !Array.isArray(doc.mcpServers)) {
      for (const [name, cfg] of Object.entries(doc.mcpServers)) if (cfg && typeof cfg === "object") add(name, cfg, source, file);
    }
    if (Array.isArray(doc.servers)) {
      for (const s of doc.servers) if (String(s?.name ?? s?.id ?? "").trim()) add(String(s.name ?? s.id).trim(), s, source, file);
    }
  }
  return [...out.values()];
}

/** 读取 8 大 Equaxis 内置连接器、MCP 服务清单及桌面端共享策略文件。 */
export function loadConnectorsState(options = {}) {
  const paths = resolveCustomizePaths(options), policies = readDesktopPoliciesMap(paths.connectorPoliciesFile);
  const builtins = EQUAXIS_BUILTIN_CONNECTORS.map((c) => ({ ...c, kind: "builtin", source: "bundled", policy: policies[c.id] ?? c.defaultPolicy }));
  const mcpRows = collectMcpServers(paths).map((m) => ({ ...m, defaultPolicy: "ask", policy: policies[m.id] ?? policies[m.id.replace(/^mcp:/, "")] ?? "ask" }));
  return { paths, policies, connectors: [...builtins, ...mcpRows] };
}

/** 循环切换（或显式写入）连接器权限策略并持久化为桌面端同构 JSON（{ version: 1, policies }）。 */
export function cycleConnectorPolicy(options = {}) {
  const { connectorId, decision } = options;
  if (!SAFE_POLICY_KEY_RE.test(String(connectorId ?? ""))) throw new Error(`非法连接器策略键 "${connectorId}"`);
  const state = loadConnectorsState(options), currentItem = state.connectors.find((c) => c.id === connectorId);
  const current = state.policies[connectorId] ?? currentItem?.policy ?? BUILTIN_CONNECTOR_MAP.get(connectorId)?.defaultPolicy ?? "ask";
  const next = decision && CONNECTOR_DECISIONS.includes(decision) ? decision : CONNECTOR_DECISIONS[(CONNECTOR_DECISIONS.indexOf(current) + 1) % CONNECTOR_DECISIONS.length];
  atomicWriteJson(state.paths.connectorPoliciesFile, { version: 1, policies: { ...state.policies, [connectorId]: next } });
  return { ok: true, id: connectorId, decision: next, file: state.paths.connectorPoliciesFile, state: loadConnectorsState(options) };
}

/** 读取全局与项目级 hooks.json 编排规则（兼容 #protocol/hooks-schema）。 */
export function loadHooksState(options = {}) {
  const paths = resolveCustomizePaths(options), hooks = [];
  for (const [scope, filePath] of [["global", paths.globalHooksFile], ["project", paths.projectHooksFile]]) {
    const doc = readJsonSafe(filePath);
    if (!doc) continue;
    const rawList = Array.isArray(doc.hooks) ? doc.hooks : [], check = validateHooksConfig(doc);
    rawList.forEach((h, idx) => {
      if (!h || typeof h !== "object") return;
      hooks.push({
        uid: `${scope}:${idx}:${h.id ?? h.event ?? idx}`, id: String(h.id || `${h.event || "hook"}#${idx + 1}`),
        event: String(h.event || "PreToolUse"), matcher: String(h.matcher ?? "*"), command: String(h.command ?? ""),
        timeoutMs: Number(h.timeoutMs ?? 5000), failurePolicy: String(h.onFailure ?? (h.event === "PreToolUse" ? "block" : "warn")),
        enabled: h.enabled !== false, scope, filePath, ruleIndex: idx, valid: check.ok
      });
    });
  }
  return { paths, events: HOOK_LIFECYCLE_EVENTS, hooks };
}

/** 切换 Hook 规则启用状态并按 #protocol/hooks-schema 校验后原子落盘。 */
export function toggleHookRuleState(options = {}) {
  const { scope = "project", ruleIndex, id } = options;
  const state = loadHooksState(options);
  const target = state.hooks.find((h) => h.scope === scope && (h.ruleIndex === ruleIndex || (id && h.id === id))) ?? state.hooks.find((h) => h.id === id);
  if (!target) throw new Error(`未找到 Hook 规则 (${scope}:${id ?? ruleIndex})`);
  const doc = readJsonSafe(target.filePath) ?? { version: HOOKS_CONFIG_SCHEMA_VERSION, hooks: [] };
  const nextDoc = { ...doc, version: doc.version ?? HOOKS_CONFIG_SCHEMA_VERSION, hooks: Array.isArray(doc.hooks) ? doc.hooks.map((h, i) => (i === target.ruleIndex ? { ...h, enabled: !target.enabled } : h)) : [] };
  const check = validateHooksConfig(nextDoc);
  if (!check.ok) throw new Error(`Hooks 配置校验失败: ${check.errors.join("; ")}`);
  const writeTarget = target.scope === "project" ? state.paths.projectHooksWriteFile : target.filePath;
  atomicWriteJson(writeTarget, nextDoc);
  return { ok: true, id: target.id, enabled: !target.enabled, file: writeTarget, state: loadHooksState(options) };
}

/** 创建扩展与生态工作台交互浮层组件（Plugins / Skills / Connectors / Hooks 四标签页）。 */
export function createCustomizeCenterComponent({ ctx, pi, tui, theme, done, options = {} }) {
  let tab = CUSTOMIZE_TABS.includes(options.initialTab) ? options.initialTab : "plugins";
  let scopeMode = options.scope === "global" ? "global" : "project";
  const cursors = { plugins: 0, skills: 0, connectors: 0, hooks: 0 }, offsets = { plugins: 0, skills: 0, connectors: 0, hooks: 0 };
  let searchQuery = "", searchActive = false, statusMsg = "", statusTone = "accent";
  const searchInput = new Input({ prompt: "/ ", placeholder: "输入关键词筛选…" });

  let pluginsState = loadPluginsState(options), skillsState = scanSkillsWorkspace(options);
  let connectorsState = loadConnectorsState(options), hooksState = loadHooksState(options);
  const reloadAll = () => {
    pluginsState = loadPluginsState(options); skillsState = scanSkillsWorkspace(options);
    connectorsState = loadConnectorsState(options); hooksState = loadHooksState(options);
  };
  const setStatus = (msg, tone = "accent") => { statusMsg = msg; statusTone = tone; };
  const getItems = () => {
    const raw = tab === "plugins" ? pluginsState.plugins : tab === "skills" ? skillsState.skills : tab === "connectors" ? connectorsState.connectors : hooksState.hooks;
    const q = searchQuery.trim();
    return q ? fuzzyFilter(raw, q, (x) => `${x.id ?? ""} ${x.name ?? ""} ${x.labelZh ?? ""} ${x.description ?? x.desc ?? ""} ${x.event ?? ""}`) : raw;
  };
  const triggerAction = (isEnter) => {
    const item = getItems()[cursors[tab]];
    try {
      if (tab === "plugins" && item) {
        if (item.fatal && item.enabled) { setStatus(`[核心锁定] ${item.id} 为系统必需组件，不可关闭`, "warning"); return; }
        const res = togglePluginState({ ...options, pluginId: item.id, scope: scopeMode });
        pluginsState = res.state; pi?.events?.emit?.("equaxis:config-updated", { kind: "plugins", id: item.id, enabled: res.enabled });
        setStatus(`已${res.enabled ? "启用" : "禁用"} ${item.labelZh}（写入 ${scopeMode === "global" ? "全局" : "项目"}配置）`, "success");
      } else if (tab === "skills") {
        if (isEnter && item) {
          const cur = typeof ctx?.ui?.getEditorText === "function" ? ctx.ui.getEditorText() : "";
          ctx?.ui?.setEditorText?.(cur?.trim() ? `${cur.trimEnd()} /skill:${item.name} ` : `/skill:${item.name} `);
          setStatus(`已向编辑器插入 /skill:${item.name}`, "success"); done?.({ insertedSkill: item.name }); return;
        }
        const res = updateSkillsSettings({ ...options, scope: scopeMode, enabled: !skillsState.settings.enabled });
        skillsState = res.state; setStatus(`全局技能系统已${res.state.settings.enabled ? "启用" : "禁用"}`, "success");
      } else if (tab === "connectors" && item) {
        const res = cycleConnectorPolicy({ ...options, connectorId: item.id });
        connectorsState = res.state; setStatus(`连接器 ${item.id} 策略已切至 ${CONNECTOR_DECISION_LABELS[res.decision]}`, DECISION_TONES[res.decision]);
      } else if (tab === "hooks" && item) {
        const res = toggleHookRuleState({ ...options, scope: item.scope, ruleIndex: item.ruleIndex, id: item.id });
        hooksState = res.state; setStatus(`Hook [${item.event}] ${item.id} 已${res.enabled ? "启用" : "禁用"}`, "success");
      }
    } catch (err) { setStatus(err instanceof Error ? err.message : String(err), "error"); }
  };

  return {
    invalidate() {},
    handleInput(data) {
      if (searchActive) {
        if (matchesKey(data, "escape")) { searchActive = false; searchInput.focused = false; searchQuery = ""; searchInput.setValue(""); cursors[tab] = 0; offsets[tab] = 0; }
        else if (matchesKey(data, "enter")) { searchActive = false; searchInput.focused = false; cursors[tab] = 0; }
        else { searchInput.handleInput(data); searchQuery = searchInput.getValue(); cursors[tab] = 0; offsets[tab] = 0; }
        tui?.requestRender?.(); return;
      }
      if (matchesKey(data, "escape") || data === "q" || data === "Q") { done(); return; }
      if (data === "/") { searchActive = true; searchInput.focused = true; tui?.requestRender?.(); return; }
      if (["1", "2", "3", "4"].includes(data)) { tab = CUSTOMIZE_TABS[Number(data) - 1]; searchQuery = ""; tui?.requestRender?.(); return; }
      if (matchesKey(data, "tab") || matchesKey(data, "right") || matchesKey(data, "left")) {
        tab = CUSTOMIZE_TABS[(CUSTOMIZE_TABS.indexOf(tab) + (matchesKey(data, "left") ? CUSTOMIZE_TABS.length - 1 : 1)) % CUSTOMIZE_TABS.length];
        searchQuery = ""; tui?.requestRender?.(); return;
      }
      const items = getItems();
      if (matchesKey(data, "up") || data === "k") { cursors[tab] = Math.max(0, cursors[tab] - 1); tui?.requestRender?.(); return; }
      if (matchesKey(data, "down") || data === "j") { cursors[tab] = Math.min(Math.max(0, items.length - 1), cursors[tab] + 1); tui?.requestRender?.(); return; }
      if (data === " " || matchesKey(data, "space")) { triggerAction(false); tui?.requestRender?.(); return; }
      if (matchesKey(data, "enter")) { triggerAction(true); tui?.requestRender?.(); return; }
      if (tab === "plugins" && (data === "m" || data === "M")) {
        if (pluginsState.profile === "raw") {
          setStatus("raw 模式下不加载 Equaxis 扩展，瘦身预设不生效", "warning");
        } else {
          try {
            const effectiveScope = scopeMode === "project" && !pluginsState.projectTrusted ? "global" : scopeMode;
            const res = toggleSlimPresetState({ ...options, scope: effectiveScope });
            pluginsState = res.state;
            pi?.events?.emit?.("equaxis:config-updated", { kind: "plugins", slim: res.slim });
            const envNote = res.state.slimSource === "env" ? "（受 EQUAXIS_SLIM_EXTENSIONS 覆写）" : "";
            const trustNote = scopeMode === "project" && effectiveScope === "global" ? " [未受信任项目，已改写全局]" : "";
            setStatus(`轻量瘦身预设 (extensions.slim) 已${res.slim ? "开启" : "关闭"}（写入 ${effectiveScope === "global" ? "全局" : "项目"}配置）${envNote}${trustNote}`, "success");
          } catch (err) {
            setStatus(err instanceof Error ? err.message : String(err), "error");
          }
        }
        tui?.requestRender?.(); return;
      }
      if (tab === "skills" && (data === "a" || data === "A")) {
        skillsState = updateSkillsSettings({ ...options, scope: scopeMode, autoInject: !skillsState.settings.autoInject }).state;
        setStatus(`技能自动注入 (autoInject) 已${skillsState.settings.autoInject ? "开启" : "关闭"}`, "success"); tui?.requestRender?.(); return;
      }
      if ((data === "s" || data === "S") && (tab === "plugins" || tab === "skills")) {
        scopeMode = scopeMode === "project" ? "global" : "project";
        setStatus(`持久化目标作用域已切至 ${scopeMode === "global" ? "全局 (~/.equaxis)" : "项目 (.equaxis/equaxis.json)"}`, "accent"); tui?.requestRender?.(); return;
      }
      if (data === "r" || data === "R") { reloadAll(); setStatus("已刷新磁盘配置状态", "muted"); tui?.requestRender?.(); }
    },
    handleMouse(event) {
      if (event?.type === "wheel" && event.wheelDelta) {
        const len = getItems().length;
        cursors[tab] = Math.max(0, Math.min(Math.max(0, len - 1), cursors[tab] + (event.wheelDelta > 0 ? 1 : -1)));
        tui?.requestRender?.(); return { handled: true };
      }
      if (event?.type === "press" && event.button === "left" && event.y <= 2) {
        tab = CUSTOMIZE_TABS[Math.min(3, Math.max(0, Math.floor((event.x / Math.max(40, event.width || 80)) * 4)))];
        tui?.requestRender?.(); return { handled: true };
      }
      return undefined;
    },
    render(width) {
      const boxW = Math.max(16, Math.min(Math.floor(width || 84), 108)), innerW = Math.max(12, boxW - 4), t = defaultThemeAdapter(theme ?? ctx?.ui?.theme);
      const bodyLines = [
        renderTabStrip({
          tabs: [{ id: "plugins", label: "扩展插件", count: pluginsState.plugins.length }, { id: "skills", label: "技能", count: skillsState.skills.length }, { id: "connectors", label: "连接器", count: connectorsState.connectors.length }, { id: "hooks", label: "Hooks", count: hooksState.hooks.length }],
          activeId: tab, width: innerW, theme: t
        }),
        t.fg("borderMuted", "─".repeat(innerW))
      ];
      const items = getItems();
      if (cursors[tab] >= items.length) cursors[tab] = Math.max(0, items.length - 1);
      if (cursors[tab] < offsets[tab]) offsets[tab] = cursors[tab];
      if (cursors[tab] >= offsets[tab] + 10) offsets[tab] = cursors[tab] - 9;

      const rawLeftW = Math.min(34, Math.max(22, Math.floor(innerW * 0.42))), sideBySide = innerW >= 72 && innerW >= rawLeftW + 32;
      const paneLeftW = sideBySide ? Math.max(16, Math.min(rawLeftW, innerW - 34)) : innerW, paneRightW = sideBySide ? innerW - paneLeftW - 3 : innerW;
      const leftLines = [searchActive ? fitOverlayWidth(searchInput.render(paneLeftW)[0] ?? "", paneLeftW) : fitOverlayWidth(t.fg("dim", `/ 筛选 (${items.length})${searchQuery ? ` · ${searchQuery}` : ""}`), paneLeftW)];
      if (items.length === 0) leftLines.push(...renderEmptyState("暂无匹配条目", tab === "hooks" ? "可在 ~/.equaxis/hooks.json 添加规则" : "按 Esc 清空筛选词", paneLeftW, t));
      else items.slice(offsets[tab], offsets[tab] + 10).forEach((item, idx) => {
        const text = tab === "hooks" ? `${item.event}: ${item.id}` : (tab === "skills" ? item.name : item.id);
        const rightText = tab === "plugins" ? (item.fatal && item.enabled ? t.fg("warning", "[核心锁定]") : item.disabledBySlim ? t.fg("muted", "[瘦身停用]") : renderTogglePill(item.enabled, t))
          : tab === "skills" ? renderSourceBadge(item.source, t)
            : tab === "connectors" ? t.fg(DECISION_TONES[item.policy] ?? "muted", `[${CONNECTOR_DECISION_LABELS[item.policy]?.split(" ")[0] ?? item.policy}]`)
              : renderTogglePill(item.enabled, t);
        leftLines.push(renderActiveAnchorRow({ text, rightText, selected: offsets[tab] + idx === cursors[tab], width: paneLeftW, theme: t }));
      });

      const sel = items[cursors[tab]], rightLines = [];
      const slimStatusText = pluginsState.profile === "raw"
        ? "raw 不适用"
        : `${pluginsState.slim ? "开启" : "关闭"}${pluginsState.slimSource === "env" ? " (env)" : ""}`;
      if (!sel) rightLines.push(...renderEmptyState("未选中项目", "切换标签或清空筛选关键词", paneRightW, t));
      else if (tab === "plugins") rightLines.push(
        fitOverlayWidth(`${t.bold(t.fg("accent", sel.labelZh))} ${t.fg("dim", `(${sel.id})`)}`, paneRightW),
        fitOverlayWidth(`${renderMetricBadge("Profile", pluginsState.profile, "accent", t)}  ${renderMetricBadge("瘦身预设", slimStatusText, pluginsState.slim ? "accent" : "dim", t)}  ${renderSourceBadge(sel.source, t)}`, paneRightW),
        fitOverlayWidth(t.fg("muted", `入口: ${sel.entry}`), paneRightW),
        fitOverlayWidth(t.fg("muted", `能力: ${sel.provides.join(", ") || "(无)"}`), paneRightW),
        fitOverlayWidth(sel.fatal && sel.enabled ? t.fg("warning", "[核心锁定] fatal 级核心扩展禁止禁用") : sel.disabledBySlim ? t.fg("muted", "[瘦身停用] 受 extensions.slim 预设暂停（按 Space 单独恢复 / 按 m 切换预设）") : renderTogglePill(sel.enabled, t), paneRightW),
        ...(sel.note ? [fitOverlayWidth(t.fg("dim", sel.note), paneRightW)] : [])
      );
      else if (tab === "skills") rightLines.push(
        fitOverlayWidth(`${t.bold(t.fg("accent", sel.name))}  ${renderSourceBadge(sel.source, t)}  ${t.fg("dim", `[${sel.category}]`)}`, paneRightW),
        fitOverlayWidth(`${renderMetricBadge("技能总开关", skillsState.settings.enabled ? "开启" : "关闭", skillsState.settings.enabled ? "success" : "dim", t)}  ${renderMetricBadge("自动注入", skillsState.settings.autoInject ? "开启" : "关闭", skillsState.settings.autoInject ? "success" : "dim", t)}`, paneRightW),
        fitOverlayWidth(t.fg("text", sel.description), paneRightW),
        ...(sel.triggers.length ? [fitOverlayWidth(t.fg("muted", `触发词: ${sel.triggers.join(", ")}`), paneRightW)] : []),
        ...(skillsState.rejectedEscapes.length ? [fitOverlayWidth(t.fg("warning", `已拦截越界软链: ${skillsState.rejectedEscapes.length}`), paneRightW)] : []),
        t.fg("borderMuted", "─".repeat(paneRightW)),
        ...sel.summaryLines.slice(0, 5).map((l) => fitOverlayWidth(t.fg("dim", l), paneRightW))
      );
      else if (tab === "connectors") rightLines.push(
        fitOverlayWidth(`${t.bold(t.fg("accent", sel.name))} ${t.fg("dim", `(${sel.id})`)}`, paneRightW),
        fitOverlayWidth(`${renderMetricBadge("策略", CONNECTOR_DECISION_LABELS[sel.policy] ?? sel.policy, DECISION_TONES[sel.policy] ?? "muted", t)}  ${renderSourceBadge(sel.source, t)}`, paneRightW),
        fitOverlayWidth(t.fg("text", sel.desc), paneRightW),
        fitOverlayWidth(t.fg("muted", `关联工具: ${sel.tools.join(", ") || "(动态发现)"}`), paneRightW),
        fitOverlayWidth(t.fg("dim", "策略共享 ~/.equaxis/desktop-connector-policies.json"), paneRightW)
      );
      else rightLines.push(
        fitOverlayWidth(`${t.bold(t.fg("accent", sel.id))}  ${renderSourceBadge(sel.scope === "global" ? "global" : "project", t)}`, paneRightW),
        fitOverlayWidth(`${renderMetricBadge("事件", sel.event, "accent", t)}  ${renderMetricBadge("失败策略", sel.failurePolicy, sel.failurePolicy === "block" ? "error" : "warning", t)}  ${renderMetricBadge("超时", `${sel.timeoutMs}ms`, "muted", t)}`, paneRightW),
        fitOverlayWidth(t.fg("muted", `匹配器: ${sel.matcher}  状态: `) + renderTogglePill(sel.enabled, t), paneRightW),
        fitOverlayWidth(t.fg("text", `命令: ${sel.command}`), paneRightW),
        fitOverlayWidth(t.fg("dim", `支持事件: ${HOOK_LIFECYCLE_EVENTS.join(" · ")}`), paneRightW)
      );

      bodyLines.push(...renderTwoPaneLayout({ width: innerW, leftWidth: paneLeftW, leftLines, rightLines, theme: t }));
      if (statusMsg) bodyLines.push(t.fg("borderMuted", "─".repeat(innerW)), fitOverlayWidth(t.fg(statusTone, statusMsg), innerW));
      const footerHint = tab === "skills" ? "1-4/Tab 切页 · / 筛选 · Enter 插入 /skill:<name> · Space 总开关 · a 自动注入 · s 切作用域 · Esc 关闭"
        : tab === "connectors" ? "1-4/Tab 切页 · / 筛选 · Space/Enter 循环策略(放行/询问/拦截) · Esc 关闭"
          : tab === "plugins" ? "1-4/Tab 切页 · / 筛选 · Space/Enter 切换启停 · m 瘦身预设 · s 切作用域 · r 刷新 · Esc 关闭"
            : "1-4/Tab 切页 · / 筛选 · Space/Enter 切换启停 · s 切作用域 · r 刷新 · Esc 关闭";

      return renderOverlayBox({
        width: boxW, title: "Equaxis 扩展与生态工作台", subtitle: `Profile: ${pluginsState.profile}${pluginsState.slim && pluginsState.profile !== "raw" ? " · slim" : ""}`,
        badge: renderMetricBadge("作用域", scopeMode === "global" ? "全局" : "项目", "muted", t),
        bodyLines, footerHint, theme: t
      }).map((line) => truncateAnsiWidth(line, boxW));
    }
  };
}

/** 打开扩展与生态工作台交互浮层（支持 initialTab: "plugins" | "skills" | "connectors" | "hooks"）。 */
export async function openCustomizeCenterOverlay(ctx, pi, options = {}) {
  if (!ctx?.ui?.custom) return undefined;
  return await ctx.ui.custom(
    (tui, theme, _kb, done) => createCustomizeCenterComponent({ ctx, pi, tui, theme, done, options }),
    { overlay: true, overlayOptions: { anchor: "center", width: "92%", minWidth: 70, maxHeight: "88%" } }
  );
}
