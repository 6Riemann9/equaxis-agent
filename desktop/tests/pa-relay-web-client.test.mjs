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

test("PaRelayWebClient Wave 2 回归：node_events 去重、logout 先发 RTC bye、connGen 匹配报错、pairUrl 归一化与 consumed/403 停轮询", async () => {
  const { PaRelayWebClient, PA_WEB_STORAGE_KEYS } = await loadPaRelayClientModule();
  const storage = createMemoryStorage({
    [PA_WEB_STORAGE_KEYS.token]: "tok_w2",
    [PA_WEB_STORAGE_KEYS.activeNodeId]: "node-1"
  });
  const { factory, sockets } = createFakeWsFactory();
  const events = [];

  // 最小化 Fake RTCPeerConnection / DataChannel 验证 logout 先发 bye 且 connGen 不匹配不误关
  const prevRtcPc = globalThis.RTCPeerConnection;
  let fakeDc = null;
  globalThis.RTCPeerConnection = class FakePc {
    createDataChannel() {
      fakeDc = { readyState: "open", send() {}, close() { fakeDc.readyState = "closed"; }, onopen: null, onclose: null, onerror: null, onmessage: null };
      return fakeDc;
    }
    async createOffer() { return { type: "offer", sdp: "v=0" }; }
    async setLocalDescription() {}
    close() {}
  };

  let claimCount = 0;
  let statusCallCount = 0;
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.endsWith("/api/pair/create")) {
      return new Response(JSON.stringify({ ok: true, pairId: "pr_rel", pairCode: "123456", pairUrl: "#pair=pr_rel", expiresAt: "2099-01-01T00:00:00Z" }), { status: 200 });
    }
    if (u.endsWith("/api/pair/claim")) {
      claimCount += 1;
      await new Promise((r) => setTimeout(r, 40));
      return new Response(JSON.stringify({ ok: true, pairId: "pr_c", verifyCode: "1122", claimSecret: "sec_1", expiresAt: "2099-01-01T00:00:00Z" }), { status: 200 });
    }
    if (u.includes("/api/pair/status?")) {
      statusCallCount += 1;
      if (statusCallCount === 1) {
        return new Response(JSON.stringify({ ok: true, status: "consumed" }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: false, error: "invalid_claim_secret" }), { status: 403 });
    }
    return new Response(JSON.stringify({ ok: false, error: "not_found" }), { status: 404 });
  };

  const client = new PaRelayWebClient({
    storage,
    origin: "https://relay.example.com",
    locationHref: "https://relay.example.com/",
    fetchImpl,
    webSocketFactory: factory
  });
  client.api.onPaEvent((ev) => events.push(ev));

  try {
    // 1) paPairCreate 归一化相对 #pair=
    const ticket = await client.api.paPairCreate({});
    assert.equal(ticket.pairUrl, "https://relay.example.com/#pair=pr_rel");

    client.connectWs();
    const ws = sockets[0];
    ws.triggerOpen();

    // 2) node_events 去重 + streamId 轮换重置
    ws.triggerFrame({
      type: "node_events",
      nodeId: "node-1",
      events: [
        { type: "text_delta", sessionId: "s1", streamId: "st-a", seq: 1, delta: "a1" },
        { type: "text_delta", sessionId: "s1", streamId: "st-a", seq: 1, delta: "dup" },
        { type: "text_delta", sessionId: "s1", streamId: "st-a", seq: 2, delta: "a2" },
        { type: "text_delta", sessionId: "s1", streamId: "st-b", seq: 1, delta: "b1" }
      ]
    });
    const evs1 = events.filter((e) => e.type === "node_events").flatMap((e) => e.events);
    assert.deepEqual(evs1.map((e) => e.delta), ["a1", "a2", "b1"]);

    // 3) 触发 RTC offer，验证不匹配 connGen 的 rtc_signal_error 不会误关通道
    ws.triggerFrame({
      type: "fleet_state",
      nodes: [{ nodeId: "node-1", deviceId: "node-1", name: "N1", platform: "linux", online: true, capabilities: ["rtc_signal_v1"], projects: [], runningCount: 0, pendingApprovalCount: 0, warmPool: { ready: false, warming: false, hits: 0, misses: 0 }, sessions: [], pendingApprovals: [] }],
      offlineQueue: []
    });
    await new Promise((r) => setTimeout(r, 20));
    const offerFrame = ws.sentFrames.find((f) => f.type === "rtc_signal" && f.signalType === "offer");
    assert.ok(offerFrame?.connGen);

    ws.triggerFrame({ type: "rtc_signal_error", connGen: "wrong-gen", reason: "expired" });
    assert.equal(fakeDc.readyState, "open", "mismatched connGen must not close active RTC slot");

    // 4) logout() 必须在关闭 ws 之前发送 bye 信令，并清空 streamCursors
    client.logout();
    const byeIdx = ws.sentFrames.findIndex((f) => f.type === "rtc_signal" && f.signalType === "bye");
    assert.ok(byeIdx >= 0, "logout must send RTC bye before closing WebSocket");
    assert.equal(ws.closedWith?.code, 1000);

    // 重新登录后，旧 streamId/seq 必须重新被接受
    client.connectWithToken("tok_w2_relogin");
    const ws2 = sockets[1];
    ws2.triggerOpen();
    events.length = 0;
    ws2.triggerFrame({
      type: "node_events",
      nodeId: "node-1",
      events: [{ type: "text_delta", sessionId: "s1", streamId: "st-b", seq: 1, delta: "b1-again" }]
    });
    assert.equal(events.filter((e) => e.type === "node_events").length, 1);

    // 5) startPairClaim 并发防重入 + consumed 状态停轮询
    client.logout();
    await Promise.all([
      client.startPairClaim({ pairCode: "123456" }),
      client.startPairClaim({ pairCode: "123456" })
    ]);
    assert.equal(claimCount, 1, "overlapping startPairClaim must be ignored while in-flight");
    await new Promise((r) => setTimeout(r, 1750));
    assert.equal(client.getUiSnapshot().pendingPair, null, "consumed status must stop polling and clear pendingPair");
    assert.equal(statusCallCount, 1);
  } finally {
    if (prevRtcPc === undefined) delete globalThis.RTCPeerConnection;
    else globalThis.RTCPeerConnection = prevRtcPc;
    client.dispose();
  }
});

