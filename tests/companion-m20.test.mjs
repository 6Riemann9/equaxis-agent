import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-companion-m20-home-");
});
after(async () => {
  await suiteHome?.restore();
});
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { writeApprovalRequest } from "../src/approval-queue.mjs";
import { buildCodeIndex, saveCodeIndex, codeIndexPath } from "../src/code-index.mjs";
import { buildTaskPatch, captureBaseline, captureResult, resolveArtifactFile, revertTask } from "../src/companion-artifacts.mjs";
import { createNotifier } from "../src/companion-notify.mjs";
import { COMPANION_PWA_ASSETS } from "../src/companion-pwa.mjs";
import { APP_JS } from "../src/companion-pwa/client.mjs";
import { INDEX_HTML } from "../src/companion-pwa/html.mjs";
import { PWA_STYLES } from "../src/companion-pwa/styles.mjs";
import { SW_JS } from "../src/companion-pwa/sw.mjs";
import { buildTeammatePrompt, createDefaultContextEnricher, parseDirectives, runCompanionWorker } from "../src/companion-runtime.mjs";
import { assertMemoryPort } from "#protocol/memory-port";
import { CompanionStore } from "../src/companion-store.mjs";
import { startCompanionWebhook } from "../src/companion-webhook.mjs";

const ADMIN = ["fixture", "m20", "admin", "credential"].join("-");
const repoRoot = path.resolve(import.meta.dirname, "..");

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "companion-m20-"));
}

function authHeaders(token = ADMIN) {
  return { authorization: `Bearer ${token}` };
}

function write(dir, relPath, content) {
  const target = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf8");
  return target;
}

async function readSseUntil(response, predicate, { timeoutMs = 4000 } = {}) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events = [];
  const comments = [];
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now());
    const result = await Promise.race([
      reader.read(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("SSE read timeout")), remaining))
    ]);
    if (result.done) {
      return { events, comments, closed: true };
    }
    buffer += decoder.decode(result.value, { stream: true });
    const frames = buffer.split("\n\n");
    buffer = frames.pop() ?? "";
    for (const frame of frames) {
      const trimmed = frame.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith(":")) {
        comments.push(trimmed);
      } else {
        let event = "message";
        const dataLines = [];
        for (const line of frame.split("\n")) {
          const clean = line.replace(/\r$/, "");
          if (clean.startsWith("event:")) event = clean.slice(6).trim();
          else if (clean.startsWith("data:")) dataLines.push(clean.slice(5).trimStart());
        }
        const raw = dataLines.join("\n");
        let data = raw;
        try { data = JSON.parse(raw); } catch { /* plain text */ }
        events.push({ event, data });
      }
      if (predicate({ events, comments, closed: false })) {
        await reader.cancel().catch(() => {});
        return { events, comments, closed: false };
      }
    }
  }
  await reader.cancel().catch(() => {});
  throw new Error(`SSE predicate not satisfied within ${timeoutMs}ms (got ${events.map((e) => e.event).join(",")})`);
}

// ---- 1. 安全加固：artifacts 路径防穿越 / UNC / 盘符大小写 / 符号链接逃逸 ----

