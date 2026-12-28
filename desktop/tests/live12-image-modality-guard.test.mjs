import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { loadModelCatalog } from "../../src/model-slots.mjs";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import { desktopRoot, loadMainModule, repoRoot } from "./load-main.mjs";

const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-live12-${process.pid}-`));

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // ignore temp cache cleanup failures
  }
});

let uiBundlePromise = null;
async function loadUiBundle() {
  if (!uiBundlePromise) {
    uiBundlePromise = (async () => {
      const outfile = path.join(cacheDir, "live12-ui.mjs");
      const res = await build({
        stdin: {
          contents: [
            'export { executeComposerSubmit, resolveComposerLiveSubmit } from "./src/renderer/components/composer/composer-submit.ts";',
            'export { ComposerAlertBanner } from "./src/renderer/components/composer/ComposerAlertBanner.tsx";'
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
        external: ["react", "react/*", "react-dom", "react-dom/*", "lucide-react", "zustand", "zustand/*"],
        logLevel: "silent"
      });
      assert.equal(res.errors.length, 0);
      return await import(pathToFileURL(outfile).href);
    })();
  }
  return await uiBundlePromise;
}

function makeTempFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eqx-live12-"));
  const homeDir = path.join(dir, "home");
  const cwd = path.join(dir, "ws");
  const agentDir = path.join(homeDir, ".equaxis", "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        bulong: {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:3425/v1",
          apiKey: "test-local-key",
          models: [
            { id: "DeepSeek-V4.1-Flash", name: "DeepSeek Text", input: ["text"] },
            { id: "GLM-5.3-Flash", name: "GLM Vision", input: ["text", "image"] },
            { id: "Legacy-No-Input", name: "Legacy Unknown" },
            { id: "Mixed-Garbage", name: "Mixed", input: ["text", "audio", "text"] }
          ]
        }
      }
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(agentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "bulong", defaultModel: "DeepSeek-V4.1-Flash" }),
    "utf8"
  );
  return { dir, homeDir, cwd, agentDir };
}

test("LIVE-12: modelsList、loadModelCatalog 与 model-config-service 保留 input 模态并正确处理未知/脏值", async (t) => {
  const { homeDir, cwd } = makeTempFixture(t);
  const { AgentBridge } = await loadMainModule("agent-bridge");
  const { EquaxisServices } = await loadMainModule("equaxis-services");
  const { NativeClient } = await loadMainModule("native-client");
  const { resolveModelInputModalities } = await loadMainModule("model-config-service");

  const catalog = loadModelCatalog(homeDir);
  assert.deepEqual(catalog.get("bulong")?.get("DeepSeek-V4.1-Flash")?.input, ["text"]);
  assert.deepEqual(catalog.get("bulong")?.get("GLM-5.3-Flash")?.input, ["text", "image"]);
  assert.equal(catalog.get("bulong")?.get("Legacy-No-Input")?.input, undefined);
  assert.deepEqual(catalog.get("bulong")?.get("Mixed-Garbage")?.input, ["text"]);

  assert.deepEqual(resolveModelInputModalities("bulong", "DeepSeek-V4.1-Flash", homeDir), ["text"]);
  assert.deepEqual(resolveModelInputModalities("bulong", "GLM-5.3-Flash", homeDir), ["text", "image"]);
  assert.equal(resolveModelInputModalities("bulong", "Legacy-No-Input", homeDir), undefined);

  const nativeClient = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: path.join(os.tmpdir(), "nonexistent-native.exe")
  });
  const services = new EquaxisServices({ repoRoot });
  const bridge = new AgentBridge({
    repoRoot,
    nativeClient,
    services,
    piAgentHomeDir: homeDir,
    settingsFile: path.join(homeDir, "settings.json")
  });
  t.after(async () => {
    await bridge.dispose();
    await nativeClient.dispose();
  });

  const models = await bridge.modelsList({ cwd });
  const textOnly = models.find((m) => m.provider === "bulong" && m.id === "DeepSeek-V4.1-Flash");
  const vision = models.find((m) => m.provider === "bulong" && m.id === "GLM-5.3-Flash");
  const legacy = models.find((m) => m.provider === "bulong" && m.id === "Legacy-No-Input");
  const mixed = models.find((m) => m.provider === "bulong" && m.id === "Mixed-Garbage");

  assert.deepEqual(textOnly?.input, ["text"]);
  assert.deepEqual(vision?.input, ["text", "image"]);
  assert.equal(legacy?.input, undefined);
  assert.deepEqual(mixed?.input, ["text"]);
});

test("LIVE-12: agentSend 与 askSideChat 在派发 Pi 前 fail-closed 拦截纯文本模型的图片附件", async (t) => {
  const { homeDir, cwd } = makeTempFixture(t);
  const { AgentBridge } = await loadMainModule("agent-bridge");
  const { EquaxisServices } = await loadMainModule("equaxis-services");
  const { NativeClient } = await loadMainModule("native-client");
  const { askSideChat } = await loadMainModule("desktop-extras");

  let backendCreateCount = 0;
  const promptCalls = [];
  const nativeClient = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: path.join(os.tmpdir(), "nonexistent-native.exe")
  });
  const services = new EquaxisServices({ repoRoot });
  const bridge = new AgentBridge({
    repoRoot,
    nativeClient,
    services,
    piAgentHomeDir: homeDir,
    settingsFile: path.join(homeDir, "settings.json"),
    backendFactory: () => {
      backendCreateCount += 1;
      let listener = null;
      return {
        kind: "pi",
        start: async () => {},
        stop: async () => {},
        isAlive: () => true,
        onEvent: (fn) => {
          listener = fn;
          return () => {
            listener = null;
          };
        },
        onExit: () => () => {},
        getState: async () => ({ isRunning: false }),
        setMode: async () => true,
        setModel: async () => {},
        setThinkingLevel: async () => "off",
        getAvailableModels: async () => [],
        prompt: async (payload) => {
          promptCalls.push(payload);
          queueMicrotask(() => listener?.({ sessionId: "spy", type: "agent_end" }));
          return { disposition: "started" };
        },
        abort: async () => {}
      };
    }
  });
  t.after(async () => {
    await bridge.dispose();
    await nativeClient.dispose();
  });

  const img = [{ type: "image", data: PNG_1X1_BASE64, mimeType: "image/png", name: "sample.png" }];

  // 1) 显式指定纯文本模型 + 图片 -> 在创建/调用 Pi 前直接拒绝（0 次后端创建，0 次 prompt）
  const rejected = await bridge.agentSend({
    sessionId: "s-live12-reject",
    cwd,
    message: "read code in image",
    permissionMode: "default",
    images: img,
    model: { provider: "bulong", modelId: "DeepSeek-V4.1-Flash" }
  });
  assert.equal(rejected.accepted, false);
  assert.match(rejected.error ?? "", /bulong\/DeepSeek-V4\.1-Flash/);
  assert.match(rejected.disposition ?? "", /text-only/i);
  assert.equal(backendCreateCount, 0);
  assert.equal(promptCalls.length, 0);

  // 2) 未显式传 model（回退默认主模型 bulong/DeepSeek-V4.1-Flash）+ 图片 -> 同样在派发前拒绝
  const rejectedDefault = await bridge.agentSend({
    sessionId: "s-live12-default-reject",
    cwd,
    message: "read default",
    permissionMode: "default",
    images: img
  });
  assert.equal(rejectedDefault.accepted, false);
  assert.match(rejectedDefault.error ?? "", /DeepSeek-V4\.1-Flash/);
  assert.equal(backendCreateCount, 0);
  assert.equal(promptCalls.length, 0);

  // 3) 同一纯文本模型无图片 -> 正常放行
  const textOk = await bridge.agentSend({
    sessionId: "s-live12-text-ok",
    cwd,
    message: "hello text only",
    permissionMode: "default",
    model: { provider: "bulong", modelId: "DeepSeek-V4.1-Flash" }
  });
  assert.equal(textOk.accepted, true);
  assert.equal(promptCalls.length, 1);

  // 4) 视觉模型 + 图片 -> 正常放行并完整保留图片载荷
  const visionOk = await bridge.agentSend({
    sessionId: "s-live12-vision-ok",
    cwd,
    message: "read captcha",
    permissionMode: "default",
    images: img,
    model: { provider: "bulong", modelId: "GLM-5.3-Flash" }
  });
  assert.equal(visionOk.accepted, true);
  assert.equal(promptCalls.length, 2);
  assert.equal(promptCalls[1].images?.length, 1);
  assert.equal(promptCalls[1].images?.[0].data, PNG_1X1_BASE64);

  // 5) 未声明 input 的旧配置模型 + 图片 -> 不误报，正常放行
  const legacyOk = await bridge.agentSend({
    sessionId: "s-live12-legacy-ok",
    cwd,
    message: "legacy image",
    permissionMode: "default",
    images: img,
    model: { provider: "bulong", modelId: "Legacy-No-Input" }
  });
  assert.equal(legacyOk.accepted, true);
  assert.equal(promptCalls.length, 3);
  assert.equal(promptCalls[2].images?.length, 1);

  // 6) Side Chat 在默认模型为纯文本时带图提问 -> 在拉起 cliRunner 前直接拦截
  let sideChatCliCalls = 0;
  const sideRes = await askSideChat(
    { cwd, question: "describe this image", mainContextSummary: "", images: img },
    {
      repoRoot,
      piAgentHomeDir: homeDir,
      settingsFile: path.join(homeDir, "settings.json"),
      nativeClient: { gitStatus: async () => ({ isRepo: false, files: [] }) },
      services: { harnessSnapshot: async () => null },
      cliRunner: async () => {
        sideChatCliCalls += 1;
        return "should not run";
      }
    }
  );
  assert.equal(sideChatCliCalls, 0);
  assert.equal(sideRes.degraded, true);
  assert.equal(sideRes.reason, "image_unsupported_by_text_only_model");
  assert.match(sideRes.reply, /bulong\/DeepSeek-V4\.1-Flash/);
});

test("LIVE-12 Renderer: 纯文本模型发图在入队/发送前阻断、保留草稿与图片并渲染 role=alert", async () => {
  const { executeComposerSubmit, resolveComposerLiveSubmit, ComposerAlertBanner } = await loadUiBundle();

  // resolveComposerLiveSubmit 必须从 liveState.models 补齐 activeModel.input
  const snap = resolveComposerLiveSubmit(
    () => ({
      activeSessionId: "s-1",
      sessions: [{ id: "s-1", isRunning: true }],
      streamingSessionIds: ["s-1"],
      settings: { code: { midTurnSendMode: "queue" } },
      composerDraft: "read image",
      composerDraftsBySession: {},
      composerAttachments: [],
      composerAttachmentsBySession: {},
      messagesBySession: {},
      reviewComments: [],
      reviewCommentsBySession: {},
      activeModel: { provider: "bulong", id: "DeepSeek-V4.1-Flash" },
      models: [
        { provider: "bulong", id: "DeepSeek-V4.1-Flash", name: "DeepSeek Text", input: ["text"] }
      ]
    }),
    {
      fallbackSessionId: "s-1",
      fallbackMidTurnSendMode: "queue",
      fallbackMessagesCount: 0,
      forceSteer: false
    }
  );
  assert.deepEqual(snap.liveActiveModelDescriptor?.input, ["text"]);

  const imageAttachment = {
    id: "att-img-1",
    kind: "image",
    name: "sample.png",
    size: 1024,
    mimeType: "image/png",
    data: PNG_1X1_BASE64,
    previewUrl: `data:image/png;base64,${PNG_1X1_BASE64}`
  };

  for (const locale of ["zh", "en"]) {
    let draft = "请识别图中验证码";
    let attachments = [imageAttachment];
    let submitError = null;
    let sendCalls = 0;
    let enqueueCalls = 0;

    const ok = await executeComposerSubmit({
      mode: "code",
      locale,
      isRunning: true,
      midTurnSendMode: "queue",
      activeSessionId: "s-1",
      activeMessagesCount: 1,
      composerDraft: draft,
      attachments,
      activeModel: snap.liveActiveModelDescriptor,
      reviewCommentsCount: 0,
      setComposerDraft: (v) => { draft = v; },
      setAttachments: (u) => { attachments = typeof u === "function" ? u(attachments) : u; },
      setAttachmentErrors: () => {},
      setSubmitError: (err) => { submitError = err; },
      closeMenus: () => {},
      sendPrompt: async () => { sendCalls += 1; return true; },
      enqueuePrompt: () => { enqueueCalls += 1; return true; },
      compactSession: async () => true,
      setPermissionMode: async () => {}
    });

    assert.equal(ok, false);
    assert.equal(sendCalls, 0);
    assert.equal(enqueueCalls, 0);
    assert.equal(draft, "请识别图中验证码", "draft must remain untouched");
    assert.equal(attachments.length, 1, "image attachment must remain untouched");
    assert.ok(submitError && submitError.includes("bulong/DeepSeek-V4.1-Flash"));

    const alertHtml = renderToStaticMarkup(
      React.createElement(ComposerAlertBanner, {
        kind: "submit",
        message: submitError,
        onDismiss: () => {}
      })
    );
    assert.ok(alertHtml.includes('role="alert"'));
    assert.ok(alertHtml.includes('data-testid="composer-submit-error"'));
    assert.ok(alertHtml.includes("bulong/DeepSeek-V4.1-Flash"));
  }

  // 视觉模型与未声明模态的旧模型均正常放行发送
  for (const model of [
    { provider: "bulong", id: "GLM-5.3-Flash", input: ["text", "image"] },
    { provider: "bulong", id: "Legacy-No-Input" }
  ]) {
    let sendCalls = 0;
    const ok = await executeComposerSubmit({
      mode: "code",
      locale: "en",
      activeSessionId: "s-2",
      activeMessagesCount: 0,
      composerDraft: "read image",
      attachments: [imageAttachment],
      activeModel: model,
      reviewCommentsCount: 0,
      setComposerDraft: () => {},
      setAttachments: () => {},
      setAttachmentErrors: () => {},
      setSubmitError: () => {},
      closeMenus: () => {},
      sendPrompt: async () => { sendCalls += 1; return true; },
      compactSession: async () => true,
      setPermissionMode: async () => {}
    });
    assert.equal(ok, true);
    assert.equal(sendCalls, 1);
  }
});
