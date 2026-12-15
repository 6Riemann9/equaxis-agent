# Equaxis 前端设计语言规范（Design System）

> 权威源码基线：`desktop/src/renderer/styles/globals.css`、`fonts.css`、`lib/spring.ts`、`components/EquaxisMark.tsx`、`components/NerdIcons.tsx`、`components/ui/EquaxisSelect.tsx`、`components/settings/SettingsPrimitives.tsx`、`src/pa-relay/pwa-styles.mjs`、`mobile/lib/theme/equaxis_theme.dart`、`src/tui/equaxis-tui-themes.mjs`。
>
> 配套文档：[GLOSSARY.md](../../GLOSSARY.md) · [DEV_PITFALLS.md](./DEV_PITFALLS.md) · [ARCHITECTURE.md](../ARCHITECTURE.md)

Equaxis 的前端气质定在**克制工坊风（Restrained Craft Workbench）**：长时间编码不刺眼、长文阅读去框框、操作反馈带物理阻尼但零装饰噪声。这套规范覆盖桌面端（Electron + React 19 + Tailwind CSS v4）、PA Web（`desktop/src/pa-web/` 与零构建 PWA `src/pa-relay/pwa-styles.mjs`）、Android 端（`mobile/` Flutter），并与 CLI/TUI 2.0 主题保持品牌同源。

---

## 一、核心设计原则

1. **四阶明度层次，不靠硬边框堆砌**：页面靠 `--bg-sidebar` → `--bg-chrome` → `--bg-canvas` → `--bg-surface` → `--bg-elevated` 的细微明度阶梯区分层级，边框保持低对比细线（`--border-subtle`）。
2. **对话流去框框化**：用户消息是唯一带浅底圆角的靠右气泡（`max-w-[85%]`）；助手回复直接铺在画布上，思考过程与工具输出仅用左侧 `2px` 细引线引导，消除层层套盒。
3. **双圆角硬锁定**：通过 Tailwind v4 `@theme` 把全站矩形圆角锁死为两档——控件/按钮/微件 **`6px`**，卡片/容器/弹窗 **`10px`**（仅胶囊标签、开关、滚动条和锚线用 `9999px`）。不要随意混用 `4px` / `8px` / `16px`。
4. **语义令牌驱动，禁止裸写色值**：组件样式一律引用 CSS 变量（`var(--bg-surface)`、`var(--text-primary)`、`var(--accent-primary)` 等），除语义文件图标（`nerd-icon-map.ts`）外，不要直接写死 Tailwind 亮/暗绝对色。
5. **三端同源、可降级动效**：桌面、PA Web、Android 共用三套主题与双圆角；所有动画和弹簧必须响应 `prefers-reduced-motion: reduce` 与应用内 `data-motion="reduced"`。

---

## 二、色彩体系与三套品牌主题

主题通过 `html.dark` / `html.light` 搭配 `data-brand="obsidian" | "celadon" | "atelier"` 激活，由 `layout-slice.ts` 的 `applySettingsToDom` 同步到 DOM 根节点。

### 1. 三套品牌主题核心令牌（权威值取自 `globals.css`）

