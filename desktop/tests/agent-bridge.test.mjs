import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { desktopRoot, loadMainModule, repoRoot } from "./load-main.mjs";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";
import { trustWorkspace } from "../../src/workspace-trust.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-agent-bridge-suite-");
});
test.after(async () => {
  await suiteHome?.restore();
});

const { AgentBridge, mapSessionMessagesToChat, sanitizePromptImages } = await loadMainModule("agent-bridge");
const { writeConnectorPolicies } = await loadMainModule("desktop-extras");
const { EquaxisServices } = await loadMainModule("equaxis-services");
const { NativeClient } = await loadMainModule("native-client");

test("mapSessionMessagesToChat reconstructs user, assistant, thinking, tool cards, and summaries", () => {
  const mapped = mapSessionMessagesToChat([
    {
      role: "user",
      content: [{ type: "text", text: "Inspect policy.mjs" }],
      timestamp: 1000
    },
    {
      role: "assistant",
      provider: "deepseek",
      model: "deepseek-chat",
      content: [
        { type: "thinking", thinking: "Checking policy rules" },
        { type: "toolCall", id: "call-1", name: "read", arguments: { path: "src/policy.mjs" } },
        { type: "text", text: "Done inspecting." }
      ],
      timestamp: 2000
    },
    {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "read",
      content: [{ type: "text", text: "export const RISK = ..." }],
      isError: false,
      timestamp: 2100
    },
    {
      role: "compactionSummary",
      summary: "Summarized earlier turns",
      tokensBefore: 12000,
      timestamp: 3000
    }
  ]);

  assert.equal(mapped.length, 3);
  assert.equal(mapped[0].role, "user");
  assert.equal(mapped[0].text, "Inspect policy.mjs");
  assert.equal(mapped[1].role, "assistant");
  assert.equal(mapped[1].thinking, "Checking policy rules");
  assert.equal(mapped[1].modelLabel, "deepseek/deepseek-chat");
  assert.equal(mapped[1].tools?.length, 1);
  assert.equal(mapped[1].tools?.[0].status, "done");
  assert.match(mapped[1].tools?.[0].output ?? "", /RISK/);
  assert.equal(mapped[2].role, "system");
  assert.match(mapped[2].text, /12000 tokens/);
});

test("EquaxisServices loads Harness snapshot, NativeMemoryCore stats/graph/entity, and ApprovalQueue", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-services-test-"));
  t.after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const services = new EquaxisServices({ repoRoot });
  const versions = services.getVersions();
  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const expectedPiVersion = rootPkg.dependencies?.["@earendil-works/pi-coding-agent"];
  assert.ok(expectedPiVersion);
  assert.ok(versions.equaxisVersion.length > 0);
  assert.equal(versions.piVersion, expectedPiVersion);

  // Harness snapshot against repoRoot
  const harness = await services.harnessSnapshot(repoRoot);
  assert.equal(typeof harness.policyRuleVersion, "string");
  assert.ok(harness.doctor.checks.length > 0);
  assert.ok(harness.runtime.activeExtensions > 0);

  // 配置临时仓 storage: "workspace"，隔离写入并端到端测试 FileMemoryPort（stats / search / wiki-graph / entity）
  fs.mkdirSync(path.join(tempDir, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(tempDir, ".pi", "equaxis.json"),
    JSON.stringify({ schemaVersion: 1, memory: { storage: "workspace" } }),
    "utf8"
  );

  const { createFileMemoryPort, createNullMemoryPort } = await import(
    pathToFileURL(path.join(repoRoot, "packages", "memory", "index.mjs")).href
  );
  const memRoot = path.join(tempDir, ".equaxis", "memory");
  const nullPort = createNullMemoryPort({ rootDir: memRoot });
  assert.equal(nullPort.backend, "unconfigured");

  const filePort = createFileMemoryPort({ cwd: tempDir, storage: "workspace" });
  await filePort.remember({
    path: "wiki/electron-main.md",
    name: "electron-main",
    type: "project",
    description: "Desktop Electron main process bridge",
    content: "Connects [[rust-native-bridge]] via JSON-RPC over stdio."
  });
  await filePort.remember({
    path: "wiki/rust-native-bridge.md",
    name: "rust-native-bridge",
    type: "project",
    description: "Rust native bridge for fs/git/pty",
    content: "Handles fast file tree scans and diff queries."
  });

  const stats = await services.memoryStats(tempDir);
  assert.equal(stats.ok, true);
  assert.equal(stats.backend, "file");
  assert.equal(stats.totalMemories, 2);
  assert.equal(stats.totalEntities, 2);
  assert.equal(stats.totalFacts, 1);

  const searchItems = await services.memorySearch(tempDir, "Rust native bridge", 5);
  assert.ok(searchItems.length >= 1);
  assert.equal(searchItems[0].id, "wiki/rust-native-bridge.md");

  const graph = await services.memoryGraph(tempDir, 20);
  assert.equal(graph.ok, true);
  assert.equal(graph.nodes.length, 2);
  assert.equal(graph.edges.length, 1);

  const detail = await services.memoryEntity(tempDir, "electron-main");
  assert.equal(detail.ok, true);
  assert.equal(detail.outgoing.length, 1);
  assert.equal(detail.outgoing[0].object, "rust-native-bridge");

  // ApprovalQueue roundtrip
  const { writeApprovalRequest } = await import(
    pathToFileURL(path.join(repoRoot, "src", "approval-queue.mjs")).href
  );
  writeApprovalRequest(tempDir, ".pi/runtime", {
    requestId: "req-test-1",
    toolName: "bash",
    summary: "git reset --hard",
    reason: "destructive git operation"
  });

  const pendingBefore = await services.approvalsList(tempDir);
  assert.equal(pendingBefore.length, 1);
  assert.equal(pendingBefore[0].id, "req-test-1");

  const resolved = await services.approvalsResolve(tempDir, "req-test-1", "approve");
  assert.equal(resolved.ok, true);

  const pendingAfter = await services.approvalsList(tempDir);
  assert.equal(pendingAfter.length, 0);
});

