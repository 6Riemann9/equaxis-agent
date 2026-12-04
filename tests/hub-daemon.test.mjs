import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_HUB_HOST,
  DEFAULT_HUB_PORT,
  createHubDaemonManager,
  isLoopbackHostHeader,
  isPidAlive,
  resolveDefaultHubStateDir
} from "../src/hub-daemon.mjs";
import { parseHubDaemonCliArgs } from "../scripts/hub-daemon.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliScript = path.join(repoRoot, "scripts", "hub-daemon.mjs");

function makeTempStateDir(t, prefix = "equaxis-hub-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function rawHttpRequest({ host = "127.0.0.1", port, method = "GET", reqPath = "/healthz", headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host,
        port,
        method,
        path: reqPath,
        headers
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function runCliJson(args, { timeout = 15_000 } = {}) {
  const out = execFileSync(process.execPath, [cliScript, ...args, "--json"], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout,
    windowsHide: true
  });
  return JSON.parse(out.trim());
}

test("default config strictly binds 127.0.0.1 and rejects non-loopback host by default", () => {
  const manager = createHubDaemonManager();
  assert.equal(manager.stateDir, resolveDefaultHubStateDir());
  assert.equal(manager.host, DEFAULT_HUB_HOST);
  assert.equal(manager.host, "127.0.0.1");
  assert.equal(manager.port, DEFAULT_HUB_PORT);

  assert.throws(
    () => createHubDaemonManager({ stateDir: os.tmpdir(), host: "0.0.0.0" }),
    /Refusing non-loopback hub bind host/i
  );
  assert.throws(
    () => createHubDaemonManager({ stateDir: os.tmpdir(), host: "192.168.1.50" }),
    /Refusing non-loopback hub bind host/i
  );
  assert.throws(
    () => createHubDaemonManager({ stateDir: os.tmpdir(), host: "::" }),
    /Refusing non-loopback hub bind host/i
  );

  // 显式开启 allowNonLoopback 才允许非回环地址（如容器桥接）
  const allowed = createHubDaemonManager({
    stateDir: os.tmpdir(),
    host: "0.0.0.0",
    allowNonLoopback: true
  });
  assert.equal(allowed.host, "0.0.0.0");

  assert.equal(isLoopbackHostHeader("127.0.0.1:30142"), true);
  assert.equal(isLoopbackHostHeader("localhost:30142"), true);
  assert.equal(isLoopbackHostHeader("[::1]:30142"), true);
  assert.equal(isLoopbackHostHeader("evil.com:30142"), false);
  assert.equal(isLoopbackHostHeader("127.0.0.1.evil.com:30142"), false);
  assert.equal(isLoopbackHostHeader("user@127.0.0.1:30142"), false);
});