test("m20 security: resolveArtifactFile blocks UNC, drive paths, traversal, and symlink escape", () => {
  const root = tmpRoot();
  const ws = path.join(root, "ws");
  const outside = path.join(root, "outside");
  write(ws, "ok.md", "safe\n");
  write(outside, "secret.txt", "top-secret\n");

  // 制造工作区内指向工作区外的符号链接 / Windows 目录联接（junction 无需管理员权限）
  const linkDir = path.join(ws, "escape-dir");
  if (process.platform === "win32") {
    fs.symlinkSync(outside, linkDir, "junction");
  } else {
    fs.symlinkSync(outside, linkDir, "dir");
  }

  captureBaseline(root, "t-sec", ws);
  write(ws, "ok.md", "safe v2\n");
  captureResult(root, "t-sec", ws);

  // 伪造包含危险路径的 manifest，验证二次纵深防御
  const manifestFile = path.join(root, "artifacts", "t-sec", "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  manifest.added.push(
    { path: "\\\\evil\\share\\pwn.txt", size: 1, diffable: true },
    { path: "//evil/share/pwn.txt", size: 1, diffable: true },
    { path: "C:\\Windows\\win.ini", size: 1, diffable: true },
    { path: "d:relative.txt", size: 1, diffable: true },
    { path: "..\\outside\\secret.txt", size: 1, diffable: true },
    { path: "escape-dir/secret.txt", size: 1, diffable: true }
  );
  fs.writeFileSync(manifestFile, JSON.stringify(manifest), "utf8");

  assert.equal(resolveArtifactFile({ rootDir: root, taskId: "t-sec", workspace: ws, relPath: "\\\\evil\\share\\pwn.txt" }), null);
  assert.equal(resolveArtifactFile({ rootDir: root, taskId: "t-sec", workspace: ws, relPath: "//evil/share/pwn.txt" }), null);
  assert.equal(resolveArtifactFile({ rootDir: root, taskId: "t-sec", workspace: ws, relPath: "C:\\Windows\\win.ini" }), null);
  assert.equal(resolveArtifactFile({ rootDir: root, taskId: "t-sec", workspace: ws, relPath: "d:relative.txt" }), null);
  assert.equal(resolveArtifactFile({ rootDir: root, taskId: "t-sec", workspace: ws, relPath: "..\\outside\\secret.txt" }), null);
  assert.equal(resolveArtifactFile({ rootDir: root, taskId: "t-sec", workspace: ws, relPath: "escape-dir/secret.txt" }), null);

  // 合法路径即使在 Windows 盘符大小写不同时也能通过校验
  const okPath = resolveArtifactFile({ rootDir: root, taskId: "t-sec", workspace: ws, relPath: "ok.md" });
  assert.equal(okPath, path.join(ws, "ok.md"));

  if (process.platform === "win32") {
    const toggledDrive = ws[0] === ws[0].toLowerCase() ? ws[0].toUpperCase() + ws.slice(1) : ws[0].toLowerCase() + ws.slice(1);
    manifest.workspace = toggledDrive;
    fs.writeFileSync(manifestFile, JSON.stringify(manifest), "utf8");
    assert.ok(resolveArtifactFile({ rootDir: root, taskId: "t-sec", workspace: ws, relPath: "ok.md" }));
  }

  // patch 与 revert 同样拒绝危险路径
  const patchRes = buildTaskPatch({ rootDir: root, taskId: "t-sec", workspace: ws });
  assert.equal(patchRes.ok, true);
  assert.ok(!patchRes.patch.includes("top-secret"), "symlink escape target must never enter patch");
  const revertRes = revertTask({ rootDir: root, taskId: "t-sec", workspace: ws });
  assert.equal(revertRes.ok, true);
  assert.equal(fs.readFileSync(path.join(outside, "secret.txt"), "utf8"), "top-secret\n", "outside file untouched");
});

// ---- 2. SSE 实时事件流 & 安全鉴权 & close() 不阻塞 ----

test("m20 sse: /events streams task, feed, approvals, budget, heartbeat, enforces cap, and closes fast", async () => {
  const root = tmpRoot();
  const storeRoot = path.join(root, "companion");
  const store = CompanionStore.open(storeRoot);
  store.createTeammate({ name: "scout", persona: "researcher" });
  const { mint } = store.issueTeammateCredential("scout");

  const webhook = await startCompanionWebhook({
    store,
    credential: ADMIN,
    port: 0,
    projectRoot: root,
    maxSseClients: 2,
    sseHeartbeatMs: 60,
    ssePollMs: 50
  });
  const base = `http://${webhook.host}:${webhook.port}`;

  try {
    // 鉴权与恒定时间对比：空令牌/错误令牌 401，scoped 令牌 403
    assert.equal((await fetch(`${base}/events`)).status, 401);
    assert.equal((await fetch(`${base}/events`, { headers: authHeaders("wrong-token") })).status, 401);
    assert.equal((await fetch(`${base}/events`, { headers: authHeaders(`${ADMIN}-extra`) })).status, 401);
    assert.equal((await fetch(`${base}/events`, { headers: authHeaders(mint) })).status, 403);

    const ac1 = new AbortController();
    const res1 = await fetch(`${base}/events`, { headers: authHeaders(), signal: ac1.signal });
    assert.equal(res1.status, 200);
    assert.match(res1.headers.get("content-type"), /text\/event-stream/);

    // 连接上限保护（maxSseClients = 2）
    const ac2 = new AbortController();
    const res2 = await fetch(`${base}/events`, { headers: authHeaders(), signal: ac2.signal });
    assert.equal(res2.status, 200);
    const overCap = await fetch(`${base}/events`, { headers: authHeaders() });
    assert.equal(overCap.status, 503);
    ac2.abort();
    await res2.body.cancel().catch(() => {});

    // 触发 task / feed / approvals / budget 变更
    const taskRes = await fetch(`${base}/task/scout`, {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ instruction: "ping sse" })
    });
    assert.equal(taskRes.status, 202);
    store.appendFeed({ at: new Date().toISOString(), kind: "task_completed", teammate: "scout", text: "feed ping" });
    writeApprovalRequest(root, ".pi/runtime", { requestId: "req-sse-1", toolName: "bash", reason: "test", summary: "echo 1" });
    const budgetRes = await fetch(`${base}/budget`, {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ teamBudgetUsd: 3.5 })
    });
    assert.equal(budgetRes.status, 200);

    const stream = await readSseUntil(
      res1,
      ({ events, comments }) => {
        const names = new Set(events.map((e) => e.event));
        return names.has("connected")
          && names.has("task")
          && names.has("feed")
          && names.has("approvals")
          && names.has("budget")
          && comments.includes(": ping");
      },
      { timeoutMs: 3000 }
    );
    assert.ok(stream.comments.includes(": ping"));
    assert.ok(stream.events.some((e) => e.event === "task" && e.data.instruction === "ping sse"));
    assert.ok(stream.events.some((e) => e.event === "budget" && e.data.teamBudgetUsd === 3.5));
    ac1.abort();

    // 再保持一个活跃 SSE 连接测试 webhook.close() 绝不阻塞超时
    const res3 = await fetch(`${base}/events`, { headers: authHeaders() });
    assert.equal(res3.status, 200);
    const t0 = Date.now();
    await webhook.close();
    assert.ok(Date.now() - t0 < 1500, "close() must destroy active SSE connections immediately");
    await res3.body.cancel().catch(() => {});
  } finally {
    await webhook.close().catch(() => {});
  }
});

