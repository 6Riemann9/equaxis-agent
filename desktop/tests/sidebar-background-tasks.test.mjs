import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { desktopRoot, loadRendererLibModule } from "./load-main.mjs";

const updatedAt = "2026-12-12T03:00:00.000Z";
const now = Date.parse(updatedAt);
const session = {
  sessionId: "turn", cwd: "D:\\work\\Equaxis", isRunning: true, detached: false,
  startedAt: "2026-12-09T01:00:00.000Z", elapsedMs: 5000, runStartedAtMs: now - 5000,
  pendingApprovals: [], pendingApprovalCount: 0, managedByHub: false
};

test("计时从快照的单轮时长推算，忽略进程启动时间和负漂移", async () => {
  const { backgroundElapsedMs } = await loadRendererLibModule("background-tasks");
  assert.equal(backgroundElapsedMs(session, updatedAt, now + 1500), 6500);
  assert.equal(backgroundElapsedMs(session, updatedAt, now - 3000), 5000);
  assert.equal(backgroundElapsedMs(session, "bad-date", now + 1500), 5000);
  assert.equal(backgroundElapsedMs({ ...session, isRunning: false }, updatedAt, now + 1500), 5000);
});

test("审批倒计时不伪造截止时间，过期后归零", async () => {
  const { approvalRemainingSeconds } = await loadRendererLibModule("background-tasks");
  const item = { createdAt: updatedAt, timeoutMs: 3500 };
  assert.equal(approvalRemainingSeconds(item, now + 2000), 2);
  assert.equal(approvalRemainingSeconds(item, now + 4000), 0);
  assert.equal(approvalRemainingSeconds({ ...item, timeoutMs: 0 }, now), null);
  assert.equal(approvalRemainingSeconds({ ...item, createdAt: "" }, now), null);
});

test("后台轮询失败后退避三次，达到上限后允许手动刷新", async () => {
  const { backgroundRetryDelayMs } = await loadRendererLibModule("background-tasks");
  assert.deepEqual([1, 2, 3, 4, 5].map(backgroundRetryDelayMs), [1000, 3000, 9000, null, null]);
});

async function loadSource(t, entry) {
  const base = path.join(desktopRoot, "node_modules", ".cache");
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, "background-panel-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outfile = path.join(dir, "source.mjs");
  await build({
    entryPoints: [path.join(desktopRoot, "src", entry)],
    outfile, bundle: true, packages: "external", format: "esm", platform: "node",
    jsx: "automatic", tsconfig: path.join(desktopRoot, "tsconfig.json"), logLevel: "silent"
  });
  return import(pathToFileURL(outfile).href);
}

test("指定轮次停止拒绝已切换、已结束、托管或不存在的会话", async (t) => {
  const { agentAbortOperation } = await loadSource(t, "main/agent-bridge/runtime-controls.ts");
  for (const current of [
    undefined, { ...session, runStartedAtMs: now }, { ...session, isRunning: false },
    { ...session, backendKind: "hub" }
  ]) {
    const runtimes = new Map(current ? [[session.sessionId, current]] : []);
    await assert.rejects(agentAbortOperation({ runtimes }, {
      sessionId: session.sessionId, expectedRunStartedAtMs: session.runStartedAtMs
    }), /BACKGROUND_RUN_CHANGED/);
  }
});

test("侧栏首屏审批优先，列表可访问全部任务和审批，阻止越权及不可靠停止", async (t) => {
  const { SidebarBackgroundTasksPanel } = await loadSource(t, "renderer/components/sidebar/SidebarBackgroundTasksPanel.tsx");
  const sessions = Array.from({ length: 6 }, (_, i) => ({
    ...session, sessionId: "session-" + i, managedByHub: i === 1
  }));
  const pendingApprovals = sessions.map(({ sessionId, cwd }, i) => ({
    sessionId, cwd, id: "id-" + i, toolName: "write", summary: "Review changes",
    createdAt: updatedAt, risk: i === 0 ? "blocked" : "high", status: "pending"
  }));
  pendingApprovals.push({ ...pendingApprovals[0], id: "question", toolName: "ask_user" });
  const markup = renderToStaticMarkup(React.createElement(SidebarBackgroundTasksPanel, {
    locale: "zh", sessions: [], cwd: session.cwd, hubDaemonManaged: false,
    backgroundTasks: { sessions, pendingApprovals, updatedAt, totalRunning: sessions.length }
  }));
  assert.match(markup, /aria-expanded="true"/);
  assert.match(markup, /sidebar-bg-list[^>]+overflow-y-auto/);
  assert.match(markup, /sidebar-bg-approval-id-5/);
  assert.match(markup, /sidebar-bg-session-session-5/);
  assert.ok(markup.indexOf("sidebar-bg-approval-id-5") < markup.indexOf("sidebar-bg-session-session-0"));
  assert.match(markup, /sidebar-bg-locate-id-0/);
  assert.match(markup, /sidebar-bg-approve-id-0"[^>]+disabled/);
  assert.match(markup, /sidebar-bg-stop-session-0/);
  assert.doesNotMatch(markup, /sidebar-bg-stop-session-1|sidebar-bg-approval-question/);
  assert.match(markup, /Equaxis/);
  assert.match(markup, /Review changes/);
});

test("已结束空闲的 detached 会话不滞留在侧栏后台任务，无活跃任务时整块自动隐藏，运行中 detached 仍正常展示", async (t) => {
  const { SidebarBackgroundTasksPanel } = await loadSource(t, "renderer/components/sidebar/SidebarBackgroundTasksPanel.tsx");
  const idleDetached = {
    ...session,
    sessionId: "idle-detached",
    name: "已跑完的历史任务",
    isRunning: false,
    detached: true,
    managedByHub: true,
    pendingApprovals: [],
    pendingApprovalCount: 0
  };
  const runningDetached = {
    ...session,
    sessionId: "running-detached",
    name: "后台仍在运行的任务",
    isRunning: true,
    detached: true,
    managedByHub: true,
    pendingApprovals: [],
    pendingApprovalCount: 0
  };

  // 1) 仅有已结束空闲的 detached 会话时，即使开启 Hub 托管也自动隐藏整块面板
  const hiddenMarkup = renderToStaticMarkup(React.createElement(SidebarBackgroundTasksPanel, {
    locale: "zh", sessions: [], cwd: session.cwd, hubDaemonManaged: true,
    backgroundTasks: { sessions: [idleDetached], pendingApprovals: [], updatedAt, totalRunning: 0, managedByHub: true }
  }));
  assert.equal(hiddenMarkup, "");

  // 2) 同时存在运行中与已空闲 detached 会话时，仅展示运行中的托管任务，不展示已结束的历史会话
  const activeMarkup = renderToStaticMarkup(React.createElement(SidebarBackgroundTasksPanel, {
    locale: "zh", sessions: [], cwd: session.cwd, hubDaemonManaged: true,
    backgroundTasks: {
      sessions: [idleDetached, runningDetached],
      pendingApprovals: [],
      updatedAt,
      totalRunning: 1,
      managedByHub: true
    }
  }));
  assert.match(activeMarkup, /sidebar-bg-session-running-detached/);
  assert.match(activeMarkup, /托管中/);
  assert.doesNotMatch(activeMarkup, /sidebar-bg-session-idle-detached/);
});