test("real detached loopback control plane: start -> status -> detach -> reattach -> stop lifecycle", async (t) => {
  const stateDir = makeTempStateDir(t);
  const launcher = createHubDaemonManager({ stateDir, port: 0 });
  t.after(async () => {
    await launcher.stop().catch(() => {});
  });

  // 1. 启动真正 detached 后台子进程
  const started = await launcher.startDetached();
  assert.equal(started.running, true);
  assert.equal(started.host, "127.0.0.1");
  assert.ok(Number.isInteger(started.port) && started.port > 0);
  assert.ok(Number.isInteger(started.pid) && started.pid > 0 && started.pid !== process.pid);
  assert.equal(isPidAlive(started.pid), true);

  // 校验必需状态文件全部存在且结构完整
  assert.equal(fs.existsSync(launcher.files.pidFile), true);
  assert.equal(fs.existsSync(launcher.files.lockFile), true);
  assert.equal(fs.existsSync(launcher.files.stateFile), true);
  assert.equal(fs.existsSync(launcher.files.tokenFile), true);
  assert.equal(fs.existsSync(launcher.files.logFile), true);

  const stateJson = JSON.parse(fs.readFileSync(launcher.files.stateFile, "utf8"));
  assert.equal(stateJson.pid, started.pid);
  assert.equal(stateJson.host, "127.0.0.1");
  assert.equal(stateJson.port, started.port);
  assert.ok(typeof stateJson.startedAt === "string" && stateJson.startedAt.length > 0);
  assert.ok(Array.isArray(stateJson.activeClients));
  assert.ok(Array.isArray(stateJson.detachedSessions));
  assert.ok(typeof stateJson.version === "string" && stateJson.version.length > 0);

  // 2. 通过独立 manager 实例查询 status（无需预先知道临时端口）
  const clientA = createHubDaemonManager({ stateDir });
  const st = await clientA.status();
  assert.equal(st.running, true);
  assert.equal(st.reachable, true);
  assert.equal(st.pid, started.pid);
  assert.equal(st.port, started.port);

  // 3. attach -> detach 保留后台会话与待处理状态
  const attached = await clientA.attach({
    clientId: "desktop-win-1",
    clientType: "desktop",
    label: "Main Window"
  });
  assert.equal(attached.ok, true);
  assert.equal(attached.activeClients.length, 1);
  assert.equal(attached.activeClients[0].clientId, "desktop-win-1");

  const detached = await clientA.detach("desktop-win-1", [
    {
      sessionId: "sess-alpha",
      status: "running",
      cwd: repoRoot,
      pendingState: { turn: 3, awaitingApproval: true }
    }
  ]);
  assert.equal(detached.ok, true);
  assert.equal(detached.activeClients.length, 0);
  assert.equal(detached.detachedSessions.length, 1);
  assert.equal(detached.detachedSessions[0].sessionId, "sess-alpha");
  assert.equal(isPidAlive(started.pid), true, "detach 后后台守护进程必须持续存活");

  // 4. reattach 恢复已保留的后台会话状态
  const clientB = createHubDaemonManager({ stateDir });
  const reattached = await clientB.attach({
    clientId: "desktop-win-2",
    clientType: "desktop",
    label: "Reopened Window"
  });
  assert.equal(reattached.ok, true);
  assert.equal(reattached.activeClients.length, 1);
  assert.equal(reattached.activeClients[0].clientId, "desktop-win-2");
  assert.equal(reattached.restoredSessions.length, 1);
  assert.equal(reattached.restoredSessions[0].sessionId, "sess-alpha");
  assert.deepEqual(reattached.restoredSessions[0].pendingState, { turn: 3, awaitingApproval: true });

  // 5. stop 优雅关闭 detached 子进程并清理 hub.pid 与 hub.lock
  const stopped = await clientB.stop();
  assert.equal(stopped.ok, true);
  assert.equal(stopped.stopped, true);
  assert.equal(isPidAlive(started.pid), false, "stop 后后台进程应已彻底退出");
  assert.equal(fs.existsSync(launcher.files.pidFile), false);
  assert.equal(fs.existsSync(launcher.files.lockFile), false);

  const afterStop = await launcher.status();
  assert.equal(afterStop.running, false);
  assert.equal(afterStop.pid, null);
  assert.equal(afterStop.detachedSessions.length, 1);
});

test("exclusive lock prevents dual start and safely reclaims stale dead-PID and corrupt locks", async (t) => {
  const stateDir = makeTempStateDir(t, "equaxis-hub-lock-");
  const m1 = createHubDaemonManager({ stateDir, port: 0 });
  const m2 = createHubDaemonManager({ stateDir, port: 0 });
  t.after(async () => {
    await m1.stop().catch(() => {});
  });

  // 1. 活锁互斥：第二实例严禁重复启动
  const started = await m1.startDetached({ inProcess: true });
  assert.equal(started.running, true);
  await assert.rejects(
    () => m2.startDetached({ inProcess: true }),
    (err) => err?.code === "EALREADYRUNNING"
  );
  await m1.stop();

  // 2. 注入真实已退出子进程僵死 PID 锁，验证自动检测与安全回收
  const deadPid = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", "process.exit(0)"], { windowsHide: true });
    const pid = child.pid;
    child.once("error", reject);
    child.once("exit", () => resolve(pid));
  });
  assert.equal(isPidAlive(deadPid), false);

  fs.writeFileSync(
    m1.files.lockFile,
    JSON.stringify({ pid: deadPid, lockToken: "dead-lock-token", startedMs: Date.now() - 10_000 }),
    "utf8"
  );
  fs.writeFileSync(m1.files.pidFile, `${deadPid}\n`, "utf8");

  const staleStatus = await m1.status();
  assert.equal(staleStatus.running, false);
  assert.equal(staleStatus.stale, true);

  const recovered = await m1.startDetached({ inProcess: true });
  assert.equal(recovered.running, true);
  assert.equal(recovered.pid, process.pid);
  await m1.stop();

  // 3. 损坏/不可解析的僵死锁也应安全清理回收
  fs.writeFileSync(m1.files.lockFile, "corrupt-lock-entry", "utf8");
  const recoveredCorrupt = await m1.startDetached({ inProcess: true });
  assert.equal(recoveredCorrupt.running, true);
  await m1.stop();
});

