import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { assertUiInvariants } from "./ui-invariants";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..", "..");
const mainEntry = path.join(desktopRoot, "dist", "main", "index.mjs");
const mockAgentCliPath = path.join(__dirname, "mock-agent-cli.mjs");

const require = createRequire(import.meta.url);
const electronPath = require("electron") as string;

const RETRYABLE_RM_CODES = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]);

async function removeDirWithRetry(dirPath: string, maxAttempts = 14): Promise<void> {
  if (!dirPath) return;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await fs.promises.rm(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = err && typeof err === "object" ? (err as { code?: string }).code ?? "" : "";
      if (code === "ENOENT") return;
      if (!RETRYABLE_RM_CODES.has(code) || attempt === maxAttempts - 1) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(250, 30 * (attempt + 1))));
    }
  }
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true
  });
}

function initTempGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  runGit(repoDir, ["init"]);
  runGit(repoDir, ["config", "user.email", "e2e@equaxis.local"]);
  runGit(repoDir, ["config", "user.name", "Equaxis E2E"]);
  runGit(repoDir, ["branch", "-M", "main"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Equaxis E2E Workspace\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const e2eVersion = 1;\n", "utf8");
  runGit(repoDir, ["add", "README.md", "app.ts"]);
  runGit(repoDir, ["commit", "-m", "chore: initial e2e repo"]);
}

interface IsolatedDesktopHarness {
  electronApp: ElectronApplication;
  window: Page;
  tempDir: string;
  repoDir: string;
  e2eHomeDir: string;
  pageErrors: Error[];
  cleanup: () => Promise<void>;
}

async function launchIsolatedDesktop(): Promise<IsolatedDesktopHarness> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pw-electron-"));
  const repoDir = path.join(tempDir, "repo");
  const e2eHomeDir = path.join(tempDir, "home");
  const piAgentDir = path.join(e2eHomeDir, ".pi", "agent");
  fs.mkdirSync(piAgentDir, { recursive: true });
  initTempGitRepo(repoDir);

  const launchEnv: Record<string, string> = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (val !== undefined && key !== "ELECTRON_RUN_AS_NODE") {
      launchEnv[key] = val;
    }
  }
  Object.assign(launchEnv, {
    EQUAXIS_E2E_CWD: repoDir,
    EQUAXIS_E2E_HOME: e2eHomeDir,
    EQUAXIS_E2E_AGENT_CLI: mockAgentCliPath,
    EQUAXIS_E2E_DISABLE_TRAY: "1",
    EQUAXIS_HOME: e2eHomeDir,
    PI_CODING_AGENT_DIR: piAgentDir
  });

  const electronApp = await _electron.launch({
    executablePath: electronPath,
    args: [
      mainEntry,
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--disable-background-timer-throttling",
      "--disable-features=CalculateNativeWinOcclusion"
    ],
    cwd: repoDir,
    env: launchEnv
  });

  const pageErrors: Error[] = [];
  const window = await electronApp.firstWindow();
  window.on("pageerror", (err) => {
    pageErrors.push(err);
  });

  await window.waitForLoadState("domcontentloaded");
  await window.emulateMedia({ reducedMotion: "reduce" });
  await electronApp
    .evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (win && !win.isDestroyed()) {
        if (!win.isVisible()) win.show();
        win.setSize(1280, 860);
        win.focus();
      }
    })
    .catch(() => undefined);
  await window.bringToFront().catch(() => undefined);
  await expect(window.getByTestId("composer-textarea")).toBeVisible({ timeout: 20_000 });
  await expect(
    window.locator('[data-testid="composer-root"] button:has-text("main")').first()
  ).toBeVisible({ timeout: 20_000 });

  const cleanup = async () => {
    try {
      await Promise.race([
        electronApp.close(),
        new Promise<void>((resolve) => setTimeout(resolve, 6_000))
      ]);
    } catch {
      // 忽略关闭竞争异常
    }
    await removeDirWithRetry(tempDir);
  };

  return { electronApp, window, tempDir, repoDir, e2eHomeDir, pageErrors, cleanup };
}

