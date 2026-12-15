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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const tmpDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-voice-tts-${process.pid}-`));

let compiledPromise = null;

async function loadModules() {
  if (!compiledPromise) {
    compiledPromise = (async () => {
      const mainOut = path.join(tmpDir, "desktop-settings.mjs");
      const splitterOut = path.join(tmpDir, "tts-text-splitter.mjs");
      const uiOut = path.join(tmpDir, "tts-ui.mjs");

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

      await Promise.all([
        build({
          entryPoints: [path.join(desktopRoot, "src", "main", "desktop-settings.ts")],
          outfile: mainOut,
          bundle: true,
          platform: "node",
          format: "esm",
          target: "node22",
          alias: getProtocolEsbuildAlias(repoRoot),
          external: ["electron", "ws", "@earendil-works/*", "fsevents"],
          logLevel: "silent"
        }),
        build({
          entryPoints: [path.join(desktopRoot, "src", "renderer", "lib", "tts-text-splitter.ts")],
          outfile: splitterOut,
          bundle: true,
          platform: "neutral",
          format: "esm",
          target: "node22",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          logLevel: "silent"
        }),
        build({
          stdin: {
            contents: [
              'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
              'export { VoiceTtsSettingsSection } from "./src/renderer/components/settings/VoiceTtsSettingsSection.tsx";',
              'export { AssistantMessageActionBar } from "./src/renderer/components/chat/ChatMessageActionBar.tsx";',
              'export { ComposerTtsButton } from "./src/renderer/components/composer/ComposerVoiceControls.tsx";',
              'export { desktopTtsPlayer, DesktopTtsPlayer, TTS_UNAVAILABLE_COOLDOWN_MS, isTtsNetworkUnavailableError } from "./src/renderer/lib/tts-player.ts";'
            ].join("\n"),
            resolveDir: desktopRoot,
            loader: "ts"
          },
          outfile: uiOut,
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
            "zustand/*"
          ],
          plugins: [zustandWrapperPlugin],
          logLevel: "silent"
        })
      ]);

      const [settingsMod, splitterMod, uiMod] = await Promise.all([
        import(pathToFileURL(mainOut).href),
        import(pathToFileURL(splitterOut).href),
        import(pathToFileURL(uiOut).href)
      ]);
      return { settingsMod, splitterMod, uiMod };
    })();
  }
  return await compiledPromise;
}

after(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: 临时构建目录清理失败时静默忽略
  }
});

test("Desktop TTS 默认配置、安全端点校验与持久化读写正常", async (t) => {
  const { settingsMod } = await loadModules();
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-tts-settings-"));
  t.after(() => fs.rmSync(tempHome, { recursive: true, force: true }));

  const settingsFile = path.join(tempHome, "desktop-settings.json");
  const initial = settingsMod.readDesktopSettings(settingsFile);
  assert.equal(initial.tts.enabled, true);
  assert.equal(initial.tts.autoRead, true);
  assert.equal(initial.tts.endpoint, "http://127.0.0.1:8881");
  assert.equal(initial.tts.voice, "小e");
  assert.equal(initial.tts.useIcl, true);
  assert.equal(initial.tts.temperature, 0.8);

  const updated = settingsMod.updateDesktopSettings(
    {
      tts: {
        endpoint: "http://localhost:8880/",
        voice: "步非烟",
        useIcl: false,
        temperature: 2.8
      }
    },
    settingsFile
  );
  assert.equal(updated.tts.endpoint, "http://localhost:8880");
  assert.equal(updated.tts.voice, "步非烟");
  assert.equal(updated.tts.useIcl, false);
  assert.equal(updated.tts.temperature, 1.5);

  assert.throws(
    () => settingsMod.updateDesktopSettings({ tts: { endpoint: "http://example.com:8880" } }, settingsFile),
    /Insecure HTTP/i
  );
  assert.throws(
    () => settingsMod.updateDesktopSettings({ tts: { endpoint: "javascript:alert(1)" } }, settingsFile),
    /Unsupported/i
  );
});

test("TtsSentenceBuffer 能跨增量剥离 think 与代码块并正确按句切分", async () => {
  const { splitterMod } = await loadModules();
  const { TtsSentenceBuffer, splitTextForSpeech, cleanSpeechSegment } = splitterMod;

  const buf = new TtsSentenceBuffer();
  const emitted = [];
  const deltas = [
    "<thi",
    "nk>先分析一下内部思路，不该读出来。</th",
    "ink>这么晚还不睡呀，",
    "是在想我，还是留着门呢？\n```python\nprint('hello')\n```",
    "\n顺便看看 [本地文档](http://",
    "127.0.0.1:8880) 和 v0.3.0 更新吧"
  ];
  for (const d of deltas) {
    emitted.push(...buf.push(d));
  }
  emitted.push(...buf.flush());

  const joined = emitted.join(" ");
  assert.equal(joined.includes("内部思路"), false, "不应包含 think 块内容");
  assert.equal(joined.includes("print"), false, "不应包含代码块内容");
  assert.equal(joined.includes("127.0.0.1:8880"), false, "不应包含链接 URL");
  assert.ok(joined.includes("这么晚还不睡呀"), "首句文本应完整保留");
  assert.ok(joined.includes("本地文档"), "Markdown 链接可读文字应保留");
  assert.ok(joined.includes("v0.3.0"), "版本号中的小数点不应误截断");

  const whole = splitTextForSpeech("**加粗提示**：第一句。第二句！\n> 引用正文");
  assert.equal(whole.length >= 2, true);
  assert.equal(cleanSpeechSegment("### --- "), "");
});

test("TtsSentenceBuffer 保护 Fish Audio S2-Pro 含逗号方括号内联标签不被劈断", async () => {
  const { splitterMod } = await loadModules();
  const { TtsSentenceBuffer } = splitterMod;

  const buf = new TtsSentenceBuffer();
  const emitted = [];
  for (const d of [
    "[whisper][shy, brea",
    "thy]主人，这么晚还不睡呀？[desperate, high-",
    "pitched]啊——！"
  ]) {
    emitted.push(...buf.push(d));
  }
  emitted.push(...buf.flush());

  const joined = emitted.join(" | ");
  assert.ok(joined.includes("[whisper][shy, breathy]主人"), `不应劈开内联标签: ${joined}`);
  assert.ok(joined.includes("[desperate, high-pitched]啊"), `不应劈开高昂标签: ${joined}`);
});

test("TtsSentenceBuffer 与 cleanSpeechSegment 保留 Irodori 尖括号作用域标签并剥离行首引用", async () => {
  const { splitterMod } = await loadModules();
  const { TtsSentenceBuffer, cleanSpeechSegment } = splitterMod;

  assert.equal(cleanSpeechSegment("> 引用正文"), "引用正文");
  assert.equal(
    cleanSpeechSegment("<soft>[tender, breathy]おかえりなさい。</soft>"),
    "<soft>[tender, breathy]おかえりなさい。</soft>"
  );

  const buf = new TtsSentenceBuffer();
  const emitted = [];
  for (const d of [
    "<whisper>ねえ、起き",
    "てる？</whisper>",
    "<soft>[tender, breathy]おかえりなさい。</soft>"
  ]) {
    emitted.push(...buf.push(d));
  }
  emitted.push(...buf.flush());

  const joined = emitted.join(" | ");
  assert.ok(joined.includes("<whisper>ねえ、起きてる？</whisper>"), `应保留闭合 whisper 标签: ${joined}`);
  assert.ok(
    joined.includes("<soft>[tender, breathy]おかえりなさい。</soft>"),
    `应保留 soft 标签及内部文本: ${joined}`
  );
});

test("VoiceTtsSettingsSection、AssistantMessageActionBar 与 ComposerTtsButton 在 SSR 下渲染完整", async () => {
  const { uiMod } = await loadModules();
  const {
    useDesktopStore,
    VoiceTtsSettingsSection,
    AssistantMessageActionBar,
    ComposerTtsButton
  } = uiMod;

  const prevSettings = useDesktopStore.getState().settings;
  useDesktopStore.setState({
    settings: {
      ...prevSettings,
      appearance: { ...prevSettings.appearance, locale: "zh" },
      tts: {
        enabled: true,
        autoRead: true,
        endpoint: "http://127.0.0.1:8881",
        voice: "小e",
        useIcl: true,
        temperature: 0.8
      }
    }
  });

  const sectionHtml = renderToStaticMarkup(React.createElement(VoiceTtsSettingsSection));
  assert.ok(sectionHtml.includes('data-testid="tts-endpoint-input"'));
  assert.ok(sectionHtml.includes('placeholder="http://127.0.0.1:8881"'));
  assert.ok(sectionHtml.includes('data-testid="tts-refresh-voices-btn"'));
  assert.ok(sectionHtml.includes('data-testid="tts-voice-select"'));
  assert.ok(sectionHtml.includes('data-testid="tts-temperature-slider"'));
  assert.ok(sectionHtml.includes('data-testid="tts-preview-btn"'));
  assert.ok(sectionHtml.includes('data-testid="tts-save-btn"'));

  const actionHtml = renderToStaticMarkup(
    React.createElement(AssistantMessageActionBar, {
      timestamp: Date.now(),
      copyText: "你好呀，可以开始对话了。",
      locale: "zh"
    })
  );
  assert.ok(actionHtml.includes('data-testid="assistant-msg-speak-btn"'));

  const composerHtml = renderToStaticMarkup(
    React.createElement(ComposerTtsButton, { locale: "zh" })
  );
  assert.ok(composerHtml.includes('data-testid="composer-tts-btn"'));
});

test("handleAgentEvent 流式 text_delta / tool_start / message_start 不得调用 desktopTtsPlayer.stop(true) 误掐播报", async () => {
  const { uiMod } = await loadModules();
  const { useDesktopStore, desktopTtsPlayer } = uiMod;

  const origStop = desktopTtsPlayer.stop.bind(desktopTtsPlayer);
  let stopCalls = 0;
  desktopTtsPlayer.stop = (clearStream) => {
    stopCalls += 1;
    origStop(clearStream);
  };
  try {
    useDesktopStore.setState({
      activeSessionId: "s-tts-stream",
      sessions: [
        {
          id: "s-tts-stream",
          cwd: "/tmp/tts",
          name: "tts",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          messageCount: 1,
          firstMessage: "hi",
          isRunning: true
        }
      ]
    });
    const handleEvent = useDesktopStore.getState().handleAgentEvent;
    handleEvent({ sessionId: "s-tts-stream", type: "message_start", messageId: "m-tts-1", modelLabel: "test-model" });
    handleEvent({ sessionId: "s-tts-stream", type: "text_delta", messageId: "m-tts-1", delta: "第一句已经开始。" });
    handleEvent({
      sessionId: "s-tts-stream",
      type: "tool_start",
      messageId: "m-tts-1",
      tool: { id: "t1", name: "read", status: "running", summary: "app.ts" }
    });
    assert.equal(stopCalls, 0, "流式事件不应误掐断当前活跃会话的流式 TTS 播报");
  } finally {
    desktopTtsPlayer.stop = origStop;
  }
});

test("DesktopTtsPlayer 连接拒绝触发 90s 熔断冷却，跳过流式重连并支持手动播报/换端点重置", async () => {
  const { uiMod } = await loadModules();
  const { DesktopTtsPlayer, TTS_UNAVAILABLE_COOLDOWN_MS, isTtsNetworkUnavailableError } = uiMod;

  assert.equal(TTS_UNAVAILABLE_COOLDOWN_MS, 90_000);
  assert.equal(isTtsNetworkUnavailableError(new TypeError("Failed to fetch")), true);
  assert.equal(
    isTtsNetworkUnavailableError(Object.assign(new Error("connect failed"), { cause: { code: "ECONNREFUSED" } })),
    true
  );
  assert.equal(
    isTtsNetworkUnavailableError(Object.assign(new Error("Aborted"), { name: "AbortError" })),
    false
  );

  let fakeNow = 1_000_000;
  let fetchCalls = 0;
  let shouldFailFetch = true;
  const requestedEndpoints = [];

  class FakeAudioBufferSourceNode {
    constructor() {
      this.buffer = null;
      this.onended = null;
    }
    connect() {}
    start() {
      if (typeof this.onended === "function") this.onended();
    }
    stop() {}
  }
  class FakeAudioContext {
    constructor() {
      this.state = "running";
      this.currentTime = 0;
      this.destination = {};
    }
    resume() {
      return Promise.resolve();
    }
    createBuffer(_ch, len) {
      return { duration: len / 24000, getChannelData: () => new Float32Array(len) };
    }
    createBufferSource() {
      return new FakeAudioBufferSourceNode();
    }
  }

  const prevWindow = globalThis.window;
  const prevFetch = globalThis.fetch;
  globalThis.window = { AudioContext: FakeAudioContext };
  globalThis.fetch = async (url) => {
    fetchCalls += 1;
    requestedEndpoints.push(String(url));
    if (shouldFailFetch) {
      throw new TypeError("Failed to fetch (net::ERR_CONNECTION_REFUSED)");
    }
    const pcmChunk = new Uint8Array(64);
    let readOnce = false;
    return {
      ok: true,
      headers: { get: () => "24000" },
      body: {
        getReader: () => ({
          read: async () => {
            if (readOnce) return { value: undefined, done: true };
            readOnce = true;
            return { value: pcmChunk, done: false };
          },
          cancel: async () => undefined
        })
      }
    };
  };

  try {
    const player = new DesktopTtsPlayer({ now: () => fakeNow });
    const baseSettings = {
      enabled: true,
      autoRead: true,
      endpoint: "http://127.0.0.1:8881",
      voice: "小e",
      useIcl: true,
      temperature: 0.8
    };

    // 1. 首次流式分句触发 ECONNREFUSED -> 仅发起 1 次请求，清空同批后续排队并开启 90s 熔断
    player.handleStreamDelta("s-1", "m-1", "第一句失败了。第二句不该继续撞接口。", baseSettings);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fetchCalls, 1, "同一批分句首句连接拒绝后应立即清空剩余队列");
    assert.equal(player.isEndpointUnavailable("http://127.0.0.1:8881"), true);
    assert.equal(player.getSnapshot().status, "idle");
    assert.equal(player.getSnapshot().lastError, null, "自动朗读熔断应静默降级");

    // 2. 冷却窗口期内继续流式 delta 与 flushStream 均直接跳过网络请求
    fakeNow += 15_000;
    player.handleStreamDelta("s-1", "m-2", "冷却期内的第三句。第四句。", baseSettings);
    player.flushStream("s-1", baseSettings);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetchCalls, 1, "90s 冷却期内不应再请求 127.0.0.1:8881");

    // 3. 主动手动点击朗读/试听（speakText）清除熔断并重新尝试
    shouldFailFetch = false;
    player.speakText("手动重听成功。", baseSettings, { speechId: "manual-1" });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fetchCalls, 2, "手动 speakText 应重置熔断并尝试合成");
    assert.equal(player.isEndpointUnavailable("http://127.0.0.1:8881"), false);

    // 4. 再次失败后进入冷却，切换新 endpoint 或开关重新打开或超过 90s 均会恢复尝试
    shouldFailFetch = true;
    player.handleStreamDelta("s-2", "m-3", "再次断开。", baseSettings);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fetchCalls, 3);
    assert.equal(player.isEndpointUnavailable("http://127.0.0.1:8881"), true);

    // 修改 endpoint 不受旧端点冷却限制
    player.handleStreamDelta("s-2", "m-4", "换新端点。", {
      ...baseSettings,
      endpoint: "http://127.0.0.1:8882"
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fetchCalls, 4);
    assert.equal(requestedEndpoints[3], "http://127.0.0.1:8882/v1/audio/speech");

    // 超过 90s 窗口后自动恢复
    fakeNow += TTS_UNAVAILABLE_COOLDOWN_MS + 1;
    shouldFailFetch = false;
    player.handleStreamDelta("s-2", "m-5", "冷却到期恢复。", {
      ...baseSettings,
      endpoint: "http://127.0.0.1:8882"
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fetchCalls, 5);
  } finally {
    globalThis.window = prevWindow;
    globalThis.fetch = prevFetch;
  }
});
