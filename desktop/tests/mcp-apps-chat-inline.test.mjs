import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { createStore } from "zustand/vanilla";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");

// 在 os.tmpdir() 独立编译待测模块，严禁修改共用测试加载器 load-main.mjs
const tempOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-mcp-apps-chat-inline-test-"));

let compiledModulesPromise = null;
async function loadCompiledModules() {
  if (!compiledModulesPromise) {
    compiledModulesPromise = (async () => {
      const outDir = path.join(tempOutDir, "compiled");
      fs.mkdirSync(outDir, { recursive: true });
      await build({
        entryPoints: {
          "mcp-apps": path.join(desktopRoot, "src", "renderer", "lib", "mcp-apps.ts"),
          "workspace-slice": path.join(
            desktopRoot,
            "src",
            "renderer",
            "store",
            "slices",
            "workspace-slice.ts"
          ),
          "layout-slice": path.join(
            desktopRoot,
            "src",
            "renderer",
            "store",
            "slices",
            "layout-slice.ts"
          )
        },
        outdir: outDir,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        splitting: false,
        platform: "neutral",
        format: "esm",
        target: "es2022",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        logLevel: "silent"
      });

      const [mcpApps, workspaceSlice, layoutSlice] = await Promise.all([
        import(pathToFileURL(path.join(outDir, "mcp-apps.mjs")).href),
        import(pathToFileURL(path.join(outDir, "workspace-slice.mjs")).href),
        import(pathToFileURL(path.join(outDir, "layout-slice.mjs")).href)
      ]);
      return { mcpApps, workspaceSlice, layoutSlice };
    })();
  }
  return await compiledModulesPromise;
}

