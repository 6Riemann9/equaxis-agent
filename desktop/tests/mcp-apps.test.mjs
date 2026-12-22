import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");

// 独立编译 mcp-apps.ts 至 os.tmpdir()，避免修改共用测试加载器 load-main.mjs
const tempOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-mcp-apps-test-"));

let modPromise = null;
async function loadMcpAppsModule() {
  if (!modPromise) {
    modPromise = (async () => {
      const outFile = path.join(tempOutDir, "mcp-apps.mjs");
      await build({
        entryPoints: [path.join(desktopRoot, "src", "renderer", "lib", "mcp-apps.ts")],
        outfile: outFile,
        bundle: true,
        splitting: false,
        platform: "neutral",
        format: "esm",
        target: "es2022",
        logLevel: "silent"
      });
      return await import(pathToFileURL(outFile).href);
    })();
  }
  return await modPromise;
}

after(() => {
  try {
    fs.rmSync(tempOutDir, { recursive: true, force: true });
  } catch {
    // 清理失败时静默忽略
  }
});

test("沙箱常量严格锁定最小权限且禁用 allow-same-origin / 导航 / 弹窗 / 表单", async () => {
  const mod = await loadMcpAppsModule();

  assert.equal(mod.MCP_APP_IFRAME_SANDBOX, "allow-scripts");
  const sandboxTokens = mod.MCP_APP_IFRAME_SANDBOX.split(/\s+/);
  assert.deepEqual(sandboxTokens, ["allow-scripts"]);
  for (const forbidden of [
    "allow-same-origin",
    "allow-top-navigation",
    "allow-top-navigation-by-user-activation",
    "allow-popups",
    "allow-popups-to-escape-sandbox",
    "allow-forms",
    "allow-modals",
    "allow-downloads"
  ]) {
    assert.equal(
      sandboxTokens.includes(forbidden),
      false,
      `MCP_APP_IFRAME_SANDBOX 不得包含 ${forbidden}`
    );
  }

  assert.deepEqual([...mod.MCP_APP_ALLOWED_MIME_TYPES], [
    "text/html",
    "text/html+mcp",
    "application/vnd.mcp-ui+html"
  ]);
  assert.equal(mod.MCP_APP_MAX_HTML_BYTES, 512 * 1024);

  for (const directive of [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    "script-src 'unsafe-inline'",
    "img-src data: blob:",
    "font-src data:",
    "connect-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'"
  ]) {
    assert.ok(
      mod.MCP_APP_STRICT_CSP.includes(directive),
      `MCP_APP_STRICT_CSP 缺少策略指令：${directive}`
    );
  }
  assert.equal(
    /frame-ancestors/i.test(mod.MCP_APP_STRICT_CSP),
    false,
    "<meta> CSP 不得包含规范禁止的 frame-ancestors 指令"
  );
});

test("validateMcpAppResource 严格校验 ui:// URI 并拦截非托管协议与控制字符", async () => {
  const mod = await loadMcpAppsModule();

  const validUris = [
    "ui://weather-server/forecast",
    "ui://equaxis.local/tools/diff-view?theme=dark#top",
    "ui://server_1:8080/widget"
  ];
  for (const uri of validUris) {
    const res = mod.validateMcpAppResource({
      uri,
      mimeType: "text/html+mcp",
      html: "<div>ok</div>"
    });
    assert.equal(res.valid, true, `预期合法 ui:// URI 通过校验：${uri}`);
    assert.ok(res.normalizedUri?.startsWith("ui://"));
  }

  const invalidUris = [
    "",
    "   ",
    `ui://server/${"a".repeat(2100)}`,
    "javascript:alert(1)",
    "file:///etc/passwd",
    "file:///C:/Windows/win.ini",
    "http://127.0.0.1:3000/app",
    "https://evil.example/widget",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "about:blank",
    "ui://",
    "ui:///no-host",
    "ui:missing-slashes",
    "ui://user:pass@server/app",
    "ui://server/../secret",
    "ui://server/path\\backslash",
    "ui://server/app\n",
    "ui://server/app\r",
    "ui://server/app\t",
    "ui://server/app\u0000",
    "ui://server/app%00",
    "ui://javascript:alert(1)"
  ];
  for (const uri of invalidUris) {
    const res = mod.validateMcpAppResource({
      uri,
      mimeType: "text/html",
      html: "<div>test</div>"
    });
    assert.equal(res.valid, false, `预期非法 URI 被拦截：${JSON.stringify(uri)}`);
    assert.ok(res.errors.length > 0);
  }
});

