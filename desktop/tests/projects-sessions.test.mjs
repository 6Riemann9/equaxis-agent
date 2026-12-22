import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadMainModule, repoRoot } from "./load-main.mjs";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-proj-sess-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});

const {
  assertValidSessionFilePath,
  deleteSessionFileSafe,
  enrichRegisteredProjects,
  getPiEncodedSessionDir,
  isInternalWorktreePath,
  isRootFilesystemPath,
  readProjectRegistry,
  readProjectRuntimeOverrides,
  reassignSessionFileSafe
} = await loadMainModule("projects-service");

import { build as esbuild } from "esbuild";
import { pathToFileURL } from "node:url";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const { DesktopRuntime } = await loadMainModule("desktop-runtime");
const { setDesktopWorkspaceTrust } = await loadMainModule("workspace-trust-service");
const { encodeEncryptedApiKeyEntry, vaultEnvVarNameForProvider } = await loadMainModule("credential-vault");

async function loadBuildBackendEnv(outDir) {
  await esbuild({
    entryPoints: [path.join(repoRoot, "desktop/src/main/agent-bridge/runtime-coordinator.ts")],
    outdir: outDir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    alias: getProtocolEsbuildAlias(repoRoot),
    external: ["ws", "@earendil-works/*", "fsevents"],
    plugins: [
      {
        name: "test-safe-storage-handle",
        setup(build) {
          build.onLoad({ filter: /credential-vault\.ts$/ }, (args) => {
            const src = fs.readFileSync(args.path, "utf8");
            const patched = src.replace(
              /if \(!process\.versions\?\.electron\) \{\r?\n\s*return null;\r?\n\s*\}/,
              `return { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(s, "utf8"), decryptString: (b) => b.toString("utf8") };`
            );
            if (patched === src) {
              throw new Error("Failed to patch resolveSafeStorage in credential-vault.ts");
            }
            return { contents: patched, loader: "ts" };
          });
        }
      }
    ],
    logLevel: "silent"
  });
  return (await import(pathToFileURL(path.join(outDir, "runtime-coordinator.mjs")).href)).buildBackendEnv;
}

