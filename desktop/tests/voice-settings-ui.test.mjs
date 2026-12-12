import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-voice-ui-${process.pid}-`));
const outfile = path.join(cacheDir, "bundle.mjs");

let compiledPromise = null;
async function loadCompiledModules() {
  if (!compiledPromise) {
    compiledPromise = (async () => {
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

      const result = await build({
        stdin: {
          contents: [
            'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
            'export { VoiceSettingsSection } from "./src/renderer/components/settings/VoiceSettingsSection.tsx";',
            'export { formatVoiceErrorMessage, normalizeVoiceSettings, resolveDictationStrategy } from "./src/renderer/lib/voice-dictation.ts";'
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
          "zustand/*"
        ],
        plugins: [zustandWrapperPlugin],
        logLevel: "silent"
      });
      assert.equal(result.errors.length, 0, "esbuild 编译应零错误");
      assert.equal(result.warnings.length, 0, "esbuild 编译应零告警");

      return await import(pathToFileURL(outfile).href);
    })();
  }
  return await compiledPromise;
}

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // 清理临时目录失败时静默忽略
  }
});

function setStoreVoice(useDesktopStore, voicePatch) {
  const prevSettings = useDesktopStore.getState().settings;
  useDesktopStore.setState({
    settings: {
      ...prevSettings,
      appearance: {
        ...prevSettings.appearance,
        locale: "zh"
      },
      voice: {
        enabled: true,
        provider: "browser-speech",
        endpoint: "https://api.openai.com/v1/audio/transcriptions",
        model: "whisper-1",
        language: "zh-CN",
        localBinary: "whisper",
        apiKeyEnvVar: "OPENAI_API_KEY",
        ...voicePatch
      }
    }
  });
}

function parseElementByTestId(html, testId) {
  const escapedId = testId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tagRe = new RegExp(`<([a-zA-Z0-9-]+)\\b([^>]*\\bdata-testid="${escapedId}"[^>]*)>`, "i");
  const match = tagRe.exec(html);
  if (!match) return null;
  const tag = match[1].toLowerCase();
  const rawAttrs = match[2];
  const attrs = {};
  for (const attrMatch of rawAttrs.matchAll(/\b([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:="([^"]*)")?/g)) {
    attrs[attrMatch[1]] = attrMatch[2] ?? true;
  }
  return { tag, attrs };
}

test("VoiceSettingsSection 在 browser-speech 模式下仅渲染语言下拉并隐藏无效模型项", async () => {
  const { useDesktopStore, VoiceSettingsSection } = await loadCompiledModules();
  setStoreVoice(useDesktopStore, { provider: "browser-speech", language: "zh-CN" });

  const html = renderToStaticMarkup(React.createElement(VoiceSettingsSection));
  const langSelect = parseElementByTestId(html, "voice-language-select");
  assert.ok(langSelect && langSelect.tag === "button", "应渲染语言下拉 button");
  assert.equal(langSelect.attrs.role, "combobox");
  assert.equal(parseElementByTestId(html, "voice-model-select"), null, "浏览器语音不应渲染模型下拉");
  assert.equal(parseElementByTestId(html, "voice-model-input"), null, "浏览器语音不应渲染模型输入框");
  assert.equal(parseElementByTestId(html, "voice-language-input"), null, "命中预设语言时不应展开文本框");
});

test("VoiceSettingsSection 在 local-whisper 模式下渲染语言/模型/CLI 下拉并在自定义时展开输入框", async () => {
  const { useDesktopStore, VoiceSettingsSection } = await loadCompiledModules();
  setStoreVoice(useDesktopStore, {
    provider: "local-whisper",
    language: "auto",
    model: "small",
    localBinary: "whisper-cli"
  });

  const presetHtml = renderToStaticMarkup(React.createElement(VoiceSettingsSection));
  assert.equal(parseElementByTestId(presetHtml, "voice-language-select")?.tag, "button");
  assert.equal(parseElementByTestId(presetHtml, "voice-model-select")?.tag, "button");
  assert.equal(parseElementByTestId(presetHtml, "voice-local-binary-select")?.tag, "button");
  assert.equal(parseElementByTestId(presetHtml, "voice-language-input"), null);
  assert.equal(parseElementByTestId(presetHtml, "voice-model-input"), null);
  assert.equal(parseElementByTestId(presetHtml, "voice-local-binary-input"), null);
  assert.equal(parseElementByTestId(presetHtml, "voice-endpoint-input"), null);

  setStoreVoice(useDesktopStore, {
    provider: "local-whisper",
    language: "yue-Hant-HK",
    model: "my-custom-ggml-model",
    localBinary: "C:\\tools\\whisper-cli.exe"
  });

  const customHtml = renderToStaticMarkup(React.createElement(VoiceSettingsSection));
  const customLangInput = parseElementByTestId(customHtml, "voice-language-input");
  const customModelInput = parseElementByTestId(customHtml, "voice-model-input");
  const customBinInput = parseElementByTestId(customHtml, "voice-local-binary-input");
  assert.equal(customLangInput?.tag, "input");
  assert.equal(customLangInput?.attrs.value, "yue-Hant-HK");
  assert.equal(customModelInput?.tag, "input");
  assert.equal(customModelInput?.attrs.value, "my-custom-ggml-model");
  assert.equal(customBinInput?.tag, "input");
  assert.equal(customBinInput?.attrs.value, "C:\\tools\\whisper-cli.exe");
});

test("VoiceSettingsSection 在 openai-compatible 模式下渲染服务预设、语言、模型及环境变量下拉", async () => {
  const { useDesktopStore, VoiceSettingsSection } = await loadCompiledModules();
  setStoreVoice(useDesktopStore, {
    provider: "openai-compatible",
    endpoint: "https://api.groq.com/openai/v1/audio/transcriptions",
    language: "auto",
    model: "whisper-large-v3-turbo",
    apiKeyEnvVar: "GROQ_API_KEY"
  });

  const presetHtml = renderToStaticMarkup(React.createElement(VoiceSettingsSection));
  assert.equal(parseElementByTestId(presetHtml, "voice-cloud-preset-select")?.tag, "button");
  assert.equal(parseElementByTestId(presetHtml, "voice-language-select")?.tag, "button");
  assert.equal(parseElementByTestId(presetHtml, "voice-model-select")?.tag, "button");
  assert.equal(parseElementByTestId(presetHtml, "voice-apikey-envvar-select")?.tag, "button");
  assert.equal(parseElementByTestId(presetHtml, "voice-endpoint-input"), null);
  assert.equal(parseElementByTestId(presetHtml, "voice-apikey-envvar-input"), null);

  setStoreVoice(useDesktopStore, {
    provider: "openai-compatible",
    endpoint: "https://private-stt.company.com/v1/audio/transcriptions",
    language: "auto",
    model: "custom-asr-v2",
    apiKeyEnvVar: "CORP_STT_TOKEN"
  });

  const customHtml = renderToStaticMarkup(React.createElement(VoiceSettingsSection));
  const customEndpoint = parseElementByTestId(customHtml, "voice-endpoint-input");
  const customModel = parseElementByTestId(customHtml, "voice-model-input");
  const customEnvVar = parseElementByTestId(customHtml, "voice-apikey-envvar-input");
  assert.equal(customEndpoint?.tag, "input");
  assert.equal(customEndpoint?.attrs.value, "https://private-stt.company.com/v1/audio/transcriptions");
  assert.equal(customModel?.tag, "input");
  assert.equal(customModel?.attrs.value, "custom-asr-v2");
  assert.equal(customEnvVar?.tag, "input");
  assert.equal(customEnvVar?.attrs.value, "CORP_STT_TOKEN");
});

test("voice-dictation normalizeVoiceSettings 与 resolveDictationStrategy 覆盖全听写分支", async () => {
  const { normalizeVoiceSettings, resolveDictationStrategy } = await loadCompiledModules();

  const defaults = normalizeVoiceSettings(undefined);
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.provider, "browser-speech");
  assert.equal(defaults.language, "zh-CN");

  const customLocal = normalizeVoiceSettings({
    enabled: false,
    provider: "local-whisper",
    language: " en-US ",
    model: " medium ",
    localBinary: " /usr/local/bin/whisper-cli "
  });
  assert.equal(customLocal.enabled, false);
  assert.equal(customLocal.provider, "local-whisper");
  assert.equal(customLocal.language, "en-US");
  assert.equal(customLocal.model, "medium");
  assert.equal(customLocal.localBinary, "/usr/local/bin/whisper-cli");

  assert.equal(
    resolveDictationStrategy(customLocal, { webSpeech: true, mediaRecorder: true }),
    "disabled"
  );
  assert.equal(
    resolveDictationStrategy(defaults, { webSpeech: true, mediaRecorder: false }),
    "browser-speech"
  );
  assert.equal(
    resolveDictationStrategy(defaults, { webSpeech: false, mediaRecorder: true }),
    "unsupported"
  );
  assert.equal(
    resolveDictationStrategy(
      normalizeVoiceSettings({ provider: "local-whisper" }),
      { webSpeech: false, mediaRecorder: true }
    ),
    "desktop-rpc"
  );
  assert.equal(
    resolveDictationStrategy(
      normalizeVoiceSettings({ provider: "openai-compatible" }),
      { webSpeech: true, mediaRecorder: false }
    ),
    "unsupported"
  );
});

test("formatVoiceErrorMessage 正确剥离 Electron IPC 包装前缀", async () => {
  const { formatVoiceErrorMessage } = await loadCompiledModules();

  assert.equal(
    formatVoiceErrorMessage(
      new Error(
        "Error invoking remote method 'equaxis:settingsVoiceTranscribe': Error: Local Whisper failed: model download error"
      )
    ),
    "Local Whisper failed: model download error"
  );
  assert.equal(formatVoiceErrorMessage("  Error: plain message  "), "plain message");
  assert.equal(formatVoiceErrorMessage(""), "");
});
