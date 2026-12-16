import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { _electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { assertUiInvariants } from "./ui-invariants";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..", "..");
const repoRoot = path.resolve(desktopRoot, "..");
const mainEntry = path.join(desktopRoot, "dist", "main", "index.mjs");
const mockAgentCliPath = path.join(__dirname, "mock-agent-cli.mjs");

const require = createRequire(import.meta.url);
const electronPath = require("electron") as string;

const RETRYABLE_RM_CODES = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]);

interface CreatedTurnCheckpoint {
  id: string;
  commit: string;
  label: string;
  createdAt: string;
}

interface SeedMessageSpec {
  id: string;
  role: "user" | "assistant";
  text: string;
  timestampMs: number;
}

interface IsolatedCheckpointHarness {
  electronApp: ElectronApplication;
  window: Page;
  tempDir: string;
  repoDir: string;
  e2eHomeDir: string;
  piAgentDir: string;
  pageErrors: Error[];
  cleanup: () => Promise<void>;
}

/** 递归删除隔离测试目录，兼容 Windows 句柄释放延迟重试 */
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
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Equaxis Checkpoint E2E\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const e2eVersion = 1;\n", "utf8");
  runGit(repoDir, ["add", "README.md", "app.ts"]);
  runGit(repoDir, ["commit", "-m", "chore: initial checkpoint e2e repo"]);
}