test("m20 sse: /progress/<taskId>/stream pushes live state and closes on event: done", async () => {
  const root = tmpRoot();
  const store = CompanionStore.open(path.join(root, "companion"));
  store.createTeammate({ name: "scout" });
  const task = store.enqueue("scout", "stream progress");
  store.next(); // running

  const logFile = store.taskLogFile(task.id);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, [
    JSON.stringify({ type: "message_start", message: { role: "assistant" } }),
    JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "analyzing" } }),
    JSON.stringify({ type: "tool_execution_start", toolName: "read", args: { path: "a.js" } }),
    JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "working..." } })
  ].join("\n") + "\n", "utf8");

  const webhook = await startCompanionWebhook({ store, credential: ADMIN, port: 0, projectRoot: root, ssePollMs: 50 });
  const base = `http://${webhook.host}:${webhook.port}`;
  try {
    assert.equal((await fetch(`${base}/progress/${task.id}/stream`)).status, 401);
    assert.equal((await fetch(`${base}/progress/00000000-0000-0000-0000-000000000000/stream`, { headers: authHeaders() })).status, 404);

    const res = await fetch(`${base}/progress/${task.id}/stream`, { headers: authHeaders() });
    assert.equal(res.status, 200);

    setTimeout(() => {
      fs.appendFileSync(logFile, JSON.stringify({ type: "turn_end" }) + "\n", "utf8");
      store.complete(task.id, "finished");
    }, 80);

    const result = await readSseUntil(res, ({ closed }) => closed, { timeoutMs: 3000 });
    assert.equal(result.closed, true, "stream must close after terminal event");
    const progressEvt = result.events.find((e) => e.event === "progress");
    assert.ok(progressEvt);
    assert.equal(progressEvt.data.thinking, "analyzing");
    assert.equal(progressEvt.data.text, "working...");
    assert.equal(progressEvt.data.tools.length, 1);

    const doneEvt = result.events.find((e) => e.event === "done");
    assert.ok(doneEvt, "terminal state emits event: done");
    assert.equal(doneEvt.data.settled, true);
    assert.equal(doneEvt.data.status, "done");
  } finally {
    await webhook.close();
  }
});

// ---- 3. 成本预算熔断、持久化字段与协作拓扑 ----