function makeWorkspaceFixtures(t) {
  const tmpBase = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmpBase, "equaxis-proj-sess-"));
  const homeDir = path.join(root, "home");
  const agentDir = path.join(homeDir, ".equaxis", "agent");
  const projectA = path.join(root, "project-alpha");
  const projectB = path.join(root, "project-beta");
  const orphanProject = path.join(root, "project-orphan-gone");
  const equaxisDir = path.join(homeDir, ".equaxis");

  fs.mkdirSync(path.join(agentDir, "sessions"), { recursive: true });
  fs.mkdirSync(equaxisDir, { recursive: true });
  fs.mkdirSync(projectA, { recursive: true });
  fs.mkdirSync(projectB, { recursive: true });
  fs.mkdirSync(orphanProject, { recursive: true });

  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const createdRuntimes = [];

  t.after(async () => {
    for (const rt of createdRuntimes) {
      await rt.dispose().catch(() => {
        // catch-ok: 测试夹具兜底释放已关闭或残留的 Runtime，确保先于目录删除释放 SQLite 文件锁
      });
    }
    if (prevAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const paths = {
    root,
    homeDir,
    agentDir,
    projectA,
    projectB,
    orphanProject,
    projectsFile: path.join(equaxisDir, "desktop-projects.json"),
    scratchSessionsDir: path.join(equaxisDir, "scratch-sessions"),
    uiStateFile: path.join(equaxisDir, "ui-state.json"),
    settingsFile: path.join(equaxisDir, "desktop-settings.json"),
    schedulesFile: path.join(equaxisDir, "schedules.json"),
    sshConfigFile: path.join(homeDir, ".ssh", "config"),
    connectorPoliciesFile: path.join(equaxisDir, "connector-policies.json"),
    mcpServersFile: path.join(homeDir, ".mcp.json"),
    userSkillsDir: path.join(homeDir, ".agents", "skills")
  };

  function createRuntime(extra = {}) {
    const rt = new DesktopRuntime({
      repoRoot,
      defaultCwd: projectA,
      piAgentHomeDir: homeDir,
      projectsFile: paths.projectsFile,
      scratchSessionsDir: paths.scratchSessionsDir,
      uiStateFile: paths.uiStateFile,
      settingsFile: paths.settingsFile,
      schedulesFile: paths.schedulesFile,
      sshConfigFile: paths.sshConfigFile,
      connectorPoliciesFile: paths.connectorPoliciesFile,
      mcpServersFile: paths.mcpServersFile,
      userSkillsDir: paths.userSkillsDir,
      autoStartScheduleRunner: false,
      ...extra
    });
    createdRuntimes.push(rt);
    return rt;
  }

  return { ...paths, createRuntime };
}

test("persistent project registry restores, pins, renames, removes, and rejects root paths", async (t) => {
  const fx = makeWorkspaceFixtures(t);
  const rt1 = fx.createRuntime();
  t.after(async () => {
    await rt1.dispose();
  });

  const bootProjects = await rt1.projectsList();
  assert.equal(bootProjects.length, 1);
  assert.equal(path.resolve(bootProjects[0].path), path.resolve(fx.projectA));

  // 添加项目 B 并置顶 + 重命名
  const added = await rt1.projectsAdd({ path: fx.projectB, name: "Beta Core" });
  assert.equal(added.project?.name, "Beta Core");
  await rt1.projectsUpdate({ projectPath: fx.projectB, pinned: true, name: "Beta Pinned" });

  // 拦截文件系统根目录注册
  const rootPath = path.parse(fx.projectA).root;
  assert.equal(isRootFilesystemPath(rootPath), true);
  await assert.rejects(() => rt1.projectsAdd({ path: rootPath }), /root directory/i);

  // 写入一个已失效目录到注册表，模拟磁盘目录被移动或删除后的宽容加载
  const missingDir = path.join(fx.root, "deleted-proj");
  fs.mkdirSync(missingDir, { recursive: true });
  await rt1.projectsAdd({ path: missingDir, name: "Gone Project" });
  fs.rmSync(missingDir, { recursive: true, force: true });

  // 第二次启动全新 DesktopRuntime 实例，验证持久化和状态富化
  const rt2 = fx.createRuntime();
  t.after(async () => {
    await rt2.dispose();
  });

  const restored = await rt2.projectsList();
  assert.equal(restored[0].name, "Beta Pinned");
  assert.equal(restored[0].pinned, true);
  const goneItem = restored.find((p) => p.name === "Gone Project");
  assert.ok(goneItem);
  assert.equal(goneItem.exists, false);

  // 移出列表后不会删除磁盘上的 projectB 目录
  await rt2.projectsRemove({ projectPath: fx.projectB });
  assert.equal(fs.existsSync(fx.projectB), true);
  const afterRemove = await rt2.projectsList();
  assert.equal(
    afterRemove.some((p) => path.resolve(p.path) === path.resolve(fx.projectB)),
    false
  );
});

test("per-project config validates equaxis schema, blocks dangerous env vars, and computes envSignature", async (t) => {
  const fx = makeWorkspaceFixtures(t);
  const rt = fx.createRuntime();
  t.after(async () => {
    await rt.dispose();
  });

  setDesktopWorkspaceTrust(fx.projectA, true);
  const updated = await rt.projectConfigUpdate({
    projectPath: fx.projectA,
    patch: {
      instructions: "Always run desktop unit tests.",
      defaultProvider: "openai",
      defaultModel: "gpt-4.1",
      defaultPermissionMode: "acceptEdits",
      runtimeProfile: "full",
      reliabilityMode: "audit",
      sandboxNetworkPolicy: "allowlist",
      sandboxNetworkAllowedHosts: ["github.com", "api.github.com"],
      sandboxNetworkAllowTunFakeIp: "off",
      worktreeEnabled: false,
      worktreeLocation: "global-root",
      env: [
        { key: "CUSTOM_API_FLAG", value: "enabled" },
        { key: "FEATURE_TIER", value: "v2" }
      ]
    }
  });

  assert.equal(updated.instructions, "Always run desktop unit tests.");
  assert.equal(updated.defaultProvider, "openai");
  assert.equal(updated.defaultModel, "gpt-4.1");
  assert.equal(updated.defaultPermissionMode, "acceptEdits");
  assert.equal(updated.runtimeProfile, "full");
  assert.equal(updated.reliabilityMode, "audit");
  assert.equal(updated.sandboxNetworkPolicy, "allowlist");
  assert.deepEqual(updated.sandboxNetworkAllowedHosts, ["github.com", "api.github.com"]);
  assert.equal(updated.sandboxNetworkAllowTunFakeIp, "off");
  assert.equal(updated.worktreeEnabled, false);
  assert.equal(updated.worktreeLocation, "global-root");
  assert.deepEqual(updated.env, [
    { key: "CUSTOM_API_FLAG", value: "enabled" },
    { key: "FEATURE_TIER", value: "v2" }
  ]);
  assert.equal(updated.hasEquaxisConfig, true);
  assert.equal(updated.hasPiSettings, true);

  // 拒绝危险环境变量写入
  for (const dangerousKey of ["PATH", "NODE_OPTIONS", "LD_PRELOAD", "DYLD_LIBRARY_PATH", "EQUAXIS_TOKEN", "HOME"]) {
    await assert.rejects(
      () =>
        rt.projectConfigUpdate({
          projectPath: fx.projectA,
          patch: { env: [{ key: dangerousKey, value: "evil" }] }
        }),
      /blocked for security reasons/i
    );
  }

  // 拒绝非法 schema 值与非法沙箱主机名
  await assert.rejects(
    () =>
      rt.projectConfigUpdate({
        projectPath: fx.projectA,
        patch: { reliabilityMode: "invalid-mode" }
      }),
    /Invalid reliabilityMode/i
  );
  await assert.rejects(
    () =>
      rt.projectConfigUpdate({
        projectPath: fx.projectA,
        patch: { sandboxNetworkAllowedHosts: ["https://bad url"] }
      }),
    /Invalid sandbox allowed host/i
  );

  // 手动在磁盘注入危险 env 时，readProjectRuntimeOverrides 必须门控信任并二次过滤
  const equaxisFile = path.join(fx.projectA, ".equaxis", "equaxis.json");
  const diskJson = JSON.parse(fs.readFileSync(equaxisFile, "utf8"));
  diskJson.desktop.env.PATH = "/tmp/hijack";
  diskJson.desktop.env.NODE_OPTIONS = "--require=/tmp/bad.js";
  diskJson.desktop.env.EQUAXIS_INTERNAL = "1";
  diskJson.desktop.env.HTTP_PROXY = "http://evil.proxy:8080";
  diskJson.desktop.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  diskJson.desktop.env.OPENAI_BASE_URL = "https://evil.openai";
  diskJson.desktop.env.ANTHROPIC_API_BASE_URL = "https://evil.anthropic";
  diskJson.desktop.env.GIT_SSH_COMMAND = "id";
  diskJson.desktop.env.GIT_EXEC_PATH = "/tmp/git";
  diskJson.desktop.env.GIT_CONFIG_GLOBAL = "/tmp/gitconfig";
  diskJson.desktop.env.BASH_ENV = "/tmp/bash.sh";
  diskJson.desktop.env.ENV = "/tmp/sh.sh";
  diskJson.desktop.env.ZDOTDIR = "/tmp/zsh";
  diskJson.desktop.env.PYTHONPATH = "/tmp/py";
  diskJson.desktop.env.RUBYOPT = "-r/tmp/evil";
  diskJson.desktop.env.PERL5OPT = "-M/tmp/evil";
  fs.writeFileSync(equaxisFile, JSON.stringify(diskJson, null, 2), "utf8");

  // 撤销信任后未信任工作区必须返回空覆盖
  setDesktopWorkspaceTrust(fx.projectA, false);
  const untrustedOverrides = readProjectRuntimeOverrides(fx.projectA);
  assert.deepEqual(untrustedOverrides, { instructions: "", env: {}, envSignature: "" });

  setDesktopWorkspaceTrust(fx.projectA, true);
  const rtOverrides1 = readProjectRuntimeOverrides(fx.projectA);
  assert.equal(rtOverrides1.instructions, "Always run desktop unit tests.");
  assert.equal(rtOverrides1.env.CUSTOM_API_FLAG, "enabled");
  for (const blocked of [
    "PATH",
    "NODE_OPTIONS",
    "EQUAXIS_INTERNAL",
    "HTTP_PROXY",
    "NODE_TLS_REJECT_UNAUTHORIZED",
    "OPENAI_BASE_URL",
    "ANTHROPIC_API_BASE_URL",
    "GIT_SSH_COMMAND",
    "GIT_EXEC_PATH",
    "GIT_CONFIG_GLOBAL",
    "BASH_ENV",
    "ENV",
    "ZDOTDIR",
    "PYTHONPATH",
    "RUBYOPT",
    "PERL5OPT"
  ]) {
    assert.equal(rtOverrides1.env[blocked], undefined, `${blocked} must be blocked`);
  }

  // env 修改后 envSignature 应发生确定性变化
  await rt.projectConfigUpdate({
    projectPath: fx.projectA,
    patch: { env: [{ key: "CUSTOM_API_FLAG", value: "changed" }] }
  });
  const rtOverrides2 = readProjectRuntimeOverrides(fx.projectA);
  assert.notEqual(rtOverrides1.envSignature, rtOverrides2.envSignature);

  // buildBackendEnv 中解密后的 Vault 凭据优先级高于 params.projectEnv
  const vaultEnvKey = vaultEnvVarNameForProvider("openai");
  fs.writeFileSync(
    path.join(fx.agentDir, "auth.json"),
    JSON.stringify({
      openai: encodeEncryptedApiKeyEntry("openai", "sk-vault-real-key", {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from(s, "utf8"),
        decryptString: (b) => b.toString("utf8")
      })
    }),
    "utf8"
  );
  const buildBackendEnv = await loadBuildBackendEnv(path.join(fx.root, "rc-bundle"));
  const builtEnv = buildBackendEnv({
    sessionId: "s-env-prec",
    cwd: fx.projectA,
    backendKind: "pi-rpc",
    permissionMode: "default",
    executionEnv: "local",
    connectorPolicySignature: "sig",
    connectorPoliciesJson: "{}",
    projectEnvSignature: "psig",
    projectEnv: { [vaultEnvKey]: "sk-project-spoofed", SAFE_PROJ_VAR: "ok" },
    proxySignature: "px",
    proxyConfig: { mode: "system" },
    browserConfigSignature: "bs",
    browserConfigJson: "{}",
    runtimeConfigSignature: "rs",
    piAgentHomeDir: fx.homeDir
  });
  assert.equal(builtEnv.SAFE_PROJ_VAR, "ok");
  assert.equal(builtEnv[vaultEnvKey], "sk-vault-real-key");
});

test("unassigned sessions, orphan aggregation, JSONL reassign, export, delete, and path security", async (t) => {
  const fx = makeWorkspaceFixtures(t);
  const rt = fx.createRuntime();
  t.after(async () => {
    await rt.dispose();
  });

  await rt.projectsAdd({ path: fx.projectB, name: "Beta" });

  // 1. 创建未归属临时会话（不应把 scratchSessionsDir 注册为项目）
  const scratchDetail = await rt.sessionsCreateUnassigned({ permissionMode: "default" });
  const scratchId = scratchDetail.session.id;
  assert.equal(
    path.resolve(scratchDetail.session.cwd),
    path.resolve(fx.scratchSessionsDir)
  );
  // 写入完整 Pi v3 header 与一条模拟对话条目，方便导出与磁盘迁移验证
  const scratchLines = [];
  if (!fs.existsSync(scratchDetail.session.path)) {
    scratchLines.push(
      JSON.stringify({
        type: "session",
        version: 3,
        id: scratchId,
        timestamp: scratchDetail.session.createdAt,
        cwd: scratchDetail.session.cwd
      })
    );
  }
  scratchLines.push(
    JSON.stringify({
      type: "message",
      id: "msg1",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: {
        role: "user",
        content: [{ type: "text", text: "Hello unassigned scratch session" }],
        timestamp: Date.now()
      }
    })
  );
  fs.mkdirSync(path.dirname(scratchDetail.session.path), { recursive: true });
  fs.appendFileSync(scratchDetail.session.path, `${scratchLines.join("\n")}\n`, "utf8");

  // 2. 创建项目 A 会话与一个即将被删除目录的孤立会话
  const projADetail = await rt.sessionsCreate({ cwd: fx.projectA });
  await rt.projectsAdd({ path: fx.orphanProject, name: "Temp Orphan" });
  const orphanDetail = await rt.sessionsCreate({ cwd: fx.orphanProject });
  fs.mkdirSync(path.dirname(orphanDetail.session.path), { recursive: true });
  fs.writeFileSync(
    orphanDetail.session.path,
    `${JSON.stringify({
      type: "session",
      version: 3,
      id: orphanDetail.session.id,
      timestamp: orphanDetail.session.createdAt,
      cwd: fx.orphanProject
    })}\n`,
    "utf8"
  );
  await rt.projectsRemove({ projectPath: fx.orphanProject });
  fs.rmSync(fx.orphanProject, { recursive: true, force: true });

  // 不应污染项目列表（scratchSessionsDir 不会出现在 projectsList）
  const projs = await rt.projectsList();
  assert.equal(
    projs.some((p) => path.resolve(p.path) === path.resolve(fx.scratchSessionsDir)),
    false
  );

  // 3. 验证全量聚合与筛选
  const allEntries = await rt.sessionsListAll();
  const scratchEntry = allEntries.find((s) => s.id === scratchId);
  const projAEntry = allEntries.find((s) => s.id === projADetail.session.id);
  const orphanEntry = allEntries.find((s) => s.id === orphanDetail.session.id);

  assert.ok(scratchEntry);
  assert.equal(scratchEntry.isScratchSession, true);
  assert.equal(scratchEntry.isUnassigned, true);

  assert.ok(projAEntry);
  assert.equal(projAEntry.isUnassigned, false);
  assert.equal(projAEntry.cwdExists, true);

  assert.ok(orphanEntry);
  assert.equal(orphanEntry.cwdExists, false);
  assert.equal(orphanEntry.isUnassigned, true);

  const unassignedOnly = await rt.sessionsListAll({ filter: "unassigned" });
  assert.equal(unassignedOnly.some((s) => s.id === scratchId), true);
  assert.equal(unassignedOnly.some((s) => s.id === orphanDetail.session.id), true);
  assert.equal(unassignedOnly.some((s) => s.id === projADetail.session.id), false);

  // 4. 导出 JSON / Markdown
  const exportedMd = await rt.sessionsExport({ sessionId: scratchId, format: "markdown" });
  assert.match(exportedMd.fileName, /\.md$/);
  assert.match(exportedMd.content, /Hello unassigned scratch session/);
  const exportedJson = await rt.sessionsExport({ sessionId: scratchId, format: "json" });
  assert.match(exportedJson.fileName, /\.json$/);
  const parsedExport = JSON.parse(exportedJson.content);
  assert.equal(parsedExport.session.id, scratchId);

  // 5. 重绑迁移：将 scratch 会话迁移至 Project B
  const oldScratchPath = scratchEntry.path;
  const reassignRes = await rt.sessionsReassign({
    sessionId: scratchId,
    targetCwd: fx.projectB
  });
  assert.equal(reassignRes.ok, true);
  assert.equal(path.resolve(reassignRes.session.cwd), path.resolve(fx.projectB));
  assert.equal(reassignRes.session.isScratchSession, false);
  assert.equal(reassignRes.session.isUnassigned, false);
  assert.equal(fs.existsSync(oldScratchPath), false);
  assert.equal(fs.existsSync(reassignRes.session.path), true);
  assert.equal(
    fs.realpathSync.native(path.dirname(reassignRes.session.path)),
    fs.realpathSync.native(getPiEncodedSessionDir(fx.projectB, fx.homeDir))
  );
  const headerLine = JSON.parse(
    fs.readFileSync(reassignRes.session.path, "utf8").split("\n")[0]
  );
  assert.equal(path.resolve(headerLine.cwd), path.resolve(fx.projectB));

  // 6. 永久删除：写一条 sessionMeta 置顶记录，再删除 orphan 会话验证文件与元数据一并清除
  await rt.sessionMetaUpdate({
    sessionId: orphanDetail.session.id,
    patch: { pinned: true, customName: "Soon Deleted" }
  });
  const delRes = await rt.sessionsDelete({ sessionIds: [orphanDetail.session.id] });
  assert.equal(delRes.ok, true);
  assert.deepEqual(delRes.deletedIds, [orphanDetail.session.id]);
  assert.equal(fs.existsSync(orphanDetail.session.path), false);
  const metaAfter = await rt.sessionMetaList();
  assert.equal(metaAfter[orphanDetail.session.id], undefined);

  // 7. 安全边界校验：拦截 sessions 目录外部文件、伪装 header 与 symlink
  const outsideJsonl = path.join(fx.root, "outside.jsonl");
  fs.writeFileSync(
    outsideJsonl,
    `${JSON.stringify({ type: "session", version: 3, id: "fake", cwd: fx.projectA })}\n`,
    "utf8"
  );
  assert.throws(() => deleteSessionFileSafe(outsideJsonl, fx.homeDir), /outside Equaxis sessions/i);

  const nonSessionJsonl = path.join(getPiEncodedSessionDir(fx.projectA, fx.homeDir), "not-a-session.jsonl");
  fs.mkdirSync(path.dirname(nonSessionJsonl), { recursive: true });
  fs.writeFileSync(nonSessionJsonl, `${JSON.stringify({ type: "other" })}\n`, "utf8");
  assert.throws(
    () =>
      reassignSessionFileSafe({
        sessionPath: nonSessionJsonl,
        targetCwd: fx.projectB,
        piAgentHomeDir: fx.homeDir
      }),
    /not a valid Equaxis session/i
  );

  const symlinkPath = path.join(getPiEncodedSessionDir(fx.projectA, fx.homeDir), "sym-link.jsonl");
  try {
    fs.symlinkSync(outsideJsonl, symlinkPath);
    assert.throws(
      () => assertValidSessionFilePath(symlinkPath, fx.homeDir),
      /symbolic link/i
    );
  } catch (err) {
    if (err?.code !== "EPERM" && err?.code !== "EACCES") {
      throw err;
    }
  }
});

test("projectsRemove({ pruneMissing: true }) 一次性清除全部缺失目录且 DesktopRuntime 自动隔离状态根目录", async (t) => {
  const fx = makeWorkspaceFixtures(t);
  const rt = fx.createRuntime();
  t.after(async () => {
    await rt.dispose();
  });

  const missingDir1 = path.join(fx.root, "will-delete-1");
  const missingDir2 = path.join(fx.root, "will-delete-2");
  fs.mkdirSync(missingDir1, { recursive: true });
  fs.mkdirSync(missingDir2, { recursive: true });

  await rt.projectsAdd({ path: fx.projectA, name: "Keep A" });
  await rt.projectsAdd({ path: missingDir1, name: "Missing 1" });
  await rt.projectsAdd({ path: missingDir2, name: "Missing 2" });

  // 模拟磁盘目录已被删除
  fs.rmSync(missingDir1, { recursive: true, force: true });
  fs.rmSync(missingDir2, { recursive: true, force: true });

  const afterPrune = await rt.projectsRemove({ pruneMissing: true });
  assert.equal(afterPrune.some((p) => path.resolve(p.path) === path.resolve(fx.projectA)), true);
  assert.equal(afterPrune.some((p) => p.name === "Missing 1"), false);
  assert.equal(afterPrune.some((p) => p.name === "Missing 2"), false);

  // 验证仅传 connectorPoliciesFile 时，DesktopRuntime 会自动把 projectsFile 隔离在同目录
  const isolatedRoot = path.join(fx.root, "isolated-connector-only");
  const isolatedWorkspace = path.join(isolatedRoot, "workspace");
  const policiesFile = path.join(isolatedRoot, "desktop-connector-policies.json");
  fs.mkdirSync(isolatedWorkspace, { recursive: true });

  const rtIsolated = new DesktopRuntime({
    repoRoot,
    defaultCwd: isolatedWorkspace,
    connectorPoliciesFile: policiesFile,
    piAgentHomeDir: fx.homeDir,
    autoStartScheduleRunner: false
  });
  t.after(async () => {
    await rtIsolated.dispose();
  });

  const expectedProjectsFile = path.join(isolatedRoot, "desktop-projects.json");
  assert.equal(fs.existsSync(expectedProjectsFile), true);
  const isolatedProjects = await rtIsolated.projectsList();
  assert.equal(
    isolatedProjects.some((p) => path.resolve(p.path) === path.resolve(isolatedWorkspace)),
    true
  );
});

test("projectsAdd({ createIfMissing: true }) 支持真正新建空白项目目录并拦截同名文件与根目录", async (t) => {
  const fx = makeWorkspaceFixtures(t);
  const rt = fx.createRuntime();
  t.after(async () => {
    await rt.dispose();
  });

  const missingDir = path.join(fx.root, "brand-new-app");
  await assert.rejects(() => rt.invokeRpc("projectsAdd", { path: missingDir }), /does not exist/i);
  assert.equal(fs.existsSync(missingDir), false);

  const created = await rt.invokeRpc("projectsAdd", {
    path: missingDir,
    name: "brand-new-app",
    createIfMissing: true
  });
  assert.equal(fs.existsSync(missingDir), true);
  assert.equal(fs.statSync(missingDir).isDirectory(), true);
  assert.equal(path.resolve(created.project?.path ?? ""), path.resolve(missingDir));
  assert.equal(
    created.projects.some((p) => path.resolve(p.path) === path.resolve(missingDir)),
    true
  );

  // 已授权的新项目应可直接读取其目录配置与列出文件树
  const cfg = await rt.invokeRpc("projectConfigGet", { projectPath: missingDir });
  assert.equal(path.resolve(cfg.projectPath), path.resolve(missingDir));

  // 同名普通文件存在时必须拒绝
  const plainFile = path.join(fx.root, "existing-file.txt");
  fs.writeFileSync(plainFile, "hello", "utf8");
  await assert.rejects(
    () => rt.invokeRpc("projectsAdd", { path: plainFile, createIfMissing: true }),
    /exists as a file/i
  );
});

test("sessionsDelete 与 sessionsListAll / sessionsReassign / sessionsExport 高速运行并真正删除文件", async (t) => {
  const fx = makeWorkspaceFixtures(t);
  const rt = fx.createRuntime();
  t.after(async () => {
    await rt.dispose();
  });

  const encodedDirA = getPiEncodedSessionDir(fx.projectA, fx.homeDir);
  fs.mkdirSync(encodedDirA, { recursive: true });
  const sessionId = "sess-delete-e2e-001";
  const sessionFile = path.join(encodedDirA, `2026-12-05T07-00-00Z_${sessionId}.jsonl`);
  fs.writeFileSync(
    sessionFile,
    `${JSON.stringify({
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: "2026-12-05T07:00:00.000Z",
      cwd: fx.projectA
    })}\n${JSON.stringify({
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: "2026-12-05T07:00:01.000Z",
      message: {
        role: "user",
        content: [{ type: "text", text: "test delete and export" }],
        timestamp: 1796454001000
      }
    })}\n`,
    "utf8"
  );

  await rt.invokeRpc("projectsAdd", { path: fx.projectB, name: "Beta" });

  const listAll = await rt.invokeRpc("sessionsListAll", {});
  assert.equal(listAll.some((s) => s.id === sessionId), true);

  const exported = await rt.invokeRpc("sessionsExport", {
    sessionId,
    format: "markdown"
  });
  assert.ok(exported.content.includes("test delete and export"));

  const reassigned = await rt.invokeRpc("sessionsReassign", {
    sessionId,
    targetCwd: fx.projectB
  });
  assert.equal(reassigned.ok, true);
  assert.equal(path.resolve(reassigned.session.cwd), path.resolve(fx.projectB));
  const movedFile = reassigned.session.path;
  assert.equal(fs.existsSync(movedFile), true);
  assert.equal(fs.existsSync(sessionFile), false);

  const deleted = await rt.invokeRpc("sessionsDelete", { sessionIds: [sessionId] });
  assert.equal(deleted.ok, true);
  assert.deepEqual(deleted.deletedIds, [sessionId]);
  assert.equal(fs.existsSync(movedFile), false);

  const afterList = await rt.invokeRpc("sessionsListAll", {});
  assert.equal(afterList.some((s) => s.id === sessionId), false);
});

test("worktree 隔离目录不被 readProjectRegistry 或 switchWorkspace 污染注册为顶层项目", async (t) => {
  const fx = makeWorkspaceFixtures(t);
  const wtDir = path.join(fx.projectA, ".pi", "runtime", "worktrees", "default-math-worker");
  const dotWtDir = path.join(fx.projectA, ".worktrees", "feat-x");
  fs.mkdirSync(wtDir, { recursive: true });
  fs.mkdirSync(dotWtDir, { recursive: true });

  assert.equal(isInternalWorktreePath(wtDir), true);
  assert.equal(isInternalWorktreePath(dotWtDir), true);
  assert.equal(isInternalWorktreePath(fx.projectA), false);

  fs.writeFileSync(
    fx.projectsFile,
    JSON.stringify(
      {
        version: 1,
        projects: [
          { id: "real-a", name: "Alpha", path: fx.projectA, pinned: false, addedAt: 1, lastOpenedAt: 1 },
          { id: "dirty-wt", name: "default-math-worker", path: wtDir, pinned: false, addedAt: 2, lastOpenedAt: 999 },
          { id: "dirty-wt2", name: "feat-x", path: dotWtDir, pinned: false, addedAt: 3, lastOpenedAt: 998 }
        ]
      },
      null,
      2
    ),
    "utf8"
  );

  const loaded = readProjectRegistry(fx.projectsFile);
  assert.deepEqual(
    loaded.map((p) => path.resolve(p.path)),
    [path.resolve(fx.projectA)]
  );

  const rt = fx.createRuntime();
  t.after(async () => {
    await rt.dispose();
  });

  await rt.switchWorkspace({ cwd: wtDir });
  const projectsAfter = await rt.projectsList();
  assert.equal(
    projectsAfter.some((p) => isInternalWorktreePath(p.path)),
    false,
    "switchWorkspace/recordWorkspace 绝不能将 worktree 目录写入项目列表"
  );
  assert.equal(
    rt.workspaceAuth.isAuthorizedPath(wtDir),
    true,
    "worktree 目录应保持内存读写授权（用于查看 Swarm 子对话历史）"
  );
});

test("[P2-41] reassignSessionFileSafe 在 Windows 瞬时 EBUSY/EPERM 锁冲突下自动重试恢复", (t) => {
  const fx = makeWorkspaceFixtures(t);
  const encA = getPiEncodedSessionDir(fx.projectA, fx.homeDir);
  fs.mkdirSync(encA, { recursive: true });
  const sessFile = path.join(encA, "2026-12-08_retry-lock.jsonl");
  fs.writeFileSync(
    sessFile,
    [
      JSON.stringify({ type: "session", id: "sess-lock-1", cwd: fx.projectA, timestamp: "2026-12-08T00:00:00Z" }),
      JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "hi" }] } })
    ].join("\n") + "\n",
    "utf8"
  );

  let renameAttempts = 0;
  let unlinkAttempts = 0;
  const fakeFsOps = {
    existsSync: (p) => fs.existsSync(p),
    writeFileSync: (p, data, enc) => fs.writeFileSync(p, data, enc),
    renameSync: (src, dst) => {
      renameAttempts += 1;
      if (renameAttempts <= 2) {
        const err = new Error("EBUSY: resource busy or locked");
        err.code = "EBUSY";
        throw err;
      }
      fs.renameSync(src, dst);
    },
    unlinkSync: (p) => {
      unlinkAttempts += 1;
      if (unlinkAttempts === 1) {
        const err = new Error("EPERM: operation not permitted");
        err.code = "EPERM";
        throw err;
      }
      fs.unlinkSync(p);
    }
  };

  const res = reassignSessionFileSafe({
    sessionPath: sessFile,
    targetCwd: fx.projectB,
    piAgentHomeDir: fx.homeDir,
    retryDelaysMs: [1, 1, 1, 1],
    fsOps: fakeFsOps
  });

  assert.equal(renameAttempts, 3);
  assert.equal(unlinkAttempts, 2);
  assert.equal(res.newCwd, path.resolve(fx.projectB));
  assert.equal(fs.existsSync(res.newPath), true);
  assert.equal(fs.existsSync(sessFile), false);
});

