import test from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { LspClient, createMemoryLspTransport } from "../src/lsp-client.mjs";

const ROOT = "/workspace";

/**
 * Wire an LspClient to a scripted in-memory server. The handler receives each
 * parsed client message plus the server endpoint so it can reply or emit
 * notifications.
 */
function connect(handler, options = {}) {
  const transport = createMemoryLspTransport();
  const client = new LspClient(transport.client, { rootPath: ROOT, requestTimeoutMs: 250, ...options });
  transport.server.onMessage((message) => handler(message, transport.server));
  return { client, transport };
}

const uriFor = (file) => pathToFileURL(file).href;

test("initialize negotiates capabilities and announces the client as initialized", async () => {
  const seen = [];
  const { client } = connect((message, server) => {
    seen.push(message);
    if (message.method === "initialize") {
      server.send({ jsonrpc: "2.0", id: message.id, result: { capabilities: { hoverProvider: true }, serverInfo: { name: "fake-ls", version: "9" } } });
    }
  });

  const result = await client.initialize();
  assert.equal(result.serverInfo.name, "fake-ls");
  assert.deepEqual(client.capabilities, { hoverProvider: true });

  const initialize = seen.find((message) => message.method === "initialize");
  assert.equal(initialize.params.rootUri, uriFor(ROOT));
  assert.equal(initialize.params.clientInfo.name, "equaxis-lsp");
  assert.ok(seen.some((message) => message.method === "initialized"), "the initialized notification is sent");
});

test("request/response correlation survives out-of-order replies", async () => {
  const { client } = connect((message, server) => {
    if (message.method === "textDocument/definition") {
      // Answer the second request before the first to prove id correlation.
      const response = { jsonrpc: "2.0", id: message.id, result: { for: message.params.position.character } };
      if (message.params.position.character === 0) setTimeout(() => server.send(response), 20);
      else server.send(response);
    }
  });

  const [first, second] = await Promise.all([
    client.definition("/workspace/a.ts", { line: 0, character: 0 }),
    client.definition("/workspace/a.ts", { line: 1, character: 5 })
  ]);
  assert.equal(first.for, 0);
  assert.equal(second.for, 5);
});

test("an LSP error response rejects the pending request", async () => {
  const { client } = connect((message, server) => {
    server.send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } });
  });
  await assert.rejects(() => client.request("textDocument/hover", {}), /method not found/);
});

test("a request that is never answered rejects on timeout", async () => {
  const { client } = connect(() => {});
  await assert.rejects(() => client.request("textDocument/hover", {}), /timed out after 250ms/);
});

test("published diagnostics are cached per document uri", () => {
  const { client, transport } = connect(() => {});
  const uri = uriFor("/workspace/a.ts");
  transport.server.send({
    jsonrpc: "2.0",
    method: "textDocument/publishDiagnostics",
    params: { uri, diagnostics: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, message: "boom", severity: 1 }] }
  });
  assert.equal(client.getDiagnostics("/workspace/a.ts").length, 1);
  assert.equal(client.getDiagnostics(uri)[0].message, "boom");
  assert.deepEqual(client.getDiagnostics("/workspace/other.ts"), []);
});

test("diagnostics notifications are not mistaken for responses", () => {
  const { client } = connect(() => {});
  // A notification carrying an id-less payload must not resolve or reject anything.
  assert.doesNotThrow(() => client.handleMessage({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: {} }));
  assert.doesNotThrow(() => client.handleMessage({ jsonrpc: "2.0", id: 999, result: {} }));
});

test("openDocument announces the document with its language and version", () => {
  const seen = [];
  const { client } = connect((message) => seen.push(message));
  const uri = client.openDocument("/workspace/a.ts", "const x = 1;\n", "typescript", 3);
  const notification = seen.find((message) => message.method === "textDocument/didOpen");
  assert.equal(uri, uriFor("/workspace/a.ts"));
  assert.equal(notification.params.textDocument.uri, uri);
  assert.equal(notification.params.textDocument.languageId, "typescript");
  assert.equal(notification.params.textDocument.version, 3);
  assert.match(notification.params.textDocument.text, /const x = 1/);
});