| 语义令牌 | `01` 暮墨温玉 (`obsidian` · 暗色默认) | `02` 汝窑瓷青 (`celadon` · 冷白浅色) | `03` 宣纸墨石 (`atelier` · 暖纸浅色) | 用途 |
| --- | --- | --- | --- | --- |
| `--bg-sidebar` | `#121419` | `#F5F6F8` | `#EFECE4` | 左侧栏底色（最沉一层） |
| `--bg-chrome` | `#15181D` | `#F5F6F8` | `#EFECE4` | 顶栏、表头、框架条 |
| `--bg-canvas` / `--bg-base` | `#191B20` | `#FBFCFD` | `#F7F5EF` | 主画布与对话底色 |
| `--bg-input` | `#16181D` | `#FFFFFF` | `#FCFBF8` | Composer 与输入框底色 |
| `--bg-surface` | `#22252B` | `#FFFFFF` | `#FCFBF8` | 卡片、用户气泡、设置分组容器 |
| `--bg-elevated` | `#2D3038` | `#FFFFFF` | `#FFFFFF` | 悬浮菜单、弹簧滑块高亮底 |
| `--glass-bg` | `rgba(28, 32, 44, 0.86)` | `rgba(248, 251, 253, 0.88)` | `rgba(252, 251, 248, 0.88)` | 设置弹窗吸顶毛玻璃页眉 |
| `--border-subtle` | `rgba(233, 237, 245, 0.12)` | `rgba(21, 26, 33, 0.115)` | `rgba(28, 24, 18, 0.085)` | 默认分割线与低对比边线 |
| `--border-strong` | `rgba(233, 237, 245, 0.23)` | `rgba(21, 26, 33, 0.22)` | `rgba(28, 24, 18, 0.16)` | 输入框、分段控件外框 |
| `--border-focus` | `rgba(125, 207, 182, 0.56)` | `rgba(46, 100, 133, 0.55)` | `rgba(168, 65, 29, 0.55)` | 焦点态边框与光晕 |
| `--text-strong` | `#FFFFFF` | `#0B1520` | `#0F0D0B` | 标题与加粗正文 |
| `--text-primary` | `#F1F3F6` | `#151A21` | `#1B1916` | 界面主文字与按钮 |
| `--text-prose` | `#DEDCD5` | `#1E2D3B` | `#26221E` | Markdown 长文阅读专色（防纯白眩光） |
| `--text-secondary` | `#D1D6DF` | `#35404E` | `#5E574D` | 辅助描述与次级标签 |
| `--text-muted` | `#ADB5C3` | `#596477` | `#675F55` | 时间戳、行号、弱提示 |
| `--accent-primary` | `#7DCFB6`（青玉） | `#2E6485`（石青） | `#A8411D`（赤陶） | 主强调色、主按钮、锚线 |
| `--accent-hover` | `#96DBC6` | `#24526E` | `#913617` | 主强调悬浮态 |
| `--accent-ink` | `#101A17` | `#F8FBFC` | `#FCFBF8` | 主强调色块上的反色文字 |
| `--signal-dot` | `#E87D7B` | `#C44536` | `#A8411D` | 呼吸提示点与角标 |
| `--status-ok` | `#5CD6A8` | `#1E6650` | `#1D6848` | 成功、测试通过、在线 |
| `--status-warn` | `#E8B86D` | `#875309` | `#864F05` | 审批提醒、系统警告、降级 |
| `--status-danger` / `--accent-danger` | `#F5989B` | `#A42E21` | `#A6321B` | 错误、拒绝、Zen 警示 |
| `--diff-add-text` / `--diff-del-text` | `#86E6C3` / `#F9B2B5` | `#226651` / `#9E2E21` | `#226045` / `#9E341D` | Diff 增删行前景色 |

> 浅色系统跟随规则：`resolveBrandTheme` 在暗色下固定映射 `obsidian`；浅色下若用户选过 `atelier` 则用 `atelier`，否则默认 `celadon`。

### 2. 可选自定义强调色覆盖（`data-accent`）

默认 `data-accent="teal"` 保留当前主题原配主色，不改写任何变量；其余三档覆盖 `--accent-primary` / `--accent-hover` / `--accent-ink` / `--accent-soft` / `--bg-active` / `--border-focus`（全部按深浅色分开校准，满足 WCAG AA 4.5:1）：

| `data-accent` | Dark (`--accent-primary` / `--accent-ink`) | Light (`--accent-primary` / `--accent-ink`) |
| --- | --- | --- |
| `teal`（默认） | 跟随主题原配（`#7DCFB6`） | 跟随主题原配（`#2E6485` / `#A8411D`） |
| `cobalt` | `#7AB3FF` / `#0B1628` | `#1D4ED8` / `#FFFFFF` |
| `emerald` | `#34D399` / `#062319` | `#046C4E` / `#FFFFFF` |
| `amber` | `#F59E0B` / `#111418` | `#944E03` / `#FFFFFF` |

