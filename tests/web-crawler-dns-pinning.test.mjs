import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";

import {
  DEFAULT_MAX_RESPONSE_BYTES,
  assertUrlAllowed,
  crawlWeb,
  createPinnedFetch,
  createPinnedLookup,
  resolveAndPinUrl
} from "../src/web-crawler.mjs";

// 纯 Node 生成本地自签名 X.509 v3 证书（含 SAN），避免依赖外部 openssl 命令
function derLength(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSeq(...items) {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items) {
  return derTag(0x31, Buffer.concat(items));
}

function derInt(value) {
  let buf = typeof value === "number" ? Buffer.from([value]) : Buffer.from(value);
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0x00]), buf]);
  return derTag(0x02, buf);
}

function derBitString(buf) {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
}

function derOctet(buf) {
  return derTag(0x04, buf);
}

function derOid(nums) {
  const out = [nums[0] * 40 + nums[1]];
  for (let i = 2; i < nums.length; i += 1) {
    let val = nums[i];
    const enc = [val & 0x7f];
    while ((val >>>= 7) > 0) {
      enc.unshift((val & 0x7f) | 0x80);
    }
    out.push(...enc);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtf8(str) {
  return derTag(0x0c, Buffer.from(str, "utf8"));
}

function derUtcTime(date) {
  const pad = (n) => String(n).padStart(2, "0");
  const text = `${String(date.getUTCFullYear()).slice(-2)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(text, "ascii"));
}

function createSelfSignedCert(dnsNames) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" }
  });
  const sha256RsaOid = derSeq(derOid([1, 2, 840, 113549, 1, 1, 11]), Buffer.from([0x05, 0x00]));
  const subjectName = derSeq(derSet(derSeq(derOid([2, 5, 4, 3]), derUtf8(dnsNames[0]))));
  const validity = derSeq(
    derUtcTime(new Date(Date.now() - 60_000)),
    derUtcTime(new Date(Date.now() + 86_400_000))
  );
  const sanExt = derSeq(
    derOid([2, 5, 29, 17]),
    derOctet(derSeq(...dnsNames.map((name) => derTag(0x82, Buffer.from(name, "ascii")))))
  );
  const basicConstraints = derSeq(
    derOid([2, 5, 29, 19]),
    Buffer.from([0x01, 0x01, 0xff]),
    derOctet(derSeq(Buffer.from([0x01, 0x01, 0xff])))
  );
  const serial = Buffer.concat([Buffer.from([0x01]), crypto.randomBytes(7)]);
  const tbs = derSeq(
    derTag(0xa0, derInt(2)),
    derInt(serial),
    sha256RsaOid,
    subjectName,
    validity,
    subjectName,
    publicKey,
    derTag(0xa3, derSeq(basicConstraints, sanExt))
  );
  const signature = crypto.sign("sha256", tbs, privateKey);
  const der = derSeq(tbs, sha256RsaOid, derBitString(signature));
  const b64 = der.toString("base64").match(/.{1,64}/g).join("\n");
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
    key: privateKey
  };
}

/**
 * 构造纯本地测试传输桥接：记录传入的原始 requestOptions 与 lookup 返回的 pinned IP，
 * 再将已验证的公网 pinned IP 映射到 127.0.0.1 连接本地测试服务端，绝不产生任何外网流量。
 */
function createLoopbackBridge({ portMap = new Map(), defaultPort, autoSelectFamily, ca } = {}) {
  const calls = [];

  const wrap = (baseRequest, isHttps) => (requestOptions, cb) => {
    const record = {
      hostname: requestOptions.hostname,
      port: requestOptions.port,
      path: requestOptions.path,
      method: requestOptions.method,
      headers: { ...requestOptions.headers },
      servername: requestOptions.servername,
      rejectUnauthorized: requestOptions.rejectUnauthorized,
      agent: requestOptions.agent,
      hasCustomLookup: typeof requestOptions.lookup === "function",
      lookupInvocations: []
    };
    calls.push(record);

    const origLookup = requestOptions.lookup;
    const bridgedOptions = {
      ...requestOptions,
      port: portMap.get(requestOptions.hostname) ?? requestOptions.port ?? defaultPort
    };
    // Node net.Socket.connect 对 IP 字面量会直接跳过 lookup；在纯本地测试桥接中改写连接目标为 127.0.0.1，严禁任何外网连接
    if (net.isIP(requestOptions.hostname)) {
      bridgedOptions.host = "127.0.0.1";
      bridgedOptions.hostname = "127.0.0.1";
    }
    if (autoSelectFamily !== undefined) {
      bridgedOptions.autoSelectFamily = autoSelectFamily;
    }
    if (isHttps && ca) {
      bridgedOptions.ca = ca;
    }

    if (typeof origLookup === "function") {
      bridgedOptions.lookup = (hostname, opts, lookupCb) => {
        const normalizedOpts = typeof opts === "function" ? {} : (opts ?? {});
        const callback = typeof opts === "function" ? opts : lookupCb;
        origLookup(hostname, opts, (err, resultOrAddr, family) => {
          if (err) {
            record.lookupInvocations.push({ hostname, all: Boolean(normalizedOpts.all), error: err.message });
            callback(err);
            return;
          }
          if (normalizedOpts.all === true) {
            record.lookupInvocations.push({
              hostname,
              all: true,
              addresses: resultOrAddr.map((item) => ({ ...item }))
            });
            callback(null, resultOrAddr.map(() => ({ address: "127.0.0.1", family: 4 })));
          } else {
            record.lookupInvocations.push({
              hostname,
              all: false,
              address: resultOrAddr,
              family
            });
            callback(null, "127.0.0.1", 4);
          }
        });
      };
    }

    return baseRequest(bridgedOptions, cb);
  };

  return {
    calls,
    httpRequest: wrap(http.request, false),
    httpsRequest: wrap(https.request, true)
  };
}

async function startLocalHttpServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  return { server, port: server.address().port };
}

async function startLocalHttpsServer(t, { cert, key }, handler) {
  const server = https.createServer({ cert, key }, handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  return { server, port: server.address().port };
}

test("resolveAndPinUrl validates URL, normalizes non-canonical IPs, and assertUrlAllowed returns URL", async () => {
  const resolved = await resolveAndPinUrl("https://Public.Example:8443/docs?a=1#frag", {
    resolveHost: async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "2606:4700:4700::1111", family: 6 }
    ]
  });

  assert.equal(resolved.url instanceof URL, true);
  assert.equal(resolved.hostname, "public.example");
  assert.equal(resolved.port, 8443);
  assert.deepEqual(resolved.pinnedAddresses, [
    { address: "93.184.216.34", family: 4 },
    { address: "2606:4700:4700::1111", family: 6 }
  ]);

  const allowedUrl = await assertUrlAllowed("https://public.example/path", {
    resolveHost: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  assert.equal(allowedUrl instanceof URL, true);
  assert.equal(allowedUrl.href, "https://public.example/path");

  // 多条解析记录中只要包含任一保留地址即整跳拒绝
  await assert.rejects(
    () => resolveAndPinUrl("https://mixed.example/", {
      resolveHost: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 }
      ]
    }),
    /private or reserved/
  );

  // 非规范公网 IPv4 字面量规范化为标准点分十进制
  const hexPublic = await resolveAndPinUrl("http://0x5db8d822/test");
  assert.deepEqual(hexPublic.pinnedAddresses, [{ address: "93.184.216.34", family: 4 }]);
});

test("createPinnedLookup supports both { all: true } and single-value modes across Node lookup styles", () => {
  const pinned = [
    { address: "93.184.216.34", family: 4 },
    { address: "2606:4700:4700::1111", family: 6 }
  ];
  const lookup = createPinnedLookup(pinned);

  // 1) Node 20/22/24 Happy Eyeballs 默认 { all: true } 模式
  let allResult = null;
  lookup("target.example", { all: true }, (err, addresses) => {
    assert.ifError(err);
    allResult = addresses;
  });
  assert.deepEqual(allResult, pinned);
  // 返回副本，防止外部修改污染原始列表
  allResult[0].address = "0.0.0.0";

  // 2) 单值模式 { all: false } / 无 all
  let singleAddr = null;
  let singleFamily = null;
  lookup("target.example", { all: false }, (err, address, family) => {
    assert.ifError(err);
    singleAddr = address;
    singleFamily = family;
  });
  assert.equal(singleAddr, "93.184.216.34");
  assert.equal(singleFamily, 4);

  // 3) 两参数简写模式 lookup(hostname, cb) 与 family 过滤
  let twoArgResult = null;
  lookup("target.example", (err, address, family) => {
    assert.ifError(err);
    twoArgResult = { address, family };
  });
  assert.deepEqual(twoArgResult, { address: "93.184.216.34", family: 4 });

  let v6Result = null;
  lookup("target.example", { family: 6 }, (err, address, family) => {
    assert.ifError(err);
    v6Result = { address, family };
  });
  assert.deepEqual(v6Result, { address: "2606:4700:4700::1111", family: 6 });
});

test("createPinnedFetch and crawlWeb pin DNS per hop to block DNS Rebinding in both all=true and non-all modes", async (t) => {
  const { port } = await startLocalHttpServer(t, (req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<html><head><title>Pinned OK</title></head><body>host=${req.headers.host}</body></html>`);
  });

  // 1) autoSelectFamily: true（触发 lookup({ all: true })）
  {
    let dnsCalls = 0;
    const bridge = createLoopbackBridge({ autoSelectFamily: true });
    const pinnedFetch = createPinnedFetch({
      resolveHost: async () => {
        dnsCalls += 1;
        if (dnsCalls === 1) return [{ address: "93.184.216.34", family: 4 }];
        // 模拟攻击者在首次校验后瞬间把域名切回 127.0.0.1 / 云元数据 IP
        return [{ address: "127.0.0.1", family: 4 }];
      },
      httpRequest: bridge.httpRequest,
      httpsRequest: bridge.httpsRequest
    });

    const res = await pinnedFetch(`http://rebind.example:${port}/page`);
    assert.equal(res.status, 200);
    assert.equal(res.ok, true);
    const body = await res.text();
    assert.match(body, new RegExp(`host=rebind\\.example:${port}`));

    // 单跳请求必须仅触发 1 次 DNS 解析，并通过自定义 lookup 连接到首次 Pin 的 93.184.216.34
    assert.equal(dnsCalls, 1);
    assert.equal(bridge.calls.length, 1);
    assert.equal(bridge.calls[0].hasCustomLookup, true);
    assert.equal(bridge.calls[0].agent, false);
    assert.equal(bridge.calls[0].lookupInvocations[0].all, true);
    assert.deepEqual(bridge.calls[0].lookupInvocations[0].addresses, [{ address: "93.184.216.34", family: 4 }]);
  }

  // 2) autoSelectFamily: false（触发 lookup 非 all 单值模式）
  {
    let dnsCalls = 0;
    const bridge = createLoopbackBridge({ autoSelectFamily: false });
    const pinnedFetch = createPinnedFetch({
      resolveHost: async () => {
        dnsCalls += 1;
        if (dnsCalls === 1) return [{ address: "1.1.1.1", family: 4 }];
        return [{ address: "169.254.169.254", family: 4 }];
      },
      httpRequest: bridge.httpRequest,
      httpsRequest: bridge.httpsRequest
    });

    const res = await pinnedFetch(`http://rebind-single.example:${port}/page`);
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(dnsCalls, 1);
    assert.equal(bridge.calls[0].lookupInvocations[0].all, false);
    assert.equal(bridge.calls[0].lookupInvocations[0].address, "1.1.1.1");
    assert.equal(bridge.calls[0].lookupInvocations[0].family, 4);
  }

  // 3) crawlWeb 默认内置分派器（未传 fetchImpl）同样仅解析 1 次并连接首个 Pin 地址
  {
    let crawlDnsCalls = 0;
    const bridge = createLoopbackBridge({ autoSelectFamily: true });
    const crawlResult = await crawlWeb(
      { url: `http://crawl-rebind.example:${port}/` },
      {
        resolveHost: async () => {
          crawlDnsCalls += 1;
          if (crawlDnsCalls === 1) return [{ address: "93.184.216.34", family: 4 }];
          return [{ address: "127.0.0.1", family: 4 }];
        },
        httpRequest: bridge.httpRequest,
        httpsRequest: bridge.httpsRequest
      }
    );

    assert.equal(crawlDnsCalls, 1);
    assert.equal(crawlResult.pageCount, 1);
    assert.equal(crawlResult.pages[0].ok, true);
    assert.equal(crawlResult.pages[0].title, "Pinned OK");
    assert.deepEqual(bridge.calls[0].lookupInvocations[0].addresses, [{ address: "93.184.216.34", family: 4 }]);
  }
});

