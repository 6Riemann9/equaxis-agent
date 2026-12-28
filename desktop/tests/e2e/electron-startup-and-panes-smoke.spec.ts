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

const PANE_LAYOUT_KEY = "equaxis.desktop.paneLayout.v1";
const MINIMIZED_PANES_KEY = "equaxis.desktop.minimizedPanes.v1";
const RETRYABLE_RM_CODES = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]);

const FILES_DIFF_LAYOUT = {
  type: "split",
  id: "split:horizontal:chat__files+diff",
  direction: "horizontal",
  ratio: 0.36,
  first: { type: "leaf", id: "leaf:chat", pane: "chat" },
  second: {
    type: "split",
    id: "split:horizontal:files__diff",
    direction: "horizontal",
    ratio: 0.5,
    first: { type: "leaf", id: "leaf:files", pane: "files" },
    second: { type: "leaf", id: "leaf:diff", pane: "diff" }
  }
} as const;

const FILES_TERMINAL_LAYOUT = {
  type: "split",
  id: "split:horizontal:chat__files+terminal",
  direction: "horizontal",
  ratio: 0.36,
  first: { type: "leaf", id: "leaf:chat", pane: "chat" },
  second: {
    type: "split",
    id: "split:horizontal:files__terminal",
    direction: "horizontal",
    ratio: 0.5,
    first: { type: "leaf", id: "leaf:files", pane: "files" },
    second: { type: "leaf", id: "leaf:terminal", pane: "terminal" }
  }
} as const;

const CHAT_ONLY_LAYOUT = {
  type: "leaf",
  id: "leaf:chat",
  pane: "chat"
} as const;

// desktop/src/main/index.ts 已移除非法的 IPv6 CSP 通配符，不再豁免任何控制台错误
const KNOWN_HARMLESS_CONSOLE_ERRORS: readonly RegExp[] = [];

function isKnownHarmlessConsoleError(text: string): boolean {
  return KNOWN_HARMLESS_CONSOLE_ERRORS.some((pattern) => pattern.test(text));
}

async function removeDirWithRetry(dirPath: string, maxAttempts = 14): Promise<void> {
  if (!dirPath) return;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await fs.promises.rm(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = err && typeof err === "object" ? (err as { code?: string }).code ?? "" : "";
      if (code === "ENOENT" || !RETRYABLE_RM_CODES.has(code) || attempt === maxAttempts - 1) {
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
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Equaxis Startup Smoke\n", "utf8");
  fs.writeFileSync(
    path.join(repoDir, "app.ts"),
    "export const startupSmoke = 1;\nexport function greet(name: string) {\n  return `hi ${name}`;\n}\n",
    "utf8"
  );
  runGit(repoDir, ["add", "README.md", "app.ts"]);
  runGit(repoDir, ["commit", "-m", "chore: initial startup smoke repo"]);
  // Leave a tracked modification so ChangesPane exercises real diff rendering on cold start.
  fs.writeFileSync(
    path.join(repoDir, "app.ts"),
    "export const startupSmoke = 2;\nexport function greet(name: string) {\n  return `hello ${name}`;\n}\n",
    "utf8"
  );
}

function buildLaunchEnv(repoDir: string, e2eHomeDir: string): Record<string, string> {
  const piAgentDir = path.join(e2eHomeDir, ".pi", "agent");
  fs.mkdirSync(piAgentDir, { recursive: true });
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
    EQUAXIS_HUB_PORT: "0",
    EQUAXIS_HOME: e2eHomeDir,
    PI_CODING_AGENT_DIR: piAgentDir
  });
  return launchEnv;
}

async function spawnElectron(repoDir: string, e2eHomeDir: string): Promise<ElectronApplication> {
  return await _electron.launch({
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
    env: buildLaunchEnv(repoDir, e2eHomeDir)
  });
}

async function closeElectronApp(app: ElectronApplication): Promise<void> {
  const proc = app.process();
  try {
    await Promise.race([
      app.close(),
      new Promise<void>((resolve) => setTimeout(resolve, 10_000))
    ]);
  } catch {
    // catch-ok: ignore Electron teardown race if the process already exited
  }
  if (proc && proc.exitCode === null && proc.signalCode === null) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 3_000);
      proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

