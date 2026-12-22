import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CustomEditor,
  type ExtensionAPI,
  type ExtensionContext,
  type KeybindingsManager,
  type ReadonlyFooterDataProvider,
  type Theme,
  type ThemeColor
} from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  type EditorTheme,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult
} from "@earendil-works/pi-tui";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import {
  EQUAXIS_EDITOR_BOT_SENTINEL,
  EQUAXIS_EDITOR_TOP_SENTINEL,
  renderRoundedEditorFrame
} from "../../src/tui/equaxis-editor-frame.mjs";
import {
  RECOMMENDED_COMMUNITY_PLUGINS,
  resolveExternalUiExtensions,
  shouldYieldBuiltinTui
} from "../../src/tui/equaxis-tui-plugins.mjs";
import {
  EQUAXIS_BUILTIN_THEMES,
  buildThemePickerItems,
  persistPiThemeSetting,
  renderThemePickerOverlayLines,
  resolveEquaxisThemeName
} from "../../src/tui/equaxis-tui-themes.mjs";
import { createEquaxisToolRendererResolver } from "../../src/tui/equaxis-tool-cards.mjs";
import { parseGitPorcelainOutput, wrapEquaxisSlashAutocomplete } from "../../src/tui/footer-hygiene.mjs";
import { formatEquaxisTerminalTitle, installEquaxisTerminalTitleGuard, readSessionNameFromContext } from "../../src/tui/equaxis-terminal-title.mjs";
import {
  EQUAXIS_WORKING_FRAMES,
  isExitTranscriptRender,
  listThemeJsonFiles,
  pruneStartupListingNodes,
  readGitBranchSync,
  renderEquaxisExitDivider,
  renderEquaxisFooterLines,
  renderEquaxisHeaderLines,
  renderEquaxisHelpOverlayLines,
  renderOnboardingWidgetLines
} from "../../src/tui/equaxis-tui-view.mjs";

const runtimeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

interface GitRepoSnapshot {
  branch: string | null;
  staged: number;
  modified: number;
  untracked: number;
}

function readVersionSafe(): string {
  try {
    return JSON.parse(fs.readFileSync(path.join(runtimeRoot, "package.json"), "utf8")).version ?? "";
  } catch {
    // catch-ok: 读取包版本号失败时安全回退空串，不阻碍 TUI 初始化。
    return "";
  }
}

const THINKING_BORDER_TOKENS: Record<string, ThemeColor> = {
  minimal: "thinkingMinimal", low: "thinkingLow", medium: "thinkingMedium",
  high: "thinkingHigh", xhigh: "thinkingXhigh", max: "thinkingMax"
};
const resolveThinkingBorderToken = (lv: string, working: boolean, bash: boolean): ThemeColor =>
  bash ? "bashMode" : working ? "accent" : THINKING_BORDER_TOKENS[lv] ?? "border";