test("createPinnedFetch preserves Host header, HTTPS servername (SNI), and enforces strict TLS certificate validation", async (t) => {
  const { cert, key } = createSelfSignedCert(["target.example", "hop2.example"]);
  const { port } = await startLocalHttpsServer(t, { cert, key }, (req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`host=${req.headers.host};sni=${req.socket.servername}`);
  });

  // 1) 信任测试 CA 时：SNI servername、Host 头、strict TLS 校验全部通过
  const trustedBridge = createLoopbackBridge({ ca: cert });
  const pinnedFetch = createPinnedFetch({
    resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
    httpRequest: trustedBridge.httpRequest,
    httpsRequest: trustedBridge.httpsRequest
  });

  const res = await pinnedFetch(`https://target.example:${port}/secure`);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.equal(text, `host=target.example:${port};sni=target.example`);
  assert.equal(trustedBridge.calls[0].servername, "target.example");
  assert.equal(trustedBridge.calls[0].rejectUnauthorized, true);
  assert.equal(trustedBridge.calls[0].headers.host, `target.example:${port}`);

  // 2) 未信任自签名证书（无 ca）时：必须严格拒绝不受信任证书
  const untrustedBridge = createLoopbackBridge();
  const strictFetch = createPinnedFetch({
    resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
    httpRequest: untrustedBridge.httpRequest,
    httpsRequest: untrustedBridge.httpsRequest
  });
  await assert.rejects(
    () => strictFetch(`https://target.example:${port}/secure`),
    /self-signed|unable to verify|DEPTH_ZERO_SELF_SIGNED_CERT/i
  );

  // 3) 证书 SAN 不匹配主机名时：必须触发 TLS 域名校验拒绝
  await assert.rejects(
    () => pinnedFetch(`https://wrong-host.example:${port}/secure`),
    /does not match|ERR_TLS_CERT_ALTNAME_INVALID/i
  );
});

