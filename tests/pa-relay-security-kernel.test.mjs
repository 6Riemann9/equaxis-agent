import test from "node:test";
import assert from "node:assert/strict";
import {
  PA_APPROVAL_TTL_MS,
  PA_DEVICE_ROLES,
  PA_MAX_CMD_ID_LEN,
  PA_MAX_JSON_BODY_BYTES,
  PA_MAX_OFFLINE_QUEUE_GLOBAL,
  PA_MAX_OFFLINE_QUEUE_PER_NODE,
  PA_MAX_PAIR_ATTEMPTS,
  PA_PAIR_TTL_MS,
  PA_RELAY_CAPABILITIES,
  PA_SECURITY_HEADERS,
  canActAsPaNodeRole,
  canManagePaFleet,
  createPairClaimRateLimiter,
  isSafePaNodeId,
  normalizePaCmdId,
  normalizePaNodeSnapshot,
  normalizePaProjects,
  normalizePairClaimInput,
  toPublicPaRelayError,
  validateClientWsAuthorization,
  validateNodeWsAuthorization
} from "#protocol/pa-relay-security";
import {
  DEFAULT_APPROVAL_TTL_MS,
  MAX_PAIR_ATTEMPTS,
  PA_RELAY_CAPABILITIES as LOCAL_RELAY_CAPS,
  PAIR_TTL_MS
} from "../src/pa-relay/protocol.mjs";

test("PA Relay 安全原语常量与本地 protocol.mjs 单一事实源严格一致", () => {
  assert.deepEqual(LOCAL_RELAY_CAPS, [...PA_RELAY_CAPABILITIES]);
  assert.equal(PAIR_TTL_MS, PA_PAIR_TTL_MS);
  assert.equal(MAX_PAIR_ATTEMPTS, PA_MAX_PAIR_ATTEMPTS);
  assert.equal(DEFAULT_APPROVAL_TTL_MS, PA_APPROVAL_TTL_MS);
  assert.equal(PA_SECURITY_HEADERS["X-Content-Type-Options"], "nosniff");
  assert.equal(PA_SECURITY_HEADERS["X-Frame-Options"], "DENY");
  assert.equal(PA_SECURITY_HEADERS["Referrer-Policy"], "no-referrer");
});

test("canManagePaFleet 与 validateNodeWsAuthorization 严格隔离角色与节点归属", () => {
  assert.equal(canManagePaFleet({ kind: "master" }), true);
  assert.equal(canManagePaFleet({ kind: "device", device: { role: "client" } }), true);
  assert.equal(canManagePaFleet({ kind: "device", device: { role: "node" } }), false);
  assert.equal(canManagePaFleet({ kind: "device", device: null }), false);
  assert.equal(canManagePaFleet(null), false);

  // 非法 nodeId 拒绝（含非字符串/过长/路径字符）
  assert.equal(isSafePaNodeId("node-alpha_1.dev"), true);
  assert.equal(isSafePaNodeId("../etc"), false);
  assert.equal(isSafePaNodeId(12345), false);
  assert.equal(isSafePaNodeId("a".repeat(65)), false);

  assert.equal(validateNodeWsAuthorization({ kind: "master" }, "../bad").statusCode, 400);
  assert.equal(
    validateNodeWsAuthorization({ kind: "device", deviceId: "phone-1", device: { role: "client" } }, "node-1")
      .statusCode,
    403
  );
  assert.equal(
    validateNodeWsAuthorization({ kind: "device", deviceId: "node-a", device: { role: "node" } }, "node-b").statusCode,
    403
  );
  assert.deepEqual(
    validateNodeWsAuthorization({ kind: "device", deviceId: "node-a", device: { role: "node" } }, " node-a "),
    { ok: true, statusCode: 200, error: "", nodeId: "node-a" }
  );
  assert.equal(
    validateNodeWsAuthorization({ kind: "master", deviceId: null }, "node-master").ok,
    true
  );
});