export default function equaxisTuiExtension(pi: ExtensionAPI) {
  (globalThis as { __equaxisTuiActive?: boolean }).__equaxisTuiActive = true;

  const services = createExtensionRuntimeServices({
    cwd: process.cwd(),
    extensionId: "equaxis-tui",
    pi
  });

  const themesDir = path.join(runtimeRoot, ".pi", "themes");
  const version = readVersionSafe();
  let lastCtx: ExtensionContext | null = null;
  let userOverrodeTheme = false;
  let deferredThemeTimer: ReturnType<typeof setTimeout> | null = null;
  let inspectedStartupLeaves = new WeakSet<object>();
  let pruningStartupListings = false;
  let workingTimer: ReturnType<typeof setInterval> | null = null;
  let spinnerIdx = 0;
  let agentWorkingSince = 0;
  let turnStartedAt = 0;
  let lastTurnMs = 0;
  let lastTokensPerSecond = 0;
  let stashedDraft = "";
  let gitRefreshInFlight = false;
  let cachedGit: GitRepoSnapshot = { branch: null, staged: 0, modified: 0, untracked: 0 };

  let uiStyleOverride: "rounded" | "minimal" | null = null;
  let toolCardsOverride: boolean | null = null;
  let yieldedState: { yieldUi: boolean; reason: string } = { yieldUi: false, reason: "builtin" };

  let requestHeaderRender: (() => void) | undefined;
  let requestFooterRender: (() => void) | undefined;
  let activeTui: TUI | undefined;
  let activeEditor: CustomEditor | null = null;
  let paletteOpen = false;
  let restoreTitleGuard: (() => void) | null = null;

  function activeStyle(): "rounded" | "minimal" {
    if (uiStyleOverride) return uiStyleOverride;
    const cfgStyle = String(services.config?.ui?.style ?? "rounded").toLowerCase();
    return cfgStyle === "minimal" ? "minimal" : "rounded";
  }

  function toolCardsEnabled(): boolean {
    if (yieldedState.yieldUi) return false;
    if (toolCardsOverride !== null) return toolCardsOverride;
    return services.config?.ui?.toolCards !== false;
  }

  function stopWorkingTimer(): void {
    if (workingTimer) {
      clearInterval(workingTimer);
      workingTimer = null;
    }
  }

  function hasSessionChatMessages(ctx: ExtensionContext): boolean {
    try {
      const entries = ctx.sessionManager?.getEntries?.() ?? [];
      return entries.some((entry) => (entry as { type?: string })?.type === "message");
    } catch {
      // catch-ok: sessionManager 结构异常时按无历史对话安全回退，避免退出时向主屏误打印整页内容。
      return false;
    }
  }

  function resolvePreferredThemeName(): string {
    const envTheme = String(process.env.EQUAXIS_THEME ?? "").trim();
    if (envTheme) return resolveEquaxisThemeName(envTheme);
    const cfgTheme = String(services.config?.ui?.theme ?? "").trim();
    if (cfgTheme) return resolveEquaxisThemeName(cfgTheme);
    return "equaxis-twilight";
  }

  function applyPreferredTheme(ctx: ExtensionContext | null): void {
    if (!ctx || userOverrodeTheme || yieldedState.yieldUi) return;
    try {
      if (ctx.mode !== "tui" || !ctx.hasUI) return;
      const currentName = String((ctx.ui.theme as { name?: string } | undefined)?.name ?? "dark");
      // 尊重用户在 settings.json 中显式保存的 system 或其他自选主题，仅替换旧默认 dark 或环境变量/配置指定
      if (currentName !== "dark" && !process.env.EQUAXIS_THEME && !services.config?.ui?.theme) return;
      const preferred = resolvePreferredThemeName();
      if (currentName === preferred) return;
      ctx.ui.setTheme(preferred);
    } catch {
      // catch-ok: 会话已释放导致延迟主题回调命中过期 ctx 或首轮主题尚未加载时安全忽略。
    }
  }

  async function refreshGitStatusAsync(ctx: ExtensionContext): Promise<void> {
    if (ctx.mode !== "tui" || gitRefreshInFlight) return;
    gitRefreshInFlight = true;
    try {
      const res = await pi.exec("git", ["status", "--porcelain=v1", "-b", "--untracked-files=normal"], {
        cwd: ctx.cwd
      });
      if (ctx === lastCtx && res?.code === 0) {
        cachedGit = parseGitPorcelainOutput(res.stdout, cachedGit.branch ?? readGitBranchSync(ctx.cwd));
        requestHeaderRender?.();
        requestFooterRender?.();
        activeTui?.requestRender();
      }
    } catch {
      // catch-ok: 非 Git 目录或无 git 可执行文件时保留轻量 HEAD 分支读取即可。
    } finally {
      gitRefreshInFlight = false;
    }
  }

  async function refreshOnboardingWidget(ctx: ExtensionContext): Promise<void> {
    if (ctx.mode !== "tui" || !ctx.hasUI || yieldedState.yieldUi) return;
    try {
      const [{ detectCliProviderCredentials, resolveCliHomeDir, resolveCliPiAgentDir }, { resolveDefaultMainModel }] =
        await Promise.all([
          import("../../src/cli-subcommands.mjs"),
          import("../../src/model-slots.mjs")
        ]);
      const homeDir = resolveCliHomeDir(process.env);
      const defaultMain = resolveDefaultMainModel({ homeDir, env: process.env });
      const check = detectCliProviderCredentials({
        defaultMain,
        cwd: ctx.cwd,
        projectRoot: ctx.cwd,
        env: process.env,
        homeDir,
        agentDir: resolveCliPiAgentDir(process.env),
        unifiedConfig: services.config
      });
      if (ctx !== lastCtx) return;
      if (check.ok || Boolean(ctx.model)) {
        ctx.ui.setWidget("equaxis-onboarding", undefined);
      } else {
        ctx.ui.setWidget(
          "equaxis-onboarding",
          (_tui, theme) => ({
            invalidate() {},
            render: (width: number) =>
              renderOnboardingWidgetLines({ width, hasCredentials: false, theme }) ?? []
          }),
          { placement: "aboveEditor" }
        );
      }
    } catch {
      // catch-ok: 凭据预检查失败时不影响核心 TUI 对话启动。
    }
  }

  function installRoundedEditor(ctx: ExtensionContext): void {
    class EquaxisRoundedEditor extends CustomEditor {
      private lastHiddenUp = 0;
      private lastHiddenDown = 0;

      constructor(tui: TUI, editorTheme: EditorTheme, keybindings: KeybindingsManager) {
        super(tui, editorTheme, keybindings, { paddingX: 0 });
        activeTui = tui;
        activeEditor = this;
      }

      private ensureExportSubmitWrapped(): void {
        const cur = this.onSubmit as ((text: string) => void) & { __equaxisExportWrapped?: boolean } | undefined;
        if (!cur || cur.__equaxisExportWrapped) return;
        const wrapped = ((text: string) => {
          const trimmed = String(text ?? "").trim();
          if (trimmed === "/export" || trimmed.startsWith("/export ")) {
            this.setText("");
            void import("../../src/tui/session-export.mjs")
              .then(({ handleExportCommand }) => handleExportCommand(trimmed.slice("/export".length).trim(), ctx))
              .catch((err) => ctx.ui?.notify?.(`导出失败: ${err instanceof Error ? err.message : String(err)}`, "error"));
            return;
          }
          cur(text);
        }) as ((text: string) => void) & { __equaxisExportWrapped?: boolean };
        wrapped.__equaxisExportWrapped = true;
        this.onSubmit = wrapped;
      }

      handleInput(data: string): void {
        this.ensureExportSubmitWrapped();
        // Ctrl+K 在编辑器聚焦时直接呼出命令面板（避开 Pi 内置 deleteToLineEnd 抢占）
        if (matchesKey(data, "ctrl+k")) {
          void openCommandPalette(ctx);
          return;
        }
        // Alt+S 一键暂存或恢复当前输入草稿，方便临时插入查问
        if (matchesKey(data, "alt+s")) {
          const cur = this.getText();
          if (cur.trim().length > 0) {
            stashedDraft = cur;
            this.setText("");
            ctx.ui.notify("已暂存草稿，按 Alt+S 可随时恢复", "info");
          } else if (stashedDraft) {
            this.setText(stashedDraft);
            stashedDraft = "";
            ctx.ui.notify("已恢复暂存草稿", "info");
          }
          activeTui?.requestRender();
          return;
        }
        super.handleInput(data);
      }

      handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
        if (activeStyle() === "minimal" || event.width < 12) {
          return super.handleMouse(event);
        }
        if (event.x < 2 || event.x >= event.width - 2) {
          return undefined;
        }
        return super.handleMouse({
          ...event,
          x: event.x - 2,
          width: Math.max(1, event.width - 4)
        });
      }

      protected renderTopBorder(width: number, hiddenLineCount: number): string {
        this.lastHiddenUp = hiddenLineCount;
        if (activeStyle() === "minimal") {
          return super.renderTopBorder(width, hiddenLineCount);
        }
        return EQUAXIS_EDITOR_TOP_SENTINEL;
      }

      protected renderBottomBorder(width: number, hiddenLineCount: number): string {
        this.lastHiddenDown = hiddenLineCount;
        if (activeStyle() === "minimal") {
          return super.renderBottomBorder(width, hiddenLineCount);
        }
        return EQUAXIS_EDITOR_BOT_SENTINEL;
      }

      render(width: number): string[] {
        if (isExitTranscriptRender(this.tui)) return [];
        this.ensureExportSubmitWrapped();
        const theme: Theme = ctx.ui.theme;
        const thinking = pi.getThinkingLevel?.() ?? ctx.thinkingLevel ?? "off";
        const isWorking = agentWorkingSince > 0;
        const isBashMode = this.getText().startsWith("!");
        const colorToken = resolveThinkingBorderToken(String(thinking), isWorking, isBashMode);
        const borderPaint = (s: string) => theme.fg(colorToken, s);
        const previousBorder = this.borderColor;
        this.borderColor = borderPaint;

        if (activeStyle() === "minimal" || width < 12) {
          const out = [...super.render(width)];
          this.borderColor = previousBorder;
          return out;
        }

        const innerWidth = Math.max(8, width - 4);
        const rawLines = [...super.render(innerWidth)];
        this.borderColor = previousBorder;

        const topIndex = rawLines.indexOf(EQUAXIS_EDITOR_TOP_SENTINEL);
        const bottomIndex = rawLines.lastIndexOf(EQUAXIS_EDITOR_BOT_SENTINEL);

        let topLeft = "";
        if (isWorking) {
          const sec = ((Date.now() - agentWorkingSince) / 1000).toFixed(1);
          topLeft = theme.fg("accent", `${EQUAXIS_WORKING_FRAMES[spinnerIdx]}思考与调度中 · ${sec}s`);
        } else if (isBashMode) {
          topLeft = theme.fg("bashMode", "$ Shell 模式");
        } else if (stashedDraft) {
          topLeft = theme.fg("warning", "📌 有暂存草稿 (Alt+S 恢复)");
        }

        const modelLabel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "未选择模型";
        const thinkTag = thinking && thinking !== "off" ? ` · ${thinking}` : "";
        const bottomLeft = `${theme.fg("accent", "◈")} ${theme.fg("muted", `${modelLabel}${thinkTag}`)}`;
        const bottomRight = stashedDraft
          ? theme.fg("dim", "↵ 发送 · Alt+S 恢复草稿")
          : theme.fg("dim", "↵ 发送 · / 斜杠命令 · @ 文件");

        return renderRoundedEditorFrame({
          width,
          rawLines,
          topIndex,
          bottomIndex,
          hiddenUp: this.lastHiddenUp,
          hiddenDown: this.lastHiddenDown,
          topLeft,
          bottomLeft,
          bottomRight,
          borderColor: borderPaint,
          dimColor: (s) => theme.fg("dim", s),
          placeholder: "输入问题或任务，按 / 选择命令…",
          isFocused: this.focused
        });
      }
    }

    ctx.ui.setEditorComponent((tui, editorTheme, keybindings) => new EquaxisRoundedEditor(tui, editorTheme, keybindings));
  }

  function installUi(ctx: ExtensionContext): void {
    inspectedStartupLeaves = new WeakSet<object>();
    lastCtx = ctx;
    if (ctx.mode !== "tui" || !ctx.hasUI) return;

    services.configure(ctx.cwd);
    const extRes = resolveExternalUiExtensions({ unifiedConfig: services.config, env: process.env, cwd: ctx.cwd });
    yieldedState = shouldYieldBuiltinTui({
      unifiedConfig: services.config,
      cliArgs: process.argv.slice(2),
      env: process.env,
      externalExtensions: extRes.resolved
    });
    if (yieldedState.yieldUi) {
      return;
    }

    const profile = String(services.config?.runtime?.profile ?? "full");
    const permissionMode = String(services.config?.reliability?.mode ?? "enforce");
    const sandboxTier = String(services.config?.sandbox?.defaultTier ?? "");
    cachedGit.branch = readGitBranchSync(ctx.cwd);

    ctx.ui.setTitle(formatEquaxisTerminalTitle({ cwd: ctx.cwd, sessionName: readSessionNameFromContext(ctx) }));
    ctx.ui.setWorkingIndicator({ frames: [...EQUAXIS_WORKING_FRAMES], intervalMs: 120 });

    ctx.ui.setHeader((tui, theme) => {
      activeTui = tui;
      restoreTitleGuard = installEquaxisTerminalTitleGuard({ tui, cwd: ctx.cwd, getSessionName: () => readSessionNameFromContext(ctx) });
      requestHeaderRender = () => tui.requestRender();
      const headerComponent = {
        invalidate() {},
        render(width: number) {
          if (isExitTranscriptRender(tui)) {
            if (!hasSessionChatMessages(ctx)) return [];
            return renderEquaxisExitDivider({
              width,
              cwd: ctx.cwd,
              gitBranch: cachedGit.branch ?? readGitBranchSync(ctx.cwd),
              theme
            });
          }
          // 同帧在 header 阶段直接裁剪后续 loadedResourcesContainer 中的静态启动列表，零定时器零强刷
          if (!yieldedState.yieldUi && !process.argv.includes("--verbose") && !pruningStartupListings) {
            pruningStartupListings = true;
            try {
              pruneStartupListingNodes(tui, {
                invalidate: false,
                skipNodes: new Set([headerComponent]),
                inspectedLeaves: inspectedStartupLeaves
              });
            } finally {
              pruningStartupListings = false;
            }
          }
          const modelLabel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
          return renderEquaxisHeaderLines({
            width,
            cwd: ctx.cwd,
            gitBranch: cachedGit.branch ?? readGitBranchSync(ctx.cwd),
            gitStats: cachedGit,
            modelLabel,
            thinkingLevel: pi.getThinkingLevel?.() ?? ctx.thinkingLevel ?? "",
            permissionMode,
            sandboxTier,
            profile,
            version,
            style: activeStyle(),
            theme
          });
        }
      };
      return headerComponent;
    });

    ctx.ui.setFooter((tui, theme, footerData: ReadonlyFooterDataProvider) => {
      activeTui = tui;
      requestFooterRender = () => tui.requestRender();
      const unsubBranch = footerData.onBranchChange?.(() => tui.requestRender());
      return {
        invalidate() {},
        dispose() {
          unsubBranch?.();
        },
        render(width: number) {
          if (isExitTranscriptRender(tui)) return [];
          const usage = ctx.getContextUsage?.();
          const modelLabel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
          let costUsd = 0;
          let totalTokens = 0;
          try {
            for (const entry of ctx.sessionManager?.getEntries?.() ?? []) {
              const msg = (entry as { message?: { usage?: { cost?: { total?: number }; totalTokens?: number } } })?.message;
              if (msg?.usage?.cost?.total) costUsd += Number(msg.usage.cost.total);
              if (msg?.usage?.totalTokens) totalTokens += Number(msg.usage.totalTokens);
            }
          } catch {
            // catch-ok: sessionManager 条目结构差异时不阻断 Footer 状态行渲染。
          }
          return renderEquaxisFooterLines({
            width,
            cwd: ctx.cwd,
            gitBranch: footerData.getGitBranch?.() ?? cachedGit.branch ?? readGitBranchSync(ctx.cwd),
            gitStats: cachedGit,
            modelLabel,
            thinkingLevel: pi.getThinkingLevel?.() ?? ctx.thinkingLevel ?? "",
            contextPercent: usage?.percent ?? null,
            contextWindow: usage?.contextWindow ?? 0,
            costUsd,
            totalTokens,
            tokensPerSecond: lastTokensPerSecond,
            lastTurnMs,
            statuses: footerData.getExtensionStatuses?.(),
            permissionMode,
            sandboxTier,
            showModelInFooter: activeStyle() === "minimal",
            theme
          });
        }
      };
    });

    installRoundedEditor(ctx);
    if (typeof ctx.ui.addAutocompleteProvider === "function") {
      ctx.ui.addAutocompleteProvider((current) => wrapEquaxisSlashAutocomplete(current));
    }
    ctx.ui.setWorkingVisible?.(activeStyle() === "minimal");
    applyPreferredTheme(ctx);
    void refreshOnboardingWidget(ctx);
    void refreshGitStatusAsync(ctx);
  }

  function applyUiConfigUpdate(payload: unknown): void {
    const ev = (payload && typeof payload === "object" ? payload : {}) as {
      key?: string;
      value?: unknown;
      config?: { ui?: { style?: string; toolCards?: boolean; theme?: string } };
    };
    if (lastCtx?.cwd) services.configure(lastCtx.cwd);
    const nextUi = ev.config?.ui ?? (services.config?.ui as { style?: string; toolCards?: boolean; theme?: string } | undefined);
    let changed = false;
    if (ev.key === "ui.style" || (ev.key === undefined && nextUi?.style !== undefined)) {
      const rawStyle = ev.key === "ui.style" ? ev.value : nextUi?.style;
      uiStyleOverride = rawStyle === "rounded" || rawStyle === "minimal" ? rawStyle : null;
      lastCtx?.ui?.setWorkingVisible?.(activeStyle() === "minimal");
      changed = true;
    }
    if (ev.key === "ui.toolCards" || (ev.key === undefined && nextUi?.toolCards !== undefined)) {
      const rawCards = ev.key === "ui.toolCards" ? ev.value : nextUi?.toolCards;
      toolCardsOverride = typeof rawCards === "boolean" ? rawCards : null;
      changed = true;
    }
    if (ev.key === "ui.theme" || (ev.key === undefined && nextUi?.theme !== undefined)) {
      const rawTheme = String(ev.key === "ui.theme" ? ev.value ?? "" : nextUi?.theme ?? "").trim();
      if (rawTheme && lastCtx?.mode === "tui" && lastCtx?.hasUI) {
        const res = lastCtx.ui.setTheme(resolveEquaxisThemeName(rawTheme));
        if (res?.success) { userOverrodeTheme = true; changed = true; }
      }
    }
    if (changed) {
      requestHeaderRender?.();
      requestFooterRender?.();
      activeTui?.requestRender();
    }
  }

  pi.events?.on?.("equaxis:config-updated", applyUiConfigUpdate);

  // 注册无脏背景的纯展示层工具渲染器（renderShell: "self"，完全不替换工具 execute()）
  pi.registerToolRenderer(createEquaxisToolRendererResolver(toolCardsEnabled));

  pi.on("resources_discover", () => {
    if (deferredThemeTimer) {
      clearTimeout(deferredThemeTimer);
      deferredThemeTimer = null;
    }
    if (lastCtx) {
      deferredThemeTimer = setTimeout(() => {
        deferredThemeTimer = null;
        applyPreferredTheme(lastCtx);
      }, 30);
      if (typeof deferredThemeTimer.unref === "function") deferredThemeTimer.unref();
    }
    inspectedStartupLeaves = new WeakSet<object>();
    const themeFiles = listThemeJsonFiles(themesDir);
    return themeFiles.length > 0 ? { themePaths: themeFiles } : {};
  });

  pi.on("session_start", (_event, ctx) => {
    installUi(ctx);
  });

  pi.on("model_select", (_event, ctx) => {
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    requestHeaderRender?.();
    requestFooterRender?.();
    activeTui?.requestRender();
    void refreshOnboardingWidget(ctx);
  });

  pi.on("thinking_level_select", (_event, ctx) => {
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    requestHeaderRender?.();
    requestFooterRender?.();
    activeTui?.requestRender();
  });

  pi.on("turn_start", () => {
    turnStartedAt = Date.now();
  });

  pi.on("turn_end", (event, ctx) => {
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    if (turnStartedAt > 0) {
      lastTurnMs = Math.max(0, Date.now() - turnStartedAt);
      const msg = event?.message as { usage?: { outputTokens?: number; output?: number } } | undefined;
      const outTokens = Number(msg?.usage?.outputTokens ?? msg?.usage?.output ?? 0);
      if (outTokens > 0 && lastTurnMs > 40) {
        lastTokensPerSecond = outTokens / (lastTurnMs / 1000);
      }
    }
    requestFooterRender?.();
  });

  pi.on("agent_start", (_event, ctx) => {
    if (ctx.mode !== "tui" || !ctx.hasUI || yieldedState.yieldUi) return;
    agentWorkingSince = Date.now();
    ctx.ui.setWorkingMessage("Equaxis 正在推理与调度工具…");
    stopWorkingTimer();
    workingTimer = setInterval(() => {
      spinnerIdx = (spinnerIdx + 1) % EQUAXIS_WORKING_FRAMES.length;
      activeTui?.requestRender();
    }, 120);
    if (typeof workingTimer.unref === "function") workingTimer.unref();
  });

  pi.on("agent_end", (event, ctx) => {
    if ((event as { willRetry?: boolean } | undefined)?.willRetry === true) return;
    agentWorkingSince = 0;
    stopWorkingTimer();
    if (ctx.mode !== "tui" || !ctx.hasUI || yieldedState.yieldUi) return;
    ctx.ui.setWorkingMessage();
    requestFooterRender?.();
    activeTui?.requestRender();
    void refreshGitStatusAsync(ctx);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    if (deferredThemeTimer) {
      clearTimeout(deferredThemeTimer);
      deferredThemeTimer = null;
    }
    stopWorkingTimer();
    agentWorkingSince = 0;
    requestHeaderRender = undefined;
    requestFooterRender = undefined;
    activeTui = undefined;
    activeEditor = null;
    paletteOpen = false;
    restoreTitleGuard?.(); restoreTitleGuard = null;
    lastCtx = null;
    if (ctx.mode === "tui" && ctx.hasUI && !yieldedState.yieldUi) {
      ctx.ui.setWorkingMessage();
      ctx.ui.setWorkingVisible?.(true);
      ctx.ui.setWorkingIndicator();
      ctx.ui.setEditorComponent(undefined);
      ctx.ui.setHeader(undefined);
      ctx.ui.setFooter(undefined);
    }
  });

  async function runThemeCommand(rawArgs: string, ctx: ExtensionContext): Promise<void> {
    const arg = String(rawArgs ?? "").trim();
    const { resolveCliPiAgentDir } = await import("../../src/cli-subcommands.mjs");
    const agentDir = resolveCliPiAgentDir(process.env);
    if (arg || ctx.mode !== "tui" || !ctx.hasUI) {
      const target = resolveEquaxisThemeName(arg || "twilight");
      const res = ctx.ui.setTheme(target);
      if (res.success) {
        userOverrodeTheme = true;
        persistPiThemeSetting(agentDir, target);
        activeTui?.requestRender();
        ctx.ui.notify(`已切换并保存主题：${target}`, "info");
      } else {
        ctx.ui.notify(`切换主题失败 (${target}): ${res.error ?? "unknown theme"}`, "error");
      }
      return;
    }

    const items = buildThemePickerItems((ctx.ui.getAllThemes?.() ?? []).map((item) => item.name));
    const originalTheme = String((ctx.ui.theme as { name?: string })?.name ?? "equaxis-twilight");
    const initialIdx = Math.max(0, items.findIndex((item) => item.id === originalTheme));
    const chosen = await ctx.ui.custom<string | undefined>(
      (tui, theme, kb, done) => {
        let cursor = initialIdx;
        const move = (delta: number) => {
          cursor = (cursor + delta + items.length) % items.length;
          if (items[cursor]) ctx.ui.setTheme(items[cursor].id);
          tui.requestRender();
        };
        return {
          invalidate() {},
          handleInput(data: string) {
            if (kb.matches(data, "tui.select.up") || data === "k") { move(-1); return; }
            if (kb.matches(data, "tui.select.down") || data === "j") { move(1); return; }
            if (kb.matches(data, "tui.select.confirm") || matchesKey(data, "enter")) { done(items[cursor]?.id); return; }
            if (kb.matches(data, "tui.select.cancel") || matchesKey(data, "escape") || data === "q" || data === "Q") done(undefined);
          },
          render: (width: number) => renderThemePickerOverlayLines({ items, selectedIndex: cursor, activeThemeName: originalTheme, width: Math.min(width, 72), theme: ctx.ui.theme ?? theme })
        };
      },
      { overlay: true, overlayOptions: { anchor: "center", width: 72, maxHeight: "85%" } }
    );
    if (chosen) {
      userOverrodeTheme = true;
      ctx.ui.setTheme(chosen);
      persistPiThemeSetting(agentDir, chosen);
      ctx.ui.notify(`已保存默认主题：${chosen}`, "info");
    } else {
      ctx.ui.setTheme(originalTheme);
    }
    activeTui?.requestRender();
  }

  async function runTuiCommand(rawArgs: string, ctx: ExtensionContext): Promise<void> {
    const tokens = String(rawArgs ?? "").trim().split(/\s+/).filter(Boolean);
    const extRes = resolveExternalUiExtensions({ unifiedConfig: services.config, env: process.env, cwd: ctx.cwd });
    if (tokens.length === 0 && ctx.mode === "tui" && ctx.hasUI) {
      const { openTuiQuickOverlay } = await import("../../src/tui/command-palette.mjs");
      const action = await openTuiQuickOverlay(ctx, pi, { getStyle: activeStyle, getToolCards: toolCardsEnabled, externalCount: extRes.resolved.length });
      if (action === "open-theme") await runThemeCommand("", ctx);
      return;
    }
    const sub = (tokens[0] ?? "status").toLowerCase();
    if (sub === "style") {
      const nextStyle = (tokens[1] ?? "").toLowerCase();
      if (nextStyle !== "rounded" && nextStyle !== "minimal") { ctx.ui.notify("用法：/tui style rounded | minimal", "warning"); return; }
      uiStyleOverride = nextStyle;
      ctx.ui.setWorkingVisible?.(nextStyle === "minimal");
      requestHeaderRender?.();
      requestFooterRender?.();
      activeTui?.requestRender();
      ctx.ui.notify(`Equaxis TUI 风格已切换为：${nextStyle}`, "info");
      return;
    }
    if (sub === "tools") {
      const val = (tokens[1] ?? "").toLowerCase();
      if (val !== "on" && val !== "off") { ctx.ui.notify("用法：/tui tools on | off", "warning"); return; }
      toolCardsOverride = val === "on";
      activeTui?.requestRender();
      ctx.ui.notify(`紧凑工具卡片渲染已${toolCardsOverride ? "开启" : "关闭"}（下次工具调用生效）`, "info");
      return;
    }
    if (sub === "plugins") {
      const pluginLines = RECOMMENDED_COMMUNITY_PLUGINS.map((p) => `• ${p.name} [${p.kind}] — ${p.summary}\n  安装：${p.installHint}（${p.conflictNote}）`);
      ctx.ui.notify(["已实测兼容 Equaxis 扩展接口的推荐社区插件：", ...pluginLines, "", '接入方式：在 .equaxis/equaxis.json 的 "ui.externalExtensions" 数组添加插件包名或入口路径。'].join("\n"), "info");
      return;
    }
    const curTheme = String((ctx.ui.theme as { name?: string })?.name ?? "unknown");
    ctx.ui.notify([
      `Equaxis TUI 2.0：${yieldedState.yieldUi ? `已让位外部插件 (${yieldedState.reason})` : "原生运行中"}`,
      `视觉风格：${activeStyle()} · 工具卡片：${toolCardsEnabled() ? "开启" : "关闭"} · 当前主题：${curTheme}`,
      `内置皮肤数：${EQUAXIS_BUILTIN_THEMES.length} · 外部扩展：${extRes.resolved.length} 个已加载`
    ].join("\n"), "info");
  }

  async function runHelpCommand(_args: string, ctx: ExtensionContext): Promise<void> {
    if (ctx.mode !== "tui" || !ctx.hasUI) {
      ctx.ui.notify("Commands: /cmd, /config, /models, /theme, /tui, /mode, /swarm, /memory, /tasks, /dashboard, /help", "info");
      return;
    }
    await ctx.ui.custom<void>(
      (_tui, theme, _kb, done) => ({
        invalidate() {},
        handleInput: (data: string) => { if (matchesKey(data, "escape") || data === "q" || data === "Q" || matchesKey(data, "enter")) done(); },
        render: (width: number) => renderEquaxisHelpOverlayLines({ width: Math.min(width, 78), theme })
      }),
      { overlay: true, overlayOptions: { anchor: "center", width: 78 } }
    );
  }

  async function openCommandPalette(ctx: ExtensionContext): Promise<void> {
    if (paletteOpen || ctx.mode !== "tui" || !ctx.hasUI) return;
    paletteOpen = true;
    try {
      const { openCommandPaletteOverlay, executePaletteSelection } = await import("../../src/tui/command-palette.mjs");
      const picked = (await openCommandPaletteOverlay(ctx, pi)) as { action?: string; item?: Record<string, unknown> } | undefined;
      if (!picked?.item) return;
      const runTheme = (c: ExtensionContext) => runThemeCommand("", c);
      const runTui = (c: ExtensionContext) => runTuiCommand("", c);
      const runHelp = (c: ExtensionContext) => runHelpCommand("", c);
      const runSearch = async (c: ExtensionContext) => {
        const { handleSearchCommand } = await import("../../src/tui/session-search-panel.mjs");
        await handleSearchCommand("", c);
      };
      const runExport = async (c: ExtensionContext) => {
        const { handleExportCommand } = await import("../../src/tui/session-export.mjs");
        await handleExportCommand("", c);
      };
      const runRewind = async (c: ExtensionContext) => {
        const { handleRewindCommand } = await import("../../src/tui/checkpoint-panel.mjs");
        await handleRewindCommand("", c);
      };
      await executePaletteSelection({
        action: picked.action, item: picked.item, ctx, pi, activeEditor,
        localHandlers: { theme: runTheme, "equaxis-theme": runTheme, tui: runTui, "equaxis-tui": runTui, help: runHelp, "equaxis-help": runHelp, search: runSearch, export: runExport, rewind: runRewind }
      });
    } finally {
      paletteOpen = false;
    }
  }

  pi.registerShortcut("ctrl+k", { description: "打开 Equaxis 中文命令面板", handler: async (ctx) => openCommandPalette(ctx) });
  pi.registerCommand("cmd", { description: "打开 Equaxis 统一中文命令面板 (Ctrl+K)", handler: async (_args, ctx) => openCommandPalette(ctx) });
  pi.registerCommand("theme", { description: "外观与主题选择器（6 套桌面同源高定皮肤实时预览）", handler: runThemeCommand });
  pi.registerCommand("equaxis-theme", { description: "Interactive theme picker or direct switch (twilight | obsidian | tokyo | nord | celadon | paper | system)", handler: runThemeCommand });
  pi.registerCommand("tui", { description: "TUI 外观快捷开关浮层（圆角/极简、工具卡片与主题跳转）", handler: runTuiCommand });
  pi.registerCommand("equaxis-tui", { description: "Inspect or toggle Equaxis TUI 2.0: status | style rounded|minimal | tools on|off | plugins", handler: runTuiCommand });
  pi.registerCommand("help", { description: "Equaxis 交互快捷键与斜杠命令速查", handler: runHelpCommand });
  pi.registerCommand("equaxis-help", { description: "Show Equaxis interactive shortcuts and slash-command reference", handler: runHelpCommand });
}