test("createPinnedFetch re-pins SNI/Host on HTTPS cross-domain 302 redirect and omits SNI for IP literals", async (t) => {
  const { cert, key } = createSelfSignedCert(["target.example", "hop2.example"]);
  const { port } = await startLocalHttpsServer(t, { cert, key }, (req, res) => {
    if (req.url === "/jump" && req.socket.servername === "target.example") {
      res.writeHead(302, { location: `https://hop2.example:${port}/landed` });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`host=${req.headers.host};sni=${req.socket.servername}`);
  });

  const bridge = createLoopbackBridge({ ca: cert });
  const pinnedFetch = createPinnedFetch({
    resolveHost: async (host) => {
      if (host === "target.example") return [{ address: "93.184.216.34", family: 4 }];
      return [{ address: "1.1.1.1", family: 4 }];
    },
    httpRequest: bridge.httpRequest,
    httpsRequest: bridge.httpsRequest
  });

  const res = await pinnedFetch(`https://target.example:${port}/jump`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), `host=hop2.example:${port};sni=hop2.example`);
  assert.equal(bridge.calls[0].servername, "target.example");
  assert.equal(bridge.calls[1].servername, "hop2.example");
  assert.deepEqual(bridge.calls[1].lookupInvocations[0].addresses, [{ address: "1.1.1.1", family: 4 }]);

  // IP 字面量直连 HTTPS 时不应把 IP 填入 TLS SNI servername（避免触发 RFC 6066 / DEP0123）
  const ipBridge = createLoopbackBridge({ ca: cert });
  const ipFetch = createPinnedFetch({
    httpRequest: ipBridge.httpRequest,
    httpsRequest: ipBridge.httpsRequest
  });
  await assert.rejects(
    () => ipFetch(`https://[2606:4700:4700::1111]:${port}/ip`),
    /ALTNAME|does not match|IP/i
  );
  assert.equal(ipBridge.calls[0].servername, undefined);
});