async function setWindowSize(
  electronApp: ElectronApplication,
  width: number,
  height: number
): Promise<void> {
  await electronApp
    .evaluate(
      ({ BrowserWindow }, size) => {
        const wins = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
        // Avoid resizing the secondary mascot overlay window when it is present.
        const win =
          wins.find((w) => !w.webContents.getURL().includes("mascot.html")) ?? wins[0];
        if (win) {
          if (!win.isVisible()) win.show();
          // Main window defaults to minWidth=1024; temporarily lower to test 960x720 narrow stacking.
          win.setMinimumSize(Math.min(1024, size.width), Math.min(680, size.height));
          win.setSize(size.width, size.height);
          win.focus();
        }
      },
      { width, height }
    )
    .catch(() => {
      // catch-ok: window resize/focus race in headless mode should not crash the test harness
    });
}

interface IsolatedDesktopHarness {
  electronApp: ElectronApplication;
  window: Page;
  pageErrors: string[];
  consoleErrors: string[];
  cleanup: () => Promise<void>;
}

async function launchFromExistingHome(
  repoDir: string,
  e2eHomeDir: string,
  options: { width?: number; height?: number } = {}
): Promise<Omit<IsolatedDesktopHarness, "cleanup">> {
  const width = options.width ?? 1280;
  const height = options.height ?? 860;
  const electronApp = await spawnElectron(repoDir, e2eHomeDir);

  const observedPages = new WeakSet<Page>();
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const attachListeners = (page: Page) => {
    if (observedPages.has(page)) return;
    observedPages.add(page);
    page.on("pageerror", (err) => {
      const url = page.url() || "<initial>";
      pageErrors.push(`[${url}] ${err?.stack || err?.message || String(err)}`);
    });
    page.on("console", (msg) => {
      if (msg.type() !== "error") return;
      const text = msg.text();
      if (isKnownHarmlessConsoleError(text)) return;
      const url = page.url() || "<initial>";
      consoleErrors.push(`[${url}] ${text}`);
    });
  };

  // Register BEFORE firstWindow() to capture early startup pageerror / console.error events.
  electronApp.on("window", attachListeners);
  for (const existing of electronApp.windows()) {
    attachListeners(existing);
  }

  const window = await electronApp.firstWindow();
  attachListeners(window);

  await window.waitForLoadState("domcontentloaded");
  await window.emulateMedia({ reducedMotion: "reduce" });
  await setWindowSize(electronApp, width, height);
  await window.bringToFront().catch(() => {
    // catch-ok: bringToFront may fail under minimal window managers
  });

  await expect(window.getByTestId("composer-textarea")).toBeVisible({ timeout: 20_000 });
  return { electronApp, window, pageErrors, consoleErrors };
}

async function seedLocalStorage(
  repoDir: string,
  e2eHomeDir: string,
  storageSeed: Record<string, string>
): Promise<void> {
  const seedApp = await spawnElectron(repoDir, e2eHomeDir);
  try {
    const win = await seedApp.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect
      .poll(() => win.url(), { timeout: 15_000 })
      .not.toBe("about:blank");
    await expect(win.getByTestId("composer-textarea")).toBeVisible({ timeout: 20_000 });
    await win.evaluate((entries) => {
      for (const [key, value] of entries) {
        window.localStorage.setItem(key, value);
        if (window.localStorage.getItem(key) !== value) {
          throw new Error(`localStorage seed mismatch for key: ${key}`);
        }
      }
    }, Object.entries(storageSeed));
    await seedApp.evaluate(({ session }) => {
      session.defaultSession.flushStorageData();
    });
  } finally {
    await closeElectronApp(seedApp);
  }
}

function createTempWorkspace(): { tempDir: string; repoDir: string; e2eHomeDir: string } {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pw-startup-"));
  const repoDir = path.join(tempDir, "repo");
  const e2eHomeDir = path.join(tempDir, "home");
  fs.mkdirSync(e2eHomeDir, { recursive: true });
  initTempGitRepo(repoDir);
  return { tempDir, repoDir, e2eHomeDir };
}

