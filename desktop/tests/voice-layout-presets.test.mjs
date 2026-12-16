import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const tmpOutDir = fs.mkdtempSync(
  path.join(cacheBaseDir, `equaxis-voice-layout-test-${process.pid}-`)
);

let compiledPromise = null;

async function loadTestModules() {
  if (!compiledPromise) {
    compiledPromise = (async () => {
      const nodeOutDir = path.join(tmpOutDir, "node");
      const sharedOutDir = path.join(tmpOutDir, "shared");
      const rendererOutDir = path.join(tmpOutDir, "renderer");
      fs.mkdirSync(nodeOutDir, { recursive: true });
      fs.mkdirSync(sharedOutDir, { recursive: true });
      fs.mkdirSync(rendererOutDir, { recursive: true });

      await Promise.all([
        build({
          entryPoints: [
            path.join(desktopRoot, "src", "main", "voice-stt-service.ts"),
            path.join(desktopRoot, "src", "main", "desktop-settings.ts"),
            path.join(desktopRoot, "src", "main", "desktop-runtime.ts")
          ],
          outdir: nodeOutDir,
          outExtension: { ".js": ".mjs" },
          bundle: true,
          splitting: false,
          platform: "node",
          format: "esm",
          target: "node22",
          alias: getProtocolEsbuildAlias(repoRoot),
          external: ["electron", "ws", "@earendil-works/*", "fsevents"],
          logLevel: "silent"
        }),
        build({
          entryPoints: {
            shortcuts: path.join(desktopRoot, "src", "shared", "shortcuts.ts"),
            registry: path.join(desktopRoot, "src", "shared", "rpc", "registry.ts")
          },
          outdir: sharedOutDir,
          outExtension: { ".js": ".mjs" },
          bundle: true,
          splitting: false,
          platform: "neutral",
          format: "esm",
          target: "node22",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          logLevel: "silent"
        }),
        build({
          entryPoints: [
            path.join(desktopRoot, "src", "renderer", "lib", "layout-presets.ts"),
            path.join(desktopRoot, "src", "renderer", "lib", "voice-dictation.ts")
          ],
          outdir: rendererOutDir,
          outExtension: { ".js": ".mjs" },
          bundle: true,
          splitting: false,
          platform: "neutral",
          format: "esm",
          target: "node22",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          logLevel: "silent"
        })
      ]);

      const [
        voiceStt,
        desktopSettings,
        desktopRuntime,
        shortcuts,
        registry,
        layoutPresets,
        voiceDictation
      ] = await Promise.all([
        import(pathToFileURL(path.join(nodeOutDir, "voice-stt-service.mjs")).href),
        import(pathToFileURL(path.join(nodeOutDir, "desktop-settings.mjs")).href),
        import(pathToFileURL(path.join(nodeOutDir, "desktop-runtime.mjs")).href),
        import(pathToFileURL(path.join(sharedOutDir, "shortcuts.mjs")).href),
        import(pathToFileURL(path.join(sharedOutDir, "registry.mjs")).href),
        import(pathToFileURL(path.join(rendererOutDir, "layout-presets.mjs")).href),
        import(pathToFileURL(path.join(rendererOutDir, "voice-dictation.mjs")).href)
      ]);

      return {
        voiceStt,
        desktopSettings,
        desktopRuntime,
        shortcuts,
        registry,
        layoutPresets,
        voiceDictation
      };
    })();
  }
  return await compiledPromise;
}