async function createSessionFromSidebar(window: Page): Promise<string> {
  const existingIds = new Set(
    await window
      .locator('[data-testid^="session-row-"]')
      .evaluateAll((els) => els.map((el) => el.getAttribute("data-testid") || ""))
  );
  await window.getByTestId("sidebar-new-session-btn").click();
  await expect
    .poll(
      async () => {
        const ids = await window
          .locator('[data-testid^="session-row-"]')
          .evaluateAll((els) => els.map((el) => el.getAttribute("data-testid") || ""));
        return ids.find((id) => id && !existingIds.has(id)) ?? "";
      },
      { timeout: 15_000 }
    )
    .not.toBe("");

  const allIds = await window
    .locator('[data-testid^="session-row-"]')
    .evaluateAll((els) => els.map((el) => el.getAttribute("data-testid") || ""));
  const createdTestId = allIds.find((id) => id && !existingIds.has(id)) ?? allIds[0];
  return createdTestId.replace(/^session-row-/, "");
}

test.describe("Equaxis Desktop Electron 6 条核心主路径 E2E", () => {
  test("① 新建会话并发送：UI 新建会话、发送提示词并渲染流式回复", async () => {
    const ctx = await launchIsolatedDesktop();
    try {
      const { electronApp, window, pageErrors } = ctx;

      // 回归校验：真实 Electron 主进程加载 dist/main/assets 下的 PNG 位图均非空且尺寸精确（防止 SVG 托盘图标回归），并确认 icon.ico 已拷贝
      const iconAssetsDir = path.join(desktopRoot, "dist", "main", "assets");
      expect(fs.existsSync(path.join(iconAssetsDir, "icon.ico"))).toBe(true);
      const iconMetrics = await electronApp.evaluate(({ nativeImage }, paths) => {
        const tray16 = nativeImage.createFromPath(paths.tray16Path);
        const tray32 = nativeImage.createFromPath(paths.tray32Path);
        const app256 = nativeImage.createFromPath(paths.app256Path);
        const appIcoEmpty =
          process.platform === "win32" ? nativeImage.createFromPath(paths.icoPath).isEmpty() : false;
        return {
          tray16Empty: tray16.isEmpty(),
          tray16Size: tray16.getSize(),
          tray32Empty: tray32.isEmpty(),
          tray32Size: tray32.getSize(),
          app256Empty: app256.isEmpty(),
          app256Size: app256.getSize(),
          appIcoEmpty
        };
      }, {
        tray16Path: path.join(iconAssetsDir, "tray-icon-16.png"),
        tray32Path: path.join(iconAssetsDir, "tray-icon-32.png"),
        app256Path: path.join(iconAssetsDir, "icon-256.png"),
        icoPath: path.join(iconAssetsDir, "icon.ico")
      });
      expect(iconMetrics).toEqual({
        tray16Empty: false,
        tray16Size: { width: 16, height: 16 },
        tray32Empty: false,
        tray32Size: { width: 32, height: 32 },
        app256Empty: false,
        app256Size: { width: 256, height: 256 },
        appIcoEmpty: false
      });

      const sessionId = await createSessionFromSidebar(window);
      await expect(window.getByTestId(`session-row-${sessionId}`)).toBeVisible();

      const promptText = "请帮我验证 Electron 流式对话链路";
      await window.getByTestId("composer-textarea").fill(promptText);
      await window.getByTestId("composer-send-btn").click();

      await expect(window.locator("main")).toContainText(promptText);
      await expect(window.locator("main")).toContainText(`Mock 助手已收到：${promptText}`);
      await expect(window.getByTestId("composer-send-btn")).toBeVisible({ timeout: 15_000 });
      await assertUiInvariants(window, "6paths-send-prompt");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("② 审批通过 / 拒绝：触发结构化高风险审批卡片并完成拒绝与批准闭环", async () => {
    const ctx = await launchIsolatedDesktop();
    try {
      const { window, pageErrors } = ctx;
      await createSessionFromSidebar(window);

      // 先触发一次高风险工具审批并点击「拒绝」
      await window
        .getByTestId("composer-textarea")
        .fill("[E2E_APPROVAL] 请运行需要拒绝的 bash 命令");
      await window.getByTestId("composer-send-btn").click();

      const approvalsBar = window.getByTestId("inline-approvals-bar");
      await expect(approvalsBar).toBeVisible({ timeout: 15_000 });
      await expect(approvalsBar).toContainText("bash");
      await expect(approvalsBar).toContainText("rm -rf ./tmp-e2e-artifact");

      await approvalsBar.getByRole("button", { name: /拒绝|Deny/i }).click();
      await expect(approvalsBar).toBeHidden({ timeout: 15_000 });
      await expect(window.locator("main")).toContainText("[APPROVAL_DENIED]");
      await expect(window.getByTestId("composer-send-btn")).toBeVisible({ timeout: 15_000 });

      // 再触发一次高风险工具审批并点击「批准」
      await window
        .getByTestId("composer-textarea")
        .fill("[E2E_APPROVAL] 请运行需要批准的 bash 命令");
      await window.getByTestId("composer-send-btn").click();

      await expect(approvalsBar).toBeVisible({ timeout: 15_000 });
      await approvalsBar.getByRole("button", { name: /批准|Approve/i }).click();
      await expect(approvalsBar).toBeHidden({ timeout: 15_000 });
      await expect(window.locator("main")).toContainText("[APPROVAL_APPROVED]");
      await expect(window.getByTestId("composer-send-btn")).toBeVisible({ timeout: 15_000 });
      await assertUiInvariants(window, "6paths-approval");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("③ Worktree 退出向导：隔离 Worktree 存在未提交变更时弹出 WorktreeExitModal 并完成清理", async () => {
    const ctx = await launchIsolatedDesktop();
    try {
      const { window, tempDir, pageErrors } = ctx;
      const wtBranch = "feat/e2e-wt-exit";
      const expectedWtDir = path.join(tempDir, "repo-wt-feat-e2e-wt-exit");

      // 在 Composer 分支弹层中创建隔离 Worktree 并切换进入
      await window.locator('[data-testid="composer-root"] button:has-text("main")').first().click();
      await window.getByPlaceholder(/分支名|branch/i).fill(wtBranch);
      await window.getByRole("button", { name: /^(创建|Create)$/ }).click();

      await expect(
        window.locator(`[data-testid="composer-root"] button:has-text("${wtBranch}")`).first()
      ).toBeVisible({ timeout: 15_000 });

      // 在该隔离 Worktree 下新建会话并通过工具在工作树内生成未提交改动
      const sessionId = await createSessionFromSidebar(window);
      await window
        .getByTestId("composer-textarea")
        .fill("[E2E_WRITE_FILE:wt-uncommitted.ts]");
      await window.getByTestId("composer-send-btn").click();
      await expect(window.locator("main")).toContainText("[FILE_WRITTEN]");
      await expect(window.getByTestId("composer-send-btn")).toBeVisible({ timeout: 15_000 });
      expect(fs.existsSync(path.join(expectedWtDir, "wt-uncommitted.ts"))).toBe(true);

      // 通过侧栏会话操作菜单触发归档退出 -> 弹出 WorktreeExitModal
      await window.getByTestId(`session-row-${sessionId}`).hover();
      await window.getByTestId(`session-more-btn-${sessionId}`).click();
      await window
        .getByTestId("session-row-menu")
        .getByRole("button", { name: /归档会话|Archive/i })
        .click();

      const modal = window.getByTestId("worktree-exit-modal");
      await expect(modal).toBeVisible({ timeout: 15_000 });
      await expect(window.getByTestId("worktree-exit-branch")).toContainText(wtBranch);
      await expect(window.getByTestId("worktree-exit-changed-count")).toContainText("1");
      await expect(window.getByTestId("worktree-exit-path")).toContainText(
        "repo-wt-feat-e2e-wt-exit"
      );

      // 执行退出向导两步确认：强制丢弃改动并移除 Worktree
      await window.getByTestId("worktree-exit-discard-btn").click();
      await window.getByTestId("worktree-exit-confirm-discard-btn").click();

      await expect(modal).toBeHidden({ timeout: 15_000 });
      await expect.poll(() => fs.existsSync(expectedWtDir), { timeout: 15_000 }).toBe(false);
      await expect(
        window.locator('[data-testid="composer-root"] button:has-text("main")').first()
      ).toBeVisible({ timeout: 15_000 });
      await assertUiInvariants(window, "6paths-model-switch");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("④ Teleport 接力：选择目标端生成接力命令与独占锁状态，再执行释放", async () => {
    const ctx = await launchIsolatedDesktop();
    try {
      const { window, pageErrors } = ctx;
      const sessionId = await createSessionFromSidebar(window);

      await window.getByTestId(`session-row-${sessionId}`).hover();
      await window.getByTestId(`session-more-btn-${sessionId}`).click();
      await window.getByTestId("row-menu-teleport-btn").click();

      const panel = window.getByTestId("session-teleport-panel");
      await expect(panel).toBeVisible({ timeout: 15_000 });
      await expect(panel).toContainText(/未锁定|Unlocked/);
      await expect(window.getByTestId("teleport-seq-badge")).toContainText("seq #0");

      await window.getByTestId("teleport-to-cli-btn").click();

      await expect(panel).toContainText(/持有端：CLI|Holder:\s*CLI/);
      await expect(window.getByTestId("teleport-seq-badge")).toContainText("seq #1");
      await expect(window.getByTestId("teleport-command-text")).toContainText(
        new RegExp(`(?:equaxis|node\\s+.+scripts[\\\\/]equaxis\\.mjs"?) teleport ${sessionId} --to cli`)
      );
      await expect(window.getByTestId("teleport-notice")).toContainText(/已接力至 CLI|Teleported/);
      await expect(window.getByTestId("teleport-release-btn")).toBeEnabled();

      await window.getByTestId("teleport-release-btn").click();

      await expect(panel).toContainText(/未锁定|Unlocked/);
      // 释放接力锁后保持最近已提交序列号（releaseSessionTeleportLock 返回 seq: currentSeq）
      await expect(window.getByTestId("teleport-seq-badge")).toContainText("seq #1");
      await expect(window.getByTestId("teleport-notice")).toContainText(/已释放|released/i);
      await expect(window.getByTestId("teleport-release-btn")).toBeDisabled();
      await assertUiInvariants(window, "6paths-teleport-release");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("⑤ Hooks 保存后生效：设置中心保存规则落盘 hooks.json，运行后触发写入 hooks-log.jsonl", async () => {
    const ctx = await launchIsolatedDesktop();
    try {
      const { window, repoDir, e2eHomeDir, pageErrors } = ctx;
      await createSessionFromSidebar(window);

      // 打开设置中心 -> Hooks 编排面板 -> 新增规则并保存
      await window.getByRole("button", { name: /打开设置|Open settings/i }).click();
      await window.getByTestId("settings-tab-hooks").click();
      await window.getByRole("button", { name: /新建 Hook|New Hook/i }).click();

      await window.getByLabel(/规则名称|Rule Name/i).fill("E2E Tool Audit Hook");
      await window.getByLabel(/规则 ID|Rule ID/i).fill("e2e-tool-audit");
      await window.getByLabel(/可执行命令|Command/i).fill(process.execPath);
      await window
        .getByLabel(/参数列表|Args/i)
        .fill('-e "console.log(process.env.EQUAXIS_HOOK_ID || 1)"');
      await window.getByRole("button", { name: /添加 Hook 规则|Add Hook Rule/i }).click();

      await expect(window.getByTestId("hooks-rpc-saved-notice")).toBeVisible({ timeout: 15_000 });

      const hooksJsonPath = path.join(e2eHomeDir, ".equaxis", "hooks.json");
      await expect.poll(() => fs.existsSync(hooksJsonPath), { timeout: 15_000 }).toBe(true);
      const savedHooks = JSON.parse(fs.readFileSync(hooksJsonPath, "utf8")) as {
        hooks: Array<{ id: string; event: string; matcher: string }>;
      };
      expect(savedHooks.hooks.some((h) => h.id === "e2e-tool-audit" && h.event === "PreToolUse")).toBe(
        true
      );

      // 关闭设置并在会话中触发工具执行
      await window.getByRole("dialog").getByRole("button", { name: /^(关闭|Close)$/i }).click();
      await window.getByTestId("composer-textarea").fill("[E2E_HOOK_TOOL] 运行工具并记录 Hook");
      await window.getByTestId("composer-send-btn").click();

      await expect(window.locator("main")).toContainText("[HOOK_TOOL_DONE]");
      await expect(window.getByTestId("composer-send-btn")).toBeVisible({ timeout: 15_000 });

      const hooksLogPath = path.join(repoDir, ".pi", "runtime", "hooks-log.jsonl");
      await expect.poll(() => fs.existsSync(hooksLogPath), { timeout: 15_000 }).toBe(true);
      const logLines = fs
        .readFileSync(hooksLogPath, "utf8")
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { ruleId: string; event: string; status: string; ok: boolean });
      expect(
        logLines.some(
          (entry) =>
            entry.ruleId === "e2e-tool-audit" &&
            entry.event === "PreToolUse" &&
            entry.status === "ok" &&
            entry.ok === true
        )
      ).toBe(true);

      // 回到设置中心 Hooks 日志页签，确认 UI 可观测到真实执行记录
      await window.getByRole("button", { name: /打开设置|Open settings/i }).click();
      await window.getByTestId("settings-tab-hooks").click();
      await window.getByTestId("hooks-rpc-refresh-btn").click();
      await window.locator('button:has-text("执行日志"), button:has-text("Logs")').first().click();
      await expect(window.getByRole("dialog")).toContainText("E2E Tool Audit Hook");
      await expect(window.getByRole("dialog")).toContainText("PreToolUse");
      await assertUiInvariants(window, "6paths-hooks-dialog");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("⑥ 语音按钮降级提示：无麦克风/未配置可用 STT 时展示友好错误提示且无页面异常", async () => {
    const ctx = await launchIsolatedDesktop();
    try {
      const { window, pageErrors } = ctx;
      const voiceBtn = window.getByTestId("composer-voice-btn");
      await expect(voiceBtn).toBeVisible();

      // 在无可用浏览器语音识别或硬件麦克风环境下模拟缺失语音识别构造器并验证降级分支
      await window.evaluate(() => {
        const w = window as unknown as {
          SpeechRecognition?: unknown;
          webkitSpeechRecognition?: unknown;
        };
        try {
          delete w.SpeechRecognition;
        } catch {
          w.SpeechRecognition = undefined;
        }
        try {
          delete w.webkitSpeechRecognition;
        } catch {
          w.webkitSpeechRecognition = undefined;
        }
      });

      await voiceBtn.click();

      const voiceErrBanner = window.getByTestId("composer-voice-error");
      await expect(voiceErrBanner).toBeVisible({ timeout: 10_000 });
      await expect(voiceErrBanner).toContainText(/语音|Whisper|STT|Web Speech/i);
      await assertUiInvariants(window, "6paths-voice-fallback");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });
});
