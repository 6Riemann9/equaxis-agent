import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import { desktopRoot, loadMainModule, repoRoot } from "./load-main.mjs";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-sec-hardening-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});

const {
  getDesktopWorkspaceTrustStatus,
  setDesktopWorkspaceTrust
} = await loadMainModule("workspace-trust-service");
const {
  buildDecryptedVaultEnv,
  encodeEncryptedApiKeyEntry,
  decodeAuthEntryApiKey,
  vaultEnvVarNameForProvider,
  tightenWindowsAclBestEffort,
  VAULT_STORAGE_TAG
} = await loadMainModule("credential-vault");

const {
  assertTrustedIpcSender,
  createRateLimitedWindowOpenHandler,
  installSessionPermissionHandlers,
  installWebContentsNavigationGuards,
  isTrustedAppOrigin,
  resolveIsTrulyPackaged,
  resolveMainWindowEntryUrl
} = await loadMainModule("security-hardening");
const { isLoopbackOriginAllowed, serveStaticRenderer } = await loadMainModule("bridge-server");

const cacheBase = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBase, { recursive: true });
const wsAuthBundleDir = fs.mkdtempSync(path.join(cacheBase, `equaxis-wsauth-${process.pid}-`));
const wsAuthOut = path.join(wsAuthBundleDir, "workspace-auth.mjs");
await esbuild({
  entryPoints: [path.join(desktopRoot, "src", "main", "desktop-runtime", "workspace-auth.ts")],
  outfile: wsAuthOut,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  alias: getProtocolEsbuildAlias(repoRoot),
  external: ["electron", "ws", "@earendil-works/*", "fsevents"],
  logLevel: "silent"
});
const { WorkspaceAuthManager } = await import(pathToFileURL(wsAuthOut).href);
test.after(() => {
  fs.rmSync(wsAuthBundleDir, { recursive: true, force: true });
});

test("M13-2: 打包态忽略恶意 DEV_URL，开发态仅放行 loopback 开发地址", () => {
  // 打包态即使注入恶意或本地 DEV_URL 也强制只加载 equaxis://app/index.html
  assert.equal(
    resolveMainWindowEntryUrl({
      isPackaged: true,
      env: { EQUAXIS_DEV_URL: "https://evil.test", VITE_DEV_SERVER_URL: "http://127.0.0.1:5173" },
      appScheme: "equaxis"
    }),
    "equaxis://app/index.html"
  );

  // 未打包开发态拒绝外部地址与内嵌凭证 URL，仅放行 loopback
  assert.equal(
    resolveMainWindowEntryUrl({
      isPackaged: false,
      env: { EQUAXIS_DEV_URL: "https://evil.test/app" },
      appScheme: "equaxis"
    }),
    "equaxis://app/index.html"
  );
  assert.equal(
    resolveMainWindowEntryUrl({
      isPackaged: false,
      env: { EQUAXIS_DEV_URL: "http://user:pass@localhost:5173" },
      appScheme: "equaxis"
    }),
    "equaxis://app/index.html"
  );
  assert.equal(
    resolveMainWindowEntryUrl({
      isPackaged: false,
      env: { EQUAXIS_DEV_URL: "http://127.0.0.1:5173" },
      appScheme: "equaxis"
    }),
    "http://127.0.0.1:5173/"
  );
});