test("crawlWeb multi-page crawl re-resolves per page and default createPinnedFetch blocks SSRF without hooks", async (t) => {
  const { port } = await startLocalHttpServer(t, (req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (req.url === "/") {
      res.end(`<title>Start</title><main>Page 1</main><a href="/next">Next</a>`);
      return;
    }
    res.end(`<title>Next</title><main>Page 2</main>`);
  });

  let lookups = 0;
  const bridge = createLoopbackBridge();
  const res = await crawlWeb(
    { url: `http://multi.example:${port}/`, maxPages: 2, maxDepth: 1 },
    {
      resolveHost: async () => {
        lookups += 1;
        if (lookups === 1) return [{ address: "93.184.216.34", family: 4 }];
        // 第 2 个页面重解析为回环地址时，应在 crawlWeb 预校验阶段直接跳过
        return [{ address: "127.0.0.1", family: 4 }];
      },
      httpRequest: bridge.httpRequest,
      httpsRequest: bridge.httpsRequest
    }
  );
  assert.equal(res.pageCount, 1);
  assert.equal(res.skippedCount, 1);
  assert.match(res.skipped[0].reason, /private or reserved/);
  assert.equal(bridge.calls.length, 1);

  // 未注入任何传输钩子的默认 createPinnedFetch 也必须在建连前拦截本地/私网目标
  const defaultPinnedFetch = createPinnedFetch({
    resolveHost: async () => [{ address: "169.254.169.254", family: 4 }]
  });
  await assert.rejects(() => defaultPinnedFetch("http://127.0.0.1:80/"), /private or reserved/);
  await assert.rejects(() => defaultPinnedFetch("http://localhost:80/"), /local hostname/);
  await assert.rejects(() => defaultPinnedFetch("http://rebind-default.example/"), /private or reserved/);
});

