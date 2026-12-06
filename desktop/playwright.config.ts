import os from "node:os";
import path from "node:path";
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: /.*\.spec\.(ts|mts|js|mjs)/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: process.env.CI ? 90_000 : 60_000,
  expect: {
    timeout: 15_000
  },
  use: {
    trace: "retain-on-failure",
    screenshot: "only-on-failure"
  },
  reporter: "list",
  // 将 Playwright 临时产物写入系统临时目录，避免污染仓库工作树
  outputDir: path.join(os.tmpdir(), "equaxis-playwright-e2e-results")
});