test("M13-3: 会话权限拦截器仅对可信主源按需授权，拒绝预览页与沙箱源所有敏感权限", () => {
  let reqHandler = null;
  let checkHandler = null;
  let voiceEnabled = false;
  const managed = { getURL: () => "equaxis://app/index.html" };

  const mockSession = {
    setPermissionRequestHandler(fn) {
      reqHandler = fn;
    },
    setPermissionCheckHandler(fn) {
      checkHandler = fn;
    }
  };

  installSessionPermissionHandlers(mockSession, {
    isPackaged: true,
    env: {},
    appScheme: "equaxis",
    isManagedWebContents: (wc) => wc === managed,
    isVoiceMediaAllowed: () => voiceEnabled
  });

  assert.equal(typeof reqHandler, "function");
  assert.equal(typeof checkHandler, "function");

  for (const [wc, origin, mainFrame, expected] of [
    [managed, managed.getURL(), true, true],
    [managed, managed.getURL(), false, false],
    [managed, managed.getURL(), undefined, false],
    [{}, managed.getURL(), true, false],
    [managed, "equaxis-sandbox://doc/index.html", true, false],
    [managed, "https://example.invalid/", true, false]
  ]) {
    const details = { isMainFrame: mainFrame, securityOrigin: origin };
    assert.equal(checkHandler(wc, "local-fonts", origin, details), expected);
    let granted;
    reqHandler(wc, "local-fonts", (allow) => { granted = allow; }, details);
    assert.equal(granted, expected);
  }

  const ask = (origin, perm) => {
    let granted = null;
    reqHandler({ getURL: () => origin }, perm, (val) => {
      granted = val;
    }, { requestingUrl: origin, securityOrigin: origin });
    return granted;
  };

  // 预览页 localhost 与 MCP 沙箱源申请任何权限均被拒绝
  for (const untrusted of ["http://localhost:3000/", "http://127.0.0.1:8080/preview", "equaxis-sandbox://doc/1", "https://evil.test"]) {
    assert.equal(ask(untrusted, "media"), false);
    assert.equal(ask(untrusted, "geolocation"), false);
    assert.equal(ask(untrusted, "notifications"), false);
    assert.equal(checkHandler({}, "media", untrusted, {}), false);
  }

  // 主源 equaxis://app 允许通知与剪贴板读写；语音关闭时 media 拒绝，开启后放行
  assert.equal(ask("equaxis://app/index.html", "notifications"), true);
  assert.equal(ask("equaxis://app/index.html", "clipboard-sanitized-write"), true);
  assert.equal(ask("equaxis://app/index.html", "clipboard-read"), true);
  assert.equal(checkHandler({}, "clipboard-read", "equaxis://app/index.html", { isMainFrame: true }), true);
  assert.equal(ask("equaxis://app/index.html", "geolocation"), false);
  assert.equal(ask("equaxis://app/index.html", "media"), false);

  // clipboard-read 必须拒绝预览页、沙箱源、不可信源及子 frame (isMainFrame: false)
  for (const untrusted of [
    "http://localhost:3000/",
    "http://127.0.0.1:8080/preview",
    "equaxis-sandbox://doc/1",
    "equaxis-sandbox://doc/index.html",
    "https://evil.test",
    "https://example.invalid/"
  ]) {
    assert.equal(checkHandler(managed, "clipboard-read", untrusted, { isMainFrame: true, securityOrigin: untrusted }), false);
    let grantedClipboard = true;
    reqHandler(managed, "clipboard-read", (val) => {
      grantedClipboard = val;
    }, { isMainFrame: true, requestingUrl: untrusted, securityOrigin: untrusted });
    assert.equal(grantedClipboard, false);
  }
  assert.equal(checkHandler(managed, "clipboard-read", "equaxis://app/index.html", { isMainFrame: false }), false);
  let subFrameClipboard = true;
  reqHandler(managed, "clipboard-read", (val) => {
    subFrameClipboard = val;
  }, { isMainFrame: false, requestingUrl: "equaxis://app/index.html", securityOrigin: "equaxis://app/index.html" });
  assert.equal(subFrameClipboard, false);

  voiceEnabled = true;
  assert.equal(ask("equaxis://app/index.html", "media"), true);
  assert.equal(checkHandler({}, "media", "equaxis://app/index.html", {}), true);
});

