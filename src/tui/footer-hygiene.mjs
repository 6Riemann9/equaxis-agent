/**
 * Equaxis CLI 底部状态栏静默降噪与斜杠补全净化模块：
 * - 收敛后台服务型就绪态（Equaxis enforce/CodeIntel ready/Hygiene active/notes/skills/AST/Prefix）
 * - 保留明确异常与关键会话徽章（blocked N > 0、error/fail/paused/warn、harness-flow）
 * - 在 `/` 补全列表将无前缀核心工作台命令与中文描述优先排前，旧 `equaxis-*` 别名后置而不屏蔽
 */

const ESC_SEQ_RE = /(?:\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\))/g;
const EQUAXIS_AC_WRAPPED = Symbol("equaxis.slashAutocompleteWrapped");

/** 后台静默服务型 status key（仅异常或需关注时才在底栏露出） */
export const AMBIENT_SERVICE_STATUS_KEYS = new Set([
  "equaxis",
  "equaxis-codeintel",
  "equaxis-hygiene",
  "equaxis-memory",
  "equaxis-skills",
  "equaxis-ast",
  "equaxis-prefix",
  "equaxis-protocol"
]);

/** 底部右侧快捷键文案（按终端剩余列宽自左向右逐级降级） */
export const FOOTER_HINT_CANDIDATES = Object.freeze([
  "^K 命令面板 · F2 设置 · /theme · /help",
  "^K 命令 · F2 设置 · /help",
  "^K · /help",
  "/help"
]);

/** 一等核心无前缀斜杠命令排序表（对齐桌面端工作台心智） */
export const CORE_SLASH_COMMAND_ORDER = Object.freeze([
  "config", "models", "customize", "theme", "tui", "mode",
  "swarm", "memory", "tasks", "dashboard", "help", "cmd", "model", "skills", "hotkeys",
  "search", "export", "rewind"
]);
const CORE_SLASH_INDEX = new Map(CORE_SLASH_COMMAND_ORDER.map((name, idx) => [name, idx]));

/** 常用斜杠命令的桌面同源中文说明映射 */
export const SLASH_ZH_DESC_MAP = Object.freeze({
  config: "设置中心 · 外观/治理/记忆/扩展分层配置",
  models: "模型与槽位 · 5 大功能槽位与服务商凭据",
  customize: "扩展与生态 · 插件/技能/连接器/Hooks",
  theme: "外观与主题 · 6 套桌面同源高定皮肤预览",
  tui: "TUI 快捷开关 · 圆角/极简风格与工具卡片",
  mode: "权限模式 · 6 档安全与审批边界切换",
  swarm: "Swarm 蜂巢 · 多智能体名册与公共消息板",
  memory: "记忆与知识 · 笔记/Wiki/长期记忆检索",
  tasks: "任务清单 · 结构化步骤与依赖进度看板",
  dashboard: "运行时体检 · 全量扩展状态与费用观测",
  help: "快捷键与速查 · 常用交互操作总览",
  cmd: "命令面板 · 居中模糊搜索全量工作台命令",
  model: "切换模型 · 选择当前对话主模型",
  thinking: "思考深度 · 调整推理预算 (off..max)",
  skills: "技能管理 · 浏览并启用 SKILL.md 技能包",
  hotkeys: "键盘快捷键 · Pi 原生键位速查",
  sandbox: "沙箱状态 · 查看或切换隔离执行层级",
  "harness-panel": "遥测面板 · 显示或隐藏 Harness 事件流",
  "memory-search": "记忆检索 · 按关键词检索历史笔记",
  "memory-dream": "记忆整理 · 触发 Dream 长期记忆归并",
  "approval-rules": "审批规则 · 管理工具放行与记忆授权",
  desktop: "桌面工作台 · 启动或检查 Equaxis Desktop",
  browser: "内置浏览器 · 会话浏览器控制与状态",
  login: "登录凭据 · 配置模型服务商 OAuth / Key",
  logout: "退出登录 · 移除模型服务商凭据",
  compact: "压缩上下文 · 手动总结并释放上下文窗口",
  new: "新建会话 · 开启全新对话线程",
  resume: "恢复会话 · 浏览并切换历史会话",
  tree: "会话分支树 · 跳转或分叉对话节点",
  fork: "分叉会话 · 从历史消息创建新分支",
  session: "会话统计 · 查看当前 Token 与费用概况",
  search: "会话检索 · 全文检索历史会话与定位上下文",
  export: "导出会话 · 安全脱敏导出 Markdown / JSON / HTML",
  rewind: "检查点回滚 · 浏览时间线 Diff 并安全恢复",
  reload: "重载扩展 · 重新加载插件/主题/技能",
  quit: "退出 Equaxis · 结束当前 CLI 会话",
  settings: "Pi 原生设置 · 底层编辑器与界面选项"
});