test("createPinnedFetch and crawlWeb re-resolve and re-pin on cross-domain 302 redirects and block private/non-canonical targets", async (t) => {
  let redirectTarget = "";
  const { port: hop1Port } = await startLocalHttpServer(t, (req, res) => {
    if (req.url === "/start") {
      res.writeHead(302, { location: redirectTarget });
      res.end("redirecting");
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("hop1-ok");
  });

  const { port: hop2Port } = await startLocalHttpServer(t, (req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<title>Hop2</title><p>host=${req.headers.host}</p>`);
  });

  // 1) 合法跨域名 302 重定向：每跳重新解析并 Pin 新 IP，并更新 Host 头
  redirectTarget = `http://hop2.example:${hop2Port}/final`;
  const resolvedHosts = [];
  const bridge = createLoopbackBridge({
    portMap: new Map([
      ["hop1.example", hop1Port],
      ["hop2.example", hop2Port]
    ])
  });

  const pinnedFetch = createPinnedFetch({
    resolveHost: async (hostname) => {
      resolvedHosts.push(hostname);
      if (hostname === "hop1.example") return [{ address: "93.184.216.34", family: 4 }];
      return [{ address: "1.1.1.1", family: 4 }];
    },
    httpRequest: bridge.httpRequest,
    httpsRequest: bridge.httpsRequest
  });

  const res = await pinnedFetch(`http://hop1.example:${hop1Port}/start`);
  assert.equal(res.status, 200);
  assert.equal(res.redirected, true);
  assert.equal(res.url, `http://hop2.example:${hop2Port}/final`);
  assert.match(await res.text(), new RegExp(`host=hop2\\.example:${hop2Port}`));
  assert.deepEqual(resolvedHosts, ["hop1.example", "hop2.example"]);
  assert.deepEqual(bridge.calls[0].lookupInvocations[0].addresses, [{ address: "93.184.216.34", family: 4 }]);
  assert.deepEqual(bridge.calls[1].lookupInvocations[0].addresses, [{ address: "1.1.1.1", family: 4 }]);

  // 2) redirect: "manual" 不自动跟随，直接返回 302 响应给上层
  const manualRes = await pinnedFetch(`http://hop1.example:${hop1Port}/start`, { redirect: "manual" });
  assert.equal(manualRes.status, 302);
  assert.equal(manualRes.headers.get("location"), redirectTarget);
  await manualRes.body?.cancel?.();

  // 3) 302 跳转到各类内网 / 元数据 / IPv4-mapped IPv6 / 八进制 / 十六进制地址时必须立即阻断且不建立第 2 条连接
  const blockedRedirects = [
    "http://127.0.0.1/admin",
    "http://169.254.169.254/latest/meta-data/",
    "http://[::ffff:127.0.0.1]/admin",
    "http://0177.0.0.1/admin",
    "http://0x7f000001/admin"
  ];

  for (const targetUrl of blockedRedirects) {
    redirectTarget = targetUrl;
    const blockedBridge = createLoopbackBridge({
      portMap: new Map([["hop1.example", hop1Port]])
    });
    const guardFetch = createPinnedFetch({
      resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
      httpRequest: blockedBridge.httpRequest,
      httpsRequest: blockedBridge.httpsRequest
    });

    await assert.rejects(
      () => guardFetch(`http://hop1.example:${hop1Port}/start`),
      /private or reserved/,
      `expected redirect block for ${targetUrl}`
    );
    assert.equal(blockedBridge.calls.length, 1, `second hop must not open socket for ${targetUrl}`);

    // 同步验证 crawlWeb 默认路径也会立即阻断该跳
    const crawlBridge = createLoopbackBridge({
      portMap: new Map([["hop1.example", hop1Port]])
    });
    const crawlRes = await crawlWeb(
      { url: `http://hop1.example:${hop1Port}/start` },
      {
        resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
        httpRequest: crawlBridge.httpRequest,
        httpsRequest: crawlBridge.httpsRequest
      }
    );
    assert.equal(crawlRes.pageCount, 1);
    assert.equal(crawlRes.pages[0].ok, false);
    assert.match(crawlRes.pages[0].error, /private or reserved/);
    assert.equal(crawlBridge.calls.length, 1);
  }

  // 4) 302 跨域名重定向到第二跳发生 DNS Rebinding（hop2 解析为 169.254.169.254）时阻断且不建连
  redirectTarget = `http://rebind-hop2.example:${hop2Port}/secret`;
  const rebindBridge = createLoopbackBridge({
    portMap: new Map([["hop1.example", hop1Port]])
  });
  const rebindHopFetch = createPinnedFetch({
    resolveHost: async (hostname) => {
      if (hostname === "hop1.example") return [{ address: "93.184.216.34", family: 4 }];
      return [{ address: "169.254.169.254", family: 4 }];
    },
    httpRequest: rebindBridge.httpRequest,
    httpsRequest: rebindBridge.httpsRequest
  });
  await assert.rejects(() => rebindHopFetch(`http://hop1.example:${hop1Port}/start`), /private or reserved/);
  assert.equal(rebindBridge.calls.length, 1);
});

test("createPinnedFetch handles AbortSignal timeouts, gzip/deflate/br decompression, and byte limit truncation", async (t) => {
  const { port } = await startLocalHttpServer(t, (req, res) => {
    if (req.url === "/slow-headers") {
      setTimeout(() => {
        if (!res.destroyed && !req.destroyed) {
          res.writeHead(200);
          res.end("late");
        }
      }, 400);
      return;
    }

    if (req.url === "/slow-body") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("first-chunk-");
      const timer = setTimeout(() => {
        if (!res.destroyed) res.end("never");
      }, 400);
      res.on("close", () => clearTimeout(timer));
      return;
    }

    if (req.url === "/gzip") {
      res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
      res.end(zlib.gzipSync(Buffer.from("hello-gzip-你好", "utf8")));
      return;
    }

    if (req.url === "/deflate") {
      res.writeHead(200, { "content-type": "text/plain", "content-encoding": "deflate" });
      res.end(zlib.deflateSync(Buffer.from("hello-deflate-内容", "utf8")));
      return;
    }

    if (req.url === "/br") {
      res.writeHead(200, { "content-type": "text/plain", "content-encoding": "br" });
      res.end(zlib.brotliCompressSync(Buffer.from("hello-brotli-内容", "utf8")));
      return;
    }

    if (req.url === "/large-plain") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("A".repeat(4096));
      return;
    }

    if (req.url === "/large-gzip") {
      res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
      res.end(zlib.gzipSync(Buffer.from("Z".repeat(8192), "utf8")));
      return;
    }

    if (req.url === "/exceed-default-limit") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      const payload = "B".repeat(DEFAULT_MAX_RESPONSE_BYTES + 1024);
      res.end(`<main>${payload}</main>`);
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  const bridge = createLoopbackBridge();
  const pinnedFetch = createPinnedFetch({
    resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
    httpRequest: bridge.httpRequest,
    httpsRequest: bridge.httpsRequest
  });

  // 1) 超时 AbortSignal（等待响应头阶段 & 流式读取阶段）
  await assert.rejects(
    () => pinnedFetch(`http://timeout.example:${port}/slow-headers`, { signal: AbortSignal.timeout(60) }),
    /TimeoutError|aborted|timed out/i
  );

  const slowBodyRes = await pinnedFetch(`http://timeout.example:${port}/slow-body`, {
    signal: AbortSignal.timeout(80)
  });
  await assert.rejects(
    () => slowBodyRes.text(),
    /TimeoutError|aborted|timed out/i
  );

  // 2) gzip / deflate / br 自动解压
  const gzipRes = await pinnedFetch(`http://zip.example:${port}/gzip`);
  assert.equal(await gzipRes.text(), "hello-gzip-你好");

  const deflateRes = await pinnedFetch(`http://zip.example:${port}/deflate`);
  assert.equal(await deflateRes.text(), "hello-deflate-内容");

  const brRes = await pinnedFetch(`http://zip.example:${port}/br`);
  assert.equal(await brRes.text(), "hello-brotli-内容");

  // 3) 自定义字节上限截断（普通流 & gzip 解压流）
  const cappedFetch = createPinnedFetch({
    resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
    maxResponseBytes: 512,
    httpRequest: bridge.httpRequest,
    httpsRequest: bridge.httpsRequest
  });

  const largePlainRes = await cappedFetch(`http://limit.example:${port}/large-plain`);
  const plainText = await largePlainRes.text();
  assert.equal(plainText.length, 512);
  assert.equal(largePlainRes.truncated, true);

  const largeGzipRes = await cappedFetch(`http://limit.example:${port}/large-gzip`);
  const gzipText = await largeGzipRes.text();
  assert.equal(gzipText.length, 512);
  assert.equal(largeGzipRes.truncated, true);

  // 4) 默认 DEFAULT_MAX_RESPONSE_BYTES 截断与 crawlWeb 联动
  const crawlResult = await crawlWeb(
    { url: `http://limit.example:${port}/exceed-default-limit`, maxCharsPerPage: 20000 },
    {
      resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
      httpRequest: bridge.httpRequest,
      httpsRequest: bridge.httpsRequest
    }
  );
  assert.equal(crawlResult.pageCount, 1);
  assert.equal(crawlResult.pages[0].ok, true);
  assert.equal(crawlResult.pages[0].textTruncated, true);
});

test("Wave1 regression: allowTunFakeIp normalizes off/false/dns/true/all and proxy CONNECT brackets IPv6 literals", async (t) => {
  const resolveFakeIp = async () => [{ address: "198.18.0.42", family: 4 }];
  // "off" and false MUST fail closed for DNS-resolved Fake-IPs
  await assert.rejects(() => resolveAndPinUrl("https://api.example.com/", { resolveHost: resolveFakeIp, allowTunFakeIp: "off" }), /Blocked private or reserved/);
  await assert.rejects(() => resolveAndPinUrl("https://api.example.com/", { resolveHost: resolveFakeIp, allowTunFakeIp: false }), /Blocked private or reserved/);
  // "off" and "dns" MUST reject literal Fake-IPs
  await assert.rejects(() => resolveAndPinUrl("http://198.18.0.42/", { allowTunFakeIp: "off" }), /Blocked private or reserved/);
  await assert.rejects(() => resolveAndPinUrl("http://198.18.0.42/", { allowTunFakeIp: "dns" }), /Blocked private or reserved/);
  // "dns" and true permit FQDN DNS-resolved Fake-IPs
  const dnsOk = await resolveAndPinUrl("https://api.example.com/", { resolveHost: resolveFakeIp, allowTunFakeIp: "dns" });
  assert.equal(dnsOk.pinnedAddresses[0].address, "198.18.0.42");
  const boolOk = await resolveAndPinUrl("https://api.example.com/", { resolveHost: resolveFakeIp, allowTunFakeIp: true });
  assert.equal(boolOk.pinnedAddresses[0].address, "198.18.0.42");
  // "all" permits literal Fake-IPs, still blocks real private IPs
  const allOk = await resolveAndPinUrl("http://198.18.0.42/", { allowTunFakeIp: "all" });
  assert.equal(allOk.pinnedAddresses[0].address, "198.18.0.42");
  await assert.rejects(() => resolveAndPinUrl("http://127.0.0.1/", { allowTunFakeIp: "all" }), /Blocked private or reserved/);

  // CONNECT request-target and Host header bracket IPv6 literals
  let seenConnectUrl = "";
  let seenConnectHost = "";
  const proxyServer = http.createServer();
  proxyServer.on("connect", (req, clientSocket) => {
    seenConnectUrl = req.url ?? "";
    seenConnectHost = req.headers.host ?? "";
    clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    clientSocket.end();
  });
  await new Promise((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => proxyServer.close(resolve)));
  const proxyPort = proxyServer.address().port;

  const proxiedFetch = createPinnedFetch({ proxyUrl: `http://127.0.0.1:${proxyPort}` });
  await assert.rejects(() => proxiedFetch("https://[2001:4860:4860::8888]:8443/path"), /CONNECT tunnel failed/);
  assert.equal(seenConnectUrl, "[2001:4860:4860::8888]:8443");
  assert.equal(seenConnectHost, "[2001:4860:4860::8888]:8443");
});