test("AgentBridge creates sessions, lists models/commands, and blocks bypass without sandbox", async (t) => {
  const { homeDir } = withIsolatedHome(t, "equaxis-model-list-");
  const dir = path.join(homeDir, ".equaxis", "agent");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "models.json"), JSON.stringify({
    providers: { magpie: { models: [{ id: "auto/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" }] } }
  }));
  const nativeClient = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: path.join(os.tmpdir(), "nonexistent-native.exe")
  });
  const services = new EquaxisServices({ repoRoot });
  const bridge = new AgentBridge({ repoRoot, nativeClient, services, piAgentHomeDir: homeDir });

  t.after(async () => {
    await bridge.dispose();
    await nativeClient.dispose();
  });

  // 禁止在非隔离宿主机创建 bypass 会话
  await assert.rejects(
    () =>
      bridge.sessionsCreate({
        cwd: repoRoot,
        permissionMode: "bypass"
      }),
    /forbidden|sandbox/i
  );

  // 创建普通会话并列出
  const created = await bridge.sessionsCreate({
    cwd: repoRoot,
    permissionMode: "plan"
  });
  assert.ok(created.session.id.length > 0);
  assert.equal(created.session.permissionMode, "plan");

  const list = await bridge.sessionsList({ cwd: repoRoot });
  assert.ok(list.some((s) => s.id === created.session.id));

  const readBack = await bridge.sessionsRead({ sessionPath: created.session.path });
  assert.equal(readBack.session.id, created.session.id);

  // agentSend 在非沙箱环境下拒绝 bypass
  await assert.rejects(
    () =>
      bridge.agentSend({
        sessionId: created.session.id,
        cwd: repoRoot,
        message: "hello",
        permissionMode: "bypass"
      }),
    /forbidden|sandbox/i
  );

  // 模型与斜杠命令发现
  const [models, commands] = await Promise.all([
    bridge.modelsList(),
    bridge.commandsList({ cwd: repoRoot })
  ]);
  assert.ok(models.some(m => m.provider === "magpie" && m.id === "auto/deepseek-v4.1-flash"));
  assert.ok(commands.some((c) => c.name === "code-review"));
});

