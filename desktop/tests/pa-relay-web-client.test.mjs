import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const cacheDir = path.join(
  desktopRoot,
  "node_modules",
  ".cache",
  `equaxis-pa-web-test-${process.pid}`
);
let clientModulePromise = null;
let cleanupRegistered = false;

async function loadPaRelayClientModule() {
  if (!cleanupRegistered) {
    cleanupRegistered = true;
    process.on("exit", () => {
      try {
        fs.rmSync(cacheDir, { recursive: true, force: true });
      } catch {
        // catch-ok: 测试结束尽量清理临时编译产物
      }
    });
  }
  if (!clientModulePromise) {
    clientModulePromise = (async () => {
      fs.mkdirSync(cacheDir, { recursive: true });
      await build({
        entryPoints: [path.join(desktopRoot, "src", "pa-web", "pa-relay-client.ts")],
        outfile: path.join(cacheDir, "pa-relay-client.mjs"),
        bundle: true,
        splitting: false,
        platform: "node",
        format: "esm",
        target: "node22",
        alias: {
          ...getProtocolEsbuildAlias(repoRoot),
          "@": path.join(desktopRoot, "src", "renderer"),
          "@shared": path.join(desktopRoot, "src", "shared")
        },
        external: ["react", "react-dom"],
        logLevel: "silent"
      });
      return import(pathToFileURL(path.join(cacheDir, "pa-relay-client.mjs")).href);
    })();
  }
  return clientModulePromise;
}

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
    dump() {
      return Object.fromEntries(map.entries());
    }
  };
}

function createFakeWsFactory() {
  const sockets = [];
  const factory = (url) => {
    const ws = {
      url,
      readyState: 0,
      sentFrames: [],
      closedWith: null,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send(raw) {
        ws.sentFrames.push(JSON.parse(raw));
      },
      close(code, reason) {
        ws.readyState = 3;
        ws.closedWith = { code, reason };
      },
      triggerOpen() {
        ws.readyState = 1;
        ws.onopen?.({});
      },
      triggerFrame(frame) {
        ws.onmessage?.({ data: JSON.stringify(frame) });
      },
      triggerClose(code, reason) {
        ws.readyState = 3;
        ws.onclose?.({ code, reason });
      }
    };
    sockets.push(ws);
    return ws;
  };
  return { factory, sockets };
}

test("PaRelayWebClient: Hash 启动参数清洗、Token 持久化与主题水合不互相覆盖", async () => {
  const { PaRelayWebClient, PA_WEB_STORAGE_KEYS } = await loadPaRelayClientModule();
  const storage = createMemoryStorage({
    "equaxis.desktop.theme": "light",
    "equaxis.desktop.brandTheme": "atelier",
    "equaxis.desktop.locale": "en"
  });
  let cleanedUrl = "";

  const client = new PaRelayWebClient({
    storage,
    origin: "https://pa.default.example",
    locationHref: "https://pa.default.example/#token=tok_secret_1&relay=https://custom.relay.dev/&pair=pair_ignored",
    replaceUrl: (next) => {
      cleanedUrl = next;
    }
  });

  try {
    assert.equal(cleanedUrl, "/");
    assert.equal(storage.getItem(PA_WEB_STORAGE_KEYS.token), "tok_secret_1");
    assert.equal(storage.getItem(PA_WEB_STORAGE_KEYS.relay), "https://custom.relay.dev");
    assert.equal(client.getInitialPairId(), "");

    const snap = client.getUiSnapshot();
    assert.equal(snap.authenticated, true);
    assert.equal(snap.relayUrl, "https://custom.relay.dev");

    // 切换语言时不得丢失已水合的 atelier 浅色主题
    const saved = await client.api.settingsUpdate({ patch: { appearance: { locale: "zh" } } });
    assert.equal(saved.appearance.theme, "light");
    assert.equal(saved.appearance.brandTheme, "atelier");
    assert.equal(saved.appearance.locale, "zh");
  } finally {
    client.dispose();
  }
});

