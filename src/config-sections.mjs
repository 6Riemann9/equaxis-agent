/**
 * Equaxis CLI 设置中心元数据注册表：
 * - 重组为 7 大中文分组（appearance / models / governance / memory / tasks / extensions / monitoring）
 * - 每个字段均具备中文标签、说明、检索关键词、枚举中文释义、数值范围步长及热重载标记
 * - 修复 setAtPath(obj, dotPath, undefined) 删叶后的空父对象 `{}` 递归清理
 */

const THINKING_OPTIONS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const THINKING_LABELS = Object.freeze({
  off: "关闭思考（直出响应）",
  minimal: "极简推理（1k tokens）",
  low: "轻量推理（2k tokens）",
  medium: "均衡推理（8k tokens）",
  high: "深度推理（16k tokens）",
  xhigh: "超高深度（32k tokens）",
  max: "极限思考（模型上限）"
});

const STORAGE_SCOPE_OPTIONS = ["project-global", "workspace"];
const STORAGE_SCOPE_LABELS = Object.freeze({
  "project-global": "用户目录按项目隔离（~/.equaxis/projects/<repo>）",
  workspace: "工作区本地目录（需注意 .gitignore）"
});

function field(key, labelZh, type, descriptionZh, keywords, extra = {}) {
  return {
    key,
    label: labelZh,
    labelZh,
    type,
    hotReload: extra.hotReload ?? true,
    keywords,
    description: descriptionZh,
    descriptionZh,
    ...extra
  };
}

