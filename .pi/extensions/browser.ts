import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createLazyService } from "../../src/lazy-lifecycle.mjs";

type BrowserRuntimeModule = typeof import("../../src/browser-runtime.mjs");
type PreviewInspectModule = typeof import("../../src/preview-inspect.mjs");

interface BrowserExtensionOptions {
  loadBrowserRuntime?: () => Promise<BrowserRuntimeModule>;
  loadPreviewInspect?: () => Promise<PreviewInspectModule>;
  desktopSettingsPath?: string;
}

const BROWSER_ACTION_PARAMS = Type.Object({
  action: Type.Union(
    [
      Type.Literal("status"),
      Type.Literal("launch"),
      Type.Literal("navigate"),
      Type.Literal("back"),
      Type.Literal("forward"),
      Type.Literal("reload"),
      Type.Literal("wait_for"),
      Type.Literal("snapshot"),
      Type.Literal("click"),
      Type.Literal("fill"),
      Type.Literal("select_option"),
      Type.Literal("press"),
      Type.Literal("scroll"),
      Type.Literal("screenshot"),
      Type.Literal("console"),
      Type.Literal("network"),
      Type.Literal("evaluate"),
      Type.Literal("tabs"),
      Type.Literal("select_tab"),
      Type.Literal("close_tab"),
      Type.Literal("close"),
      Type.Literal("inspect_preview")
    ],
    { description: "Browser action to perform" }
  ),
  url: Type.Optional(Type.String({ description: "HTTP or HTTPS URL for navigate or inspect_preview" })),
  selector: Type.Optional(Type.String({ description: "CSS selector or @eN snapshot ref for click, fill, select_option, or wait_for" })),
  value: Type.Optional(Type.String({ description: "Input text value for fill or option value/label for select_option" })),
  text: Type.Optional(Type.String({ description: "Expected visible text substring for wait_for" })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 200, maximum: 30000, default: 8000, description: "Wait timeout in ms for wait_for" })),
  key: Type.Optional(Type.String({ description: "Keyboard key name for press (e.g. Enter, Tab, Escape)" })),
  deltaY: Type.Optional(Type.Number({ description: "Vertical scroll delta in pixels" })),
  expression: Type.Optional(Type.String({ description: "JavaScript expression to run in active page" })),
  fullPage: Type.Optional(Type.Boolean({ description: "Capture full scrollable page in screenshot" })),
  includeCollapsibles: Type.Optional(Type.Boolean({ description: "List collapsible regions in snapshot or inspect_preview without opening them" })),
  expandCollapsibles: Type.Optional(Type.Union([
    Type.Boolean(), Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { maxItems: 25 })
  ], { description: "Interact with disclosure controls to inspect their content. Use true or selected CSS selectors." })),
  restoreCollapsed: Type.Optional(Type.Boolean({ default: true, description: "Restore each inspected region to its initial state" })),
  includeScreenshot: Type.Optional(
    Type.Boolean({ description: "Capture PNG screenshot during inspect_preview" })
  ),
  maxChars: Type.Optional(Type.Integer({ minimum: 500, maximum: 30000, default: 6000 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, default: 50 })),
  targetId: Type.Optional(Type.String({ description: "Target tab ID for select_tab or close_tab" }))
});