test("M13-4 & M13-5: 导航隔离、window.open 限流与伪造 IPC senderFrame 强拦截，预览 iframe 无 allow-popups", () => {
  const listeners = new Map();
  const webContentsHandlers = new Map();
  const mockApp = {
    on(ev, fn) {
      listeners.set(ev, fn);
    }
  };

  installWebContentsNavigationGuards(mockApp, { isPackaged: true, env: {}, appScheme: "equaxis" });
  const createdCb = listeners.get("web-contents-created");
  assert.equal(typeof createdCb, "function");

  const mockContents = {
    getType: () => "window",
    on(ev, fn) {
      webContentsHandlers.set(ev, fn);
    }
  };
  createdCb({}, mockContents);

  // 顶层导航外域被阻断，主源放行
  let blockedCount = 0;
  webContentsHandlers.get("will-navigate")({ preventDefault: () => { blockedCount += 1; } }, "https://evil.test/");
  webContentsHandlers.get("will-redirect")({ preventDefault: () => { blockedCount += 1; } }, "http://127.0.0.1:9000/");
  webContentsHandlers.get("will-navigate")({ preventDefault: () => { blockedCount += 1; } }, "equaxis://app/settings");
  assert.equal(blockedCount, 2);

  // window.open 来源校验 + 限流验证
  let nowMs = 1_000;
  const opened = [];
  const winOpenHandler = createRateLimitedWindowOpenHandler({
    maxPerMinute: 2,
    now: () => nowMs,
    openExternal: (url) => opened.push(url),
    isAllowedOrigin: (u) => isTrustedAppOrigin(u, { isPackaged: true, env: {}, appScheme: "equaxis" })
  });
  assert.deepEqual(winOpenHandler({ url: "https://example.com", referrer: { url: "http://127.0.0.1:3000" } }), { action: "deny" });
  assert.deepEqual(winOpenHandler({ url: "https://example.com/no-ref-str", referrer: { url: "" } }), { action: "deny" });
  assert.deepEqual(winOpenHandler({ url: "https://example.com/no-ref-obj" }), { action: "deny" });
  assert.equal(opened.length, 0);
  winOpenHandler({ url: "https://example.com/1", referrer: { url: "equaxis://app/index.html" } });
  winOpenHandler({ url: "https://example.com/2", referrer: { url: "equaxis://app/index.html" } });
  winOpenHandler({ url: "https://example.com/3", referrer: { url: "equaxis://app/index.html" } });
  assert.equal(opened.length, 2, "超出每分钟上限必须被限流拦截");

  // IPC senderFrame 校验
  const trustedFrame = { url: "equaxis://app/index.html" };
  const fakeMainWindow = {
    isDestroyed: () => false,
    webContents: { mainFrame: trustedFrame }
  };
  assert.doesNotThrow(() =>
    assertTrustedIpcSender(
      { sender: fakeMainWindow.webContents, senderFrame: trustedFrame },
      { isPackaged: true, env: {}, appScheme: "equaxis", getMainWindow: () => fakeMainWindow }
    )
  );
  assert.throws(
    () =>
      assertTrustedIpcSender(
        { sender: fakeMainWindow.webContents, senderFrame: { url: "equaxis://app/sub" } },
        { isPackaged: true, env: {}, appScheme: "equaxis", getMainWindow: () => fakeMainWindow }
      ),
    /non-main frame/
  );
  assert.throws(
    () =>
      assertTrustedIpcSender(
        { senderFrame: { url: "https://evil.test" } },
        { isPackaged: true, env: {}, appScheme: "equaxis" }
      ),
    /Untrusted IPC sender blocked/
  );

  // 静态断言 AppPreviewPane.tsx 与 main/index.ts 安全边界
  const previewSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "AppPreviewPane.tsx"),
    "utf8"
  );
  assert.equal(previewSrc.includes("allow-popups"), false, "AppPreviewPane 不得保留 allow-popups");
  assert.ok(previewSrc.includes('allow=""'), "AppPreviewPane 必须显式配置 allow=\"\"");

  const mainSrc = fs.readFileSync(path.join(desktopRoot, "src", "main", "index.ts"), "utf8");
  assert.equal(mainSrc.includes("corsEnabled: true"), false, "equaxis:// 协议不得启用冗余 corsEnabled: true");
});

test("PR-2 P2-41/42: workspaceTrust 豁免全量 28+ 内置扩展且 credentialVault 自动剥离 UTF-8 BOM", (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-trust-vault-bom-"));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const trustStatus = getDesktopWorkspaceTrustStatus(repoRoot, {
    trustFile: path.join(tempRoot, "trust.json")
  });
  assert.equal(
    trustStatus.riskItems.some((item) => item.startsWith(".pi/extensions/")),
    false,
    `主仓 .pi/extensions 内置扩展不应误报为风险项: ${trustStatus.riskItems.join(", ")}`
  );

  // credentialVault 读取带 UTF-8 BOM 的 auth.json
  const bomAuthPath = path.join(tempRoot, "auth.json");
  fs.writeFileSync(
    bomAuthPath,
    `\uFEFF${JSON.stringify({
      openai: {
        type: "api_key",
        key: "${EQUAXIS_VAULT_KEY_OPENAI}",
        storage: VAULT_STORAGE_TAG,
        encryptedKey: Buffer.from("sk-bom-secret", "utf8").toString("base64")
      }
    })}`,
    "utf8"
  );
  const envMap = buildDecryptedVaultEnv(bomAuthPath, {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(s, "utf8"),
    decryptString: (b) => b.toString("utf8")
  });
  assert.equal(envMap.EQUAXIS_VAULT_KEY_OPENAI, "sk-bom-secret");
});