export const CONFIG_SECTIONS = [
  // ─── 1. 外观与交互 ──────────────────────────────────────────────────
  {
    id: "appearance",
    label: "外观与交互",
    titleZh: "外观与交互",
    subtitleZh: "终端主题皮肤、圆角框体风格、工具卡片与桌面目录",
    description: "终端主题皮肤、圆角框体风格、工具卡片与桌面目录",
    icon: "🎨",
    order: 1,
    file: "equaxis",
    keys: [
      field("ui.theme", "界面主题皮肤", "enum",
        "选择 CLI 交互界面主题皮肤（支持 6 套桌面同源高定皮肤及跟随系统），保存后立即实时切换预览。",
        ["theme", "skin", "dark", "light", "主题", "皮肤", "配色", "暮墨", "瓷青", "宣纸"], {
          options: ["", "equaxis-twilight", "equaxis-obsidian", "equaxis-tokyo", "equaxis-nord", "equaxis-celadon", "equaxis-paper", "system", "dark", "light"],
          optionLabels: {
            "": "默认（Twilight Ink 青岚暮色）",
            "equaxis-twilight": "青岚暮色 · Twilight Ink（默认深色）",
            "equaxis-obsidian": "01 暮墨温玉 · Obsidian（桌面暗色同源）",
            "equaxis-tokyo": "东京夜岚 · Tokyo Night",
            "equaxis-nord": "极地冰蓝 · Nord Frost",
            "equaxis-celadon": "02 汝窑瓷青 · Celadon（桌面浅色同源）",
            "equaxis-paper": "03 宣纸墨石 · Atelier（桌面暖纸同源）",
            system: "跟随终端系统调色板",
            dark: "Pi 原生深色",
            light: "Pi 原生浅色"
          }
        }),
      field("ui.style", "界面框体风格", "enum",
        "控制顶部 Header 与编辑器外观风格：rounded 展示官方图标与圆角边框，minimal 为极简紧凑横线模式。",
        ["style", "rounded", "minimal", "外观", "圆角", "极简", "边框"], {
          options: ["rounded", "minimal"],
          optionLabels: { rounded: "圆角桌面风（Logo + 圆角边框）", minimal: "极简横线（轻量低噪）" }
        }),
      field("ui.toolCards", "紧凑工具卡片", "boolean",
        "开启后以无脏底色圆角卡片展示 bash/read/edit/todo/swarm 调用与折叠摘要；关闭则回退 Pi 默认渲染。",
        ["tool", "cards", "render", "工具卡片", "折叠", "渲染"]),
      field("ui.builtinTui", "启用内置 Equaxis TUI", "boolean",
        "关闭后将主动让出 Header/Footer/编辑器接管权，方便配合第三方全套 TUI 外壳扩展运行。",
        ["tui", "builtin", "shell", "内置界面", "让位"], { hotReload: false }),
      field("ui.externalExtensions", "外部 UI 扩展白名单", "array",
        "列出需在启动时追加加载的第三方 Pi UI 扩展包名或路径（如 pi-md-render）。",
        ["external", "plugins", "extensions", "外部插件", "扩展"], { hotReload: false }),
      field("desktop.home", "桌面端数据目录覆盖", "string",
        "为 Equaxis Desktop 指定独立的本地数据根目录覆盖路径；留空时使用默认 ~/.equaxis。",
        ["desktop", "home", "path", "桌面端", "数据目录"], { hotReload: false }),
      field("desktop.worktreeLocation", "Worktree 存放位置", "enum",
        "决定 Desktop 与隔离工作流创建 Git Worktree 时的默认父目录策略。",
        ["worktree", "git", "location", "工作树", "隔离目录"], {
          options: ["project-local", "global-root"],
          optionLabels: { "project-local": "项目内 .equaxis/worktrees", "global-root": "全局用户根目录集中托管" }
        })
    ]
  },

  // ─── 2. 模型与思考 ──────────────────────────────────────────────────
  {
    id: "models",
    label: "模型与思考",
    titleZh: "模型与思考",
    subtitleZh: "Pi 主模型设置、推理深度、白名单与多槽位智能体模型",
    description: "Pi 主模型设置、推理深度、白名单与多槽位智能体模型",
    icon: "🧠",
    order: 2,
    file: "equaxis",
    keys: [
      field("defaultProvider", "默认主服务商", "string",
        "新会话未指定模型时默认使用的 Pi 服务商 ID（如 openai、anthropic、deepseek），写入对应作用域 settings.json。",
        ["provider", "default", "pi", "settings", "服务商", "主模型"], { file: "settings", hotReload: false }),
      field("defaultModel", "默认主模型 ID", "string",
        "新会话启动时默认选用的模型 ID（与默认主服务商配合），写入对应作用域 settings.json。",
        ["model", "default", "pi", "settings", "默认模型", "主模型"], { file: "settings", hotReload: false }),
      field("defaultThinkingLevel", "默认思考强度", "enum",
        "控制支持扩展思考模型的默认推理预算档位（off 至 max），写入对应作用域 settings.json。",
        ["thinking", "reasoning", "effort", "思考", "推理深度"], {
          file: "settings",
          hotReload: false,
          options: THINKING_OPTIONS,
          optionLabels: THINKING_LABELS
        }),
      field("enabledModels", "可用模型白名单", "array",
        "限制会话切换器中展示的 provider/model 过滤模式；为空时展示完整可用模型目录。",
        ["enabledModels", "whitelist", "scope", "模型白名单", "过滤"], { file: "settings", hotReload: false }),
      field("runtime.profile", "扩展配置档位 (Profile)", "enum",
        "选择启动时激活的扩展组合档位；默认 full（全量扩展配合按需懒加载），变更后重启或按 R 生效。",
        ["profile", "runtime", "full", "minimal", "raw", "档位", "配置文件"], {
          hotReload: false,
          options: ["raw", "minimal", "full"],
          optionLabels: {
            raw: "raw（纯净 Pi 原生，零 Equaxis 扩展）",
            minimal: "minimal（仅安全基线与可靠性内核）",
            full: "full（默认：全量扩展 + 专科工具按需懒加载）"
          }
        }),
      field("providers.default", "Equaxis 默认服务商", "string",
        "Equaxis 内部回退链路优先使用的服务商标识（如 deepseek、openai、anthropic）。",
        ["providers", "fallback", "默认服务商"]),
      field("providers.thinking.defaultLevel", "Equaxis 默认思考预算档", "enum",
        "当工作区配置需要覆盖默认思考等级时生效。",
        ["thinking", "budget", "思考预算"], { options: THINKING_OPTIONS, optionLabels: THINKING_LABELS }),
      field("plan.planner.provider", "规划器服务商 (Planner)", "string",
        "为 Plan Mode 指定专用推理服务商；留空时自动回退当前主会话模型。",
        ["plan", "planner", "provider", "规划", "架构师"]),
      field("plan.planner.model", "规划器模型 ID (Planner)", "string",
        "建议配置推理能力更强的模型用于架构规划；留空则沿用主会话模型。",
        ["plan", "planner", "model", "规划模型"]),
      field("swarm.worker.provider", "Swarm 执行器服务商", "string",
        "为 Swarm 子智能体指定默认服务商，实现强模型规划+快模型并发执行；留空回退主模型。",
        ["swarm", "worker", "provider", "蜂巢", "并行执行"]),
      field("swarm.worker.model", "Swarm 执行器模型 ID", "string",
        "为 Swarm Worker 指定默认模型 ID；留空时自动沿用主会话模型。",
        ["swarm", "worker", "model", "蜂巢模型"]),
      field("advisor.enabled", "启用决策顾问 (Advisor)", "boolean",
        "开启后在复杂计划或高危操作前自动触发顾问模型给出风控审查意见。",
        ["advisor", "review", "顾问", "建议"]),
      field("advisor.provider", "顾问服务商", "string",
        "指定顾问模型所在的服务商；留空时复用主会话模型。",
        ["advisor", "provider", "顾问服务商"]),
      field("advisor.model", "顾问模型 ID", "string",
        "指定用于决策复核的顾问模型 ID；留空时复用主会话模型。",
        ["advisor", "model", "顾问模型"]),
      field("advisor.mode", "顾问介入模式", "enum",
        "recommend 仅向主模型提供风险提示；block_on_negative 在顾问判定负面结果时阻断该次操作。",
        ["advisor", "mode", "block", "顾问模式"], {
          options: ["recommend", "block_on_negative"],
          optionLabels: { recommend: "仅给出建议（不拦截执行）", block_on_negative: "负面评估时主动拦截" }
        }),
      field("advisor.complexPlanStepThreshold", "复杂计划触发步数阈值", "number",
        "当执行计划步骤数达到或超过该阈值（1..100）时触发顾问介入评估。",
        ["advisor", "threshold", "steps", "步数阈值"], { min: 1, max: 100, step: 1 })
    ]
  },

  // ─── 3. 安全与沙箱 ──────────────────────────────────────────────────
  {
    id: "governance",
    label: "安全与沙箱",
    titleZh: "安全与沙箱",
    subtitleZh: "策略执行模式、越界编辑审批、注入防护、成本熔断与沙箱隔离",
    description: "策略执行模式、越界编辑审批、注入防护、成本熔断与沙箱隔离",
    icon: "🛡️",
    order: 3,
    file: "equaxis",
    keys: [
      field("desktop.defaultPermissionMode", "桌面端默认权限档位", "enum",
        "同步配置桌面端新建线程时采用的默认权限模式。",
        ["permission", "mode", "desktop", "governance", "权限", "档位"], {
          options: ["", "default", "acceptEdits", "plan", "auto", "dontAsk", "bypass", "zen"],
          optionLabels: {
            "": "跟随工作区或会话默认",
            default: "标准确认（高危操作需人工确认）",
            acceptEdits: "自动放行编辑（仅保留高危命令确认）",
            plan: "只读规划模式（Plan Mode）",
            auto: "智能自动治理",
            dontAsk: "非高危静默放行",
            bypass: "跳过沙箱内审批（慎用）",
            zen: "Zen 全放行（无视所有风险与限制，高危）"
          }
        }),
      field("reliability.mode", "可靠性策略模式", "enum",
        "enforce 严格执行路径保护与高危审批；audit 仅记录轨迹不拦截；off 关闭护栏。",
        ["reliability", "mode", "enforce", "audit", "策略", "安全模式"], {
          options: ["enforce", "audit", "off"],
          optionLabels: { enforce: "强制执行（拦截违规并审批）", audit: "仅审计记录（不阻断）", off: "关闭策略护栏" }
        }),
      field("reliability.protectPaths", "受保护路径规则", "array",
        "始终禁止工具读写的敏感路径或通配模式（与基础规则并集合并）。",
        ["protect", "paths", "secret", "保护路径", "敏感文件"]),
      field("reliability.approval.highRiskBash", "高危 Shell 命令审批", "boolean",
        "开启后在执行破坏性、提权或高风险 Shell 命令前强制请求用户确认。",
        ["bash", "approval", "highRisk", "高危命令", "审批"]),
      field("reliability.approval.writesOutsideWorkspace", "工作区外写入审批", "boolean",
        "防止 Agent 未经许可修改项目根目录以外的系统或用户文件。",
        ["outside", "workspace", "write", "越界写入"]),
      field("reliability.approval.externalEditPolicy", "工作区外编辑策略", "enum",
        "prompt 逐次确认；auto 自动放行白名单目录（须先配置 externalEditRoots）；deny 严格拒绝区外写入。",
        ["externalEditPolicy", "external", "deny", "prompt", "外部编辑", "策略"], {
          options: ["prompt", "auto", "deny"],
          optionLabels: { prompt: "每次询问确认", auto: "白名单目录自动放行", deny: "直接拒绝外部编辑" }
        }),
      field("reliability.approval.externalEditRoots", "外部编辑白名单目录", "array",
        "当外部编辑策略为 auto 时必须至少包含一项（须为绝对路径或 <workspace> 占位符）。",
        ["externalEditRoots", "roots", "whitelist", "外部目录", "白名单"]),
      field("reliability.approval.sessionFork", "会话分支 (Fork) 审批", "boolean",
        "开启后在执行会话 fork 分叉前提示用户确认。",
        ["fork", "session", "分支审批"]),
      field("reliability.approval.denyRephrase", "拦截后禁止换言绕过", "boolean",
        "防止模型在审批被拒后立即换种命令或参数试图绕过人工否决。",
        ["denyRephrase", "bypass", "绕过防护"]),
      field("reliability.approval.batchPerTurn", "同轮次合并批量审批", "boolean",
        "减少连续多工具调用时频繁打断的弹窗次数。",
        ["batch", "approval", "合并审批"]),
      field("reliability.approval.timeoutMs", "审批等待超时 (ms)", "number",
        "审批对话框等待响应的超时时间（0 至 86,400,000 ms），0 表示不限时。",
        ["timeout", "approval", "审批超时"], { min: 0, max: 86400000, step: 5000 }),
      field("reliability.promptInjection.enabled", "提示词注入检测", "boolean",
        "开启后对外部网页与文件内容返回进行提示词注入风险扫描。",
        ["promptInjection", "security", "注入检测", "提示注入"]),
      field("reliability.promptInjection.mode", "注入检测响应模式", "enum",
        "选择 warn 标记警告、quarantine 隔离包裹、audit 静默记账、block 直接拦截或 off 关闭。",
        ["promptInjection", "mode", "quarantine", "block", "注入模式"], {
          options: ["warn", "quarantine", "audit", "block", "off"],
          optionLabels: {
            warn: "警告标记（提示风险）",
            quarantine: "隔离包裹（保留内容并强加被动数据边界，不阻断）",
            audit: "仅写入审计日志",
            block: "直接拦截高风险内容",
            off: "关闭处置"
          }
        }),
      field("reliability.promptInjection.minSeverity", "注入最低告警级别", "enum",
        "调节注入检测触发的最低严重度门槛，避免低风险文本过多误报。",
        ["severity", "promptInjection", "风险级别"], {
          options: ["low", "medium", "high"],
          optionLabels: { low: "低敏以上（全部捕获）", medium: "中危以上（推荐平衡）", high: "仅高危确认特征" }
        }),
      field("reliability.costBrake.enabled", "启用费用熔断器", "boolean",
        "单会话累计花费达到预算上限时自动刹车，防止异常循环烧费。",
        ["costBrake", "budget", "usd", "费用熔断", "预算"]),
      field("reliability.costBrake.maxSessionCostUsd", "单会话费用上限 (USD)", "number",
        "会话估算开销超过该美元限额（>= 0.01）后停止继续调度工具。",
        ["cost", "maxSessionCostUsd", "费用上限", "美元"], { min: 0.01, max: 10000, step: 0.5 }),
      field("reliability.costBrake.warnAtFraction", "费用预警比例", "number",
        "花费达到单会话预算该比例（如 0.8 即 80%）时提前发出成本提醒。",
        ["warnAtFraction", "cost", "预警比例"], { min: 0.1, max: 1, step: 0.05 }),
      field("reliability.checkpoints.enabled", "启用安全快照 (Checkpoints)", "boolean",
        "开启后在变更文件前创建 Shadow Git 检查点，支持随时回滚代码状态。",
        ["checkpoints", "shadow", "rollback", "快照", "回滚"]),
      field("reliability.limits.maxToolCallsPerTurn", "单轮最大工具调用数", "number",
        "限制单轮对话最多执行的工具次数 (1..1000)，防止死循环。",
        ["limits", "maxToolCalls", "工具上限"], { min: 1, max: 1000, step: 1 }),
      field("reliability.limits.maxHighRiskCallsPerTurn", "单轮最大高危调用数", "number",
        "单轮高危工具次数超过阈值后将强制转为审批或拦截 (0..100)。",
        ["limits", "highRisk", "高危上限"], { min: 0, max: 100, step: 1 }),
      field("reliability.limits.maxRepairAttemptsPerError", "同类错误最大自修复次数", "number",
        "连续遇到同一错误签名时的最多修复尝试次数 (0..10)，超限触发保护中断。",
        ["limits", "repair", "retry", "自修复", "错误重试"], { min: 0, max: 10, step: 1 }),
      field("reliability.limits.maxRepeatedCalls", "连续重复调用拦截阈值", "number",
        "同一工具与参数签名连续重复调用的上限 (1..50)，防止模型死循环。",
        ["limits", "repeated", "loop", "重复调用", "死循环"], { min: 1, max: 50, step: 1 }),
      field("reliability.toolRouting.enabled", "智能工具路由排序", "boolean",
        "启用工具候选安全与能力匹配度排序路由策略。",
        ["toolRouting", "routing", "工具路由"]),
      field("reliability.toolRouting.maxCandidates", "工具检索默认返回候选数", "number",
        "tool_search 在未显式传入 limit 时的默认最大返回候选数量 (1..50)。",
        ["toolRouting", "maxCandidates", "tool_search", "工具候选"], { min: 1, max: 50, step: 1 }),
      field("reliability.commandAllowlist.enabled", "启用只读命令白名单", "boolean",
        "开启后 ls、cat、git status 等纯只读命令视为低风险直接放行。",
        ["allowlist", "bash", "命令白名单"]),
      field("reliability.commandAllowlist.extraCommands", "自定义白名单命令", "array",
        "添加项目常用只读或测试命令名，合并到内置只读命令白名单中。",
        ["extraCommands", "allowlist", "额外命令"]),
      field("sandbox.enabled", "启用命令隔离沙箱", "boolean",
        "开启后通过操作系统/Worktree/容器/SSH 沙箱运行 bash 与 powershell 工具。",
        ["sandbox", "isolation", "沙箱", "隔离"], { hotReload: false }),
      field("sandbox.defaultTier", "默认沙箱隔离层级", "enum",
        "指定命令执行的默认隔离级别；系统不支持时受 fallbackAllowed 约束。",
        ["sandbox", "tier", "os-sandbox", "container", "worktree", "沙箱层级"], {
          options: ["host", "worktree", "os-sandbox", "container", "ssh"],
          optionLabels: {
            host: "宿主机直跑（无 OS 隔离）",
            worktree: "独立 Git Worktree 目录隔离",
            "os-sandbox": "操作系统内核沙箱（推荐）",
            container: "Docker/OCI 容器强隔离",
            ssh: "远端 SSH 主机执行"
          }
        }),
      field("sandbox.fallbackAllowed", "允许沙箱降级执行", "boolean",
        "开启时若容器或内核沙箱不可用则回退可用层级；关闭则严格 Fail-Closed 拒绝执行。",
        ["fallbackAllowed", "sandbox", "降级", "fail-closed"]),
      field("sandbox.network.policy", "沙箱出站网络策略", "enum",
        "通过内置 HTTP/CONNECT 代理控制沙箱内进程可访问的外网范围；任何模式下均强制拦截私网/元数据 SSRF。",
        ["network", "policy", "proxy", "网络策略", "域名"], {
          options: ["none", "loopback", "allowlist", "full"],
          optionLabels: {
            none: "完全断网",
            loopback: "仅允许本机回环",
            allowlist: "仅白名单域名（未受信任工作区默认）",
            full: "允许公网（SSRF 保底防护，受信任默认）"
          }
        }),
      field("sandbox.network.allowedHosts", "沙箱网络白名单域名", "array",
        "配置沙箱网络代理放行的包源与代码托管域名。",
        ["allowedHosts", "network", "whitelist", "网络白名单"]),
      field("sandbox.network.allowTunFakeIp", "沙箱 TUN Fake-IP 放行策略", "enum",
        "控制在本地代理开启 TUN Fake-IP (198.18.0.0/15) 时的沙箱网络代理放行策略。",
        ["tun", "fake-ip", "proxy", "network", "sandbox", "allowTunFakeIp", "代理", "网络"], {
          options: ["dns", "off", "all"],
          optionLabels: {
            dns: "仅放行经 DNS 解析的域名（推荐）",
            off: "严格拦截全部 Fake-IP 节点",
            all: "放行所有 Fake-IP（含字面 IP）"
          }
        }),
      field("sandbox.escalation.mode", "沙箱提权/越界处置", "enum",
        "选择在沙箱拒绝访问时提示人工授权放行，或严格拒绝。",
        ["escalation", "sandbox", "deny", "越界策略"], {
          options: ["prompt", "deny"],
          optionLabels: { prompt: "弹窗询问是否放行", deny: "直接拒绝（Fail-Closed）" }
        }),
      field("sandbox.escalation.rememberApprovedHosts", "记住已批准的域名", "boolean",
        "在同会话后续调用中记住人工审批放行过的主机名。",
        ["remember", "hosts", "记住域名"]),
      field("sandbox.windows.engine", "Windows 沙箱引擎", "enum",
        "仅在 Windows 宿主上生效，决定进程令牌与作业对象隔离方案。",
        ["windows", "engine", "restricted-token", "沙箱引擎"], {
          hotReload: false,
          options: ["auto", "restricted-token", "elevated-user", "fallback"],
          optionLabels: { auto: "自动探测最佳引擎", "restricted-token": "受限令牌 + Job Object", "elevated-user": "独立低权用户隔离", fallback: "兼容降级模式" }
        }),
      field("sandbox.ssh.host", "SSH 远程沙箱主机别名", "string",
        "填写 SSH Config 中的主机别名（tier=ssh 时使用，不可由 '-' 开头）。",
        ["ssh", "host", "remote", "远程主机"], { hotReload: false })
    ]
  },

  // ─── 4. 记忆与知识 ──────────────────────────────────────────────────
  {
    id: "memory",
    label: "记忆与知识",
    titleZh: "记忆与知识",
    subtitleZh: "长期文件记忆、Dream 整理、侧查筛选、代码图谱与文档 Wiki",
    description: "长期文件记忆、Dream 整理、侧查筛选、代码图谱与文档 Wiki",
    icon: "🗂️",
    order: 4,
    file: "equaxis",
    keys: [
      field("memory.enabled", "启用长期记忆系统", "boolean",
        "开启后支持跨会话 MEMORY.md 与笔记读写、自动召回及 Dream 知识沉淀。",
        ["memory", "enabled", "记忆开关"], { hotReload: false }),
      field("memory.backend", "记忆存储后端", "enum",
        "默认使用纯 Node 文件式四层记忆后端。",
        ["memory", "backend", "file", "后端"], {
          hotReload: false,
          options: ["file", "unconfigured"],
          optionLabels: { file: "纯 Node 文件式四层记忆（推荐）", unconfigured: "未配置（禁用持久化）" }
        }),
      field("memory.storage", "记忆存放作用域", "enum",
        "project-global 按仓库哈希隔离存放在 ~/.equaxis；workspace 存放在项目目录内。",
        ["storage", "project-global", "workspace", "存储位置"], {
          hotReload: false,
          options: STORAGE_SCOPE_OPTIONS,
          optionLabels: STORAGE_SCOPE_LABELS
        }),
      field("memory.rootDir", "记忆数据目录", "string",
        "指定工作区内相对路径或受控绝对路径（禁止包含 .. 越界）。",
        ["rootDir", "memory", "目录路径"], { hotReload: false }),
      field("memory.autoRecall", "每轮自动召回记忆", "boolean",
        "根据当前提问与词法匹配结果在尾部动态追加相关长期记忆。",
        ["autoRecall", "recall", "自动召回"]),
      field("memory.recallLimit", "单轮最大召回条数", "number",
        "控制单次自动召回注入的笔记数量上限 (1..100)。",
        ["recallLimit", "limit", "召回条数"], { min: 1, max: 100, step: 1 }),
      field("memory.maxContextChars", "记忆注入字符上限", "number",
        "限制记忆块注入总字符数 (256..1,000,000)，避免挤占代码上下文。",
        ["maxContextChars", "chars", "字符上限"], { min: 256, max: 1000000, step: 500 }),
      field("memory.governance.enabled", "记忆分层保留治理", "boolean",
        "按热/温/冷天数周期管理记忆保留并落盘审计记录。",
        ["governance", "retention", "记忆治理", "审计"]),
      field("memory.segmentation.enabled", "长记忆自动分段", "boolean",
        "超过片段阈值时自动拆分记忆段落，减少单条噪声。",
        ["segmentation", "split", "分段"]),
      field("memory.dream.enabled", "启用 Dream 整理巩固", "boolean",
        "允许通过 /memory-dream 或触发条件将短期会话提炼为长期笔记。",
        ["dream", "consolidation", "整理", "巩固"]),
      field("memory.dream.onShutdown", "退出会话时自动 Dream", "boolean",
        "开启后在满足间隔条件时于会话结束阶段静默归档经验。",
        ["dream", "onShutdown", "退出整理"]),
      field("memory.dream.minIntervalHours", "Dream 最小触发间隔 (小时)", "number",
        "两次自动 Dream 之间需间隔的小时数 (1..720)。",
        ["dream", "interval", "最小间隔"], { min: 1, max: 720, step: 1 }),
      field("memory.dream.minNewSessions", "Dream 最小新增会话数", "number",
        "累计多少个新会话后允许触发 Dream (1..1000)。",
        ["dream", "sessions", "新会话数"], { min: 1, max: 1000, step: 1 }),
      field("memory.dream.maxEntries", "Dream 单次最大提取条目", "number",
        "单轮 Dream 最多合并整理的历史笔记条目数 (1..500)。",
        ["dream", "maxEntries", "条目上限"], { min: 1, max: 500, step: 10 }),
      field("memory.dream.provider", "Dream 模型服务商", "string",
        "可指定轻量低价模型服务商负责后台记忆整理（留空跟随主模型）。",
        ["dream", "provider", "整理服务商"]),
      field("memory.dream.model", "Dream 模型 ID", "string",
        "Dream 整理使用的模型 ID（留空时自动回退当前会话主模型）。",
        ["dream", "model", "整理模型"]),
      field("memory.sideQuery.enabled", "启用记忆侧查重排 (SideQuery)", "boolean",
        "开启后先做词法预筛，再由辅模型语义重排（需底层 config schema 支持写盘）。",
        ["sideQuery", "rerank", "侧查", "重排"]),
      field("memory.sideQuery.provider", "记忆侧查服务商", "string",
        "指定 memory.sideQuery 使用的服务商 ID（留空回退会话模型）。",
        ["sideQuery", "provider", "侧查服务商"]),
      field("memory.sideQuery.model", "记忆侧查模型 ID", "string",
        "指定 memory.sideQuery 使用的模型 ID（留空回退会话模型）。",
        ["sideQuery", "model", "侧查模型"]),
      field("codeGraph.enabled", "启用代码图谱索引", "boolean",
        "支持通过 code_graph_query 查询跨文件定义与引用关系。",
        ["codeGraph", "index", "代码图谱", "符号索引"], { hotReload: false }),
      field("codeGraph.rootDir", "代码图谱缓存目录", "string",
        "代码图谱索引产物存储相对路径（默认 .pi/runtime/code-graph）。",
        ["codeGraph", "rootDir", "图谱目录"], { hotReload: false }),
      field("codeGraph.includeDirs", "代码图谱索引目录", "array",
        "指定要纳入代码图谱扫描的源码子目录（如 src、packages）。",
        ["codeGraph", "includeDirs", "索引目录"]),
      field("codeGraph.maxFiles", "代码图谱最大文件数", "number",
        "代码图谱扫描文件的最大数量上限 (1..100,000)。",
        ["codeGraph", "maxFiles", "文件上限"], { min: 1, max: 100000, step: 100 }),
      field("wiki.enabled", "启用文档 Wiki 索引", "boolean",
        "为文档目录建立确定性切片与关系检索能力。",
        ["wiki", "docs", "文档", "知识库"], { hotReload: false }),
      field("wiki.rootDir", "Wiki 索引目录", "string",
        "文档 Wiki 索引存储位置（默认 .pi/runtime/wiki）。",
        ["wiki", "rootDir", "wiki目录"], { hotReload: false }),
      field("wiki.includeDirs", "Wiki 扫描目录", "array",
        "列出需被扫描建库的文档目录（如 docs）。",
        ["wiki", "includeDirs", "文档目录"]),
      field("wiki.maxFiles", "Wiki 最大文件数", "number",
        "Wiki 建库最大文档数量上限 (1..100,000)。",
        ["wiki", "maxFiles", "文档上限"], { min: 1, max: 100000, step: 100 })
    ]
  },

  // ─── 5. 多智能体与任务 ──────────────────────────────────────────────
  {
    id: "tasks",
    label: "多智能体与任务",
    titleZh: "多智能体与任务",
    subtitleZh: "子智能体并发调度、隔离工作树、持久目标状态与优化账本",
    description: "子智能体并发调度、隔离工作树、持久目标状态与优化账本",
    icon: "🤖",
    order: 5,
    file: "equaxis",
    keys: [
      field("subagents.enabled", "启用子智能体引擎", "boolean",
        "控制是否注册并允许调度独立进程子智能体执行并发子任务。",
        ["subagents", "swarm", "多智能体", "子代理"], { hotReload: false }),
      field("subagents.maxConcurrent", "最大并发子智能体数", "number",
        "同时运行的子智能体进程数量上限 (1..32)。",
        ["maxConcurrent", "parallel", "并发数"], { min: 1, max: 32, step: 1 }),
      field("subagents.budgets.timeoutMs", "子智能体超时 (ms)", "number",
        "单次子智能体执行超过该时间 (100..600,000 ms) 后中止回收。",
        ["timeoutMs", "subagents", "超时"], { min: 100, max: 600000, step: 5000 }),
      field("subagents.budgets.maxRetries", "子智能体最大重试次数", "number",
        "子智能体失败后的自动重试次数上限 (0..5)。",
        ["maxRetries", "retry", "重试次数"], { min: 0, max: 5, step: 1 }),
      field("subagents.persistence.enabled", "子智能体状态持久化", "boolean",
        "开启后将子智能体事件流与快照写入本地状态目录，支持 Swarm 看板查询。",
        ["persistence", "snapshot", "持久化"]),
      field("subagents.isolation.enabled", "子智能体运行隔离", "boolean",
        "隔离输出目录并清理敏感环境变量，降低互相污染风险。",
        ["isolation", "subagents", "运行隔离"]),
      field("subagents.isolation.scrubEnv", "清洗子进程环境变量", "boolean",
        "启动子智能体前仅保留运行必需与白名单环境变量。",
        ["scrubEnv", "env", "环境变量清洗"]),
      field("subagents.isolation.worktree", "默认启用 Worktree 隔离", "boolean",
        "为写代码类子智能体默认分配独立 Git Worktree，防止踩踏主工作区。",
        ["worktree", "git", "隔离分支"]),
      field("subagents.evidence.enabled", "子智能体产物证据校验", "boolean",
        "要求子智能体汇报结果时附带变更/校验证据，提升可验证性。",
        ["evidence", "verify", "证据校验"]),
      field("goalState.enabled", "启用持久目标追踪", "boolean",
        "在重启或长周期任务恢复时自动载入历史目标进度与配额。",
        ["goalState", "goal", "持久目标"], { hotReload: false }),
      field("goalState.rootDir", "目标状态存储目录", "string",
        "持久目标 JSON 状态包存放相对目录（默认 .pi/runtime/goals）。",
        ["goalState", "rootDir", "目标目录"], { hotReload: false }),
      field("goalState.defaultQuota.tokenBudget", "目标默认 Token 配额", "number",
        "单个长期目标在周期窗口内的 Token 预算上限。",
        ["tokenBudget", "quota", "token配额"], { min: 1, max: 1000000000, step: 10000 }),
      field("goalState.defaultQuota.windowHours", "配额统计窗口 (小时)", "number",
        "目标配额滑动重置窗口时长 (1..8760 小时)。",
        ["windowHours", "quota", "窗口小时"], { min: 1, max: 8760, step: 1 }),
      field("goalState.autoWake.enabled", "启用目标定时唤醒", "boolean",
        "开启后允许后台守护按配置周期推进未完成目标。",
        ["autoWake", "schedule", "自动唤醒"]),
      field("goalState.autoWake.intervalMinutes", "自动唤醒间隔 (分钟)", "number",
        "后台自动唤醒检查的时间间隔 (5..1440 分钟)。",
        ["intervalMinutes", "autoWake", "唤醒间隔"], { min: 5, max: 1440, step: 5 }),
      field("refine.enabled", "启用优化账本 (Refine)", "boolean",
        "开启后可通过 /equaxis-refine 追踪并复盘改进条目。",
        ["refine", "ledger", "优化账本"], { hotReload: false }),
      field("refine.rootDir", "Refine 账本目录", "string",
        "Refine 账本数据持久化相对目录（默认 .pi/runtime/refine）。",
        ["refine", "rootDir", "账本目录"], { hotReload: false })
    ]
  },

  // ─── 6. 技能与扩展 ──────────────────────────────────────────────────
  {
    id: "extensions",
    label: "技能与扩展",
    titleZh: "技能与扩展",
    subtitleZh: "SKILL.md 技能加载、扩展合约启停与 LSP / DAP 协议端口",
    description: "SKILL.md 技能加载、扩展合约启停与 LSP / DAP 协议端口",
    icon: "🔧",
    order: 6,
    file: "equaxis",
    keys: [
      field("skills.enabled", "启用技能系统 (Skills)", "boolean",
        "控制是否加载工作区及用户目录的 SKILL.md 技能包。",
        ["skills", "enabled", "技能开关"], { hotReload: false }),
      field("skills.rootDir", "项目技能根目录", "string",
        "项目级 SKILL.md 技能存放相对目录（默认 .pi/skills）。",
        ["skills", "rootDir", "技能目录"], { hotReload: false }),
      field("skills.autoInject", "按需自动注入技能", "boolean",
        "在系统提示词按需预算内自动注入匹配当前任务的技能规范。",
        ["autoInject", "skills", "自动注入"]),
      field("skills.maxContextTokens", "技能注入 Token 预算", "number",
        "单轮自动注入技能文本的最大 Token 预算 (100..1,000,000)。",
        ["maxContextTokens", "skills", "token预算"], { min: 100, max: 1000000, step: 200 }),
      field("skills.requiredNames", "强制启用技能列表", "array",
        "填入技能 ID 后，无论查询关键词如何都将始终注入该技能。",
        ["requiredNames", "skills", "必选技能"]),
      field("extensions.manifest", "扩展合约清单路径", "string",
        "指向 contracts.json 的工作区相对路径（默认 .pi/extensions/contracts.json）。",
        ["manifest", "contracts", "扩展清单"], { hotReload: false }),
      field("extensions.enabled", "强制启用扩展列表", "array",
        "不受 profile 限制强制激活的扩展 ID 列表（不可与 disabled 重叠）；按 R 重载生效。",
        ["extensions", "enabled", "启用扩展"], { hotReload: false }),
      field("extensions.disabled", "禁用扩展列表", "array",
        "显式禁用的非 fatal 扩展 ID 列表（不可与 enabled 重叠）；按 R 重载生效。",
        ["extensions", "disabled", "禁用扩展"], { hotReload: false }),
      field("protocols.lsp.command", "LSP 语言服务器命令", "string",
        "代码智能诊断与符号跳转启动的 LSP 可执行文件（如 typescript-language-server）。",
        ["lsp", "language", "command", "语言服务器"], { hotReload: false }),
      field("protocols.lsp.args", "LSP 启动参数", "array",
        "传递给 LSP 服务器的命令行参数数组（通常为 [\"--stdio\"]）。",
        ["lsp", "args", "stdio", "启动参数"], { hotReload: false }),
      field("protocols.lsp.requestTimeoutMs", "LSP 请求超时 (ms)", "number",
        "LSP 探测与查询的单次请求超时 (100..120,000 ms)。",
        ["lsp", "timeout", "超时"], { min: 100, max: 120000, step: 1000 }),
      field("protocols.lsp.allowCommandOverride", "允许动态覆盖 LSP 命令", "boolean",
        "安全加固默认关闭；开启后允许工具参数临时覆盖预设 LSP 命令。",
        ["lsp", "override", "命令覆盖"], { hotReload: false }),
      field("protocols.dap.command", "DAP 调试适配器命令", "string",
        "dap_probe 工具启动的调试适配器可执行命令（如 python）。",
        ["dap", "debug", "command", "调试器"], { hotReload: false }),
      field("protocols.dap.args", "DAP 启动参数", "array",
        "传递给 DAP 调试适配器的命令行参数数组（如 [\"-m\", \"debugpy.adapter\"]）。",
        ["dap", "args", "调试参数"], { hotReload: false }),
      field("protocols.dap.requestTimeoutMs", "DAP 请求超时 (ms)", "number",
        "DAP 调试协议探测单次请求超时 (100..120,000 ms)。",
        ["dap", "timeout", "调试超时"], { min: 100, max: 120000, step: 1000 })
    ]
  },

  // ─── 7. 观测与压缩 ──────────────────────────────────────────────────
  {
    id: "monitoring",
    label: "观测与压缩",
    titleZh: "观测与压缩",
    subtitleZh: "上下文压缩策略、全链路遥测、OTLP 导出、评估回路与意图门控",
    description: "上下文压缩策略、全链路遥测、OTLP 导出、评估回路与意图门控",
    icon: "📊",
    order: 7,
    file: "equaxis",
    keys: [
      field("compaction.enabled", "启用上下文自动压缩", "boolean",
        "归属于 Equaxis 配置（.pi/equaxis.json），长会话达到阈值时自动摘要压缩以防溢出。",
        ["compaction", "enabled", "上下文压缩", "自动压缩"], { file: "equaxis" }),
      field("compaction.strategy", "上下文压缩策略", "enum",
        "控制长对话压缩算法，可在 SnapCompact、全量摘要、交接摘要、轻量裁剪或关闭之间切换。",
        ["compaction", "strategy", "snapcompact", "压缩策略"], {
          file: "equaxis",
          options: ["snapcompact", "context-full", "handoff", "shake", "off"],
          optionLabels: {
            snapcompact: "SnapCompact 快照压缩（推荐）",
            "context-full": "全量摘要压缩",
            handoff: "交接接力式摘要",
            shake: "轻量裁剪压缩",
            off: "关闭压缩"
          }
        }),
      field("compaction.thresholdPercent", "触发压缩上下文比例 (%)", "number",
        "上下文占用达到模型窗口百分比时自动触发压缩（推荐 75%~85%）。",
        ["thresholdPercent", "compaction", "压缩阈值"], { file: "equaxis", min: 10, max: 99, step: 5 }),
      field("compaction.reserveTokens", "压缩后预留 Tokens", "number",
        "压缩完成后为后续生成预留的 Token 空间。",
        ["reserveTokens", "compaction", "预留Token"], { file: "equaxis", min: 1024, max: 200000, step: 1024 }),
      field("compaction.keepRecentTokens", "保留最近原文 Tokens", "number",
        "压缩时完整保留近期交互消息的 Token 预算。",
        ["keepRecentTokens", "compaction", "保留近期"], { file: "equaxis", min: 1024, max: 200000, step: 1024 }),
      field("compaction.midTurnEnabled", "允许回合中途压缩", "boolean",
        "防止单轮连续大量读文件或终端输出导致中途直接溢窗。",
        ["midTurnEnabled", "compaction", "中途压缩"], { file: "equaxis" }),
      field("compaction.autoContinue", "压缩后自动续行任务", "boolean",
        "压缩完成后配合 Todos 任务图无缝自动继续执行。",
        ["autoContinue", "compaction", "自动继续"], { file: "equaxis" }),
      field("compaction.contextHygiene.spillByteLimit", "工具输出溢写字节阈值", "number",
        "非结构化工具输出超过该字节数 (4096..524288) 后转储为磁盘日志并用头尾预览替换（检查类工具放宽 2x）。",
        ["contextHygiene", "spillByteLimit", "compaction", "溢写字节", "转储"], { file: "equaxis", min: 4096, max: 524288, step: 4096 }),
      field("compaction.contextHygiene.spillLineLimit", "工具输出溢写行数阈值", "number",
        "非结构化工具输出超过该行数 (50..5000) 后触发头尾预览与磁盘转储（检查类工具放宽 3x）。",
        ["contextHygiene", "spillLineLimit", "compaction", "溢写行数", "转储"], { file: "equaxis", min: 50, max: 5000, step: 50 }),
      field("compaction.contextHygiene.headLines", "工具输出溢写头部保留行数", "number",
        "工具输出触发溢写转储时，上下文内联预览保留的开头行数 (10..500，默认 60)。",
        ["contextHygiene", "headLines", "compaction", "头部行数", "预览"], { file: "equaxis", min: 10, max: 500, step: 10 }),
      field("compaction.contextHygiene.tailLines", "工具输出溢写尾部保留行数", "number",
        "工具输出触发溢写转储时，上下文内联预览保留的末尾行数 (10..500，默认 40)。",
        ["contextHygiene", "tailLines", "compaction", "尾部行数", "预览"], { file: "equaxis", min: 10, max: 500, step: 10 }),
      field("observability.enabled", "启用统一可观测总线", "boolean",
        "开启结构化运行事件采集、脱敏与指标聚合（驱动 /dashboard 与 OTel）。",
        ["observability", "telemetry", "可观测", "遥测"], { hotReload: false }),
      field("observability.persist", "遥测日志落盘持久化", "boolean",
        "关闭后仅保留内存环形缓冲，不写入磁盘 events.jsonl。",
        ["persist", "jsonl", "telemetry", "落盘"], { hotReload: false }),
      field("observability.storage", "遥测存储作用域", "enum",
        "默认按仓库隔离存储在 ~/.equaxis/projects/<repo>/telemetry。",
        ["observability", "storage", "遥测位置"], {
          hotReload: false,
          options: STORAGE_SCOPE_OPTIONS,
          optionLabels: STORAGE_SCOPE_LABELS
        }),
      field("observability.redactionMode", "遥测密钥脱敏策略", "enum",
        "持久化或导出事件前的密钥与敏感字段脱敏级别。",
        ["redactionMode", "secret", "redact", "脱敏"], {
          options: ["full", "preview", "disabled"],
          optionLabels: { full: "完全脱敏（推荐，严防密钥外泄）", preview: "保留前4后4预览掩码", disabled: "关闭脱敏（仅本地调试）" }
        }),
      field("observability.otlp.enabled", "启用 OTLP 链路导出", "boolean",
        "通过 OTLP/HTTP JSON 导出 OpenTelemetry GenAI Span。",
        ["otlp", "opentelemetry", "otel", "链路导出"], { hotReload: false }),
      field("observability.otlp.endpoint", "OTLP 接收端点 URL", "string",
        "基础 OTLP/HTTP 地址（如 http://localhost:4318，非空时须为 http(s)://）。",
        ["otlp", "endpoint", "url", "采集地址"], { hotReload: false }),
      field("observability.otlp.serviceName", "OTLP 服务名称", "string",
        "OpenTelemetry resource service.name 属性（不能为空，默认 equaxis-agent）。",
        ["otlp", "serviceName", "服务名"], { hotReload: false }),
      field("evaluation.enabled", "启用评估闭环记录", "boolean",
        "记录每次会话成功率、耗时与成本评估样本用于 A/B 实验对比。",
        ["evaluation", "eval", "ab", "评估"]),
      field("evaluation.rootDir", "评估数据目录", "string",
        "评估事件落盘的工作区相对目录（默认 .pi/runtime/eval-loop）。",
        ["evaluation", "rootDir", "评估目录"], { hotReload: false }),
      field("evaluation.minSamples", "A/B 判定最小样本数", "number",
        "做出基线晋级判定前所需的最少样本量 (1..100,000)。",
        ["minSamples", "evaluation", "样本数"], { min: 1, max: 100000, step: 1 }),
      field("evaluation.minSuccessRateDelta", "最低成功率提升阈值", "number",
        "候选策略通过发布所需的最小成功率提升 (0..1)。",
        ["minSuccessRateDelta", "evaluation", "成功率增量"], { min: 0, max: 1, step: 0.01 }),
      field("evaluation.maxLatencyRegression", "最大延迟回退比例", "number",
        "允许新版本平均响应延迟增加的最大比例 (0..10)。",
        ["maxLatencyRegression", "latency", "延迟回归"], { min: 0, max: 10, step: 0.05 }),
      field("evaluation.maxCostRegression", "最大成本回退比例", "number",
        "允许新版本单次开销增加的最大比例 (0..10)。",
        ["maxCostRegression", "cost", "成本回归"], { min: 0, max: 10, step: 0.05 }),
      field("intentGate.enabled", "启用意图门控 (Intent Gate)", "boolean",
        "在 before_agent_start 基于零开销规则识别快速修复或高敏模式。",
        ["intentGate", "intent", "意图门控"]),
      field("intentGate.patterns", "意图门控拦截规则", "array",
        "自定义正则或文本拦截模式列表。",
        ["intentGate", "patterns", "规则"]),
      field("runtime.gates.enabled", "启用发布质量门禁", "boolean",
        "发布前强制检查评测基准通过率与成本阈值。",
        ["gates", "release", "质量门禁"]),
      field("runtime.services.config", "启用运行时配置服务", "boolean",
        "向扩展暴露统一配置读写运行服务。",
        ["services", "config", "配置服务"], { hotReload: false }),
      field("runtime.services.trace", "启用运行时追踪服务", "boolean",
        "启用扩展级 trace.record 事件写入。",
        ["services", "trace", "追踪服务"], { hotReload: false })
    ]
  }
];