test("PaRelayWebClient PA-08 断线重连自动 resume_session 补帧、snapshotRequired 清理游标与离线队列携带 nodeId", async () => {
  const { PaRelayWebClient, PA_WEB_STORAGE_KEYS } = await loadPaRelayClientModule();
  const storage = createMemoryStorage({
    [PA_WEB_STORAGE_KEYS.token]: "tok_resume",
    [PA_WEB_STORAGE_KEYS.activeNodeId]: "node-r1"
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
    const ws1 = sockets[0];
    ws1.triggerOpen();
    ws1.triggerFrame({
      type: "fleet_state",
      nodes: [
        {
          nodeId: "node-r1",
          name: "Node R1",
          platform: "win32",
          online: true,
          capabilities: ["stream_seq_v1"],
          projects: [],
          runningCount: 1,
          pendingApprovalCount: 0,
          warmPool: { ready: false, warming: false, hits: 0, misses: 0 },
          sessions: [],
          pendingApprovals: []
        }
      ],
      offlineQueue: [{ id: "oq-99", nodeId: "node-r1", action: "dispatch_task", status: "queued", queuedAt: new Date().toISOString() }]
    });

    // 验证 paRemoteOfflineAction 携带精确 nodeId
    const dropPromise = client.api.paRemoteOfflineAction({ id: "oq-99", action: "drop" });
    const dropFrame = ws1.sentFrames.find((f) => f.type === "drop_offline_item");
    assert.equal(dropFrame?.id, "oq-99");
    assert.equal(dropFrame?.nodeId, "node-r1", "offline queue action must include nodeId");
    ws1.triggerFrame({ type: "fleet_state", nodes: [], offlineQueue: [] });
    await dropPromise;

    // 接收初始流式帧 seq=1,2 建立游标
    ws1.triggerFrame({
      type: "node_events",
      nodeId: "node-r1",
      events: [
        { type: "text_delta", sessionId: "s-res-1", streamId: "st-1", seq: 1, delta: "part1" },
        { type: "text_delta", sessionId: "s-res-1", streamId: "st-1", seq: 2, delta: "part2" }
      ]
    });

    // 模拟断网 1006 -> 自动或手动重连 -> 新 WS 收到 fleet_state 后必须自动发 resume_session
    ws1.triggerClose(1006, "Network drop");
    client.connectWs();
    assert.equal(sockets.length, 2);
    const ws2 = sockets[1];
    ws2.triggerOpen();
    events.length = 0;

    ws2.triggerFrame({
      type: "fleet_state",
      nodes: [
        {
          nodeId: "node-r1",
          name: "Node R1",
          platform: "win32",
          online: true,
          capabilities: ["stream_seq_v1"],
          projects: [],
          runningCount: 1,
          pendingApprovalCount: 0,
          warmPool: { ready: false, warming: false, hits: 0, misses: 0 },
          sessions: [],
          pendingApprovals: []
        }
      ],
      offlineQueue: []
    });

    await new Promise((r) => setTimeout(r, 30));
    const resumeFrame = ws2.sentFrames.find((f) => f.type === "client_cmd" && f.action === "resume_session");
    assert.ok(resumeFrame, "reconnect must automatically send resume_session for tracked stream cursors");
    assert.equal(resumeFrame.nodeId, "node-r1");
    assert.equal(resumeFrame.payload.sessionId, "s-res-1");
    assert.equal(resumeFrame.payload.streamId, "st-1");
    assert.equal(resumeFrame.payload.lastSeq, 2);

    // 服务端返回断线期间遗漏的 seq=3 -> 客户端立即派发 node_events 并推进游标防重复
    ws2.triggerFrame({
      type: "cmd_result",
      cmdId: resumeFrame.cmdId,
      nodeId: "node-r1",
      action: "resume_session",
      ok: true,
      data: {
        sessionId: "s-res-1",
        streamId: "st-1",
        snapshotRequired: false,
        lastSeq: 3,
        events: [{ type: "text_delta", sessionId: "s-res-1", streamId: "st-1", seq: 3, delta: "missed-part3" }]
      }
    });
    await new Promise((r) => setTimeout(r, 20));
    const replayed = events.filter((e) => e.type === "node_events").flatMap((e) => e.events);
    assert.deepEqual(replayed.map((e) => e.delta), ["missed-part3"]);

    // 后续重复到达 seq=3 必须被游标去重
    const beforeDup = events.filter((e) => e.type === "node_events").length;
    ws2.triggerFrame({
      type: "node_events",
      nodeId: "node-r1",
      events: [{ type: "text_delta", sessionId: "s-res-1", streamId: "st-1", seq: 3, delta: "dup-part3" }]
    });
    assert.equal(events.filter((e) => e.type === "node_events").length, beforeDup);

    // 再次断连并在 resume_session 返回 snapshotRequired=true 时清理旧游标并通知刷新
    ws2.triggerClose(1006, "Drop again");
    client.connectWs();
    const ws3 = sockets[2];
    ws3.triggerOpen();
    events.length = 0;
    ws3.triggerFrame({
      type: "fleet_state",
      nodes: [
        {
          nodeId: "node-r1",
          name: "Node R1",
          platform: "win32",
          online: true,
          capabilities: ["stream_seq_v1"],
          projects: [],
          runningCount: 0,
          pendingApprovalCount: 0,
          warmPool: { ready: false, warming: false, hits: 0, misses: 0 },
          sessions: [],
          pendingApprovals: []
        }
      ],
      offlineQueue: []
    });
    await new Promise((r) => setTimeout(r, 30));
    const resumeFrame2 = ws3.sentFrames.find((f) => f.type === "client_cmd" && f.action === "resume_session");
    assert.ok(resumeFrame2);
    ws3.triggerFrame({
      type: "cmd_result",
      cmdId: resumeFrame2.cmdId,
      nodeId: "node-r1",
      action: "resume_session",
      ok: true,
      data: { sessionId: "s-res-1", streamId: "st-1", snapshotRequired: true, events: [] }
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(events.some((e) => e.type === "state_changed"), true, "snapshotRequired must trigger state_changed refresh");

    // 场景 2：客户端先于桌面节点重连（首帧 fleet_state 节点仍离线，次帧节点上线）+ WS 在线期间节点闪断复连
    ws3.triggerFrame({
      type: "node_events",
      nodeId: "node-r1",
      events: [{ type: "text_delta", sessionId: "s-delayed", streamId: "st-d1", seq: 5, delta: "before-node-drop" }]
    });
    ws3.triggerClose(1006, "Both dropped");
    client.connectWs();
    const ws4 = sockets[3];
    ws4.triggerOpen();
    events.length = 0;

    // 重连首帧 fleet_state 中 node-r1 尚未上线
    ws4.triggerFrame({
      type: "fleet_state",
      nodes: [
        {
          nodeId: "node-r1",
          name: "Node R1",
          platform: "win32",
          online: false,
          capabilities: ["stream_seq_v1"],
          projects: [],
          runningCount: 0,
          pendingApprovalCount: 0,
          warmPool: { ready: false, warming: false, hits: 0, misses: 0 },
          sessions: [],
          pendingApprovals: []
        }
      ],
      offlineQueue: []
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
      ws4.sentFrames.some((f) => f.action === "resume_session"),
      false,
      "must not send resume_session while target node is still offline"
    );

    // 次帧 fleet_state 节点上线后必须补发 resume_session
    ws4.triggerFrame({
      type: "fleet_state",
      nodes: [
        {
          nodeId: "node-r1",
          name: "Node R1",
          platform: "win32",
          online: true,
          capabilities: ["stream_seq_v1"],
          projects: [],
          runningCount: 1,
          pendingApprovalCount: 0,
          warmPool: { ready: false, warming: false, hits: 0, misses: 0 },
          sessions: [],
          pendingApprovals: []
        }
      ],
      offlineQueue: []
    });
    await new Promise((r) => setTimeout(r, 30));
    const delayedResume = ws4.sentFrames.find(
      (f) => f.action === "resume_session" && f.payload?.sessionId === "s-delayed"
    );
    assert.ok(delayedResume, "must send resume_session once delayed node comes back online");
    assert.equal(delayedResume.payload.lastSeq, 5);
    ws4.triggerFrame({
      type: "cmd_result",
      cmdId: delayedResume.cmdId,
      nodeId: "node-r1",
      action: "resume_session",
      ok: true,
      data: {
        sessionId: "s-delayed",
        streamId: "st-d1",
        snapshotRequired: false,
        lastSeq: 6,
        events: [{ type: "text_delta", sessionId: "s-delayed", streamId: "st-d1", seq: 6, delta: "recovered-after-node-online" }]
      }
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(
      events.filter((e) => e.type === "node_events").flatMap((e) => e.events).map((e) => e.delta),
      ["recovered-after-node-online"]
    );

    // WS 不断连但节点闪断 (online: true -> false -> true) 也必须触发 resume_session
    const beforeFlapSent = ws4.sentFrames.length;
    ws4.triggerFrame({
      type: "fleet_state",
      nodes: [{ nodeId: "node-r1", name: "Node R1", platform: "win32", online: false, capabilities: ["stream_seq_v1"], projects: [], runningCount: 0, pendingApprovalCount: 0, warmPool: { ready: false, warming: false, hits: 0, misses: 0 }, sessions: [], pendingApprovals: [] }],
      offlineQueue: []
    });
    ws4.triggerFrame({
      type: "fleet_state",
      nodes: [{ nodeId: "node-r1", name: "Node R1", platform: "win32", online: true, capabilities: ["stream_seq_v1"], projects: [], runningCount: 1, pendingApprovalCount: 0, warmPool: { ready: false, warming: false, hits: 0, misses: 0 }, sessions: [], pendingApprovals: [] }],
      offlineQueue: []
    });
    await new Promise((r) => setTimeout(r, 30));
    const flapResume = ws4.sentFrames
      .slice(beforeFlapSent)
      .find((f) => f.action === "resume_session" && f.payload?.sessionId === "s-delayed");
    assert.ok(flapResume, "node offline -> online flap while client WS stays open must trigger resume_session");
    assert.equal(flapResume.payload.lastSeq, 6);
  } finally {
    client.dispose();
  }
});

test("PaRelayWebClient 真实 Local Relay 端到端：客户端先于节点重连后在节点恢复上线时自动 resume_session 补齐遗漏帧", async (t) => {
  const os = await import("node:os");
  const { startLocalPaRelay } = await import(new URL("../../src/pa-relay/local-relay.mjs", import.meta.url).href);
  const { generateRelayToken } = await import(new URL("../../src/pa-relay/protocol.mjs", import.meta.url).href);
  const { PaRelayWebClient, PA_WEB_STORAGE_KEYS } = await loadPaRelayClientModule();

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "eq-paweb-resume-real-"));
  const masterToken = generateRelayToken();
  const relay = await startLocalPaRelay({
    host: "127.0.0.1",
    port: 0,
    token: masterToken,
    stateFile: path.join(tmpDir, "relay.json")
  });
  const wsBase = relay.baseUrl.replace("http://", "ws://");

  const connectRealNode = async (onResume) => {
    const ws = new WebSocket(`${wsBase}/ws/node?nodeId=real-node-1&token=${encodeURIComponent(masterToken)}`);
    ws.addEventListener("message", (evt) => {
      const f = JSON.parse(String(evt.data));
      if (f.type === "cmd_dispatch" && f.action === "resume_session") {
        onResume(ws, f);
      }
    });
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    ws.send(JSON.stringify({
      type: "node_hello",
      nodeId: "real-node-1",
      name: "Real Node",
      platform: "win32",
      capabilities: ["stream_seq_v1"],
      projects: []
    }));
    return ws;
  };

  let nodeWs = await connectRealNode(() => {});
  const storage = createMemoryStorage({
    [PA_WEB_STORAGE_KEYS.token]: masterToken,
    [PA_WEB_STORAGE_KEYS.activeNodeId]: "real-node-1"
  });
  const events = [];
  const client = new PaRelayWebClient({
    storage,
    origin: relay.baseUrl,
    locationHref: `${relay.baseUrl}/`,
    webSocketFactory: (url) => new WebSocket(url)
  });
  client.api.onPaEvent((ev) => events.push(ev));

  t.after(async () => {
    client.dispose();
    try { nodeWs?.close(); } catch { /* catch-ok: 测试清理 */ }
    await relay.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const waitCond = async (fn, msg, timeoutMs = 4000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const v = fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`Timed out: ${msg}`);
  };

  client.connectWs();
  await waitCond(
    () => events.some((e) => e.type === "fleet_state" && e.fleet.nodes.some((n) => n.nodeId === "real-node-1" && n.online)),
    "initial online fleet_state"
  );

  // 节点推送初始流式事件 seq=1, 2
  nodeWs.send(JSON.stringify({
    type: "node_events",
    nodeId: "real-node-1",
    events: [
      { type: "text_delta", sessionId: "s-real-1", streamId: "st-r1", seq: 1, delta: "hello " },
      { type: "text_delta", sessionId: "s-real-1", streamId: "st-r1", seq: 2, delta: "world" }
    ]
  }));
  await waitCond(
    () => events.filter((e) => e.type === "node_events").flatMap((e) => e.events).length >= 2,
    "initial stream events"
  );

  // 节点先断开并确认离线，同时客户端也断开后抢先于节点重连
  nodeWs.close(1000, "node restart");
  await waitCond(
    () => {
      const lastFleet = [...events].reverse().find((e) => e.type === "fleet_state");
      return lastFleet?.fleet.nodes.some((n) => n.nodeId === "real-node-1" && !n.online);
    },
    "node offline before client reconnect"
  );
  // 触发客户端异常断连后重连（此时节点仍离线）
  events.length = 0;
  client.connectWs();
  await waitCond(
    () => events.some((e) => e.type === "fleet_state" && e.fleet.nodes.some((n) => n.nodeId === "real-node-1" && !n.online)),
    "client reconnected while node still offline"
  );

  // 现在节点恢复上线，客户端必须自动发 resume_session(lastSeq: 2) 并收到 seq=3 遗漏帧
  const resumePayloads = [];
  nodeWs = await connectRealNode((ws, cmd) => {
    resumePayloads.push(cmd.payload);
    ws.send(JSON.stringify({
      type: "cmd_result",
      cmdId: cmd.cmdId,
      nodeId: "real-node-1",
      action: "resume_session",
      requestClientId: cmd.requestClientId,
      ok: true,
      data: {
        sessionId: "s-real-1",
        streamId: "st-r1",
        snapshotRequired: false,
        lastSeq: 3,
        events: [{ type: "text_delta", sessionId: "s-real-1", streamId: "st-r1", seq: 3, delta: " recovered!" }]
      }
    }));
  });

  await waitCond(
    () => events.filter((e) => e.type === "node_events").flatMap((e) => e.events).some((e) => e.delta === " recovered!"),
    "recovered missed frame after delayed node reconnect"
  );
  assert.equal(resumePayloads.length, 1);
  assert.deepEqual(resumePayloads[0], { sessionId: "s-real-1", streamId: "st-r1", lastSeq: 2 });
});
