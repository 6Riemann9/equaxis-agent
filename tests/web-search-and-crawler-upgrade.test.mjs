import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import toolCatalogExtension from "../.pi/extensions/tool-catalog.ts";
import { validateToolInput } from "../src/policy/input-validation.mjs";
import {
  DEFAULT_MAX_RESPONSE_BYTES,
  assertSafeProxyTargetUrl,
  crawlWeb,
  extractHtmlContent,
  formatCrawlResult,
  formatSearchResult,
  isBlockedIpAddress,
  isTunFakeIpAddress,
  resolveAndPinUrl,
  resolveProxyUrlForTarget,
  searchWeb
} from "../src/web-crawler.mjs";
import { detectSpaShellHint } from "../src/web-crawler/html.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("TUN Fake-IP (198.18.0.0/15) allowed only for resolved FQDN while keeping literal/intranet/private strict", async () => {
  assert.equal(isTunFakeIpAddress("198.18.3.228"), true);
  assert.equal(isTunFakeIpAddress("198.19.0.42"), true);
  assert.equal(isTunFakeIpAddress("93.184.216.34"), false);
  // 原始 isBlockedIpAddress 保持严格，避免旁路私网校验
  assert.equal(isBlockedIpAddress("198.18.0.1"), true);

  const pinned = await resolveAndPinUrl("https://developer.apple.com/design/", {
    resolveHost: async () => [{ address: "198.18.3.228", family: 4 }]
  });
  assert.deepEqual(pinned.pinnedAddresses, [{ address: "198.18.3.228", family: 4 }]);

  // URL 直接写 IP 字面量时依然严格拦截
  await assert.rejects(() => resolveAndPinUrl("http://198.18.0.1/admin"), /private or reserved/);

  // 无点号的单标签内网名解析成 198.18 依然拦截
  await assert.rejects(
    () => resolveAndPinUrl("http://intranet/", { resolveHost: async () => [{ address: "198.18.0.1", family: 4 }] }),
    /private or reserved/
  );

  // 真实私网/回环/元数据段对合法外网域名仍一律拦截
  for (const blockedIp of ["127.0.0.1", "10.0.0.8", "172.16.5.4", "192.168.1.1", "169.254.169.254", "100.64.0.1", "::1"]) {
    await assert.rejects(
      () => resolveAndPinUrl("https://example.com/", { resolveHost: async () => [{ address: blockedIp, family: blockedIp.includes(":") ? 6 : 4 }] }),
      /private or reserved/,
      `FQDN -> ${blockedIp} must remain blocked`
    );
  }

  // 显式关闭或设置环境变量 EQUAXIS_WEB_BLOCK_TUN_FAKE_IP=1 后恢复拦截 198.18
  await assert.rejects(
    () =>
      resolveAndPinUrl("https://example.com/", {
        resolveHost: async () => [{ address: "198.18.3.228", family: 4 }],
        allowTunFakeIp: false
      }),
    /private or reserved/
  );
});