test("PaRelayWebClient: #pair 启动自动认领、轮询批准落盘并自动建立 WebSocket", async () => {
  const { PaRelayWebClient, PA_WEB_STORAGE_KEYS } = await loadPaRelayClientModule();
  const storage = createMemoryStorage();
  const { factory, sockets } = createFakeWsFactory();
  const events = [];
  let statusCalls = 0;

  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.endsWith("/api/pair/claim")) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      assert.equal(body.pairId, "pair_123");
      assert.equal(body.role, "client");
      return new Response(
        JSON.stringify({
          ok: true,
          pairId: "pair_123",
          verifyCode: "778899",
          expiresAt: new Date(Date.now() + 120_000).toISOString()
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (u.includes("/api/pair/status?")) {
      statusCalls += 1;
      const payload =
        statusCalls === 1
          ? { ok: true, status: "pending" }
          : { ok: true, status: "approved", deviceToken: "dev_tok_approved" };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
    return new Response(JSON.stringify({ ok: false, error: "not_found" }), { status: 404 });
  };

  const client = new PaRelayWebClient({
    storage,
    origin: "https://relay.example.com",
    locationHref: "https://relay.example.com/#pair=pair_123",
    fetchImpl,
    webSocketFactory: factory
  });
  client.api.onPaEvent((ev) => events.push(ev));

  try {
    assert.equal(client.getInitialPairId(), "pair_123");
    await client.startPairClaim({ pairId: client.getInitialPairId(), deviceName: "Test Mobile" });
    assert.equal(client.getUiSnapshot().pendingPair?.verifyCode, "778899");

    // 等待两次 1.5s 轮询内自动完成批准与连线
    const deadline = Date.now() + 6000;
    while (!client.getUiSnapshot().authenticated && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 120));
    }

    assert.equal(client.getUiSnapshot().authenticated, true);
    assert.equal(client.getUiSnapshot().pendingPair, null);
    assert.equal(storage.getItem(PA_WEB_STORAGE_KEYS.token), "dev_tok_approved");
    assert.equal(sockets.length, 1);
    assert.match(sockets[0].url, /^wss:\/\/relay\.example\.com\/ws\/client\?token=dev_tok_approved/);
    assert.ok(events.some((ev) => ev.type === "state_changed"));
  } finally {
    client.dispose();
  }
});

