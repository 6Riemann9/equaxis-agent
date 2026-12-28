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
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Equaxis Resilience E2E Workspace\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const resilienceE2e = 1;\n", "utf8");
  runGit(repoDir, ["add", "README.md", "app.ts"]);
  runGit(repoDir, ["commit", "-m", "chore: initial resilience e2e repo"]);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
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
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pw-resilience-"));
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
    EQUAXIS_HUB_PORT: "0",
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
      // 忽略已退出应用的关闭竞态异常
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

async function clickSessionRowUntilActive(window: Page, sessionId: string): Promise<void> {
  const row = window.getByTestId(`session-row-${sessionId}`);
  await expect
    .poll(
      async () => {
        const cls = (await row.getAttribute("class").catch(() => "")) ?? "";
        if (/eq-active-anchor/.test(cls)) return true;
        await row.click({ timeout: 2_000 }).catch(() => undefined);
        const updatedCls = (await row.getAttribute("class").catch(() => "")) ?? "";
        return /eq-active-anchor/.test(updatedCls);
      },
      { timeout: 10_000 }
    )
    .toBe(true);
}

test.describe("Equaxis Desktop M5 稳定性与交互场景 E2E", () => {
  test("① 断流恢复：进入流式中间态后中止停止，UI 恢复可交互并可继续发送消息", async () => {
    const ctx = await launchIsolatedDesktop();
    try {
      const { window, pageErrors } = ctx;
      await createSessionFromSidebar(window);

      await window.getByTestId("composer-textarea").fill("[E2E:STREAM_STALL] 保持流式等待");
      await window.getByTestId("composer-send-btn").click();

      await expect(window.locator("main")).toContainText("正在等待响应流...", { timeout: 15_000 });
      await expect(window.getByTestId("composer-stop-btn")).toBeVisible({ timeout: 15_000 });
      await expect(window.getByTestId("agent-activity-bar")).toBeVisible({ timeout: 15_000 });

      await window.getByTestId("composer-stop-btn").click();

      await expect(window.getByTestId("composer-send-btn")).toBeVisible({ timeout: 15_000 });
      await expect(window.getByTestId("composer-stop-btn")).toBeHidden({ timeout: 15_000 });
      await expect(window.getByTestId("agent-activity-bar")).toBeHidden({ timeout: 15_000 });

      const followUp = "断流恢复后继续正常对话";
      await window.getByTestId("composer-textarea").fill(followUp);
      await window.getByTestId("composer-send-btn").click();

      await expect(window.locator("main")).toContainText(`Mock 助手已收到：${followUp}`, {
        timeout: 15_000
      });
      await expect(window.getByTestId("composer-send-btn")).toBeVisible({ timeout: 15_000 });
      await assertUiInvariants(window, "m5-stream-reconnect");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("② 后端崩溃错误可见：子进程以 exit code 17 崩溃展示原因与退出码，随后自动拉起恢复", async () => {
    const ctx = await launchIsolatedDesktop();
    try {
      const { window, pageErrors } = ctx;
      await createSessionFromSidebar(window);

      await window.getByTestId("composer-textarea").fill("[E2E:CRASH_EXIT] 模拟工作进程崩溃");
      await window.getByTestId("composer-send-btn").click();

      await expect(window.locator("main")).toContainText(/exit code 17/i, { timeout: 15_000 });
      await expect(window.locator("main")).toContainText("FATAL_MOCK_CRASH_CODE_17", {
        timeout: 15_000
      });
      await expect(window.getByTestId("composer-send-btn")).toBeVisible({ timeout: 15_000 });
      await expect(window.getByTestId("composer-stop-btn")).toBeHidden({ timeout: 15_000 });
      await expect(window.getByTestId("agent-activity-bar")).toBeHidden({ timeout: 15_000 });

      const followUp = "崩溃后自动重启新进程回复";
      await window.getByTestId("composer-textarea").fill(followUp);
      await window.getByTestId("composer-send-btn").click();

      await expect(window.locator("main")).toContainText(`Mock 助手已收到：${followUp}`, {
        timeout: 15_000
      });
      await expect(window.getByTestId("composer-send-btn")).toBeVisible({ timeout: 15_000 });
      await assertUiInvariants(window, "m5-crash-recover");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("③ 中止失败不锁死 UI：abort 返回失败仍复位停止态且可继续编辑发送下一条消息", async () => {
    const ctx = await launchIsolatedDesktop();
    try {
      const { window, pageErrors } = ctx;
      await createSessionFromSidebar(window);

      await window.getByTestId("composer-textarea").fill("[E2E:ABORT_FAIL] 触发中止失败");
      await window.getByTestId("composer-send-btn").click();

      await expect(window.locator("main")).toContainText("正在执行不可轻易中止任务...", {
        timeout: 15_000
      });
      await expect(window.getByTestId("composer-stop-btn")).toBeVisible({ timeout: 15_000 });

      await window.getByTestId("composer-stop-btn").click();

      await expect(window.getByTestId("composer-root")).toContainText("simulated abort failure", {
        timeout: 15_000
      });
      await expect(window.getByTestId("composer-send-btn")).toBeVisible({ timeout: 15_000 });
      await expect(window.getByTestId("composer-stop-btn")).toBeHidden({ timeout: 15_000 });

      const nextPrompt = "中止失败后仍可正常发送";
      await window.getByTestId("composer-textarea").fill(nextPrompt);
      await window.getByTestId("composer-send-btn").click();

      await expect(window.locator("main")).toContainText(`Mock 助手已收到：${nextPrompt}`, {
        timeout: 15_000
      });
      await expect(window.getByTestId("composer-send-btn")).toBeVisible({ timeout: 15_000 });
      await assertUiInvariants(window, "m5-abort-fail-recover");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("④ 快速切换会话隔离：A 流式期间切至 B 互不串台，切回 A 完整保留 ALPHA:完成", async () => {
    const ctx = await launchIsolatedDesktop();
    try {
      const { window, pageErrors } = ctx;
      const sessionA = await createSessionFromSidebar(window);
      const sessionB = await createSessionFromSidebar(window);

      await clickSessionRowUntilActive(window, sessionA);

      await window.getByTestId("composer-textarea").fill("[E2E:SLOW_REPLY:ALPHA:700]");
      await window.getByTestId("composer-send-btn").click();
      await expect(window.locator("main")).toContainText("ALPHA:开始", { timeout: 15_000 });

      await clickSessionRowUntilActive(window, sessionB);
      await expect(window.getByTestId("composer-send-btn")).toBeVisible({ timeout: 10_000 });

      await window.getByTestId("composer-textarea").fill("[E2E:SLOW_REPLY:BETA:150]");
      await window.getByTestId("composer-send-btn").click();

      await expect(window.locator("main")).toContainText("BETA:完成", { timeout: 15_000 });
      await expect(window.locator("main")).not.toContainText("ALPHA");

      // 等待后台会话 A 的 700ms 延迟回复完整结束后，验证会话 B 仍无串台，且切回 A 时完整保留全部历史气泡
      await pageDelay(750);
      await expect(window.locator("main")).not.toContainText("ALPHA");

      await clickSessionRowUntilActive(window, sessionA);
      await expect(window.locator("main")).toContainText("ALPHA:开始", { timeout: 15_000 });
      await expect(window.locator("main")).toContainText("ALPHA:完成", { timeout: 15_000 });
      await expect(window.locator("main")).not.toContainText("BETA:完成");
      await assertUiInvariants(window, "m5-session-isolation");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("⑤ 中途切换权限模式：Auto 下高危命令仍弹窗审批，切至 Don't Ask 与 Plan/Default 策略立即生效", async () => {
    const ctx = await launchIsolatedDesktop();
    try {
      const { window, pageErrors } = ctx;
      await createSessionFromSidebar(window);

      const permBtn = window.getByTestId("composer-perm-btn");
      await permBtn.click();
      const permMenu = window.getByTestId("composer-perm-menu");
      await expect(permMenu).toBeVisible({ timeout: 10_000 });
      await permMenu.getByRole("menuitemradio", { name: /^Auto\b/i }).click();
      await expect(permBtn).toContainText("Auto");

      // 1) Auto 模式下高危 bash 仍弹窗请求审批
      await window
        .getByTestId("composer-textarea")
        .fill("[E2E:APPROVAL_HIGH] Auto 模式下校验高危审批");
      await window.getByTestId("composer-send-btn").click();

      const approvalsBar = window.getByTestId("inline-approvals-bar");
      await expect(approvalsBar).toBeVisible({ timeout: 15_000 });
      await expect(approvalsBar).toContainText("bash");
      await expect(approvalsBar).toContainText("rm -rf /tmp/e2e-high-risk-target");

      await approvalsBar.getByRole("button", { name: /批准|Approve/i }).click();
      await expect(approvalsBar).toBeHidden({ timeout: 15_000 });
      await expect(window.locator("main")).toContainText("[APPROVAL_APPROVED]", { timeout: 15_000 });
      await expect(window.locator("main")).toContainText("[mode:auto]", { timeout: 15_000 });
      await expect(window.getByTestId("composer-send-btn")).toBeVisible({ timeout: 15_000 });

      // 2) 同一会话中途切到 Don't ask：先展开高级折叠区，再选择并校验高危审批被直接拦截不弹窗
      await permBtn.click();
      await expect(permMenu).toBeVisible({ timeout: 10_000 });
      await permMenu.getByTestId("composer-perm-advanced-toggle").click();
      await permMenu.getByRole("menuitemradio", { name: /Don't ask/i }).click();
      await expect(permBtn).toContainText("Don't ask");

      await window
        .getByTestId("composer-textarea")
        .fill("[E2E:APPROVAL_HIGH] Don't Ask 模式下自动拒批");
      await window.getByTestId("composer-send-btn").click();

      await expect(window.locator("main")).toContainText(
        /Blocked interactive approval in dontAsk mode|在 dontAsk 模式下已拦截交互审批/,
        { timeout: 15_000 }
      );
      await expect(window.locator("main")).toContainText("[APPROVAL_DENIED]", { timeout: 15_000 });
      await expect(window.locator("main")).toContainText("[mode:dontAsk]", { timeout: 15_000 });
      await expect(approvalsBar).toBeHidden();
      await expect(window.getByTestId("composer-send-btn")).toBeVisible({ timeout: 15_000 });

      // 3) 切到 Plan mode 显示只读护栏，再点 Exit Plan 切回 Default 并校验重新弹窗
      await permBtn.click();
      await expect(permMenu).toBeVisible({ timeout: 10_000 });
      await permMenu.getByRole("menuitemradio", { name: /Plan mode/i }).click();
      await expect(window.getByRole("button", { name: /退出规划|Exit Plan/ })).toBeVisible({
        timeout: 10_000
      });
      await window.getByRole("button", { name: /退出规划|Exit Plan/ }).click();
      await expect(permBtn).toContainText(/询问权限|Ask permissions/);

      await window
        .getByTestId("composer-textarea")
        .fill("[E2E:APPROVAL_HIGH] 切回默认模式再次校验审批弹窗");
      await window.getByTestId("composer-send-btn").click();

      await expect(approvalsBar).toBeVisible({ timeout: 15_000 });
      await approvalsBar.getByRole("button", { name: /^(?:拒绝|Deny)$/i }).click();
      await expect(approvalsBar).toBeHidden({ timeout: 15_000 });
      await expect(window.locator("main")).toContainText("[mode:default]", { timeout: 15_000 });
      await expect(window.getByTestId("composer-send-btn")).toBeVisible({ timeout: 15_000 });
      await assertUiInvariants(window, "m5-approval-resume");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("⑥ IME 组合输入期间回车不误发送：compositionend 后回车才发送并收到回复", async () => {
    const ctx = await launchIsolatedDesktop();
    try {
      const { window, pageErrors } = ctx;
      await createSessionFromSidebar(window);

      const textarea = window.getByTestId("composer-textarea");
      const imeDraft = "中文输入法选词测试草稿";
      await textarea.click();
      await textarea.fill(imeDraft);

      await textarea.evaluate((el) => {
        el.dispatchEvent(
          new CompositionEvent("compositionstart", {
            bubbles: true,
            cancelable: true,
            data: "zhongwen"
          })
        );
        el.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            code: "Enter",
            keyCode: 229,
            which: 229,
            isComposing: true,
            bubbles: true,
            cancelable: true
          })
        );
      });

      await pageDelay(200);
      await expect(textarea).toHaveValue(imeDraft);
      await expect(window.locator("main")).not.toContainText("Mock 助手已收到");
      await expect(window.getByTestId("composer-send-btn")).toBeVisible();

      await textarea.evaluate((el) => {
        el.dispatchEvent(
          new CompositionEvent("compositionend", {
            bubbles: true,
            cancelable: true,
            data: (el as HTMLTextAreaElement).value
          })
        );
      });
      await textarea.press("Enter");

      await expect(textarea).toHaveValue("", { timeout: 10_000 });
      await expect(window.locator("main")).toContainText(`Mock 助手已收到：${imeDraft}`, {
        timeout: 15_000
      });
      await expect(window.getByTestId("composer-send-btn")).toBeVisible({ timeout: 15_000 });
      await assertUiInvariants(window, "m5-restart-restore");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("⑦ 退出清理与子进程零残留闭环：app.quit() 后 Mock Agent 与 Electron 测试进程彻底退出", async () => {
    const ctx = await launchIsolatedDesktop();
    try {
      const { electronApp, window, pageErrors } = ctx;
      const electronPid = electronApp.process()?.pid ?? 0;
      expect(electronPid).toBeGreaterThan(0);

      await createSessionFromSidebar(window);
      await window.getByTestId("composer-textarea").fill("[E2E:ECHO_PID] 探测子进程 PID");
      await window.getByTestId("composer-send-btn").click();

      await expect(window.locator("main")).toContainText(/\[MOCK_PID:\d+\]/, { timeout: 15_000 });
      const mainText = await window.locator("main").innerText();
      const pidMatch = /\[MOCK_PID:(\d+)\]/.exec(mainText);
      const mockPid = Number(pidMatch?.[1] ?? 0);
      expect(mockPid).toBeGreaterThan(0);
      expect(isPidAlive(mockPid)).toBe(true);

      // 让同一 Mock Agent 子进程进入流式运行态，验证退出清理可强力回收活跃子进程
      await window.getByTestId("composer-textarea").fill("[E2E:STREAM_STALL] 保持子进程活跃");
      await window.getByTestId("composer-send-btn").click();
      await expect(window.getByTestId("composer-stop-btn")).toBeVisible({ timeout: 15_000 });
      expect(isPidAlive(mockPid)).toBe(true);
      await assertUiInvariants(window, "m5-before-quit");
      expect(pageErrors).toEqual([]);

      const closePromise = electronApp.waitForEvent("close", { timeout: 15_000 });
      await electronApp.evaluate(({ app }) => {
        app.quit();
      });
      await closePromise;

      await expect.poll(() => isPidAlive(mockPid), { timeout: 10_000 }).toBe(false);
      await expect.poll(() => isPidAlive(electronPid), { timeout: 10_000 }).toBe(false);
    } finally {
      await ctx.cleanup();
    }
  });
});

function pageDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