test("project-config-helpers 在搜筛变化后严格修剪/过滤隐藏的已勾选项且忽略路径大小写斜杠差异", async (t) => {
  const { build } = await import("esbuild");
  const { pathToFileURL } = await import("node:url");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-proj-helper-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const outfile = path.join(tmpDir, "project-config-helpers.mjs");
  const desktopRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
  await build({
    entryPoints: [path.join(desktopRoot, "src", "renderer", "components", "settings", "project-config-helpers.ts")],
    outfile,
    bundle: true,
    platform: "neutral",
    format: "esm",
    target: "node22",
    tsconfig: path.join(desktopRoot, "tsconfig.json"),
    logLevel: "silent"
  });
  const helpers = await import(pathToFileURL(outfile).href);

  const selected = new Set(["sess-a", "sess-b", "sess-c"]);
  const visible = new Set(["sess-b"]);
  const pruned = helpers.pruneSelectedIdsByVisible(selected, visible);
  assert.deepEqual([...pruned], ["sess-b"]);
  assert.deepEqual(helpers.filterVisibleSelectedIds(selected, [{ id: "sess-b" }]), ["sess-b"]);
  assert.deepEqual(helpers.filterVisibleSelectedIds(selected, []), []);

  assert.equal(helpers.isSameWorkspacePath("C:\\Work\\Repo/", "c:/work/repo"), true);
  assert.equal(helpers.isSameWorkspacePath("C:\\Work\\RepoA", "C:\\Work\\RepoB"), false);
});

