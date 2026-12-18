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
            'export { CommandPalette, resolvePaletteFileIconKind } from "./src/renderer/components/CommandPalette.tsx";',
            'export { ChatFindBar } from "./src/renderer/components/chat/ChatFindBar.tsx";',
            'export { TerminalSearchBar } from "./src/renderer/components/terminal/TerminalSearchBar.tsx";',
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
      assert.ok(infoHtml.includes('data-tooltip-trigger="click"'));
      assert.ok(infoHtml.includes("cursor-pointer"));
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
  // 三套主题均声明 --status-danger-ink，且渲染层禁止实心危险色底混用固定 text-white
  assert.equal((css.match(/--status-danger-ink:/g) ?? []).length, 3);
  const dangerWhiteHits = [];
  const walkRenderer = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkRenderer(full);
      else if (/\.(tsx|ts|css)$/.test(ent.name)) {
        const text = fs.readFileSync(full, "utf8");
        if (/(?:status|accent)-danger\)\][^\n]*text-white|text-white[^\n]*(?:status|accent)-danger\)\]/.test(text)) {
          dangerWhiteHits.push(path.relative(desktopRoot, full));
        }
      }
    }
  };
  walkRenderer(path.join(desktopRoot, "src/renderer"));
  assert.deepEqual(dangerWhiteHits, [], "实心危险色背景应使用 --status-danger-ink 以保证暗色主题对比度");
});

test("CommandPalette：语义 EqIcon 映射且仅选中项高亮", async () => {
  const { CommandPalette, resolvePaletteFileIconKind, useDesktopStore } = await loadBundle();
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
  assert.match(src, /renderPaletteFileIcon\(m\.relPath, selected\)/);
  assert.equal(resolvePaletteFileIconKind("src/App.tsx"), "file-code");
  assert.equal(resolvePaletteFileIconKind("crates/main.rs"), "file-code");
  assert.equal(resolvePaletteFileIconKind("cmd/server.go"), "file-code");
  assert.equal(resolvePaletteFileIconKind("db/schema.sql"), "file-code");
  assert.equal(resolvePaletteFileIconKind("src/README.ts"), "file-code");
  assert.equal(resolvePaletteFileIconKind("src/license.js"), "file-code");
  assert.equal(resolvePaletteFileIconKind("README"), "file-text");
  assert.equal(resolvePaletteFileIconKind("LICENSE"), "file-text");
  assert.equal(resolvePaletteFileIconKind("README.md"), "file-text");
  assert.equal(resolvePaletteFileIconKind("notes.txt"), "file-text");
  assert.equal(resolvePaletteFileIconKind("assets/logo.png"), "image");
  assert.equal(resolvePaletteFileIconKind("icons/mark.svg"), "image");
  assert.equal(resolvePaletteFileIconKind("state.sqlite"), "file");
  assert.equal(resolvePaletteFileIconKind("data.db"), "file");
  assert.equal(resolvePaletteFileIconKind("bun.lockb"), "file");
  assert.equal(resolvePaletteFileIconKind("package-lock.json"), "file");
  assert.equal(resolvePaletteFileIconKind("dump/data.bin"), "file");
  assert.match(
    src,
    /data-testid="palette-session-hit"[\s\S]*?<EqIcon[\s\S]*?name="chat"[\s\S]*?active=\{selected\}[\s\S]*?selected \? "h-3\.5 w-3\.5 shrink-0" : "h-3\.5 w-3\.5 shrink-0 text-\[var\(--text-muted\)\]"/
  );
  const idCount = (src.match(/\bid:\s*"[a-z-]+",/g) ?? []).length;
  const iconCount = (src.match(/\bicon:\s*"[a-z-]+"(?:\s+as const)?,/g) ?? []).length;
  assert.equal(iconCount, idCount, "每条 PaletteCommand 都应声明语义 icon");
  assert.ok(src.split("\n").length < 800, "CommandPalette.tsx 应远低于 800 行");
});

