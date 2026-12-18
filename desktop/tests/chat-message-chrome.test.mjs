import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const ssrCacheDir = fs.mkdtempSync(
  path.join(cacheBaseDir, `equaxis-chat-chrome-${process.pid}-`)
);

after(() => {
  try {
    fs.rmSync(ssrCacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // 清理临时缓存失败不影响测试结果
  }
});

let bundlePromise = null;
async function loadBundle() {
  if (!bundlePromise) {
    bundlePromise = (async () => {
      const outfile = path.join(ssrCacheDir, "chat-chrome-bundle.mjs");
      const zustandWrapperPlugin = {
        name: "zustand-ssr-live-state",
        setup(buildApi) {
          buildApi.onResolve({ filter: /^zustand$/ }, (args) => {
            if (args.namespace === "zustand-wrapper") {
              return { path: "zustand", external: true };
            }
            return { path: "zustand", namespace: "zustand-wrapper" };
          });
          buildApi.onLoad({ filter: /.*/, namespace: "zustand-wrapper" }, () => ({
            contents: `
              import { create as realCreate } from "zustand";
              export * from "zustand";
              export const create = (fn) => {
                if (typeof fn !== "function") {
                  return (inner) => create(inner);
                }
                return realCreate((set, get, api) => {
                  api.getInitialState = () => api.getState();
                  return fn(set, get, api);
                });
              };
            `,
            loader: "js"
          }));
        }
      };

      const res = await build({
        stdin: {
          contents: [
            'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
            'export { formatReadableModelLabel } from "./src/renderer/lib/model-identity.ts";',
            'export { groupMessagesIntoTurnItems, getDisplayItemModelLabel, findPreviousAssistantModelLabel, isCompactInlineThinkingTurn } from "./src/renderer/lib/chat-turn-groups.ts";',
            'export { AssistantMessageActionBar, UserMessageActionBar } from "./src/renderer/components/chat/ChatMessageActionBar.tsx";',
            'export { MessageRow } from "./src/renderer/components/ChatThreadPane.tsx";',
            'export { ChatMessageItem } from "./src/renderer/components/ChatModeView.tsx";',
            'export { CommandPalette } from "./src/renderer/components/CommandPalette.tsx";',
            'export { GlobalTooltipLayer, computeTooltipPosition, parseTooltipContent } from "./src/renderer/components/ui/GlobalTooltipLayer.tsx";',
            'export { getXtermTheme } from "./src/renderer/lib/terminal-helpers.ts";',
            'export { BRAND_THEME_META } from "./src/renderer/lib/spring.ts";'
          ].join("\n"),
          resolveDir: desktopRoot,
          loader: "ts"
        },
        outfile,
        bundle: true,
        splitting: false,
        platform: "browser",
        format: "esm",
        target: "es2022",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        alias: getProtocolEsbuildAlias(repoRoot),
        external: [
          "react",
          "react/*",
          "react-dom",
          "react-dom/*",
          "lucide-react",
          "zustand",
          "zustand/*",
          "react-markdown",
          "remark-gfm",
          "shiki",
          "@tanstack/react-virtual"
        ],
        loader: { ".css": "empty" },
        plugins: [zustandWrapperPlugin],
        logLevel: "silent"
      });
      assert.equal(res.errors.length, 0);
      return await import(pathToFileURL(outfile).href);
    })();
  }
  return bundlePromise;
}

const noop = () => {};

test("formatReadableModelLabel 与相邻模型/轻思考回合判定函数", async () => {
  const {
    formatReadableModelLabel,
    groupMessagesIntoTurnItems,
    getDisplayItemModelLabel,
    findPreviousAssistantModelLabel,
    isCompactInlineThinkingTurn
  } = await loadBundle();

  const catalog = [
    {
      provider: "magpie",
      id: "auto/deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash · routing group"
    },
    { provider: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4" }
  ];

  assert.equal(
    formatReadableModelLabel("magpie/auto/deepseek-v4.1-flash", catalog),
    "DeepSeek V4.1 Flash"
  );
  assert.equal(
    formatReadableModelLabel("magpie/auto/glm-5.3-flash", catalog),
    "glm-5.3-flash"
  );
  assert.equal(formatReadableModelLabel("openai/gpt-5", catalog), "gpt-5");
  assert.equal(formatReadableModelLabel("plain-model", catalog), "plain-model");
  assert.equal(formatReadableModelLabel("", catalog), "");
  assert.equal(formatReadableModelLabel(undefined, catalog), "");

  const items = groupMessagesIntoTurnItems([
    { id: "u1", role: "user", text: "hi", timestamp: 1_000 },
    {
      id: "a1",
      role: "assistant",
      text: "hello",
      thinking: "先礼貌打招呼。",
      modelLabel: "magpie/auto/deepseek-v4.1-flash",
      timestamp: 2_000
    },
    { id: "s1", role: "system", text: "notice", timestamp: 2_500 },
    { id: "u2", role: "user", text: "next", timestamp: 3_000 },
    {
      id: "a2",
      role: "assistant",
      text: "same model",
      modelLabel: "magpie/auto/deepseek-v4.1-flash",
      timestamp: 4_000
    },
    {
      id: "u3",
      role: "user",
      text: "run tool",
      timestamp: 5_000
    },
    {
      id: "a3",
      role: "assistant",
      thinking: "读文件",
      tools: [{ id: "t1", name: "read", status: "done", durationMs: 20 }],
      modelLabel: "anthropic/claude-sonnet-4",
      timestamp: 6_000
    },
    {
      id: "a4",
      role: "assistant",
      text: "done",
      modelLabel: "anthropic/claude-sonnet-4",
      timestamp: 7_000
    }
  ]);

  assert.equal(getDisplayItemModelLabel(items[0]), undefined);
  assert.equal(getDisplayItemModelLabel(items[1]), "magpie/auto/deepseek-v4.1-flash");
  assert.equal(findPreviousAssistantModelLabel(items, 1), undefined);
  assert.equal(findPreviousAssistantModelLabel(items, 4), "magpie/auto/deepseek-v4.1-flash");

  assert.equal(items[1].kind, "assistant_turn");
  assert.equal(isCompactInlineThinkingTurn(items[1].group), true);
  assert.equal(isCompactInlineThinkingTurn(items[1].group, { verbosity: "verbose" }), false);
  assert.equal(isCompactInlineThinkingTurn(items[1].group, { defaultView: "thinking" }), false);
  assert.equal(isCompactInlineThinkingTurn(items[1].group, { hasProcessFindHit: true }), false);

  const toolTurn = items.find((it) => it.kind === "assistant_turn" && it.group.toolCount > 0);
  assert.ok(toolTurn);
  assert.equal(isCompactInlineThinkingTurn(toolTurn.group), false);
});

test("MessageRow 与 ChatMessageItem：头部去重、可读短名、轻思考内联与底栏降噪", async () => {
  const {
    useDesktopStore,
    groupMessagesIntoTurnItems,
    MessageRow,
    ChatMessageItem,
    AssistantMessageActionBar,
    UserMessageActionBar
  } = await loadBundle();

  const prevState = useDesktopStore.getState();
  useDesktopStore.setState({
    locale: "zh",
    models: [
      {
        provider: "magpie",
        id: "auto/deepseek-v4.1-flash",
        name: "DeepSeek V4.1 Flash · routing group"
      }
    ]
  });

  try {
    const now = new Date();
    const msgTs = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 5, 42).getTime();
    const items = groupMessagesIntoTurnItems([
      {
        id: "a-light",
        role: "assistant",
        text: "小e 才不呆啦～",
        thinking: "简短思考怎么回应。",
        modelLabel: "magpie/auto/deepseek-v4.1-flash",
        timestamp: msgTs,
        usage: {
          inputTokens: 1200,
          outputTokens: 200,
          cacheReadTokens: 4500,
          cacheWriteTokens: 0,
          totalTokens: 5900,
          costUsd: 0.002427
        }
      }
    ]);
    const lightGroup = items[0].group;

    const threadHtml = renderToStaticMarkup(
      React.createElement(MessageRow, {
        message: lightGroup.lastMessage,
        turnGroup: lightGroup,
        verbosity: "normal",
        widthClass: "max-w-3xl",
        defaultView: "normal",
        userAvatar: "",
        sameModelAsPrevious: false,
        isLatest: false,
        onExecuteAuto: noop,
        onExecuteStep: noop,
        onExecuteSwarm: noop,
        onRefinePlan: noop,
        onFork: noop,
        onTogglePin: noop
      })
    );

    const chatHtml = renderToStaticMarkup(
      React.createElement(ChatMessageItem, {
        message: lightGroup.lastMessage,
        turnGroup: lightGroup,
        locale: "zh",
        widthClass: "max-w-3xl",
        defaultView: "normal",
        verbosity: "normal",
        userAvatar: "",
        sameModelAsPrevious: true,
        isLatest: true,
        onExecuteAuto: noop,
        onExecuteStep: noop,
        onRefinePlan: noop,
        onFork: noop,
        onTogglePin: noop
      })
    );

    for (const html of [threadHtml, chatHtml]) {
      // 模型名、路由、token、缓存、费用与时间统一收拢到底栏信息图标提示中，使用原生按钮支持 Tab 聚焦与 GlobalTooltipLayer 浮层
      const infoHtml =
        html.match(
          /<button[^>]*data-testid="assistant-msg-meta-info"[^>]*>[\s\S]*?<\/button>/
        )?.[0] ?? "";
      assert.ok(infoHtml.includes('type="button"'));
      assert.ok(infoHtml.includes("title="));
      assert.ok(infoHtml.includes("aria-label="));
      assert.ok(infoHtml.includes("focus-visible:ring-1"));
      assert.ok(infoHtml.includes("focus-visible:ring-[var(--border-focus)]"));
      assert.ok(infoHtml.includes("DeepSeek V4.1 Flash"));
      assert.ok(infoHtml.includes("magpie/auto/deepseek-v4.1-flash"));
      assert.ok(infoHtml.includes("5.9k tok"));
      assert.ok(infoHtml.includes("cache_read 4,500 (79%)"));
      assert.ok(infoHtml.includes("$0.002427"));
      assert.ok(html.includes('data-testid="assistant-reply-collapse-btn"'));
      // 头部不再重复渲染复制按钮（仅保留底部 assistant-msg-copy-btn）
      assert.equal(html.split('data-testid="assistant-msg-copy-btn"').length - 1, 1);
      assert.equal(html.includes(">复制<"), false);
      // 轻思考折叠开关内联进头部，不渲染独立 assistant-work-fold 容器，保留右向箭头
      assert.ok(html.includes('data-testid="assistant-work-fold-toggle"'));
      assert.equal(html.includes('data-testid="assistant-work-fold"'), false);
      const toggleHtml =
        html.match(/data-testid="assistant-work-fold-toggle"[\s\S]*?<\/button>/)?.[0] ?? "";
      assert.ok(toggleHtml.includes("-rotate-90"));
      assert.ok(toggleHtml.includes("思考过程"));
    }

    // 底栏可见度：历史 opacity-0，最新 opacity-85，pinned opacity-100
    const historyBar =
      threadHtml.match(/<div[^>]*data-testid="assistant-message-action-bar"[^>]*>/)?.[0] ?? "";
    const latestBar =
      chatHtml.match(/<div[^>]*data-testid="assistant-message-action-bar"[^>]*>/)?.[0] ?? "";
    assert.ok(historyBar.includes("opacity-0"));
    assert.ok(latestBar.includes("opacity-85"));

    const pinnedBarHtml = renderToStaticMarkup(
      React.createElement(AssistantMessageActionBar, {
        timestamp: Date.now() - 120_000,
        copyText: "pinned reply",
        locale: "zh",
        pinned: true,
        isLatest: false,
        onTogglePin: noop
      })
    );
    assert.ok(pinnedBarHtml.includes("opacity-100"));
    assert.equal(pinnedBarHtml.includes("分钟前"), false, "底栏不应再重复展示相对时间");

    // 用户消息底栏：时间保持 --text-muted 常态清晰可见（无低透明度压暗），操作图标组默认隐藏等待 hover
    const userBarHtml = renderToStaticMarkup(
      React.createElement(UserMessageActionBar, {
        timestamp: msgTs,
        copyText: "你好",
        locale: "zh",
        onEdit: noop
      })
    );
    assert.ok(userBarHtml.includes("text-[var(--text-muted)]"));
    assert.equal(userBarHtml.includes("opacity-45"), false);
    assert.ok(userBarHtml.includes("opacity-0 group-hover/user:opacity-100"));

    // 单条无思考助手消息（MessageRow 与 ChatMessageItem 均共享同一头部，无重复复制按钮）
    const singleMsg = {
      id: "a-plain",
      role: "assistant",
      text: "收到！",
      modelLabel: "magpie/auto/deepseek-v4.1-flash",
      timestamp: msgTs
    };
    const singleThreadHtml = renderToStaticMarkup(
      React.createElement(MessageRow, {
        message: singleMsg,
        verbosity: "normal",
        widthClass: "max-w-3xl",
        defaultView: "normal",
        userAvatar: "",
        sameModelAsPrevious: true,
        isLatest: true,
        onExecuteAuto: noop,
        onExecuteStep: noop,
        onExecuteSwarm: noop,
        onRefinePlan: noop
      })
    );
    const singleChatHtml = renderToStaticMarkup(
      React.createElement(ChatMessageItem, {
        message: singleMsg,
        locale: "zh",
        widthClass: "max-w-3xl",
        defaultView: "normal",
        verbosity: "normal",
        userAvatar: "",
        sameModelAsPrevious: false,
        isLatest: false,
        onExecuteAuto: noop,
        onExecuteStep: noop,
        onRefinePlan: noop
      })
    );
    for (const html of [singleThreadHtml, singleChatHtml]) {
      const infoHtml =
        html.match(
          /<button[^>]*data-testid="assistant-msg-meta-info"[^>]*>[\s\S]*?<\/button>/
        )?.[0] ?? "";
      assert.ok(infoHtml.includes('type="button"'));
      assert.ok(infoHtml.includes("DeepSeek V4.1 Flash"));
      assert.equal(html.includes(">复制<"), false);
    }

    // 搜索命中轻思考正文时应自动退出内联态并展开完整工作面板
    const searchHitHtml = renderToStaticMarkup(
      React.createElement(MessageRow, {
        message: lightGroup.lastMessage,
        turnGroup: lightGroup,
        verbosity: "normal",
        widthClass: "max-w-3xl",
        defaultView: "normal",
        userAvatar: "",
        highlightQuery: "简短思考",
        isActiveFindMatch: true,
        activeHitMessageId: `${lightGroup.lastMessage.id}__thinking`,
        activeFindSection: "thinking",
        onExecuteAuto: noop,
        onExecuteStep: noop,
        onExecuteSwarm: noop,
        onRefinePlan: noop
      })
    );
    assert.ok(searchHitHtml.includes('data-testid="assistant-work-fold"'));
    assert.ok(searchHitHtml.includes('data-testid="assistant-work-fold-body"'));
  } finally {
    useDesktopStore.setState({ locale: prevState.locale, models: prevState.models });
  }
});

test("GlobalTooltipLayer：自动翻转防溢出定位、遥测分段与 SSR 安全渲染", async () => {
  const { GlobalTooltipLayer, computeTooltipPosition, parseTooltipContent } = await loadBundle();

  // 默认优先放在目标正上方水平居中
  const topPos = computeTooltipPosition(
    { left: 400, top: 200, right: 440, bottom: 224, width: 40, height: 24 },
    { width: 120, height: 28 },
    { width: 1000, height: 600 }
  );
  assert.equal(topPos.placement, "top");
  assert.equal(topPos.left, 360);
  assert.equal(topPos.top, 164);

  // 紧贴视口顶部与右边缘时自动翻至下方并钳制 left
  const flipped = computeTooltipPosition(
    { left: 960, top: 6, right: 992, bottom: 30, width: 32, height: 24 },
    { width: 200, height: 28 },
    { width: 1000, height: 600 }
  );
  assert.equal(flipped.placement, "bottom");
  assert.equal(flipped.top, 38);
  assert.equal(flipped.left, 790);

  // 短句保持 lines，长遥测串按 " · " 拆分为不可断裂 chips
  assert.deepEqual(parseTooltipContent("复制回复"), { kind: "lines", lines: ["复制回复"] });
  assert.deepEqual(parseTooltipContent("第一行\r\n第二行"), {
    kind: "lines",
    lines: ["第一行", "第二行"]
  });
  assert.deepEqual(
    parseTooltipContent("in 1,200 · out 200 · cache_read 4,500 (79%) · 估算费用 $0.002427"),
    {
      kind: "chips",
      items: ["in 1,200", "out 200", "cache_read 4,500 (79%)", "估算费用 $0.002427"]
    }
  );

  // SSR 下无 DOM 时安全返回空字符串
  assert.equal(renderToStaticMarkup(React.createElement(GlobalTooltipLayer)), "");
});

test("三主题双标色板在 globals.css / xterm / BRAND_THEME_META 间保持同步", async () => {
  const { getXtermTheme, BRAND_THEME_META } = await loadBundle();
  const css = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/styles/globals.css"),
    "utf8"
  );

  for (const id of ["obsidian", "celadon", "atelier"]) {
    const xterm = getXtermTheme(id);
    const meta = BRAND_THEME_META[id];
    assert.equal(xterm.background.toLowerCase(), meta.bgHex.toLowerCase());
    assert.equal(xterm.cursor.toLowerCase(), meta.accentHex.toLowerCase());
    assert.ok(css.toLowerCase().includes(meta.bgHex.toLowerCase()), `${id} bgHex 缺失于 globals.css`);
    assert.ok(
      css.toLowerCase().includes(meta.accentHex.toLowerCase()),
      `${id} accentHex 缺失于 globals.css`
    );
  }
  assert.equal(css.includes("rgba(56, 139, 253"), false, "暗色选区不应硬编码旧 GitHub 蓝");
  assert.ok(
    css.includes("color-mix(in srgb, var(--accent-primary) 24%, transparent)"),
    "选区应派生自 --accent-primary"
  );
  // 宣纸主题主色与报错红不应再使用同一色值
  assert.notEqual(BRAND_THEME_META.atelier.accentHex, BRAND_THEME_META.atelier.signalHex);
  // 三套主题均声明独立的用户消息气泡背景与描边令牌
  assert.equal((css.match(/--bg-user-bubble:/g) ?? []).length, 3);
  assert.equal((css.match(/--border-user-bubble:/g) ?? []).length, 3);
});