export function sectionMetadataById(id) {
  return CONFIG_SECTIONS.find((section) => section.id === id) ?? null;
}

/** 解析配置项在所属文件对象中的点分路径（settings.json 保持扁平，equaxis.json 补全段前缀）。 */
export function resolveSectionKeyPath(section, meta) {
  if (!meta) return "";
  if (meta.path) return meta.path;
  const file = meta.file ?? section?.file ?? "equaxis";
  if (file === "settings") return meta.key;
  return meta.key.includes(".") || !section?.id ? meta.key : `${section.id}.${meta.key}`;
}

/** 展平分组字段并追加层对象中尚未在元数据声明的未记录键。 */
export function sectionKeyRows(sectionId, layerObject) {
  const section = sectionMetadataById(sectionId);
  const known = new Set((section?.keys ?? []).map((entry) => entry.key));
  const rows = [...(section?.keys ?? [])];

  if (layerObject && typeof layerObject === "object") {
    for (const key of Object.keys(layerObject)) {
      if (!known.has(key)) {
        const val = layerObject[key];
        const inferredType = Array.isArray(val) ? "array" : typeof val === "boolean" ? "boolean" : typeof val === "number" ? "number" : "string";
        rows.push(field(key, key, inferredType, "配置层中存在的自定义字段。", [key]));
      }
    }
  }
  return rows;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 从层对象按点分路径读取值（缺失时返回 undefined）。 */
export function getAtPath(object, dotPath) {
  let current = object;
  for (const part of String(dotPath ?? "").split(".")) {
    if (!part) continue;
    if (current === null || typeof current !== "object") return undefined;
    current = current[part];
  }
  return current;
}

/**
 * 按点分路径设置或删除（value === undefined）值，不修改入参；
 * 默认在删除叶子节点后沿路径自底向上清理变为空 `{}` 的父对象（可通过 `pruneEmptyParents: false` 关闭）。
 */
export function setAtPath(object, dotPath, value, { pruneEmptyParents = true } = {}) {
  const parts = String(dotPath ?? "").split(".").filter(Boolean);
  const result = isPlainObject(object) ? structuredClone(object) : {};
  if (parts.length === 0) return result;

  if (value === undefined) {
    const parents = [];
    let current = result;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const next = current[parts[i]];
      if (!isPlainObject(next)) return result;
      parents.push([current, parts[i], next]);
      current = next;
    }
    const leaf = parts[parts.length - 1];
    if (!Object.hasOwn(current, leaf)) return result;
    delete current[leaf];
    if (pruneEmptyParents) {
      for (let i = parents.length - 1; i >= 0; i -= 1) {
        const [parentObj, key, childObj] = parents[i];
        if (isPlainObject(childObj) && Object.keys(childObj).length === 0) {
          delete parentObj[key];
        } else {
          break;
        }
      }
    }
    return result;
  }

  let current = result;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (!isPlainObject(current[part])) {
      current[part] = {};
    }
    current = current[part];
  }
  current[parts[parts.length - 1]] = value;
  return result;
}