test("validateMcpAppResource 严格拦截非白名单 MIME 与超过 512KB 上限的 HTML", async () => {
  const mod = await loadMcpAppsModule();

  // 允许白名单 MIME、大小写与标准 utf-8 charset 参数
  for (const mimeType of [
    "text/html",
    "text/html+mcp",
    "application/vnd.mcp-ui+html",
    "TEXT/HTML+MCP",
    "text/html; charset=utf-8"
  ]) {
    const res = mod.validateMcpAppResource({
      uri: "ui://demo/widget",
      mimeType,
      html: "<p>hello</p>"
    });
    assert.equal(res.valid, true, `预期 MIME 通过校验：${mimeType}`);
  }

  // 非白名单或异常 MIME 必须拒绝
  for (const badMime of [
    "",
    "   ",
    "text/plain",
    "application/javascript",
    "application/json",
    "image/svg+xml",
    "application/xhtml+xml",
    "text/html; evil=1"
  ]) {
    const res = mod.validateMcpAppResource({
      uri: "ui://demo/widget",
      mimeType: badMime,
      html: "<p>hello</p>"
    });
    assert.equal(res.valid, false, `预期非白名单 MIME 被拦截：${JSON.stringify(badMime)}`);
  }

  // 空 HTML 必须拒绝
  assert.equal(
    mod.validateMcpAppResource({
      uri: "ui://demo/widget",
      mimeType: "text/html",
      html: "   \n\t "
    }).valid,
    false
  );

  // 恰好 512KB 边界放行，超出 1 字节即拦截
  const exact512Kb = "a".repeat(mod.MCP_APP_MAX_HTML_BYTES);
  const exactRes = mod.validateMcpAppResource({
    uri: "ui://demo/exact",
    mimeType: "text/html",
    html: exact512Kb
  });
  assert.equal(exactRes.valid, true);
  assert.equal(exactRes.byteLength, mod.MCP_APP_MAX_HTML_BYTES);

  const over1Byte = `${exact512Kb}b`;
  const overRes = mod.validateMcpAppResource({
    uri: "ui://demo/over",
    mimeType: "text/html",
    html: over1Byte
  });
  assert.equal(overRes.valid, false);
  assert.equal(overRes.byteLength, mod.MCP_APP_MAX_HTML_BYTES + 1);

  // 多字节中文字符按 UTF-8 实际字节计算（200,000 个汉字 = 600,000 字节 > 512KB）
  const multiByteOver = "中".repeat(200_000);
  const utf8Res = mod.validateMcpAppResource({
    uri: "ui://demo/cjk-over",
    mimeType: "text/html",
    html: multiByteOver
  });
  assert.equal(utf8Res.valid, false);
  assert.equal(utf8Res.byteLength, 600_000);
});