### 3. 阴影、镜面高光与平嵌激活锚线

- **顶边微高光**（`--specular-top`）：暗色用 `inset 0 1px 0 0 rgba(255, 250, 240, 0.075)`，浅色用 `rgba(255, 255, 255, 0.85–0.92)`，给悬浮卡片增加轻微纸/玉质感。
- **弹层投影**（`--shadow-popover`）：大扩散深投影叠 `1px` 细环描边，保证浮层在暗色画布上轮廓清晰。
- **平嵌激活锚线**（`.eq-active-anchor`）：侧边栏当前选中项不用外框套死，而在左侧 `3px` 处画一条 `2.5px` 宽圆角强调竖线（`--accent-primary`）配合 `--bg-active` 浅底。
- **弹簧高亮滑块**（`.eq-spring-pill`）：分段控件选中态底块使用 `--bg-elevated` + `inset 0 0 0 1px var(--border-subtle)`，纯平嵌零浮空硬边。

---

## 三、品牌标识与图标体系

### 1. 品牌标识 `EquaxisMark`（A6 定稿）

实现位于 `desktop/src/renderer/components/EquaxisMark.tsx`（`viewBox="0 0 100 100"`），由 5 条纯矢量 `<path>` 组成：

- **左拱**（深墨平切基座，`10.8 → 8.2` 线宽）：取 `--mark-arch-primary`（暗 `#ECE9E2` / 浅 `#111317`）
- **右拱**（左细右粗太极弧，`7.8 → 11.8` 线宽）：取 `--mark-arch-secondary`（暗 `#9EA8BB` / 浅 `#3A4250`）
- **左阴阳眼**：取 `--mark-dot-muted`（暗 `#707C92` / 浅 `#8A93A2`）
- **右阴阳眼 + 右上孤立 G2 翡翠锚块**：取 `--mark-accent`（暗 `#5CD6A8` / 浅 `#10B981`）

提供三种配色模式：`tone="auto"`（默认跟主题变量）、`tone="light" | "dark"`、`monochrome`（单色 `currentColor`）。

**思考态动效（`thinking={true}`）**：全对话区已淘汰通用 `Brain` 图标与纯文本 `▲/▼` 箭头，统一由 `EquaxisMark` 承担思考态指示：
- 左右双拱做错相呼吸（`eqMarkBreath`：`2.6s`，右拱延迟 `0.55s`，`scale(1 → 0.975)`）
- 双点做交替脉动（`eqMarkOrb`：`1.9s`，右点延迟 `0.95s`，`scale(0.84 → 1.16)`）
- 右上锚块做翡翠微光浮起（`eqMarkAnchorGlow`：`2.1s`，微移 `(0.6px, -0.6px)` + `drop-shadow`）

### 2. 三类图标的分工边界

| 图标体系 | 源码位置 | 规格与使用场景 |
| --- | --- | --- |
| **Nerd 风格定制矢量图标** | `NerdIcons.tsx` + `nerd-icon-map.ts` | `viewBox="0 0 16 16"`、`strokeWidth={1.4}`、`strokeLinecap="round"`。统一用于文件树、变更列表、聊天文件胶囊、工具调用行（18 种文件类型 + 8 种工具类别 + 文件夹语义色 + 旋转箭头 `NerdChevronIcon`），配色按文件类型给出深浅双主题 Tailwind 类（如 `.ts` `sky`、`.tsx` `cyan`、`.rs` `orange`、`.md` `teal`）。 |
| **服务商与模型品牌图标** | `lib/provider-icons.ts` | 专用于模型选择器、设置页 Provider 列表与对照评测卡。 |
| **通用界面控制图标** | `lucide-react` | 仅用于通用操作图标（关闭、搜索、设置、加减、复制、发送等），默认 `h-3.5 w-3.5`（14px）或 `h-4 w-4`（16px）。 |

---

## 四、字体排版与阅读体系