test("token enforces 0o600 permissions, never leaks to logs/state, and rejects invalid token, query token, and DNS rebinding", async (t) => {
  const stateDir = makeTempStateDir(t, "equaxis-hub-sec-");
  const manager = createHubDaemonManager({ stateDir, port: 0 });
  t.after(async () => {
    await manager.stop().catch(() => {});
  });

  const started = await manager.startDetached({ inProcess: true });
  const token = fs.readFileSync(manager.files.tokenFile, "utf8").trim();
  assert.match(token, /^[0-9a-f]{64}$/);

  if (process.platform !== "win32") {
    assert.equal(fs.statSync(manager.files.tokenFile).mode & 0o777, 0o600, "POSIX 下 hub.token 必须严格为 0o600");
  } else {
    assert.equal(fs.statSync(manager.files.tokenFile).mode & 0o600, 0o600, "Windows 下 hub.token 应保持属主可读写");
  }

  // 验证即使刻意传入敏感凭据与 token，日志与状态文件也不会泄露明文
  manager.appendLog("info", "probe_check", {
    note: `leak test ${token} and sk-ant-secretkey1234567890`
  });
  await manager.detach("sec-client", [
    { sessionId: "s-sec", pendingState: { token, note: "bearer Bearer secretTokenValue12345" } }
  ]);
  const logRaw = fs.readFileSync(manager.files.logFile, "utf8");
  const stateRaw = fs.readFileSync(manager.files.stateFile, "utf8");
  assert.equal(logRaw.includes(token), false, "hub.log 严禁包含原始 token");
  assert.equal(logRaw.includes("sk-ant-secretkey1234567890"), false);
  assert.equal(stateRaw.includes(token), false, "hub.state.json 严禁包含原始 token");

  // 1. /healthz 公开只读探针：无需 Token，且不返回敏感字段
  const healthRes = await rawHttpRequest({
    port: started.port,
    reqPath: "/healthz",
    headers: { Host: `127.0.0.1:${started.port}` }
  });
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.json.ok, true);
  assert.equal(healthRes.json.status, "running");
  assert.equal(healthRes.json.detachedSessionCount, 1);
  assert.equal("detachedSessions" in healthRes.json, false);
  assert.equal("activeClients" in healthRes.json, false);
  assert.equal(healthRes.text.includes(token), false);

  // 2. /status、/attach、/detach 缺失或错误 Token 返回 401
  for (const [method, reqPath] of [
    ["GET", "/status"],
    ["POST", "/attach"],
    ["POST", "/detach"]
  ]) {
    const missingRes = await rawHttpRequest({
      port: started.port,
      method,
      reqPath,
      headers: {
        Host: `127.0.0.1:${started.port}`,
        ...(method === "POST" ? { "Content-Type": "application/json" } : {})
      },
      body: method === "POST" ? "{}" : undefined
    });
    assert.equal(missingRes.status, 401, `${method} ${reqPath} missing token must return 401`);

    const wrongRes = await rawHttpRequest({
      port: started.port,
      method,
      reqPath,
      headers: {
        Host: `127.0.0.1:${started.port}`,
        "X-Equaxis-Token": "0".repeat(64),
        ...(method === "POST" ? { "Content-Type": "application/json" } : {})
      },
      body: method === "POST" ? "{}" : undefined
    });
    assert.equal(wrongRes.status, 401, `${method} ${reqPath} wrong token must return 401`);
  }

  // 3. 禁止通过 URL Query 传输 Token
  const queryTokenRes = await rawHttpRequest({
    port: started.port,
    reqPath: `/status?token=${token}`,
    headers: {
      Host: `127.0.0.1:${started.port}`,
      "X-Equaxis-Token": token
    }
  });
  assert.equal(queryTokenRes.status, 400);

  // 4. 防 DNS Rebinding 与跨站 Origin / 非 JSON 拦截
  const evilHostHealth = await rawHttpRequest({
    port: started.port,
    reqPath: "/healthz",
    headers: { Host: `evil.example:${started.port}` }
  });
  assert.equal(evilHostHealth.status, 403);

  const evilHostStatus = await rawHttpRequest({
    port: started.port,
    reqPath: "/status",
    headers: {
      Host: `127.0.0.1.attacker.local:${started.port}`,
      "X-Equaxis-Token": token
    }
  });
  assert.equal(evilHostStatus.status, 403);

  const crossOriginRes = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/attach",
    headers: {
      Host: `localhost:${started.port}`,
      Origin: "https://evil.example",
      "Content-Type": "application/json",
      "X-Equaxis-Token": token
    },
    body: "{}"
  });
  assert.equal(crossOriginRes.status, 403);

  const wrongCtRes = await rawHttpRequest({
    port: started.port,
    method: "POST",
    reqPath: "/attach",
    headers: {
      Host: `127.0.0.1:${started.port}`,
      "Content-Type": "text/plain",
      "X-Equaxis-Token": token
    },
    body: "{}"
  });
  assert.equal(wrongCtRes.status, 415);

  // 5. 正确 Token + loopback Host 放行
  const okStatus = await rawHttpRequest({
    port: started.port,
    reqPath: "/status",
    headers: {
      Host: `127.0.0.1:${started.port}`,
      "X-Equaxis-Token": token
    }
  });
  assert.equal(okStatus.status, 200);
  assert.equal(okStatus.json.ok, true);
  assert.equal(okStatus.json.detachedSessions.length, 1);

  await manager.stop();
});