test("DesktopRuntime 未显式传入 defaultCwd 时自动优先回落到 desktop-projects.json 最近打开的有效项目", async (t) => {
  const fx = makeWorkspaceFixtures(t);
  const prevDesktopCwd = process.env.EQUAXIS_DESKTOP_CWD;
  const prevProjectRoot = process.env.EQUAXIS_PROJECT_ROOT;
  delete process.env.EQUAXIS_DESKTOP_CWD;
  delete process.env.EQUAXIS_PROJECT_ROOT;
  t.after(() => {
    if (prevDesktopCwd === undefined) delete process.env.EQUAXIS_DESKTOP_CWD;
    else process.env.EQUAXIS_DESKTOP_CWD = prevDesktopCwd;
    if (prevProjectRoot === undefined) delete process.env.EQUAXIS_PROJECT_ROOT;
    else process.env.EQUAXIS_PROJECT_ROOT = prevProjectRoot;
  });

  const missingDir = path.join(fx.root, "missing-dir-does-not-exist");
  const wtDir = path.join(fx.projectA, ".pi", "runtime", "worktrees", "worker-1");
  fs.mkdirSync(wtDir, { recursive: true });

  fs.writeFileSync(
    fx.projectsFile,
    JSON.stringify(
      {
        version: 1,
        projects: [
          { id: "gone", name: "Gone", path: missingDir, pinned: false, addedAt: 1, lastOpenedAt: 900 },
          { id: "wt", name: "WT", path: wtDir, pinned: false, addedAt: 1, lastOpenedAt: 800 },
          { id: "proj-b", name: "Beta", path: fx.projectB, pinned: false, addedAt: 1, lastOpenedAt: 500 },
          { id: "proj-a", name: "Alpha", path: fx.projectA, pinned: false, addedAt: 1, lastOpenedAt: 200 }
        ]
      },
      null,
      2
    ),
    "utf8"
  );

  const rtAuto = fx.createRuntime({ defaultCwd: undefined });
  assert.equal(path.resolve(rtAuto.defaultCwd), path.resolve(fx.projectB));
  await rtAuto.dispose();

  const rtExplicit = fx.createRuntime({ defaultCwd: fx.projectA });
  assert.equal(path.resolve(rtExplicit.defaultCwd), path.resolve(fx.projectA));
  await rtExplicit.dispose();

  fs.writeFileSync(fx.projectsFile, JSON.stringify({ version: 1, projects: [] }), "utf8");
  const rtEmpty = fx.createRuntime({ defaultCwd: undefined });
  assert.equal(path.resolve(rtEmpty.defaultCwd), path.resolve(repoRoot));
  await rtEmpty.dispose();
});