after(() => {
  try {
    fs.rmSync(tmpOutDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // 清理临时目录失败时静默忽略
  }
});

test("layout-presets: 内置预设、自定义 CRUD、按项目路径绑定、删除级联、重置与合并", async (t) => {
  const { layoutPresets, desktopSettings } = await loadTestModules();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-layout-presets-"));
  const settingsFile = path.join(tempDir, "settings.json");

  t.after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 校验内置预设完整性
  const builtinIds = layoutPresets.BUILTIN_LAYOUT_PRESETS.map((p) => p.id);
  assert.deepEqual(builtinIds, [
    "focus-chat",
    "code-review",
    "fullstack-workbench",
    "preview-debug",
    "editor-assistant"
  ]);
  for (const preset of layoutPresets.BUILTIN_LAYOUT_PRESETS) {
    assert.equal(preset.builtin, true);
    const panes = layoutPresets.getPresetPaneSummary(preset);
    assert.ok(panes.includes("chat"), `预设 ${preset.id} 应包含主对话区 chat`);
  }

  let state = layoutPresets.createDefaultLayoutPresetsState();
  assert.deepEqual(state, {
    customPresets: [],
    projectBindings: {},
    activePresetId: ""
  });

  // 拒绝空名称保存
  const emptySave = layoutPresets.saveCustomLayoutPreset(state, {
    name: "   \n ",
    layout: { type: "leaf", pane: "chat" }
  });
  assert.equal(emptySave, null);

  // 保存自定义三栏预设，并自动过滤已在分屏中的 minimizedPanes 与无效面板
  const triLayout = {
    type: "split",
    id: "split:horizontal:chat__files+terminal",
    direction: "horizontal",
    ratio: 0.45,
    first: { type: "leaf", id: "leaf:chat", pane: "chat" },
    second: {
      type: "split",
      id: "split:vertical:files__terminal",
      direction: "vertical",
      ratio: 0.6,
      first: { type: "leaf", id: "leaf:files", pane: "files" },
      second: { type: "leaf", id: "leaf:terminal", pane: "terminal" }
    }
  };
  const saved = layoutPresets.saveCustomLayoutPreset(state, {
    name: "Backend Debug / 后端联调工作台",
    description: "对话 + 文件 + 终端",
    layout: triLayout,
    minimizedPanes: ["files", "preview", "inspector"]
  });
  assert.ok(saved);
  assert.equal(saved.preset.builtin, false);
  assert.deepEqual(saved.preset.minimizedPanes, ["preview", "inspector"]);
  state = saved.state;
  assert.equal(state.activePresetId, saved.preset.id);

  // 重命名自定义预设；尝试重命名内置预设应返回 null
  assert.equal(
    layoutPresets.renameCustomLayoutPreset(state, "code-review", "不允许覆盖内置"),
    null
  );
  const renamed = layoutPresets.renameCustomLayoutPreset(state, saved.preset.id, "后端调试台 v2");
  assert.ok(renamed);
  state = renamed;
  assert.equal(
    layoutPresets.findLayoutPresetById(state, saved.preset.id)?.name,
    "后端调试台 v2"
  );

  // 按 projectPath 绑定（Windows 大小写/反斜杠归一化 与 POSIX 尾部斜杠归一化）
  const winUpper = "D:\\Workspaces\\Equaxis-App\\";
  const winLower = "d:/workspaces/equaxis-app";
  assert.equal(
    layoutPresets.normalizeProjectPathKey(winUpper),
    layoutPresets.normalizeProjectPathKey(winLower)
  );
  assert.equal(layoutPresets.normalizeProjectPathKey("/srv/app///"), "/srv/app");

  state = layoutPresets.bindLayoutPresetToProject(state, winUpper, saved.preset.id);
  const resolvedWin = layoutPresets.resolveLayoutPresetForProject(state, winLower);
  assert.equal(resolvedWin?.id, saved.preset.id);

  state = layoutPresets.bindLayoutPresetToProject(state, "/srv/web/", "code-review");
  assert.equal(
    layoutPresets.resolveLayoutPresetForProject(state, "/srv/web")?.id,
    "code-review"
  );

  // 合并本地与服务端状态（服务端字段优先级更高）
  const localOnly = layoutPresets.saveCustomLayoutPreset(
    layoutPresets.createDefaultLayoutPresetsState(),
    { name: "Local Draft / 本地草稿布局", layout: { type: "leaf", id: "leaf:chat", pane: "chat" } }
  );
  assert.ok(localOnly);
  const merged = layoutPresets.mergeLayoutPresetsState(localOnly.state, state);
  assert.equal(merged.customPresets.length, 2);
  assert.equal(merged.activePresetId, saved.preset.id);

  // 持久化到 DesktopSettings 并回读一致
  const updatedSettings = desktopSettings.updateDesktopSettings(
    { layoutPresets: state },
    settingsFile
  );
  assert.equal(updatedSettings.layoutPresets?.customPresets.length, 1);
  const reloadedSettings = desktopSettings.readDesktopSettings(settingsFile);
  assert.equal(reloadedSettings.layoutPresets?.customPresets[0]?.name, "后端调试台 v2");
  assert.equal(
    reloadedSettings.layoutPresets?.projectBindings["d:/workspaces/equaxis-app"],
    saved.preset.id
  );

  // 删除自定义预设应同步清理指向它的项目绑定与激活态，且不会删除内置预设
  const afterBuiltinDel = layoutPresets.deleteCustomLayoutPreset(state, "code-review");
  assert.equal(afterBuiltinDel.projectBindings["/srv/web"], "code-review");

  state = layoutPresets.deleteCustomLayoutPreset(state, saved.preset.id);
  assert.equal(state.customPresets.length, 0);
  assert.equal(state.activePresetId, "");
  assert.equal(layoutPresets.resolveLayoutPresetForProject(state, winLower), null);
  assert.equal(
    layoutPresets.resolveLayoutPresetForProject(state, "/srv/web")?.id,
    "code-review"
  );

  // 重置单项目绑定与全量重置
  const afterSingleReset = layoutPresets.resetLayoutPresetsState(state, {
    projectPath: "/srv/web"
  });
  assert.equal(afterSingleReset.projectBindings["/srv/web"], undefined);
  assert.equal(afterSingleReset.activePresetId, "focus-chat");
});

test("shortcuts: 完整分组速查目录、搜索过滤、新增快捷键与冲突检测", async () => {
  const { shortcuts } = await loadTestModules();

  assert.equal(shortcuts.WORKBENCH_SHORTCUT_ACTIONS.length, 8);
  assert.equal(shortcuts.WORKBENCH_EXTENDED_SHORTCUT_ACTIONS.length, 2);
  assert.equal(shortcuts.ALL_WORKBENCH_SHORTCUT_ACTIONS.length, 10);

  assert.equal(shortcuts.DEFAULT_WORKBENCH_SHORTCUTS.openShortcutCheatsheet, "Mod+/");
  assert.equal(shortcuts.DEFAULT_WORKBENCH_SHORTCUTS.toggleVoiceDictation, "Mod+Shift+M");

  // 全工作台冲突检测（覆盖新增动作与核心动作之间的冲突）
  const conflicts = shortcuts.findShortcutConflicts({
    ...shortcuts.DEFAULT_WORKBENCH_SHORTCUTS,
    toggleVoiceDictation: "Mod+/"
  });
  assert.deepEqual(conflicts["Mod+/"], ["openShortcutCheatsheet", "toggleVoiceDictation"]);

  // 构建多平台速查目录
  const catalogMac = shortcuts.buildShortcutCatalog(
    shortcuts.DEFAULT_WORKBENCH_SHORTCUTS,
    "CommandOrControl+Shift+Space",
    "darwin"
  );
  assert.deepEqual(
    catalogMac.map((g) => g.id),
    ["workbench", "sessions", "workspace", "panes", "voice"]
  );

  const workbenchItems = catalogMac.find((g) => g.id === "workbench")?.items ?? [];
  assert.ok(
    workbenchItems.some(
      (item) => item.id === "openShortcutCheatsheet" && item.customizable === true
    )
  );

  const sessionItems = catalogMac.find((g) => g.id === "sessions")?.items ?? [];
  assert.ok(sessionItems.some((item) => item.id === "session-quick-switch"));

  const voiceItems = catalogMac.find((g) => g.id === "voice")?.items ?? [];
  assert.ok(
    voiceItems.some(
      (item) =>
        item.id === "toggleVoiceDictation" &&
        item.rawCombo === "Mod+Shift+M" &&
        item.customizable === true
    )
  );

  // 搜索与分组过滤
  const micSearch = shortcuts.filterShortcutCatalog(catalogMac, "听写", "all");
  assert.equal(micSearch.length, 1);
  assert.equal(micSearch[0].id, "voice");
  assert.equal(micSearch[0].items[0].id, "toggleVoiceDictation");

  const keySearch = shortcuts.filterShortcutCatalog(catalogMac, "Mod+/", "all");
  assert.ok(
    keySearch.some((g) => g.items.some((item) => item.id === "openShortcutCheatsheet"))
  );

  const groupOnly = shortcuts.filterShortcutCatalog(catalogMac, "", "workspace");
  assert.equal(groupOnly.length, 1);
  assert.equal(groupOnly[0].id, "workspace");
});

test("voice-stt: 安全校验、拒绝明文密钥、SSRF 防护、音频限制与 Local Whisper / Cloud STT Mock", async (t) => {
  const { voiceStt, desktopSettings, voiceDictation } = await loadTestModules();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-voice-stt-"));
  const settingsFile = path.join(tempDir, "settings.json");

  t.after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. 拒绝在 apiKeyEnvVar 中填入明文 API Key 或非法变量名
  assert.throws(
    () =>
      desktopSettings.updateDesktopSettings(
        { voice: { apiKeyEnvVar: "sk-proj-secret123456" } },
        settingsFile
      ),
    /plaintext API key|environment variable/i
  );
  assert.throws(
    () => voiceStt.validateVoiceApiKeyEnvVar("Bearer my-token"),
    /plaintext API key|environment variable/i
  );
  assert.throws(
    () => voiceStt.validateVoiceApiKeyEnvVar("BAD-VAR-NAME"),
    /environment variable name/i
  );
  assert.equal(voiceStt.validateVoiceApiKeyEnvVar("CUSTOM_STT_KEY"), "CUSTOM_STT_KEY");

  // 2. SSRF 校验：允许 HTTPS 与 loopback；拒绝非 loopback HTTP、私网/元数据 IP 与带凭据 URL
  assert.equal(
    voiceStt.validateVoiceEndpointUrl("https://api.openai.com/v1/audio/transcriptions"),
    "https://api.openai.com/v1/audio/transcriptions"
  );
  assert.equal(
    voiceStt.validateVoiceEndpointUrl("http://127.0.0.1:8080/inference"),
    "http://127.0.0.1:8080/inference"
  );
  assert.equal(
    voiceStt.validateVoiceEndpointUrl("http://localhost:9000/v1/audio/transcriptions"),
    "http://localhost:9000/v1/audio/transcriptions"
  );
  assert.throws(
    () => voiceStt.validateVoiceEndpointUrl("http://example.com/stt"),
    /HTTPS|loopback/i
  );
  assert.throws(
    () => voiceStt.validateVoiceEndpointUrl("https://169.254.169.254/latest/meta-data"),
    /private|metadata/i
  );
  assert.throws(
    () => voiceStt.validateVoiceEndpointUrl("https://10.0.0.12/stt"),
    /private|metadata/i
  );
  assert.throws(
    () => voiceStt.validateVoiceEndpointUrl("https://user:pass@api.openai.com/stt"),
    /credentials/i
  );

  // 3. Local binary 防 shell 注入校验
  assert.throws(
    () => voiceStt.validateLocalWhisperBinary("whisper && rm -rf /"),
    /invalid|unsafe/i
  );
  assert.equal(voiceStt.validateLocalWhisperBinary("whisper"), "whisper");

  // 4. 音频 MIME 白名单与字节上限校验
  const tinyAudioB64 = Buffer.from("RIFFfakewavdata").toString("base64");
  assert.throws(
    () =>
      voiceStt.decodeAndValidateAudioPayload({
        audioBase64: tinyAudioB64,
        mimeType: "application/javascript"
      }),
    /Unsupported audio MIME type/i
  );
  assert.throws(
    () =>
      voiceStt.decodeAndValidateAudioPayload({
        audioBase64: "   ",
        mimeType: "audio/wav"
      }),
    /empty/i
  );
  assert.throws(
    () =>
      voiceStt.decodeAndValidateAudioPayload(
        {
          audioBase64: tinyAudioB64,
          mimeType: "audio/wav"
        },
        4
      ),
    /exceeds maximum/i
  );
  const decodedOk = voiceStt.decodeAndValidateAudioPayload({
    audioBase64: `data:audio/webm;codecs=opus;base64,${tinyAudioB64}`,
    mimeType: "audio/webm;codecs=opus"
  });
  assert.equal(decodedOk.mimeType, "audio/webm");
  assert.equal(decodedOk.ext, "webm");

  // 5. Local Whisper CLI 转写（验证 shell: false、环境密钥剥离、临时文件输出读取）
  let capturedExecCall = null;
  const localResult = await voiceStt.transcribeVoiceAudio(
    {
      audioBase64: tinyAudioB64,
      mimeType: "audio/webm;codecs=opus",
      language: "zh-CN"
    },
    {
      enabled: true,
      provider: "local-whisper",
      endpoint: "",
      model: "small",
      language: "zh-CN",
      localBinary: "whisper",
      apiKeyEnvVar: "OPENAI_API_KEY"
    },
    {
      tempDir,
      env: {
        PATH: process.env.PATH ?? "",
        OPENAI_API_KEY: "sk-must-not-leak-to-local-cli",
        LANG: "en_US.UTF-8"
      },
      execFileImpl: (file, args, options, callback) => {
        capturedExecCall = { file, args, options };
        const outDirIdx = args.indexOf("--output_dir");
        const outDir = args[outDirIdx + 1];
        fs.writeFileSync(path.join(outDir, "audio.txt"), "这是本地 Whisper 识别文本\n", "utf8");
        callback(null, "", "");
      }
    }
  );
  assert.ok(capturedExecCall);
  assert.equal(capturedExecCall.file, "whisper");
  assert.equal(capturedExecCall.options.shell, false);
  assert.equal(capturedExecCall.options.env.OPENAI_API_KEY, undefined);
  assert.equal(capturedExecCall.options.env.LANG, "en_US.UTF-8");
  assert.ok(capturedExecCall.args.includes("--model"));
  assert.ok(capturedExecCall.args.includes("small"));
  assert.ok(capturedExecCall.args.includes("--language"));
  assert.ok(capturedExecCall.args.includes("zh"));
  assert.equal(localResult.provider, "local-whisper");
  assert.equal(localResult.text, "这是本地 Whisper 识别文本");

  // 5b. whisper CLI ENOENT 时自动回退到本机 Python faster-whisper 驱动（含多候选探测与 whisper-1 -> base 映射）
  const fallbackExecCalls = [];
  const pythonFallbackRes = await voiceStt.transcribeVoiceAudio(
    {
      audioBase64: tinyAudioB64,
      mimeType: "audio/webm",
      language: "zh-CN"
    },
    {
      enabled: true,
      provider: "local-whisper",
      endpoint: "",
      model: "whisper-1",
      language: "zh-CN",
      localBinary: "whisper",
      apiKeyEnvVar: "OPENAI_API_KEY"
    },
    {
      tempDir,
      env: {
        PATH: process.env.PATH ?? "",
        OPENAI_API_KEY: "sk-must-not-leak-to-python",
        EQUAXIS_VOICE_PYTHON: "C:\\PyMock\\python.exe"
      },
      execFileImpl: (file, args, options, callback) => {
        fallbackExecCalls.push({ file, args, options });
        if (file === "whisper") {
          const err = Object.assign(new Error("spawn whisper ENOENT"), { code: "ENOENT" });
          callback(err, "", "");
          return;
        }
        if (file === "C:\\PyMock\\python.exe") {
          const err = Object.assign(new Error("missing module"), { code: 42 });
          callback(err, "", "EQUAXIS_NO_PYTHON_WHISPER\n");
          return;
        }
        if (file === "python") {
          const outTxt = args[2];
          assert.ok(fs.existsSync(args[0]), "应生成临时 Python 驱动脚本");
          assert.equal(args[3], "base", "whisper-1 在 Python 模式下应自动映射为 base");
          assert.equal(args[4], "zh");
          assert.equal(args[5], "zh-CN");
          fs.writeFileSync(outTxt, "Python faster-whisper 识别成功", "utf8");
          callback(null, "", "");
          return;
        }
        callback(Object.assign(new Error("unexpected"), { code: "ENOENT" }), "", "");
      }
    }
  );
  assert.equal(fallbackExecCalls[0].file, "whisper");
  assert.equal(fallbackExecCalls[1].file, "C:\\PyMock\\python.exe");
  assert.equal(fallbackExecCalls[2].file, "python");
  assert.equal(fallbackExecCalls[2].options.shell, false);
  assert.equal(fallbackExecCalls[2].options.env.OPENAI_API_KEY, undefined);
  assert.equal(fallbackExecCalls[2].options.env.PYTHONUTF8, "1");
  assert.equal(pythonFallbackRes.text, "Python faster-whisper 识别成功");

  // 5c. whisper-cli (whisper.cpp) 应使用 -f / -otxt / -of 参数格式
  let capturedCppCall = null;
  const cppResult = await voiceStt.transcribeVoiceAudio(
    {
      audioBase64: tinyAudioB64,
      mimeType: "audio/wav",
      language: "en-US"
    },
    {
      enabled: true,
      provider: "local-whisper",
      endpoint: "",
      model: "D:\\models\\ggml-base.bin",
      language: "en-US",
      localBinary: "whisper-cli",
      apiKeyEnvVar: ""
    },
    {
      tempDir,
      execFileImpl: (file, args, options, callback) => {
        capturedCppCall = { file, args, options };
        const ofIdx = args.indexOf("-of");
        assert.ok(ofIdx >= 0, "whisper-cli 应传 -of 参数");
        fs.writeFileSync(`${args[ofIdx + 1]}.txt`, "whisper cpp ok", "utf8");
        callback(null, "", "");
      }
    }
  );
  assert.equal(capturedCppCall.file, "whisper-cli");
  assert.ok(capturedCppCall.args.includes("-f"));
  assert.ok(capturedCppCall.args.includes("-otxt"));
  assert.ok(capturedCppCall.args.includes("-m"));
  assert.ok(capturedCppCall.args.includes("D:\\models\\ggml-base.bin"));
  assert.ok(capturedCppCall.args.includes("-l"));
  assert.ok(capturedCppCall.args.includes("en"));
  assert.equal(cppResult.text, "whisper cpp ok");

  // 5d. 自定义绝对路径缺失时不回退 Python，直接给出精确路径报错
  await assert.rejects(
    () =>
      voiceStt.transcribeVoiceAudio(
        { audioBase64: tinyAudioB64, mimeType: "audio/wav" },
        {
          enabled: true,
          provider: "local-whisper",
          endpoint: "",
          model: "base",
          language: "zh-CN",
          localBinary: "C:\\tools\\missing-whisper.exe",
          apiKeyEnvVar: ""
        },
        {
          tempDir,
          execFileImpl: (file, _args, _opts, cb) => {
            cb(Object.assign(new Error(`spawn ${file} ENOENT`), { code: "ENOENT" }), "", "");
          }
        }
      ),
    /Local Whisper executable not found.*missing-whisper\.exe/i
  );

  // 5e. CLI 与 Python faster-whisper 均不可用时返回清晰可操作指引
  await assert.rejects(
    () =>
      voiceStt.transcribeVoiceAudio(
        { audioBase64: tinyAudioB64, mimeType: "audio/wav" },
        {
          enabled: true,
          provider: "local-whisper",
          endpoint: "",
          model: "base",
          language: "zh-CN",
          localBinary: "whisper",
          apiKeyEnvVar: ""
        },
        {
          tempDir,
          execFileImpl: (file, _args, _opts, cb) => {
            if (file === "whisper") {
              cb(Object.assign(new Error("spawn whisper ENOENT"), { code: "ENOENT" }), "", "");
              return;
            }
            cb(Object.assign(new Error("no whisper pkg"), { code: 42 }), "", "EQUAXIS_NO_PYTHON_WHISPER\n");
          }
        }
      ),
    /pip install faster-whisper/i
  );

  // 6. OpenAI-compatible 云端/本机服务 STT（读取指定环境变量密钥，发送 FormData）
  let capturedFetchUrl = "";
  let capturedAuthHeader = "";
  let capturedModelField = null;
  const cloudResult = await voiceStt.transcribeVoiceAudio(
    {
      audioBase64: tinyAudioB64,
      mimeType: "audio/wav",
      prompt: "Equaxis"
    },
    {
      enabled: true,
      provider: "openai-compatible",
      endpoint: "https://stt.example.com/v1/audio/transcriptions",
      model: "whisper-large-v3",
      language: "en-US",
      localBinary: "whisper",
      apiKeyEnvVar: "MY_CLOUD_STT_KEY"
    },
    {
      env: { MY_CLOUD_STT_KEY: "test-cloud-token-xyz" },
      fetchImpl: async (url, init) => {
        capturedFetchUrl = String(url);
        capturedAuthHeader = init?.headers?.Authorization ?? "";
        capturedModelField =
          init?.body instanceof FormData ? init.body.get("model") : null;
        return new Response(JSON.stringify({ text: "Hello from cloud STT" }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
    }
  );
  assert.equal(capturedFetchUrl, "https://stt.example.com/v1/audio/transcriptions");
  assert.equal(capturedAuthHeader, "Bearer test-cloud-token-xyz");
  assert.equal(capturedModelField, "whisper-large-v3");
  assert.equal(cloudResult.provider, "openai-compatible");
  assert.equal(cloudResult.text, "Hello from cloud STT");

  // 缺少非 loopback 云端 API key 环境变量时应清晰报错
  await assert.rejects(
    () =>
      voiceStt.transcribeVoiceAudio(
        { audioBase64: tinyAudioB64, mimeType: "audio/wav" },
        {
          enabled: true,
          provider: "openai-compatible",
          endpoint: "https://api.openai.com/v1/audio/transcriptions",
          model: "whisper-1",
          language: "zh-CN",
          localBinary: "whisper",
          apiKeyEnvVar: "MISSING_STT_ENV"
        },
        {
          env: {},
          fetchImpl: async () => new Response("{}", { status: 200 })
        }
      ),
    /MISSING_STT_ENV/
  );

  // 7. 渲染层语音听写辅助函数
  const normVoice = voiceDictation.normalizeVoiceSettings(undefined);
  assert.equal(normVoice.provider, "browser-speech");
  assert.equal(
    voiceDictation.resolveDictationStrategy({ ...normVoice, enabled: false }),
    "disabled"
  );
  assert.equal(
    voiceDictation.resolveDictationStrategy(normVoice, { webSpeech: true }),
    "browser-speech"
  );
  assert.equal(
    voiceDictation.resolveDictationStrategy(normVoice, { webSpeech: false }),
    "unsupported"
  );
  assert.equal(
    voiceDictation.resolveDictationStrategy(
      { ...normVoice, provider: "local-whisper" },
      { mediaRecorder: true }
    ),
    "desktop-rpc"
  );
  assert.equal(
    voiceDictation.appendDictationTranscript("请帮我排查", "构建失败原因"),
    "请帮我排查构建失败原因"
  );
  assert.equal(
    voiceDictation.appendDictationTranscript("Check build", "logs now"),
    "Check build logs now"
  );
  assert.equal(voiceDictation.appendDictationTranscript("   ", "hello"), "hello");
  const encodedB64 = voiceDictation.arrayBufferToBase64(new Uint8Array([1, 2, 3, 4]).buffer);
  assert.equal(encodedB64, Buffer.from([1, 2, 3, 4]).toString("base64"));

  // 8. 按引擎区分的 STT 语言/模型/CLI/云端服务预设与自动适配辅助函数
  const browserLangOpts = voiceDictation.getVoiceLanguageOptions("browser-speech", true);
  const whisperLangOpts = voiceDictation.getVoiceLanguageOptions("local-whisper", true);
  const cloudLangOpts = voiceDictation.getVoiceLanguageOptions("openai-compatible", true);
  assert.equal(
    browserLangOpts.some((item) => item.value === "auto"),
    false,
    "浏览器语音下拉不应包含 auto"
  );
  assert.equal(
    whisperLangOpts.some((item) => item.value === "auto"),
    true,
    "本地 Whisper 下拉应包含 auto"
  );
  assert.equal(
    cloudLangOpts.some((item) => item.value === "auto"),
    true,
    "云端兼容下拉应包含 auto"
  );
  assert.equal(browserLangOpts.at(-1)?.value, voiceDictation.VOICE_CUSTOM_OPTION);
  assert.equal(whisperLangOpts.at(-1)?.value, voiceDictation.VOICE_CUSTOM_OPTION);
  assert.equal(cloudLangOpts.at(-1)?.value, voiceDictation.VOICE_CUSTOM_OPTION);

  assert.equal(voiceDictation.resolveBrowserSpeechLang("auto"), "zh-CN");
  assert.equal(voiceDictation.resolveBrowserSpeechLang("AUTO"), "zh-CN");
  assert.equal(voiceDictation.resolveBrowserSpeechLang(""), "zh-CN");
  assert.equal(voiceDictation.resolveBrowserSpeechLang("en-US"), "en-US");

  assert.equal(
    voiceDictation.detectCloudSttPresetId("https://api.openai.com/v1/audio/transcriptions/"),
    "openai"
  );
  assert.equal(
    voiceDictation.detectCloudSttPresetId("https://api.groq.com/openai/v1/audio/transcriptions"),
    "groq"
  );
  assert.equal(
    voiceDictation.detectCloudSttPresetId("https://api.siliconflow.cn/v1/audio/transcriptions"),
    "siliconflow"
  );
  assert.equal(
    voiceDictation.detectCloudSttPresetId("http://127.0.0.1:8000/v1/audio/transcriptions"),
    "local-server"
  );
  assert.equal(
    voiceDictation.detectCloudSttPresetId("https://stt.internal.example/v1/audio/transcriptions"),
    voiceDictation.VOICE_CUSTOM_OPTION
  );

  assert.equal(
    voiceDictation.resolveModelOnProviderSwitch(
      "local-whisper",
      "whisper-1",
      "https://api.openai.com/v1/audio/transcriptions"
    ),
    "base"
  );
  assert.equal(
    voiceDictation.resolveModelOnProviderSwitch(
      "local-whisper",
      "large-v3",
      "https://api.openai.com/v1/audio/transcriptions"
    ),
    "large-v3"
  );
  assert.equal(
    voiceDictation.resolveModelOnProviderSwitch(
      "openai-compatible",
      "base",
      "https://api.openai.com/v1/audio/transcriptions"
    ),
    "gpt-4o-mini-transcribe"
  );
  assert.equal(
    voiceDictation.resolveModelOnProviderSwitch(
      "openai-compatible",
      "base",
      "https://custom-stt.example/v1/audio/transcriptions"
    ),
    "whisper-1"
  );
  assert.equal(
    voiceDictation.getVoiceModelOptions("browser-speech", "openai", true).length,
    0
  );

  const envPresetVals = voiceDictation
    .getVoiceApiKeyEnvOptions(true)
    .map((o) => o.value)
    .filter((v) => v !== voiceDictation.VOICE_CUSTOM_OPTION);
  assert.deepEqual(voiceDictation.resolveSelectOrCustomValue("OPENAI_API_KEY", envPresetVals), {
    selectValue: "OPENAI_API_KEY",
    isCustom: false
  });
  assert.deepEqual(voiceDictation.resolveSelectOrCustomValue("", envPresetVals), {
    selectValue: "",
    isCustom: false
  });
  assert.deepEqual(voiceDictation.resolveSelectOrCustomValue("MY_CUSTOM_STT_KEY", envPresetVals), {
    selectValue: voiceDictation.VOICE_CUSTOM_OPTION,
    isCustom: true
  });
});

test("hooks & RPC: hooks.json 严格校验、日志读取、单源 RPC 注册与 DesktopRuntime 集成", async (t) => {
  const { desktopSettings, desktopRuntime, registry } = await loadTestModules();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-hooks-rpc-"));
  const workspaceDir = path.join(tempDir, "workspace");
  const hooksGlobalFile = path.join(tempDir, "global-hooks.json");
  const settingsFile = path.join(tempDir, "settings.json");
  const policiesFile = path.join(tempDir, "policies.json");
  const schedulesFile = path.join(tempDir, "schedules.json");
  const scheduleRunsFile = path.join(tempDir, "schedule-runs.json");
  const uiStateFile = path.join(tempDir, "ui-state.json");
  const projectsFile = path.join(tempDir, "projects.json");
  const mcpServersFile = path.join(tempDir, "mcp.json");
  const scratchSessionsDir = path.join(tempDir, "scratch-sessions");
  const piAgentHomeDir = path.join(tempDir, "pi-home");

  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, ".pi", "runtime"), { recursive: true });

  t.after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. 验证单源 RPC 注册表包含新增方法
  assert.ok(registry.DESKTOP_RPC_DOMAINS.settings.includes("settingsVoiceTranscribe"));
  assert.ok(registry.DESKTOP_RPC_DOMAINS.governance.includes("hooksGet"));
  assert.ok(registry.DESKTOP_RPC_DOMAINS.governance.includes("hooksSave"));
  assert.ok(registry.DESKTOP_RPC_METHODS.includes("settingsVoiceTranscribe"));
  assert.ok(registry.DESKTOP_RPC_METHODS.includes("hooksGet"));
  assert.ok(registry.DESKTOP_RPC_METHODS.includes("hooksSave"));

  // 2. 验证 Hooks Schema 校验（5 大生命周期事件、超时截断、禁止 shell/未知字段/非法 matcher）
  const checkedOk = desktopSettings.validateHooksConfigDocument({
    version: 1,
    hooks: [
      {
        id: "pre-bash-guard",
        name: "Bash Guard",
        event: "PreToolUse",
        matcher: "bash",
        command: "node",
        args: ["scripts/guard.mjs"],
        onFailure: "block",
        timeoutMs: 999999,
        enabled: true
      },
      {
        id: "session-end-audit",
        event: "SessionShutdown",
        command: "node",
        args: ["scripts/audit.mjs"],
        onFailure: "ignore",
        timeoutMs: 10
      }
    ]
  });
  assert.equal(checkedOk.ok, true);
  assert.equal(checkedOk.hooks[0].timeoutMs, 60000);
  assert.equal(checkedOk.hooks[1].timeoutMs, 500);

  const badDoc = desktopSettings.validateHooksConfigDocument({
    version: 1,
    hooks: [
      {
        id: "bad..id",
        event: "UnknownEvent",
        matcher: "*evil",
        command: "node",
        args: [],
        shell: true
      }
    ]
  });
  assert.equal(badDoc.ok, false);
  assert.ok(badDoc.errors.some((e) => e.includes('unsupported field "shell"')));
  assert.ok(badDoc.errors.some((e) => e.includes("matcher is invalid")));
  assert.ok(badDoc.errors.some((e) => e.includes("is invalid")));

  // 3. 构造运行记录日志 .pi/runtime/hooks-log.jsonl（含一行损坏 JSON 以测容错）
  const logFilePath = path.join(workspaceDir, ".pi", "runtime", "hooks-log.jsonl");
  fs.writeFileSync(
    logFilePath,
    [
      JSON.stringify({
        runId: "run-001",
        timestamp: "2026-12-04T10:00:00Z",
        event: "SessionStart",
        ruleId: "boot-check",
        ruleName: "Boot Check",
        matcher: "*",
        onFailure: "warn",
        ok: true,
        status: "ok",
        exitCode: 0,
        timedOut: false,
        blocked: false,
        durationMs: 18
      }),
      "{broken-json-line",
      JSON.stringify({
        runId: "run-002",
        timestamp: "2026-12-04T10:02:00Z",
        event: "PreToolUse",
        ruleId: "pre-bash-guard",
        ruleName: "Bash Guard",
        matcher: "bash",
        onFailure: "block",
        target: "bash",
        ok: false,
        status: "blocked",
        exitCode: 1,
        timedOut: false,
        blocked: true,
        durationMs: 42,
        reason: "Dangerous rm rejected"
      })
    ].join("\n"),
    "utf8"
  );

  // 4. 通过 DesktopRuntime 调用 hooksSave / hooksGet / settingsUpdate / settingsVoiceTranscribe
  const runtime = new desktopRuntime.DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: workspaceDir,
    settingsFile,
    hooksGlobalFile,
    connectorPoliciesFile: policiesFile,
    schedulesFile,
    scheduleRunsFile,
    uiStateFile,
    projectsFile,
    mcpServersFile,
    scratchSessionsDir,
    piAgentHomeDir,
    autoStartScheduleRunner: false,
    voiceSttDeps: {
      env: { TEST_STT_TOKEN: "rpc-bearer-secret" },
      fetchImpl: async () =>
        new Response(JSON.stringify({ text: "通过桌面端 RPC 转写成功" }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        })
    }
  });

  t.after(async () => {
    await runtime.dispose();
  });

  const savedHooksRes = await runtime.invokeRpc("hooksSave", {
    cwd: workspaceDir,
    scope: "global",
    hooks: [
      {
        id: "pre-bash-guard",
        name: "Bash Guard",
        event: "PreToolUse",
        matcher: "bash",
        command: "node",
        args: ["scripts/guard.mjs"],
        onFailure: "block",
        timeoutMs: 4000,
        enabled: true
      },
      {
        id: "post-write-lint",
        name: "Post Write Lint",
        event: "PostToolUse",
        matcher: "write*",
        command: "node",
        args: ["scripts/lint.mjs"],
        onFailure: "warn",
        timeoutMs: 3000,
        enabled: true
      },
      {
        id: "prompt-enricher",
        name: "Prompt Enricher",
        event: "UserPromptSubmit",
        matcher: "*",
        command: "node",
        args: ["scripts/prompt.mjs"],
        onFailure: "ignore",
        timeoutMs: 2500,
        enabled: false
      }
    ]
  });
  assert.equal(savedHooksRes.hooks.length, 3);
  assert.equal(savedHooksRes.globalConfigPath, path.resolve(hooksGlobalFile));

  // 确认落盘 JSON 符合 PR #69 干净 schema（不包含桌面端扩展 scope 字段）
  const rawSavedDisk = JSON.parse(fs.readFileSync(hooksGlobalFile, "utf8"));
  assert.equal(rawSavedDisk.version, 1);
  assert.equal(rawSavedDisk.hooks.length, 3);
  assert.equal("scope" in rawSavedDisk.hooks[0], false);

  const gotHooksRes = await runtime.invokeRpc("hooksGet", { cwd: workspaceDir });
  assert.equal(gotHooksRes.hooks.length, 3);
  assert.equal(gotHooksRes.logs.length, 2);
  assert.equal(gotHooksRes.logs[0].ruleId, "boot-check");
  assert.equal(gotHooksRes.logs[1].ruleId, "pre-bash-guard");
  assert.equal(gotHooksRes.logs[1].blocked, true);
  assert.equal(gotHooksRes.logs[1].status, "blocked");

  // 通过单源 RPC 更新语音与快捷键设置并触发语音转写 RPC
  await runtime.invokeRpc("settingsUpdate", {
    patch: {
      shortcuts: {
        openShortcutCheatsheet: "Mod+Shift+/",
        toggleVoiceDictation: "Mod+Shift+V"
      },
      voice: {
        enabled: true,
        provider: "openai-compatible",
        endpoint: "https://stt.internal.test/v1/audio/transcriptions",
        model: "whisper-1",
        language: "zh-CN",
        apiKeyEnvVar: "TEST_STT_TOKEN"
      }
    }
  });

  const sttRpcResult = await runtime.invokeRpc("settingsVoiceTranscribe", {
    audioBase64: Buffer.from("RIFFmockwav").toString("base64"),
    mimeType: "audio/wav",
    language: "zh-CN"
  });
  assert.equal(sttRpcResult.text, "通过桌面端 RPC 转写成功");
  assert.equal(sttRpcResult.provider, "openai-compatible");
  assert.equal(sttRpcResult.model, "whisper-1");
});

