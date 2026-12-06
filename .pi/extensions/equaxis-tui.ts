import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext, ReadonlyFooterDataProvider } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import {
  EQUAXIS_WORKING_FRAMES,
  readGitBranchSync,
  renderEquaxisFooterLines,
  renderEquaxisHeaderLines,
  renderEquaxisHelpOverlayLines,
  renderOnboardingWidgetLines
} from "../../src/tui/equaxis-tui-view.mjs";

const runtimeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readVersionSafe(): string {
  try {
    return JSON.parse(fs.readFileSync(path.join(runtimeRoot, "package.json"), "utf8")).version ?? "";
  } catch {
    // catch-ok: 读取包版本号失败时安全回退空串，不阻碍 TUI 初始化。
    return "";
  }
}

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
  let requestHeaderRender: (() => void) | undefined;
  let requestFooterRender: (() => void) | undefined;

  function resolvePreferredThemeName(): string {
    const envTheme = String(process.env.EQUAXIS_THEME ?? "").trim().toLowerCase();
    if (envTheme === "celadon" || envTheme === "equaxis-celadon" || envTheme === "light") {
      return "equaxis-celadon";
    }
    return "equaxis-twilight";
  }

  function applyPreferredTheme(ctx: ExtensionContext | null): void {
    if (!ctx || ctx.mode !== "tui" || !ctx.hasUI || userOverrodeTheme) return;
    const currentName = String((ctx.ui.theme as { name?: string } | undefined)?.name ?? "dark");
    // 仅在未配置用户自定义主题（处于默认 dark 或已有 Equaxis 环境变量覆盖）时启用默认 Twilight Ink
    if (currentName !== "dark" && !process.env.EQUAXIS_THEME) return;
    const preferred = resolvePreferredThemeName();
    try {
      ctx.ui.setTheme(preferred);
    } catch {
      // catch-ok: resources_discover 尚未完成首轮主题加载时允许静默延后重试。
    }
  }

  async function refreshOnboardingWidget(ctx: ExtensionContext): Promise<void> {
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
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

  function installUi(ctx: ExtensionContext): void {
    lastCtx = ctx;
    if (ctx.mode !== "tui" || !ctx.hasUI) return;

    services.configure(ctx.cwd);
    const profile = String(services.config?.runtime?.profile ?? "standard");
    const permissionMode = String(services.config?.reliability?.mode ?? "enforce");

    ctx.ui.setTitle(`equaxis · ${path.basename(ctx.cwd) || ctx.cwd}`);
    ctx.ui.setWorkingIndicator({ frames: [...EQUAXIS_WORKING_FRAMES], intervalMs: 120 });

    ctx.ui.setHeader((tui, theme) => {
      requestHeaderRender = () => tui.requestRender();
      return {
        invalidate() {},
        render(width: number) {
          const modelLabel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
          return renderEquaxisHeaderLines({
            width,
            cwd: ctx.cwd,
            gitBranch: readGitBranchSync(ctx.cwd),
            modelLabel,
            thinkingLevel: ctx.thinkingLevel ?? "",
            permissionMode,
            profile,
            version,
            theme
          });
        }
      };
    });

    ctx.ui.setFooter((tui, theme, footerData: ReadonlyFooterDataProvider) => {
      requestFooterRender = () => tui.requestRender();
      const unsubBranch = footerData.onBranchChange?.(() => tui.requestRender());
      return {
        invalidate() {},
        dispose() {
          unsubBranch?.();
        },
        render(width: number) {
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
            gitBranch: footerData.getGitBranch?.() ?? readGitBranchSync(ctx.cwd),
            modelLabel,
            thinkingLevel: ctx.thinkingLevel ?? "",
            contextPercent: usage?.percent ?? null,
            contextWindow: usage?.contextWindow ?? 0,
            costUsd,
            totalTokens,
            statuses: footerData.getExtensionStatuses?.(),
            permissionMode,
            theme
          });
        }
      };
    });

    applyPreferredTheme(ctx);
    void refreshOnboardingWidget(ctx);
  }

  pi.on("resources_discover", () => {
    if (deferredThemeTimer) clearTimeout(deferredThemeTimer);
    deferredThemeTimer = setTimeout(() => {
      deferredThemeTimer = null;
      applyPreferredTheme(lastCtx);
    }, 30);
    if (typeof deferredThemeTimer.unref === "function") deferredThemeTimer.unref();
    return fs.existsSync(themesDir) ? { themePaths: [themesDir] } : {};
  });

  pi.on("session_start", (_event, ctx) => {
    installUi(ctx);
  });

  pi.on("model_select", (_event, ctx) => {
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    requestHeaderRender?.();
    requestFooterRender?.();
    void refreshOnboardingWidget(ctx);
  });

  pi.on("agent_start", (_event, ctx) => {
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    ctx.ui.setWorkingMessage("Equaxis 正在推理与调度工具…");
  });

  pi.on("agent_end", (_event, ctx) => {
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    ctx.ui.setWorkingMessage();
    requestFooterRender?.();
  });

  pi.on("session_shutdown", (_event, ctx) => {
    if (deferredThemeTimer) {
      clearTimeout(deferredThemeTimer);
      deferredThemeTimer = null;
    }
    requestHeaderRender = undefined;
    requestFooterRender = undefined;
    lastCtx = null;
    if (ctx.mode === "tui" && ctx.hasUI) {
      ctx.ui.setWorkingMessage();
      ctx.ui.setWorkingIndicator();
      ctx.ui.setHeader(undefined);
      ctx.ui.setFooter(undefined);
    }
  });

  pi.registerCommand("equaxis-theme", {
    description: "Switch Equaxis TUI theme: twilight | celadon | dark | light",
    handler: async (rawArgs, ctx) => {
      const arg = String(rawArgs ?? "").trim().toLowerCase();
      const map: Record<string, string> = {
        twilight: "equaxis-twilight",
        "equaxis-twilight": "equaxis-twilight",
        celadon: "equaxis-celadon",
        "equaxis-celadon": "equaxis-celadon",
        dark: "dark",
        light: "light"
      };
      const target = arg ? (map[arg] ?? arg) : "equaxis-twilight";
      const res = ctx.ui.setTheme(target);
      if (res.success) {
        userOverrodeTheme = true;
        ctx.ui.notify(`已切换主题为 ${target}`, "info");
      } else {
        ctx.ui.notify(`切换主题失败 (${target}): ${res.error ?? "unknown theme"}`, "error");
      }
    }
  });

  pi.registerCommand("equaxis-help", {
    description: "Show Equaxis interactive shortcuts and slash-command reference",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui" || !ctx.hasUI) {
        ctx.ui.notify("Commands: /login, /model, /equaxis-model, /mode, /settings, /dashboard, /harness-panel, /equaxis-theme", "info");
        return;
      }
      await ctx.ui.custom<void>(
        (_tui, theme, _kb, done) => ({
          invalidate() {},
          handleInput(data: string) {
            if (matchesKey(data, "escape") || data === "q" || data === "Q" || matchesKey(data, "enter")) {
              done();
            }
          },
          render: (width: number) => renderEquaxisHelpOverlayLines({ width, theme })
        }),
        { overlay: true }
      );
    }
  });
}