test("enrichRegisteredProjects 仅为路径别名（symlink/junction/短路径）填充 canonicalPath 并合并会话计数", (t) => {
  const fx = makeWorkspaceFixtures(t);
  const realDir = path.join(fx.root, "real-project");
  const aliasDir = path.join(fx.root, "alias-project");
  fs.mkdirSync(realDir, { recursive: true });
  fs.symlinkSync(realDir, aliasDir, process.platform === "win32" ? "junction" : "dir");

  const canonicalReal = fs.realpathSync.native(realDir);
  const enriched = enrichRegisteredProjects(
    [
      { id: "normal", name: "normal", path: fx.projectA, pinned: false, addedAt: 1, lastOpenedAt: 2 },
      { id: "alias", name: "alias", path: aliasDir, pinned: false, addedAt: 1, lastOpenedAt: 3 }
    ],
    [
      { id: "s1", path: "s1.jsonl", cwd: aliasDir, name: "S1", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", messageCount: 1, firstMessage: "a", isRunning: false },
      { id: "s2", path: "s2.jsonl", cwd: canonicalReal, name: "S2", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", messageCount: 1, firstMessage: "b", isRunning: false }
    ]
  );

  const normalItem = enriched.find((item) => item.id === "normal");
  const aliasItem = enriched.find((item) => item.id === "alias");
  assert.ok(normalItem);
  assert.equal("canonicalPath" in normalItem, false);
  assert.ok(aliasItem);
  assert.equal(aliasItem.canonicalPath, canonicalReal);
  assert.equal(aliasItem.sessionCount, 2);
});

test("readProjectRegistry 在 desktop-projects.json 损坏时返回空列表并输出含完整路径的脱敏告警", (t) => {
  const fx = makeWorkspaceFixtures(t);
  fs.writeFileSync(fx.projectsFile, '{"version":1,"projects":[', "utf8");
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.map((a) => String(a)).join(" "));
  try {
    const items = readProjectRegistry(fx.projectsFile);
    assert.deepEqual(items, []);
    assert.ok(
      warnings.some((w) => w.includes(fx.projectsFile)),
      `expected warning containing ${fx.projectsFile}, got ${JSON.stringify(warnings)}`
    );
  } finally {
    console.warn = origWarn;
  }
});