test("scripts/equaxis.mjs strips --no-banner before forwarding args and supports --doctor --json", async () => {
  const { execFileSync } = await import("node:child_process");
  const scriptPath = path.join(repoRoot, "scripts", "equaxis.mjs");
  const scriptSrc = fs.readFileSync(scriptPath, "utf8");
  assert.match(scriptSrc, /arg\s*!==\s*"--no-banner"/);

  const stdout = execFileSync(process.execPath, [scriptPath, "--no-banner", "--doctor", "--json"], {
    cwd: repoRoot,
    env: { ...process.env, NO_COLOR: "1" },
    encoding: "utf8",
    windowsHide: true
  });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.ok, true);
  assert.ok(Array.isArray(parsed.checks) && parsed.checks.length > 0);
});

test("EquaxisServices.harnessSnapshot aggregates persisted telemetry without creating missing directories", async (t) => {
  const obsDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-desktop-obs-"));
  t.after(() => fs.rmSync(obsDir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(obsDir, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(obsDir, ".pi", "equaxis.json"),
    JSON.stringify({
      schemaVersion: 1,
      observability: {
        storage: "workspace",
        otlp: { enabled: true, endpoint: "http://127.0.0.1:4318" }
      }
    }),
    "utf8"
  );
  trustWorkspace(obsDir);

  const services = new EquaxisServices({ repoRoot });
  const telemetryRoot = path.join(obsDir, ".pi", "runtime", "telemetry");

  // 只读快照在无遥测日志时绝不能创建遥测目录
  const emptySnap = await services.harnessSnapshot(obsDir);
  assert.equal(fs.existsSync(telemetryRoot), false);
  assert.equal(emptySnap.runtime.traceCount, 0);
  assert.equal(emptySnap.eval.samples, 0);
  assert.equal(emptySnap.eval.successRate, null);
  assert.equal(emptySnap.observability?.otlpEnabled, true);
  assert.equal(emptySnap.observability?.otlpEndpoint, "http://127.0.0.1:4318");

  const { createRotatingJsonlStore } = await import(
    pathToFileURL(path.join(repoRoot, "packages", "observability", "index.mjs")).href
  );
  const store = createRotatingJsonlStore({ dir: telemetryRoot, fileName: "events.jsonl" });
  store.append({
    timestamp: "2026-12-03T10:00:01.000Z",
    source: "reliability",
    event: "tool_result",
    kind: "tool",
    status: "ok",
    durationMs: 40,
    sessionId: "desk-s1",
    data: { toolCallId: "dc-1", toolName: "read", isError: false, durationMs: 40 }
  });
  store.append({
    timestamp: "2026-12-03T10:00:02.000Z",
    source: "reliability",
    event: "tool_result",
    kind: "tool",
    status: "error",
    durationMs: 100,
    sessionId: "desk-s1",
    data: { toolCallId: "dc-2", toolName: "bash", isError: true, durationMs: 100 }
  });
  store.append({
    timestamp: "2026-12-03T10:00:03.000Z",
    source: "reliability",
    event: "turn_end",
    kind: "llm",
    sessionId: "desk-s1",
    data: {
      costUsd: 0.042,
      sessionUsage: { inputTokens: 300, outputTokens: 120, cacheReadTokens: 150, cacheCreationTokens: 0, totalTokens: 570 }
    }
  });
  store.append({
    timestamp: "2026-12-03T10:00:04.000Z",
    source: "prefix-stability",
    event: "prefix_stability",
    kind: "prefix",
    sessionId: "desk-s1",
    data: { stableRatio: 0.85 }
  });

  const populatedSnap = await services.harnessSnapshot(obsDir);
  assert.equal(populatedSnap.runtime.traceCount, 4);
  assert.equal(populatedSnap.runtime.costUsd, 0.042);
  assert.equal(populatedSnap.eval.samples, 2);
  assert.equal(populatedSnap.eval.successRate, 0.5);
  assert.equal(populatedSnap.eval.avgLatencyMs, 70);
  assert.equal(populatedSnap.observability?.p95ToolLatencyMs, 100);
  assert.equal(populatedSnap.observability?.prefixAvgRatio, 0.85);
  assert.equal(populatedSnap.observability?.usage?.totalTokens, 570);
});

test("AgentBridge blocks unauthorized session paths and aligns commandsList & harness extensions with runtime profiles", async (t) => {
  const { homeDir } = withIsolatedHome(t, "equaxis-ab-security-home-");
  const prevEqxHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = homeDir;
  t.after(() => {
    if (prevEqxHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevEqxHome;
  });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-ab-security-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  trustWorkspace(tempDir);

  const outsideJsonl = path.join(tempDir, "stray-secret.jsonl");
  fs.writeFileSync(outsideJsonl, JSON.stringify({ type: "session", id: "stray", cwd: tempDir }) + "\n", "utf8");

  const nativeClient = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: path.join(os.tmpdir(), "nonexistent-native.exe")
  });
  const services = new EquaxisServices({ repoRoot });
  const bridge = new AgentBridge({ repoRoot, nativeClient, services });

  t.after(async () => {
    await bridge.dispose();
    await nativeClient.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  await assert.rejects(
    () => bridge.sessionsRead({ sessionPath: outsideJsonl }),
    /Refusing to read session outside authorized Equaxis storage/i
  );

  // 验证 runtime profile（raw / minimal / full + extra enabled）过滤一致
  const piDir = path.join(tempDir, ".pi");
  fs.mkdirSync(piDir, { recursive: true });
  const cfgPath = path.join(piDir, "equaxis.json");

  fs.writeFileSync(cfgPath, JSON.stringify({ schemaVersion: 1, runtime: { profile: "raw" } }), "utf8");
  const rawSnap = await services.harnessSnapshot(tempDir);
  assert.equal(rawSnap.runtime.activeExtensions, 0);

  fs.writeFileSync(cfgPath, JSON.stringify({ schemaVersion: 1, runtime: { profile: "minimal" } }), "utf8");
  const minimalSnap = await services.harnessSnapshot(tempDir);
  assert.ok(minimalSnap.runtime.activeExtensions >= 2);

  const minimalCommands = await bridge.commandsList({ cwd: tempDir });
  assert.equal(minimalCommands.some((c) => c.name === "equaxis-wiki"), false);

  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      schemaVersion: 1,
      runtime: { profile: "full" },
      extensions: { enabled: ["harness-panel"], disabled: [] }
    }),
    "utf8"
  );
  const fullCommands = await bridge.commandsList({ cwd: tempDir });
  assert.equal(fullCommands.some((c) => c.name === "equaxis-wiki"), true);
});