test("rotateLog archives oversized hub.log, supports in-place tail truncation, and caps single-line log length", (t) => {
  const stateDir = makeTempStateDir(t, "equaxis-hub-log-");
  const manager = createHubDaemonManager({
    stateDir,
    maxLogBytes: 160,
    maxLogFiles: 2
  });

  // 1. 超过字节上限时自动轮转到 hub.log.1 并重置活跃日志尺寸
  for (let i = 0; i < 12; i += 1) {
    manager.appendLog("info", `event_line_${i}`, { index: i, payload: "abcdefghij" });
  }
  const activeBytes = fs.statSync(manager.files.logFile).size;
  assert.ok(activeBytes <= 160, `active log size ${activeBytes} must be <= 160`);
  assert.equal(fs.existsSync(`${manager.files.logFile}.1`), true);
  assert.equal(fs.existsSync(`${manager.files.logFile}.3`), false, "archives must respect maxLogFiles");

  // 2. 单条超长日志也会被截断到 maxLogBytes 以内
  manager.appendLog("warn", "oversized_event", { blob: "x".repeat(500) });
  const afterOversized = fs.statSync(manager.files.logFile).size;
  assert.ok(afterOversized <= 160, `oversized entry must stay <= 160 bytes (got ${afterOversized})`);

  // 3. maxFiles=0 原地尾部截断模式
  fs.writeFileSync(
    manager.files.logFile,
    "line-1-old-content\nline-2-old-content\nline-3-recent\nline-4-newest\n",
    "utf8"
  );
  const res = manager.rotateLog({ maxBytes: 40, maxFiles: 0 });
  assert.equal(res.rotated, true);
  assert.ok(res.currentBytes <= 40);
  const truncatedText = fs.readFileSync(manager.files.logFile, "utf8");
  assert.ok(truncatedText.includes("line-4-newest"));
  assert.equal(truncatedText.includes("line-1-old-content"), false);
});