test("m20 budget & persistence: budgets, hiredBy, parentTaskId, and delegatedFrom survive reload and block overspend", async () => {
  const root = tmpRoot();
  const store = CompanionStore.open(root);
  store.createTeammate({ name: "scout", persona: "researcher", budgetUsd: 0.5 });
  store.createTeammate({ name: "builder", persona: "ships code", hiredBy: "scout" });
  store.setBudgetConfig({ teamBudgetUsd: 1.0 });

  const parent = store.enqueue("scout", "investigate");
  const child = store.enqueue("builder", "implement", {
    runSource: "delegated:scout",
    parentTaskId: parent.id,
    delegatedFrom: "scout",
    handoff: { from: "scout", fromTaskId: parent.id, instruction: "investigate", summary: "found", depth: 1, at: new Date().toISOString() }
  });
  store.complete(parent.id, "done");
  store.complete(child.id, "done");

  // 重启加载后必须完整保留所有新增字段
  const reloaded = CompanionStore.open(root);
  assert.equal(reloaded.getTeammate("scout").budgetUsd, 0.5);
  assert.equal(reloaded.getTeammate("builder").hiredBy, "scout");
  assert.equal(reloaded.getBudgetConfig().teamBudgetUsd, 1.0);
  const reloadedChild = reloaded.getTask(child.id);
  assert.equal(reloadedChild.parentTaskId, parent.id);
  assert.equal(reloadedChild.delegatedFrom, "scout");

  // 1) 触发队友级预算熔断：已消耗 >= $0.50 时不启动子进程
  const spentTask = reloaded.enqueue("scout", "previous spend");
  reloaded.recordUsage(spentTask.id, { turns: 1, totalTokens: 1000, costUsd: 0.5 });
  reloaded.complete(spentTask.id, "done");

  const blockedTask = reloaded.enqueue("scout", "should be blocked by teammate cap");
  const notified = [];
  let executorCalls = 0;
  const summary1 = await runCompanionWorker({
    store: reloaded,
    routines: false,
    once: true,
    executor: () => {
      executorCalls += 1;
      return "RESULT: should not run";
    },
    notify: async (event) => notified.push(event)
  });
  assert.equal(executorCalls, 0, "executor must not spawn when teammate budget is exceeded");
  assert.equal(summary1.budgetExceeded, 1);
  const failed1 = reloaded.getTask(blockedTask.id);
  assert.equal(failed1.status, "failed");
  assert.match(failed1.error, /budget exceeded/);
  assert.ok(notified.some((e) => e.kind === "budget_exceeded"));
  assert.ok(reloaded.readFeed(20).some((e) => e.kind === "budget_exceeded" && e.taskId === blockedTask.id));

  // 2) 触发团队级预算熔断：builder 消耗到团队总额 >= $1.00 后也被阻断
  const bSpend = reloaded.enqueue("builder", "burn team budget");
  reloaded.recordUsage(bSpend.id, { turns: 1, totalTokens: 2000, costUsd: 0.55 });
  reloaded.complete(bSpend.id, "done");

  const teamBlocked = reloaded.enqueue("builder", "should be blocked by team cap");
  const summary2 = await runCompanionWorker({
    store: reloaded,
    routines: false,
    once: true,
    executor: () => {
      executorCalls += 1;
      return "RESULT: should not run";
    }
  });
  assert.equal(executorCalls, 0, "executor must not spawn when team budget is exceeded");
  assert.equal(summary2.budgetExceeded, 1);
  assert.match(reloaded.getTask(teamBlocked.id).error, /budget exceeded/);
});

test("m20 topology & routes: buildCollaborationTopology, GET /topology, GET/POST /budget", async () => {
  const root = tmpRoot();
  const store = CompanionStore.open(path.join(root, "companion"));
  store.createTeammate({ name: "lead", persona: "coordinator" });
  const { mint } = store.issueTeammateCredential("lead");

  // 通过 runtime 完成一次 HIRE + DELEGATE + MESSAGE，构建真实协作拓扑
  store.enqueue("lead", "design and delegate");
  await runCompanionWorker({
    store,
    routines: false,
    maxTasks: 1,
    executor: () => [
      "HIRE @coder: writes TypeScript code and tests",
      "DELEGATE @coder: write module",
      "MESSAGE @coder: check style",
      "RESULT: delegated"
    ].join("\n")
  });

  const topo = store.buildCollaborationTopology();
  assert.equal(topo.nodes.length, 2);
  assert.equal(topo.nodes.find((n) => n.name === "coder")?.hiredBy, "lead");
  assert.ok(topo.edges.some((e) => e.from === "lead" && e.to === "coder" && e.kind === "hire"));
  assert.ok(topo.edges.some((e) => e.from === "lead" && e.to === "coder" && e.kind === "delegate"));
  assert.ok(topo.edges.some((e) => e.from === "lead" && e.to === "coder" && e.kind === "message"));
  assert.equal(topo.chains.length, 1);

  const webhook = await startCompanionWebhook({ store, credential: ADMIN, port: 0, projectRoot: root });
  const base = `http://${webhook.host}:${webhook.port}`;
  try {
    assert.equal((await fetch(`${base}/topology`)).status, 401);
    assert.equal((await fetch(`${base}/topology`, { headers: authHeaders(mint) })).status, 403);
    assert.equal((await fetch(`${base}/budget`, { headers: authHeaders(mint) })).status, 403);
    assert.equal((await fetch(`${base}/budget`, { method: "POST", headers: { ...authHeaders(mint), "content-type": "application/json" }, body: JSON.stringify({ teamBudgetUsd: 10 }) })).status, 403);

    const topoRes = await fetch(`${base}/topology`, { headers: authHeaders() });
    assert.equal(topoRes.status, 200);
    const topoBody = await topoRes.json();
    assert.equal(topoBody.summary.hires, 1);
    assert.equal(topoBody.summary.delegations, 1);

    const setRes = await fetch(`${base}/budget`, {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ teamBudgetUsd: 12.5, teammate: "coder", budgetUsd: 4.0 })
    });
    assert.equal(setRes.status, 200);
    const getRes = await fetch(`${base}/budget`, { headers: authHeaders() });
    assert.equal(getRes.status, 200);
    const budgetBody = await getRes.json();
    assert.equal(budgetBody.teamBudgetUsd, 12.5);
    assert.equal(budgetBody.teammates.find((t) => t.name === "coder")?.budgetUsd, 4.0);
  } finally {
    await webhook.close();
  }
});

