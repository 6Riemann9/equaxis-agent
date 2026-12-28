import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { desktopRoot, loadMainModule, repoRoot } from "./load-main.mjs";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-desktop-extras-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});

const {
  listSessionMeta,
  listSshHosts,
  parseSshConfigContent,
  readConnectorPolicies,
  updateSessionMeta,
  writeConnectorPolicies
} = await loadMainModule("desktop-extras");
const { DesktopRuntime } = await loadMainModule("desktop-runtime");
const { startDesktopBridgeServer } = await loadMainModule("bridge-server");
const { resolveNativeBinaryPath } = await loadMainModule("native-client");

test("parseSshConfigContent and listSshHosts safely parse ~/.ssh/config and filter wildcards", () => {
  // 无文件时返回 []
  assert.deepEqual(
    listSshHosts(path.join(os.tmpdir(), `nonexistent-ssh-config-${Date.now()}`)),
    []
  );

  const sample = `
# Global comment
Host *
  User fallback-user
  Port 2200

Host gpu-box # trailing comment
  HostName 10.20.30.40
  User "ml ops"
  Port 2222

Host prod prod-eu *.internal !bastion
  HostName=prod.example.com
  User deploy

Host web-?
  HostName web-pattern.example.com
  Port 2299

Match host *.corp exec "test -f /tmp/ok"
  User corp-user

Host bastion
  HostName 192.168.1.10
  Port not-a-port
`;

  const parsed = parseSshConfigContent(sample);
  assert.deepEqual(parsed, [
    {
      alias: "gpu-box",
      hostName: "10.20.30.40",
      user: "ml ops",
      port: 2222
    },
    {
      alias: "prod",
      hostName: "prod.example.com",
      user: "deploy"
    },
    {
      alias: "prod-eu",
      hostName: "prod.example.com",
      user: "deploy"
    },
    {
      alias: "bastion",
      hostName: "192.168.1.10"
    }
  ]);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-ssh-test-"));
  try {
    const cfgPath = path.join(tempDir, "config");
    fs.writeFileSync(cfgPath, sample, "utf8");
    assert.deepEqual(listSshHosts(cfgPath), parsed);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("sessionMetaList & sessionMetaUpdate persist Pin/Archive/CustomName/Env/SshHost atomically", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-session-meta-"));
  const stateFile = path.join(tempDir, ".equaxis", "desktop-ui-state.json");

  try {
    // 初始缺失时返回空对象
    assert.deepEqual(listSessionMeta(stateFile), {});

    const afterPin = updateSessionMeta(
      {
        sessionId: "sess-1",
        patch: {
          pinned: true,
          customName: "Refactor Native Engine",
          env: "ssh",
          sshHost: "gpu-box"
        }
      },
      stateFile
    );
    assert.equal(afterPin["sess-1"]?.pinned, true);
    assert.equal(afterPin["sess-1"]?.customName, "Refactor Native Engine");
    assert.equal(afterPin["sess-1"]?.env, "ssh");
    assert.equal(afterPin["sess-1"]?.sshHost, "gpu-box");

    // 增量更新 archived 时保留其他字段
    const afterArchive = updateSessionMeta(
      {
        sessionId: "sess-1",
        patch: {
          archived: true,
          pinned: false
        }
      },
      stateFile
    );
    assert.equal(afterArchive["sess-1"]?.pinned, false);
    assert.equal(afterArchive["sess-1"]?.archived, true);
    assert.equal(afterArchive["sess-1"]?.customName, "Refactor Native Engine");
    assert.equal(afterArchive["sess-1"]?.env, "ssh");
    assert.equal(afterArchive["sess-1"]?.sshHost, "gpu-box");

    // 清空 customName 并验证无遗留 .tmp 文件
    const afterClear = updateSessionMeta(
      {
        sessionId: "sess-1",
        patch: { customName: "   " }
      },
      stateFile
    );
    assert.equal(afterClear["sess-1"]?.customName, undefined);

    // 无效环境值拒绝
    assert.throws(
      () =>
        updateSessionMeta(
          {
            sessionId: "sess-1",
            patch: { env: "invalid-env" }
          },
          stateFile
        ),
      /Invalid execution environment/i
    );

    // 重新读取磁盘确认持久化完整且目录无临时文件残留
    const reloaded = listSessionMeta(stateFile);
    assert.deepEqual(reloaded, afterClear);
    const filesInDir = fs.readdirSync(path.dirname(stateFile));
    assert.deepEqual(filesInDir, ["desktop-ui-state.json"]);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("scheduledList/Upsert/Delete merge Equaxis workspace routines/goals with persistent desktop schedules", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-scheduled-"));
  const workspaceDir = path.join(tempDir, "workspace");
  const schedulesFile = path.join(tempDir, "home", ".equaxis", "desktop-schedules.json");
  fs.mkdirSync(workspaceDir, { recursive: true });

  t.after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: workspaceDir,
    schedulesFile
  });
  t.after(async () => {
    await runtime.dispose();
  });

  // 1. 没有任何任务与配置时优雅返回 []
  assert.deepEqual(await runtime.scheduledList({ cwd: workspaceDir }), []);

  // 2. 注入 Equaxis .pi/runtime/companion/routines.json 与 goal-state.json
  fs.mkdirSync(path.join(workspaceDir, ".pi", "runtime", "companion"), { recursive: true });
  fs.writeFileSync(
    path.join(workspaceDir, ".pi", "runtime", "companion", "routines.json"),
    JSON.stringify({
      routines: [
        {
          id: "routine-nightly",
          teammate: "scout",
          instruction: "Audit open regressions",
          everyMs: 3_600_000,
          enabled: true,
          lastRunAt: "2026-12-01T10:00:00.000Z"
        }
      ]
    }),
    "utf8"
  );

  fs.mkdirSync(path.join(workspaceDir, ".pi", "runtime", "goals"), { recursive: true });
  fs.writeFileSync(
    path.join(workspaceDir, ".pi", "runtime", "goals", "goal-state.json"),
    JSON.stringify({
      schemaVersion: 1,
      activeGoalId: "goal-1",
      goals: {
        "goal-1": {
          id: "goal-1",
          objective: "Keep test suite green overnight",
          nextAction: "Run verify:full and inspect diff",
          updatedAt: "2026-12-01T11:00:00.000Z",
          completedAt: null
        }
      }
    }),
    "utf8"
  );

  const initialList = await runtime.scheduledList({ cwd: workspaceDir });
  assert.equal(initialList.length, 2);
  const routineItem = initialList.find((item) => item.id === "routine-nightly");
  const goalItem = initialList.find((item) => item.id === "goal:goal-1");
  assert.equal(routineItem?.source, "routine");
  assert.equal(routineItem?.schedule, "every 1h");
  assert.equal(goalItem?.source, "goal");
  assert.equal(goalItem?.prompt, "Run verify:full and inspect diff");

  // 3. 新增 desktop 定时任务（空 id 自动生成）
  const afterCreate = await runtime.scheduledUpsert({
    cwd: workspaceDir,
    task: {
      id: "",
      name: "Morning Review",
      schedule: "0 9 * * 1-5",
      prompt: "Summarize git log and run doctor",
      cwd: workspaceDir,
      isolatedWorktree: true,
      enabled: true
    }
  });
  const created = afterCreate.find((item) => item.name === "Morning Review");
  assert.ok(created);
  assert.equal(created.source, "desktop");
  assert.equal(created.isolatedWorktree, true);
  assert.equal(created.schedule, "0 9 * * 1-5");

  // 4. 更新已有的 desktop 定时任务
  const afterUpdate = await runtime.scheduledUpsert({
    cwd: workspaceDir,
    task: {
      id: created.id,
      name: "Morning Review Updated",
      schedule: "0 10 * * 1-5",
      prompt: "Summarize git log and run tests",
      cwd: workspaceDir,
      isolatedWorktree: false,
      enabled: false
    }
  });
  const updated = afterUpdate.find((item) => item.id === created.id);
  assert.equal(updated?.name, "Morning Review Updated");
  assert.equal(updated?.enabled, false);
  assert.equal(updated?.isolatedWorktree, false);

  // 5. 切换 routine 启停而不污染仓库文件
  const afterToggleRoutine = await runtime.scheduledUpsert({
    cwd: workspaceDir,
    task: {
      ...routineItem,
      enabled: false
    }
  });
  assert.equal(
    afterToggleRoutine.find((item) => item.id === "routine-nightly")?.enabled,
    false
  );
  assert.equal(
    afterToggleRoutine.find((item) => item.id === "routine-nightly")?.source,
    "routine"
  );

  // 6. 删除 desktop 任务
  const afterDelete = await runtime.scheduledDelete({
    cwd: workspaceDir,
    id: created.id
  });
  assert.equal(afterDelete.some((item) => item.id === created.id), false);

  // 7. 多工作区 desktop 任务按 cwd 严格隔离
  const otherWorkspace = path.join(tempDir, "other-workspace");
  fs.mkdirSync(otherWorkspace, { recursive: true });
  await runtime.switchWorkspace({ cwd: otherWorkspace });
  await runtime.scheduledUpsert({
    cwd: workspaceDir,
    task: {
      id: "ws-a-only",
      name: "WS A Task",
      schedule: "0 8 * * *",
      prompt: "Check A",
      cwd: workspaceDir,
      isolatedWorktree: false,
      enabled: true
    }
  });
  await runtime.scheduledUpsert({
    cwd: otherWorkspace,
    task: {
      id: "ws-b-only",
      name: "WS B Task",
      schedule: "0 9 * * *",
      prompt: "Check B",
      cwd: otherWorkspace,
      isolatedWorktree: false,
      enabled: true
    }
  });
  const listA = await runtime.scheduledList({ cwd: workspaceDir });
  const listB = await runtime.scheduledList({ cwd: otherWorkspace });
  assert.equal(listA.some((t) => t.id === "ws-a-only"), true);
  assert.equal(listA.some((t) => t.id === "ws-b-only"), false);
  assert.equal(listB.some((t) => t.id === "ws-b-only"), true);
  assert.equal(listB.some((t) => t.id === "ws-a-only"), false);
});

test("bridge-server GET /api/ssh/hosts, /api/scheduled, and /api/rpc new methods work end-to-end", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-bridge-extras-"));
  const workspaceDir = path.join(tempDir, "workspace");
  fs.mkdirSync(workspaceDir, { recursive: true });

  const uiStateFile = path.join(tempDir, "desktop-ui-state.json");
  const schedulesFile = path.join(tempDir, "desktop-schedules.json");
  const sshConfigFile = path.join(tempDir, "ssh_config");
  fs.writeFileSync(
    sshConfigFile,
    "Host dev-vm\n  HostName 127.0.0.2\n  User equaxis\n  Port 2202\n",
    "utf8"
  );

  let observedCliArgs = [];
  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: workspaceDir,
    uiStateFile,
    sshConfigFile,
    schedulesFile,
    sideChatCliRunner: async (_cliPath, opts) => {
      observedCliArgs = opts.args;
      return "Side Chat ephemeral reply: verified without writing main session.";
    }
  });

  const handle = await startDesktopBridgeServer({
    port: 0,
    runtime,
    ownsRuntime: true
  });

  t.after(async () => {
    await handle.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const authHeaders = { "X-Equaxis-Token": handle.authToken };

  // GET /api/ssh/hosts
  const sshRes = await fetch(`${handle.url}/api/ssh/hosts`, { headers: authHeaders });
  assert.equal(sshRes.status, 200);
  const sshHosts = await sshRes.json();
  assert.deepEqual(sshHosts, [
    { alias: "dev-vm", hostName: "127.0.0.2", user: "equaxis", port: 2202 }
  ]);

  // POST /api/rpc sessionMetaUpdate + sessionMetaList
  const metaUpdateRes = await fetch(`${handle.url}/api/rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders },
    body: JSON.stringify({
      method: "sessionMetaUpdate",
      params: { sessionId: "sess-bridge", patch: { pinned: true, env: "ssh", sshHost: "dev-vm" } }
    })
  });
  assert.equal(metaUpdateRes.status, 200);
  const metaUpdateJson = await metaUpdateRes.json();
  assert.equal(metaUpdateJson.ok, true);
  assert.equal(metaUpdateJson.result["sess-bridge"]?.pinned, true);

  // POST /api/rpc scheduledUpsert + GET /api/scheduled
  const schedUpsertRes = await fetch(`${handle.url}/api/rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders },
    body: JSON.stringify({
      method: "scheduledUpsert",
      params: {
        cwd: workspaceDir,
        task: {
          id: "daily-check",
          name: "Daily Check",
          schedule: "0 9 * * *",
          prompt: "Check repo health",
          cwd: workspaceDir,
          isolatedWorktree: false,
          enabled: true
        }
      }
    })
  });
  assert.equal(schedUpsertRes.status, 200);

  const schedGetRes = await fetch(
    `${handle.url}/api/scheduled?cwd=${encodeURIComponent(workspaceDir)}`,
    { headers: authHeaders }
  );
  assert.equal(schedGetRes.status, 200);
  const schedList = await schedGetRes.json();
  assert.equal(schedList.length, 1);
  assert.equal(schedList[0].id, "daily-check");

  // POST /api/rpc sideChatAsk (CLI runner path with --no-session)
  const sideChatRes = await fetch(`${handle.url}/api/rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders },
    body: JSON.stringify({
      method: "sideChatAsk",
      params: {
        cwd: workspaceDir,
        question: "Explain the build pipeline",
        mainContextSummary: "Working on Equaxis Desktop"
      }
    })
  });
  assert.equal(sideChatRes.status, 200);
  const sideChatJson = await sideChatRes.json();
  assert.equal(sideChatJson.ok, true);
  assert.equal(sideChatJson.result.degraded, false);
  assert.match(sideChatJson.result.reply, /ephemeral reply/i);
  assert.ok(observedCliArgs.includes("--no-session"));
  const sysPromptArgIdx = observedCliArgs.indexOf("--system-prompt");
  assert.ok(sysPromptArgIdx !== -1 && sysPromptArgIdx + 1 < observedCliArgs.length);
  const sideChatSysPrompt = observedCliArgs[sysPromptArgIdx + 1];
  assert.match(sideChatSysPrompt, /Equaxis/);
  assert.doesNotMatch(sideChatSysPrompt, /\bpi\b/i);

  // Offline fallback path (does not hang, returns structured read-only reply + degraded reason)
  const prevOffline = process.env.EQUAXIS_SIDECHAT_OFFLINE;
  process.env.EQUAXIS_SIDECHAT_OFFLINE = "1";
  try {
    const offlineRuntime = new DesktopRuntime({
      desktopRoot,
      repoRoot,
      defaultCwd: workspaceDir,
      uiStateFile,
      sshConfigFile,
      schedulesFile
    });
    const offlineReply = await offlineRuntime.sideChatAsk({
      cwd: workspaceDir,
      question: "Check workspace status",
      mainContextSummary: "Implementing desktop extras"
    });
    await offlineRuntime.dispose();
    assert.equal(offlineReply.degraded, true);
    assert.ok(typeof offlineReply.reason === "string" && offlineReply.reason.length > 0);
    assert.match(offlineReply.reply, /Side Chat/);
    assert.match(offlineReply.reply, /Implementing desktop extras/);
    assert.match(offlineReply.reply, /sessions\/\*\.jsonl/);
  } finally {
    if (prevOffline === undefined) delete process.env.EQUAXIS_SIDECHAT_OFFLINE;
    else process.env.EQUAXIS_SIDECHAT_OFFLINE = prevOffline;
  }

  // Real equaxis-native.exe fsWrite through bridge /api/rpc
  const nativeRes = resolveNativeBinaryPath(desktopRoot, undefined, repoRoot);
  if (nativeRes.path) {
    const rpcWriteRes = await fetch(`${handle.url}/api/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders },
      body: JSON.stringify({
        method: "fsWrite",
        params: {
          root: workspaceDir,
          relPath: "src/generated.ts",
          content: "export const ok = true;\n"
        }
      })
    });
    assert.equal(rpcWriteRes.status, 200);
    const rpcWriteJson = await rpcWriteRes.json();
    assert.equal(rpcWriteJson.ok, true);
    assert.equal(rpcWriteJson.result.ok, true);
    assert.equal(rpcWriteJson.result.relPath, "src/generated.ts");

    const rpcEscapeRes = await fetch(`${handle.url}/api/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders },
      body: JSON.stringify({
        method: "fsWrite",
        params: {
          root: workspaceDir,
          relPath: "../outside.ts",
          content: "nope"
        }
      })
    });
    assert.equal(rpcEscapeRes.status, 500);
    const rpcEscapeJson = await rpcEscapeRes.json();
    assert.equal(rpcEscapeJson.ok, false);
  }
});

test("readConnectorPolicies and writeConnectorPolicies validate decisions and persist atomically", (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-conn-policies-"));
  const policiesFile = path.join(tempDir, ".equaxis", "desktop-connector-policies.json");
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  assert.deepEqual(readConnectorPolicies(policiesFile), {});

  const saved = writeConnectorPolicies(
    {
      "web-crawler": "block",
      "mcp-bridge": "ask",
      filesystem: "allow"
    },
    policiesFile
  );
  assert.deepEqual(saved, {
    "web-crawler": "block",
    "mcp-bridge": "ask",
    filesystem: "allow"
  });
  assert.deepEqual(readConnectorPolicies(policiesFile), saved);
  assert.deepEqual(fs.readdirSync(path.dirname(policiesFile)), ["desktop-connector-policies.json"]);

  assert.throws(
    () => writeConnectorPolicies({ "web-crawler": "bypass" }, policiesFile),
    /allow \| ask \| block/i
  );
  assert.throws(
    () => writeConnectorPolicies({ "bad key!": "allow" }, policiesFile),
    /Invalid connector policy key/i
  );
});

test("askSideChat mounts provider.ts, discovers isolated magpie.json, and clamps thinking level", async (t) => {
  const prevPiAgentDir = process.env.PI_CODING_AGENT_DIR;
  delete process.env.PI_CODING_AGENT_DIR;
  t.after(() => {
    if (prevPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiAgentDir;
  });
  const { askSideChat } = await loadMainModule("desktop-extras");
  const { NativeClient } = await loadMainModule("native-client");
  const { EquaxisServices } = await loadMainModule("equaxis-services");

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-sidechat-magpie-"));
  const e2eHome = path.join(tempDir, "home");
  const ws = path.join(tempDir, "ws");
  fs.mkdirSync(path.join(e2eHome, ".equaxis"), { recursive: true });
  fs.mkdirSync(path.join(e2eHome, ".pi", "agent"), { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  fs.writeFileSync(
    path.join(e2eHome, ".equaxis", "magpie.json"),
    JSON.stringify({
      defaultProvider: "magpie",
      defaultModel: "auto/glm-strict",
      baseUrl: "http://127.0.0.1:4555/v1",
      apiKey: "sk-sidechat-magpie",
      api: "openai-completions",
      models: [
        {
          id: "auto/glm-strict",
          name: "GLM Strict",
          reasoning: true,
          thinkingLevelMap: { off: null, minimal: null, low: "low", high: "high" }
        }
      ]
    }),
    "utf8"
  );

  let capturedOptions = null;
  const nativeClient = new NativeClient({ desktopRoot, repoRoot });
  t.after(async () => {
    await nativeClient.dispose();
  });
  const result = await askSideChat(
    { cwd: ws, question: "Explain this diff", mainContextSummary: "Main diff context" },
    {
      repoRoot,
      piAgentHomeDir: e2eHome,
      nativeClient,
      services: new EquaxisServices({ repoRoot }),
      cliRunner: async (_cliPath, opts) => {
        capturedOptions = opts;
        return "Side answer ok";
      }
    }
  );

  assert.equal(result.degraded, false);
  assert.equal(result.reply, "Side answer ok");
  assert.ok(capturedOptions);
  assert.ok(capturedOptions.args.includes("-e"));
  assert.ok(capturedOptions.args.some((a) => String(a).endsWith("provider.ts")));
  assert.ok(capturedOptions.args.includes("--no-approve"));
  const provIdx = capturedOptions.args.indexOf("--provider");
  const modIdx = capturedOptions.args.indexOf("--model");
  const thinkIdx = capturedOptions.args.indexOf("--thinking");
  assert.equal(capturedOptions.args[provIdx + 1], "magpie");
  assert.equal(capturedOptions.args[modIdx + 1], "auto/glm-strict");
  assert.equal(capturedOptions.args[thinkIdx + 1], "low");
  assert.equal(capturedOptions.envOverrides.EQUAXIS_HOME, e2eHome);
  assert.equal(capturedOptions.envOverrides.PI_CODING_AGENT_DIR, path.join(e2eHome, ".equaxis", "agent"));
  assert.ok(capturedOptions.timeoutMs >= 30_000);
});

test("DATA-07: desktop-ui-state / desktop-schedules / projects 注册表在短暂或持续文件锁下绝不静默清空既有记录", async (t) => {
  const { upsertScheduledTask, listScheduledTasks } = await loadMainModule("desktop-extras");
  const { readProjectRegistry, upsertProjectInRegistry } = await loadMainModule("projects-service");
  const { EquaxisServices } = await loadMainModule("equaxis-services");

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-extras-ebusy-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const origReadFileSync = fs.readFileSync;

  // 1) desktop-ui-state.json: 短暂单次 EBUSY 重试成功保留 sess-a；持续 EBUSY 显式抛错不擦除 sess-a
  const uiStateFile = path.join(tempDir, "desktop-ui-state.json");
  updateSessionMeta({ sessionId: "sess-a", patch: { customName: "Alpha", pinned: true } }, uiStateFile);

  let uiTransientHits = 0;
  fs.readFileSync = function patchedUiTransient(target, opts) {
    if (String(target) === uiStateFile && uiTransientHits === 0) {
      uiTransientHits += 1;
      const err = new Error(`EBUSY: locked '${target}'`);
      err.code = "EBUSY";
      throw err;
    }
    return origReadFileSync.call(fs, target, opts);
  };
  try {
    const afterTransient = updateSessionMeta(
      { sessionId: "sess-b", patch: { customName: "Beta" } },
      uiStateFile
    );
    assert.equal(afterTransient["sess-a"]?.customName, "Alpha", "短暂锁后必须保留 sess-a");
    assert.equal(afterTransient["sess-b"]?.customName, "Beta");
  } finally {
    fs.readFileSync = origReadFileSync;
  }

  const uiRawBeforePersistent = fs.readFileSync(uiStateFile, "utf8");
  fs.readFileSync = function patchedUiPersistent(target, opts) {
    if (String(target) === uiStateFile) {
      const err = new Error(`EACCES: locked '${target}'`);
      err.code = "EACCES";
      throw err;
    }
    return origReadFileSync.call(fs, target, opts);
  };
  try {
    assert.throws(
      () => updateSessionMeta({ sessionId: "sess-c", patch: { customName: "Gamma" } }, uiStateFile),
      (err) => err?.code === "EACCES"
    );
  } finally {
    fs.readFileSync = origReadFileSync;
  }
  assert.equal(fs.readFileSync(uiStateFile, "utf8"), uiRawBeforePersistent);

  // 2) desktop-schedules.json: 短暂/持续 EBUSY 下绝不静默清空既有定时任务
  const wsDir = path.join(tempDir, "ws");
  fs.mkdirSync(wsDir, { recursive: true });
  const schedulesFile = path.join(tempDir, "desktop-schedules.json");
  const services = new EquaxisServices({ repoRoot });
  await upsertScheduledTask(
    { cwd: wsDir, task: { id: "sched-keep", name: "Keep Task", schedule: "every 10m", prompt: "ping", cwd: wsDir, isolatedWorktree: false, enabled: true } },
    services,
    schedulesFile
  );
  const schedRawBeforeLock = fs.readFileSync(schedulesFile, "utf8");
  fs.readFileSync = function patchedSchedLock(target, opts) {
    if (String(target) === schedulesFile) {
      const err = new Error(`EBUSY: locked '${target}'`);
      err.code = "EBUSY";
      throw err;
    }
    return origReadFileSync.call(fs, target, opts);
  };
  try {
    await assert.rejects(
      () =>
        upsertScheduledTask(
          { cwd: wsDir, task: { id: "sched-new", name: "New Task", schedule: "every 15m", prompt: "pong", cwd: wsDir, isolatedWorktree: false, enabled: true } },
          services,
          schedulesFile
        ),
      (err) => err?.code === "EBUSY"
    );
  } finally {
    fs.readFileSync = origReadFileSync;
  }
  assert.equal(fs.readFileSync(schedulesFile, "utf8"), schedRawBeforeLock);
  assert.ok((await listScheduledTasks({ cwd: wsDir }, services, schedulesFile)).some((t) => t.id === "sched-keep"));

  // 3) projects.json: 持续 EBUSY 时 upsertProjectInRegistry 必须抛错，绝不擦除已注册项目
  const projA = path.join(tempDir, "proj-a");
  const projB = path.join(tempDir, "proj-b");
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });
  const projectsFile = path.join(tempDir, "projects.json");
  upsertProjectInRegistry({ projectPath: projA, name: "Proj A", projectsFile });
  const projRawBeforeLock = fs.readFileSync(projectsFile, "utf8");
  fs.readFileSync = function patchedProjLock(target, opts) {
    if (String(target) === projectsFile) {
      const err = new Error(`EPERM: locked '${target}'`);
      err.code = "EPERM";
      throw err;
    }
    return origReadFileSync.call(fs, target, opts);
  };
  try {
    assert.throws(
      () => upsertProjectInRegistry({ projectPath: projB, name: "Proj B", projectsFile }),
      (err) => err?.code === "EPERM"
    );
  } finally {
    fs.readFileSync = origReadFileSync;
  }
  assert.equal(fs.readFileSync(projectsFile, "utf8"), projRawBeforeLock);
  assert.equal(readProjectRegistry(projectsFile).length, 1);
});