test("definition sends the expected method and position", async () => {
  const seen = [];
  const { client } = connect((message, server) => {
    seen.push(message);
    if (message.method === "textDocument/definition") server.send({ jsonrpc: "2.0", id: message.id, result: [] });
  });
  await client.definition("/workspace/a.ts", { line: 4, character: 2 });
  const request = seen.find((message) => message.method === "textDocument/definition");
  assert.equal(request.params.textDocument.uri, uriFor("/workspace/a.ts"));
  assert.deepEqual(request.params.position, { line: 4, character: 2 });
});

test("createLspSessionPool wakes pending diagWaiters on destroySession and unexpected transport close", async (t) => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { createLspSessionPool } = await import("../src/lsp-session-pool.mjs");

  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-lsp-close-"));
  const filePath = path.join(ws, "a.ts");
  fs.writeFileSync(filePath, "export const x = 1;\n", "utf8");
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));

  // 1) destroySession wakes waiting diagnostics() immediately instead of waiting 5s timeout
  const mem1 = createMemoryLspTransport();
  mem1.server.onMessage((msg) => {
    if (msg.method === "initialize") {
      mem1.server.send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });
    } else if (msg.method === "shutdown") {
      mem1.server.send({ jsonrpc: "2.0", id: msg.id, result: null });
    }
  });
  const pool1 = createLspSessionPool({
    transportFactory: async () => mem1.client,
    requestTimeoutMs: 500
  });
  const t0 = Date.now();
  const diagP1 = pool1.diagnostics({ filePath, workspaceRoot: ws, waitMs: 5000 });
  await new Promise((r) => setTimeout(r, 40));
  await pool1.disposeAll();
  const res1 = await diagP1;
  assert.equal(res1.timedOut, true);
  assert.ok(Date.now() - t0 < 2000, `expected prompt wakeup on dispose, took ${Date.now() - t0}ms`);

  // 2) unexpected child exit via createStdioTransport wakes waiting diagnostics() promptly
  const serverScript = path.join(ws, "exit-lsp.mjs");
  fs.writeFileSync(
    serverScript,
    `
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  while (true) {
    const idx = buf.indexOf("\\r\\n\\r\\n");
    if (idx === -1) break;
    const hdr = buf.slice(0, idx);
    const m = /Content-Length:\\s*(\\d+)/i.exec(hdr);
    if (!m) break;
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) break;
    const body = buf.slice(idx + 4, idx + 4 + len);
    buf = buf.slice(idx + 4 + len);
    const msg = JSON.parse(body);
    if (msg.method === "initialize") {
      const resp = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });
      process.stdout.write("Content-Length: " + Buffer.byteLength(resp) + "\\r\\n\\r\\n" + resp);
    } else if (msg.method === "textDocument/didOpen") {
      setTimeout(() => process.exit(1), 40);
    }
  }
});
    `.trim(),
    "utf8"
  );
  const pool2 = createLspSessionPool({
    resolveServerSpec: () => ({ command: process.execPath, args: [serverScript], env: process.env }),
    requestTimeoutMs: 1000
  });
  t.after(() => pool2.disposeAll());
  const t1 = Date.now();
  const res2 = await pool2.diagnostics({ filePath, workspaceRoot: ws, waitMs: 5000 });
  assert.equal(res2.timedOut, true);
  assert.ok(Date.now() - t1 < 2000, `expected prompt wakeup on unexpected exit, took ${Date.now() - t1}ms`);
});

