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
      if (!RETRYABLE_RM_CODES.has(code) || attempt === maxAttempts - 1) return;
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

function initTempGitRepo(repoDir: string, extraFileName = "app.ts"): void {
  fs.mkdirSync(repoDir, { recursive: true });
  runGit(repoDir, ["init"]);
  runGit(repoDir, ["config", "user.email", "e2e@equaxis.local"]);
  runGit(repoDir, ["config", "user.name", "Equaxis E2E"]);
  runGit(repoDir, ["branch", "-M", "main"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Equaxis E2E Workspace\n", "utf8");
  fs.writeFileSync(path.join(repoDir, extraFileName), "export const e2eVersion = 1;\n", "utf8");
  runGit(repoDir, ["add", "README.md", extraFileName]);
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

async function launchIsolatedDesktop(
  prepare?: (ctx: { tempDir: string; repoDir: string; e2eHomeDir: string }) => Promise<void> | void
): Promise<IsolatedDesktopHarness> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pw-m6-"));
  const repoDir = path.join(tempDir, "repo");
  const e2eHomeDir = path.join(tempDir, "home");
  const piAgentDir = path.join(e2eHomeDir, ".pi", "agent");
  fs.mkdirSync(piAgentDir, { recursive: true });
  initTempGitRepo(repoDir);
  if (prepare) {
    await prepare({ tempDir, repoDir, e2eHomeDir });
  }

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
      // catch-ok: 调整窗口尺寸或聚焦竞争失败时不阻断 E2E 启动
    });
  await window.bringToFront().catch(() => {
    // catch-ok: 置前竞争失败时不阻断测试断言
  });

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
      // catch-ok: 忽略 Electron 关闭竞争异常
    }
    await removeDirWithRetry(tempDir);
  };

  return { electronApp, window, tempDir, repoDir, e2eHomeDir, pageErrors, cleanup };
}

const SETTINGS_SUBTAB_PARENTS: Record<string, string> = {
  mascot: "appearance",
  unassigned: "storage",
  "import-export": "storage",
  ssh: "remote-control",
  developer: "system",
  hooks: "system"
};

async function openSettingsTab(window: Page, tabId: string): Promise<void> {
  const modal = window.getByRole("dialog", { name: /设置|Settings/i });
  if (!(await modal.isVisible().catch(() => false))) {
    await window.getByRole("button", { name: /打开设置|Open settings/i }).click();
    await expect(modal).toBeVisible({ timeout: 10_000 });
  }
  const parentTab = SETTINGS_SUBTAB_PARENTS[tabId];
  if (parentTab) {
    await window.getByTestId(`settings-tab-${parentTab}`).click();
    await window.getByTestId(`settings-subtab-${tabId}`).click();
  } else {
    await window.getByTestId(`settings-tab-${tabId}`).click();
  }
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
  const created = allIds.find((id) => id && !existingIds.has(id)) ?? "";
  return created.replace(/^session-row-/, "");
}

