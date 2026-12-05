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
            'export { VoiceSettingsSection } from "./src/renderer/components/settings/VoiceSettingsSection.tsx";'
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

test("VoiceSettingsSection 在 browser-speech 模式下仅渲染语言下拉并隐藏无效模型项", async () => {
  const { useDesktopStore, VoiceSettingsSection } = await loadCompiledModules();
  setStoreVoice(useDesktopStore, { provider: "browser-speech", language: "zh-CN" });

  const html = renderToStaticMarkup(React.createElement(VoiceSettingsSection));
  assert.ok(html.includes('data-testid="voice-language-select"'), "应渲染识别语言下拉按钮");
  assert.ok(!html.includes('data-testid="voice-model-select"'), "浏览器语音不应渲染模型下拉");
  assert.ok(!html.includes('data-testid="voice-model-input"'), "浏览器语音不应渲染模型输入框");
  assert.ok(!html.includes('data-testid="voice-language-input"'), "命中预设语言时不应展开文本框");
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
  assert.ok(presetHtml.includes('data-testid="voice-language-select"'));
  assert.ok(presetHtml.includes('data-testid="voice-model-select"'));
  assert.ok(presetHtml.includes('data-testid="voice-local-binary-select"'));
  assert.ok(!presetHtml.includes('data-testid="voice-language-input"'));
  assert.ok(!presetHtml.includes('data-testid="voice-model-input"'));
  assert.ok(!presetHtml.includes('data-testid="voice-local-binary-input"'));
  assert.ok(!presetHtml.includes('data-testid="voice-endpoint-input"'));

  setStoreVoice(useDesktopStore, {
    provider: "local-whisper",
    language: "yue-Hant-HK",
    model: "my-custom-ggml-model",
    localBinary: "C:\\tools\\whisper-cli.exe"
  });

  const customHtml = renderToStaticMarkup(React.createElement(VoiceSettingsSection));
  assert.ok(customHtml.includes('data-testid="voice-language-input"'));
  assert.ok(customHtml.includes('data-testid="voice-model-input"'));
  assert.ok(customHtml.includes('data-testid="voice-local-binary-input"'));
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
  assert.ok(presetHtml.includes('data-testid="voice-cloud-preset-select"'));
  assert.ok(presetHtml.includes('data-testid="voice-language-select"'));
  assert.ok(presetHtml.includes('data-testid="voice-model-select"'));
  assert.ok(presetHtml.includes('data-testid="voice-apikey-envvar-select"'));
  assert.ok(!presetHtml.includes('data-testid="voice-endpoint-input"'));
  assert.ok(!presetHtml.includes('data-testid="voice-apikey-envvar-input"'));

  setStoreVoice(useDesktopStore, {
    provider: "openai-compatible",
    endpoint: "https://private-stt.company.com/v1/audio/transcriptions",
    language: "auto",
    model: "custom-asr-v2",
    apiKeyEnvVar: "CORP_STT_TOKEN"
  });

  const customHtml = renderToStaticMarkup(React.createElement(VoiceSettingsSection));
  assert.ok(customHtml.includes('data-testid="voice-endpoint-input"'));
  assert.ok(customHtml.includes('data-testid="voice-model-input"'));
  assert.ok(customHtml.includes('data-testid="voice-apikey-envvar-input"'));
});