test("createLspSessionPool: bounded shutdown on wedged server, in-flight disposeAll cleanup, transportFactory eviction, and Windows case key", async (t) => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { createLspSessionPool } = await import("../src/lsp-session-pool.mjs");

  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-lsp-resilience-"));
  const filePath = path.join(ws, "main.ts");
  fs.writeFileSync(filePath, "export const v = 1;\n", "utf8");
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));

  // 1) Wedged server that never responds to shutdown must NOT hang disposeAll for 10s
  const wedged = createMemoryLspTransport();
  wedged.server.onMessage((msg) => {
    if (msg.method === "initialize") {
      wedged.server.send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });
    }
    // intentionally ignore shutdown
  });
  const poolWedged = createLspSessionPool({
    transportFactory: async () => wedged.client,
    requestTimeoutMs: 10_000
  });
  await poolWedged.didOpen({ filePath, workspaceRoot: ws });
  const t0 = Date.now();
  await poolWedged.disposeAll();
  assert.ok(Date.now() - t0 < 2000, `wedged shutdown must be bounded <= 1s, took ${Date.now() - t0}ms`);

  // 2) disposeAll called while initialize is in-flight must close the starting transport immediately
  let inFlightClosed = false;
  let inFlightTransportCreatedResolve;
  const inFlightTransportCreated = new Promise((r) => { inFlightTransportCreatedResolve = r; });
  const poolInFlight = createLspSessionPool({
    transportFactory: async () => {
      const mem = createMemoryLspTransport();
      const origClose = mem.client.close.bind(mem.client);
      mem.client.close = (reason) => {
        inFlightClosed = true;
        origClose(reason);
      };
      // intentionally never answer initialize
      inFlightTransportCreatedResolve();
      return mem.client;
    },
    requestTimeoutMs: 10_000
  });
  const openP = poolInFlight.didOpen({ filePath, workspaceRoot: ws });
  await inFlightTransportCreated;
  const t1 = Date.now();
  await poolInFlight.disposeAll();
  const openRes = await openP;
  assert.equal(openRes.available, false);
  assert.equal(inFlightClosed, true, "in-flight starting transport must be closed by disposeAll");
  assert.ok(Date.now() - t1 < 1500, `disposeAll during in-flight init should settle fast, took ${Date.now() - t1}ms`);

  // 3) transportFactory unexpected close evicts session and wakes pending diagnostics waiter
  const crashMem = createMemoryLspTransport();
  crashMem.server.onMessage((msg) => {
    if (msg.method === "initialize") {
      crashMem.server.send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });
    }
  });
  const poolCrash = createLspSessionPool({
    transportFactory: async () => crashMem.client,
    requestTimeoutMs: 2000
  });
  t.after(() => poolCrash.disposeAll());
  const t2 = Date.now();
  const diagP = poolCrash.diagnostics({ filePath, workspaceRoot: ws, waitMs: 5000 });
  await new Promise((r) => setTimeout(r, 40));
  crashMem.server.close(new Error("simulated crash"));
  const diagRes = await diagP;
  assert.equal(diagRes.timedOut, true);
  assert.equal(poolCrash.listSessions().length, 0, "crashed transportFactory session must be evicted");
  assert.ok(Date.now() - t2 < 1500, `diagnostics waiter must wake immediately on transportFactory close, took ${Date.now() - t2}ms`);

  // 4) Windows case-insensitive workspace root reuses a single LSP session
  if (process.platform === "win32") {
    let createdCount = 0;
    const poolCase = createLspSessionPool({
      transportFactory: async () => {
        createdCount += 1;
        const mem = createMemoryLspTransport();
        mem.server.onMessage((msg) => {
          if (msg.method === "initialize") mem.server.send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });
          if (msg.method === "shutdown") mem.server.send({ jsonrpc: "2.0", id: msg.id, result: null });
        });
        return mem.client;
      },
      requestTimeoutMs: 1000
    });
    t.after(() => poolCase.disposeAll());
    await poolCase.didOpen({ filePath, workspaceRoot: ws.toUpperCase() });
    await poolCase.didOpen({ filePath, workspaceRoot: ws.toLowerCase() });
    assert.equal(createdCount, 1, "Windows drive/path casing differences must share one LSP pool session");
  }
});