test("AgentBridge validates sshHost, injects executionEnv & connectorPolicies, and restarts runtime when changed", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-ab-ssh-policy-"));
  const policiesFile = path.join(tempDir, "connector-policies.json");
  const mockCliPath = path.join(tempDir, "mock-pi-rpc.mjs");
  const spawnLogPath = path.join(tempDir, "spawn-log.jsonl");

  writeConnectorPolicies({ "web-crawler": "ask" }, policiesFile);

  fs.writeFileSync(
    mockCliPath,
    `
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const logFile = path.join(process.cwd(), "spawn-log.jsonl");
fs.appendFileSync(
  logFile,
  JSON.stringify({
    pid: process.pid,
    execEnv: process.env.EQUAXIS_DESKTOP_EXECUTION_ENV ?? null,
    sshHost: process.env.EQUAXIS_DESKTOP_SSH_HOST ?? null,
    policies: process.env.EQUAXIS_DESKTOP_CONNECTOR_POLICIES ?? null
  }) + "\\n",
  "utf8"
);

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} }) + "\\n");
  }
});
    `.trim(),
    "utf8"
  );

  const nativeClient = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: path.join(os.tmpdir(), "nonexistent-native.exe")
  });
  const services = new EquaxisServices({ repoRoot });
  const bridge = new AgentBridge({
    repoRoot,
    nativeClient,
    services,
    connectorPoliciesFile: policiesFile,
    cliPath: mockCliPath
  });

  t.after(async () => {
    await bridge.dispose();
    await nativeClient.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const created = await bridge.sessionsCreate({ cwd: tempDir, permissionMode: "default" });

  // 拒绝带选项注入或非法字符的 sshHost
  await assert.rejects(
    () =>
      bridge.agentSend({
        sessionId: created.session.id,
        cwd: tempDir,
        sessionFile: created.session.path,
        message: "probe injection",
        permissionMode: "default",
        executionEnv: "ssh",
        sshHost: "-oProxyCommand=calc.exe"
      }),
    /Unsafe sshHost|Invalid sshHost/i
  );

  // 1. 以 ssh + gpu-box 启动子进程，验证 env 注入
  await bridge.agentSend({
    sessionId: created.session.id,
    cwd: tempDir,
    sessionFile: created.session.path,
    message: "first ssh run",
    permissionMode: "default",
    executionEnv: "ssh",
    sshHost: "gpu-box"
  });

  // 2. 更新 ConnectorPolicy 后再次发送，验证自动热重启并注入最新策略
  writeConnectorPolicies({ "web-crawler": "block" }, policiesFile);
  await bridge.agentSend({
    sessionId: created.session.id,
    cwd: tempDir,
    sessionFile: created.session.path,
    message: "policy changed",
    permissionMode: "default",
    executionEnv: "ssh",
    sshHost: "gpu-box"
  });

  // 3. 切换 executionEnv 为 cloud，验证重启并清除 EQUAXIS_DESKTOP_SSH_HOST
  await bridge.agentSend({
    sessionId: created.session.id,
    cwd: tempDir,
    sessionFile: created.session.path,
    message: "cloud run",
    permissionMode: "default",
    executionEnv: "cloud"
  });

  const spawns = fs
    .readFileSync(spawnLogPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  assert.equal(spawns.length, 3);
  assert.notEqual(spawns[0].pid, spawns[1].pid);
  assert.notEqual(spawns[1].pid, spawns[2].pid);

  assert.equal(spawns[0].execEnv, "ssh");
  assert.equal(spawns[0].sshHost, "gpu-box");
  assert.deepEqual(JSON.parse(spawns[0].policies), { "web-crawler": "ask" });

  assert.equal(spawns[1].execEnv, "ssh");
  assert.deepEqual(JSON.parse(spawns[1].policies), { "web-crawler": "block" });

  assert.equal(spawns[2].execEnv, "cloud");
  assert.ok(!spawns[2].sshHost);
});

test("EquaxisServices.companionOverview skips missing store without disk writes and companionSubmitTask enqueues tasks", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-companion-svc-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const services = new EquaxisServices({ repoRoot });
  const emptyOverview = await services.companionOverview(tempDir);
  assert.equal(emptyOverview.available, false);
  assert.deepEqual(emptyOverview.teammates, []);
  assert.equal(fs.existsSync(path.join(tempDir, ".pi", "companion")), false);

  const { CompanionStore } = await import(
    pathToFileURL(path.join(repoRoot, "src", "companion-store.mjs")).href
  );
  const store = CompanionStore.open(path.join(tempDir, ".pi", "companion"));
  store.createTeammate({ name: "reviewer", persona: "Security auditor" });

  const submitRes = await services.companionSubmitTask(tempDir, {
    teammate: "reviewer",
    instruction: "Verify approval bridge E2E",
    priority: 2
  });
  assert.equal(submitRes.ok, true);
  assert.equal(submitRes.task.teammateName, "reviewer");
  assert.equal(submitRes.overview.available, true);
  assert.equal(submitRes.overview.tasks.length, 1);
  assert.equal(submitRes.overview.tasks[0].instruction, "Verify approval bridge E2E");

  await assert.rejects(
    () =>
      services.companionSubmitTask(tempDir, {
        teammate: "missing-teammate",
        instruction: "Nope"
      }),
    /not found/i
  );
});