/** 构造设置中心条目检索干草堆文本（覆盖分组 ID/标题、点分路径、中英文标签/说明与关键词）。 */
export function buildSettingsSearchHaystack(section, meta) {
  const kws = Array.isArray(meta?.keywords) ? meta.keywords.join(" ") : String(meta?.keywords ?? "");
  const dotPath = resolveSectionKeyPath(section, meta);
  return [
    section?.id ?? "",
    section?.titleZh ?? section?.label ?? "",
    meta?.key ?? "",
    dotPath,
    meta?.labelZh ?? "",
    meta?.label ?? "",
    meta?.descriptionZh ?? "",
    meta?.description ?? "",
    kws
  ]
    .join(" ")
    .toLowerCase();
}

/**
 * 跨分组匹配设置条目：
 * - 多词查询优先返回短语或全部词元均命中（AND）的结果；
 * - 若全局 AND 为空且查询包含多个词元，自动回退到任一词元命中（OR）并按命中词元数降序排序。
 */
export function matchSettingsSections(sections, query) {
  const list = Array.isArray(sections) ? sections : [];
  const trimmed = String(query ?? "").trim().toLowerCase();
  const tokens = trimmed ? [...new Set(trimmed.split(/\s+/).filter(Boolean))] : [];
  if (!trimmed || tokens.length === 0) {
    return list.map((section) => ({ section, keys: section.keys ?? [] }));
  }

  const exactBuckets = [];
  const partialBuckets = [];

  for (let sIdx = 0; sIdx < list.length; sIdx += 1) {
    const section = list[sIdx];
    const exact = [];
    const partial = [];
    const keys = Array.isArray(section?.keys) ? section.keys : [];
    for (let kIdx = 0; kIdx < keys.length; kIdx += 1) {
      const meta = keys[kIdx];
      const haystack = buildSettingsSearchHaystack(section, meta);
      if (haystack.includes(trimmed)) {
        exact.push({ meta, score: tokens.length + 1, idx: kIdx });
        continue;
      }
      let matchedCount = 0;
      for (const token of tokens) {
        if (haystack.includes(token)) matchedCount += 1;
      }
      if (matchedCount === tokens.length) {
        exact.push({ meta, score: matchedCount, idx: kIdx });
      } else if (matchedCount > 0) {
        partial.push({ meta, score: matchedCount, idx: kIdx });
      }
    }
    if (exact.length > 0) {
      exact.sort((a, b) => b.score - a.score || a.idx - b.idx);
      exactBuckets.push({
        section,
        keys: exact.map((item) => item.meta),
        maxScore: exact[0].score,
        sIdx
      });
    } else if (partial.length > 0) {
      partial.sort((a, b) => b.score - a.score || a.idx - b.idx);
      partialBuckets.push({
        section,
        keys: partial.map((item) => item.meta),
        maxScore: partial[0].score,
        sIdx
      });
    }
  }

  if (exactBuckets.length > 0) {
    exactBuckets.sort((a, b) => b.maxScore - a.maxScore || a.sIdx - b.sIdx);
    return exactBuckets.map(({ section, keys }) => ({ section, keys }));
  }
  if (tokens.length > 1 && partialBuckets.length > 0) {
    partialBuckets.sort((a, b) => b.maxScore - a.maxScore || a.sIdx - b.sIdx);
    return partialBuckets.map(({ section, keys }) => ({ section, keys }));
  }
  return [];
}

/** 匹配单个设置分组下的条目（与 `matchSettingsSections` 共用同一评分逻辑）。 */
export function matchSettingsEntries(section, query) {
  return matchSettingsSections([section], query)[0]?.keys ?? [];
}