// ---- 4. Prompt 去重、MESSAGE 宽松捕获日志 & 上下文桥接 ----

test("m20 runtime: prompt removes duplicate directives, MESSAGE rejects malformed names, and contextEnricher is bounded + fail-open", async () => {
  const root = tmpRoot();
  const store = CompanionStore.open(path.join(root, "companion"));
  store.createTeammate({ name: "scout", persona: "researcher" });

  // Prompt 无重复协作指令块
  const prompt = buildTeammatePrompt(store.getTeammate("scout"), { id: "t1", instruction: "check" }, { workspacePath: root });
  assert.equal((prompt.match(/DELEGATE @<teammate>:/g) ?? []).length, 1);
  assert.equal((prompt.match(/MESSAGE @<teammate>:/g) ?? []).length, 1);

  // MESSAGE 宽松捕获并记录拒绝日志
  const parsed = parseDirectives("MESSAGE @Bad Name: hello\nMESSAGE @ghost: hi");
  assert.equal(parsed.messages.length, 2);
  const logs = [];
  store.enqueue("scout", "test message rejections");
  const summary = await runCompanionWorker({
    store,
    routines: false,
    maxTasks: 1,
    logger: (msg) => logs.push(msg),
    executor: () => "MESSAGE @Bad Name: hi\nMESSAGE @ghost: hi\nRESULT: ok"
  });
  assert.equal(summary.messagesRefused, 2);
  assert.ok(logs.some((line) => line.includes("message to @bad name rejected")));
  assert.ok(logs.some((line) => line.includes("message to @ghost rejected")));

  // 默认 contextEnricher 桥接 MemoryPort 契约 + code-index，<=2000 字符且 fail-open
  const fakeMemoryPort = assertMemoryPort({
    status: () => ({ ok: true, backend: "test-mock" }),
    async recall() {
      return [
        {
          content: "authentication tokens use timingSafeEqual for SHA-256 verification",
          wing: "equaxis",
          room: "auth",
          score: 0.95
        }
      ];
    },
    async remember() { return { ok: true }; },
    async search() { return []; },
    async graphSnapshot() { return { nodes: [], edges: [] }; },
    async queryEntity() { return null; },
    async dispose() {}
  });

  write(root, "src/auth.mjs", "export function verifyAuthToken(token) { return Boolean(token); }\n");
  const idx = buildCodeIndex({ cwd: root, includeDirs: ["src"] });
  saveCodeIndex(idx, codeIndexPath(root, ".pi/runtime/code-graph"));

  const nullEnricher = createDefaultContextEnricher({ projectRoot: root });
  const nullText = await nullEnricher({ id: "t1", instruction: "verifyAuthToken" });
  assert.match(nullText, /verifyAuthToken/);

  const defaultEnricher = createDefaultContextEnricher({ projectRoot: root, memoryPort: fakeMemoryPort });
  const ctxText = await defaultEnricher({ id: "t2", instruction: "audit verifyAuthToken authentication tokens" });
  assert.ok(ctxText.length > 0 && ctxText.length <= 2000);
  assert.match(ctxText, /timingSafeEqual/);
  assert.match(ctxText, /verifyAuthToken/);

  // 自定义 enricher 超长截断 & 抛错 fail-open
  store.enqueue("scout", "with huge enricher");
  let capturedPrompt = "";
  await runCompanionWorker({
    store,
    routines: false,
    maxTasks: 1,
    projectRoot: root,
    contextEnricher: async () => "Z".repeat(5000),
    executor: (_task, ctx) => {
      capturedPrompt = ctx.prompt;
      return "RESULT: ok";
    }
  });
  const zRun = Math.max(0, ...(capturedPrompt.match(/Z+/g) ?? []).map((s) => s.length));
  assert.equal(zRun, 2000, "enrichedContext must be capped at 2000 chars");

  store.enqueue("scout", "with failing enricher");
  const failOpenSummary = await runCompanionWorker({
    store,
    routines: false,
    maxTasks: 1,
    projectRoot: root,
    contextEnricher: async () => { throw new Error("enricher boom"); },
    executor: () => "RESULT: still worked"
  });
  assert.equal(failOpenSummary.completed, 1, "throwing enricher must fail open");
});