function toStatusEntries(statuses) {
  if (!statuses) return [];
  if (statuses instanceof Map) return [...statuses.entries()];
  return Array.isArray(statuses) ? statuses : Object.entries(statuses);
}

/** 判断后台服务状态文本是否包含明确告警、阻塞或失败信号。 */
export function isAmbientAttentionStatus(plainText) {
  const plain = String(plainText ?? "").trim();
  if (!plain) return false;
  const blocked = /\bblocked\s+(\d+)\b/i.exec(plain);
  if (blocked && Number(blocked[1]) > 0) return true;
  if (/\b(error|err|fail(?:ed)?|paused|warn(?:ing)?|degraded|critical|denied|over\s*budget|brake)\b/i.test(plain)) return true;
  return /(异常|失败|暂停|告警|警告|拦截|熔断|降级)/.test(plain);
}

/** 过滤底部状态栏后台例行就绪态，保留明确异常与非后台核心状态（如 `harness-flow`）。 */
export function filterFooterAmbientStatuses(statuses, options = {}) {
  const theme = options?.theme;
  const entries = toStatusEntries(statuses).sort(([a], [b]) => String(a).localeCompare(String(b)));
  const out = [];
  for (const [rawKey, rawVal] of entries) {
    const key = String(rawKey ?? "");
    const rawStr = String(rawVal ?? "").split(/\r?\n/)[0].trim();
    const plain = rawStr.replace(ESC_SEQ_RE, "").trim();
    if (!plain) continue;
    if (key.startsWith("equaxis.event") || plain.startsWith("equaxis.event:v1:")) continue;
    if (plain.startsWith("{") && plain.endsWith("}")) continue;
    if (AMBIENT_SERVICE_STATUS_KEYS.has(key)) {
      if (!isAmbientAttentionStatus(plain)) continue;
      if (rawStr === plain && theme && typeof theme.fg === "function") {
        try {
          out.push(theme.fg("warning", plain));
          continue;
        } catch {
          // catch-ok: 自定义主题缺少 warning 令牌时安全降级为原始状态文本。
        }
      }
    }
    out.push(rawStr);
  }
  return out;
}

/** 按左侧状态宽度与终端总列宽选取最合适的右侧快捷键提示。 */
export function pickFooterShortcutHint(leftWidth, totalWidth, widthMeasure, candidates = FOOTER_HINT_CANDIDATES) {
  const list = Array.isArray(candidates) && candidates.length > 0 ? candidates : FOOTER_HINT_CANDIDATES;
  return list.find((hint) => leftWidth + 2 + widthMeasure(hint) <= totalWidth) ?? list[list.length - 1];
}