test.describe("Equaxis Desktop M6 工作台交互与治理回归 E2E", () => {
  test("① 模型提供商配置界面增改校验与设置 JSON 导出/导入闭环", async () => {
    const ctx = await launchIsolatedDesktop();
    try {
      const { window, e2eHomeDir, pageErrors } = ctx;

      await openSettingsTab(window, "models");
      await expect(window.getByTestId("models-add-provider-btn")).toBeVisible({ timeout: 10_000 });

      await window.getByTestId("models-add-provider-btn").click();
      await window.getByRole("button", { name: /OpenAI 兼容中转站|OpenAI/i }).first().click();
      await window.locator('input[placeholder="e.g. openrouter-proxy"]').fill("e2e-custom-llm");
      await window.locator('input[placeholder="Provider name"]').fill("E2E Custom Provider");
      await window
        .locator('input[placeholder*="api.example.com"]')
        .fill("http://127.0.0.1:19999/v1");
      await window.getByTestId("models-save-provider-btn").click();

      await expect(window.getByTestId("provider-item-e2e-custom-llm")).toBeVisible({
        timeout: 10_000
      });

      // 切换至 导入与导出 标签执行真实导出并导入篡改主题后的合法配置包
      await openSettingsTab(window, "import-export");
      const downloadPromise = window.waitForEvent("download", { timeout: 2_000 }).catch(() => null);
      await window.getByRole("button", { name: /导出 JSON|Export/i }).click();
      await downloadPromise;
      await expect(
        window.getByText(/已成功导出设置与连接器策略备份|Settings bundle exported/i)
      ).toBeVisible({ timeout: 10_000 });

      const settingsFile = path.join(e2eHomeDir, ".equaxis", "desktop-settings.json");
      const diskSettings = fs.existsSync(settingsFile)
        ? JSON.parse(fs.readFileSync(settingsFile, "utf8"))
        : {};
      const importBundle = {
        version: 1,
        exportedAt: new Date().toISOString(),
        settings: {
          ...diskSettings,
          appearance: {
            ...(diskSettings.appearance ?? {}),
            theme: "light",
            brandTheme: "atelier",
            locale: "zh"
          }
        }
      };

      const fileInput = window
        .getByRole("dialog", { name: /设置|Settings/i })
        .locator('input[type="file"]');
      await fileInput.setInputFiles({
        name: "equaxis-import-e2e.json",
        mimeType: "application/json",
        buffer: Buffer.from(JSON.stringify(importBundle, null, 2), "utf8")
      });
      await window.getByRole("button", { name: /确认应用|Apply/i }).click();
      await expect(window.getByText(/导入成功|Import completed/i)).toBeVisible({ timeout: 10_000 });
      await expect(window.locator("html")).toHaveAttribute("data-brand", "atelier");

      await assertUiInvariants(window, "workbench-m6-import-export");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("② 文件编辑器编辑落盘、检查点时间线面板与 Terminal PTY 交互", async () => {
    const ctx = await launchIsolatedDesktop();
    try {
      const { window, repoDir, pageErrors } = ctx;

      // 打开 Files 编辑器面板，加载 README.md 并编辑保存
      await window.getByTestId("workspace-panes-menu-btn").click();
      await window.getByTestId("pane-menu-item-files").click();
      await expect(window.getByTestId("files-more-menu-btn")).toBeVisible({ timeout: 10_000 });

      await window.getByRole("button", { name: "README.md", exact: true }).first().click();
      await expect(window.getByTestId("file-markdown-preview")).toContainText(
        "Equaxis E2E Workspace",
        { timeout: 10_000 }
      );
      await window
        .getByTestId("files-preview-mode-toggle")
        .getByRole("button", { name: /源码|Source/i })
        .click();
      const editorContent = window.locator('[data-testid="files-cm6-editor"] .cm-content');
      await expect(editorContent).toBeVisible({ timeout: 10_000 });
      await expect(editorContent).toContainText("# Equaxis E2E Workspace", { timeout: 10_000 });

      await editorContent.click();
      await window.keyboard.press(process.platform === "darwin" ? "Meta+a" : "Control+a");
      await window.keyboard.insertText("# Equaxis E2E Workspace\n\n// Updated in FilesEditorPane\n");
      await expect(window.getByText(/未保存|Unsaved/)).toBeVisible({ timeout: 5_000 });
      await window
        .getByTestId("pane-wrapper-files")
        .getByRole("button", { name: /^保存$|^Save$/i })
        .click();
      await expect(window.getByText(/已保存|Saved/)).toBeVisible({ timeout: 10_000 });
      await expect
        .poll(() => fs.readFileSync(path.join(repoDir, "README.md"), "utf8"), { timeout: 10_000 })
        .toContain("Updated in FilesEditorPane");

      // 打开 Diff/Changes 面板验证检查点时间线栏与变更列表可见
      await window.getByTestId("workspace-panes-menu-btn").click();
      await window.getByTestId("pane-menu-item-diff").click();
      await expect(window.getByTestId("checkpoint-timeline-bar")).toBeVisible({ timeout: 10_000 });
      await window.getByTestId("checkpoint-refresh-btn").click();
      await expect(window.getByTestId("changes-more-menu-btn")).toBeVisible({ timeout: 10_000 });
      await expect(
        window.getByTestId("pane-wrapper-diff").getByText("README.md").first()
      ).toBeVisible({ timeout: 10_000 });

      // 收起 Files 与 Diff 面板以释放足够宽度，再打开 Terminal 面板验证 PTY 与选项菜单
      await window.getByTestId("workspace-panes-menu-btn").click();
      await window.getByTestId("pane-menu-item-files").click();
      await window.getByTestId("workspace-panes-menu-btn").click();
      await window.getByTestId("pane-menu-item-diff").click();

      await window.getByTestId("workspace-panes-menu-btn").click();
      await window.getByTestId("pane-menu-item-terminal").click();
      await expect(window.getByTestId("terminal-shell-select")).toBeVisible({ timeout: 10_000 });
      await expect(window.getByTestId("terminal-more-menu-btn")).toBeVisible({ timeout: 10_000 });

      if ((await window.locator(".xterm").count()) === 0) {
        const newTabBtn = window
          .getByTestId("pane-wrapper-terminal")
          .getByRole("button", { name: /新建终端标签页|New terminal tab|新建终端/i });
        if ((await newTabBtn.count()) > 0) {
          await newTabBtn.last().click();
        }
      }
      await expect(window.locator(".xterm").first()).toBeVisible({ timeout: 15_000 });

      await window.getByTestId("terminal-more-menu-btn").click();
      await window.getByRole("menuitem", { name: /光标样式|Cursor style/i }).click();
      const barRadio = window.getByRole("menuitemradio", { name: "bar" });
      await barRadio.click();
      await expect(barRadio).toHaveAttribute("aria-checked", "true");

      await assertUiInvariants(window, "workbench-m6-settings-radio");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("③ Command Palette (Ctrl+K) 搜索文件/命令与项目/会话切换", async () => {
    let secondRepoDir = "";
    const ctx = await launchIsolatedDesktop(async ({ tempDir }) => {
      secondRepoDir = path.join(tempDir, "repo-second");
      initTempGitRepo(secondRepoDir, "second-only.ts");
    });

    try {
      const { window, repoDir, pageErrors } = ctx;

      // 通过新建/打开项目弹窗添加第二个已有项目并切换到该项目，再切回原项目
      await window.getByTestId("sidebar-new-project-btn").click();
      await expect(window.getByTestId("project-create-modal")).toBeVisible({ timeout: 10_000 });
      await window.getByTestId("project-modal-tab-open").click();
      await window
        .locator('input[placeholder*="输入已有项目"], input[placeholder*="existing folder"]')
        .fill(secondRepoDir);
      await window
        .getByTestId("project-create-modal")
        .getByRole("button", { name: /^打开$|^Open$/i })
        .click();
      await expect(window.getByTestId("project-create-modal")).toBeHidden({ timeout: 15_000 });

      // 再从已注册列表切换回主 repoDir
      await window.getByTestId("sidebar-new-project-btn").click();
      await expect(window.getByTestId("project-create-modal")).toBeVisible({ timeout: 10_000 });
      await window.getByTestId("project-modal-tab-open").click();
      const repoList = window.getByTestId("project-open-registered-list");
      await expect(repoList).toBeVisible({ timeout: 10_000 });
      await repoList
        .locator('[data-testid^="project-open-item-"]')
        .filter({ hasText: path.basename(repoDir) })
        .first()
        .click();
      await expect(window.getByTestId("project-create-modal")).toBeHidden({ timeout: 15_000 });

      // 创建两个会话以便验证会话搜索与切换
      const s1 = await createSessionFromSidebar(window);
      const s2 = await createSessionFromSidebar(window);
      expect(s1).not.toBe(s2);

      // Ctrl+K 搜索文件并打开 README.md
      await window.keyboard.press("Control+k");
      const palette = window.getByTestId("command-palette-modal");
      await expect(palette).toBeVisible({ timeout: 10_000 });
      const paletteInput = palette.locator("input").first();
      await paletteInput.fill("README");
      await palette.locator("button", { hasText: "README.md" }).first().click();
      await expect(palette).toBeHidden({ timeout: 10_000 });
      await expect(window.getByTestId("file-markdown-preview")).toContainText(
        "Equaxis E2E Workspace",
        { timeout: 10_000 }
      );

      // Ctrl+K 输入 ">" 执行主题命令并检验即时生效
      await window.keyboard.press("Control+k");
      await expect(palette).toBeVisible({ timeout: 10_000 });
      await palette.locator("input").first().fill(">02");
      await palette.locator("button", { hasText: /汝窑瓷青|Ru Celadon/i }).first().click();
      await expect(palette).toBeHidden({ timeout: 10_000 });
      await expect(window.locator("html")).toHaveAttribute("data-brand", "celadon");

      // Ctrl+K 切换会话检索模式并选择一条会话
      await window.keyboard.press("Control+k");
      await expect(palette).toBeVisible({ timeout: 10_000 });
      await window.getByTestId("palette-mode-sessions").click();
      await expect(
        palette.locator("button").filter({ hasText: /会话|session|新建/i }).first()
      ).toBeVisible({ timeout: 10_000 });
      await window.keyboard.press("Escape");
      await expect(palette).toBeHidden({ timeout: 10_000 });

      await assertUiInvariants(window, "workbench-m6-command-palette");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("④ 会话管理 MD/JSON 导出与 Split 双栏对比及布局预设切换", async () => {
    const ctx = await launchIsolatedDesktop();
    try {
      const { window, pageErrors } = ctx;

      const s1 = await createSessionFromSidebar(window);
      const s2 = await createSessionFromSidebar(window);

      // 在 s2 中完成一次对话轮次以确保持久化 jsonl 存在可导出内容
      const composer = window.getByTestId("composer-textarea");
      await composer.fill("[E2E:SLOW_REPLY:export-ready:40]");
      await window.getByTestId("composer-send-btn").click();
      await expect(window.getByText("export-ready:完成").first()).toBeVisible({
        timeout: 20_000
      });

      // 通过会话行菜单触发 Split 分屏对比 s1，检验垂直分隔条与对比头栏
      const row1 = window.getByTestId(`session-row-${s1}`);
      await row1.hover();
      await window.getByTestId(`session-more-btn-${s1}`).click();
      await expect(window.getByTestId("session-row-menu")).toBeVisible({ timeout: 5_000 });
      await window
        .getByTestId("session-row-menu")
        .getByRole("button", { name: /分屏对比|Compare split/i })
        .click();

      await expect(window.locator('div[role="separator"][aria-orientation="vertical"]').first()).toBeVisible({
        timeout: 10_000
      });
      await expect(
        window
          .locator(
            'button[aria-label="关闭分屏对比"], button[aria-label="Close comparison"], button[aria-label="关闭窗格"], button[aria-label="Close pane"]'
          )
          .first()
      ).toBeVisible({ timeout: 10_000 });

      // 打开工作区右上角菜单并切换至“布局预设”标签页应用预设
      await window.getByTestId("workspace-panes-menu-btn").click();
      await window.getByTestId("workspace-layout-presets-btn").click();
      const presetsMenu = window.getByTestId("workspace-layout-presets-menu");
      await expect(presetsMenu).toBeVisible({ timeout: 5_000 });
      await presetsMenu.locator('[data-testid^="layout-preset-apply-"]').first().click();

      // 打开会话治理面板检验 MD 与 JSON 导出按钮与导出完成提示
      await openSettingsTab(window, "unassigned");
      const govPanel = window.getByTestId("sessions-governance-panel");
      await expect(govPanel).toBeVisible({ timeout: 10_000 });
      const targetRow = window.getByTestId(`gov-session-${s2}`);
      await expect(targetRow).toBeVisible({ timeout: 10_000 });

      const mdDownload = window.waitForEvent("download", { timeout: 2_000 }).catch(() => null);
      await targetRow.getByRole("button", { name: "MD", exact: true }).click();
      await mdDownload;
      await expect(window.getByText(/已导出.*\.md|Exported.*\.md/i)).toBeVisible({
        timeout: 10_000
      });

      const jsonDownload = window.waitForEvent("download", { timeout: 2_000 }).catch(() => null);
      await targetRow.getByRole("button", { name: "JSON", exact: true }).click();
      await jsonDownload;
      await expect(window.getByText(/已导出.*\.json|Exported.*\.json/i)).toBeVisible({
        timeout: 10_000
      });

      await assertUiInvariants(window, "workbench-m6-json-export");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("⑤ 主题切换（暮墨温玉/汝窑瓷青/宣纸墨石）与中/英语言切换即时生效", async () => {
    const ctx = await launchIsolatedDesktop();
    try {
      const { window, pageErrors } = ctx;
      const htmlEl = window.locator("html");

      await openSettingsTab(window, "appearance");
      await window.getByRole("button", { name: /汝窑瓷青|Ru Celadon/i }).click();
      await expect(htmlEl).toHaveAttribute("data-brand", "celadon");
      await expect(htmlEl).not.toHaveClass(/\bdark\b/);

      await window.getByRole("button", { name: /宣纸墨石|Atelier Stone/i }).click();
      await expect(htmlEl).toHaveAttribute("data-brand", "atelier");

      await window.getByRole("button", { name: /暮墨温玉|Twilight Ink/i }).click();
      await expect(htmlEl).toHaveAttribute("data-brand", "obsidian");
      await expect(htmlEl).toHaveClass(/\bdark\b/);

      // 切换语言为 English 并验证 UI 即时英文化，随后切回简体中文
      await openSettingsTab(window, "general");
      await window.getByRole("button", { name: "English", exact: true }).click();
      await expect(htmlEl).toHaveAttribute("lang", "en");
      await expect(window.getByRole("dialog")).toContainText("General", {
        timeout: 10_000
      });

      await window.getByRole("button", { name: "简体中文", exact: true }).click();
      await expect(htmlEl).toHaveAttribute("lang", "zh-CN");
      await expect(window.getByRole("dialog")).toContainText("通用", {
        timeout: 10_000
      });

      await assertUiInvariants(window, "workbench-m6-theme-locale");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });
});