test("AgentBridge.agentSend forwards sanitized images to rpc.prompt and filters invalid MIME types", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-ab-images-"));
  const policiesFile = path.join(tempDir, "connector-policies.json");
  const mockCliPath = path.join(tempDir, "mock-pi-rpc.mjs");
  const promptLogPath = path.join(tempDir, "prompt-log.jsonl");

  writeConnectorPolicies({}, policiesFile);

  fs.writeFileSync(
    mockCliPath,
    `
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const logFile = path.join(process.cwd(), "prompt-log.jsonl");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    fs.appendFileSync(
      logFile,
      JSON.stringify({ message: cmd.message, images: cmd.images ?? null }) + "\\n",
      "utf8"
    );
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} }) + "\\n");
  }
});
    `.trim(),
    "utf8"
  );

  const nativeClient = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: path.join(os.tmpdir(), "nonexistent-native.exe")
  });
  const services = new EquaxisServices({ repoRoot });
  const bridge = new AgentBridge({
    repoRoot,
    nativeClient,
    services,
    connectorPoliciesFile: policiesFile,
    cliPath: mockCliPath
  });

  t.after(async () => {
    await bridge.dispose();
    await nativeClient.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const created = await bridge.sessionsCreate({ cwd: tempDir, permissionMode: "default" });

  await bridge.agentSend({
    sessionId: created.session.id,
    cwd: tempDir,
    sessionFile: created.session.path,
    message: "describe this screenshot",
    permissionMode: "default",
    images: [
      { type: "image", data: "aGVsbG8=", mimeType: "image/png", name: "ok.png" },
      { type: "image", data: "PHN2Zz4=", mimeType: "image/svg+xml", name: "bad.svg" },
      { type: "image", data: "not!base64", mimeType: "image/jpeg", name: "corrupt.jpg" }
    ]
  });

  const entries = fs
    .readFileSync(promptLogPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0].images, [
    { type: "image", data: "aGVsbG8=", mimeType: "image/png" }
  ]);
});