// ---- 5. 跨平台桌面通知与通用 Webhook 渠道 ----

test("m20 notify: cross-platform desktop commands with injection protection and COMPANION_WEBHOOK_URL", async () => {
  const store = CompanionStore.open(tmpRoot());
  const event = { kind: "task_completed", teammate: { name: "scout" }, task: { id: "t1", status: "done", result: "ok" } };

  // Linux
  const linuxCalls = [];
  await createNotifier({ store, platform: "linux", execImpl: (cmd, args) => linuxCalls.push({ cmd, args }) })(event);
  assert.equal(linuxCalls[0].cmd, "notify-send");

  // macOS
  const macCalls = [];
  await createNotifier({ store, platform: "darwin", execImpl: (cmd, args) => macCalls.push({ cmd, args }) })(event);
  assert.equal(macCalls[0].cmd, "osascript");
  assert.ok(macCalls[0].args.includes("--"));

  // Windows: 注入载荷必须通过 Base64 隔离，不可原文拼入 PowerShell 命令
  const winCalls = [];
  const evilEvent = {
    kind: "task_failed",
    teammate: { name: "scout" },
    task: { id: "t2", status: "failed", error: "$(calc.exe); '; Remove-Item -Recurse; </toast>" }
  };
  await createNotifier({ store, platform: "win32", execImpl: (cmd, args) => winCalls.push({ cmd, args }) })(evilEvent);
  assert.equal(winCalls[0].cmd, "powershell.exe");
  const psCmd = winCalls[0].args.at(-1);
  assert.ok(!psCmd.includes("$(calc.exe)"), "raw injection payload must never appear in powershell script");
  assert.match(psCmd, /FromBase64String/);

  // 通用 Webhook 通知渠道（成功与失败均不抛错）
  const webhookCalls = [];
  const okReport = await createNotifier({
    store,
    env: { COMPANION_WEBHOOK_URL: "https://hooks.example.com/companion" },
    fetchImpl: async (url, init) => {
      webhookCalls.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200 };
    }
  })(event);
  assert.equal(okReport.webhook, true);
  assert.equal(webhookCalls[0].url, "https://hooks.example.com/companion");
  assert.equal(webhookCalls[0].body.event, "task_completed");

  const failReport = await createNotifier({
    store,
    env: { COMPANION_WEBHOOK_URL: "https://hooks.example.com/companion" },
    fetchImpl: async () => { throw new Error("network down"); }
  })(event);
  assert.equal(failReport.webhook, false);
  assert.equal(failReport.feed, true);
});