test("CommandPalette：语义 EqIcon 映射且仅选中项高亮", async () => {
  const { CommandPalette, useDesktopStore } = await loadBundle();
  const prevState = useDesktopStore.getState();
  useDesktopStore.setState({ commandPaletteOpen: true, locale: "zh", cwd: "" });

  try {
    const html = renderToStaticMarkup(React.createElement(CommandPalette));
    const cmdButtons = [
      ...html.matchAll(
        /<button type="button" class="flex w-full items-center justify-between[^>]*>([\s\S]*?)<\/button>/g
      )
    ].map((m) => m[0]);
    assert.equal(cmdButtons.length, 6, "默认空查询应展示前 6 条快捷命令");

    const svgs = cmdButtons.map((btn) => btn.match(/<svg[\s\S]*?<\/svg>/)?.[0] ?? "");
    for (const [idx, svg] of svgs.entries()) {
      assert.ok(svg.length > 0, `第 ${idx + 1} 条命令应渲染 SVG 图标`);
      if (idx === 0) {
        assert.ok(svg.includes("color:var(--accent-primary)"), "默认首条选中命令应使用强调色");
        assert.equal(svg.includes("text-[var(--text-muted)]"), false, "选中项不应保留 muted 类");
      } else {
        assert.equal(
          svg.includes("color:var(--accent-primary)"),
          false,
          `第 ${idx + 1} 条未选中命令不应高亮`
        );
        assert.ok(svg.includes("text-[var(--text-muted)]"), `第 ${idx + 1} 条未选中命令应为中性 muted`);
      }
    }

    // 前 6 条命令图标（chat/history/code/sandbox/diff/files）的几何内容各不相同
    const bodies = new Set(svgs.map((s) => s.replace(/^<svg[^>]*>|<\/svg>$/g, "")));
    assert.equal(bodies.size, 6, "前 6 条快捷命令应使用 6 个互异的语义图标");
    assert.equal(html.includes("lucide-command"), false, "不应再渲染统一 lucide Command 图标");
  } finally {
    useDesktopStore.setState({
      commandPaletteOpen: prevState.commandPaletteOpen,
      locale: prevState.locale,
      cwd: prevState.cwd
    });
  }

  const src = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/CommandPalette.tsx"),
    "utf8"
  );
  assert.equal(/\bCommand\b/.test(src.split("\n")[1] ?? ""), false, "应移除未使用的 Command import");
  assert.ok(src.includes("icon: EquaxisIconName;"));
  assert.match(
    src,
    /<FileCode2[\s\S]*?selected \? "text-\[var\(--accent-primary\)\]" : "text-\[var\(--text-muted\)\]"/
  );
  assert.match(
    src,
    /data-testid="palette-session-hit"[\s\S]*?<EqIcon[\s\S]*?name="chat"[\s\S]*?active=\{selected\}[\s\S]*?selected \? "h-3\.5 w-3\.5 shrink-0" : "h-3\.5 w-3\.5 shrink-0 text-\[var\(--text-muted\)\]"/
  );
  const idCount = (src.match(/\bid:\s*"[a-z-]+",/g) ?? []).length;
  const iconCount = (src.match(/\bicon:\s*"[a-z-]+"(?:\s+as const)?,/g) ?? []).length;
  assert.equal(iconCount, idCount, "每条 PaletteCommand 都应声明语义 icon");
  assert.ok(src.split("\n").length < 800, "CommandPalette.tsx 应远低于 800 行");
});