test("security-hardening blocks subframe permissions, empty windows IPC, webview/nav hijack, credentialed URLs, unbuilt bridge token leak, vault bypass & workspaceAuth root/symlink escapes", async (t) => {
  // 1. permission handlers 拒绝 isMainFrame === false 子框架提权
  let reqFn = null;
  let chkFn = null;
  installSessionPermissionHandlers(
    {
      setPermissionRequestHandler: (fn) => {
        reqFn = fn;
      },
      setPermissionCheckHandler: (fn) => {
        chkFn = fn;
      }
    },
    { isPackaged: true, appScheme: "equaxis", isVoiceMediaAllowed: () => true }
  );
  assert.equal(chkFn({}, "notifications", "equaxis://app/index.html", { isMainFrame: false }), false);
  let subGranted = true;
  reqFn({}, "notifications", (v) => {
    subGranted = v;
  }, { securityOrigin: "equaxis://app/index.html", isMainFrame: false });
  assert.equal(subGranted, false);

  // 2. assertTrustedIpcSender 在无活跃窗口时 Fail-Closed 抛错
  assert.throws(
    () =>
      assertTrustedIpcSender(
        { senderFrame: { url: "equaxis://app/index.html" } },
        { isPackaged: true, appScheme: "equaxis", getMainWindow: () => null }
      ),
    /no active managed window/
  );

  // 3. will-attach-webview 与 will-frame-navigate 拦截恶意子帧但保留预览 loopback/equaxis-sandbox
  const appHooks = new Map();
  const wcHooks = new Map();
  installWebContentsNavigationGuards(
    { on: (ev, fn) => appHooks.set(ev, fn) },
    { isPackaged: true, appScheme: "equaxis" }
  );
  appHooks.get("web-contents-created")({}, { getType: () => "window", on: (ev, fn) => wcHooks.set(ev, fn) });
  let webviewBlocked = false;
  wcHooks.get("will-attach-webview")({ preventDefault: () => { webviewBlocked = true; } });
  assert.equal(webviewBlocked, true);

  let extFrameBlocked = false;
  wcHooks.get("will-frame-navigate")({
    url: "https://evil.example/phish",
    isMainFrame: false,
    preventDefault: () => { extFrameBlocked = true; }
  });
  assert.equal(extFrameBlocked, true);

  let previewFrameBlocked = false;
  wcHooks.get("will-frame-navigate")({
    url: "http://127.0.0.1:4173/preview",
    isMainFrame: false,
    preventDefault: () => { previewFrameBlocked = true; }
  });
  assert.equal(previewFrameBlocked, false);

  // 4. window.open 拒绝内嵌 user:pass@ 凭证并安全吞掉 openExternal 异步 reject
  const openWin = createRateLimitedWindowOpenHandler({
    openExternal: async () => {
      throw new Error("boom");
    },
    isAllowedOrigin: (u) => isTrustedAppOrigin(u, { isPackaged: true, appScheme: "equaxis" })
  });
  assert.deepEqual(
    openWin({ url: "https://user:pass@example.com/", referrer: { url: "equaxis://app/index.html" } }),
    { action: "deny" }
  );
  openWin({ url: "https://safe.example.com/", referrer: { url: "equaxis://app/index.html" } });

  // 5. bridge http-security 严格限定 equaxis://app、大小写不敏感 cross-site 与无 dist 降级页零 token
  assert.equal(isLoopbackOriginAllowed("equaxis://app"), true);
  assert.equal(isLoopbackOriginAllowed("equaxis://evil"), false);
  assert.equal(isLoopbackOriginAllowed("http://127.0.0.1:30142", "Cross-Site"), false);

  let servedStatus = 0;
  let servedHeaders = {};
  let servedBody = "";
  const mockRes = {
    writeHead(status, headers) {
      servedStatus = status;
      servedHeaders = headers;
    },
    end(body) {
      servedBody = String(body ?? "");
    }
  };
  const missingDistDir = path.join(os.tmpdir(), `equaxis-nonexistent-dist-${process.pid}-${Date.now()}`);
  serveStaticRenderer(missingDistDir, "/", "super-secret-bridge-token", mockRes);
  assert.equal(servedStatus, 200);
  assert.equal(servedBody.includes("super-secret-bridge-token"), false);
  assert.ok(String(servedHeaders["Content-Security-Policy"] ?? "").includes("default-src 'none'"));

  // 6. credential-vault 禁止加密不可用写入，且 VAULT_STORAGE_TAG 锁死密文严禁穿透明文 key
  assert.throws(
    () =>
      encodeEncryptedApiKeyEntry("openai", "sk-plain", {
        isEncryptionAvailable: () => false,
        encryptString: (s) => Buffer.from(s),
        decryptString: (b) => b.toString()
      }),
    /unavailable/i
  );
  const lockedNoKey = decodeAuthEntryApiKey(
    {
      type: "api_key",
      key: "sk-should-never-leak",
      storage: VAULT_STORAGE_TAG,
      encryptedKey: ""
    },
    { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() }
  );
  assert.deepEqual(lockedNoKey, { kind: "api_key", key: null, encryptedLocked: true });

  // 7. WorkspaceAuthManager 拦截根目录、NUL 字节与已存在 symlink 祖先下的未创建文件逃逸
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-ws-auth-"));
  t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));
  const wsDir = path.join(tmpBase, "ws");
  const outDir = path.join(tmpBase, "outside");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  const auth = new WorkspaceAuthManager({
    defaultCwd: wsDir,
    projectsFile: path.join(tmpBase, "projects.json"),
    scratchSessionsDir: path.join(tmpBase, "scratch")
  });
  const fsRoot = path.parse(tmpBase).root;
  assert.equal(auth.authorizeDirectoryOnly(fsRoot), null);
  assert.equal(auth.authorizeWorkspace(fsRoot), null);
  assert.equal(auth.authorizeWorkspace(`${wsDir}\0evil`), null);
  auth.authorizeWorkspace(wsDir);

  fs.symlinkSync(outDir, path.join(wsDir, "out-link"), process.platform === "win32" ? "junction" : "dir");
  // 未创建子文件也必须解析出 symlink 祖先并拒绝越界放行
  assert.equal(auth.isAuthorizedPath(path.join(wsDir, "out-link", "brand-new.txt")), false);
  assert.throws(() => auth.assertAuthorizedWorkspace(path.join(wsDir, "out-link", "sub")), /Unauthorized workspace/);

  // 8. Stage 3: provider 环境变量名防碰撞 + 按白名单裁剪解密 + Windows SID/SYSTEM ACL
  assert.notEqual(
    vaultEnvVarNameForProvider("foo-bar"),
    vaultEnvVarNameForProvider("foo_bar"),
    "不同原始 provider 不可产生相同 Vault 环境变量名"
  );
  const vaultFile = path.join(tmpBase, "vault-scoped.json");
  const mockVault = {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(s, "utf8"),
    decryptString: (b) => b.toString("utf8")
  };
  fs.writeFileSync(
    vaultFile,
    JSON.stringify({
      openai: {
        type: "api_key",
        key: "${EQUAXIS_VAULT_KEY_OPENAI}",
        storage: VAULT_STORAGE_TAG,
        encryptedKey: Buffer.from("sk-openai-only", "utf8").toString("base64")
      },
      anthropic: encodeEncryptedApiKeyEntry("anthropic", "sk-ant-only", mockVault)
    }),
    "utf8"
  );
  const scopedEnv = buildDecryptedVaultEnv(vaultFile, mockVault, { allowedProviders: ["openai"] });
  assert.equal(scopedEnv.EQUAXIS_VAULT_KEY_OPENAI, "sk-openai-only");
  assert.equal(scopedEnv[vaultEnvVarNameForProvider("anthropic")], undefined);

  const aclCalls = [];
  const aclRes = tightenWindowsAclBestEffort("C:\\temp\\auth.json", {
    platform: "win32",
    spawnSyncImpl: (cmd, args) => {
      aclCalls.push({ cmd, args });
      if (cmd === "whoami") {
        return { status: 0, stdout: '"DEV\\tester","S-1-5-21-100-200-300-1001"\r\n' };
      }
      return { status: 0, stdout: "" };
    }
  });
  assert.equal(aclRes.ok, true);
  const icaclsCall = aclCalls.find((c) => c.cmd === "icacls");
  assert.ok(icaclsCall);
  assert.ok(icaclsCall.args.includes("*S-1-5-21-100-200-300-1001:(F)"));
  assert.ok(icaclsCall.args.includes("*S-1-5-18:(F)"));

  // 9. Stage 3: WorkspaceAuth 移除受信任 cowork 目录、删除项目撤销授权与 recentWorkspaces 大小写去重
  const projExtra = path.join(tmpBase, "proj-extra");
  const coworkExtra = path.join(tmpBase, "cowork-extra");
  fs.mkdirSync(projExtra, { recursive: true });
  fs.mkdirSync(coworkExtra, { recursive: true });
  auth.authorizeWorkspace(projExtra);
  assert.equal(auth.isAuthorizedPath(projExtra), true);
  auth.revokeProjectAuthorizations([projExtra]);
  assert.equal(auth.isAuthorizedPath(projExtra), false);

  // 经 switchWorkspace 切换过的普通项目及附属内部 worktree 在切换到其他项目并移除后，授权也必须可被完整吊销
  const projSwitched = path.join(tmpBase, "proj-switched");
  const projOther = path.join(tmpBase, "proj-other");
  const switchedWt = path.join(projSwitched, ".pi", "runtime", "worktrees", "wt-1");
  fs.mkdirSync(switchedWt, { recursive: true });
  fs.mkdirSync(projOther, { recursive: true });
  auth.switchWorkspace({ cwd: projSwitched });
  auth.authorizeWorkspace(switchedWt);
  assert.equal(auth.isAuthorizedPath(projSwitched), true);
  assert.equal(auth.isAuthorizedPath(switchedWt), true);
  auth.switchWorkspace({ cwd: projOther });
  auth.revokeProjectAuthorizations([projSwitched]);
  assert.equal(auth.isAuthorizedPath(projSwitched), false);
  assert.equal(auth.isAuthorizedPath(switchedWt), false);
  assert.equal(auth.isAuthorizedPath(projOther), true);

  auth.authorizeCoworkFoldersFromSettings({
    cowork: { artifactsDir: "", trustedFolders: [coworkExtra] }
  });
  assert.equal(auth.isAuthorizedPath(coworkExtra), true);
  auth.authorizeCoworkFoldersFromSettings({
    cowork: { artifactsDir: "", trustedFolders: [] }
  });
  assert.equal(auth.isAuthorizedPath(coworkExtra), false);

  if (process.platform === "win32") {
    auth.recordWorkspace(wsDir);
    const upperCountBefore = auth.recentWorkspaces.length;
    auth.recordWorkspace(wsDir.toUpperCase());
    assert.equal(auth.recentWorkspaces.length, upperCountBefore);
  }
});