Equaxis 桌面端内置离线自托管**人文三字体栈**（`desktop/src/renderer/styles/fonts.css`，零外网字体请求）：

| 角色 | CSS 变量 | 默认字体栈与渲染特征 |
| --- | --- | --- |
| **界面与西文正文** | `--font-ui` / `--font-response` | `"Recursive Variable"`, `"PingFang SC"`, `"Microsoft YaHei UI"`, `"Microsoft YaHei"`, `"Noto Sans CJK SC"`, `system-ui`, `sans-serif`。开启 `"kern" 1, "liga" 1`，全局禁用 `font-synthesis-weight: none` 消除中文伪粗体糊字。 |
| **人文阅读预设 (`serif`)** | `buildTextFontStack("serif")` | `"LXGW WenKai Screen"`（霞鹜文楷屏幕版）为主，配 Georgia / Songti SC 回退；另支持 `sans` / `system` / `mono` 与 `local:<本机字体>`。 |
| **代码与等宽** | `--font-code` | `"Maple Mono"`, `"Maple Mono NF CN"`, `"LXGW WenKai Screen"`, `ui-monospace`, `SFMono-Regular`, `Menlo`, `Consolas`, `monospace`。Markdown 代码块开启连字（`contextual`）；编辑器叠层（`.equaxis-editor-code`）必须关闭连字（`font-variant-ligatures: none`、`letter-spacing: 0`）以防 textarea 光标与 Shiki 高亮层错位。 |

### 字号、行高与数字规范

- **Markdown 正文（`.equaxis-markdown`）**：`line-height: 1.78`、`letter-spacing: 0.01em`、可变轴 `"CASL" 0.36, "CRSV" 0.5`（赋予 Recursive 微暖的人文弯角），颜色用 `--text-prose`；标题 `h1` `1.3em`、`h2` `1.15em`、`h3` `1.04em`（`font-weight: 600`）。
- **对话字号三档（`--font-transcript-size`）**：`small: 13px` / `medium: 14.5px`（默认） / `large: 16px`。
- **代码字号（`--font-code-size`）**：默认 `13px`，可调范围 `11px–18px`（`line-height: 1.65`，编辑器 `1.6`，`tab-size: 2`）。
- **对话阅读栏宽（`getTranscriptWidthClass`）**：默认 `max-w-[740px]`、宽版 `wide: max-w-[980px]`、全宽 `full: max-w-none`。
- **数字等宽**：所有 Token 计数、延迟毫秒、百分比、费用、倒计时、行号必须加 `.tabular-nums`（`font-variant-numeric: tabular-nums`），防止流式刷新时数字左右抖动。
- **原生页面缩放（`window-zoom.ts`）**：Electron 走 `webFrame.setZoomFactor`，Web 降级 CSS `zoom`；合法区间 `[0.6, 2.0]`，自然刻度表 `[0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.33, 1.5, 1.75, 2]`。

---

## 五、动效曲线与三主题弹簧物理性格

Equaxis 不把所有主题套用同一条僵硬动画，而是将入场缓动与组件物理弹簧解耦：

- **通用 UI 缓动**：`--ease-out-quint: cubic-bezier(0.22, 1, 0.36, 1)`。视图切换 `220ms`（`.eq-view-enter`）、弹窗 `180ms`（`.eq-modal-enter`）、右侧面板 `240ms`（`.eq-pane-enter`）、侧栏折展 `260ms`（`.eq-sidebar-transition`）。
- **关键合成层约束**：所有入场 `@keyframes` 的 `to` 态必须写 `transform: none` 释放合成层，**禁止在容器常驻 `will-change: transform`**（否则会截获后代 `position: fixed` 弹窗并让静态文字发虚）。
- **120fps 物理阻尼弹簧（`lib/spring.ts`）**：用于分段滑块（`SegmentedControl`）、导航指示条等，仅驱动 GPU `transform`，收敛后自动停帧零空闲耗电，且按三套主题赋予不同手感：