/** 对 `/` 命令补全候选做中文注解与优先级排序（绝不删减任何已有命令）。 */
export function rankAndAnnotateSlashItems(items, typedPrefix = "") {
  if (!Array.isArray(items) || items.length === 0) return [];
  const typed = String(typedPrefix ?? "").trim().toLowerCase();
  const explicitEquaxis = typed.startsWith("equaxis-");
  const annotated = items.map((item, index) => {
    const name = String(item?.value ?? item?.label ?? "");
    const zh = SLASH_ZH_DESC_MAP[name];
    const isLegacyAlias = name.startsWith("equaxis-");
    const description = zh ? zh : isLegacyAlias && item?.description ? `[兼容别名] ${item.description}` : item?.description;
    const coreRank = CORE_SLASH_INDEX.has(name) ? CORE_SLASH_INDEX.get(name) : 999;
    let tier = 2;
    if (CORE_SLASH_INDEX.has(name)) tier = 0;
    else if (!isLegacyAlias && !name.startsWith("skill:") && zh) tier = 1;
    else if (name.startsWith("skill:")) tier = 3;
    else if (isLegacyAlias) tier = 4;
    const prefixRank = typed && name.toLowerCase().startsWith(typed) ? 0 : 1;
    return { item: description ? { ...item, description } : { ...item }, index, tier, prefixRank, coreRank };
  });
  if (explicitEquaxis) return annotated.map((entry) => entry.item);
  annotated.sort((a, b) =>
    a.tier !== b.tier ? a.tier - b.tier : typed && a.prefixRank !== b.prefixRank ? a.prefixRank - b.prefixRank : a.coreRank !== b.coreRank ? a.coreRank - b.coreRank : a.index - b.index
  );
  return annotated.map((entry) => entry.item);
}

/** 包装 Pi `AutocompleteProvider`，仅优化顶级 `/命令` 排序与中文说明，保留旧命令与 `@文件` 补全。 */
export function wrapEquaxisSlashAutocomplete(baseProvider) {
  if (!baseProvider || typeof baseProvider.getSuggestions !== "function") return baseProvider;
  if (baseProvider[EQUAXIS_AC_WRAPPED]) return baseProvider;
  const wrapped = {
    [EQUAXIS_AC_WRAPPED]: true,
    ...(baseProvider.triggerCharacters ? { triggerCharacters: baseProvider.triggerCharacters } : {}),
    async getSuggestions(lines, cursorLine, cursorCol, options) {
      const result = await baseProvider.getSuggestions(lines, cursorLine, cursorCol, options);
      if (!result || !Array.isArray(result.items) || result.items.length === 0) return result;
      const prefix = String(result.prefix ?? "");
      if (!prefix.startsWith("/") || prefix.includes(" ") || prefix.slice(1).includes("/")) return result;
      return { ...result, items: rankAndAnnotateSlashItems(result.items, prefix.slice(1)) };
    },
    applyCompletion: (lines, cursorLine, cursorCol, item, prefix) => baseProvider.applyCompletion(lines, cursorLine, cursorCol, item, prefix)
  };
  if (typeof baseProvider.shouldTriggerFileCompletion === "function") {
    wrapped.shouldTriggerFileCompletion = (lines, cursorLine, cursorCol) =>
      baseProvider.shouldTriggerFileCompletion(lines, cursorLine, cursorCol);
  }
  return wrapped;
}

/**
 * 解析 `git status --porcelain=v1 -b` 输出为分支与变更计数字段。
 * @param {string} stdout
 * @param {string | null} [fallbackBranch]
 * @returns {{ branch: string | null, staged: number, modified: number, untracked: number }}
 */
export function parseGitPorcelainOutput(stdout, fallbackBranch = null) {
  let branch = fallbackBranch;
  let staged = 0;
  let modified = 0;
  let untracked = 0;
  for (const rawLine of String(stdout ?? "").split(/\r?\n/)) {
    if (!rawLine) continue;
    if (rawLine.startsWith("## ")) {
      const headSpec = rawLine.slice(3).trim();
      if (!headSpec.startsWith("HEAD (no branch)") && !headSpec.startsWith("No commits yet on ")) {
        const cleanBranch = headSpec.split("...")[0].trim();
        if (cleanBranch) branch = cleanBranch;
      } else if (headSpec.startsWith("No commits yet on ")) {
        const initBranch = headSpec.slice("No commits yet on ".length).trim();
        if (initBranch) branch = initBranch;
      }
      continue;
    }
    if (rawLine.startsWith("?? ")) {
      untracked += 1;
      continue;
    }
    const idxCh = rawLine[0] ?? " ";
    const wtCh = rawLine[1] ?? " ";
    if (idxCh !== " " && idxCh !== "?") staged += 1;
    if (wtCh !== " " && wtCh !== "?") modified += 1;
  }
  return { branch, staged, modified, untracked };
}
