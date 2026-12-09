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
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Equaxis Swarm & MCP E2E\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 1;\n", "utf8");
  runGit(repoDir, ["add", "README.md", "app.ts"]);
  runGit(repoDir, ["commit", "-m", "chore: initial swarm mcp repo"]);
}

function seedSwarmWorkspace(repoDir: string): string {
  const swarmDir = path.join(repoDir, ".pi", "runtime", "swarms", "default");
  fs.mkdirSync(swarmDir, { recursive: true });
  const now = new Date().toISOString();

  const roster = {
    schemaVersion: 1,
    swarmId: "default",
    title: "E2E Swarm Validation",
    status: "running",
    cwd: repoDir,
    coordinatorSessionId: "coord-e2e-1",
    maxWorkers: 8,
    maxDepth: 2,
    totalCostUsd: 0.18,
    maxCostUsd: 2.0,
    costBrakeTriggered: false,
    createdAt: now,
    updatedAt: now,
    members: {
      coordinator: {
        name: "coordinator",
        role: "coordinator",
        parent: null,
        depth: 0,
        state: "working",
        sessionId: "coord-e2e-1",
        workspaceMode: "inherit",
        cwd: repoDir,
        costUsd: 0.06,
        lastReadSeq: 2,
        waitSince: null,
        pendingMentions: [],
        createdAt: now,
        updatedAt: now
      },
      "worker-alpha": {
        name: "worker-alpha",
        role: "worker",
        parent: "coordinator",
        depth: 1,
        state: "working",
        sessionId: "worker-alpha-sess",
        modelLabel: "openai/gpt-5",
        workspaceMode: "worktree",
        cwd: repoDir,
        worktreeBranch: "swarm/default/worker-alpha",
        taskSummary: "Inspect hub control-plane routes",
        costUsd: 0.12,
        lastReadSeq: 2,
        waitSince: null,
        pendingMentions: [],
        createdAt: now,
        updatedAt: now
      },
      "worker-beta": {
        name: "worker-beta",
        role: "worker",
        parent: "coordinator",
        depth: 1,
        state: "waiting",
        workspaceMode: "inherit",
        cwd: repoDir,
        taskSummary: "Verify MCP sandbox postMessage nonce",
        costUsd: 0,
        lastReadSeq: 2,
        waitSince: null,
        pendingMentions: [],
        createdAt: now,
        updatedAt: now
      }
    }
  };

  const plan = {
    schemaVersion: 1,
    swarmId: "default",
    title: "E2E Swarm Validation",
    objective: "Verify real-time roster, shared board, and hive graph telemetry",
    threads: [
      { id: "th-1", title: "Audit HTTP routes", status: "in_progress", assignee: "worker-alpha" },
      { id: "th-2", title: "Run sandbox E2E", status: "completed", assignee: "worker-beta" }
    ],
    updatedAt: now
  };

  const boardLines = [
    {
      seq: 1,
      ts: now,
      agent: "coordinator",
      kind: "assignment",
      text: "@worker-beta Inspect control-plane routes and report back",
      mentions: ["worker-beta"],
      swarmId: "default"
    },
    {
      seq: 2,
      ts: now,
      agent: "worker-alpha",
      kind: "post",
      text: "@coordinator [done] Verified 11 hub-daemon modules",
      mentions: ["coordinator"],
      swarmId: "default"
    }
  ];

  fs.writeFileSync(path.join(swarmDir, "roster.json"), JSON.stringify(roster, null, 2), "utf8");
  fs.writeFileSync(path.join(swarmDir, "plan.json"), JSON.stringify(plan, null, 2), "utf8");
  fs.writeFileSync(
    path.join(swarmDir, "board.jsonl"),
    boardLines.map((l) => JSON.stringify(l)).join("\n") + "\n",
    "utf8"
  );
  return path.join(swarmDir, "board.jsonl");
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
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pw-sm-"));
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
      // catch-ok: 调整窗口尺寸竞争失败时不阻断 E2E
    });
  await window.bringToFront().catch(() => {
    // catch-ok: 置前失败时不阻断测试 assertions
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
      // catch-ok: 忽略退出竞争异常
    }
    await removeDirWithRetry(tempDir);
  };

  return { electronApp, window, tempDir, repoDir, e2eHomeDir, pageErrors, cleanup };
}