test("CLI scripts/hub-daemon.mjs parses arguments and executes full detached lifecycle", (t) => {
  const stateDir = makeTempStateDir(t, "equaxis-hub-cli-");
  t.after(() => {
    try {
      runCliJson(["stop", "--state-dir", stateDir]);
    } catch {
      // ignore if already stopped
    }
  });

  const parsed = parseHubDaemonCliArgs([
    "detach",
    "--state-dir",
    stateDir,
    "--port",
    "30199",
    "--client-id",
    "cli-1",
    "--session",
    "s1,s2",
    "--json"
  ]);
  assert.equal(parsed.command, "detach");
  assert.equal(parsed.flags.stateDir, path.resolve(stateDir));
  assert.equal(parsed.flags.port, 30199);
  assert.equal(parsed.flags.json, true);
  assert.deepEqual(parsed.sessions, ["s1", "s2"]);

  assert.throws(() => parseHubDaemonCliArgs(["start", "--port", "99999"]), /Invalid --port/i);
  assert.throws(() => parseHubDaemonCliArgs(["status", "--unknown-flag"]), /Unknown option/i);

  const started = runCliJson(["start", "--state-dir", stateDir, "--port", "0"]);
  assert.equal(started.running, true);
  assert.ok(started.pid > 0 && started.port > 0);

  const st = runCliJson(["status", "--state-dir", stateDir]);
  assert.equal(st.running, true);
  assert.equal(st.pid, started.pid);

  const attached = runCliJson(["attach", "--state-dir", stateDir, "--client-id", "cli-a", "--label", "CLI"]);
  assert.equal(attached.ok, true);
  assert.equal(attached.activeClients[0].clientId, "cli-a");

  const detached = runCliJson([
    "detach",
    "--state-dir",
    stateDir,
    "--client-id",
    "cli-a",
    "--sessions",
    JSON.stringify([{ sessionId: "cli-sess-1", status: "paused", pendingState: { step: 2 } }])
  ]);
  assert.equal(detached.ok, true);
  assert.equal(detached.detachedSessions.length, 1);

  const stopped = runCliJson(["stop", "--state-dir", stateDir]);
  assert.equal(stopped.ok, true);
  assert.equal(stopped.stopped, true);
  assert.equal(isPidAlive(started.pid), false);
});

test("static security gate validates deploy/Dockerfile.hub, docker-compose.yml, and equaxis-hub.service", () => {
  const dockerfile = fs.readFileSync(path.join(repoRoot, "deploy", "Dockerfile.hub"), "utf8");
  const compose = fs.readFileSync(path.join(repoRoot, "deploy", "docker-compose.yml"), "utf8");
  const service = fs.readFileSync(path.join(repoRoot, "deploy", "equaxis-hub.service"), "utf8");
  const doc = fs.readFileSync(path.join(repoRoot, "docs", "SELF_HOSTED_HUB.md"), "utf8");

  // 1. Dockerfile.hub 安全基线
  assert.match(dockerfile, /^FROM\s+node:24-(?:alpine|slim|bookworm-slim)\b/m);
  assert.match(dockerfile, /\badduser\b.*\bequaxis\b/);
  assert.match(dockerfile, /^USER\s+equaxis\b/m);
  assert.match(dockerfile, /^HEALTHCHECK\b.*\/healthz/ms);
  assert.equal(/(?:password|secret|api[_-]?key|hub[_-]?token)\s*[:=]\s*['"]?[A-Za-z0-9_-]{8,}/i.test(dockerfile), false);

  // 2. docker-compose.yml 安全基线：仅映射 127.0.0.1，只读根文件系统，tmpfs，no-new-privileges，持久化卷，无硬编码密钥
  assert.match(compose, /127\.0\.0\.1:\$\{EQUAXIS_HUB_PORT:-30142\}:30142/);
  assert.equal(/(?:^|\s)["']?(?:0\.0\.0\.0:)?30142:30142["']?/m.test(compose), false, "严禁暴露非 127.0.0.1 宿主端口");
  assert.match(compose, /^\s*read_only:\s*true\b/m);
  assert.match(compose, /^\s*tmpfs:\s*$/m);
  assert.match(compose, /no-new-privileges:true/);
  assert.match(compose, /equaxis-hub-data:\/var\/lib\/equaxis\/hub/);
  assert.equal(/(?:password|secret|api[_-]?key|hub[_-]?token)\s*[:=]\s*['"]?[A-Za-z0-9_-]{8,}/i.test(compose), false);

  // 3. equaxis-hub.service 安全基线
  assert.match(service, /^Restart=on-failure\b/m);
  assert.match(service, /^NoNewPrivileges=true\b/m);
  assert.match(service, /^ProtectSystem=strict\b/m);
  assert.match(service, /^User=equaxis\b/m);
  assert.match(service, /^ExecStart=.*scripts\/hub-daemon\.mjs\s+start\s+--foreground\b/m);
  assert.equal(/(?:password|secret|api[_-]?key|hub[_-]?token)\s*[:=]\s*['"]?[A-Za-z0-9_-]{8,}/i.test(service), false);

  // 4. 文档存在且覆盖核心主题
  assert.match(doc, /Detach\s*\/\s*Reattach/);
  assert.match(doc, /127\.0\.0\.1/);
  assert.match(doc, /X-Equaxis-Token/);
});
