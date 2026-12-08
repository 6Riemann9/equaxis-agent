import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { desktopRoot, loadMainModule, repoRoot } from "./load-main.mjs";

const {
  getDesktopWorkspaceTrustStatus
} = await loadMainModule("workspace-trust-service");
const { buildDecryptedVaultEnv, VAULT_STORAGE_TAG } = await loadMainModule("credential-vault");

const {
  assertTrustedIpcSender,
  createRateLimitedWindowOpenHandler,
  installSessionPermissionHandlers,
  installWebContentsNavigationGuards,
  isTrustedAppOrigin,
  resolveMainWindowEntryUrl
} = await loadMainModule("security-hardening");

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
    isVoiceMediaAllowed: () => voiceEnabled
  });

  assert.equal(typeof reqHandler, "function");
  assert.equal(typeof checkHandler, "function");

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

  // 主源 equaxis://app 允许通知；语音关闭时 media 拒绝，开启后放行
  assert.equal(ask("equaxis://app/index.html", "notifications"), true);
  assert.equal(ask("equaxis://app/index.html", "clipboard-sanitized-write"), true);
  assert.equal(ask("equaxis://app/index.html", "geolocation"), false);
  assert.equal(ask("equaxis://app/index.html", "media"), false);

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