test("HTTP/HTTPS proxy routing honors NO_PROXY, forwards HTTP via loopback proxy, and enforces SSRF before proxy", async (t) => {
  const env = {
    HTTP_PROXY: "http://127.0.0.1:7890",
    HTTPS_PROXY: "http://127.0.0.1:7897",
    NO_PROXY: "localhost,.internal.corp,127.0.0.1"
  };
  assert.equal(resolveProxyUrlForTarget("https://api.github.com/repos", env)?.href, "http://127.0.0.1:7897/");
  assert.equal(resolveProxyUrlForTarget("http://example.com/docs", env)?.href, "http://127.0.0.1:7890/");
  assert.equal(resolveProxyUrlForTarget("https://docs.internal.corp/spec", env), null);
  assert.equal(resolveProxyUrlForTarget("http://localhost:3000/", env), null);

  assert.throws(() => assertSafeProxyTargetUrl("http://127.0.0.1:8080/secret"), /private or reserved/);
  assert.throws(() => assertSafeProxyTargetUrl("http://169.254.169.254/latest/meta-data"), /private or reserved/);
  assert.throws(() => assertSafeProxyTargetUrl("http://metadata.internal/token"), /local hostname/);

  let seenAbsoluteUrl = "";
  let seenHostHeader = "";
  const proxyServer = http.createServer((req, res) => {
    seenAbsoluteUrl = req.url ?? "";
    seenHostHeader = String(req.headers.host ?? "");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<html><head><title>Proxied OK</title></head><body><main><h1>Proxy Works</h1><p>Content via HTTP proxy.</p></main></body></html>");
  });
  await new Promise((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
  t.after(() => proxyServer.close());
  const proxyPort = proxyServer.address().port;

  // 即使没有本地 DNS，只要走代理也能正确请求并通过 SSRF 前置校验
  const res = await crawlWeb(
    { url: "http://public-via-proxy.example/guide" },
    {
      proxyUrl: `http://127.0.0.1:${proxyPort}`,
      resolveHost: async () => {
        throw new Error("local DNS should not block proxied host");
      }
    }
  );
  assert.equal(res.pageCount, 1);
  assert.equal(res.pages[0].ok, true);
  assert.equal(res.pages[0].title, "Proxied OK");
  assert.match(res.pages[0].markdown, /# Proxy Works/);
  assert.equal(seenAbsoluteUrl, "http://public-via-proxy.example/guide");
  assert.equal(seenHostHeader, "public-via-proxy.example");
});

test("extractHtmlContent produces structured Markdown without nav/footer noise and keeps text compat + SPA hint", () => {
  const html = `
    <html>
      <head>
        <title>Dark UI &mdash; Guide</title>
        <meta name="description" content="Practical dark surface tokens &amp; APCA contrast.">
      </head>
      <body>
        <nav><a href="/home">Nav Home</a></nav>
        <main>
          <h1>Surface Tokens</h1>
          <p>Avoid pure black backgrounds &ndash; use layered surfaces.</p>
          <pre><code class="language-css">:root { --bg: #0e0e11; }</code></pre>
          <ul><li>Use <code>border</code> for elevation</li></ul>
          <blockquote>Keep body text at Lc 85+</blockquote>
          <a href="/tokens#top">Full Matrix</a>
        </main>
        <footer>Copyright 2026</footer>
      </body>
    </html>
  `;
  const out = extractHtmlContent(html, "https://design.example/guide");
  assert.equal(out.title, "Dark UI — Guide");
  assert.equal(out.description, "Practical dark surface tokens & APCA contrast.");
  assert.doesNotMatch(out.markdown, /Nav Home|Copyright 2026/);
  assert.match(out.markdown, /# Surface Tokens/);
  assert.match(out.markdown, /```css\n:root \{ --bg: #0e0e11; \}\n```/);
  assert.match(out.markdown, /- Use `border` for elevation/);
  assert.match(out.markdown, /> Keep body text at Lc 85\+/);
  assert.match(out.markdown, /\[Full Matrix\]\(https:\/\/design\.example\/tokens\)/);
  assert.match(out.text, /Surface Tokens/);

  const spaHtml = `<!doctype html><html><body><div id="root"></div><script src="/app.js"></script></body></html>`;
  const spaOut = extractHtmlContent(spaHtml, "https://spa.example/");
  assert.match(detectSpaShellHint(spaHtml, spaOut.text), /browser_action/);
});

test("searchWeb cascades Tavily -> DuckDuckGo (uddg unwrap) -> Bing (a1 unwrap) -> Wikipedia and runs fetchTop", async () => {
  const bingTargetB64 = Buffer.from("https://web.example/bing-hit", "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  const ddgHtml = `
    <div class="result results_links">
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example%2Fapca&amp;rut=abc">APCA Official Docs</a>
      <a class="result__snippet">Perceptual contrast guidelines for dark UI.</a>
    </div>
    <div class="result results_links">
      <a class="result__a" href="//duckduckgo.com/y.js?ad_provider=test">Sponsored Ad</a>
    </div>
    <div class="result results_links">
      <a class="result__a" href="https://other.invalid/ignored">Ignored Other Domain</a>
    </div>
  `;

  const isTestHost = (rawUrl, domain) => {
    try {
      const host = new URL(rawUrl).hostname.toLowerCase();
      return host === domain || host.endsWith(`.${domain}`);
    } catch {
      return false;
    }
  };

  let ddgShouldChallenge = false;
  const fetchImpl = async (url) => {
    const href = String(url);
    const parsed = new URL(href);
    if (isTestHost(href, "api.tavily.com")) {
      return new Response(
        JSON.stringify({
          results: [{ title: "Tavily APCA", url: "https://tavily.example/apca", content: "Tavily snippet" }]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (isTestHost(href, "duckduckgo.com")) {
      if (ddgShouldChallenge) {
        return new Response("<html><form class='captcha-form'>Please verify you are human</form></html>", {
          status: 429,
          headers: { "content-type": "text/html" }
        });
      }
      return new Response(ddgHtml, { status: 200, headers: { "content-type": "text/html" } });
    }
    if (isTestHost(href, "bing.com") && parsed.pathname.startsWith("/search")) {
      return new Response(
        `<ol id="b_results"><li class="b_algo"><h2><a href="https://www.bing.com/ck/a?!&amp;u=a1${bingTargetB64}">Bing APCA Note</a></h2><div class="b_caption"><p>Decoded target link</p></div></li></ol>`,
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }
    if (href === "https://docs.example/apca") {
      return new Response("<title>APCA Spec</title><main><h1>Lc 90 Target</h1><p>Body contrast detail.</p></main>", {
        status: 200,
        headers: { "content-type": "text/html" }
      });
    }
    return new Response("not found", { status: 404 });
  };

  const resolveHost = async () => [{ address: "93.184.216.34", family: 4 }];
  const emptyEnvDir = path.join(REPO_ROOT, ".nonexistent-env-for-test");

  // 1) 无密钥模式自动走 DDG，解包 uddg、过滤广告、按 domains 筛选并抓取 fetchTop 正文
  const ddgRes = await searchWeb(
    { query: "APCA contrast", domains: ["docs.example"], fetchTop: 1 },
    { fetchImpl, resolveHost, env: {}, envFilePath: emptyEnvDir }
  );
  assert.equal(ddgRes.provider, "duckduckgo");
  assert.equal(ddgRes.resultCount, 1);
  assert.equal(ddgRes.results[0].url, "https://docs.example/apca");
  assert.match(ddgRes.results[0].excerpt ?? "", /# Lc 90 Target/);
  assert.match(formatSearchResult(ddgRes), /## \[1\] APCA Official Docs/);

  // 2) DDG 遭遇 429/验证码挑战时，优雅降级至 Bing 并解包 a1 跳转链接
  ddgShouldChallenge = true;
  const bingRes = await searchWeb(
    { query: "APCA contrast" },
    { fetchImpl, resolveHost, env: {}, envFilePath: emptyEnvDir }
  );
  assert.equal(bingRes.provider, "bing");
  assert.equal(bingRes.results[0].url, "https://web.example/bing-hit");
  assert.ok(bingRes.providerErrors.some((e) => e.provider === "duckduckgo"));

  // 3) 配有 TAVILY_API_KEY 时自动优先 Tavily
  const tavilyRes = await searchWeb(
    { query: "APCA contrast" },
    { fetchImpl, resolveHost, env: { TAVILY_API_KEY: "tvly-test-key" }, envFilePath: emptyEnvDir }
  );
  assert.equal(tavilyRes.provider, "tavily");
  assert.equal(tavilyRes.results[0].url, "https://tavily.example/apca");

  // 4) Bing RSS XML 解析与 Wikipedia 多词 OR 放宽兜底
  const rssWikiFetch = async (u) => {
    const href = String(u);
    const parsed = new URL(href);
    if (isTestHost(href, "duckduckgo.com")) {
      return new Response("<html>challenge</html>", { status: 202, headers: { "content-type": "text/html" } });
    }
    if (isTestHost(href, "cn.bing.com") && parsed.searchParams.get("format") === "rss") {
      return new Response(
        `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><item><title>APCA &amp; Dark Mode</title><link>https://rss.example/apca-guide</link><description>Contrast guide via &lt;b&gt;Bing RSS&lt;/b&gt;.</description><pubDate>Mon, 07 Dec 2026 03:00:00 GMT</pubDate></item></channel></rss>`,
        { status: 200, headers: { "content-type": "application/xml" } }
      );
    }
    if (isTestHost(href, "bing.com")) {
      return new Response(`<?xml version="1.0"?><rss version="2.0"><channel></channel></rss>`, {
        status: 200,
        headers: { "content-type": "application/xml" }
      });
    }
    if (isTestHost(href, "wikipedia.org") && parsed.pathname.startsWith("/w/api.php")) {
      const sr = new URL(href).searchParams.get("srsearch") ?? "";
      const hits = sr.includes(" OR ")
        ? [{ title: "Dark mode", snippet: "<span class='searchmatch'>Dark</span> mode UI" }]
        : [];
      return new Response(JSON.stringify({ query: { search: hits } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    return new Response("not found", { status: 404 });
  };
  const rssRes = await searchWeb(
    { query: "APCA dark mode" },
    { fetchImpl: rssWikiFetch, resolveHost, env: {}, envFilePath: emptyEnvDir }
  );
  assert.equal(rssRes.provider, "bing");
  assert.equal(rssRes.results[0].url, "https://rss.example/apca-guide");
  assert.equal(rssRes.results[0].title, "APCA & Dark Mode");
  assert.equal(rssRes.results[0].snippet, "Contrast guide via Bing RSS .");

  const wikiRes = await searchWeb(
    { query: "APCA contrast dark mode", provider: "wikipedia" },
    { fetchImpl: rssWikiFetch, resolveHost, env: {}, envFilePath: emptyEnvDir }
  );
  assert.equal(wikiRes.provider, "wikipedia");
  assert.equal(wikiRes.results[0].title, "Dark mode");
});

test("crawlWeb batch urls parallel fetch & input validation + tool_search ghost filtering", async () => {
  const batchRes = await crawlWeb(
    {
      urls: ["https://a.example/one", "https://b.example/two"],
      format: "markdown"
    },
    {
      resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async (u) =>
        new Response(`<title>Title for ${u}</title><main><h2>Heading</h2><p>Body of ${u}</p></main>`, {
          status: 200,
          headers: { "content-type": "text/html" }
        })
    }
  );
  assert.equal(batchRes.pageCount, 2);
  assert.match(batchRes.pages[0].markdown, /## Heading/);
  assert.match(formatCrawlResult(batchRes), /# Page 2/);

  assert.equal(validateToolInput("web_search", { query: "dark mode" }), null);
  assert.equal(validateToolInput("web_crawl", { urls: ["https://example.com"] }), null);
  assert.equal(validateToolInput("web_crawl", {})?.code, "MISSING_ARGUMENT");

  // 验证 tool_search 过滤未在运行时注册的幽灵静态条目
  const tools = new Map();
  let activeTools = ["read", "bash", "tool_search"];
  const allRegistered = [
    { name: "read" },
    { name: "bash" },
    { name: "tool_search" },
    { name: "web_search", exposure: "deferred", description: "Search the web" },
    { name: "web_crawl", exposure: "deferred", description: "Crawl a page" }
  ];
  const mockPi = {
    registerTool(def) {
      tools.set(def.name, def);
    },
    on() {},
    getAllTools() {
      return allRegistered;
    },
    getActiveTools() {
      return activeTools;
    },
    setActiveTools(next) {
      activeTools = [...next];
    }
  };
  toolCatalogExtension(mockPi, { loadCatalog: async () => (await import("../src/tool-catalog.mjs")).defaultToolCatalog });
  const toolSearch = tools.get("tool_search");

  // lsp_probe 未注册进 allRegistered，不得以幽灵候选误导模型
  const missingProbe = await toolSearch.execute("c1", { query: "lsp_probe", limit: 5 });
  assert.equal(missingProbe.details.candidates.some((c) => c.name === "lsp_probe"), false);

  // 已注册且 deferred 的 web_search/web_crawl 可正常搜索并激活
  const webHit = await toolSearch.execute("c2", { query: "web search crawl", limit: 5 });
  assert.ok(webHit.details.activated.includes("web_search"));
  assert.ok(webHit.details.activated.includes("web_crawl"));
  assert.equal(activeTools.includes("web_search"), true);
});

test("crawlWeb bounds streaming PDF responses & preserves truncated flag; searchWeb isolates .env via options.env.EQUAXIS_HOME", async () => {
  // 1) Oversize streaming PDF response stops pulling chunks at DEFAULT_MAX_RESPONSE_BYTES and sets responseTruncated=true
  let chunksPulled = 0;
  let canceled = false;
  const chunkSize = 256 * 1024;
  const pdfHeader = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nstream\nBT (Bounded PDF Stream Text) Tj ET\nendstream\nendobj\n", "latin1");
  const bigStream = new ReadableStream({
    pull(controller) {
      chunksPulled += 1;
      if (chunksPulled === 1) {
        controller.enqueue(Buffer.concat([pdfHeader, Buffer.alloc(chunkSize - pdfHeader.length, 0x20)]));
        return;
      }
      if (chunksPulled > 100) {
        controller.close();
        return;
      }
      controller.enqueue(Buffer.alloc(chunkSize, 0x20));
    },
    cancel() {
      canceled = true;
    }
  });
  const pdfCrawl = await crawlWeb(
    { url: "https://docs.example/large.pdf", format: "text" },
    {
      resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async () =>
        new Response(bigStream, { status: 200, headers: { "content-type": "application/pdf" } })
    }
  );
  assert.equal(canceled, true, "oversize PDF stream must cancel reader instead of buffering unboundedly");
  assert.ok(
    chunksPulled <= Math.ceil(DEFAULT_MAX_RESPONSE_BYTES / chunkSize) + 2,
    `expected bounded chunk pulls, got ${chunksPulled}`
  );
  assert.equal(pdfCrawl.pages[0].textTruncated, true);
  assert.match(pdfCrawl.pages[0].text, /Bounded PDF Stream Text/);

  // 2) Pre-truncated pinned-fetch PDF response preserves textTruncated=true even when body length <= cap
  const preTruncatedPdf = await crawlWeb(
    { url: "https://docs.example/pre-trunc.pdf", format: "text" },
    {
      resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        url: "https://docs.example/pre-trunc.pdf",
        headers: new Headers({ "content-type": "application/pdf" }),
        truncated: true,
        async arrayBuffer() {
          return pdfHeader.buffer.slice(pdfHeader.byteOffset, pdfHeader.byteOffset + pdfHeader.byteLength);
        }
      })
    }
  );
  assert.equal(preTruncatedPdf.pages[0].textTruncated, true);

  // 3) searchWeb honors options.env.EQUAXIS_HOME when reading .env (never leaks host os.homedir())
  const isoHome = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-search-env-iso-"));
  try {
    const agentDir = path.join(isoHome, ".equaxis", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, ".env"), "TAVILY_API_KEY=tvly-from-isolated-home\n", "utf8");
    let seenKey = null;
    const res = await searchWeb(
      { query: "isolated env test" },
      {
        env: { EQUAXIS_HOME: isoHome },
        resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchImpl: async (u, init) => {
          if (String(u).includes("api.tavily.com")) {
            const payload = JSON.parse(String(init?.body ?? "{}"));
            seenKey = payload.api_key;
            return new Response(
              JSON.stringify({ results: [{ title: "Iso Hit", url: "https://iso.example/hit", content: "ok" }] }),
              { status: 200, headers: { "content-type": "application/json" } }
            );
          }
          return new Response("not found", { status: 404 });
        }
      }
    );
    assert.equal(res.provider, "tavily");
    assert.equal(seenKey, "tvly-from-isolated-home");
  } finally {
    fs.rmSync(isoHome, { recursive: true, force: true });
  }
});