test("resolveIsTrulyPackaged 精确区分开发品牌化副本与真实生产打包应用且 Fail-Closed", () => {
  assert.equal(resolveIsTrulyPackaged({ appIsPackaged: false }), false);

  // 开发模式下位于 node_modules/electron/dist/ 的品牌化副本不得误判为已打包
  assert.equal(
    resolveIsTrulyPackaged({
      appIsPackaged: true,
      execPath: "C:\\Users\\EDY\\equaxis-agent\\desktop\\node_modules\\electron\\dist\\equaxis-desktop.exe",
      resourcesPath: "C:\\Program Files\\Fake\\resources"
    }),
    false
  );

  // 资源目录仅含 default_app.asar 且无 app.asar / app/package.json 视为未打包开发态
  assert.equal(
    resolveIsTrulyPackaged({
      appIsPackaged: true,
      execPath: "D:\\custom-dev\\equaxis-desktop.exe",
      resourcesPath: "D:\\custom-dev\\resources",
      fsExistsSync: (p) => p.endsWith("default_app.asar")
    }),
    false
  );

  // 真实生产打包态（含 app.asar、无开发目录特征）返回 true
  assert.equal(
    resolveIsTrulyPackaged({
      appIsPackaged: true,
      execPath: "C:\\Program Files\\Equaxis Desktop\\Equaxis Desktop.exe",
      resourcesPath: "C:\\Program Files\\Equaxis Desktop\\resources",
      fsExistsSync: (p) => p.endsWith("app.asar")
    }),
    true
  );

  // 探测异常 Fail-Closed 返回 true，严防安全降级
  assert.equal(
    resolveIsTrulyPackaged({
      appIsPackaged: true,
      execPath: "C:\\Program Files\\Equaxis Desktop\\Equaxis Desktop.exe",
      resourcesPath: "C:\\Program Files\\Equaxis Desktop\\resources",
      fsExistsSync: () => {
        throw new Error("disk error");
      }
    }),
    true
  );
});