test("B-P1-5: voice-stt 拦截 IPv6 hex/compat 私网/元数据 SSRF、DNS 重绑定及 HTTP 重定向", async () => {
  const { voiceStt } = await loadTestModules();
  const tinyAudioB64 = Buffer.from("RIFFfakewavdata").toString("base64");

  // 1) WHATWG hex ::ffff: 与 RFC 4291 ::/96 绕过拦截
  for (const unsafeUrl of [
    "https://[::ffff:a9fe:a9fe]/v1/audio/transcriptions",
    "https://[::169.254.169.254]/v1/audio/transcriptions",
    "https://[::a9fe:a9fe]/v1/audio/transcriptions",
    "https://[::ffff:10.0.0.1]/v1/audio/transcriptions"
  ]) {
    assert.throws(
      () => voiceStt.validateVoiceEndpointUrl(unsafeUrl),
      /private|metadata/i,
      `应拦截隐藏私网/元数据端点: ${unsafeUrl}`
    );
  }

  // 2) isLoopbackHostname 对点分/十六进制回环与普通回环一致识别
  for (const lb of ["localhost.", "127.0.0.2", "[::1]", "[::ffff:7f00:1]", "[::7f00:1]"]) {
    assert.equal(voiceStt.isLoopbackHostname(lb), true, `应识别回环地址: ${lb}`);
  }
  assert.equal(voiceStt.isLoopbackHostname("169.254.169.254"), false);

  // 3) DNS 重绑定指向 127.0.0.1 / ::ffff:7f00:1 / 169.254.169.254 时在 fetch 前阻断
  for (const reboundIp of ["127.0.0.1", "::1", "::ffff:7f00:1", "169.254.169.254"]) {
    let fetchCalls = 0;
    await assert.rejects(
      () =>
        voiceStt.transcribeVoiceAudio(
          { audioBase64: tinyAudioB64, mimeType: "audio/wav" },
          {
            enabled: true,
            provider: "openai-compatible",
            endpoint: "https://rebinding.attacker.example/v1/audio/transcriptions",
            model: "whisper-1",
            language: "auto",
            localBinary: "whisper",
            apiKeyEnvVar: "TEST_REBIND_KEY"
          },
          {
            env: { TEST_REBIND_KEY: "sk-test" },
            lookupImpl: async () => [{ address: reboundIp, family: reboundIp.includes(":") ? 6 : 4 }],
            fetchImpl: async () => {
              fetchCalls += 1;
              return new Response('{"text":"ok"}', { status: 200 });
            }
          }
        ),
      /Refusing private, loopback, or metadata IP/
    );
    assert.equal(fetchCalls, 0);
  }

  // 4) fetchImpl 强制携带 redirect: "error"
  let observedRedirect = "";
  const okRes = await voiceStt.transcribeVoiceAudio(
    { audioBase64: tinyAudioB64, mimeType: "audio/wav" },
    {
      enabled: true,
      provider: "openai-compatible",
      endpoint: "https://api.openai.com/v1/audio/transcriptions",
      model: "whisper-1",
      language: "auto",
      localBinary: "whisper",
      apiKeyEnvVar: "TEST_OPENAI_KEY"
    },
    {
      env: { TEST_OPENAI_KEY: "sk-test" },
      lookupImpl: async () => [{ address: "104.18.7.192", family: 4 }],
      fetchImpl: async (_url, init) => {
        observedRedirect = String(init?.redirect ?? "");
        return new Response(JSON.stringify({ text: "clean audio" }), { status: 200 });
      }
    }
  );
  assert.equal(observedRedirect, "error");
  assert.equal(okRes.text, "clean audio");
});
