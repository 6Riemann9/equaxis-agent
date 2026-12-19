import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const repoRoot = path.resolve(import.meta.dirname, "..");

function readUtf8(relPath) {
  return fs.readFileSync(path.join(repoRoot, relPath), "utf8");
}

test("desktop/package.json 与 playwright.config.ts 正确配置 Electron E2E 回归脚本", () => {
  const desktopPkg = JSON.parse(readUtf8("desktop/package.json"));
  assert.ok(
    typeof desktopPkg.devDependencies?.["@playwright/test"] === "string" &&
      desktopPkg.devDependencies["@playwright/test"].length > 0,
    "desktop/package.json devDependencies 必须包含 @playwright/test"
  );
  assert.equal(
    desktopPkg.scripts?.["test:e2e"],
    "playwright test --config=playwright.config.ts",
    "desktop/package.json scripts.test:e2e 必须指向 playwright.config.ts"
  );

  const pwConfig = readUtf8("desktop/playwright.config.ts");
  assert.match(pwConfig, /testDir\s*:\s*["']\.\/tests\/e2e["']/);
  assert.match(pwConfig, /workers\s*:\s*1\b/);
  assert.match(pwConfig, /retries\s*:\s*0\b/);
  assert.match(pwConfig, /trace\s*:\s*["']retain-on-failure["']/);
  assert.match(pwConfig, /screenshot\s*:\s*["']only-on-failure["']/);
  assert.match(pwConfig, /timeout\s*:/);
});

test("desktop/src/main/index.ts 仅在未打包态提供 E2E 隔离环境变量覆盖", () => {
  const mainIndex = readUtf8("desktop/src/main/index.ts");
  const ipcHandlers = readUtf8("desktop/src/main/ipc-handlers.ts");
  assert.match(ipcHandlers, /resolveIsTrulyPackaged\s*\(\s*\{[\s\S]*?appIsPackaged:/);
  assert.match(mainIndex, /isTrulyPackagedApp[\s\S]*?from\s+["']\.\/ipc-handlers\.js["']/);
  assert.match(
    mainIndex,
    /function\s+resolveE2eIsolationConfig[\s\S]*?if\s*\(\s*isTrulyPackagedApp\(\)\s*\)/
  );
  for (const envName of [
    "EQUAXIS_E2E_CWD",
    "EQUAXIS_E2E_HOME",
    "EQUAXIS_E2E_AGENT_CLI",
    "EQUAXIS_E2E_DISABLE_TRAY"
  ]) {
    assert.ok(mainIndex.includes(envName), `desktop/src/main/index.ts 必须支持 ${envName}`);
  }
  for (const optName of [
    "defaultCwd",
    "settingsFile",
    "projectsFile",
    "uiStateFile",
    "hooksGlobalFile",
    "teleportStateDir",
    "agentCliPath"
  ]) {
    assert.ok(mainIndex.includes(optName), `desktop/src/main/index.ts E2E 隔离需覆盖 ${optName}`);
  }
});

test("desktop/tests/e2e 包含可控 Mock CLI 与 Electron 6 条核心主路径测试", () => {
  const mockCli = readUtf8("desktop/tests/e2e/mock-agent-cli.mjs");
  assert.ok(mockCli.includes("--acp"), "mock-agent-cli.mjs 必须支持 --acp 模式");
  assert.ok(mockCli.includes("--mode"), "mock-agent-cli.mjs 必须支持 --mode rpc 模式");
  assert.ok(
    mockCli.includes("approval-events.mjs") && mockCli.includes("EQUAXIS_PROTOCOL_EVENT_STATUS_KEY"),
    "mock-agent-cli.mjs 必须发送结构化审批协议事件"
  );
  assert.ok(
    mockCli.includes("hooks-bridge.mjs") && mockCli.includes("createRuntimeHooksBridge"),
    "mock-agent-cli.mjs 必须复用 createRuntimeHooksBridge 真实触发 Hooks 执行与写盘"
  );

  const specFiles = fs
    .readdirSync(path.join(repoRoot, "desktop", "tests", "e2e"))
    .filter((name) => /\.spec\.(ts|mts|js|mjs)$/.test(name));
  assert.ok(specFiles.length >= 1, "desktop/tests/e2e 下必须至少存在一个 Playwright spec 文件");

  const combinedSpecs = specFiles
    .map((name) => readUtf8(path.posix.join("desktop/tests/e2e", name)))
    .join("\n");

  assert.ok(combinedSpecs.includes("_electron.launch"), "Playwright spec 必须使用 _electron.launch");
  for (const flag of ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"]) {
    assert.ok(combinedSpecs.includes(flag), `Electron 启动参数必须包含 ${flag}`);
  }

  // 校验 6 条核心主路径断言全覆盖
  assert.ok(
    combinedSpecs.includes("composer-textarea") && combinedSpecs.includes("composer-send-btn"),
    "必须覆盖路径 ① 新建会话并发送"
  );
  assert.ok(
    combinedSpecs.includes("inline-approvals-bar") &&
      combinedSpecs.includes("拒绝") &&
      combinedSpecs.includes("批准"),
    "必须覆盖路径 ② 审批通过与拒绝"
  );
  assert.ok(
    combinedSpecs.includes("worktree-exit-modal") &&
      combinedSpecs.includes("worktree-exit-branch") &&
      combinedSpecs.includes("worktree-exit-changed-count"),
    "必须覆盖路径 ③ Worktree 退出向导"
  );
  assert.ok(
    combinedSpecs.includes("session-teleport-panel") &&
      combinedSpecs.includes("teleport-to-cli-btn") &&
      combinedSpecs.includes("teleport-command-text") &&
      combinedSpecs.includes("teleport-release-btn"),
    "必须覆盖路径 ④ Teleport 接力与释放"
  );
  assert.ok(
    combinedSpecs.includes("settings-tab-system") &&
      combinedSpecs.includes("settings-subtab-hooks") &&
      combinedSpecs.includes("hooks.json") &&
      combinedSpecs.includes("hooks-log.jsonl"),
    "必须覆盖路径 ⑤ Hooks 保存落盘与运行触发 hooks-log.jsonl"
  );
  assert.ok(
    combinedSpecs.includes("composer-voice-btn") && combinedSpecs.includes("composer-voice-error"),
    "必须覆盖路径 ⑥ 语音按钮降级错误提示"
  );
});

test(".github/workflows/verify.yml 在 desktop job 正确接入 Linux(xvfb) 与 Windows Electron E2E", () => {
  const verifyYml = readUtf8(".github/workflows/verify.yml");
  assert.equal(/^\t/m.test(verifyYml), false, "verify.yml 不得使用制表符缩进");

  const smokeIdx = verifyYml.indexOf("Desktop smoke suite");
  const e2eIdx = verifyYml.indexOf("Desktop Electron E2E regression (Playwright");
  assert.ok(smokeIdx !== -1 && e2eIdx !== -1 && e2eIdx > smokeIdx, "Electron E2E 步骤必须位于 Desktop smoke suite 之后");

  const linuxCmd = 'xvfb-run --auto-servernum --server-args="-screen 0 1440x920x24" npm --prefix desktop run test:e2e';
  const winCmd = "npm --prefix desktop run test:e2e";
  assert.ok(verifyYml.includes(linuxCmd), `verify.yml 缺少 Linux Xvfb Electron E2E 命令: ${linuxCmd}`);
  assert.ok(verifyYml.includes("if: runner.os == 'Linux'"), "verify.yml 必须配置 Linux 条件步骤");
  assert.ok(verifyYml.includes("if: runner.os == 'Windows'"), "verify.yml 必须配置 Windows 条件步骤");

  const winSectionIdx = verifyYml.indexOf("Desktop Electron E2E regression (Playwright · Windows)");
  assert.ok(winSectionIdx !== -1, "verify.yml 必须包含 Windows Electron E2E 步骤");
  assert.ok(
    verifyYml.slice(winSectionIdx).includes(winCmd),
    `verify.yml Windows 步骤必须执行 ${winCmd}`
  );
});
