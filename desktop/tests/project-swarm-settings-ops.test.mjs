import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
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
  `pss-test-${process.pid}-${Date.now()}`
);

let compiledPromise = null;
async function loadModules() {
  if (!compiledPromise) {
    compiledPromise = (async () => {
      const mainOut = path.join(cacheDir, "main.mjs");
      const uiOut = path.join(cacheDir, "ui.mjs");
      fs.mkdirSync(cacheDir, { recursive: true });

      const zustandWrapperPlugin = {
        name: "zustand-ssr-live-state",
        setup(buildApi) {
          buildApi.onResolve({ filter: /^zustand$/ }, (args) => {
            if (args.namespace === "zustand-wrapper") {
              return { path: "zustand", external: true };
            }
            return { path: "zustand", namespace: "zustand-wrapper" };
          });
          buildApi.onLoad({ filter: /.*/, namespace: "zustand-wrapper" }, () => ({
            contents: `
              import { create as realCreate } from "zustand";
              export * from "zustand";
              export const create = (fn) => {
                if (typeof fn !== "function") {
                  return (inner) => create(inner);
                }
                return realCreate((set, get, api) => {
                  api.getInitialState = () => api.getState();
                  return fn(set, get, api);
                });
              };
            `,
            loader: "js"
          }));
        }
      };

      await Promise.all([
        build({
          stdin: {
            contents: [
              'export * from "./src/main/desktop-runtime/project-session-handlers.ts";',
              'export * from "./src/main/desktop-runtime/swarm-ops.ts";',
              'export * from "./src/main/desktop-runtime/settings-ops.ts";',
              'export { WorkspaceAuthManager } from "./src/main/desktop-runtime/workspace-auth.ts";',
              'export { EquaxisServices } from "./src/main/equaxis-services.ts";',
              'export { SessionIndexService } from "./src/main/session-index-service.ts";',
              'export { getPiEncodedSessionDir } from "./src/main/projects-service.ts";'
            ].join("\n"),
            resolveDir: desktopRoot,
            loader: "ts"
          },
          outfile: mainOut,
          bundle: true,
          platform: "node",
          format: "esm",
          target: "node20",
          alias: getProtocolEsbuildAlias(repoRoot),
          packages: "external",
          logLevel: "silent"
        }),
        build({
          stdin: {
            contents: [
              'export * from "./src/renderer/store/slices/governance-slice.ts";',
              'export * from "./src/renderer/components/changes/ChangesDiffHelpers.ts";',
              'export { defaultDecisionForConnector } from "./src/renderer/components/settings/customize/connector-policy-helpers.ts";',
              'export { configToDraft } from "./src/renderer/components/settings/project-config-helpers.ts";',
              'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";'
            ].join("\n"),
            resolveDir: desktopRoot,
            loader: "ts"
          },
          outfile: uiOut,
          bundle: true,
          platform: "browser",
          format: "esm",
          target: "es2022",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          alias: getProtocolEsbuildAlias(repoRoot),
          plugins: [zustandWrapperPlugin],
          external: ["react", "react/*", "react-dom", "react-dom/*", "lucide-react", "zustand", "zustand/*"],
          logLevel: "silent"
        })
      ]);

      return {
        main: await import(pathToFileURL(mainOut).href),
        ui: await import(pathToFileURL(uiOut).href)
      };
    })();
  }
  return compiledPromise;
}

test.after(() => {
  fs.rmSync(cacheDir, { recursive: true, force: true });
});

function initGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, windowsHide: true });
  execFileSync("git", ["config", "user.email", "test@equaxis.local"], { cwd: repoDir, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Equaxis Test"], { cwd: repoDir, windowsHide: true });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Project\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, windowsHide: true });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, windowsHide: true });
}

test("project-session-handlers 项目注册、会话索引搜索、迁移、导出与未归属新建", async (t) => {
  const { main } = await loadModules();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-psh-"));

  const projA = path.join(tmpDir, "proj-a");
  const projB = path.join(tmpDir, "proj-b");
  const scratchDir = path.join(tmpDir, "scratch");
  const piHome = path.join(tmpDir, "pi-home");
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });
  fs.mkdirSync(scratchDir, { recursive: true });
  fs.mkdirSync(piHome, { recursive: true });

  const sessDir = main.getPiEncodedSessionDir(projA, piHome);
  const sessPath = path.join(sessDir, "sess-1.jsonl");
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(
    sessPath,
    [
      JSON.stringify({ type: "session", version: 3, id: "sess-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: projA }),
      JSON.stringify({ type: "message", id: "m1", timestamp: "2026-01-01T00:01:00.000Z", message: { role: "user", content: [{ type: "text", text: "needle search phrase" }] } })
    ].join("\n") + "\n",
    "utf8"
  );

  const projectsFile = path.join(tmpDir, "projects.json");
  const uiStateFile = path.join(tmpDir, "ui-state.json");
  const workspaceAuth = new main.WorkspaceAuthManager({
    defaultCwd: projA,
    projectsFile,
    scratchSessionsDir: scratchDir
  });
  workspaceAuth.authorizeDirectoryOnly(projA);

  const trackedSessions = [
    {
      id: "sess-1",
      path: sessPath,
      cwd: projA,
      name: "Initial Session",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:01:00.000Z",
      messageCount: 1,
      firstMessage: "needle search phrase",
      isRunning: false,
      permissionMode: "default"
    }
  ];

  const fakeAgentBridge = {
    sessionsList: async () => trackedSessions,
    modelsList: async () => [{ provider: "openai", id: "gpt-5", label: "openai/gpt-5", reasoning: false }],
    stopSessionRuntime: async () => {},
    stopAndForgetSession: async (id) => {
      const idx = trackedSessions.findIndex((s) => s.id === id);
      if (idx >= 0) trackedSessions.splice(idx, 1);
    },
    updateSessionPathAndCwd: (id, _oldPath, newPath, newCwd) => {
      const target = trackedSessions.find((s) => s.id === id);
      if (target) {
        target.path = newPath;
        target.cwd = newCwd;
      }
    },
    sessionsRead: async ({ sessionPath }) => ({
      session: trackedSessions.find((s) => s.path === sessionPath) ?? trackedSessions[0],
      messages: [{ id: "m1", role: "user", text: "needle search phrase", timestamp: Date.now() }]
    }),
    sessionsCreate: async ({ cwd, title }) => {
      const created = {
        id: "unassigned-1",
        path: path.join(scratchDir, "unassigned-1.jsonl"),
        cwd,
        name: title || "Unassigned",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        messageCount: 0,
        firstMessage: "",
        isRunning: false,
        permissionMode: "default"
      };
      trackedSessions.push(created);
      return created;
    }
  };

  const sessionIndexService = new main.SessionIndexService({
    dbPath: path.join(tmpDir, "index.sqlite"),
    autoStartWatcher: false
  });
  t.after(() => {
    try {
      sessionIndexService.close();
    } catch {
      // 忽略关闭竞争
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Windows SQLite 句柄延迟释放时跳过临时目录清理报错
    }
  });

  const ctx = {
    repoRoot,
    projectsFile,
    uiStateFile,
    scratchSessionsDir: scratchDir,
    piAgentHomeDir: piHome,
    pickDirectoryImpl: async () => null,
    workspaceAuth,
    agentBridge: fakeAgentBridge,
    sessionIndexService
  };

  const canceled = await main.projectsAddOperation(ctx, {});
  assert.equal(canceled.canceled, true);

  const added = await main.projectsAddOperation(ctx, { path: projA, name: "Alpha Project" });
  assert.equal(added.project.name, "Alpha Project");
  assert.equal(added.projects.length, 1);

  const updated = await main.projectsUpdateOperation(ctx, {
    projectPath: projA,
    name: "Alpha Renamed",
    pinned: true
  });
  assert.equal(updated.find((p) => p.name === "Alpha Renamed")?.pinned, true);

  const cfgBefore = await main.projectConfigGetOperation(ctx, { projectPath: projA });
  assert.equal(typeof cfgBefore, "object");
  const cfgAfter = await main.projectConfigUpdateOperation(ctx, {
    projectPath: projA,
    patch: { defaultPermissionMode: "auto" }
  });
  assert.equal(cfgAfter.defaultPermissionMode, "auto");

  const searchRes = await main.sessionsSearchOperation(ctx, { query: "needle" });
  assert.equal(searchRes.hits.length, 1);
  assert.equal(searchRes.hits[0].session.id, "sess-1");

  const exportedMd = await main.sessionsExportOperation(ctx, {
    sessionId: "sess-1",
    format: "markdown",
    saveToDisk: true
  });
  assert.match(exportedMd.content, /needle search phrase/);
  assert.equal(fs.existsSync(exportedMd.savedPath), true);

  workspaceAuth.authorizeDirectoryOnly(projB);
  const reassigned = await main.sessionsReassignOperation(ctx, {
    sessionId: "sess-1",
    targetCwd: projB
  });
  assert.equal(reassigned.ok, true);
  assert.equal(path.resolve(reassigned.session.cwd), path.resolve(projB));

  const createdUnassigned = await main.sessionsCreateUnassignedOperation(ctx, { title: "Scratch Chat" });
  assert.equal(createdUnassigned.id, "unassigned-1");

  const listedAll = await main.sessionsListAllOperation(ctx, { filter: "all" });
  assert.ok(listedAll.length >= 2);

  const delRes = await main.sessionsDeleteOperation(ctx, { sessionIds: ["sess-1", "missing-id"] });
  assert.equal(delRes.deletedIds.includes("sess-1"), true);

  const afterRemove = await main.projectsRemoveOperation(ctx, { projectPath: projA });
  assert.equal(afterRemove.some((p) => p.name === "Alpha Renamed"), false);
});

test("swarm-ops 与 settings-ops 全操作映射、权限守护、导出导入、Hooks/MCP/Skills 与模型配置", async (t) => {
  const { main } = await loadModules();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-ops-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  initGitRepo(tmpDir);

  const projectsFile = path.join(tmpDir, "projects.json");
  const settingsFile = path.join(tmpDir, "settings.json");
  const hooksGlobalFile = path.join(tmpDir, "hooks.json");
  const mcpServersFile = path.join(tmpDir, "mcp.json");
  const connectorPoliciesFile = path.join(tmpDir, "policies.json");
  const userSkillsDir = path.join(tmpDir, "skills");
  const scratchDir = path.join(tmpDir, "scratch");
  fs.mkdirSync(scratchDir, { recursive: true });
  fs.mkdirSync(userSkillsDir, { recursive: true });

  const workspaceAuth = new main.WorkspaceAuthManager({
    defaultCwd: tmpDir,
    projectsFile,
    scratchSessionsDir: scratchDir
  });
  workspaceAuth.authorizeWorkspace(tmpDir);

  const fakeClientCalls = [];
  let disposed = false;
  const fakeSwarmClient = {
    listSwarms: async () => ({
      swarms: [{ swarmId: "sw1", title: "S1", workers: [{ name: "w1", state: "waiting", costUsd: 0.25 }] }]
    }),
    overview: async (id) => ({ overview: { swarmId: id, title: "S1", maxCostUsd: 5, workers: [] } }),
    readBoard: async (p) => {
      fakeClientCalls.push(p);
      return { messages: [{ seq: 1, agent: "coord", text: "hi" }], headSeq: 1 };
    },
    post: async (p) => ({ message: { seq: 2, agent: p.agent, text: p.text }, headSeq: 2 }),
    switchModel: async () => ({ overview: { swarmId: "sw1", workers: [] } }),
    kill: async () => {
      const err = new Error("worktree has uncommitted changes");
      err.code = "EDIRTYWORKTREE";
      err.statusCode = 409;
      throw err;
    },
    worktreeDiff: async () => ({
      ok: true,
      swarmId: "sw1",
      workerName: "w1",
      dirty: true,
      files: [{ path: "src/a.ts", status: "M", insertions: 2, deletions: 1 }],
      patch: [
        "diff --git a/src/a.ts b/src/a.ts",
        "@@ -1,2 +1,3 @@",
        " keep",
        "-old",
        "+new",
        "+extra"
      ].join("\n")
    }),
    worktreeMerge: async () => ({
      ok: true,
      merged: true,
      swarmId: "sw1",
      workerName: "w1",
      sourceBranch: "swarm/sw1/w1",
      targetBranch: "main",
      conflicted: false
    }),
    dispose: async () => {
      disposed = true;
    }
  };

  const clientPool = new Map([[path.resolve(tmpDir).toLowerCase(), fakeSwarmClient]]);
  if (process.platform !== "win32") clientPool.set(path.resolve(tmpDir), fakeSwarmClient);
  const swarmCtx = {
    repoRoot,
    defaultCwd: tmpDir,
    nativeClient: { isAvailable: () => false },
    workspaceAuth,
    clientPool
  };

  const listSw = await main.swarmListOperation(swarmCtx, { cwd: tmpDir });
  assert.equal(listSw.swarms[0].workers[0].totalCostUsd, 0.25);
  const ovSw = await main.swarmOverviewOperation(swarmCtx, { cwd: tmpDir, swarmId: "sw1" });
  assert.equal(ovSw.overview.budgetUsd, 5);
  const brd = await main.swarmBoardReadOperation(swarmCtx, { cwd: tmpDir, swarmId: "sw1", since: 0 });
  assert.equal(brd.headSeq, 1);
  const pst = await main.swarmPostOperation(swarmCtx, { cwd: tmpDir, swarmId: "sw1", agent: "user", text: "go" });
  assert.equal(pst.headSeq, 2);
  await main.swarmSwitchModelOperation(swarmCtx, { cwd: tmpDir, swarmId: "sw1", name: "w1", model: "openai/gpt-5" });

  // kill 被 EDIRTYWORKTREE 阻断并映射 blockedByDirty
  const killBlocked = await main.swarmKillWorkerOperation(swarmCtx, { cwd: tmpDir, swarmId: "sw1", name: "w1" });
  assert.equal(killBlocked.ok, false);
  assert.equal(killBlocked.blockedByDirty, true);

  const diffOut = await main.swarmWorktreeDiffOperation(swarmCtx, { cwd: tmpDir, swarmId: "sw1", name: "w1" });
  assert.equal(diffOut.added, 2);
  assert.equal(diffOut.files[0].hunks[0].lines.length, 4);

  const mergeOut = await main.swarmWorktreeMergeOperation(swarmCtx, {
    cwd: tmpDir,
    swarmId: "sw1",
    name: "w1",
    dryRun: true
  });
  assert.equal(mergeOut.merged, true);
  await main.disposeSwarmClients(clientPool);
  assert.equal(disposed, true);

  // settings-ops 全接口覆盖
  const syncedBrowsers = [];
  let changedCallbacks = 0;
  const services = new main.EquaxisServices({
    repoRoot,
    defaultCwd: tmpDir,
    nativeClient: { isAvailable: () => false },
    sandboxed: false
  });
  const settingsCtx = {
    repoRoot,
    settingsFile,
    hooksGlobalFile,
    mcpServersFile,
    userSkillsDir,
    connectorPoliciesFile,
    piAgentHomeDir: path.join(tmpDir, "pi"),
    services,
    agentBridge: { sessionsList: async () => [] },
    browserManager: { syncFromSettings: (s) => syncedBrowsers.push(s) },
    workspaceAuth,
    onSettingsChanged: () => {
      changedCallbacks += 1;
    },
    notificationDeps: {
      showNativeNotification: () => {},
      flashAttention: () => {}
    },
    voiceTranscribeImpl: async (input) => ({ text: `mock:${input.mimeType}`, durationMs: 10 })
  };

  assert.equal(main.getModelServiceOptions(settingsCtx).settingsFile, settingsFile);
  assert.throws(
    () =>
      main.settingsUpdateOperation(settingsCtx, {
        patch: { cowork: { trustedFolders: [path.parse(tmpDir).root] } }
      }),
    /Refusing to trust filesystem root/i
  );

  const updatedSettings = main.settingsUpdateOperation(settingsCtx, {
    patch: { appearance: { locale: "en" }, cowork: { trustedFolders: [tmpDir] } }
  });
  assert.equal(updatedSettings.appearance.locale, "en");
  assert.equal(syncedBrowsers.length, 1);
  assert.equal(changedCallbacks, 1);
  assert.equal(main.readCurrentSettings(settingsFile).appearance.locale, "en");

  const bundle = await main.settingsExportOperation(settingsCtx, { cwd: tmpDir, includeSessions: false });
  const imported = main.settingsImportOperation(settingsCtx, { cwd: tmpDir, bundle });
  assert.equal(imported.ok, true);

  const sttRes = await main.settingsVoiceTranscribeOperation(settingsCtx, {
    audioBase64: Buffer.from("hello").toString("base64"),
    mimeType: "audio/webm"
  });
  assert.equal(sttRes.text, "mock:audio/webm");

  await main.hooksSaveOperation(settingsCtx, { cwd: tmpDir, hooks: [], scope: "global" });
  const hooksCfg = await main.hooksGetOperation(settingsCtx, { cwd: tmpDir });
  assert.ok(Array.isArray(hooksCfg.hooks));

  const mcpBefore = await main.mcpServersGetOperation(settingsCtx, { cwd: tmpDir });
  assert.equal(typeof mcpBefore, "object");
  await main.mcpServersSaveOperation(settingsCtx, { cwd: tmpDir, servers: [] });

  const afterSkillAdd = await main.skillsUpsertOperation(settingsCtx, {
    cwd: tmpDir,
    skill: {
      name: "my-skill",
      description: "Test skill",
      body: "# My Skill\n\nDetailed instructions.",
      scope: "project"
    }
  });
  const createdSkill = afterSkillAdd.find((s) => s.name === "my-skill");
  assert.ok(createdSkill);
  const skills = await main.skillsListOperation(settingsCtx, { cwd: tmpDir });
  assert.equal(skills.some((s) => s.name === "my-skill"), true);
  await main.skillsDeleteOperation(settingsCtx, { cwd: tmpDir, filePath: createdSkill.filePath });

  const exts = await main.extensionsListOperation(settingsCtx, { cwd: tmpDir });
  assert.equal(typeof exts, "object");
  const priv = await main.privacyOverviewOperation(settingsCtx, { cwd: tmpDir });
  assert.equal(typeof priv, "object");
  const usage = await main.usageSummaryOperation(settingsCtx, { cwd: tmpDir, days: 7 });
  assert.equal(typeof usage, "object");
  const stats = await main.storageStatsOperation(settingsCtx, { cwd: tmpDir });
  assert.equal(typeof stats, "object");
  await main.storageClearCacheOperation(settingsCtx, { cwd: tmpDir, target: "cache" });
  const modelsCfg = await main.modelsConfigGetOperation(settingsCtx, { cwd: tmpDir });
  assert.equal(typeof modelsCfg, "object");
  await main.notificationsDispatchOperation(settingsCtx, {
    title: "Test",
    body: "Body",
    eventType: "turn_complete"
  });
  await main.notificationsTestOperation(settingsCtx, { target: "native" });
});

test("governance-slice 与 ChangesDiffHelpers 渲染层状态同步、审批规则与 Diff/Checkpoint 工具函数", async (t) => {
  const { ui } = await loadModules();
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  const prevStorage = globalThis.localStorage;

  const storeMap = new Map();
  const storageMock = {
    getItem: (k) => storeMap.get(k) ?? null,
    setItem: (k, v) => storeMap.set(k, String(v)),
    removeItem: (k) => storeMap.delete(k)
  };

  const mockApiCalls = [];
  const mockApi = {
    systemCheckUpdates: async (p) => ({
      ok: true,
      currentVersion: "1.5.0",
      latestVersion: "1.6.0",
      hasUpdate: true,
      channel: p?.channel ?? "stable",
      checkedAt: new Date().toISOString()
    }),
    settingsUpdate: async ({ patch }) => ({
      ...ui.DEFAULT_CLIENT_SETTINGS,
      appearance: { ...ui.DEFAULT_CLIENT_SETTINGS.appearance, ...(patch?.appearance ?? {}) }
    }),
    modelsList: async () => [{ provider: "openai", id: "gpt-5", label: "openai/gpt-5", reasoning: false }],
    projectConfigGet: async () => ({ defaultModel: "openai/gpt-5", defaultPermissionMode: "auto" }),
    projectConfigUpdate: async ({ patch }) => ({
      defaultModel: patch.defaultModel ?? "openai/gpt-5",
      defaultPermissionMode: patch.defaultPermissionMode ?? "auto"
    }),
    projectsList: async () => [{ path: "/repo-a", name: "Repo A", pinned: false }],
    projectsAdd: async ({ path: p, name }) => ({
      project: { path: p, name: name || "Added" },
      projects: [{ path: p, name: name || "Added" }]
    }),
    projectsUpdate: async ({ name }) => [{ path: "/repo-a", name: name || "Repo A" }],
    projectsRemove: async () => [],
    harnessSnapshot: async () => ({ status: "ok" }),
    memoryStats: async () => ({ nodes: 2 }),
    memoryGraph: async () => ({ nodes: [], edges: [] }),
    approvalsList: async () => [{ id: "ap-1", sessionId: "s-1", toolName: "bash", summary: "ls", risk: "medium", status: "pending", createdAt: new Date().toISOString() }],
    approvalsResolve: async (p) => {
      mockApiCalls.push(["approvalsResolve", p]);
      return { ok: true };
    },
    sessionApprovalRulesList: async () => [
      { id: "r1", signature: "bash:ls", toolName: "bash", createdAt: new Date().toISOString() }
    ],
    sessionApprovalRulesRevoke: async () => ({ ok: true, removed: 1, rules: [] }),
    companionOverview: async () => ({ queue: [] }),
    companionSubmitTask: async (p) => ({ task: { id: "t1", ...p }, overview: { queue: [p] } }),
    memorySearch: async () => [{ id: "m1", title: "Hit" }],
    scheduledList: async () => [{ id: "sch-1", name: "Daily", enabled: true }],
    scheduledUpsert: async () => [{ id: "sch-1", name: "Daily", enabled: true }],
    scheduledDelete: async () => [],
    scheduledRunNow: async () => ({ ok: true, skipped: false }),
    fsRead: async ({ relPath }) => ({ relPath, content: "refreshed-content\n", truncated: false, totalBytes: 18 })
  };

  const classSet = new Set();
  globalThis.localStorage = storageMock;
  globalThis.document = {
    documentElement: {
      lang: "zh-CN",
      dataset: {},
      style: { setProperty: () => {}, removeProperty: () => {} },
      classList: {
        add: (c) => classSet.add(c),
        remove: (c) => classSet.delete(c),
        toggle: (c, force) => (force ? classSet.add(c) : classSet.delete(c)),
        contains: (c) => classSet.has(c)
      }
    }
  };
  globalThis.window = {
    equaxis: mockApi,
    localStorage: storageMock,
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
  };

  t.after(() => {
    globalThis.window = prevWindow;
    globalThis.document = prevDoc;
    globalThis.localStorage = prevStorage;
  });

  // 1. governance-slice via useDesktopStore
  ui.useDesktopStore.setState({ cwd: "/repo-a", activeSessionId: "s-1" });
  const store = ui.useDesktopStore.getState();

  const updRes = await store.checkUpdates("beta");
  assert.equal(updRes.hasUpdate, true);
  assert.equal(ui.useDesktopStore.getState().updateStatus.channel, "beta");

  await store.updateSettings({ appearance: { theme: "dark", locale: "en" } });
  assert.equal(ui.useDesktopStore.getState().locale, "en");
  assert.equal(classSet.has("dark"), true);

  await store.refreshModels("/repo-a");
  assert.equal(ui.useDesktopStore.getState().models.length, 1);

  await store.refreshProjects();
  assert.equal(ui.useDesktopStore.getState().registeredProjects.length, 1);
  await store.refreshGovernance("/repo-a");
  assert.equal(ui.useDesktopStore.getState().approvals.length, 1);
  assert.equal(ui.useDesktopStore.getState().sessionApprovalRules.length, 1);

  await store.resolveApproval("ap-1", "approve");
  assert.equal(mockApiCalls.length, 1);
  await store.revokeSessionApprovalRule({ id: "r1" });
  assert.equal(ui.useDesktopStore.getState().sessionApprovalRules.length, 0);

  const compTask = await store.submitCompanionTask({
    teammate: "architect",
    instruction: "review",
    priority: "normal"
  });
  assert.equal(compTask.id, "t1");
  await store.searchMemory("auth");
  assert.equal(ui.useDesktopStore.getState().memoryResults.length, 1);
  await store.refreshScheduled();
  assert.equal(ui.useDesktopStore.getState().scheduledTasks.length, 1);

  // 2. ChangesDiffHelpers 纯函数 + Checkpoint/Store 集成
  const cpTime = ui.formatCheckpointTime("2026-01-01T12:05:09.000Z");
  assert.match(cpTime, /^\d{2}:05:09$/);

  const rows = ui.buildSplitRows([
    { type: "context", oldLine: 1, newLine: 1, content: "const a = 1;" },
    { type: "del", oldLine: 2, newLine: null, content: "const b = 2;" },
    { type: "add", oldLine: null, newLine: 2, content: "const b = 3;" },
    { type: "add", oldLine: null, newLine: 3, content: "const c = 4;" }
  ]);
  assert.equal(rows.length, 3);
  assert.equal(rows[1].left.content, "const b = 2;");
  assert.equal(rows[1].right.content, "const b = 3;");
  assert.equal(rows[2].left, null);
  assert.equal(rows[2].right.content, "const c = 4;");

  const rawFiles = [
    {
      path: "src/app.ts",
      status: "modified",
      added: 1,
      removed: 1,
      binary: false,
      hunks: [
        {
          header: "@@ -1,2 +1,2 @@",
          oldStart: 1,
          oldLines: 2,
          newStart: 1,
          newLines: 2,
          lines: [
            { type: "add", oldLine: null, newLine: 1, content: "   " },
            { type: "add", oldLine: null, newLine: 2, content: "needleLine()" }
          ]
        }
      ]
    }
  ];
  const filtered = ui.filterProcessedDiffFiles(rawFiles, "needle", true);
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].hunks[0].lines.length, 1);

  const bigFile = {
    path: "big.ts",
    status: "modified",
    added: 500,
    removed: 0,
    binary: false,
    hunks: []
  };
  assert.equal(ui.collectInitialCollapsedFiles([rawFiles[0], bigFile])["big.ts"], true);
  assert.equal(ui.resolveEffectiveFileListPosition("auto", 600), "left");
  assert.equal(ui.resolveEffectiveFileListPosition("auto", 400), "top");
  assert.equal(ui.formatFileListPosLabel("auto", true), "自动");

  // Checkpoint preview + execute + rewind store sync + refreshPreviewFileAfterRestore
  ui.useDesktopStore.setState({
    cwd: "/repo-a",
    previewFile: { relPath: "src/app.ts", content: "old", truncated: false, totalBytes: 3 },
    editorDrafts: {},
    editorDirty: {},
    sessions: [{ id: "s-1", path: "/s1.jsonl", cwd: "/repo-a", name: "S1", createdAt: "", updatedAt: "", messageCount: 2, firstMessage: "", isRunning: false, permissionMode: "default" }],
    messagesBySession: {
      "s-1": [
        { id: "u1", role: "user", text: "first", timestamp: 1000 },
        { id: "u2", role: "user", text: "second", timestamp: 5000 }
      ]
    }
  });
  const cpMeta = { id: "cp-1", createdAt: new Date(3000).toISOString(), label: "snap" };
  const previewImpact = await ui.previewCheckpointRestoreImpact({
    mode: "code_and_chat",
    cwd: "/repo-a",
    checkpoint: cpMeta,
    sessionMessages: ui.useDesktopStore.getState().messagesBySession["s-1"],
    api: {
      checkpointRestore: async () => ({ ok: true, id: "cp-1", dryRun: true, restoredFiles: ["src/app.ts"], removedFiles: [] })
    }
  });
  assert.equal(previewImpact.removedMessagesCount, 1);
  assert.equal(previewImpact.removedTurnsCount, 1);

  await ui.refreshPreviewFileAfterRestore("/repo-a");
  assert.equal(ui.useDesktopStore.getState().previewFile.content, "refreshed-content\n");

  const execRes = await ui.executeCheckpointRestore({
    mode: "code_and_chat",
    cwd: "/repo-a",
    checkpoint: cpMeta,
    activeSessionId: "s-1",
    refreshGit: async () => {},
    api: {
      checkpointRestore: async () => ({ ok: true, id: "cp-1", dryRun: false, restoredFiles: ["src/app.ts"], removedFiles: [] }),
      sessionRewind: async () => ({ ok: true })
    }
  });
  assert.equal(execRes.ok, true);
  assert.equal(ui.useDesktopStore.getState().messagesBySession["s-1"].length, 1);

  // web-crawler 在 dontAsk 下不再硬编码拦截，plan 与 dontAsk 均允许只读 SSRF 防护联网
  assert.equal(ui.defaultDecisionForConnector("web-crawler", "dontAsk"), "allow");
  assert.equal(ui.defaultDecisionForConnector("companion", "dontAsk"), "block");
  assert.equal(ui.defaultDecisionForConnector("web-crawler", "plan"), "allow");
  const mappedDraft = ui.configToDraft({
    projectPath: "/repo-a",
    exists: true,
    equaxisConfigPath: "/repo-a/.pi/equaxis.json",
    piSettingsPath: "/repo-a/.pi/settings.json",
    hasEquaxisConfig: true,
    hasPiSettings: false,
    instructions: "",
    defaultProvider: "",
    defaultModel: "",
    defaultPermissionMode: "",
    runtimeProfile: "full",
    reliabilityMode: "enforce",
    sandboxNetworkPolicy: "full",
    sandboxNetworkAllowedHosts: ["github.com"],
    sandboxNetworkAllowTunFakeIp: "dns",
    workspaceTrusted: true,
    worktreeEnabled: true,
    worktreeLocation: "project-local",
    env: [],
    availableModels: []
  });
  assert.equal(mappedDraft.sandboxNetworkPolicy, "full");
  assert.deepEqual(mappedDraft.sandboxNetworkAllowedHosts, ["github.com"]);
  assert.equal(mappedDraft.sandboxNetworkAllowTunFakeIp, "dns");
});
