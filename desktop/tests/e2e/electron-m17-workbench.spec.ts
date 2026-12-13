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

function initTempGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  runGit(repoDir, ["init"]);
  runGit(repoDir, ["config", "user.email", "e2e@equaxis.local"]);
  runGit(repoDir, ["config", "user.name", "Equaxis E2E"]);
  runGit(repoDir, ["branch", "-M", "main"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Equaxis M17 E2E Repo\n", "utf8");
  runGit(repoDir, ["add", "README.md"]);
  runGit(repoDir, ["commit", "-m", "chore: init m17 e2e repo"]);
}

interface IsolatedDesktopHarness {
  electronApp: ElectronApplication;
  window: Page;
  repoDir: string;
  pageErrors: Error[];
  cleanup: () => Promise<void>;
}

function encodePiProjectDirName(cwd: string): string {
  return `--${path.resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

function seedJsonlSession(params: {
  piAgentDir: string;
  cwd: string;
  sessionId: string;
  name: string;
  messages: Array<{ role: "user" | "assistant"; text: string }>;
}): string {
  const realCwd = fs.existsSync(params.cwd) ? fs.realpathSync(params.cwd) : path.resolve(params.cwd);
  const createdAt = "2026-12-06T20:00:00.000Z";
  const filePath = path.join(
    params.piAgentDir,
    "sessions",
    encodePiProjectDirName(realCwd),
    `2026-12-06T20-00-00-000Z_${params.sessionId}.jsonl`
  );
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lines = [
    JSON.stringify({ type: "session", version: 3, id: params.sessionId, timestamp: createdAt, cwd: realCwd }),
    JSON.stringify({ type: "session_info", id: `${params.sessionId}-info`, timestamp: createdAt, name: params.name })
  ];
  params.messages.forEach((msg, idx) => {
    const tsMs = Date.parse(createdAt) + (idx + 1) * 1000;
    const tsIso = new Date(tsMs).toISOString();
    lines.push(
      JSON.stringify({
        type: "message",
        id: `${params.sessionId}-m-${idx}`,
        parentId: idx === 0 ? null : `${params.sessionId}-m-${idx - 1}`,
        timestamp: tsIso,
        message: { role: msg.role, content: [{ type: "text", text: msg.text }], timestamp: tsMs }
      })
    );
  });
  fs.writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
  return filePath;
}

async function launchIsolatedDesktop(
  prepare?: (ctx: { tempDir: string; repoDir: string; e2eHomeDir: string; piAgentDir: string }) => void
): Promise<IsolatedDesktopHarness> {
  const tempBase = fs.realpathSync(os.tmpdir());
  const tempDir = fs.mkdtempSync(path.join(tempBase, "equaxis-pw-m17-"));
  const repoDir = path.join(tempDir, "repo");
  const e2eHomeDir = path.join(tempDir, "home");
  const piAgentDir = path.join(e2eHomeDir, ".pi", "agent");
  fs.mkdirSync(piAgentDir, { recursive: true });
  initTempGitRepo(repoDir);
  prepare?.({ tempDir, repoDir, e2eHomeDir, piAgentDir });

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
      // catch-ok: 调整窗口尺寸竞争失败时不阻断 E2E 启动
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

  return { electronApp, window, repoDir, pageErrors, cleanup };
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

test.describe("Equaxis Desktop M17a 多窗口、对话检索与脱敏导出 E2E", () => {
  test("① 从会话行菜单在新窗口打开独立会话，关闭子窗口后主窗口保持存活", async () => {
    const ctx = await launchIsolatedDesktop();
    try {
      const { electronApp, window, pageErrors } = ctx;
      const s1 = await createSessionFromSidebar(window);
      const s2 = await createSessionFromSidebar(window);
      expect(s1).not.toBe(s2);

      // 打开 s1 行操作菜单并点击「在新窗口打开」
      const row1 = window.getByTestId(`session-row-${s1}`);
      await row1.hover();
      await window.getByTestId(`session-more-btn-${s1}`).click();
      await expect(window.getByTestId("session-row-menu")).toBeVisible({ timeout: 5_000 });
      await window.getByTestId("row-menu-open-window-btn").click();

      // The floating mascot is shared across all workbench windows.
      const workbenches = () => electronApp.windows().filter((w) => !w.url().endsWith("/mascot.html"));
      const mascots = () => electronApp.windows().filter((w) => w.url().endsWith("/mascot.html"));
      await expect.poll(() => workbenches().length, { timeout: 15_000 }).toBe(2);
      const secondaryWin = workbenches().find((w) => w !== window);
      expect(secondaryWin).toBeDefined();

      const secondaryErrors: Error[] = [];
      secondaryWin!.on("pageerror", (err) => {
        secondaryErrors.push(err);
      });
      await secondaryWin!.waitForLoadState("domcontentloaded");
      expect(secondaryWin!.url()).toContain(`session=${encodeURIComponent(s1)}`);
      expect(secondaryWin!.url()).toContain("compact=1");
      await expect(secondaryWin!.getByTestId("composer-textarea")).toBeVisible({
        timeout: 15_000
      });

      const windowList = await window.evaluate(async () => {
        const api = (globalThis as unknown as {
          equaxis?: { windowList?: () => Promise<unknown[]> };
        }).equaxis;
        return (await api?.windowList?.()) ?? [];
      });
      expect(windowList.length).toBe(2);
      await expect.poll(() => mascots().length).toBe(1);
      const mascot = mascots()[0];

      // 关闭次级窗口并确认主窗口依然存活可交互
      await secondaryWin!.close();
      await expect.poll(() => workbenches().length, { timeout: 10_000 }).toBe(1);
      expect(mascots()).toHaveLength(1);
      expect(mascots()[0]).toBe(mascot);
      await expect(window.getByTestId("composer-textarea")).toBeVisible();
      await assertUiInvariants(window, "m17-split-popout");
      expect(secondaryErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("② 对话内 Ctrl+F 检索定位高亮与 Esc 关闭", async () => {
    const ctx = await launchIsolatedDesktop();
    try {
      const { window, pageErrors } = ctx;
      await createSessionFromSidebar(window);

      const composer = window.getByTestId("composer-textarea");
      await composer.fill("[E2E:SLOW_REPLY:needle-m17:30]");
      await window.getByTestId("composer-send-btn").click();
      await expect(window.getByText("needle-m17:完成").first()).toBeVisible({
        timeout: 20_000
      });

      await composer.focus();
      const findShortcut = process.platform === "darwin" ? "Meta+f" : "Control+f";
      await window.keyboard.press(findShortcut);
      await expect(window.getByTestId("chat-find-bar")).toBeVisible({ timeout: 5_000 });

      const findInput = window.getByTestId("chat-find-input");
      await findInput.fill("needle-m17");
      await expect(window.getByTestId("chat-find-count")).toContainText(/1\s*\/\s*[1-9]/, {
        timeout: 5_000
      });
      await expect(window.locator("mark").first()).toContainText("needle-m17", {
        timeout: 5_000
      });

      await findInput.press("Escape");
      await expect(window.getByTestId("chat-find-bar")).toBeHidden({ timeout: 5_000 });
      await assertUiInvariants(window, "m17-find-bar");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("③ 会话脱敏 HTML 导出保留离线结构并 100% 抹除敏感凭据", async () => {
    const sessionId = "m17-export-e2e-1";
    const secretApiKey = "sk-proj-m17TestSecretKey9876543210";
    const secretBearer = "Bearer tok-m17-secret-bearer-value";
    const ctx = await launchIsolatedDesktop(({ repoDir, piAgentDir }) => {
      seedJsonlSession({
        piAgentDir,
        cwd: repoDir,
        sessionId,
        name: "M17 Export Secret Redaction",
        messages: [
          {
            role: "user",
            text: `Inspect html-safe-export with ${secretApiKey} and ${secretBearer}`
          },
          {
            role: "assistant",
            text: "Report ready: html-safe export verified cleanly."
          }
        ]
      });
    });
    try {
      const { window, pageErrors } = ctx;

      // 等待侧边栏显示已落盘历史会话并通过行菜单触发 HTML 导出下载事件
      const row = window.getByTestId(`session-row-${sessionId}`);
      await expect(row).toBeVisible({ timeout: 15_000 });
      await row.hover();
      await window.getByTestId(`session-more-btn-${sessionId}`).click();
      await expect(window.getByTestId("session-row-menu")).toBeVisible({ timeout: 5_000 });
      const downloadPromise = window.waitForEvent("download", { timeout: 5_000 }).catch(() => null);
      await window.getByTestId("row-menu-export-html-btn").click();
      const download = await downloadPromise;
      if (download) {
        expect(download.suggestedFilename()).toMatch(/\.html$/i);
      }

      // 校验 sessionsExport(html) 返回完整离线 HTML 且敏感凭据 0 泄漏
      const exportResult = await window.evaluate(async (sid) => {
        const api = (globalThis as unknown as {
          equaxis: {
            sessionsExport: (input: { sessionId: string; format: "html" }) => Promise<{
              format: string;
              fileName: string;
              content: string;
            }>;
          };
        }).equaxis;
        return await api.sessionsExport({ sessionId: sid, format: "html" });
      }, sessionId);
      expect(exportResult.format).toBe("html");
      expect(exportResult.fileName).toMatch(/\.html$/i);
      expect(exportResult.content).toMatch(/<!doctype html>/i);
      expect(exportResult.content).toContain("html-safe-export");
      expect(exportResult.content).toContain("Report ready: html-safe export verified cleanly.");
      expect(exportResult.content).not.toContain(secretApiKey);
      expect(exportResult.content).not.toContain("tok-m17-secret-bearer-value");

      await assertUiInvariants(window, "m17-html-export");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });
});