after(() => {
  try {
    fs.rmSync(tempOutDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // 清理临时目录失败时静默忽略
  }
});

test("extractMcpAppResourcesFromToolOutput 兼容多种标准 MCP 与混杂文本输出格式", async () => {
  const { mcpApps } = await loadCompiledModules();
  const { extractMcpAppResourcesFromToolOutput } = mcpApps;

  // 1. 空文本、非字符串、不含 ui:// 的普通工具输出零开销返回空数组
  assert.deepEqual(extractMcpAppResourcesFromToolOutput(""), []);
  assert.deepEqual(extractMcpAppResourcesFromToolOutput("git status\nnothing to commit"), []);
  assert.deepEqual(extractMcpAppResourcesFromToolOutput(null), []);

  // 2. 标准 { type: "resource", resource: { uri, mimeType, text } }
  const singleResourceOutput = JSON.stringify({
    type: "resource",
    resource: {
      uri: "ui://telemetry/card",
      mimeType: "text/html+mcp",
      text: "<div>Telemetry</div>",
      title: "运行指标看板"
    }
  });
  assert.deepEqual(extractMcpAppResourcesFromToolOutput(singleResourceOutput), [
    {
      uri: "ui://telemetry/card",
      mimeType: "text/html+mcp",
      html: "<div>Telemetry</div>",
      title: "运行指标看板"
    }
  ]);

  // 3. 标准 MCP CallToolResult：{ content: [{ type: "text", ... }, { type: "resource", resource: ... }] }
  const callToolResultOutput = JSON.stringify({
    content: [
      { type: "text", text: "生成交互式变更审阅卡片" },
      {
        type: "resource",
        resource: {
          uri: "ui://review/patch-panel",
          mimeType: "application/vnd.mcp-ui+html",
          text: "<section>Patch Panel</section>"
        }
      }
    ]
  });
  assert.deepEqual(extractMcpAppResourcesFromToolOutput(callToolResultOutput), [
    {
      uri: "ui://review/patch-panel",
      mimeType: "application/vnd.mcp-ui+html",
      html: "<section>Patch Panel</section>"
    }
  ]);

  // 4. 包装对象 { resource: { uri, mimeType, html } } 与顶层资源对象（大小写 + charset 归一化）
  const wrappedOutput = JSON.stringify({
    title: "外层标题回退",
    resource: {
      uri: "ui://demo/wrapped",
      mimeType: "TEXT/HTML; charset=utf-8",
      html: "<main>Wrapped</main>"
    }
  });
  assert.deepEqual(extractMcpAppResourcesFromToolOutput(wrappedOutput), [
    {
      uri: "ui://demo/wrapped",
      mimeType: "text/html",
      html: "<main>Wrapped</main>",
      title: "外层标题回退"
    }
  ]);

  const topLevelOutput = JSON.stringify({
    uri: "ui://demo/top",
    mimeType: "text/html",
    text: "<p>Top</p>",
    name: "Top Card"
  });
  assert.deepEqual(extractMcpAppResourcesFromToolOutput(topLevelOutput), [
    {
      uri: "ui://demo/top",
      mimeType: "text/html",
      html: "<p>Top</p>",
      title: "Top Card"
    }
  ]);

  // 5. MCP text 块内嵌序列化 JSON 字符串
  const nestedTextJsonOutput = JSON.stringify({
    content: [
      {
        type: "text",
        text: JSON.stringify({
          type: "resource",
          resource: {
            uri: "ui://nested/from-text",
            mimeType: "text/html+mcp",
            text: "<span>Nested JSON</span>"
          }
        })
      }
    ]
  });
  assert.deepEqual(extractMcpAppResourcesFromToolOutput(nestedTextJsonOutput), [
    {
      uri: "ui://nested/from-text",
      mimeType: "text/html+mcp",
      html: "<span>Nested JSON</span>"
    }
  ]);

  // 6. 混杂日志、畸形前缀、Markdown 代码块与含大括号 CSS/JS 的 HTML（含内部 ui:// 字面量不二次误抽）
  const mixedOutput = [
    "[tool] starting render {unclosed prose brace",
    '{"broken": "unterminated string without closing quote',
    "```json",
    JSON.stringify(
      {
        type: "resource",
        resource: {
          uri: "ui://mixed/chart",
          mimeType: "text/html+mcp",
          html: '<style>body { margin: 0; }</style><script>const fake = {"uri":"ui://inner/not-extracted","mimeType":"text/html","html":"<b>x</b>"};</script><div>Chart</div>',
          title: "混合输出图表"
        }
      },
      null,
      2
    ),
    "```",
    "[tool] finished cleanly"
  ].join("\n");

  const mixedExtracted = extractMcpAppResourcesFromToolOutput(mixedOutput);
  assert.equal(mixedExtracted.length, 1);
  assert.equal(mixedExtracted[0].uri, "ui://mixed/chart");
  assert.equal(mixedExtracted[0].mimeType, "text/html+mcp");
  assert.equal(mixedExtracted[0].title, "混合输出图表");
  assert.ok(mixedExtracted[0].html.includes("<div>Chart</div>"));
});

test("extractMcpAppResourcesFromToolOutput 严格拒绝非 ui://、非法 MIME、空内容与超字节限制载荷", async () => {
  const { mcpApps } = await loadCompiledModules();
  const { extractMcpAppResourcesFromToolOutput, MCP_APP_MAX_HTML_BYTES } = mcpApps;

  const oversizedHtml = "x".repeat(MCP_APP_MAX_HTML_BYTES + 1);
  const cjkOversizedHtml = "测".repeat(180_000); // 540,000 UTF-8 字节 > 512 KB

  const maliciousAndInvalidOutput = JSON.stringify({
    content: [
      {
        type: "resource",
        resource: {
          uri: "http://127.0.0.1:3000/evil",
          mimeType: "text/html",
          text: "<div>http blocked</div>"
        }
      },
      {
        type: "resource",
        resource: {
          uri: "https://evil.example/widget",
          mimeType: "text/html+mcp",
          text: "<div>https blocked</div>"
        }
      },
      {
        type: "resource",
        resource: {
          uri: "javascript:alert(1)",
          mimeType: "text/html",
          text: "<div>js blocked</div>"
        }
      },
      {
        type: "resource",
        resource: {
          uri: "ui://server/../secret",
          mimeType: "text/html",
          text: "<div>traversal blocked</div>"
        }
      },
      {
        type: "resource",
        resource: {
          uri: "ui://bad/mime",
          mimeType: "image/svg+xml",
          text: "<svg></svg>"
        }
      },
      {
        type: "resource",
        resource: {
          uri: "ui://bad/empty",
          mimeType: "text/html",
          text: "   \n\t  "
        }
      },
      {
        type: "resource",
        resource: {
          uri: "ui://bad/oversized-ascii",
          mimeType: "text/html",
          html: oversizedHtml
        }
      },
      {
        type: "resource",
        resource: {
          uri: "ui://bad/oversized-cjk",
          mimeType: "text/html",
          html: cjkOversizedHtml
        }
      },
      {
        type: "resource",
        resource: {
          uri: "ui://good/survivor",
          mimeType: "text/html+mcp",
          text: "<div>Valid Survivor</div>",
          title: "安全放行条目"
        }
      }
    ]
  });

  // 前序非法条目不得抛出异常且不得占用 maxItems 额度，仅安全条目保留
  const extracted = extractMcpAppResourcesFromToolOutput(maliciousAndInvalidOutput);
  assert.deepEqual(extracted, [
    {
      uri: "ui://good/survivor",
      mimeType: "text/html+mcp",
      html: "<div>Valid Survivor</div>",
      title: "安全放行条目"
    }
  ]);
});

test("extractMcpAppResourcesFromToolOutput 支持按 uri + 内容指纹去重与 maxItems 截断", async () => {
  const { mcpApps } = await loadCompiledModules();
  const { extractMcpAppResourcesFromToolOutput } = mcpApps;

  const payload = JSON.stringify([
    {
      type: "resource",
      resource: {
        uri: "ui://demo/widget-1",
        mimeType: "text/html",
        text: "<div>First</div>"
      }
    },
    // 完全重复（含协议大小写差异），应去重
    {
      type: "resource",
      resource: {
        uri: "UI://demo/widget-1",
        mimeType: "text/html+mcp",
        text: "<div>First</div>"
      }
    },
    // 同 URI 但不同 HTML 内容，指纹不同应保留
    {
      type: "resource",
      resource: {
        uri: "ui://demo/widget-1",
        mimeType: "text/html",
        text: "<div>First Updated</div>"
      }
    },
    {
      type: "resource",
      resource: {
        uri: "ui://demo/widget-2",
        mimeType: "text/html",
        text: "<div>Second</div>"
      }
    },
    {
      type: "resource",
      resource: {
        uri: "ui://demo/widget-3",
        mimeType: "text/html",
        text: "<div>Third</div>"
      }
    }
  ]);

  // 默认最多保留 3 条
  const defaultTop3 = extractMcpAppResourcesFromToolOutput(payload);
  assert.equal(defaultTop3.length, 3);
  assert.deepEqual(
    defaultTop3.map((item) => [item.uri, item.html]),
    [
      ["ui://demo/widget-1", "<div>First</div>"],
      ["ui://demo/widget-1", "<div>First Updated</div>"],
      ["ui://demo/widget-2", "<div>Second</div>"]
    ]
  );

  // 自定义 maxItems 与非正数边界
  assert.equal(extractMcpAppResourcesFromToolOutput(payload, 2).length, 2);
  assert.equal(extractMcpAppResourcesFromToolOutput(payload, 0).length, 0);
  assert.equal(extractMcpAppResourcesFromToolOutput(payload, -1).length, 0);
});

test("workspace-slice openMcpAppInPreview 校验资源并联动打开/恢复 Preview 窗格与清除状态", async () => {
  const { workspaceSlice, layoutSlice } = await loadCompiledModules();
  const { createWorkspaceSlice } = workspaceSlice;
  const { createLayoutSlice } = layoutSlice;

  // 组合真实 LayoutSlice 与 WorkspaceSlice 进行状态联动验证
  const store = createStore((set, get, api) => ({
    ...createLayoutSlice(set, get, api),
    ...createWorkspaceSlice(set, get, api)
  }));

  assert.equal(store.getState().activePreviewMcpApp, null);
  assert.equal(store.getState().openPanes.includes("preview"), false);

  // 1. 非法资源（http:// / 非法 MIME / 空 HTML）必须被拒绝且不得打开 preview 窗格
  store.getState().openMcpAppInPreview({
    uri: "https://evil.example/bad",
    mimeType: "text/html",
    html: "<div>bad</div>"
  });
  assert.equal(store.getState().activePreviewMcpApp, null);
  assert.equal(store.getState().openPanes.includes("preview"), false);

  store.getState().openMcpAppInPreview({
    uri: "ui://demo/bad-mime",
    mimeType: "application/javascript",
    html: "alert(1)"
  });
  assert.equal(store.getState().activePreviewMcpApp, null);
  assert.equal(store.getState().openPanes.includes("preview"), false);

  // 2. 模拟用户此前切到 chat/customize、最大化 chat 且曾最小化过 preview 窗格
  store.getState().openPane("preview");
  store.getState().minimizePane("preview");
  assert.equal(store.getState().minimizedPanes.includes("preview"), true);
  assert.equal(store.getState().openPanes.includes("preview"), false);
  store.getState().setTopMode("chat");
  store.getState().setSidebarView("customize");
  store.getState().setMaximizedPane("chat");

  // 3. 调用 openMcpAppInPreview 打开合法 ui:// 资源
  const validResource = {
    uri: "ui://equaxis-demo/runtime-metrics",
    mimeType: "TEXT/HTML+MCP",
    html: "<div>Metrics Ready</div>",
    title: "运行指标\n卡片"
  };
  store.getState().openMcpAppInPreview(validResource);

  const afterOpen = store.getState();
  assert.deepEqual(afterOpen.activePreviewMcpApp, {
    uri: "ui://equaxis-demo/runtime-metrics",
    mimeType: "text/html+mcp",
    html: "<div>Metrics Ready</div>",
    title: "运行指标卡片"
  });
  assert.equal(afterOpen.sidebarView, "sessions");
  assert.equal(afterOpen.topMode, "code");
  assert.equal(afterOpen.openPanes.includes("preview"), true);
  assert.equal(afterOpen.minimizedPanes.includes("preview"), false);
  assert.equal(afterOpen.maximizedPane, null);
  // 废弃布局字段已收敛清理至现代 paneLayout，不再残留在 store 状态中
  assert.equal("rightPanelOpen" in afterOpen, false);
  assert.equal("rightTab" in afterOpen, false);
  assert.equal("terminalOpen" in afterOpen, false);

  // 4. 重复打开同一资源应产生新对象引用以便 AppPreviewPane 重新切回展示
  const firstRef = afterOpen.activePreviewMcpApp;
  store.getState().openMcpAppInPreview(validResource);
  assert.notEqual(store.getState().activePreviewMcpApp, firstRef);

  // 5. clearPreviewMcpApp 清空活跃预览资源
  store.getState().clearPreviewMcpApp?.();
  assert.equal(store.getState().activePreviewMcpApp, null);
});

test("ChatThreadPane 与 AppPreviewPane 保持安全沙箱边界与预览联动接线", () => {
  const chatThreadSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "ChatThreadPane.tsx"),
    "utf8"
  );
  const sharedChatSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "chat", "ChatMessageShared.tsx"),
    "utf8"
  );
  const appPreviewSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "AppPreviewPane.tsx"),
    "utf8"
  );

  // ChatThreadPane 通过 SharedToolCard 复用共享安全沙箱卡片，且共享卡片必须调用纯函数提取器并复用紧凑沙箱视图
  assert.match(chatThreadSrc, /<SharedToolCard\b/);
  assert.match(sharedChatSrc, /extractMcpAppResourcesFromToolOutput/);
  assert.match(sharedChatSrc, /<McpAppSandboxView[\s\S]*compact[\s\S]*maxHeight=\{420\}/);
  assert.match(sharedChatSrc, /openMcpAppInPreview/);
  assert.match(sharedChatSrc, /data-testid="chat-inline-mcp-app-toggle"/);
  assert.match(sharedChatSrc, /data-testid="chat-inline-mcp-app-expand-preview"/);
  assert.equal(/dangerouslySetInnerHTML|allow-same-origin/i.test(chatThreadSrc), false);
  assert.equal(/dangerouslySetInnerHTML|allow-same-origin/i.test(sharedChatSrc), false);

  // AppPreviewPane 必须监听 activePreviewMcpApp 并自动切入 McpAppSandboxView 自定义视图
  assert.match(appPreviewSrc, /activePreviewMcpApp/);
  assert.match(appPreviewSrc, /setSurfaceMode\("mcp-app"\)/);
  assert.match(appPreviewSrc, /setMcpSourceKind\("custom"\)/);
  assert.match(appPreviewSrc, /<McpAppSandboxView/);
});