| 主题 | 触感定位 | `primary` (stiffness / damping / mass) | `flow` (stiffness / damping / mass) |
| --- | --- | --- | --- |
| `obsidian` 暮墨 | 干脆利落 | `380 / 32 / 0.90` | `460 / 34 / 0.72` |
| `celadon` 瓷青 | 温润均衡 | `310 / 31 / 0.96` | `420 / 35 / 0.78` |
| `atelier` 宣纸 | 沉稳纸墨 | `230 / 28 / 1.10` | `300 / 31 / 0.96` |

- **减弱动效双开关**：系统 `prefers-reduced-motion: reduce` 或设置 `html[data-motion="reduced"]` 开启时，CSS 动画与过渡统一压至 `0.01ms`，JS 弹簧引擎（`isReducedMotionActive()`）退化为瞬时跳变。

---

## 六、核心组件原语与空间层级规范

### 1. 圆角与控件尺寸标尺

- **矩形圆角**：`rounded-xs` ~ `rounded-lg` 全部解析为 **`6px`**（按钮、输入控件、下拉触发器、分段项、徽章、行内代码块）；`rounded-xl` ~ `rounded-4xl` 全部解析为 **`10px`**（设置分组卡、Composer 主框、用户气泡、模态窗、分屏面板）。
- **常用高度**：紧凑图标/顶栏胶囊 `h-7`（28px） / `h-8`（32px）；侧栏导航项与大图标按钮 `h-9`（36px）；开关 `ToggleSwitch` 固定 `h-[22px] w-10`（圆珠 `18px`）；细滚动条全局 `6px`（设置导航 `4px`）。
- **按压微反馈**：可点击按钮普遍附加轻量微缩 `active:scale-[0.97]` 或 `active:scale-[0.985]`。

### 2. 对话流与 Composer 视觉范式

- **用户气泡**：靠右显示 `max-w-[85%]`，`rounded-2xl`（`10px`）、`bg-[var(--bg-surface)]/92`、`px-4 py-2.5`，零外框，悬停才展示操作条（复制/编辑/重试/分叉）。
- **助手回复**：不加气泡框，直接铺在画布；多步工具与思考过程折叠收拢在 `AssistantTurnWorkFold` 中，展开后用 `ml-3 border-l-2 pl-3` 细引线区分层级（思考用 `--accent-primary/35`，普通工具用 `--border-subtle/80`，完成态用 `--status-ok/40`）。
- **系统警示块**：左侧 `border-l-2 border-[var(--status-warn)]` + `bg-[var(--status-warn-soft)]/70` + `rounded-r-xl`。
- **Composer 输入卡**：居中贴合阅读栏宽，`rounded-2xl`（`10px`）+ `bg-[var(--bg-input)]` + `border-[var(--border-strong)]`（聚焦切换 `--border-focus`；拖拽文件变虚线 `--accent-primary` + `--accent-soft`；Zen/高风险警示态切 `--status-danger`）。主发送按钮 `h-8 w-8 rounded-lg bg-[var(--accent-primary)] text-[var(--accent-ink)]`。所有向上弹出菜单（`[+]`、`/`、`@`、模型、权限）必须通过 Portal 或放在 `overflow-hidden` 容器外部渲染。

### 3. 设置中心原语（`SettingsPrimitives.tsx` 与 `EquaxisSelect.tsx`）

所有设置页统一复用 5 个原语，不要自行拼接裸 HTML 表单：
- **`SettingSection`**：16px 标题 + 13px 说明 + `rounded-xl bg-[var(--bg-surface)] ring-1 ring-[var(--border-subtle)] divide-y` 卡片容器。
- **`SettingRow`**：`px-4.5 py-3.5`、`14px` 标题 + `13px` 说明，窄容器自动折行（容器查询 `@[600px]:max-w-[68%]`），搜索定位高亮用 `bg-[var(--accent-soft)]/45 ring-1 ring-inset ring-[var(--accent-primary)]/40`。
- **`ToggleSwitch`**：`role="switch"`、`aria-checked` + 焦点环 `focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]`。
- **`SegmentedControl`**：`bg-[var(--bg-input)] p-[3px] ring-1 ring-inset ring-[var(--border-strong)]`，内嵌 `useSpringIndicator` 物理弹簧底块。
- **`EquaxisSelect` / `SelectControl`**：**全站严禁使用原生 `<select>`**（单测强制拦截）。统一走 `document.body` Portal + 视口防碰撞翻转 + 触发器滚出视口自动关闭 + 键盘上下/回车/IME 安全 Esc + `>=10` 项自动开内联搜索。