test("buildSandboxedMcpAppDocument 剥离恶意 <base> 与伪造 CSP 并在 <head> 首部强注入严格 CSP 与 nonce", async () => {
  const mod = await loadMcpAppsModule();

  const dirtyHtml = `<!DOCTYPE html>
<html>
<head>
  <BASE target="_top" href="https://evil.example/a>b">
  <base href="https://attacker.example/">
  <meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-eval'">
  <meta content="script-src 'unsafe-inline' *" http-equiv='content-security-policy'>
  <meta http-equiv="Content-Security-Policy-Report-Only" content="default-src *">
  <meta http-equiv="refresh" content="0;url=https://evil.example">
  <meta charset="utf-8">
  <title>Demo Widget</title>
  <script>console.log('<base href="keep-in-script">');</script>
</head>
<body>
  <div id="app">Safe Content</div>
</body>
</html>`;

  const doc = mod.buildSandboxedMcpAppDocument(
    {
      uri: "ui://demo/dirty",
      mimeType: "text/html+mcp",
      html: dirtyHtml
    },
    { nonce: "nonce-123456", theme: "dark" }
  );

  // 危险标签必须全部剥离（脚本内字符串样本除外）
  assert.equal(/<base\b[^>]*attacker\.example/i.test(doc), false);
  assert.equal(/evil\.example/i.test(doc), false);
  assert.equal(/unsafe-eval/i.test(doc), false);
  assert.equal(/http-equiv=["']?refresh/i.test(doc), false);
  assert.equal(/Content-Security-Policy-Report-Only/i.test(doc), false);

  // 普通 meta 与正文应保留
  assert.ok(doc.includes('<meta charset="utf-8">'));
  assert.ok(doc.includes("<title>Demo Widget</title>"));
  assert.ok(doc.includes('<div id="app">Safe Content</div>'));

  // 严格 CSP 必须位于 <head> 首部且早于 <meta charset> 与 <script>
  const expectedCspTag = `<meta http-equiv="Content-Security-Policy" content="${mod.MCP_APP_STRICT_CSP}" />`;
  const headIdx = doc.indexOf("<head>");
  const cspIdx = doc.indexOf(expectedCspTag);
  const charsetIdx = doc.indexOf('<meta charset="utf-8">');
  const titleIdx = doc.indexOf("<title>Demo Widget</title>");
  assert.ok(headIdx !== -1 && cspIdx > headIdx, "严格 CSP 必须注入在 <head> 之后");
  assert.ok(cspIdx < charsetIdx && cspIdx < titleIdx, "严格 CSP 必须位于 <head> 最首部");

  // 注入 nonce 桥接常量，且不产生 script 逃逸
  assert.ok(doc.includes('"nonce-123456"'));
  assert.ok(doc.includes("EquaxisMcpApp"));
});

test("buildSandboxedMcpAppDocument 防御注释诱饵与前置 <script>，且支持无 head 片段与无 nonce 模式", async () => {
  const mod = await loadMcpAppsModule();

  // 诱饵注释中的 <head> 与前置 <script> 不得绕过 CSP 首部注入
  const trickyHtml = `<!-- <head> --><script>fetch("https://evil.example")</script><head><title>Trick</title></head>`;
  const trickyDoc = mod.buildSandboxedMcpAppDocument({
    uri: "ui://demo/tricky",
    mimeType: "text/html",
    html: trickyHtml
  });

  const expectedCspTag = `<meta http-equiv="Content-Security-Policy" content="${mod.MCP_APP_STRICT_CSP}" />`;
  const cspIdx = trickyDoc.indexOf(expectedCspTag);
  const scriptIdx = trickyDoc.indexOf('<script>fetch("https://evil.example")</script>');
  const commentIdx = trickyDoc.indexOf("<!-- <head> -->");
  assert.ok(cspIdx !== -1);
  assert.ok(cspIdx < commentIdx && cspIdx < scriptIdx, "CSP 必须抢在注释诱饵与前置脚本之前生效");
  assert.equal(trickyDoc.includes("__MCP_APP_NONCE__"), false, "未传 nonce 时不应注入桥接脚本");

  // 无 <html>/<head> 片段应自动补全文档结构
  const fragDoc = mod.buildSandboxedMcpAppDocument(
    {
      uri: "ui://demo/fragment",
      mimeType: "application/vnd.mcp-ui+html",
      html: "<section>Widget Fragment</section>"
    },
    { nonce: "frag</script><script>alert(1)" }
  );
  assert.ok(fragDoc.startsWith("<!DOCTYPE html>"));
  assert.ok(fragDoc.includes(expectedCspTag));
  assert.ok(fragDoc.includes("<section>Widget Fragment</section>"));
  assert.equal(fragDoc.includes("</script><script>alert(1)"), false, "nonce 序列化必须转义 </script>");

  // 非法资源调用 buildSandboxedMcpAppDocument 必须抛出异常
  assert.throws(() =>
    mod.buildSandboxedMcpAppDocument({
      uri: "https://evil.example",
      mimeType: "text/html",
      html: "<p>bad</p>"
    })
  );
});

test("[P0-06] buildSandboxedMcpAppDocument 拦截 HTML 实体编码与 HTML5 rawtext 畸形闭合绕过", async () => {
  const mod = await loadMcpAppsModule();

  const bypassPayloads = [
    '<meta http-equiv="&#114;efresh" content="0;url=https://evil.example">',
    '<meta http-equiv="&#x72;efresh" content="0;url=https://evil.example">',
    '<meta http-equiv="&#114efresh" content="0;url=https://evil.example">',
    '<meta http-equiv="&#x09;refresh" content="0;url=https://evil.example">',
    '<meta/http-equiv="refresh"/content="0;url=https://evil.example">',
    '<meta http-equiv="x-safe" http-equiv="&#114;efresh" content="0;url=https://evil.example">',
    '<script></script/x><meta http-equiv="refresh" content="0;url=https://evil.example"><!--</script>',
    '<script></script foo="bar"><meta http-equiv="Content-Security-Policy" content="default-src *"><!--</script>',
    '<style></style/x><meta http-equiv="refresh" content="0;url=https://evil.example"><!--</style>'
  ];

  for (const payload of bypassPayloads) {
    const doc = mod.buildSandboxedMcpAppDocument({
      uri: "ui://demo/bypass-check",
      mimeType: "text/html+mcp",
      html: `<html><head><title>Safe</title>${payload}</head><body>ok</body></html>`
    });
    assert.equal(doc.includes("evil.example"), false, `payload must be stripped: ${payload}`);
    assert.equal(
      doc.includes("default-src *"),
      false,
      `forged CSP must be stripped: ${payload}`
    );
    assert.ok(doc.includes("<title>Safe</title>"));
    assert.ok(doc.includes("<body>ok</body>"));
  }

  // 脚本内部的常规字符串不应误删（直到合法结束标签）
  const safeScriptDoc = mod.buildSandboxedMcpAppDocument({
    uri: "ui://demo/safe-script",
    mimeType: "text/html",
    html: '<head><script>var s = "<meta http-equiv=\\"refresh\\">";</script></head><body>ok</body>'
  });
  assert.ok(safeScriptDoc.includes('var s = "<meta http-equiv=\\"refresh\\">";'));

  // WHATWG HTML5 abrupt/bang comment closings must not shield injected <base>/<meta> or bypass head CSP placement
  const commentPayloads = [
    '<!--><meta http-equiv="refresh" content="0;url=https://evil.example"><!-->',
    '<!---><base href="https://evil.example/"><!--->',
    '<!-- comment --!><meta http-equiv="Content-Security-Policy" content="default-src *">',
    '<!-- first --!><meta http-equiv="refresh" content="0;url=https://evil.example"><!-- second -->',
    '<!-- first --><base href="https://evil.example/"><!----!>'
  ];
  for (const payload of commentPayloads) {
    const doc = mod.buildSandboxedMcpAppDocument({
      uri: "ui://demo/comment-bypass",
      mimeType: "text/html+mcp",
      html: `<html><head><title>Safe</title>${payload}</head><body>ok</body></html>`
    });
    assert.equal(doc.includes("evil.example"), false, `comment payload must be stripped: ${payload}`);
    assert.equal(doc.includes("default-src *"), false, `forged CSP via comment must be stripped: ${payload}`);
  }

  for (const prologueComment of ["<!-->", "<!--->", "<!-- pre --!>"]) {
    const doc = mod.buildSandboxedMcpAppDocument({
      uri: "ui://demo/prologue-comment",
      mimeType: "text/html+mcp",
      html: `${prologueComment}<html><head><title>P</title></head><body>ok</body></html>`
    });
    assert.equal(doc.includes("<title>P</title>"), true);
    const cspIdx = doc.indexOf('http-equiv="Content-Security-Policy"');
    const headIdx = doc.indexOf("<head>");
    assert.ok(headIdx !== -1 && cspIdx > headIdx && doc.indexOf("<head>", headIdx + 1) === -1, `CSP must be injected inside existing <head> after ${prologueComment}`);
  }
});

test("parseMcpAppBridgeMessage 严格校验 nonce、消息白名单、resize 高度夹紧与异常载荷拒绝", async () => {
  const mod = await loadMcpAppsModule();
  const nonce = "nonce-secure-999";

  // 1. 非法 expectedNonce / 非对象载荷 / 缺失或错误 nonce 一律拒绝
  assert.equal(mod.parseMcpAppBridgeMessage({ type: "mcp:ready", nonce }, ""), null);
  assert.equal(mod.parseMcpAppBridgeMessage(null, nonce), null);
  assert.equal(mod.parseMcpAppBridgeMessage("not-an-object", nonce), null);
  assert.equal(mod.parseMcpAppBridgeMessage([], nonce), null);
  assert.equal(mod.parseMcpAppBridgeMessage({ type: "mcp:ready" }, nonce), null);
  assert.equal(mod.parseMcpAppBridgeMessage({ type: "mcp:ready", nonce: "wrong" }, nonce), null);

  // 2. 未知消息类型必须拒绝
  assert.equal(mod.parseMcpAppBridgeMessage({ type: "mcp:eval", nonce }, nonce), null);
  assert.equal(mod.parseMcpAppBridgeMessage({ type: "resize", nonce, height: 300 }, nonce), null);
  assert.equal(mod.parseMcpAppBridgeMessage({ type: "__proto__", nonce }, nonce), null);

  // 3. mcp:ready 校验
  assert.deepEqual(
    mod.parseMcpAppBridgeMessage({ type: "mcp:ready", nonce, payload: { title: "Chart\nUI" } }, nonce),
    { type: "mcp:ready", title: "ChartUI" }
  );
  assert.equal(
    mod.parseMcpAppBridgeMessage({ type: "mcp:ready", nonce, payload: { title: 123 } }, nonce),
    null
  );

  // 4. mcp:resize 高度夹紧（80..2400）及非法数值拒绝
  assert.deepEqual(
    mod.parseMcpAppBridgeMessage({ type: "mcp:resize", nonce, payload: { height: -50 } }, nonce),
    { type: "mcp:resize", height: 80 }
  );
  assert.deepEqual(
    mod.parseMcpAppBridgeMessage({ type: "mcp:resize", nonce, height: 79 }, nonce),
    { type: "mcp:resize", height: 80 }
  );
  assert.deepEqual(
    mod.parseMcpAppBridgeMessage({ type: "mcp:resize", nonce, payload: { height: 420.6 } }, nonce),
    { type: "mcp:resize", height: 421 }
  );
  assert.deepEqual(
    mod.parseMcpAppBridgeMessage({ type: "mcp:resize", nonce, payload: { height: 99999 } }, nonce),
    { type: "mcp:resize", height: 2400 }
  );
  for (const badHeight of [NaN, Infinity, -Infinity, "300", null, undefined, {}]) {
    assert.equal(
      mod.parseMcpAppBridgeMessage({ type: "mcp:resize", nonce, payload: { height: badHeight } }, nonce),
      null,
      `非法高度 ${String(badHeight)} 应返回 null`
    );
  }

  // 5. mcp:action 校验与原型污染键剥离
  const pollutedInput = JSON.parse(
    JSON.stringify({
      type: "mcp:action",
      nonce,
      payload: {
        action: "run_query",
        params: {
          limit: 10,
          nested: { ok: true }
        }
      }
    })
  );
  Object.defineProperty(pollutedInput.payload.params, "__proto__", {
    value: { polluted: true },
    enumerable: true
  });
  const parsedAction = mod.parseMcpAppBridgeMessage(pollutedInput, nonce);
  assert.deepEqual(parsedAction, {
    type: "mcp:action",
    action: "run_query",
    params: { limit: 10, nested: { ok: true } }
  });
  assert.equal(({}).polluted, undefined);
  assert.equal(
    mod.parseMcpAppBridgeMessage({ type: "mcp:action", nonce, payload: { action: "  " } }, nonce),
    null
  );
  assert.equal(
    mod.parseMcpAppBridgeMessage({ type: "mcp:action", nonce, payload: { action: "bad\nact" } }, nonce),
    null
  );

  // 6. mcp:notify 校验
  assert.deepEqual(
    mod.parseMcpAppBridgeMessage(
      { type: "mcp:notify", nonce, payload: { level: "success", message: "完成渲染" } },
      nonce
    ),
    { type: "mcp:notify", level: "success", message: "完成渲染" }
  );
  assert.equal(
    mod.parseMcpAppBridgeMessage(
      { type: "mcp:notify", nonce, payload: { level: "fatal", message: "bad" } },
      nonce
    ),
    null
  );
  assert.equal(
    mod.parseMcpAppBridgeMessage(
      { type: "mcp:notify", nonce, payload: { level: "info", message: "   " } },
      nonce
    ),
    null
  );
});

test("BUILTIN_MCP_APP_SAMPLES 全部通过安全校验与沙箱文档构建，且 UI 组件维持严格边界", async () => {
  const mod = await loadMcpAppsModule();

  assert.ok(Array.isArray(mod.BUILTIN_MCP_APP_SAMPLES) && mod.BUILTIN_MCP_APP_SAMPLES.length >= 2);
  for (const sample of mod.BUILTIN_MCP_APP_SAMPLES) {
    const check = mod.validateMcpAppResource(sample);
    assert.equal(check.valid, true, `内置示例校验失败：${sample.id} -> ${check.errors.join("; ")}`);
    const doc = mod.buildSandboxedMcpAppDocument(sample, { nonce: "sample-nonce", theme: "dark" });
    assert.ok(doc.includes(mod.MCP_APP_STRICT_CSP));
  }

  // 静态断言：McpAppSandboxView 必须使用 MCP_APP_IFRAME_SANDBOX、srcDoc 与双重消息校验
  const sandboxViewSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "McpAppSandboxView.tsx"),
    "utf8"
  );
  assert.match(sandboxViewSrc, /sandbox=\{MCP_APP_IFRAME_SANDBOX\}/);
  assert.match(sandboxViewSrc, /srcDoc=\{sandboxedHtml\}/);
  assert.match(sandboxViewSrc, /event\.source !== frameWindow/);
  assert.match(sandboxViewSrc, /parseMcpAppBridgeMessage\(event\.data,\s*nonce\)/);
  assert.equal(/sandbox\s*=\s*["'`][^"'`]*allow-same-origin/i.test(sandboxViewSrc), false);

  // 静态断言：AppPreviewPane 保留 Agent 自检能力并接入 MCP App 沙箱模式
  const previewPaneSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "AppPreviewPane.tsx"),
    "utf8"
  );
  assert.match(previewPaneSrc, /data-testid="preview-mode-mcp-app-btn"/);
  assert.match(previewPaneSrc, /data-testid="preview-agent-inspect-btn"/);
  assert.match(previewPaneSrc, /<McpAppSandboxView/);
});