test("equaxis:clipboardReadText & equaxis:clipboardWriteText enforce trusted IPC sender and string validation", async (t) => {
  const prevSkip = process.env.EQUAXIS_MAIN_SKIP_AUTOBOOT;
  const prevElectron = globalThis.__EQUAXIS_TEST_CLIPBOARD_ELECTRON__;
  process.env.EQUAXIS_MAIN_SKIP_AUTOBOOT = "1";

  let clipboardValue = "initial-clipboard";
  const handlers = new Map();
  globalThis.__EQUAXIS_TEST_CLIPBOARD_ELECTRON__ = {
    ipcMain: {
      handle(channel, fn) {
        handlers.set(channel, fn);
      }
    },
    clipboard: {
      readText() {
        return clipboardValue;
      },
      writeText(text) {
        clipboardValue = text;
      }
    },
    shell: { openExternal: async () => {}, openPath: async () => "", showItemInFolder: () => {} }
  };

  const mainStubDir = fs.mkdtempSync(path.join(cacheBase, `equaxis-main-clip-${process.pid}-`));
  t.after(() => {
    if (prevSkip === undefined) delete process.env.EQUAXIS_MAIN_SKIP_AUTOBOOT;
    else process.env.EQUAXIS_MAIN_SKIP_AUTOBOOT = prevSkip;
    if (prevElectron === undefined) delete globalThis.__EQUAXIS_TEST_CLIPBOARD_ELECTRON__;
    else globalThis.__EQUAXIS_TEST_CLIPBOARD_ELECTRON__ = prevElectron;
    fs.rmSync(mainStubDir, { recursive: true, force: true });
  });

  const mainOut = path.join(mainStubDir, "main-index.mjs");
  await esbuild({
    entryPoints: [path.join(desktopRoot, "src", "main", "index.ts")],
    outfile: mainOut,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    alias: getProtocolEsbuildAlias(repoRoot),
    external: ["ws", "@earendil-works/*", "fsevents"],
    plugins: [
      {
        name: "mock-electron-clip",
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^electron$/ }, () => ({
            path: "electron",
            namespace: "mock-electron-clip"
          }));
          pluginBuild.onLoad({ filter: /.*/, namespace: "mock-electron-clip" }, () => ({
            contents: `
              const target = () => globalThis.__EQUAXIS_TEST_CLIPBOARD_ELECTRON__ || {};
              const proxyObj = (k) => new Proxy({}, { get: (_t, p) => target()[k]?.[p] });
              export const app = proxyObj("app");
              export const BrowserWindow = new Proxy(function() {}, { get: (_t, p) => target().BrowserWindow?.[p] });
              export const clipboard = proxyObj("clipboard");
              export const dialog = proxyObj("dialog");
              export const globalShortcut = proxyObj("globalShortcut");
              export const ipcMain = proxyObj("ipcMain");
              export const Menu = proxyObj("Menu");
              export const nativeImage = proxyObj("nativeImage");
              export const nativeTheme = proxyObj("nativeTheme");
              export const Notification = function() {};
              export const powerSaveBlocker = proxyObj("powerSaveBlocker");
              export const protocol = proxyObj("protocol");
              export const session = proxyObj("session");
              export const shell = proxyObj("shell");
              export const Tray = function() {};
            `,
            loader: "js"
          }));
        }
      }
    ],
    logLevel: "silent"
  });

  const mainMod = await import(pathToFileURL(mainOut).href);
  const trustedFrame = { url: "equaxis://app/index.html" };
  const fakeWindow = { isDestroyed: () => false, webContents: { mainFrame: trustedFrame } };
  const fakeRuntime = {
    async invokeRpc() {
      return null;
    },
    async settingsGet() {
      return { cowork: { artifactsDir: "" } };
    },
    getAuthorizedWorkspaceRoots() {
      return [];
    },
    defaultCwd: repoRoot
  };
  mainMod.registerIpcHandlers(fakeRuntime, () => fakeWindow);

  const readHandler = handlers.get("equaxis:clipboardReadText");
  const writeHandler = handlers.get("equaxis:clipboardWriteText");
  assert.equal(typeof readHandler, "function");
  assert.equal(typeof writeHandler, "function");

  const trustedEvent = { sender: fakeWindow.webContents, senderFrame: trustedFrame };
  assert.equal(await readHandler(trustedEvent), "initial-clipboard");
  await writeHandler(trustedEvent, "updated-from-terminal");
  assert.equal(await readHandler(trustedEvent), "updated-from-terminal");

  await assert.rejects(() => writeHandler(trustedEvent, 12345), /must be a string/);
  await assert.rejects(() => writeHandler(trustedEvent, null), /must be a string/);

  for (const badEvent of [
    { sender: fakeWindow.webContents, senderFrame: { url: "http://127.0.0.1:3000/preview" } },
    { sender: fakeWindow.webContents, senderFrame: { url: "equaxis-sandbox://doc/1" } },
    { sender: fakeWindow.webContents, senderFrame: { url: "https://evil.test/" } },
    { sender: fakeWindow.webContents, senderFrame: { url: "equaxis://app/subframe" } }
  ]) {
    await assert.rejects(() => readHandler(badEvent), /Untrusted IPC sender blocked/);
    await assert.rejects(() => writeHandler(badEvent, "hijack"), /Untrusted IPC sender blocked/);
  }
});