### 4. Z-Index 叠层契约

新增浮层或弹窗必须落入以下既有层级，避免遮挡打架：

| 层级 | 归属组件 |
| --- | --- |
| `z-10` | 面板内吸顶工具条、编辑器/Diff 局部覆盖层、侧栏分组标题 |
| `z-20` | 聊天内局部悬浮条（如回到底部按钮）、SettingsModal 吸顶毛玻璃页眉 |
| `z-30` | `TopNavBar`、页内搜索条 `ChatFindBar`、模型页吸顶栏 |
| `z-40` | `MiniPaneRail`、右侧面板抽屉与布局下拉菜单（`WorkspaceRightMenu`、`RemoteFilesDrawer`） |
| `z-50` | 模态对话框（`SettingsModal`、`WorkspaceTrustModal`、`CommandPalette`、`ProjectCreateModal`、`CheckpointRestoreDialog`、`ImageLightbox`）与 Composer/右键菜单 |
| `z-[60]` | 分屏/文件树高优拖拽浮层（`SessionDragOverlay` 等） |
| `z-[120]` | `EquaxisSelect` 顶层 Portal 下拉框（确保压在任意模态窗之上） |

### 5. 工作台布局预设与局部容错

- 5 套内置预设（`layout-presets.ts`，支持按项目路径独立绑定）：`focus-chat`（单栏沉浸）、`code-review`（52/48 对话+Diff）、`fullstack-workbench`（文件树+对话+终端三栏）、`preview-debug`（对话+右上预览+右下终端）、`editor-assistant`（48/52 对话+编辑器）。
- 7 种辅助窗格：`diff`、`files`、`terminal`、`preview`、`sidechat`、`inspector`、`swarm`，单个窗格崩溃由 `PaneErrorBoundary` 局部兜底，不得拖垮整窗。
- 语法高亮与集成终端同步配色：Shiki 走纯 JS 正则引擎（默认暗 `github-dark-default` / 亮 `github-light-default`，共 10 套主题、20 种高频语言）；`xterm.js` 在 `TerminalPane.tsx` 中维护与三套主题画布同色的 `OBSIDIAN` / `CELADON` / `ATELIER` 色板。

---

## 七、文案语气与跨端视觉同步

### 1. 界面文案与欢迎语气（`welcome-copy.ts` + 双语 i18n）

- **文案气质**：冷静、克制、像懂行的工坊搭档，不卖萌、不堆营销感叹号。空会话欢迎语按 `morning` / `afternoon` / `evening` / `lateNight` 四时段与 `chat` / `code` 双模式防连撞轮换（如「早安，准备写点什么？」「深夜工坊，准备写点什么？」）。
- **双语铁律**：所有用户可见文本必须进 `desktop/src/renderer/lib/locales/{zh,en}/` 字典，禁止在组件、Store 或提示里写死单语字符串（由 `check-i18n-ratchet.mjs --strict` 与 `i18n-parity.test.mjs` 强制 100% 键对称）。

### 2. 跨端视觉映射矩阵