function encodePiSessionDirName(cwd: string): string {
  let resolved = path.resolve(cwd);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // catch-ok: realpath 解析失败时回退到 path.resolve 结果
  }
  return `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

/** 在测试隔离的 Pi 会话目录下写入符合树形协议的 .jsonl 历史会话文件 */
function writePrepopulatedSessionJsonl(opts: {
  piAgentDir: string;
  repoDir: string;
  sessionId: string;
  createdAtIso: string;
  messages: SeedMessageSpec[];
}): string {
  const encodedDir = path.join(opts.piAgentDir, "sessions", encodePiSessionDirName(opts.repoDir));
  fs.mkdirSync(encodedDir, { recursive: true });
  const filePrefix = opts.createdAtIso.replace(/[:.]/g, "-");
  const sessionPath = path.join(encodedDir, `${filePrefix}_${opts.sessionId}.jsonl`);
  const lines: string[] = [
    JSON.stringify({
      type: "session",
      version: 3,
      id: opts.sessionId,
      timestamp: opts.createdAtIso,
      cwd: opts.repoDir
    })
  ];

  let parentId: string | null = null;
  for (const msg of opts.messages) {
    const isoTs = new Date(msg.timestampMs).toISOString();
    lines.push(
      JSON.stringify({
        type: "message",
        id: msg.id,
        parentId,
        timestamp: isoTs,
        message:
          msg.role === "user"
            ? {
                role: "user",
                content: [{ type: "text", text: msg.text }],
                timestamp: msg.timestampMs
              }
            : {
                role: "assistant",
                content: [{ type: "text", text: msg.text }],
                provider: "mock",
                model: "mock-e2e-1",
                stopReason: "stop",
                timestamp: msg.timestampMs
              }
      })
    );
    parentId = msg.id;
  }

  fs.writeFileSync(sessionPath, `${lines.join("\n")}\n`, "utf8");
  return sessionPath;
}

/** 调用仓库 checkpoint-manager 为测试工作区生成影子快照（优先走 Shadow Git） */
async function createWorkspaceCheckpoint(
  repoDir: string,
  label: string
): Promise<CreatedTurnCheckpoint> {
  const mod = (await import(
    pathToFileURL(path.join(repoRoot, "src", "checkpoint-manager.mjs")).href
  )) as {
    createTurnCheckpoint: (
      params: { cwd: string; label: string },
      runtimeOpts: { repoRoot: string }
    ) => Promise<CreatedTurnCheckpoint>;
  };
  return await mod.createTurnCheckpoint({ cwd: repoDir, label }, { repoRoot });
}

/** 启动完全隔离的 Electron 桌面端实例，并在启动前执行前置工作区/会话构造钩子 */
async function launchIsolatedDesktop(
  beforeLaunch?: (ctx: {
    repoDir: string;
    e2eHomeDir: string;
    piAgentDir: string;
  }) => Promise<void>
): Promise<IsolatedCheckpointHarness> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pw-checkpoint-"));
  const repoDir = path.join(tempDir, "repo");
  const e2eHomeDir = path.join(tempDir, "home");
  const piAgentDir = path.join(e2eHomeDir, ".equaxis", "agent");
  fs.mkdirSync(piAgentDir, { recursive: true });
  initTempGitRepo(repoDir);

  if (beforeLaunch) {
    const previousHome = process.env.EQUAXIS_HOME;
    try {
      process.env.EQUAXIS_HOME = e2eHomeDir;
      await beforeLaunch({ repoDir, e2eHomeDir, piAgentDir });
    } finally {
      if (previousHome === undefined) delete process.env.EQUAXIS_HOME;
      else process.env.EQUAXIS_HOME = previousHome;
    }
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
    EQUAXIS_HOME: e2eHomeDir,
    EQUAXIS_AGENT_DIR: piAgentDir,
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
      // catch-ok: 调整测试窗口大小或聚焦失败时不阻断 E2E 流程
    });
  await window.bringToFront().catch(() => {
    // catch-ok: 窗口置前失败时允许继续执行可见性断言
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
      // catch-ok: 忽略 Electron 退出竞争异常以确保临时目录被清理
    }
    await removeDirWithRetry(tempDir);
  };

  return { electronApp, window, tempDir, repoDir, e2eHomeDir, piAgentDir, pageErrors, cleanup };
}

/** 通过工作区右上角面板菜单打开 Changes (Diff) 面板 */
async function openChangesPane(window: Page): Promise<void> {
  await window.getByTestId("workspace-panes-menu-btn").click();
  await window.getByTestId("pane-menu-item-diff").click();
  await expect(window.getByTestId("checkpoint-timeline-bar")).toBeVisible({ timeout: 15_000 });
}

test.describe("Equaxis Desktop 检查点二次确认弹窗与代码+对话同步回滚 E2E", () => {
  test("① 选中快照预览 dryRun 影响、取消不改动状态，确认后代码与对话同步恢复", async () => {
    const sessionId = "sess-e2e-rewind-sync";
    let checkpointId = "";
    let sessionPath = "";

    const ctx = await launchIsolatedDesktop(async ({ repoDir, piAgentDir }) => {
      const tTurn1User = Date.now() - 20_000;
      const tTurn1Assistant = tTurn1User + 500;
      const checkpoint = await createWorkspaceCheckpoint(repoDir, "e2e-before-turn2");
      checkpointId = checkpoint.id;
      const checkpointMs = Date.parse(checkpoint.createdAt);

      const tTurn2User = Math.max(Date.now(), checkpointMs + 5_000);
      const tTurn2Assistant = tTurn2User + 500;

      sessionPath = writePrepopulatedSessionJsonl({
        piAgentDir,
        repoDir,
        sessionId,
        createdAtIso: new Date(tTurn1User - 1_000).toISOString(),
        messages: [
          {
            id: "msg-t1-u",
            role: "user",
            text: "第一轮：确认基线版本 app.ts",
            timestampMs: tTurn1User
          },
          {
            id: "msg-t1-a",
            role: "assistant",
            text: "第一轮已完成：e2eVersion = 1 基线就绪。",
            timestampMs: tTurn1Assistant
          },
          {
            id: "msg-t2-u",
            role: "user",
            text: "第二轮：升级 app.ts 并新增 turn2-added.ts",
            timestampMs: tTurn2User
          },
          {
            id: "msg-t2-a",
            role: "assistant",
            text: "第二轮已修改 app.ts 并创建 turn2-added.ts。",
            timestampMs: tTurn2Assistant
          }
        ]
      });

      // 在快照之后构造真实工作区变更：修改已有文件 app.ts + 新增 untracked 文件 turn2-added.ts
      fs.writeFileSync(path.join(repoDir, "app.ts"), "export const e2eVersion = 2;\n", "utf8");
      fs.writeFileSync(
        path.join(repoDir, "turn2-added.ts"),
        "export const addedInTurn2 = true;\n",
        "utf8"
      );
    });

    try {
      const { window, repoDir, pageErrors } = ctx;

      // 1) 在侧栏选中预置会话并确认两轮对话均已渲染
      const sessionRow = window.getByTestId(`session-row-${sessionId}`);
      await expect(sessionRow).toBeVisible({ timeout: 15_000 });
      await sessionRow.click();
      await expect(window.locator("main")).toContainText("第一轮：确认基线版本 app.ts", {
        timeout: 15_000
      });
      await expect(window.locator("main")).toContainText("第二轮：升级 app.ts 并新增 turn2-added.ts", {
        timeout: 15_000
      });

      // 2) 打开 Changes 面板并选中目标快照
      await openChangesPane(window);
      const cpChip = window.getByTestId(`checkpoint-item-${checkpointId}`);
      await expect(cpChip).toBeVisible({ timeout: 15_000 });
      await cpChip.click();
      await expect(window.getByTestId("checkpoint-detail-drawer")).toBeVisible({ timeout: 15_000 });

      // 3) 点击「代码+对话同步回滚」触发前置 dryRun 并弹出二次确认对话框
      await window.getByTestId("checkpoint-restore-sync-btn").click();
      const dialog = window.getByTestId("checkpoint-restore-confirm-dialog");
      await expect(dialog).toBeVisible({ timeout: 15_000 });
      await expect(window.getByTestId("checkpoint-preview-restored-files")).toContainText("app.ts");
      await expect(window.getByTestId("checkpoint-preview-deleted-files")).toContainText(
        "turn2-added.ts"
      );
      await expect(window.getByTestId("checkpoint-preview-chat-turns")).toContainText(/1\s*轮|1\s*turn/i);
      await expect(window.getByTestId("checkpoint-preview-chat-turns")).toContainText(".bak");

      // 4) 点击「取消」：弹窗关闭，代码与对话保持原样，未触发实质回滚
      await window.getByTestId("checkpoint-confirm-cancel-btn").click();
      await expect(dialog).toBeHidden({ timeout: 10_000 });
      expect(fs.readFileSync(path.join(repoDir, "app.ts"), "utf8")).toContain("e2eVersion = 2");
      expect(fs.existsSync(path.join(repoDir, "turn2-added.ts"))).toBe(true);
      await expect(window.locator("main")).toContainText("第二轮：升级 app.ts 并新增 turn2-added.ts");

      // 5) 再次点击「代码+对话同步回滚」并点击「确认回滚」
      await window.getByTestId("checkpoint-restore-sync-btn").click();
      await expect(dialog).toBeVisible({ timeout: 15_000 });
      await window.getByTestId("checkpoint-confirm-execute-btn").click();

      await expect(dialog).toBeHidden({ timeout: 15_000 });
      await expect(window.getByTestId("checkpoint-status-banner")).toBeVisible({ timeout: 15_000 });
      await expect(window.getByTestId("checkpoint-status-banner")).toContainText(/已回滚至|Restored to/);

      // 验证工作区代码与新增文件已回滚至快照点
      await expect
        .poll(() => fs.readFileSync(path.join(repoDir, "app.ts"), "utf8"), { timeout: 15_000 })
        .toContain("e2eVersion = 1");
      await expect
        .poll(() => fs.existsSync(path.join(repoDir, "turn2-added.ts")), { timeout: 15_000 })
        .toBe(false);

      // 验证 UI 对话记录同步回退到第 1 轮，且保留第 1 轮消息、移除第 2 轮消息
      await expect(window.locator("main")).toContainText("第一轮：确认基线版本 app.ts");
      await expect(window.locator("main")).toContainText("第一轮已完成：e2eVersion = 1 基线就绪。");
      await expect(window.locator("main")).not.toContainText(
        "第二轮：升级 app.ts 并新增 turn2-added.ts"
      );
      await expect(window.locator("main")).not.toContainText(
        "第二轮已修改 app.ts 并创建 turn2-added.ts。"
      );

      // 验证后端 sessionRewind 已在会话目录生成 .bak 持久化备份
      const sessionDir = path.dirname(sessionPath);
      const baseName = path.basename(sessionPath);
      await expect
        .poll(
          () =>
            fs
              .readdirSync(sessionDir)
              .some((name) => name.startsWith(baseName) && name.includes(".bak")),
          { timeout: 15_000 }
        )
        .toBe(true);

      await assertUiInvariants(window, "checkpoint-restore-both");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("② 仅回滚代码模式下确认弹窗提示保留对话，确认后仅恢复代码而保留全部对话", async () => {
    const sessionId = "sess-e2e-code-only";
    let checkpointId = "";

    const ctx = await launchIsolatedDesktop(async ({ repoDir, piAgentDir }) => {
      const tTurn1User = Date.now() - 20_000;
      const tTurn1Assistant = tTurn1User + 500;
      const checkpoint = await createWorkspaceCheckpoint(repoDir, "e2e-code-only-snap");
      checkpointId = checkpoint.id;
      const checkpointMs = Date.parse(checkpoint.createdAt);

      const tTurn2User = Math.max(Date.now(), checkpointMs + 5_000);
      const tTurn2Assistant = tTurn2User + 500;

      writePrepopulatedSessionJsonl({
        piAgentDir,
        repoDir,
        sessionId,
        createdAtIso: new Date(tTurn1User - 1_000).toISOString(),
        messages: [
          {
            id: "co-t1-u",
            role: "user",
            text: "基线轮次：保持初始代码",
            timestampMs: tTurn1User
          },
          {
            id: "co-t1-a",
            role: "assistant",
            text: "基线轮次已就绪",
            timestampMs: tTurn1Assistant
          },
          {
            id: "co-t2-u",
            role: "user",
            text: "后续轮次：仅回滚代码应保留本条消息",
            timestampMs: tTurn2User
          },
          {
            id: "co-t2-a",
            role: "assistant",
            text: "后续轮次助手回复也应完整保留",
            timestampMs: tTurn2Assistant
          }
        ]
      });

      fs.writeFileSync(path.join(repoDir, "app.ts"), "export const e2eVersion = 99;\n", "utf8");
      fs.writeFileSync(
        path.join(repoDir, "turn2-only-code.ts"),
        "export const tempFile = true;\n",
        "utf8"
      );
    });

    try {
      const { window, repoDir, pageErrors } = ctx;
      const sessionRow = window.getByTestId(`session-row-${sessionId}`);
      await expect(sessionRow).toBeVisible({ timeout: 15_000 });
      await sessionRow.click();
      await expect(window.locator("main")).toContainText("后续轮次：仅回滚代码应保留本条消息", {
        timeout: 15_000
      });

      await openChangesPane(window);
      const cpChip = window.getByTestId(`checkpoint-item-${checkpointId}`);
      await expect(cpChip).toBeVisible({ timeout: 15_000 });
      await cpChip.click();

      await window.getByTestId("checkpoint-restore-code-btn").click();
      const dialog = window.getByTestId("checkpoint-restore-confirm-dialog");
      await expect(dialog).toBeVisible({ timeout: 15_000 });
      await expect(window.getByTestId("checkpoint-preview-restored-files")).toContainText("app.ts");
      await expect(window.getByTestId("checkpoint-preview-deleted-files")).toContainText(
        "turn2-only-code.ts"
      );
      await expect(window.getByTestId("checkpoint-preview-chat-turns")).toContainText(
        /保留全部对话记录|all conversation messages will be preserved/i
      );

      await window.getByTestId("checkpoint-confirm-execute-btn").click();
      await expect(dialog).toBeHidden({ timeout: 15_000 });
      await expect(window.getByTestId("checkpoint-status-banner")).toBeVisible({ timeout: 15_000 });

      await expect
        .poll(() => fs.readFileSync(path.join(repoDir, "app.ts"), "utf8"), { timeout: 15_000 })
        .toContain("e2eVersion = 1");
      await expect
        .poll(() => fs.existsSync(path.join(repoDir, "turn2-only-code.ts")), { timeout: 15_000 })
        .toBe(false);

      await expect(window.locator("main")).toContainText("后续轮次：仅回滚代码应保留本条消息");
      await expect(window.locator("main")).toContainText("后续轮次助手回复也应完整保留");
      await assertUiInvariants(window, "checkpoint-restore-code-only");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });
});