test("m20 notify: blocks SSRF targets by default, allows loopback only with allowLoopback opt-in, and blocks 3xx redirects", async (t) => {
  const http = await import("node:http");
  const store = CompanionStore.open(tmpRoot());
  const event = { kind: "task_completed", teammate: { name: "scout" }, task: { id: "t-ssrf", status: "done", result: "ok" } };

  const blockedUrls = [
    "http://127.0.0.1:9999/hook",
    "http://localhost:9999/hook",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.1/hook",
    "http://192.168.1.1/hook",
    "http://0.0.0.0/hook",
    "http://[::1]:9999/hook",
    "http://[::ffff:7f00:1]:9999/hook",
    "http://[::ffff:169.254.169.254]/hook",
    "http://metadata.google.internal/computeMetadata/v1/"
  ];
  let fetchCalled = 0;
  for (const url of blockedUrls) {
    const r = await createNotifier({
      store,
      env: { COMPANION_WEBHOOK_URL: url, COMPANION_NTFY_URL: url },
      fetchImpl: async () => { fetchCalled += 1; return { ok: true, status: 200 }; }
    })(event);
    assert.equal(r.webhook, false, `webhook must block ${url}`);
    assert.equal(r.ntfy, false, `ntfy must block ${url}`);
  }
  assert.equal(fetchCalled, 0, "blocked SSRF URLs must never invoke fetchImpl");

  // Real local HTTP server: succeeds only with allowLoopback: true and blocks 302 redirects
  let hitCount = 0;
  const server = http.createServer((req, res) => {
    hitCount += 1;
    if (req.url === "/redir") {
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
      res.end();
      return;
    }
    res.writeHead(200);
    res.end("ok");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const okLocal = await createNotifier({
    store,
    allowLoopback: true,
    env: { COMPANION_WEBHOOK_URL: `http://127.0.0.1:${port}/ok`, COMPANION_NTFY_URL: `http://127.0.0.1:${port}/ntfy` },
    fetchImpl: globalThis.fetch
  })(event);
  assert.equal(okLocal.webhook, true);
  assert.equal(okLocal.ntfy, true);

  const redirRes = await createNotifier({
    store,
    allowLoopback: true,
    maxRetries: 0,
    env: { COMPANION_WEBHOOK_URL: `http://127.0.0.1:${port}/redir`, COMPANION_NTFY_URL: `http://127.0.0.1:${port}/redir` },
    fetchImpl: globalThis.fetch
  })(event);
  assert.equal(redirRes.webhook, false);
  assert.equal(redirRes.ntfy, false);
  assert.equal(hitCount, 4);
});

// ---- 6. PWA 模块拆分、CSS var(--x)、大括号配平与 WCAG AA 对比度 ----

function parseCssVars(block) {
  const vars = {};
  for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    vars[match[1]] = match[2].trim();
  }
  return vars;
}

function relativeLuminance(hex) {
  const clean = hex.replace("#", "");
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(full.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fgHex, bgHex) {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test("m20 pwa: split modules, valid JS, balanced braces, defined CSS vars, WCAG AA contrast, SSE+SVG+budget UI", async () => {
  const vm = await import("node:vm");
  assert.equal(COMPANION_PWA_ASSETS["/"].body, INDEX_HTML);
  assert.equal(COMPANION_PWA_ASSETS["/app.js"].body, APP_JS);
  assert.equal(COMPANION_PWA_ASSETS["/sw.js"].body, SW_JS);
  assert.doesNotThrow(() => new vm.Script(APP_JS, { filename: "app.js" }));
  assert.doesNotThrow(() => new vm.Script(SW_JS, { filename: "sw.js" }));

  // 大括号配平
  const openCss = (PWA_STYLES.match(/\{/g) ?? []).length;
  const closeCss = (PWA_STYLES.match(/\}/g) ?? []).length;
  assert.equal(openCss, closeCss, "CSS braces must balance");

  // 每个 var(--x) 必须在亮/暗两套级联 :root 中有明确定义
  const darkSplit = PWA_STYLES.split("@media (prefers-color-scheme: dark)");
  assert.equal(darkSplit.length, 2);
  const lightVars = parseCssVars(darkSplit[0].match(/:root\s*\{([\s\S]*?)\}/)[1]);
  const darkVars = { ...lightVars, ...parseCssVars(darkSplit[1].match(/:root\s*\{([\s\S]*?)\}/)[1]) };
  for (const match of PWA_STYLES.matchAll(/var\((--[a-z0-9-]+)\)/gi)) {
    const name = match[1];
    assert.ok(lightVars[name], `${name} missing in light :root`);
    assert.ok(darkVars[name], `${name} missing in dark :root`);
  }

  // WCAG AA (>= 4.5:1) 对比度校验
  for (const [themeName, vars] of [["light", lightVars], ["dark", darkVars]]) {
    for (const bg of [vars["--paper"], vars["--panel"], vars["--card"], vars["--sunken"]]) {
      for (const fgKey of ["--ink", "--ink-soft", "--dim", "--faint", "--accent-ink", "--ok", "--warn", "--bad"]) {
        const ratio = contrastRatio(vars[fgKey], bg);
        assert.ok(ratio >= 4.5, `${themeName} ${fgKey} (${vars[fgKey]}) on ${bg} contrast ${ratio.toFixed(2)} < 4.5`);
      }
    }
    const accentRatio = contrastRatio(vars["--on-accent"], vars["--accent"]);
    assert.ok(accentRatio >= 4.5, `${themeName} --on-accent on --accent contrast ${accentRatio.toFixed(2)} < 4.5`);
  }

  // SSE fetch + ReadableStream（Bearer 头而非 URL query），降级 1.2s 轮询，SVG 拓扑与预算面板
  assert.match(APP_JS, /getReader\(\)/);
  assert.match(APP_JS, /authorization:\s*"Bearer "\s*\+\s*token\(\)/);
  assert.doesNotMatch(APP_JS, /\?token=/);
  assert.match(APP_JS, /LIVE_MS\s*=\s*1200/);
  assert.match(APP_JS, /\/events/);
  assert.match(APP_JS, /\/stream/);
  assert.match(APP_JS, /<svg class="topo-svg"/);
  assert.match(APP_JS, /\/topology/);
  assert.match(APP_JS, /\/budget/);
  assert.match(INDEX_HTML, /id="open-topology"/);
  assert.match(INDEX_HTML, /id="open-budget"/);
  assert.match(SW_JS, /url\.pathname === "\/events"/);
});

// ---- 7. CLI 与 In-Session Extension 实测 ----

test("m20 cli & extension: companion CLI topology/budget and extension tools execute cleanly", async (t) => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, ".equaxis"), { recursive: true });
  fs.writeFileSync(path.join(root, ".equaxis", "equaxis.json"), JSON.stringify({ schemaVersion: 1 }), "utf8");

  const cliPath = path.join(repoRoot, "scripts", "companion.mjs");
  const runCli = (args) => execFileSync(process.execPath, [cliPath, ...args], { cwd: root, encoding: "utf8" });

  runCli(["create", "lead", "--persona", "coordinator", "--budget", "3.0"]);
  runCli(["budget", "team", "5.5"]);
  const budgetJson = JSON.parse(runCli(["budget", "--json"]));
  assert.equal(budgetJson.teamBudgetUsd, 5.5);
  assert.equal(budgetJson.teammates.find((entry) => entry.name === "lead")?.budgetUsd, 3.0);

  const topoJson = JSON.parse(runCli(["topology", "--json"]));
  assert.equal(topoJson.nodes.length, 1);
  assert.equal(topoJson.budget.teamBudgetUsd, 5.5);

  // 通过真实 Pi loader 加载 .pi/extensions/companion.ts 并执行新增工具
  const prevCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(prevCwd));
  const loaded = await discoverAndLoadExtensions(
    [path.join(repoRoot, ".pi", "extensions")],
    root,
    path.join(repoRoot, ".pi", "agent")
  );
  assert.deepEqual(loaded.errors, []);
  const ext = loaded.extensions.find((entry) => path.basename(entry.path) === "companion.ts");
  assert.ok(ext, "companion.ts must load");

  const { resolveProjectCompanionDir } = await import("#protocol/equaxis-paths");
  const store = CompanionStore.open(resolveProjectCompanionDir(root));
  assert.equal(fs.existsSync(path.join(root, ".pi")), false, "companion CLI 不得在工作区新建 .pi 目录");
  const task = store.enqueue("lead", "change file");
  const ws = store.teammateDirectory(store.getTeammate("lead"), root);
  write(ws, "note.md", "v1\n");
  captureBaseline(store.rootDir, task.id, ws);
  write(ws, "note.md", "v2\n");
  captureResult(store.rootDir, task.id, ws);
  store.complete(task.id, "done");

  const topoTool = ext.tools.get("companion_topology").definition;
  const topoRes = await topoTool.execute("tc-topo", {});
  assert.equal(topoRes.details.ok, true);
  assert.equal(topoRes.details.nodes, 1);

  const patchTool = ext.tools.get("companion_patch").definition;
  const patchRes = await patchTool.execute("tc-patch", { taskId: task.id });
  assert.equal(patchRes.details.ok, true);
  assert.match(patchRes.content[0].text, /\+v2/);

  const revertTool = ext.tools.get("companion_revert").definition;
  const revertRes = await revertTool.execute("tc-revert", { taskId: task.id });
  assert.equal(revertRes.details.ok, true);
  assert.equal(revertRes.details.restored, 1);
  assert.equal(fs.readFileSync(path.join(ws, "note.md"), "utf8"), "v1\n");
});