| 前端载体 | 样式源码 | 三主题同步 | 圆角与标志 | 端特有适配 |
| --- | --- | --- | --- | --- |
| **Equaxis Desktop** | `desktop/src/renderer/styles/globals.css` | 权威源（`obsidian` / `celadon` / `atelier`）+ 4 档 `accent` | `6px` / `10px` + `EquaxisMark` A6 | Electron 原生缩放、毛玻璃页眉、120fps 弹簧、三字体本地打包 |
| **PA Web（React 版）** | `desktop/src/pa-web/pa-web.css` | 直接 `@import "../renderer/styles/globals.css"`，100% 同源 | 100% 同源 | 复用桌面端组件与主题切换控件 |
| **PA PWA（零构建版）** | `src/pa-relay/pwa-styles.mjs` | 逐值镜像三套主题令牌（`data-theme`） | `--r-ctrl: 6px`、`--r-card: 10px`、`--r-pill: 9999px` + 同款 `EquaxisMark` 思考动画 | `100dvh`、`safe-area-inset-top`、认证页柔和径向光晕 `--auth-bg` |
| **Android（Flutter）** | `mobile/lib/theme/equaxis_theme.dart` | `EquaxisPalette` `ThemeExtension` 复刻三套主题 | `kEquaxisCtrlRadius = 6.0`、`kEquaxisCardRadius = 10.0` + 5 路径矢量 `EquaxisMark` | 360/412dp 窄屏单栏、系统清晰中文字体、顶部安全区与软键盘避让 |
| **CLI / TUI 2.0** | `.pi/themes/equaxis-*.json` + `src/tui/equaxis-tui-themes.mjs` | 提供桌面三套同源主题（`equaxis-obsidian` / `celadon` / `paper`）+ 终端默认 `equaxis-twilight` 及 `tokyo` / `nord` | 无边框几何徽标 `◇─◈─◇` 与菱形思考指示 | 兼容 Truecolor / ANSI-256 / `NO_COLOR` / `TERM=dumb` |

---

## 八、UI 工程门禁与跨端一致性红线

### 必须通过的前端静态门禁

写完任何前端改动，以下门禁都必须保持绿灯：

- **零原生 `<select>`**：`desktop/tests/equaxis-select.test.mjs` 静态扫描 `desktop/src/renderer/components/`，出现 `<select>` 直接失败。
- **纯图标按钮无障碍**：`scripts/check-a11y-icon-buttons.mjs` 用 TS AST 扫描所有仅含图标/SVG 的 `<button>`，缺 `aria-label` 或 `aria-labelledby` 直接报错。
- **双语词条零漂移**：`scripts/check-i18n-ratchet.mjs --strict` 与 `desktop/tests/i18n-parity.test.mjs` 保证中英字典键 100% 对称、源码零新增硬编码文案。
- **渲染包体积预算**：`desktop/tests/bundle-size.test.mjs` 强制门禁——入口主包 gzip **`< 250 KB`**、首屏预加载 JS 总计 **`< 1,000,000 B`**、`SettingsModal` 外壳 **`< 120 KB`**、单 JS 文件 **`< 500 KB`**、JS chunk 总数 **`< 80`**、严禁引入 `shiki-wasm`。
- **代码卫生与输入法保护**：所有模态框接入 `useFocusTrap`；所有回车提交与 `Esc` 关闭经过 `isImeComposingKeyEvent`（同时判 `isComposing` 与 Windows `keyCode === 229`）。

### 已统一的关键跨端基准（修改主题或字号时必须同步）

- **`atelier` 主题主强调色统一为 `#A8411D`**（悬浮 `#913617`，半透明边线与光晕基于 `rgba(168, 65, 29, ...)`），已同步覆盖 `globals.css`、`spring.ts`、`BrandAppMenu.tsx`、`TerminalPane.tsx`、`pwa-styles.mjs`、`equaxis_theme.dart`、`equaxis-tui-themes.mjs` 与 `.pi/themes/equaxis-paper.json`，勿再回退早期 `#C85A32`。
- **`atelier` 下 `EquaxisMark` 标志色统一为浅色标准盘**（`#111317` / `#3A4250` / `#8A93A2` / `#10B981`），Desktop、PA Web、PWA 与 Flutter Android 四端保持一致。
- **默认对话正文字号统一为 `14.5px`**：`globals.css` 初值与 `layout-slice.ts` `TRANSCRIPT_SIZE_VALUES.medium` 均设为 `14.5px`，消除首帧水合跳字。