test("AgentBridge resolves session permissionMode from explicit session > project > global > default", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-ab-perm-"));
  const projGlobal = path.join(tempDir, "proj-global");
  const projOverride = path.join(tempDir, "proj-override");
  const projBypass = path.join(tempDir, "proj-bypass");
  fs.mkdirSync(path.join(projGlobal, ".pi"), { recursive: true });
  fs.mkdirSync(path.join(projOverride, ".pi"), { recursive: true });
  fs.mkdirSync(path.join(projBypass, ".pi"), { recursive: true });

  const settingsFile = path.join(tempDir, "desktop-settings.json");
  fs.writeFileSync(
    settingsFile,
    JSON.stringify({ version: 1, code: { defaultPermissionMode: "auto" } }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(projOverride, ".pi", "equaxis.json"),
    JSON.stringify({ desktop: { defaultPermissionMode: "acceptEdits" } }),
    "utf8"
  );
  // 非沙箱环境下项目配置的 bypass 应被安全忽略并回退到全局 auto
  fs.writeFileSync(
    path.join(projBypass, ".pi", "equaxis.json"),
    JSON.stringify({ desktop: { defaultPermissionMode: "bypass" } }),
    "utf8"
  );
  trustWorkspace(projOverride);
  trustWorkspace(projBypass);

  const nativeClient = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: path.join(os.tmpdir(), "nonexistent-native.exe")
  });
  const services = new EquaxisServices({ repoRoot });
  const bridge = new AgentBridge({ repoRoot, nativeClient, services, settingsFile });

  t.after(async () => {
    await bridge.dispose();
    await nativeClient.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  assert.equal(bridge.getSessionPermissionMode("unseen-1", projGlobal), "auto");
  assert.equal(bridge.getSessionPermissionMode("unseen-2", projOverride), "acceptEdits");
  assert.equal(bridge.getSessionPermissionMode("unseen-3", projBypass), "auto");

  // sessionsCreate 不传 permissionMode 时应继承全局/项目默认
  const createdGlobal = await bridge.sessionsCreate({ cwd: projGlobal });
  const createdProj = await bridge.sessionsCreate({ cwd: projOverride });
  assert.equal(createdGlobal.session.permissionMode, "auto");
  assert.equal(createdProj.session.permissionMode, "acceptEdits");

  // 显式为单会话设置 plan 后应优先于项目与全局默认
  await bridge.setPermissionMode({ sessionId: createdProj.session.id, cwd: projOverride, mode: "plan" });
  assert.equal(bridge.getSessionPermissionMode(createdProj.session.id, projOverride), "plan");
  assert.equal(bridge.getSessionPermissionMode("other-session", projOverride), "acceptEdits");
});

test("sanitizePromptImages accepts images up to 20 MB base64 and rejects payloads exceeding 28M chars", () => {
  const fourMillionChars = "AAAA".repeat(1_000_000);
  const oversizedChars = "AAAA".repeat(7_000_001);

  const sanitized = sanitizePromptImages([
    { type: "image", data: fourMillionChars, mimeType: "image/png", name: "large-ok.png" },
    { type: "image", data: oversizedChars, mimeType: "image/png", name: "too-big.png" }
  ]);

  assert.equal(sanitized.length, 1);
  assert.equal(sanitized[0].data.length, fourMillionChars.length);
  assert.equal(sanitized[0].mimeType, "image/png");
});
