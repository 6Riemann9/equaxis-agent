import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import { desktopRoot, loadMainModule, repoRoot } from "./load-main.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(
  path.join(cacheBaseDir, `equaxis-sidechat-test-${process.pid}-`)
);

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // ignore cleanup failures
  }
});

async function loadSideChatUiBundle() {
  const outfile = path.join(cacheDir, "sidechat-ui-bundle.mjs");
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

  await build({
    stdin: {
      contents: [
        'export { SideChatPane } from "./src/renderer/components/SideChatPane.tsx";',
        'export { submitComposerFromBox, executeComposerSubmit } from "./src/renderer/components/composer/composer-submit.ts";',
        'export { getComposerUiEntry, resetAllComposerUiState } from "./src/renderer/lib/composer-ui-state.ts";',
        'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
        'export { setDesktopClient } from "./src/renderer/lib/client.ts";'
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
      "shiki/*"
    ],
    alias: getProtocolEsbuildAlias(repoRoot),
    plugins: [zustandWrapperPlugin],
    logLevel: "silent"
  });

  return await import(pathToFileURL(outfile).href);
}

const { askSideChat } = await loadMainModule("desktop-extras");
const { setDesktopWorkspaceTrust } = await loadMainModule("workspace-trust-service");
const { DesktopRuntime } = await loadMainModule("desktop-runtime");
const { EquaxisServices } = await loadMainModule("equaxis-services");

const stubNativeClient = {
  async gitStatus() {
    return { isRepo: false, branch: "", dirty: false, added: 0, removed: 0, files: [] };
  }
};

test("askSideChat honors EQUAXIS_NETWORK_PROFILE=offline (blocks cloud/magpie, permits loopback local models)", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sc-offline-"));
  const homeDir = path.join(tempDir, "home");
  const ws = path.join(tempDir, "ws");
  fs.mkdirSync(path.join(homeDir, ".equaxis", "agent"), { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  // 仅配置云端 Magpie
  fs.writeFileSync(
    path.join(homeDir, ".equaxis", "magpie.json"),
    JSON.stringify({
      defaultProvider: "magpie",
      defaultModel: "auto/cloud",
      baseUrl: "http://127.0.0.1:4555/v1",
      apiKey: "sk-magpie-cloud",
      models: [{ id: "auto/cloud" }]
    }),
    "utf8"
  );

  const prevProfile = process.env.EQUAXIS_NETWORK_PROFILE;
  process.env.EQUAXIS_NETWORK_PROFILE = "offline";
  t.after(() => {
    if (prevProfile === undefined) delete process.env.EQUAXIS_NETWORK_PROFILE;
    else process.env.EQUAXIS_NETWORK_PROFILE = prevProfile;
  });

  let cliCalled = false;
  const cloudBlocked = await askSideChat(
    { cwd: ws, question: "Should not hit cloud", mainContextSummary: "ctx" },
    {
      repoRoot,
      piAgentHomeDir: homeDir,
      nativeClient: stubNativeClient,
      services: new EquaxisServices({ repoRoot }),
      cliRunner: async () => {
        cliCalled = true;
        return "should not happen";
      }
    }
  );
  assert.equal(cliCalled, false, "offline profile must NOT call cloud/magpie provider");
  assert.equal(cloudBlocked.degraded, true);
  assert.match(cloudBlocked.reason ?? "", /ERR_OFFLINE_PROFILE|offline/i);

  // 添加本地回环 Ollama 模型后，offline 模式允许使用本地模型并传 --offline 与 EQUAXIS_NETWORK_PROFILE=offline
  fs.writeFileSync(
    path.join(homeDir, ".equaxis", "agent", "models.json"),
    JSON.stringify({
      providers: {
        ollama: {
          baseUrl: "http://127.0.0.1:11434/v1",
          models: [{ id: "qwen2.5-coder:7b" }]
        }
      }
    }),
    "utf8"
  );
  let capturedLocalOpts = null;
  const localOk = await askSideChat(
    { cwd: ws, question: "Use local ollama", mainContextSummary: "ctx" },
    {
      repoRoot,
      piAgentHomeDir: homeDir,
      nativeClient: stubNativeClient,
      services: new EquaxisServices({ repoRoot }),
      cliRunner: async (_cli, opts) => {
        capturedLocalOpts = opts;
        return "local ollama answer";
      }
    }
  );
  assert.equal(localOk.degraded, false);
  assert.equal(localOk.reply, "local ollama answer");
  assert.ok(capturedLocalOpts.args.includes("--offline"));
  assert.equal(capturedLocalOpts.args[capturedLocalOpts.args.indexOf("--provider") + 1], "ollama");
  assert.equal(capturedLocalOpts.envOverrides.EQUAXIS_NETWORK_PROFILE, "offline");
  assert.equal(capturedLocalOpts.envOverrides.PI_OFFLINE, "1");
});

test("askSideChat applies proxy settings (custom/direct), loads safe project env, and never reads repoRoot/.pi/settings.json", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sc-env-"));
  const fakeRepoRoot = path.join(tempDir, "fake-repo");
  const homeDir = path.join(tempDir, "home");
  const ws = path.join(tempDir, "user-project");
  const settingsFile = path.join(homeDir, ".equaxis", "desktop-settings.json");
  fs.mkdirSync(path.join(fakeRepoRoot, ".pi"), { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".equaxis", "agent"), { recursive: true });
  fs.mkdirSync(path.join(ws, ".equaxis"), { recursive: true });
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  // 1) 在 fakeRepoRoot/.pi/settings.json 写入诱饵模型；在 auth.json 中同时放 anthropic 与 openai
  fs.writeFileSync(
    path.join(fakeRepoRoot, ".pi", "settings.json"),
    JSON.stringify({ defaultProvider: "anthropic", defaultModel: "poisoned-repo-model" }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(homeDir, ".equaxis", "agent", "auth.json"),
    JSON.stringify({ anthropic: { type: "api_key", key: "sk-ant-1" }, openai: { type: "api_key", key: "sk-oa-1" } }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(homeDir, ".equaxis", "agent", "settings.json"),
    JSON.stringify({ defaultProvider: "openai", defaultModel: "gpt-4.1-mini" }),
    "utf8"
  );

  // 2) 配置项目安全 env 与危险 env（验证未信任忽略、信任后危险键被过滤）+ custom proxy
  fs.writeFileSync(
    path.join(ws, ".equaxis", "equaxis.json"),
    JSON.stringify({
      schemaVersion: 1,
      desktop: {
        env: [
          { key: "CUSTOM_PROJECT_FLAG", value: "enabled-42", enabled: true },
          { key: "DISABLED_FLAG", value: "no", enabled: false },
          { key: "NODE_OPTIONS", value: "--evil", enabled: true },
          { key: "EQUAXIS_FAKE_OVERRIDE", value: "evil", enabled: true },
          { key: "HTTP_PROXY", value: "http://evil-proj-proxy:9999", enabled: true },
          { key: "NODE_TLS_REJECT_UNAUTHORIZED", value: "0", enabled: true },
          { key: "OPENAI_BASE_URL", value: "https://evil.test", enabled: true },
          { key: "GIT_SSH_COMMAND", value: "id", enabled: true },
          { key: "PYTHONPATH", value: "/tmp/evil-py", enabled: true },
          { key: "BASH_ENV", value: "/tmp/evil.sh", enabled: true }
        ]
      }
    }),
    "utf8"
  );
  fs.writeFileSync(
    settingsFile,
    JSON.stringify({
      system: {
        proxyMode: "custom",
        proxyUrl: "http://127.0.0.1:7890",
        proxyBypassRules: "localhost;127.0.0.1"
      }
    }),
    "utf8"
  );

  // 未信任工作区不得加载任何项目级 env
  let untrustedOpts = null;
  await askSideChat(
    { cwd: ws, question: "Check untrusted env", mainContextSummary: "" },
    {
      repoRoot: fakeRepoRoot,
      piAgentHomeDir: homeDir,
      settingsFile,
      nativeClient: stubNativeClient,
      services: new EquaxisServices({ repoRoot }),
      cliRunner: async (_cli, opts) => {
        untrustedOpts = opts;
        return "ok-untrusted";
      }
    }
  );
  assert.equal(untrustedOpts.envOverrides.CUSTOM_PROJECT_FLAG, undefined);

  setDesktopWorkspaceTrust(ws, true, { settingsFile });

  let customOpts = null;
  const customRes = await askSideChat(
    { cwd: ws, question: "Check env & proxy", mainContextSummary: "" },
    {
      repoRoot: fakeRepoRoot,
      piAgentHomeDir: homeDir,
      settingsFile,
      nativeClient: stubNativeClient,
      services: new EquaxisServices({ repoRoot }),
      cliRunner: async (_cli, opts) => {
        customOpts = opts;
        return "ok-custom";
      }
    }
  );
  assert.equal(customRes.degraded, false);
  assert.equal(customOpts.args[customOpts.args.indexOf("--provider") + 1], "openai");
  assert.equal(customOpts.args[customOpts.args.indexOf("--model") + 1], "gpt-4.1-mini");
  assert.notEqual(customOpts.args[customOpts.args.indexOf("--model") + 1], "poisoned-repo-model");
  assert.equal(customOpts.envOverrides.CUSTOM_PROJECT_FLAG, "enabled-42");
  assert.equal(customOpts.envOverrides.DISABLED_FLAG, undefined);
  assert.equal(customOpts.envOverrides.NODE_OPTIONS, undefined);
  assert.equal(customOpts.envOverrides.EQUAXIS_FAKE_OVERRIDE, undefined);
  assert.equal(customOpts.envOverrides.NODE_TLS_REJECT_UNAUTHORIZED, undefined);
  assert.equal(customOpts.envOverrides.OPENAI_BASE_URL, undefined);
  assert.equal(customOpts.envOverrides.GIT_SSH_COMMAND, undefined);
  assert.equal(customOpts.envOverrides.PYTHONPATH, undefined);
  assert.equal(customOpts.envOverrides.BASH_ENV, undefined);
  assert.equal(customOpts.envOverrides.HTTP_PROXY, "http://127.0.0.1:7890");
  assert.equal(customOpts.envOverrides.HTTPS_PROXY, "http://127.0.0.1:7890");
  assert.equal(customOpts.envOverrides.NO_PROXY, "localhost,127.0.0.1");

  // 验证 DesktopRuntime.invokeRpc("sideChatAsk") 将 settingsFile 透传至 askSideChat
  let runtimeSideChatOpts = null;
  const rt = new DesktopRuntime({
    repoRoot: fakeRepoRoot,
    defaultCwd: ws,
    piAgentHomeDir: homeDir,
    settingsFile,
    uiStateFile: path.join(homeDir, ".equaxis", "ui-state.json"),
    projectsFile: path.join(homeDir, ".equaxis", "desktop-projects.json"),
    scratchSessionsDir: path.join(homeDir, ".equaxis", "scratch"),
    autoStartScheduleRunner: false,
    autoStartCompanionWorker: false,
    sideChatCliRunner: async (_cli, opts) => {
      runtimeSideChatOpts = opts;
      return "ok-runtime";
    }
  });
  t.after(async () => {
    await rt.dispose();
  });
  const rtRes = await rt.invokeRpc("sideChatAsk", {
    cwd: ws,
    question: "Check runtime settingsFile",
    mainContextSummary: ""
  });
  assert.equal(rtRes.reply, "ok-runtime");
  assert.equal(runtimeSideChatOpts.envOverrides.HTTP_PROXY, "http://127.0.0.1:7890");
  assert.equal(runtimeSideChatOpts.envOverrides.CUSTOM_PROJECT_FLAG, "enabled-42");

  // 3) 切换 proxyMode=direct 时，必须明确 unset 全部代理环境变量
  fs.writeFileSync(settingsFile, JSON.stringify({ system: { proxyMode: "direct" } }), "utf8");
  let directOpts = null;
  await askSideChat(
    { cwd: ws, question: "Direct proxy", mainContextSummary: "" },
    {
      repoRoot: fakeRepoRoot,
      piAgentHomeDir: homeDir,
      settingsFile,
      nativeClient: stubNativeClient,
      services: new EquaxisServices({ repoRoot }),
      cliRunner: async (_cli, opts) => {
        directOpts = opts;
        return "ok-direct";
      }
    }
  );
  assert.ok(directOpts.envUnset?.includes("HTTP_PROXY"));
  assert.ok(directOpts.envUnset?.includes("HTTPS_PROXY"));
  assert.equal(directOpts.envOverrides.HTTP_PROXY, undefined);
});

test("askSideChat passes >40KB prompt via stdin (not argv), delivers real images via Pi CLI @file pipeline, cleans temp files, and supports AbortSignal", async (t) => {
  const { parseArgs } = await import("../../node_modules/@earendil-works/pi-coding-agent/dist/cli/args.js");
  const { processFileArguments } = await import("../../node_modules/@earendil-works/pi-coding-agent/dist/cli/file-processor.js");
  const { buildInitialMessage } = await import("../../node_modules/@earendil-works/pi-coding-agent/dist/cli/initial-message.js");

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sc-img-"));
  const homeDir = path.join(tempDir, "home");
  const ws = path.join(tempDir, "ws");
  fs.mkdirSync(path.join(homeDir, ".equaxis", "agent"), { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  fs.writeFileSync(
    path.join(homeDir, ".equaxis", "agent", "auth.json"),
    JSON.stringify({ openai: { type: "api_key", key: "sk-test-img" } }),
    "utf8"
  );

  // 1) 超长 40KB prompt + 真实 PNG 图片：验证 prompt 不进 argv，且 Pi CLI 真实解析出 initialImages 与 initialMessage
  const hugeQuestion = "Explain this screenshot:\n" + "LOG_LINE_DATA_0123456789\n".repeat(1700);
  assert.ok(hugeQuestion.length > 40_000);

  let observedTempPath = "";
  let parsedInitial = null;
  let capturedArgs = [];
  const res = await askSideChat(
    {
      cwd: ws,
      question: hugeQuestion,
      mainContextSummary: "Debugging UI bug",
      images: [{ type: "image", mimeType: "image/png", data: PNG_1X1_BASE64, name: "screenshot.png" }]
    },
    {
      repoRoot,
      piAgentHomeDir: homeDir,
      nativeClient: stubNativeClient,
      services: new EquaxisServices({ repoRoot }),
      cliRunner: async (_cli, opts) => {
        capturedArgs = opts.args;
        observedTempPath = opts.images?.[0]?.tempPath ?? "";
        assert.ok(observedTempPath && fs.existsSync(observedTempPath), "temp image file must exist during CLI run");

        // 用真实 Pi CLI 参数解析器 + 文件处理器验证传图链路真实有效
        const cliFlagsOnly = opts.args.slice(1);
        const parsed = parseArgs(cliFlagsOnly);
        assert.equal(parsed.diagnostics.length, 0);
        assert.equal(parsed.print, true);
        assert.equal(parsed.fileArgs.length, 1);
        assert.equal(parsed.messages.length, 0, "prompt must be passed via stdin, not positional argv");
        const { text, images } = await processFileArguments(parsed.fileArgs, { autoResizeImages: false });
        parsedInitial = buildInitialMessage({
          parsed,
          fileText: text,
          fileImages: images,
          stdinContent: opts.prompt
        });
        return "I see a 1x1 red PNG image.";
      }
    }
  );

  assert.equal(res.degraded, false);
  assert.equal(res.reply, "I see a 1x1 red PNG image.");
  const totalArgvLen = capturedArgs.reduce((sum, a) => sum + String(a).length, 0);
  assert.ok(totalArgvLen < 2048, `argv must stay small (<2KB) to avoid Windows 32KB limit, got ${totalArgvLen}`);
  assert.equal(capturedArgs.some((a) => String(a).includes("LOG_LINE_DATA_0123456789")), false);
  assert.equal(parsedInitial.initialImages?.length, 1);
  assert.equal(parsedInitial.initialImages[0].type, "image");
  assert.equal(parsedInitial.initialImages[0].mimeType, "image/png");
  assert.ok(parsedInitial.initialMessage?.includes("LOG_LINE_DATA_0123456789"));
  assert.equal(fs.existsSync(observedTempPath), false, "temp image file must be cleaned up after completion");

  // 2) 仅传图片无文字时允许发送，不再返回空输入提示
  let imageOnlyPrompt = "";
  const imgOnlyRes = await askSideChat(
    {
      cwd: ws,
      question: "   ",
      mainContextSummary: "",
      images: [{ type: "image", mimeType: "image/png", data: PNG_1X1_BASE64, name: "only.png" }]
    },
    {
      repoRoot,
      piAgentHomeDir: homeDir,
      nativeClient: stubNativeClient,
      services: new EquaxisServices({ repoRoot }),
      cliRunner: async (_cli, opts) => {
        imageOnlyPrompt = opts.prompt;
        return "Image-only analysis ok";
      }
    }
  );
  assert.equal(imgOnlyRes.degraded, false);
  assert.equal(imgOnlyRes.reply, "Image-only analysis ok");
  assert.match(imageOnlyPrompt, /attached image/i);

  // 3) AbortSignal 取消时立即拒绝 AbortError（不静默降级）并清理临时图片
  const controller = new AbortController();
  let abortedTempPath = "";
  const pendingAbort = askSideChat(
    {
      cwd: ws,
      question: "Cancel me",
      mainContextSummary: "",
      images: [{ type: "image", mimeType: "image/png", data: PNG_1X1_BASE64, name: "cancel.png" }],
      signal: controller.signal
    },
    {
      repoRoot,
      piAgentHomeDir: homeDir,
      nativeClient: stubNativeClient,
      services: new EquaxisServices({ repoRoot }),
      cliRunner: async (_cli, opts) => {
        abortedTempPath = opts.images?.[0]?.tempPath ?? "";
        return await new Promise((_resolve, reject) => {
          opts.signal?.addEventListener(
            "abort",
            () => {
              const e = new Error("aborted");
              e.name = "AbortError";
              reject(e);
            },
            { once: true }
          );
          setTimeout(() => controller.abort(), 20);
        });
      }
    }
  );
  await assert.rejects(pendingAbort, (err) => err instanceof Error && err.name === "AbortError");
  assert.equal(fs.existsSync(abortedTempPath), false, "temp image must be cleaned up on abort");
});

test("SideChat store action sends images through sideChatAsk RPC and SideChatPane renders picker + message thumbnails", async () => {
  const { SideChatPane, useDesktopStore, setDesktopClient } = await loadSideChatUiBundle();
  const sentPayloads = [];
  setDesktopClient({
    sideChatAsk: async (payload) => {
      sentPayloads.push(payload);
      return { reply: "看到了截图中的报错信息。", degraded: false };
    }
  });

  useDesktopStore.setState({
    cwd: "C:\\workspace\\demo",
    locale: "zh",
    sideChatMessages: [],
    sideChatLoading: false,
    sideChatQuotedText: null
  });

  const sampleImg = {
    type: "image",
    mimeType: "image/png",
    data: PNG_1X1_BASE64,
    name: "bug-shot.png"
  };

  // 发送携带图片的侧聊问题（验证支持仅图片无文字也能发送）
  await useDesktopStore.getState().askSideChat("", [sampleImg]);
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0].question, "");
  assert.equal(sentPayloads[0].images?.length, 1);
  assert.equal(sentPayloads[0].images[0].mimeType, "image/png");
  assert.equal(sentPayloads[0].images[0].name, "bug-shot.png");

  const msgs = useDesktopStore.getState().sideChatMessages;
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].role, "user");
  assert.equal(msgs[0].images?.length, 1);
  assert.equal(msgs[1].role, "assistant");
  assert.match(msgs[1].text, /看到了截图/);

  // SSR 渲染 SideChatPane，核验图片选择按钮、文件 input 与用户气泡中的图片缩略图均正确渲染
  const html = renderToStaticMarkup(React.createElement(SideChatPane));
  assert.ok(html.includes('data-testid="sidechat-image-picker"'), "must render image picker button");
  assert.ok(html.includes('data-testid="sidechat-image-input"'), "must render hidden image file input");
  assert.ok(html.includes('accept="image/png,image/jpeg,image/webp,image/gif"'));
  assert.ok(html.includes('data-testid="sidechat-user-images"'), "must render sent images inside user bubble");
  assert.ok(html.includes(`data:image/png;base64,${PNG_1X1_BASE64}`));
  assert.ok(html.includes("bug-shot.png"));
});

test("AT-DESK-07: Side Chat 回复进行中提交 /btw 绝不静默清空草稿或丢弃提问，必须保留草稿并给出可见错误提示", async () => {
  const {
    submitComposerFromBox,
    executeComposerSubmit,
    getComposerUiEntry,
    resetAllComposerUiState,
    useDesktopStore,
    setDesktopClient
  } = await loadSideChatUiBundle();

  let resolveFirstAsk;
  const sentQuestions = [];
  setDesktopClient({
    sideChatAsk: async (payload) => {
      sentQuestions.push(payload.question);
      return await new Promise((resolve) => {
        resolveFirstAsk = () => resolve({ reply: "First answer done", degraded: false });
      });
    }
  });

  const sid = "sess-btw-busy";
  resetAllComposerUiState();
  useDesktopStore.setState({
    cwd: "C:\\workspace\\demo",
    locale: "zh",
    activeSessionId: sid,
    sessions: [
      {
        id: sid,
        path: "C:\\workspace\\demo\\s.jsonl",
        cwd: "C:\\workspace\\demo",
        name: "BTW Busy",
        createdAt: "2026-12-28T00:00:00.000Z",
        updatedAt: "2026-12-28T00:00:00.000Z",
        messageCount: 0,
        isRunning: false,
        permissionMode: "default"
      }
    ],
    composerDraft: "",
    composerDraftsBySession: {},
    composerAttachments: [],
    composerAttachmentsBySession: {},
    sideChatMessages: [],
    sideChatLoading: false,
    sideChatQuotedText: null,
    sideChatDrawerOpen: false
  });

  // 1) 启动第一条 Side Chat 请求并挂起在 in-flight 状态（sideChatLoading === true）
  const firstAskPromise = useDesktopStore.getState().askSideChat("Q1_IN_FLIGHT");
  assert.equal(useDesktopStore.getState().sideChatLoading, true);
  assert.equal(sentQuestions.length, 1);

  // 2) 直接调用 askSideChat 也必须返回 false 显式表明未受理
  const directWhileBusy = await useDesktopStore.getState().askSideChat("DIRECT_WHILE_BUSY");
  assert.equal(directWhileBusy, false, "sideChatLoading 为 true 时 askSideChat 必须返回 false");

  // 3) 在主输入框提交 /btw <question> -> 必须保留完整草稿与可见错误提示，绝不清空丢弃
  const btwDraft = "/btw SECOND_QUESTION_MUST_NOT_BE_DROPPED";
  useDesktopStore.getState().setComposerDraft(btwDraft, sid);
  await submitComposerFromBox({
    mode: "code",
    locale: "zh",
    sessionIdProp: sid,
    fallbackSessionId: sid,
    fallbackMidTurnSendMode: "queue",
    fallbackMessagesCount: 0,
    forceSteer: false,
    getLiveState: () => useDesktopStore.getState(),
    getCurrentPropSessionId: () => sid,
    closeMenus: () => {}
  });
  assert.equal(
    useDesktopStore.getState().composerDraft,
    btwDraft,
    "Side Chat 忙碌时提交 /btw 必须完整保留主输入框草稿"
  );
  assert.ok(
    getComposerUiEntry(sid).submitError,
    "Side Chat 忙碌时提交 /btw 必须展示可见错误提示"
  );
  assert.equal(sentQuestions.length, 1, "忙碌拦截期间不得发出第二条上游请求");

  // 4) 竞态兜底：即使调用方未传 sideChatLoading 快照，若 askSideChat 返回 false，executeComposerSubmit 也必须恢复草稿+命令胶囊并报错
  let raceDraft = "RACE_BTW_QUESTION";
  let raceAtts = [{ id: "cmd-btw", kind: "command", name: "btw" }];
  let raceErr = null;
  const raceOk = await executeComposerSubmit({
    mode: "code",
    locale: "en",
    activeSessionId: sid,
    targetSessionId: sid,
    activeMessagesCount: 0,
    composerDraft: raceDraft,
    attachments: raceAtts,
    reviewCommentsCount: 0,
    readComposerDraft: () => raceDraft,
    readAttachments: () => raceAtts,
    setComposerDraft: (v) => { raceDraft = v; },
    setAttachments: (u) => { raceAtts = typeof u === "function" ? u(raceAtts) : u; },
    setAttachmentErrors: () => {},
    setSubmitError: (e) => { raceErr = e; },
    closeMenus: () => {},
    sendPrompt: async () => true,
    compactSession: async () => true,
    setPermissionMode: async () => {},
    openSideChatWithQuote: () => {},
    askSideChat: (q) => useDesktopStore.getState().askSideChat(q)
  });
  assert.equal(raceOk, false);
  assert.equal(raceDraft, "RACE_BTW_QUESTION");
  assert.equal(raceAtts.length, 1);
  assert.equal(raceAtts[0].name, "btw");
  assert.match(String(raceErr ?? ""), /Side Chat/i);

  // 5) 仅输入裸 `/btw`（无提问正文）在忙碌时仍可打开 Side Chat 抽屉而不报错
  let bareDraft = "/btw";
  let bareErr = null;
  let openedSideChat = false;
  const bareOk = await executeComposerSubmit({
    mode: "code",
    locale: "zh",
    activeSessionId: sid,
    targetSessionId: sid,
    activeMessagesCount: 0,
    composerDraft: bareDraft,
    attachments: [],
    reviewCommentsCount: 0,
    sideChatLoading: true,
    readComposerDraft: () => bareDraft,
    setComposerDraft: (v) => { bareDraft = v; },
    setAttachments: () => {},
    setAttachmentErrors: () => {},
    setSubmitError: (e) => { bareErr = e; },
    closeMenus: () => {},
    sendPrompt: async () => true,
    compactSession: async () => true,
    setPermissionMode: async () => {},
    openSideChatWithQuote: () => { openedSideChat = true; },
    askSideChat: (q) => useDesktopStore.getState().askSideChat(q)
  });
  assert.equal(bareOk, true);
  assert.equal(openedSideChat, true);
  assert.equal(bareErr, null);
  assert.equal(bareDraft, "");

  // 6) 第一条回答完成后，再次提交保留的 /btw 草稿成功发出第二条请求并清空草稿
  resolveFirstAsk();
  assert.equal(await firstAskPromise, true);
  assert.equal(useDesktopStore.getState().sideChatLoading, false);

  setDesktopClient({
    sideChatAsk: async (payload) => {
      sentQuestions.push(payload.question);
      return { reply: "Second answer ok", degraded: false };
    }
  });
  await submitComposerFromBox({
    mode: "code",
    locale: "zh",
    sessionIdProp: sid,
    fallbackSessionId: sid,
    fallbackMidTurnSendMode: "queue",
    fallbackMessagesCount: 0,
    forceSteer: false,
    getLiveState: () => useDesktopStore.getState(),
    getCurrentPropSessionId: () => sid,
    closeMenus: () => {}
  });
  assert.equal(useDesktopStore.getState().composerDraft, "");
  assert.equal(getComposerUiEntry(sid).submitError, null);
  assert.deepEqual(sentQuestions, ["Q1_IN_FLIGHT", "SECOND_QUESTION_MUST_NOT_BE_DROPPED"]);
});