function findReactNode(node, pred) {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findReactNode(item, pred);
      if (hit) return hit;
    }
    return null;
  }
  if (pred(node)) return node;
  if (node.children) {
    const hit = findReactNode(node.children, pred);
    if (hit) return hit;
  }
  if (node.props && "children" in node.props) return findReactNode(node.props.children, pred);
  return null;
}

function collectText(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object") return "";
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (node.children) return collectText(node.children);
  if (node.props && "children" in node.props) return collectText(node.props.children);
  return "";
}

function mountHookComponent(Component, { onRender } = {}) {
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  assert.ok(internals, "需要 React 19 client internals 以驱动 hook 挂载");
  const hooks = [];
  let hookIdx = 0;
  let dirty = false;
  const pendingEffects = [];
  let lastTree = null;
  let lastProps = {};
  const depsChanged = (a, b) => !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));
  const dispatcher = {
    useState(init) {
      const i = hookIdx++;
      if (!(i in hooks)) hooks[i] = typeof init === "function" ? init() : init;
      return [hooks[i], (updater) => {
        const next = typeof updater === "function" ? updater(hooks[i]) : updater;
        if (!Object.is(next, hooks[i])) {
          hooks[i] = next;
          dirty = true;
        }
      }];
    },
    useRef(init) {
      const i = hookIdx++;
      if (!(i in hooks)) hooks[i] = { current: init };
      return hooks[i];
    },
    useMemo(fn, deps) {
      const i = hookIdx++;
      const prev = hooks[i];
      if (!prev || depsChanged(prev.deps, deps)) hooks[i] = { deps, val: fn() };
      return hooks[i].val;
    },
    useCallback(fn, deps) { return this.useMemo(() => fn, deps); },
    useEffect(cb, deps) {
      const i = hookIdx++;
      const prev = hooks[i];
      if (!prev || depsChanged(prev.deps, deps)) {
        hooks[i] = { deps, cleanup: prev?.cleanup };
        pendingEffects.push({ index: i, cb, deps });
      }
    },
    useLayoutEffect(cb, deps) { this.useEffect(cb, deps); },
    useSyncExternalStore(_sub, getSnap) { return getSnap(); },
    useDebugValue() {}
  };
  const settle = (nextProps = lastProps) => {
    lastProps = nextProps;
    const prevH = internals.H;
    internals.H = dispatcher;
    try {
      let guard = 0;
      do {
        dirty = false;
        hookIdx = 0;
        lastTree = Component(lastProps);
        onRender?.(lastTree);
        for (const fx of pendingEffects.splice(0)) {
          if (typeof hooks[fx.index]?.cleanup === "function") hooks[fx.index].cleanup();
          hooks[fx.index] = { deps: fx.deps, cleanup: fx.cb() };
        }
        guard += 1;
      } while (dirty && guard < 10);
    } finally {
      internals.H = prevH;
    }
    return lastTree;
  };
  const unmount = () => {
    for (const h of hooks) {
      if (typeof h?.cleanup === "function") h.cleanup();
    }
  };
  return { settle, unmount, getTree: () => lastTree };
}