test("PaRelayWebClient: WS RPC 关联、approve_action 跨 cmdId 匹配、事件转发与 1008 自动登出", async () => {
  const { PaRelayWebClient, PA_WEB_STORAGE_KEYS } = await loadPaRelayClientModule();
  const storage = createMemoryStorage({
    [PA_WEB_STORAGE_KEYS.token]: "tok_live",
    [PA_WEB_STORAGE_KEYS.activeNodeId]: "win-node"
  });
  const { factory, sockets } = createFakeWsFactory();
  const events = [];

  const client = new PaRelayWebClient({
    storage,
    origin: "https://relay.example.com",
    locationHref: "https://relay.example.com/",
    webSocketFactory: factory
  });
  client.api.onPaEvent((ev) => events.push(ev));

  try {
    client.connectWs();
    assert.equal(sockets.length, 1);
    const ws = sockets[0];
    ws.triggerOpen();

    // 推送 fleet_state 并验证 paGetState 同步更新
    ws.triggerFrame({
      type: "fleet_state",
      nodes: [
        {
          nodeId: "win-node",
          name: "Workstation",
          platform: "win32",
          online: true,
          projects: [{ name: "repo", path: "C:/repo" }],
          runningCount: 0,
          pendingApprovalCount: 1,
          warmPool: { ready: true, warming: false, hits: 1, misses: 0 },
          sessions: [],
          pendingApprovals: []
        }
      ],
      offlineQueue: []
    });
    const state = await client.api.paGetState();
    assert.equal(state.localStatus.clientConnected, true);
    assert.equal(state.fleet.nodes.length, 1);
    assert.equal(state.fleet.nodes[0].nodeId, "win-node");

    // 验证标准 list_sessions RPC cmdId 关联
    const listPromise = client.api.paRemoteListSessions({ nodeId: "win-node", cwd: "C:/repo" });
    const listFrame = ws.sentFrames.find((f) => f.action === "list_sessions");
    assert.ok(listFrame?.cmdId);
    ws.triggerFrame({
      type: "cmd_result",
      cmdId: listFrame.cmdId,
      nodeId: "win-node",
      action: "list_sessions",
      ok: true,
      data: {
        sessions: [
          {
            sessionId: "s1",
            sessionFile: "s1.jsonl",
            cwd: "C:/repo",
            title: "Fix UI",
            preview: "Preview",
            messageCount: 2,
            updatedAt: new Date().toISOString(),
            isRunning: false,
            status: "idle"
          }
        ],
        total: 1
      }
    });
    const listRes = await listPromise;
    assert.equal(listRes.total, 1);
    assert.equal(listRes.sessions[0].sessionId, "s1");

    // 验证 resolve_approval 发 approve_action 且服务端重生成 cmdId 时仍能精准匹配
    const approvePromise = client.api.paRemoteResolveApproval({
      nodeId: "win-node",
      sessionId: "s1",
      approvalId: "ap_1",
      decision: "allow"
    });
    const appFrame = ws.sentFrames.find((f) => f.type === "approve_action");
    assert.equal(appFrame?.approvalId, "ap_1");
    ws.triggerFrame({
      type: "cmd_result",
      cmdId: "app_server_generated_different_id",
      nodeId: "win-node",
      action: "resolve_approval",
      ok: true
    });
    const appRes = await approvePromise;
    assert.deepEqual(appRes, { ok: true });

    // 验证 paRemoteListFiles 与 paRemoteReadFile RPC 关联（包括图片 mediaKind 载荷）
    const listFilesPromise = client.api.paRemoteListFiles({ nodeId: "win-node", cwd: "C:/repo", maxDepth: 2 });
    const listFilesFrame = ws.sentFrames.find((f) => f.action === "list_files");
    assert.ok(listFilesFrame?.cmdId);
    ws.triggerFrame({
      type: "cmd_result",
      cmdId: listFilesFrame.cmdId,
      nodeId: "win-node",
      action: "list_files",
      ok: true,
      data: {
        ok: true,
        root: "C:/repo",
        dirPath: "",
        nodes: [{ name: "README.md", relPath: "README.md", kind: "file", size: 42 }]
      }
    });
    const listFilesRes = await listFilesPromise;
    assert.equal(listFilesRes.ok, true);
    assert.equal(listFilesRes.nodes[0].relPath, "README.md");

    const readFilePromise = client.api.paRemoteReadFile({
      nodeId: "win-node",
      cwd: "C:/repo",
      filePath: "assets/badge.png"
    });
    const readFileFrame = ws.sentFrames.find((f) => f.action === "read_file");
    assert.ok(readFileFrame?.cmdId);
    ws.triggerFrame({
      type: "cmd_result",
      cmdId: readFileFrame.cmdId,
      nodeId: "win-node",
      action: "read_file",
      ok: true,
      data: {
        ok: true,
        file: {
          relPath: "assets/badge.png",
          content: "",
          bytes: 8,
          lines: 0,
          truncated: false,
          binary: true,
          mediaKind: "image",
          mimeType: "image/png",
          dataUrl: "data:image/png;base64,AAAA"
        }
      }
    });
    const readFileRes = await readFilePromise;
    assert.equal(readFileRes.ok, true);
    assert.equal(readFileRes.file?.mediaKind, "image");
    assert.equal(readFileRes.file?.dataUrl, "data:image/png;base64,AAAA");

    // 验证 dispatch_ack / turn_bound / node_events 事件转发
    ws.triggerFrame({ type: "dispatch_ack", cmdId: "c1", nodeId: "win-node", stage: "received" });
    ws.triggerFrame({
      type: "turn_bound",
      cmdId: "c1",
      nodeId: "win-node",
      sessionId: "s1",
      turnId: "t1"
    });
    ws.triggerFrame({
      type: "node_events",
      nodeId: "win-node",
      events: [{ type: "agent_end" }]
    });
    assert.ok(events.some((e) => e.type === "dispatch_ack" && e.ack.stage === "received"));
    assert.ok(events.some((e) => e.type === "turn_bound" && e.bound.turnId === "t1"));
    assert.ok(events.some((e) => e.type === "node_events" && e.nodeId === "win-node"));

    // 验证 WS 1008 自动登出并清空 token
    ws.triggerClose(1008, "Revoked");
    assert.equal(client.getUiSnapshot().authenticated, false);
    assert.equal(storage.getItem(PA_WEB_STORAGE_KEYS.token), null);
    assert.ok(client.getUiSnapshot().authError);

    // 验证手动 token 登录与 logout() 清理
    client.connectWithToken("tok_manual_2", "https://new-relay.example.com/");
    assert.equal(client.getUiSnapshot().authenticated, true);
    client.saveSelectedNodeId("win-node");
    client.logout();
    assert.equal(client.getUiSnapshot().authenticated, false);
    assert.equal(storage.getItem(PA_WEB_STORAGE_KEYS.token), null);
    assert.equal(storage.getItem(PA_WEB_STORAGE_KEYS.activeNodeId), null);
  } finally {
    client.dispose();
  }
});