test.describe("Equaxis Desktop MCP App 沙箱、Swarm 与自动更新 E2E", () => {
  test("① MCP App 沙箱 iframe 安全策略、合法 nonce postMessage 与伪造消息阻断", async () => {
    const ctx = await launchIsolatedDesktop();
    try {
      const { window, pageErrors } = ctx;

      await window.getByTestId("workspace-panes-menu-btn").click();
      await window.getByTestId("pane-menu-item-preview").click();
      await window.getByTestId("preview-open-mcp-app-empty-btn").click();

      await expect(window.getByTestId("mcp-app-source-sample-btn")).toBeVisible({ timeout: 10_000 });
      await window.getByTestId("mcp-app-sample-csp-security-probe").click();
      await expect(window.getByTestId("mcp-app-sandbox-view")).toBeVisible({ timeout: 10_000 });
      await expect(window.getByTestId("mcp-app-sandbox-iframe")).toBeVisible({ timeout: 10_000 });

      // 展开安全策略说明，并验证桥接事件抽屉可隐藏与重新展开
      await window.getByTestId("mcp-app-security-toggle").click();
      await expect(window.getByTestId("mcp-app-security-details")).toContainText("CSP:", {
        timeout: 5_000
      });
      const drawer = window.getByTestId("mcp-app-events-drawer");
      if (await drawer.isVisible().catch(() => false)) {
        await window.getByTestId("mcp-app-events-toggle-btn").click();
        await expect(drawer).toBeHidden({ timeout: 5_000 });
      }
      await window.getByTestId("mcp-app-events-toggle-btn").click();
      await expect(drawer).toBeVisible({ timeout: 5_000 });

      // 等待沙箱就绪信号，随后点击合法 nonce 与伪造 nonce 按钮校验严格消息鉴权
      await expect(window.getByTestId("mcp-app-sandbox-view")).toContainText(/就绪|Ready/, {
        timeout: 15_000
      });
      const frame = window.frameLocator('[data-testid="mcp-app-sandbox-iframe"]');
      await frame.locator("#probe-valid-action").click();
      await expect(drawer).toContainText("verified_probe_ping", { timeout: 10_000 });

      await frame.locator("#probe-forged-nonce").click();
      await expect(frame.locator("#probe-log")).toContainText("forged-invalid-nonce", {
        timeout: 5_000
      });
      await window.waitForTimeout(250);
      await expect(drawer).not.toContainText("evil_spoof");

      await frame.locator("#probe-network").click();
      await expect(window.getByTestId("mcp-app-notify-banner")).toContainText("connect-src", {
        timeout: 10_000
      });

      // 验证重新加载按钮工作正常
      await window.getByTestId("mcp-app-reload-btn").click();
      await expect(window.getByTestId("mcp-app-sandbox-iframe")).toBeVisible({ timeout: 10_000 });

      await assertUiInvariants(window, "swarm-mcp-sandbox");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("② Swarm 多智能体面板展示花名册/计划/蜂巢图，并支持共享消息板过滤与实时发言", async () => {
    let boardFile = "";
    const ctx = await launchIsolatedDesktop(({ repoDir }) => {
      boardFile = seedSwarmWorkspace(repoDir);
    });

    try {
      const { window, pageErrors } = ctx;

      await window.getByTestId("workspace-panes-menu-btn").click();
      await window.getByTestId("pane-menu-item-swarm").click();

      await expect(window.getByTestId("swarm-overview-pane")).toBeVisible({ timeout: 15_000 });
      await expect(window.getByTestId("swarm-plan-section")).toBeVisible({ timeout: 10_000 });
      await expect(window.getByTestId("swarm-roster-list")).toBeVisible({ timeout: 10_000 });
      await expect(window.getByTestId("swarm-worker-card-worker-alpha")).toBeVisible({
        timeout: 10_000
      });
      await expect(window.getByTestId("swarm-board-msg-1")).toBeVisible({ timeout: 10_000 });
      await expect(window.getByTestId("swarm-board-msg-2")).toBeVisible({ timeout: 10_000 });

      // 按成员过滤消息板，再切回全部
      await window.getByTestId("swarm-board-filter-worker-alpha").click();
      await expect(window.getByTestId("swarm-board-msg-2")).toBeVisible();
      await expect(window.getByTestId("swarm-board-msg-1")).toBeHidden();
      await window
        .getByTestId("swarm-board-feed")
        .getByRole("button", { name: /^全部$|^All$/i })
        .click();
      await expect(window.getByTestId("swarm-board-msg-1")).toBeVisible();

      // 直接从面板向共享消息板发言并校验回显与落盘
      await window.getByTestId("swarm-board-input").fill("@worker-alpha run final verify");
      await window.getByTestId("swarm-board-send-btn").click();
      await expect(window.getByTestId("swarm-board-msg-3")).toContainText("run final verify", {
        timeout: 15_000
      });
      await expect
        .poll(() => fs.readFileSync(boardFile, "utf8"), { timeout: 10_000 })
        .toContain("run final verify");

      // 切换蜂巢关系图与成员列表标签页
      await window.getByTestId("swarm-tab-graph").click();
      await expect(window.getByTestId("swarm-overview-pane").locator("svg").first()).toBeVisible({
        timeout: 10_000
      });
      await window.getByTestId("swarm-tab-members").click();
      await expect(window.getByTestId("swarm-worker-card-worker-beta")).toBeVisible({
        timeout: 10_000
      });

      await assertUiInvariants(window, "swarm-overview-board");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  test("③ 自动更新检查 UI 流程、发布渠道切换与离线/受限环境结构化状态渲染", async () => {
    const ctx = await launchIsolatedDesktop();
    try {
      const { window, pageErrors } = ctx;

      await window.getByRole("button", { name: /打开设置|Open settings/i }).click();
      await expect(window.getByRole("dialog", { name: /设置|Settings/i })).toBeVisible({
        timeout: 10_000
      });
      await window.getByTestId("settings-tab-system").click();

      const checkBtn = window.getByTestId("system-check-updates-btn");
      await expect(checkBtn).toBeVisible({ timeout: 10_000 });

      // 切换至 beta 渠道并点击检查更新，验证返回结果卡片（无论线上最新或离线降级报错均应结构化渲染且无崩溃）
      await window.getByRole("button", { name: /抢先版|beta/i }).click();
      await checkBtn.click();

      const statusBox = window.getByTestId("system-update-status");
      await expect(statusBox).toBeVisible({ timeout: 25_000 });
      await expect(statusBox).toContainText(
        /已是最新|发现新版本|检查更新失败|Up to date|New version|Update check failed|network|ENOTFOUND|rate limit|HTTP/i,
        { timeout: 10_000 }
      );
      await expect(checkBtn).toBeEnabled({ timeout: 10_000 });

      await assertUiInvariants(window, "swarm-updater-settings");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });
});