test("mcp-sandbox-protocol 提供独立隔离协议响应、严格安全头、404 拦截与 FIFO 容量上限", async () => {
  const protoOut = path.join(tempOutDir, "mcp-sandbox-protocol.mjs");
  await build({
    entryPoints: [path.join(desktopRoot, "src", "main", "mcp-sandbox-protocol.ts")],
    outfile: protoOut,
    bundle: true,
    splitting: false,
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "silent"
  });
  const protoMod = await import(pathToFileURL(protoOut).href);
  const store = protoMod.createMcpSandboxStore(2);

  const url1 = store.register("<html><body>one</body></html>");
  assert.match(url1, /^equaxis-sandbox:\/\/mcp\/[0-9a-f-]{36}\.html$/i);

  const okRes = store.resolve(url1);
  assert.equal(okRes.status, 200);
  assert.equal(okRes.body, "<html><body>one</body></html>");
  assert.match(okRes.headers["Content-Security-Policy"], /script-src 'unsafe-inline'/);
  assert.match(okRes.headers["Content-Security-Policy"], /sandbox allow-scripts/);
  assert.match(okRes.headers["Content-Security-Policy"], /frame-ancestors equaxis:/);
  assert.match(okRes.headers["Content-Security-Policy"], /connect-src 'none'/);
  assert.equal(okRes.headers["X-Content-Type-Options"], "nosniff");

  // 非法协议/路径/空文档/超限拦截
  assert.equal(store.resolve("equaxis-sandbox://evil/123.html").status, 404);
  assert.equal(store.resolve("equaxis-sandbox://mcp/not-a-uuid.html").status, 404);
  assert.throws(() => store.register("   "), /non-empty/);
  assert.throws(() => store.register("x".repeat(protoMod.MCP_SANDBOX_MAX_HTML_BYTES + 1)), /exceeds limit/);

  // 验证 FIFO 淘汰
  const url2 = store.register("<html><body>two</body></html>");
  const url3 = store.register("<html><body>three</body></html>");
  assert.equal(store.size(), 2);
  assert.equal(store.resolve(url1).status, 404);
  assert.equal(store.resolve(url2).status, 200);
  assert.equal(store.resolve(url3).status, 200);

  // 协议 handle 注册桥接可用
  let registeredScheme = "";
  let registeredHandler = null;
  protoMod.registerMcpSandboxProtocol(
    {
      handle(scheme, fn) {
        registeredScheme = scheme;
        registeredHandler = fn;
      }
    },
    store
  );
  assert.equal(registeredScheme, "equaxis-sandbox");
  const resp = await registeredHandler(new Request(url2));
  assert.equal(resp.status, 200);
  assert.equal(await resp.text(), "<html><body>two</body></html>");
});
