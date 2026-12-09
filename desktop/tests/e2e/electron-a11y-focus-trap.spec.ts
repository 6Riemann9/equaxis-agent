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
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Equaxis A11y Focus Trap E2E\n", "utf8");
  runGit(repoDir, ["add", "README.md"]);
  runGit(repoDir, ["commit", "-m", "chore: initial repo"]);
}

interface IsolatedHarness {
  electronApp: ElectronApplication;
  window: Page;
  tempDir: string;
  pageErrors: Error[];
  cleanup: () => Promise<void>;
}

async function launchIsolatedDesktop(): Promise<IsolatedHarness> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pw-a11y-"));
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
    .catch(() => {
      // catch-ok: 无头环境下窗口聚焦异常不影响后续 Playwright DOM 交互
    });
  await window.bringToFront().catch(() => {
    // catch-ok: 焦点前置失败在无窗口管理器下可安全忽略
  });
  await expect(window.getByTestId("composer-textarea")).toBeVisible({ timeout: 20_000 });

  const cleanup = async () => {
    try {
      await Promise.race([
        electronApp.close(),
        new Promise<void>((resolve) => setTimeout(resolve, 6_000))
      ]);
    } catch {
      // catch-ok: 关闭阶段竞争异常忽略
    }
    await removeDirWithRetry(tempDir);
  };

  return { electronApp, window, tempDir, pageErrors, cleanup };
}

async function assertActiveElementInsideDialog(window: Page, dialogTestId: string): Promise<boolean> {
  return await window.evaluate((tid) => {
    const dialog = document.querySelector(`[data-testid="${tid}"]`);
    return Boolean(dialog && document.activeElement && dialog.contains(document.activeElement));
  }, dialogTestId);
}

test.describe("Equaxis Desktop 无障碍焦点陷阱与 Esc 焦点归还 E2E", () => {
  test("CommandPalette 与 ShortcutCheatsheetModal 锁定 Tab/Shift+Tab 循环并在 Esc 后归还焦点", async () => {
    const ctx = await launchIsolatedDesktop();
    try {
      const { window, pageErrors } = ctx;

      // 1. 聚焦顶栏命令面板触发按钮，按 Enter 打开 CommandPalette
      const paletteTrigger = window
        .getByRole("button", { name: /搜索文件或命令|Search files or commands/i })
        .first();
      await paletteTrigger.focus();
      await paletteTrigger.press("Enter");

      const paletteModal = window.getByTestId("command-palette-modal");
      await expect(paletteModal).toBeVisible({ timeout: 15_000 });
      await expect(paletteModal).toHaveAttribute("role", "dialog");
      await expect(paletteModal).toHaveAttribute("aria-modal", "true");
      await expect.poll(() => assertActiveElementInsideDialog(window, "command-palette-modal")).toBe(true);

      // 连续按下 Shift+Tab 与 Tab，焦点始终被锁在命令面板内（首尾回绕）
      await window.keyboard.press("Shift+Tab");
      expect(await assertActiveElementInsideDialog(window, "command-palette-modal")).toBe(true);
      for (let i = 0; i < 12; i += 1) {
        await window.keyboard.press("Tab");
        expect(await assertActiveElementInsideDialog(window, "command-palette-modal")).toBe(true);
      }

      // 按 Esc 关闭命令面板并验证焦点精确归还至触发按钮
      await window.keyboard.press("Escape");
      await expect(paletteModal).toBeHidden({ timeout: 10_000 });
      await expect(paletteTrigger).toBeFocused({ timeout: 10_000 });

      // 2. 聚焦快捷键速查触发按钮并打开 ShortcutCheatsheetModal
      const cheatsheetTrigger = window.getByTestId("sidebar-shortcuts-btn");
      await cheatsheetTrigger.focus();
      await cheatsheetTrigger.press("Enter");

      const cheatsheetModal = window.getByTestId("shortcut-cheatsheet-modal");
      await expect(cheatsheetModal).toBeVisible({ timeout: 15_000 });
      await expect(cheatsheetModal).toHaveAttribute("role", "dialog");
      await expect(cheatsheetModal).toHaveAttribute("aria-modal", "true");
      await expect(window.getByTestId("cheatsheet-search-input")).toBeFocused({ timeout: 10_000 });
      await assertUiInvariants(window, "a11y-cheatsheet-open");

      // Shift+Tab 从搜索框回绕到弹窗最后一个可聚焦元素
      await window.keyboard.press("Shift+Tab");
      expect(await assertActiveElementInsideDialog(window, "shortcut-cheatsheet-modal")).toBe(true);
      await window.keyboard.press("Tab");
      expect(await assertActiveElementInsideDialog(window, "shortcut-cheatsheet-modal")).toBe(true);

      // 按 Esc 关闭并归还焦点到 sidebar-shortcuts-btn
      await window.keyboard.press("Escape");
      await expect(cheatsheetModal).toBeHidden({ timeout: 10_000 });
      await expect(cheatsheetTrigger).toBeFocused({ timeout: 10_000 });

      // 3. 验证 ProjectCreateModal 焦点陷阱与 Esc 焦点归还
      const newProjectBtn = window.getByTestId("sidebar-new-project-btn");
      await newProjectBtn.focus();
      await newProjectBtn.press("Enter");

      const projectDialog = window.getByTestId("project-create-modal").locator('[role="dialog"]');
      await expect(projectDialog).toBeVisible({ timeout: 15_000 });
      await expect(projectDialog).toHaveAttribute("aria-modal", "true");
      await expect(window.getByTestId("project-open-browse-btn")).toBeFocused({ timeout: 10_000 });

      await window.keyboard.press("Shift+Tab");
      await expect
        .poll(async () =>
          window.evaluate(() => {
            const dlg = document.querySelector('[data-testid="project-create-modal"] [role="dialog"]');
            return Boolean(dlg && document.activeElement && dlg.contains(document.activeElement));
          })
        )
        .toBe(true);

      await window.keyboard.press("Escape");
      await expect(window.getByTestId("project-create-modal")).toBeHidden({ timeout: 10_000 });
      await expect(newProjectBtn).toBeFocused({ timeout: 10_000 });

      await assertUiInvariants(window, "a11y-modals-restored");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });
});