test("m20 review fixes: updateTeammate preserves budgetUsd/hiredBy on undefined patch & SSE stream closes cleanly when task already finished", async () => {
  const root = tmpRoot();
  const store = CompanionStore.open(root);
  store.createTeammate({ name: "architect", persona: "system architect", budgetUsd: 4.5, hiredBy: "lead" });

  // patch 中包含显式 undefined 不应抹除已持久化的 budgetUsd / hiredBy
  const updated = store.updateTeammate("architect", {
    persona: "senior system architect",
    budgetUsd: undefined,
    hiredBy: undefined
  });
  assert.equal(updated.budgetUsd, 4.5);
  assert.equal(updated.hiredBy, "lead");

  // 显式传 null 仍应允许清除预算上限
  const cleared = store.updateTeammate("architect", { budgetUsd: null });
  assert.equal(cleared.budgetUsd, null);
  assert.equal(cleared.hiredBy, "lead");

  // 任务已进入终态时请求 /progress/<id>/stream 不得遗留悬挂定时器阻塞关闭
  const task = store.enqueue("architect", "already completed");
  store.complete(task.id, "all done");

  const webhook = await startCompanionWebhook({ store, credential: ADMIN, port: 0, ssePollMs: 50 });
  try {
    const base = `http://${webhook.host}:${webhook.port}`;
    const res = await fetch(`${base}/progress/${task.id}/stream`, { headers: authHeaders() });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /event:\s*done/);
  } finally {
    await webhook.close();
  }
});