test("AT-MEM-04: pushDocumentUpdateAndCollectDiagnostics avoids false-clean on unversioned 2-pulse race and ignores stale versioned pulses", async (t) => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const { createLspSessionPool } = await import("../src/lsp-session-pool.mjs");

  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-lsp-mem04-"));
  const filePath = path.join(ws, "service.ts");
  fs.writeFileSync(filePath, "export const n: number = 1;\n", "utf8");
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  const uri = pathToFileURL(filePath).href;

  // Case 1: Unversioned 2-pulse race (like typescript-language-server):
  // didOpen(v1) triggers empty [] pulse at t+15ms right after didChange(v2), followed by [TS2322] at t+105ms.
  let advertisedVersionSupport = false;
  const memUnver = createMemoryLspTransport();
  memUnver.server.onMessage((msg) => {
    if (msg.method === "initialize") {
      advertisedVersionSupport = Boolean(msg.params?.capabilities?.textDocument?.publishDiagnostics?.versionSupport);
      memUnver.server.send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });
    } else if (msg.method === "textDocument/definition") {
      memUnver.server.send({ jsonrpc: "2.0", id: msg.id, result: [] });
    } else if (msg.method === "textDocument/didChange") {
      const text = msg.params?.contentChanges?.[0]?.text ?? "";
      setTimeout(() => {
        memUnver.server.send({
          jsonrpc: "2.0",
          method: "textDocument/publishDiagnostics",
          params: { uri, diagnostics: [] }
        });
      }, 15);
      if (text.includes("not_a_number")) {
        setTimeout(() => {
          memUnver.server.send({
            jsonrpc: "2.0",
            method: "textDocument/publishDiagnostics",
            params: {
              uri,
              diagnostics: [{ severity: 1, code: 2322, message: "Type 'string' is not assignable to type 'number'." }]
            }
          });
        }, 105);
      }
    } else if (msg.method === "shutdown") {
      memUnver.server.send({ jsonrpc: "2.0", id: msg.id, result: null });
    }
  });
  const poolUnver = createLspSessionPool({ transportFactory: async () => memUnver.client, requestTimeoutMs: 2000 });
  t.after(() => poolUnver.disposeAll());

  await poolUnver.definition({ workspaceRoot: ws, filePath, line: 0, character: 13 });
  assert.equal(advertisedVersionSupport, true, "initialize must advertise publishDiagnostics.versionSupport=true");

  const brokenText = 'export const n: number = "not_a_number";\n';
  fs.writeFileSync(filePath, brokenText, "utf8");
  const brokenRes = await poolUnver.pushDocumentUpdateAndCollectDiagnostics({
    workspaceRoot: ws,
    filePath,
    text: brokenText,
    waitMs: 1200
  });
  assert.equal(brokenRes.timedOut, false);
  assert.equal(brokenRes.diagnostics.length, 1, "must catch delayed semantic TS2322 instead of returning early empty []");
  assert.equal(brokenRes.diagnostics[0].code, 2322);

  // Clean edit with only empty [] pulse settles cleanly with timedOut=false
  const cleanText = "export const n: number = 42;\n";
  fs.writeFileSync(filePath, cleanText, "utf8");
  const cleanRes = await poolUnver.pushDocumentUpdateAndCollectDiagnostics({
    workspaceRoot: ws,
    filePath,
    text: cleanText,
    waitMs: 1200
  });
  assert.equal(cleanRes.timedOut, false);
  assert.equal(cleanRes.diagnostics.length, 0);

  // Case 2: Versioned server emits stale v1 [] first, then v2 [TS2322] — stale v1 must be ignored immediately
  const memVer = createMemoryLspTransport();
  memVer.server.onMessage((msg) => {
    if (msg.method === "initialize") {
      memVer.server.send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });
    } else if (msg.method === "textDocument/didChange") {
      const ver = msg.params?.textDocument?.version ?? 2;
      setTimeout(() => {
        memVer.server.send({
          jsonrpc: "2.0",
          method: "textDocument/publishDiagnostics",
          params: { uri, version: ver - 1, diagnostics: [] }
        });
      }, 10);
      setTimeout(() => {
        memVer.server.send({
          jsonrpc: "2.0",
          method: "textDocument/publishDiagnostics",
          params: {
            uri,
            version: ver,
            diagnostics: [{ severity: 1, code: 2322, message: "versioned TS2322" }]
          }
        });
      }, 60);
    } else if (msg.method === "shutdown") {
      memVer.server.send({ jsonrpc: "2.0", id: msg.id, result: null });
    }
  });
  const poolVer = createLspSessionPool({ transportFactory: async () => memVer.client, requestTimeoutMs: 2000 });
  t.after(() => poolVer.disposeAll());
  await poolVer.didOpen({ workspaceRoot: ws, filePath, text: cleanText });
  const verRes = await poolVer.pushDocumentUpdateAndCollectDiagnostics({
    workspaceRoot: ws,
    filePath,
    text: brokenText,
    waitMs: 1200
  });
  assert.equal(verRes.timedOut, false);
  assert.equal(verRes.diagnostics.length, 1);
  assert.equal(verRes.diagnostics[0].message, "versioned TS2322");
});

