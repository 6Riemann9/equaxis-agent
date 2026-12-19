import test from "node:test";
import assert from "node:assert/strict";
import {
  PA_APPROVAL_TTL_MS,
  PA_MAX_PAIR_ATTEMPTS,
  PA_PAIR_TTL_MS,
  PA_RELAY_CAPABILITIES,
  PA_SECURITY_HEADERS,
  canManagePaFleet,
  createPairClaimRateLimiter,
  isSafePaNodeId,
  normalizePairClaimInput,
  toPublicPaRelayError,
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