test("normalizePairClaimInput 显式白名单校验并拒绝异常/非对象/非法角色输入", () => {
  assert.equal(normalizePairClaimInput(null).ok, false);
  assert.equal(normalizePairClaimInput([]).ok, false);
  assert.equal(normalizePairClaimInput({ deviceId: "../bad", role: "node", pairCode: "123456" }).ok, false);
  assert.equal(normalizePairClaimInput({ deviceId: "dev-1", role: "admin", pairCode: "123456" }).ok, false);
  assert.equal(normalizePairClaimInput({ deviceId: "dev-1", role: "client" }).ok, false);

  const ok = normalizePairClaimInput({
    deviceId: " phone-01 ",
    deviceName: " My Phone ",
    role: "client",
    platform: "android",
    publicKey: " pub-key-1 ",
    pairCode: " 654321 ",
    extraUntrustedField: "should-be-dropped"
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value, {
    deviceId: "phone-01",
    deviceName: "My Phone",
    role: "client",
    platform: "android",
    publicKey: "pub-key-1",
    pairId: "",
    pairCode: "654321"
  });
  assert.equal("extraUntrustedField" in ok.value, false);
});

test("toPublicPaRelayError 严格脱敏内部堆栈与路径", () => {
  assert.equal(toPublicPaRelayError(new SyntaxError("Unexpected token } in JSON at position 5")), "Invalid JSON body");
  assert.equal(toPublicPaRelayError(new Error("Invalid JSON body")), "Invalid JSON body");
  assert.equal(toPublicPaRelayError(new Error("Payload too large")), "Payload too large");
  assert.equal(
    toPublicPaRelayError(new Error("EACCES: /etc/shadow permission denied")),
    "Invalid request"
  );
  assert.equal(toPublicPaRelayError("boom", "Bad input"), "Bad input");
});

test("createPairClaimRateLimiter 按 deviceId 独立锁定、支持时间窗恢复与有界容量驱逐", () => {
  const limiter = createPairClaimRateLimiter({ maxAttempts: 3, windowMs: 1000, maxEntries: 2 });
  const t0 = 10_000;

  assert.equal(limiter.isLocked("attacker", t0), false);
  assert.equal(limiter.recordFailure("attacker", t0).locked, false);
  assert.equal(limiter.recordFailure("attacker", t0 + 10).locked, false);
  const third = limiter.recordFailure("attacker", t0 + 20);
  assert.equal(third.locked, true);
  assert.equal(third.statusCode, 429);
  assert.equal(limiter.isLocked("attacker", t0 + 500), true);
  // 其他设备不受连坐
  assert.equal(limiter.isLocked("honest-user", t0 + 500), false);
  // 超过窗口后自动解除
  assert.equal(limiter.isLocked("attacker", t0 + 1100), false);

  // 容量上限防止伪造 deviceId 无限扩张
  limiter.recordFailure("d1", t0 + 2000);
  limiter.recordFailure("d2", t0 + 2001);
  limiter.recordFailure("d3", t0 + 2002);
  assert.ok(limiter.size() <= 2, `rate limiter size must stay bounded (got ${limiter.size()})`);
});

test("validateClientWsAuthorization 与 desktop 双角色矩阵严格执行最小权限", () => {
  assert.deepEqual(PA_DEVICE_ROLES, ["node", "client", "desktop"]);
  assert.equal(PA_MAX_JSON_BODY_BYTES, 64 * 1024);
  assert.equal(PA_MAX_OFFLINE_QUEUE_PER_NODE, 50);
  assert.equal(PA_MAX_OFFLINE_QUEUE_GLOBAL, 100);
  assert.equal(PA_MAX_CMD_ID_LEN, 128);

  // /ws/client 角色隔离矩阵
  assert.equal(validateClientWsAuthorization({ kind: "master" }).ok, true);
  assert.equal(validateClientWsAuthorization({ kind: "device", device: { role: "client" } }).ok, true);
  assert.equal(validateClientWsAuthorization({ kind: "device", device: { role: "desktop" } }).ok, true);
  assert.deepEqual(validateClientWsAuthorization({ kind: "device", device: { role: "node" } }), {
    ok: false,
    statusCode: 403,
    error: "forbidden_node_role"
  });
  assert.deepEqual(validateClientWsAuthorization({ kind: "device", device: { role: "admin" } }), {
    ok: false,
    statusCode: 403,
    error: "forbidden_node_role"
  });
  assert.deepEqual(validateClientWsAuthorization({ kind: "device", device: null }), {
    ok: false,
    statusCode: 403,
    error: "forbidden_node_role"
  });
  assert.deepEqual(validateClientWsAuthorization(null), {
    ok: false,
    statusCode: 401,
    error: "Unauthorized"
  });

  // desktop 双通道角色：可管理舰队 + 可连本机 /ws/node + 禁冒充他机
  assert.equal(canActAsPaNodeRole("node"), true);
  assert.equal(canActAsPaNodeRole("desktop"), true);
  assert.equal(canActAsPaNodeRole("client"), false);
  assert.equal(canActAsPaNodeRole("admin"), false);
  assert.equal(canManagePaFleet({ kind: "device", device: { role: "desktop" } }), true);

  assert.deepEqual(
    validateNodeWsAuthorization({ kind: "device", deviceId: "desk-1", device: { role: "desktop" } }, "desk-1"),
    { ok: true, statusCode: 200, error: "", nodeId: "desk-1" }
  );
  assert.equal(
    validateNodeWsAuthorization({ kind: "device", deviceId: "desk-1", device: { role: "desktop" } }, "desk-2")
      .statusCode,
    403
  );
  assert.equal(
    validateNodeWsAuthorization({ kind: "device", deviceId: "desk-1", device: { role: "unknown" } }, "desk-1")
      .statusCode,
    403
  );

  // normalizePairClaimInput 接受 desktop 角色并丢弃未白名单字段
  const deskClaim = normalizePairClaimInput({
    deviceId: "desk-host-9",
    deviceName: "Workstation",
    role: "desktop",
    platform: "win32",
    pairCode: "123456",
    spoofed: true
  });
  assert.equal(deskClaim.ok, true);
  assert.equal(deskClaim.value.role, "desktop");
  assert.equal("spoofed" in deskClaim.value, false);
});

test("normalizePaCmdId 透传合法 cmdId 并防控制字符/超长/同毫秒碰撞", () => {
  assert.equal(normalizePaCmdId("  pa_app_12345  "), "pa_app_12345");
  assert.equal(normalizePaCmdId("a".repeat(PA_MAX_CMD_ID_LEN)), "a".repeat(PA_MAX_CMD_ID_LEN));

  // 超长、空串、非字符串、含控制字符均走防碰撞回退
  for (const invalid of ["", "   ", null, 123, "bad\r\nid", "bad\u0000id", "a".repeat(PA_MAX_CMD_ID_LEN + 1)]) {
    const out = normalizePaCmdId(invalid, { prefix: "app" });
    assert.match(out, /^app_[a-z0-9]+_[a-z0-9]+$/i);
    assert.ok(out.length <= PA_MAX_CMD_ID_LEN);
  }

  const s1 = normalizePaCmdId("", { prefix: "app", randomSuffix: "r1" });
  const s2 = normalizePaCmdId("", { prefix: "app", randomSuffix: "r2" });
  assert.notEqual(s1, s2);
});

test("normalizePaProjects 与 normalizePaNodeSnapshot 白名单清洗、条数裁剪与异常输入容错", () => {
  const rawProjects = [
    null,
    123,
    [],
    { path: "  " },
    ...Array.from({ length: 80 }, (_, i) => ({
      name: `proj-${i}-` + "n".repeat(120),
      path: `/workspace/p-${i}/` + "p".repeat(600),
      evilExtra: "drop-me"
    }))
  ];
  const cleanProjects = normalizePaProjects(rawProjects);
  assert.equal(cleanProjects.length, 64);
  assert.equal(cleanProjects[0].name.length, 80);
  assert.equal(cleanProjects[0].path.length, 512);
  assert.equal("evilExtra" in cleanProjects[0], false);

  const rawSnap = {
    nodeId: "node-clean",
    extraRootField: "drop-me",
    sessions: [
      null,
      "bad",
      ...Array.from({ length: 65 }, (_, i) => ({
        sessionId: `s-${i}`,
        cwd: `/repo/${i}`,
        isRunning: i % 2 === 0,
        elapsedMs: i === 0 ? -50 : i === 1 ? Number.NaN : 1234.9,
        pendingApprovalCount: i === 0 ? -3 : 2.7,
        permissionMode: "bypass",
        extraSessionField: "drop-me"
      }))
    ],
    pendingApprovals: [
      42,
      ...Array.from({ length: 65 }, (_, i) => ({
        id: `ap-${i}`,
        sessionId: `s-${i}`,
        toolName: "bash",
        summary: "x".repeat(500),
        options: Array.from({ length: 30 }, (_, j) => `opt-${j}`),
        extraApprovalField: "drop-me"
      }))
    ],
    warmPool: {
      ready: 1,
      warming: 0,
      hits: -5,
      misses: 3.8,
      warmDurationMs: 42.9,
      evilWarm: true
    }
  };
  const snap = normalizePaNodeSnapshot(rawSnap, "fallback");
  assert.equal(snap.nodeId, "node-clean");
  assert.equal("extraRootField" in snap, false);
  assert.equal(snap.sessions.length, 50);
  assert.equal(snap.sessions[0].elapsedMs, 0);
  assert.equal(snap.sessions[1].elapsedMs, 0);
  assert.equal(snap.sessions[2].elapsedMs, 1234);
  assert.equal(snap.sessions[0].pendingApprovalCount, 0);
  assert.equal(snap.sessions[2].pendingApprovalCount, 2);
  assert.equal("extraSessionField" in snap.sessions[0], false);

  assert.equal(snap.pendingApprovals.length, 50);
  assert.equal(snap.pendingApprovals[0].summary.length, 320);
  assert.equal(snap.pendingApprovals[0].options.length, 20);
  assert.equal("extraApprovalField" in snap.pendingApprovals[0], false);

  assert.deepEqual(snap.warmPool, {
    ready: true,
    warming: false,
    hits: 0,
    misses: 3,
    cwd: null,
    warmDurationMs: 42
  });
  assert.equal("evilWarm" in snap.warmPool, false);
  assert.equal(toPublicPaRelayError(new Error("payload_too_large")), "payload_too_large");
});