async function openSettingsTab(window: Page, tabId: string): Promise<void> {
  const modal = window.getByRole("dialog", { name: /设置|Settings/i });
  if (!(await modal.isVisible().catch(() => false))) {
    await window.getByRole("button", { name: /打开设置|Open settings/i }).click();
    await expect(modal).toBeVisible({ timeout: 10_000 });
  }
  await window.getByTestId(`settings-tab-${tabId}`).click();
}

test.describe("Equaxis Desktop 冷启动与多面板烟测", () => {
  test("冷启动恢复 files/diff 分屏布局、视图切换、窄窗堆叠与面板最小化/还原", async () => {
    const { tempDir, repoDir, e2eHomeDir } = createTempWorkspace();
    let app: ElectronApplication | null = null;
    try {
      await seedLocalStorage(repoDir, e2eHomeDir, {
        [PANE_LAYOUT_KEY]: JSON.stringify(FILES_DIFF_LAYOUT)
      });

      const ctx = await launchFromExistingHome(repoDir, e2eHomeDir, { width: 1280, height: 860 });
      app = ctx.electronApp;
      const { window, pageErrors, consoleErrors } = ctx;

      await expect(window.getByTestId("pane-wrapper-files")).toBeVisible({ timeout: 15_000 });
      await expect(window.getByTestId("pane-wrapper-diff")).toBeVisible({ timeout: 15_000 });
      await assertUiInvariants(window, "startup-restored-files-diff");

      // FilesEditorPane (CodeMirror 6)
      await window.getByTestId("pane-wrapper-files").getByRole("button", { name: "app.ts", exact: true }).first().click();
      await expect(window.locator('[data-testid="files-cm6-editor"] .cm-content')).toContainText(
        "startupSmoke = 2",
        { timeout: 15_000 }
      );

      // ChangesPane (@pierre/diffs)
      const diffPane = window.getByTestId("pane-wrapper-diff");
      await expect(diffPane.getByText("app.ts").first()).toBeVisible({ timeout: 15_000 });
      await expect(
        diffPane.locator('[data-testid="pierre-diff-hunk"], [data-testid="pierre-diff-ssr-hunk"]').first()
      ).toBeVisible({ timeout: 15_000 });

      // 切换对话 / 代码视图
      const chatTab = window.locator('button[role="tab"][data-nav-mode="chat"]');
      const codeTab = window.locator('button[role="tab"][data-nav-mode="code"]');
      await chatTab.click();
      await expect(chatTab).toHaveAttribute("aria-selected", "true");
      await assertUiInvariants(window, "startup-mode-chat");

      await codeTab.click();
      await expect(codeTab).toHaveAttribute("aria-selected", "true");
      await expect(window.getByTestId("pane-wrapper-files")).toBeVisible({ timeout: 10_000 });
      await expect(window.getByTestId("pane-wrapper-diff")).toBeVisible({ timeout: 10_000 });

      // 缩至 960x720 触发自适应堆叠标签并切换
      await setWindowSize(app, 960, 720);
      const stackedFilesTab = window.getByTestId("stacked-pane-tab-files");
      const stackedDiffTab = window.getByTestId("stacked-pane-tab-diff");
      await expect(stackedFilesTab).toBeVisible({ timeout: 10_000 });
      await expect(stackedDiffTab).toBeVisible({ timeout: 10_000 });
      await stackedDiffTab.click();
      await expect(stackedDiffTab).toHaveAttribute("aria-selected", "true");
      await stackedFilesTab.click();
      await expect(stackedFilesTab).toHaveAttribute("aria-selected", "true");
      await assertUiInvariants(window, "startup-narrow-960x720");

      // 还原宽窗并执行面板最小化 / 还原
      await setWindowSize(app, 1280, 860);
      await expect(window.getByTestId("pane-wrapper-files")).toBeVisible({ timeout: 10_000 });
      await expect(window.getByTestId("pane-wrapper-diff")).toBeVisible({ timeout: 10_000 });

      await window.getByTestId("pane-dock-btn-files").click();
      await window.getByTestId("pane-minimize-btn-files").click();
      await expect(window.getByTestId("mini-pane-card-files")).toBeVisible({ timeout: 10_000 });
      await expect(window.getByTestId("pane-wrapper-files")).toBeHidden({ timeout: 10_000 });
      await assertUiInvariants(window, "startup-files-minimized");

      await window.getByTestId("mini-pane-restore-files").click();
      await expect(window.getByTestId("pane-wrapper-files")).toBeVisible({ timeout: 10_000 });
      await assertUiInvariants(window, "startup-files-restored");

      expect(pageErrors, `unexpected pageerror: ${pageErrors.join("\n")}`).toEqual([]);
      expect(consoleErrors, `unexpected console.error: ${consoleErrors.join("\n")}`).toEqual([]);
    } finally {
      if (app) await closeElectronApp(app);
      await removeDirWithRetry(tempDir);
    }
  });

  test("主题与语言切换烟测无未捕获异常与布局溢出", async () => {
    const { tempDir, repoDir, e2eHomeDir } = createTempWorkspace();
    let app: ElectronApplication | null = null;
    try {
      const ctx = await launchFromExistingHome(repoDir, e2eHomeDir, { width: 1280, height: 860 });
      app = ctx.electronApp;
      const { window, pageErrors, consoleErrors } = ctx;
      const htmlEl = window.locator("html");

      await openSettingsTab(window, "appearance");
      await window.getByRole("button", { name: /汝窑瓷青|Ru Celadon/i }).click();
      await expect(htmlEl).toHaveAttribute("data-brand", "celadon");
      await assertUiInvariants(window, "smoke-theme-celadon");

      await window.getByRole("button", { name: /宣纸墨石|Atelier Stone/i }).click();
      await expect(htmlEl).toHaveAttribute("data-brand", "atelier");
      await assertUiInvariants(window, "smoke-theme-atelier");

      await window.getByRole("button", { name: /暮墨温玉|Twilight Ink/i }).click();
      await expect(htmlEl).toHaveAttribute("data-brand", "obsidian");
      await expect(htmlEl).toHaveClass(/\bdark\b/);
      await assertUiInvariants(window, "smoke-theme-obsidian");

      await openSettingsTab(window, "general");
      await window.getByRole("button", { name: "English", exact: true }).click();
      await expect(htmlEl).toHaveAttribute("lang", "en");
      await assertUiInvariants(window, "smoke-locale-en");

      await window.getByRole("button", { name: "简体中文", exact: true }).click();
      await expect(htmlEl).toHaveAttribute("lang", "zh-CN");
      await assertUiInvariants(window, "smoke-locale-zh");

      await window.keyboard.press("Escape");
      await expect(window.getByRole("dialog", { name: /设置|Settings/i })).toBeHidden({ timeout: 10_000 });
      await assertUiInvariants(window, "smoke-theme-locale-closed");

      expect(pageErrors, `unexpected pageerror: ${pageErrors.join("\n")}`).toEqual([]);
      expect(consoleErrors, `unexpected console.error: ${consoleErrors.join("\n")}`).toEqual([]);
    } finally {
      if (app) await closeElectronApp(app);
      await removeDirWithRetry(tempDir);
    }
  });

  test("冷启动恢复终端面板（多标签、搜索栏、堆叠隐藏与最小化 compact 还原）无异常", async () => {
    // 该用例串行执行 4 次 Electron 启动与 2 个 PTY，CI 负载较高时放宽单测超时上限
    test.slow();
    const { tempDir, repoDir, e2eHomeDir } = createTempWorkspace();
    let app: ElectronApplication | null = null;
    try {
      await seedLocalStorage(repoDir, e2eHomeDir, {
        [PANE_LAYOUT_KEY]: JSON.stringify(FILES_TERMINAL_LAYOUT)
      });

      const ctx = await launchFromExistingHome(repoDir, e2eHomeDir, { width: 1280, height: 860 });
      app = ctx.electronApp;
      const { window, pageErrors, consoleErrors } = ctx;

      const terminalPane = window.getByTestId("pane-wrapper-terminal");
      await expect(terminalPane).toBeVisible({ timeout: 15_000 });
      await expect(window.getByTestId("terminal-shell-select")).toBeVisible({ timeout: 10_000 });
      await assertUiInvariants(window, "terminal-cold-restored");

      const addTabBtn = terminalPane.getByRole("button", {
        name: /新建终端标签页|New terminal tab|新建终端/i
      });
      const tabButtons = window.getByTestId("terminal-tab-list").locator("> div > button:first-child");

      // Cold-restored terminal starts without a PTY tab until the user clicks "+"; create one if empty.
      if ((await terminalPane.locator(".xterm").count()) === 0) {
        await addTabBtn.last().click();
      }
      await expect(terminalPane.locator(".xterm").first()).toBeVisible({ timeout: 15_000 });

      // 新建第二个终端标签页并切换
      await addTabBtn.last().click();
      await expect(tabButtons).toHaveCount(2, { timeout: 10_000 });
      await tabButtons.first().click();
      await tabButtons.nth(1).click();

      // 打开终端搜索栏、输入查询并按 Esc 关闭
      await window.getByTestId("terminal-search-toggle-btn").click();
      const searchInput = window.getByTestId("terminal-search-input");
      await expect(searchInput).toBeVisible({ timeout: 10_000 });
      await searchInput.fill("equaxis");
      await searchInput.press("Escape");
      await expect(searchInput).toBeHidden({ timeout: 10_000 });

      // 窄窗堆叠并将 terminal 切入 hidden keepalive 槽，再切回
      await setWindowSize(app, 960, 720);
      const stackedFilesTab = window.getByTestId("stacked-pane-tab-files");
      const stackedTerminalTab = window.getByTestId("stacked-pane-tab-terminal");
      await expect(stackedFilesTab).toBeVisible({ timeout: 10_000 });
      await expect(stackedTerminalTab).toBeVisible({ timeout: 10_000 });
      await stackedFilesTab.click();
      await expect(window.getByTestId("stacked-pane-keepalive-terminal")).toBeAttached({ timeout: 10_000 });
      await assertUiInvariants(window, "terminal-stacked-hidden");

      await stackedTerminalTab.click();
      await expect(stackedTerminalTab).toHaveAttribute("aria-selected", "true");
      await assertUiInvariants(window, "terminal-stacked-active");

      // 还原宽窗后最小化 terminal（挂载 compact 模式）再还原
      await setWindowSize(app, 1280, 860);
      await expect(terminalPane).toBeVisible({ timeout: 10_000 });
      await window.getByTestId("pane-dock-btn-terminal").click();
      await window.getByTestId("pane-minimize-btn-terminal").click();
      await expect(window.getByTestId("mini-pane-card-terminal")).toBeVisible({ timeout: 10_000 });
      await assertUiInvariants(window, "terminal-minimized-compact");

      await window.getByTestId("mini-pane-restore-terminal").click();
      await expect(terminalPane).toBeVisible({ timeout: 10_000 });
      await assertUiInvariants(window, "terminal-restored");

      expect(pageErrors, `unexpected pageerror: ${pageErrors.join("\n")}`).toEqual([]);
      expect(consoleErrors, `unexpected console.error: ${consoleErrors.join("\n")}`).toEqual([]);

      await closeElectronApp(app);
      app = null;

      // 再次冷启动：直接以 minimizedPanes=["terminal"] 启动，覆盖 compact 首屏挂载路径
      await seedLocalStorage(repoDir, e2eHomeDir, {
        [PANE_LAYOUT_KEY]: JSON.stringify(CHAT_ONLY_LAYOUT),
        [MINIMIZED_PANES_KEY]: JSON.stringify(["terminal"])
      });
      const compactCtx = await launchFromExistingHome(repoDir, e2eHomeDir, { width: 1280, height: 860 });
      app = compactCtx.electronApp;
      await expect(compactCtx.window.getByTestId("mini-pane-card-terminal")).toBeVisible({
        timeout: 15_000
      });
      await assertUiInvariants(compactCtx.window, "terminal-cold-minimized-compact");
      expect(
        compactCtx.pageErrors,
        `unexpected compact cold-start pageerror: ${compactCtx.pageErrors.join("\n")}`
      ).toEqual([]);
      expect(
        compactCtx.consoleErrors,
        `unexpected compact cold-start console.error: ${compactCtx.consoleErrors.join("\n")}`
      ).toEqual([]);
    } finally {
      if (app) await closeElectronApp(app);
      await removeDirWithRetry(tempDir);
    }
  });
});