function readEffectiveBrowserSettings(desktopSettingsPath?: string): {
  browser: Record<string, unknown>;
  proxy: { mode: string; proxyUrl: string; noProxy: string };
} {
  const envJson = process.env.EQUAXIS_DESKTOP_BROWSER_CONFIG?.trim();
  if (envJson) {
    try {
      const parsed = JSON.parse(envJson) as {
        browser?: Record<string, unknown>;
        proxy?: { mode?: string; proxyUrl?: string; noProxy?: string };
      };
      return {
        browser: parsed.browser && typeof parsed.browser === "object" ? parsed.browser : {},
        proxy: {
          mode: parsed.proxy?.mode ?? "system",
          proxyUrl: parsed.proxy?.proxyUrl ?? "",
          noProxy: parsed.proxy?.noProxy ?? ""
        }
      };
    } catch {
      // catch-ok: 环境变量 JSON 解析失败时回退读取桌面端配置文件
    }
  }

  const filePath =
    desktopSettingsPath ?? path.join(os.homedir(), ".equaxis", "desktop-settings.json");
  try {
    if (fs.existsSync(filePath)) {
      const doc = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
        browser?: Record<string, unknown>;
        system?: { proxyMode?: string; proxyUrl?: string; proxyBypassRules?: string };
      };
      const noProxy = String(doc.system?.proxyBypassRules ?? "")
        .split(/[;\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .join(",");
      return {
        browser: doc.browser && typeof doc.browser === "object" ? doc.browser : {},
        proxy: {
          mode: doc.system?.proxyMode ?? "system",
          proxyUrl: doc.system?.proxyUrl ?? "",
          noProxy
        }
      };
    }
  } catch {
    // catch-ok: 桌面配置文件不存在或格式损坏时安全回退默认浏览器配置
  }

  return {
    browser: {},
    proxy: { mode: "system", proxyUrl: "", noProxy: "" }
  };
}

export default function browserExtension(
  pi: ExtensionAPI,
  options: BrowserExtensionOptions = {}
): void {
  const loadRuntime =
    options.loadBrowserRuntime ?? (() => import("../../src/browser-runtime.mjs"));
  const loadPreviewInspect =
    options.loadPreviewInspect ?? (() => import("../../src/preview-inspect.mjs"));

  const browserService = createLazyService({
    name: "browser",
    owner: pi,
    load: async () => {
      const mod = await loadRuntime();
      const cfg = readEffectiveBrowserSettings(options.desktopSettingsPath);
      const controller = new mod.BrowserController({
        browserConfig: cfg.browser,
        proxyConfig: cfg.proxy
      });
      return { mod, controller };
    },
    dispose: async (instance) => {
      await instance.controller.dispose();
    }
  });

  pi.registerTool({
    name: "browser_action",
    label: "Browser Control",
    defaultActive: false,
    description:
      "Operate the Equaxis managed Chromium or local Chrome/Edge CDP browser for interactive or JS-rendered pages: navigate pages, inspect DOM text & interactive elements, click/fill/press/scroll, capture PNG screenshots, and inspect console/network diagnostics (prefer snapshot, console, or inspect_preview over evaluate when standard actions suffice).",
    parameters: BROWSER_ACTION_PARAMS,
    async execute(_toolCallId, params, _signal, onUpdate) {
      onUpdate?.({
        content: [{ type: "text", text: `Browser action: ${params.action}` }],
        details: undefined
      });

      const init = await browserService.tryEnsure();
      if (!init.ok) {
        return {
          content: [
            {
              type: "text",
              text: `Browser runtime unavailable (${init.status}): ${init.reason}`
            }
          ],
          details: {
            ok: false,
            degraded: true,
            service: browserService.name,
            status: init.status,
            reason: init.reason
          }
        };
      }

      const { controller } = init.value;
      const cfg = readEffectiveBrowserSettings(options.desktopSettingsPath);
      controller.configure(cfg.browser, cfg.proxy);

      if (controller.config.mode === "disabled" && params.action !== "status") {
        return {
          content: [
            {
              type: "text",
              text: "Browser tool is disabled in Equaxis Desktop Settings -> Browser."
            }
          ],
          details: { ok: false, disabled: true }
        };
      }

      let result: unknown;
      switch (params.action) {
        case "status":
          result = {
            ...controller.getStatus(),
            detectedBrowsers: controller.detectBrowsers()
          };
          break;
        case "launch":
          result = await controller.launch();
          break;
        case "navigate":
          result = await controller.navigate(params.url ?? "");
          break;
        case "back":
          result = await controller.back();
          break;
        case "forward":
          result = await controller.forward();
          break;
        case "reload":
          result = await controller.reload();
          break;
        case "wait_for":
          result = await controller.waitFor({ selector: params.selector, text: params.text, timeoutMs: params.timeoutMs });
          break;
        case "snapshot":
          result = await controller.snapshot({
            maxChars: params.maxChars, includeCollapsibles: params.includeCollapsibles,
            expandCollapsibles: params.expandCollapsibles, restoreCollapsed: params.restoreCollapsed
          });
          break;
        case "click":
          result = await controller.click(params.selector ?? "");
          break;
        case "fill":
          result = await controller.fill(params.selector ?? "", params.value ?? "");
          break;
        case "select_option":
          result = await controller.selectOption(params.selector ?? "", params.value ?? "");
          break;
        case "press":
          result = await controller.press(params.key ?? "Enter");
          break;
        case "scroll":
          result = await controller.scroll({ deltaY: params.deltaY });
          break;
        case "screenshot": {
          const shot = await controller.screenshot({ fullPage: params.fullPage });
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    ok: shot.ok,
                    url: shot.url,
                    title: shot.title,
                    capturedAt: shot.capturedAt
                  },
                  null,
                  2
                )
              },
              {
                type: "image",
                data: shot.dataBase64,
                mimeType: "image/png"
              }
            ],
            details: {
              ok: true,
              url: shot.url,
              title: shot.title,
              capturedAt: shot.capturedAt
            }
          };
        }
        case "console":
          result = { logs: controller.getConsoleLogs({ limit: params.limit }) };
          break;
        case "network":
          result = { requests: controller.getNetworkRequests({ limit: params.limit }) };
          break;
        case "evaluate":
          result = await controller.evaluate(params.expression ?? "");
          break;
        case "tabs":
          result = { tabs: await controller.listTabs() };
          break;
        case "select_tab":
          result = await controller.selectTab(params.targetId ?? "");
          break;
        case "close_tab":
          result = await controller.closeTab(params.targetId ?? "");
          break;
        case "close":
          result = await controller.stop();
          break;
        case "inspect_preview": {
          // 按需动态加载预览诊断模块，保证扩展注册阶段保持零重导入
          const { inspectPreviewPage } = await loadPreviewInspect();
          const inspection = await inspectPreviewPage(controller, {
            url: params.url ?? "",
            includeScreenshot: Boolean(params.includeScreenshot),
            includeCollapsibles: params.includeCollapsibles,
            expandCollapsibles: params.expandCollapsibles,
            restoreCollapsed: params.restoreCollapsed,
            maxChars: params.maxChars,
            consoleLimit: params.limit,
            networkLimit: params.limit,
            fullPage: Boolean(params.fullPage)
          });
          const { screenshotBase64, ...details } = inspection;
          const content: Array<
            | { type: "text"; text: string }
            | { type: "image"; data: string; mimeType: string }
          > = [{ type: "text", text: inspection.summary.slice(0, 24000) }];
          if (screenshotBase64) {
            content.push({
              type: "image",
              data: screenshotBase64,
              mimeType: "image/png"
            });
          }
          return {
            content,
            details: {
              ...details,
              hasScreenshot: Boolean(screenshotBase64)
            }
          };
        }
        default:
          throw new Error(`Unsupported browser action: ${String(params.action)}`);
      }

      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2).slice(0, 24000) }],
        details: result
      };
    }
  });

  pi.registerCommand("browser", {
    description: "Inspect or control Equaxis browser runtime: /browser status | open <url> | stop",
    handler: async (rawArgs, ctx) => {
      const args = rawArgs.trim();
      const [sub, ...rest] = args.split(/\s+/);
      const init = await browserService.tryEnsure();
      if (!init.ok) {
        ctx.ui.notify(`Browser unavailable (${init.status}): ${init.reason}`, "warning");
        return;
      }
      const { controller } = init.value;
      controller.configure(
        readEffectiveBrowserSettings(options.desktopSettingsPath).browser,
        readEffectiveBrowserSettings(options.desktopSettingsPath).proxy
      );
      try {
        if (!sub || sub === "status") {
          ctx.ui.notify(JSON.stringify(controller.getStatus(), null, 2), "info");
        } else if (sub === "open" && rest[0]) {
          const nav = await controller.navigate(rest[0]);
          ctx.ui.notify(`Navigated to ${nav.url} (${nav.title})`, "info");
        } else if (sub === "stop") {
          await controller.stop();
          ctx.ui.notify("Browser runtime stopped.", "info");
        } else {
          ctx.ui.notify("Usage: /browser status | /browser open <url> | /browser stop", "warning");
        }
      } catch (err) {
        ctx.ui.notify(`Browser command failed: ${err instanceof Error ? err.message : String(err)}`, "error");
      }
    }
  });

  pi.on("session_shutdown", async () => {
    await browserService.dispose();
  });
}