test("TerminalSearchBar：无匹配与空查询禁用上下导航且不误触发 Enter/Shift+Enter", async () => {
  const { TerminalSearchBar, ChatFindBar } = await loadBundle();
  const baseRef = { current: null };

  const extractBtn = (html, testId) =>
    html.match(new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>[\\s\\S]*?<\\/button>`))?.[0] ?? "";

  // 1) 空查询禁用上一条/下一条
  const emptyHtml = renderToStaticMarkup(
    React.createElement(TerminalSearchBar, {
      open: true,
      query: "",
      caseSensitive: false,
      resultIndex: -1,
      resultCount: 0,
      inputRef: baseRef,
      locale: "zh",
      onQueryChange: noop,
      onToggleCaseSensitive: noop,
      onPrev: noop,
      onNext: noop,
      onClose: noop
    })
  );
  assert.match(extractBtn(emptyHtml, "terminal-search-prev-btn"), /\bdisabled=""/);
  assert.match(extractBtn(emptyHtml, "terminal-search-next-btn"), /\bdisabled=""/);

  // 2) 有查询但 resultCount === 0 时显示无匹配且与 ChatFindBar 一致禁用上下按钮
  const noMatchHtml = renderToStaticMarkup(
    React.createElement(TerminalSearchBar, {
      open: true,
      query: "missing-token",
      caseSensitive: false,
      resultIndex: -1,
      resultCount: 0,
      inputRef: baseRef,
      locale: "zh",
      onQueryChange: noop,
      onToggleCaseSensitive: noop,
      onPrev: noop,
      onNext: noop,
      onClose: noop
    })
  );
  const chatNoMatchHtml = renderToStaticMarkup(
    React.createElement(ChatFindBar, {
      open: true,
      query: "missing-token",
      currentIndex: 0,
      totalHits: 0,
      locale: "zh",
      onQueryChange: noop,
      onPrev: noop,
      onNext: noop,
      onClose: noop
    })
  );
  assert.ok(noMatchHtml.includes("无匹配"));
  assert.match(extractBtn(noMatchHtml, "terminal-search-prev-btn"), /\bdisabled=""/);
  assert.match(extractBtn(noMatchHtml, "terminal-search-next-btn"), /\bdisabled=""/);
  assert.match(extractBtn(chatNoMatchHtml, "chat-find-prev-btn"), /\bdisabled=""/);
  assert.match(extractBtn(chatNoMatchHtml, "chat-find-next-btn"), /\bdisabled=""/);

  // 3) 有匹配时启用上下按钮
  const hitHtml = renderToStaticMarkup(
    React.createElement(TerminalSearchBar, {
      open: true,
      query: "ok",
      caseSensitive: false,
      resultIndex: 1,
      resultCount: 3,
      inputRef: baseRef,
      locale: "zh",
      onQueryChange: noop,
      onToggleCaseSensitive: noop,
      onPrev: noop,
      onNext: noop,
      onClose: noop
    })
  );
  assert.ok(hitHtml.includes("2 / 3"));
  assert.doesNotMatch(extractBtn(hitHtml, "terminal-search-prev-btn"), /\sdisabled(?:=""|[\s>])/);
  assert.doesNotMatch(extractBtn(hitHtml, "terminal-search-next-btn"), /\sdisabled(?:=""|[\s>])/);

  // 4) 键盘 Enter / Shift+Enter 行为：无匹配或空查询不调用 onNext / onPrev
  const invokeKey = (props, keyEvent) => {
    const mounted = mountHookComponent(TerminalSearchBar);
    try {
      const tree = mounted.settle({
        open: true,
        caseSensitive: false,
        inputRef: baseRef,
        locale: "zh",
        onQueryChange: noop,
        onToggleCaseSensitive: noop,
        onPrev: noop,
        onNext: noop,
        onClose: noop,
        ...props
      });
      const input = findReactNode(tree, (n) => n.props?.["data-testid"] === "terminal-search-input");
      assert.ok(input);
      let prevented = false;
      let stopped = false;
      input.props.onKeyDown({
        key: "Enter",
        shiftKey: false,
        nativeEvent: { isComposing: false },
        preventDefault: () => { prevented = true; },
        stopPropagation: () => { stopped = true; },
        ...keyEvent
      });
      return { prevented, stopped };
    } finally {
      mounted.unmount();
    }
  };

  let prevCalls = 0;
  let nextCalls = 0;
  let closeCalls = 0;
  const zeroHandlers = {
    onPrev: () => { prevCalls += 1; },
    onNext: () => { nextCalls += 1; },
    onClose: () => { closeCalls += 1; }
  };
  assert.equal(invokeKey({ query: "missing", resultIndex: -1, resultCount: 0, ...zeroHandlers }, { key: "Enter" }).prevented, true);
  assert.equal(invokeKey({ query: "missing", resultIndex: -1, resultCount: 0, ...zeroHandlers }, { key: "Enter", shiftKey: true }).prevented, true);
  assert.equal(invokeKey({ query: "", resultIndex: -1, resultCount: 0, ...zeroHandlers }, { key: "Enter" }).prevented, true);
  assert.equal(prevCalls, 0);
  assert.equal(nextCalls, 0);

  // 有匹配时 Enter -> onNext，Shift+Enter -> onPrev，IME 组合态忽略，Escape -> onClose
  invokeKey({ query: "ok", resultIndex: 0, resultCount: 2, ...zeroHandlers }, { key: "Enter" });
  invokeKey({ query: "ok", resultIndex: 0, resultCount: 2, ...zeroHandlers }, { key: "Enter", shiftKey: true });
  invokeKey({ query: "ok", resultIndex: 0, resultCount: 2, ...zeroHandlers }, { key: "Enter", nativeEvent: { isComposing: true } });
  const esc = invokeKey({ query: "ok", resultIndex: 0, resultCount: 2, ...zeroHandlers }, { key: "Escape" });
  assert.equal(nextCalls, 1);
  assert.equal(prevCalls, 1);
  assert.equal(closeCalls, 1);
  assert.equal(esc.prevented, true);
  assert.equal(esc.stopped, true);
});

test("GlobalTooltipLayer：data-tooltip-trigger=\"click\" 切换、Escape 重开与普通按钮回归", async () => {
  const { GlobalTooltipLayer } = await loadBundle();

  class FakeNode {
    constructor(tagName = "DIV", attrs = {}, rect = { left: 100, top: 120, right: 124, bottom: 144, width: 24, height: 24 }) {
      this.nodeType = 1;
      this.tagName = tagName;
      this.attrs = new Map(Object.entries(attrs));
      this.parentElement = null;
      this.children = [];
      this.isConnected = true;
      this.focusVisible = false;
      this.rect = rect;
    }
    appendChild(child) {
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement ?? null;
      }
      return false;
    }
    hasAttribute(name) { return this.attrs.has(name); }
    getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
    setAttribute(name, value) { this.attrs.set(name, String(value)); }
    removeAttribute(name) { this.attrs.delete(name); }
    matches(sel) {
      if (sel === ":focus-visible") return this.focusVisible;
      return false;
    }
    getBoundingClientRect() { return this.rect; }
  }

  const createEmitter = () => {
    const map = new Map();
    return {
      addEventListener(type, fn, opts) {
        const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
        const list = map.get(type) ?? [];
        list.push({ fn, capture });
        map.set(type, list);
      },
      removeEventListener(type, fn, opts) {
        const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
        const list = map.get(type);
        if (!list) return;
        const idx = list.findIndex((item) => item.fn === fn && item.capture === capture);
        if (idx >= 0) list.splice(idx, 1);
      },
      emit(type, event = {}) {
        for (const item of [...(map.get(type) ?? [])]) {
          item.fn({ type, ...event });
        }
      },
      totalListeners() {
        let count = 0;
        for (const list of map.values()) count += list.length;
        return count;
      }
    };
  };

  let nextTimerId = 1;
  const timers = new Map();
  const docEmitter = createEmitter();
  const winEmitter = createEmitter();
  const fakeBody = new FakeNode("BODY", {}, { left: 0, top: 0, right: 1280, bottom: 800, width: 1280, height: 800 });
  const fakeDoc = {
    body: fakeBody,
    hidden: false,
    addEventListener: docEmitter.addEventListener,
    removeEventListener: docEmitter.removeEventListener
  };
  const fakeWin = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: winEmitter.addEventListener,
    removeEventListener: winEmitter.removeEventListener,
    setTimeout(fn, delay) {
      const id = nextTimerId++;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    }
  };
  const flushTimers = () => {
    for (const [id, entry] of [...timers.entries()]) {
      timers.delete(id);
      entry.fn();
    }
  };

  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver
  };
  globalThis.window = fakeWin;
  globalThis.document = fakeDoc;
  globalThis.Node = FakeNode;
  globalThis.MutationObserver = class { observe() {} disconnect() {} };

  let activeTipRef = null;
  const fakeTipEl = new FakeNode("DIV", {}, { left: 0, top: 0, right: 160, bottom: 28, width: 160, height: 28 });
  const { settle, unmount, getTree } = mountHookComponent(GlobalTooltipLayer, {
    onRender(tree) {
      const tipNode = findReactNode(tree, (n) => n.props?.role === "tooltip");
      const nextRef = tipNode?.props?.ref ?? tipNode?.ref ?? null;
      if (activeTipRef && activeTipRef !== nextRef) activeTipRef.current = null;
      activeTipRef = nextRef;
      if (activeTipRef) activeTipRef.current = fakeTipEl;
    }
  });
  const getTipNode = () => findReactNode(getTree(), (n) => n.props?.role === "tooltip");

  try {
    settle();
    const infoBtn = new FakeNode("BUTTON", {
      "data-testid": "assistant-msg-meta-info",
      "data-tooltip-trigger": "click",
      title: "DeepSeek V4.1\n5.9k tok"
    });
    const infoIcon = new FakeNode("SVG");
    infoBtn.appendChild(infoIcon);
    const infoBtnB = new FakeNode("BUTTON", {
      "data-tooltip-trigger": "click",
      title: "第二条信息"
    });
    const plainBtn = new FakeNode("BUTTON", { title: "复制回复" });
    const outside = new FakeNode("DIV");
    fakeBody.appendChild(infoBtn);
    fakeBody.appendChild(infoBtnB);
    fakeBody.appendChild(plainBtn);
    fakeBody.appendChild(outside);

    // 1) pointerover 进入 pending -> pointerdown 不 suppress 且取消挂起 timer -> click 立即打开
    docEmitter.emit("pointerover", { target: infoIcon, pointerType: "mouse" });
    settle();
    assert.equal(getTipNode(), null);
    assert.equal(timers.size, 1);

    docEmitter.emit("pointerdown", { target: infoIcon, pointerType: "mouse", button: 0 });
    flushTimers();
    settle();
    assert.equal(getTipNode(), null, "pointerdown 后按住期间不应因延迟定时器抢先弹出");

    docEmitter.emit("click", { target: infoIcon, detail: 1, pointerType: "mouse" });
    settle();
    const openedTip = getTipNode();
    assert.ok(openedTip);
    assert.equal(openedTip.props.style.visibility, "visible");
    assert.ok(collectText(openedTip).includes("DeepSeek V4.1"));
    assert.equal(infoBtn.getAttribute("aria-expanded"), "true");
    assert.equal(infoBtn.getAttribute("title"), null);

    // 2) click 打开后指针移出到空白处仍保持可见
    docEmitter.emit("pointerout", { target: infoBtn, relatedTarget: outside });
    settle();
    assert.ok(getTipNode());

    // 3) 再次鼠标 click 切换关闭并抑制原地原生 title/闪回；原地第 3 次 click 立即重开；关闭后移出还原 title
    docEmitter.emit("pointerdown", { target: infoBtn, pointerType: "mouse", button: 0 });
    docEmitter.emit("click", { target: infoBtn, detail: 1, pointerType: "mouse" });
    settle();
    assert.equal(getTipNode(), null);
    assert.equal(infoBtn.getAttribute("aria-expanded"), "false");
    assert.equal(infoBtn.getAttribute("title"), null);

    docEmitter.emit("pointerover", { target: infoIcon, pointerType: "mouse" });
    flushTimers();
    settle();
    assert.equal(getTipNode(), null, "鼠标原地晃动不应把刚点击关闭的浮层重新弹出");

    docEmitter.emit("pointerdown", { target: infoBtn, pointerType: "mouse", button: 0 });
    docEmitter.emit("click", { target: infoBtn, detail: 1, pointerType: "mouse" });
    settle();
    assert.ok(getTipNode(), "suppressed 状态下再次点击应立即重开");

    docEmitter.emit("pointerdown", { target: infoBtn, pointerType: "mouse", button: 0 });
    docEmitter.emit("click", { target: infoBtn, detail: 1, pointerType: "mouse" });
    docEmitter.emit("pointerout", { target: infoBtn, relatedTarget: outside });
    settle();
    assert.equal(infoBtn.getAttribute("title"), "DeepSeek V4.1\n5.9k tok");

    // 4) Tab focus-visible 延迟显示 -> Escape 关闭 -> 保持焦点 Enter/Space (click detail=0) 立即重开 -> 再次 click 关闭
    infoBtn.focusVisible = true;
    docEmitter.emit("focusin", { target: infoBtn });
    settle();
    assert.equal(getTipNode(), null);
    flushTimers();
    settle();
    assert.ok(getTipNode());
    assert.equal(infoBtn.getAttribute("aria-expanded"), "true");

    docEmitter.emit("keydown", { key: "Escape" });
    settle();
    assert.equal(getTipNode(), null);
    assert.equal(infoBtn.getAttribute("aria-expanded"), "false");
    assert.equal(infoBtn.getAttribute("title"), "DeepSeek V4.1\n5.9k tok");

    docEmitter.emit("click", { target: infoBtn, detail: 0, pointerType: "" });
    settle();
    assert.ok(getTipNode(), "Escape 关闭后保持焦点再次 click 应立即重开");
    assert.equal(infoBtn.getAttribute("aria-expanded"), "true");

    docEmitter.emit("click", { target: infoBtn, detail: 0, pointerType: "" });
    settle();
    assert.equal(getTipNode(), null);
    assert.equal(infoBtn.getAttribute("title"), "DeepSeek V4.1\n5.9k tok");

    // 5) 外部 pointerdown、focusout、以及切换到另一个 click 目标均正确关闭并还原 title
    docEmitter.emit("click", { target: infoBtn, detail: 0 });
    settle();
    assert.ok(getTipNode());
    docEmitter.emit("pointerdown", { target: outside, button: 0 });
    settle();
    assert.equal(getTipNode(), null);
    assert.equal(infoBtn.getAttribute("title"), "DeepSeek V4.1\n5.9k tok");

    docEmitter.emit("click", { target: infoBtn, detail: 0 });
    settle();
    assert.ok(getTipNode());
    docEmitter.emit("focusout", { target: infoBtn, relatedTarget: outside });
    settle();
    assert.equal(getTipNode(), null);
    assert.equal(infoBtn.getAttribute("aria-expanded"), "false");
    assert.equal(infoBtn.getAttribute("title"), "DeepSeek V4.1\n5.9k tok");

    docEmitter.emit("click", { target: infoBtn, detail: 0 });
    settle();
    docEmitter.emit("pointerdown", { target: infoBtnB, button: 0 });
    docEmitter.emit("click", { target: infoBtnB, detail: 1, pointerType: "mouse" });
    settle();
    assert.equal(infoBtn.getAttribute("aria-expanded"), "false");
    assert.equal(infoBtn.getAttribute("title"), "DeepSeek V4.1\n5.9k tok");
    assert.ok(collectText(getTipNode()).includes("第二条信息"));
    assert.equal(infoBtnB.getAttribute("aria-expanded"), "true");
    docEmitter.emit("pointerdown", { target: outside, button: 0 });
    settle();

    // 6) 普通未声明 data-tooltip-trigger 的按钮保持既有行为且不写入 aria-expanded
    docEmitter.emit("click", { target: plainBtn, detail: 1, pointerType: "mouse" });
    settle();
    assert.equal(getTipNode(), null);
    assert.equal(plainBtn.getAttribute("aria-expanded"), null);

    docEmitter.emit("pointerover", { target: plainBtn, pointerType: "mouse" });
    flushTimers();
    settle();
    assert.ok(getTipNode());
    assert.equal(plainBtn.getAttribute("aria-expanded"), null);

    docEmitter.emit("pointerdown", { target: plainBtn, pointerType: "mouse", button: 0 });
    docEmitter.emit("click", { target: plainBtn, detail: 1, pointerType: "mouse" });
    settle();
    assert.equal(getTipNode(), null);
    assert.equal(plainBtn.getAttribute("title"), null);
    docEmitter.emit("pointerout", { target: plainBtn, relatedTarget: outside });
    settle();
    assert.equal(plainBtn.getAttribute("title"), "复制回复");

    unmount();
    assert.equal(docEmitter.totalListeners(), 0);
    assert.equal(winEmitter.totalListeners(), 0);
  } finally {
    unmount();
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.Node = prevGlobals.Node;
    globalThis.MutationObserver = prevGlobals.MutationObserver;
  }
});
