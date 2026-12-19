import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import { loadRendererLibModule } from "./load-main.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const { sanitizeLeakedToolCallXml, KNOWN_LEAKED_TOOL_NAMES } =
  await loadRendererLibModule("sanitize-leaked-tool-xml");

const REAL_TURN0_SAMPLE = [
  "喵～主人早上好呀，小e这就帮您查～",
  "",
  '<web_search">',
  "<query>DeepSeek 最新新闻</query>",
  "<freshness>week</freshness>",
  "<maxResults>8</maxResults>",
  "<fetchTop>2</fetchTop>",
  "</web_search>",
  '<web_search">',
  "<query>DeepSeek latest news release</query>",
  "<freshness>week</freshness>",
  "<maxResults>6</maxResults>",
  "</web_search>"
].join("\n");

const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const ssrCacheDir = fs.mkdtempSync(
  path.join(cacheBaseDir, `equaxis-xml-sanitizer-${process.pid}-`)
);

after(() => {
  try {
    fs.rmSync(ssrCacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // best effort
  }
});

let ssrBundlePromise = null;
async function loadChatUiBundle() {
  if (!ssrBundlePromise) {
    ssrBundlePromise = (async () => {
      const outfile = path.join(ssrCacheDir, "chat-ui-bundle.mjs");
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
            'export { MessageRow } from "./src/renderer/components/ChatThreadPane.tsx";',
            'export { ChatMessageItem } from "./src/renderer/components/ChatModeView.tsx";',
            'export { AssistantTurnMessageRow } from "./src/renderer/components/chat/ChatMessageRow.tsx";',
            'export { AssistantTurnWorkFold } from "./src/renderer/components/chat/AssistantTurnWorkFold.tsx";',
            'export { groupMessagesIntoTurnItems } from "./src/renderer/lib/chat-turn-groups.ts";'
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
  return ssrBundlePromise;
}

test("1. 真实 Turn 0 双 <web_search\"> 泄露样本精准清洗为干净正文", () => {
  assert.ok(KNOWN_LEAKED_TOOL_NAMES.includes("web_search"));
  assert.equal(sanitizeLeakedToolCallXml(REAL_TURN0_SAMPLE), "喵～主人早上好呀，小e这就帮您查～");
  // CRLF 换行同样精准清洗
  assert.equal(
    sanitizeLeakedToolCallXml(REAL_TURN0_SAMPLE.replace(/\n/g, "\r\n")),
    "喵～主人早上好呀，小e这就帮您查～"
  );
});

test("2. 正常 HTML/JSX 与纯自然语言提及 100% 原样保留（严防误杀）", () => {
  const htmlSample = '<div class="a"><p>hello</p></div>';
  assert.equal(sanitizeLeakedToolCallXml(htmlSample), htmlSample);

  const jsxSample =
    '<section id="hero"><Read><Query>hello</Query></Read><Button onClick={run}>Go</Button></section>';
  assert.equal(sanitizeLeakedToolCallXml(jsxSample), jsxSample);

  const proseTagMention = "你可以调用 <web_search> 或 <bash> 工具完成任务，不要直接输出 <read>请看这段说明</read>。";
  assert.equal(sanitizeLeakedToolCallXml(proseTagMention), proseTagMention);

  const htmlInsideKnownName = "<memory><p>这是普通段落说明</p></memory>";
  assert.equal(sanitizeLeakedToolCallXml(htmlInsideKnownName), htmlInsideKnownName);

  const proseBeforeParam = "<read>请先查看 <path>src/index.ts</path> 文件内容</read>";
  assert.equal(sanitizeLeakedToolCallXml(proseBeforeParam), proseBeforeParam);

  const proseDiscussingMalformedTag = '这个线上问题是模型把 <web_search"> 标签漏到了正文里。';
  assert.equal(sanitizeLeakedToolCallXml(proseDiscussingMalformedTag), proseDiscussingMalformedTag);

  const plainWithIntentionalSpacing = "第一段\n\n\n保留原有空行  \n";
  assert.equal(sanitizeLeakedToolCallXml(plainWithIntentionalSpacing), plainWithIntentionalSpacing);
});

test("3. Markdown 围栏代码块（``` / ~~~）与行内反引号 100% 原样保留", () => {
  const backtickFence = '```xml\n<web_search"><query>x</query></web_search>\n```';
  assert.equal(sanitizeLeakedToolCallXml(backtickFence), backtickFence);

  const tildeFence = '~~~xml\n<web_search">\n<query>x</query>\n</web_search>\n~~~';
  assert.equal(sanitizeLeakedToolCallXml(tildeFence), tildeFence);

  const nestedFourTicks =
    '````markdown\n```xml\n<web_search"><query>x</query></web_search>\n```\n````';
  assert.equal(sanitizeLeakedToolCallXml(nestedFourTicks), nestedFourTicks);

  const quotedFence = '> ```xml\n> <web_search"><query>x</query></web_search>\n> ```';
  assert.equal(sanitizeLeakedToolCallXml(quotedFence), quotedFence);

  const unclosedStreamingFence = '示例：\n```xml\n<web_search">\n<query>x</query>';
  assert.equal(
    sanitizeLeakedToolCallXml(unclosedStreamingFence, { streaming: true }),
    unclosedStreamingFence
  );

  const inlineSingle = '行内代码 `<web_search>` 与 `<web_search"><query>x</query></web_search>` 均不得改写。';
  assert.equal(sanitizeLeakedToolCallXml(inlineSingle), inlineSingle);

  const inlineDouble = '双反引号 ``use `<web_search"><query>x</query></web_search>` here`` 原样保留。';
  assert.equal(sanitizeLeakedToolCallXml(inlineDouble), inlineDouble);

  const inlineTriple = '```<web_search"><query>x</query></web_search>```';
  assert.equal(sanitizeLeakedToolCallXml(inlineTriple), inlineTriple);

  // 同条消息中：围栏代码块内（含内部连续空行）原样保留，代码块外泄露标签精准清除
  const mixed = [
    "看这段代码示例：",
    "",
    "```xml",
    '<web_search">',
    "<query>keep me</query>",
    "",
    "",
    "</web_search>",
    "```",
    "",
    '<web_search">',
    "<query>strip me</query>",
    "</web_search>"
  ].join("\n");
  const expectedMixed = [
    "看这段代码示例：",
    "",
    "```xml",
    '<web_search">',
    "<query>keep me</query>",
    "",
    "",
    "</web_search>",
    "```"
  ].join("\n");
  assert.equal(sanitizeLeakedToolCallXml(mixed), expectedMixed);

  // 绝不把散文中的 <web_search> 跨界匹配到后方代码块内部的 </web_search>
  const proseBeforeFence = [
    "请勿输出 <web_search> 标签，示例如下：",
    "",
    "```xml",
    "<web_search>",
    "<query>demo</query>",
    "</web_search>",
    "```"
  ].join("\n");
  assert.equal(sanitizeLeakedToolCallXml(proseBeforeFence), proseBeforeFence);
});

test("4. 正常闭合工具标签（子参数/JSON/invoke）、动态工具名与内含反引号参数块精准清洗", () => {
  const wellFormedXml = [
    "我来查一下文档～",
    "",
    "<web_crawl>",
    "<url>https://example.com/news</url>",
    "</web_crawl>",
    "",
    "马上整理给你。"
  ].join("\n");
  assert.equal(sanitizeLeakedToolCallXml(wellFormedXml), "我来查一下文档～\n\n马上整理给你。");

  const jsonToolCall = [
    "准备执行命令：",
    "<tool_call>",
    '{"name": "bash", "arguments": {"command": "npm test"}}',
    "</tool_call>"
  ].join("\n");
  assert.equal(sanitizeLeakedToolCallXml(jsonToolCall), "准备执行命令：");

  const invokeBlock = [
    "开始检索：",
    '<invoke name="web_search">',
    '<parameter name="query">DeepSeek</parameter>',
    "</invoke>"
  ].join("\n");
  assert.equal(sanitizeLeakedToolCallXml(invokeBlock), "开始检索：");

  // 动态工具名（来自 message.tools）支持自定义 MCP 工具，同时无该工具名时不误伤未知标签
  const customToolLeak = [
    "正在查询 Issue：",
    "",
    '<github_search_issues">',
    "<query>memory leak</query>",
    "</github_search_issues>"
  ].join("\n");
  assert.equal(sanitizeLeakedToolCallXml(customToolLeak), customToolLeak);
  assert.equal(
    sanitizeLeakedToolCallXml(customToolLeak, { toolNames: ["github_search_issues"] }),
    "正在查询 Issue："
  );

  // 泄露块参数内含行内反引号命令或代码块时仍完整闭合清洗
  const bashWithBackticks = [
    "检查时间：",
    '<bash">',
    "<command>echo `date`</command>",
    "</bash>"
  ].join("\n");
  assert.equal(sanitizeLeakedToolCallXml(bashWithBackticks), "检查时间：");

  const writeWithFence = [
    "写入示例：",
    '<write">',
    "<path>demo.md</path>",
    "<content>",
    "```js",
    "console.log(1);",
    "```",
    "</content>",
    "</write>"
  ].join("\n");
  assert.equal(sanitizeLeakedToolCallXml(writeWithFence), "写入示例：");

  // 整条消息仅含泄露标签时返回空串，不强行插入多余噪音文案
  const leakedOnly = '<web_search">\n<query>DeepSeek</query>\n</web_search>';
  assert.equal(sanitizeLeakedToolCallXml(leakedOnly), "");
});

test("5. 流式输出到一半的未闭合畸形伪工具标签平滑兜底不闪烁乱码", () => {
  const prefix = "喵～主人早上好呀，小e这就帮您查～";

  const partialSnapshots = [
    `${prefix}\n\n<web_search`,
    `${prefix}\n\n<web_search"`,
    `${prefix}\n\n<web_search">`,
    `${prefix}\n\n<web_search">\n<q`,
    `${prefix}\n\n<web_search">\n<query>DeepSeek 最新新闻`,
    `${prefix}\n\n<web_search">\n<query>DeepSeek 最新新闻</query>\n<freshness>week`,
    `${prefix}\n\n<web_search">\n<query>DeepSeek 最新新闻</query>\n</web_`,
    `${prefix}\n\n<web_search">\n<query>A</query>\n</web_search>\n<web_search">\n<query>B`,
    `${prefix}\n\n<web_search>\n<query>DeepSeek 最新新闻`,
    `${prefix}\n\n<tool_call>\n{"name": "web_search", "arguments": {"query": "DeepSeek`
  ];

  for (const snapshot of partialSnapshots) {
    assert.equal(
      sanitizeLeakedToolCallXml(snapshot, { streaming: true }),
      prefix,
      `streaming snapshot failed: ${JSON.stringify(snapshot)}`
    );
  }

  // 非 streaming 默认调用同样优雅清洗明确的未闭合畸形 `<web_search">\n<query>...`
  assert.equal(
    sanitizeLeakedToolCallXml(`${prefix}\n\n<web_search">\n<query>DeepSeek 最新新闻`),
    prefix
  );
  assert.equal(
    sanitizeLeakedToolCallXml(`${prefix}\n\n<web_search">\n<query>...`),
    prefix
  );

  // 流式输入行内反引号示例尚未闭合时保持原样避免先删后现闪烁
  const streamingInlineCode = '不要输出 `<web_search">';
  assert.equal(
    sanitizeLeakedToolCallXml(streamingInlineCode, { streaming: true }),
    streamingInlineCode
  );
});

test("6. 聊天组件 SSR 集成：仅清洗 assistant 消息正文，user 原样保留，纯泄露+tools 不留空白泡", async () => {
  const {
    MessageRow,
    ChatMessageItem,
    AssistantTurnMessageRow,
    AssistantTurnWorkFold,
    groupMessagesIntoTurnItems
  } = await loadChatUiBundle();
  const noop = () => {};

  const turn0AssistantMsg = {
    id: "m-turn0",
    role: "assistant",
    text: REAL_TURN0_SAMPLE,
    timestamp: 1700000000000,
    tools: [
      {
        id: "tool-1",
        name: "web_search",
        status: "done",
        argsSummary: "DeepSeek 最新新闻",
        durationMs: 1200
      }
    ]
  };

  // 1) ChatThreadPane MessageRow (单条助手消息)
  const threadAssistantHtml = renderToStaticMarkup(
    React.createElement(MessageRow, {
      message: turn0AssistantMsg,
      verbosity: "normal",
      widthClass: "max-w-3xl",
      defaultView: "compact",
      userAvatar: "",
      onExecuteAuto: noop,
      onExecuteStep: noop,
      onExecuteSwarm: noop,
      onRefinePlan: noop
    })
  );
  assert.ok(threadAssistantHtml.includes("喵～主人早上好呀，小e这就帮您查～"));
  assert.equal(threadAssistantHtml.includes("&lt;web_search"), false);
  assert.equal(threadAssistantHtml.includes("DeepSeek latest news release"), false);

  // 2) ChatThreadPane MessageRow (role === "user" 严禁清洗)
  const userMsgHtml = renderToStaticMarkup(
    React.createElement(MessageRow, {
      message: {
        id: "m-user",
        role: "user",
        text: REAL_TURN0_SAMPLE,
        timestamp: 1700000000000
      },
      verbosity: "normal",
      widthClass: "max-w-3xl",
      defaultView: "compact",
      userAvatar: "",
      onExecuteAuto: noop,
      onExecuteStep: noop,
      onExecuteSwarm: noop,
      onRefinePlan: noop
    })
  );
  assert.ok(userMsgHtml.includes("DeepSeek 最新新闻"));
  assert.ok(userMsgHtml.includes("web_search"));

  // 3) 多步回合中的 Turn 0（经 AssistantTurnWorkFold 穿插渲染）与最终回答（经 AssistantTurnMessageRow 渲染）均干净清洗
  const items = groupMessagesIntoTurnItems([
    turn0AssistantMsg,
    {
      id: "m-final",
      role: "assistant",
      text: [
        "### DeepSeek 最新动态",
        "",
        "- 已整理本周核心发布。",
        "",
        '<web_search">',
        "<query>trailing leaked call</query>",
        "</web_search>"
      ].join("\n"),
      timestamp: 1700000005000
    }
  ]);
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, "assistant_turn");

  const foldHtml = renderToStaticMarkup(
    React.createElement(AssistantTurnWorkFold, {
      group: items[0].group,
      locale: "zh",
      verbosity: "verbose",
      defaultView: "verbose"
    })
  );
  assert.ok(foldHtml.includes("喵～主人早上好呀，小e这就帮您查～"));
  assert.equal(foldHtml.includes("&lt;web_search"), false);
  assert.equal(foldHtml.includes("DeepSeek latest news release"), false);
  assert.ok(foldHtml.includes("web_search"), "过程折页保留工具调用卡片");

  const turnRowHtml = renderToStaticMarkup(
    React.createElement(AssistantTurnMessageRow, {
      turnGroup: items[0].group,
      verbosity: "normal",
      widthClass: "max-w-3xl",
      defaultView: "compact",
      highlightQuery: "",
      isActiveFindMatch: false,
      activeHitMessageId: null,
      activeFindSection: null,
      isPinned: false,
      isSessionRunning: false,
      isReadOnly: false,
      onExecuteAuto: noop,
      onExecuteStep: noop,
      onExecuteSwarm: noop,
      onRefinePlan: noop
    })
  );
  assert.ok(turnRowHtml.includes("DeepSeek 最新动态"));
  assert.equal(turnRowHtml.includes("喵～主人早上好呀，小e这就帮您查～"), false, "最终回复完成后中间过渡文字默认折起隐藏");
  assert.equal(turnRowHtml.includes("trailing leaked call"), false);
  assert.equal(turnRowHtml.includes("DeepSeek latest news release"), false);
  assert.equal(turnRowHtml.includes("&lt;web_search"), false);

  // 4) 整条消息仅含泄露标签且带 tools：不渲染空白 markdown 容器，只保留工具卡片
  const leakedOnlyWithToolsHtml = renderToStaticMarkup(
    React.createElement(ChatMessageItem, {
      message: {
        id: "m-leaked-only",
        role: "assistant",
        text: '<web_search">\n<query>only leaked</query>\n</web_search>',
        timestamp: 1700000001000,
        tools: [
          {
            id: "tool-2",
            name: "web_search",
            status: "done",
            argsSummary: "only leaked",
            durationMs: 800
          }
        ]
      },
      locale: "zh",
      widthClass: "max-w-3xl",
      defaultView: "compact",
      verbosity: "normal",
      userAvatar: "",
      onExecuteAuto: noop,
      onExecuteStep: noop,
      onRefinePlan: noop
    })
  );
  assert.equal(leakedOnlyWithToolsHtml.includes("equaxis-markdown"), false);
  assert.ok(leakedOnlyWithToolsHtml.includes("web_search"));
});

test("超长 blockquote 前缀线性解析防 ReDoS 且保持围栏代码块保护语义", () => {
  const adversarialLine = `${"> ".repeat(4000)}normal text`;
  const adversarialSpaces = `${" ".repeat(4000)}${">".repeat(4000)} still text`;
  const quotedFence = [
    "> > ```xml",
    '> > <web_search"><query>inside-quoted-fence</query></web_search>',
    "> > ```",
    '<web_search"><query>outside-leaked</query></web_search>'
  ].join("\n");
  const payload = `${adversarialLine}\n${adversarialSpaces}\n${quotedFence}`;

  const startedAt = performance.now();
  const out = sanitizeLeakedToolCallXml(payload, { toolNames: ["web_search"] });
  const elapsedMs = performance.now() - startedAt;

  assert.ok(elapsedMs < 500, `sanitizeLeakedToolCallXml took too long (${elapsedMs.toFixed(1)}ms)`);
  assert.ok(out.includes("inside-quoted-fence"), "引用块内的围栏代码块必须受保护");
  assert.equal(out.includes("outside-leaked"), false, "围栏外泄漏的工具 XML 必须被清洗");
  assert.ok(out.includes("still text"));
});