test("workspace-trust-service scopes builtin extension exemption, inherits linked worktree trust, and uses UUID tmp filenames", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-ws-trust-hardening-"));
  const trustFile = path.join(tempRoot, "trust.json");
  const thirdParty = path.join(tempRoot, "third-party");
  const mainRepo = path.join(tempRoot, "main-repo");
  const linkedWt = path.join(tempRoot, "linked-wt");
  fs.mkdirSync(path.join(thirdParty, ".pi", "extensions"), { recursive: true });
  fs.mkdirSync(path.join(thirdParty, ".equaxis", "extensions"), { recursive: true });
  fs.writeFileSync(path.join(thirdParty, ".pi", "extensions", "swarm.ts"), "export default {}\n", "utf8");
  fs.writeFileSync(path.join(thirdParty, ".equaxis", "extensions", "memory.ts"), "export default {}\n", "utf8");
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  // 1) Third-party repo must NOT have builtin extension names exempted (neither .pi nor .equaxis)
  const tpStatus = getDesktopWorkspaceTrustStatus(thirdParty, { trustFile });
  assert.equal(tpStatus.riskItems.includes(".pi/extensions/swarm.ts"), true);
  assert.equal(tpStatus.riskItems.includes(".equaxis/extensions/memory.ts"), true);

  // 2) Linked git worktree inherits trust from trusted main repo
  fs.mkdirSync(mainRepo, { recursive: true });
  const git = (cwd, args) => {
    const res = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  };
  git(mainRepo, ["init"]);
  git(mainRepo, ["config", "user.email", "test@example.com"]);
  git(mainRepo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(mainRepo, "README.md"), "hello\n", "utf8");
  git(mainRepo, ["add", "README.md"]);
  git(mainRepo, ["commit", "-m", "init"]);
  git(mainRepo, ["worktree", "add", "-b", "wt-branch", linkedWt]);

  assert.equal(getDesktopWorkspaceTrustStatus(linkedWt, { trustFile }).trusted, false);
  setDesktopWorkspaceTrust(mainRepo, true, { trustFile });
  assert.equal(getDesktopWorkspaceTrustStatus(linkedWt, { trustFile }).trusted, true);

  // 3) Trust store writer source uses crypto.randomUUID() for tmp filename uniqueness
  const src = fs.readFileSync(
    path.join(desktopRoot, "src", "main", "workspace-trust-service.ts"),
    "utf8"
  );
  assert.ok(src.includes("crypto.randomUUID()"), "writeTrustStore must include crypto.randomUUID()");
  // Forged/broken backlink in linked worktree must NOT inherit trust
  const wtGitFile = fs.readFileSync(path.join(linkedWt, ".git"), "utf8");
  const wtGitDir = path.resolve(linkedWt, wtGitFile.replace(/^\s*gitdir:\s*/i, "").trim());
  fs.writeFileSync(path.join(wtGitDir, "gitdir"), path.join(tempRoot, "wrong", ".git"), "utf8");
  assert.equal(getDesktopWorkspaceTrustStatus(linkedWt, { trustFile }).trusted, false);
});

