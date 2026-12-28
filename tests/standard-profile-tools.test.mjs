import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { collectIndexFiles } from "../src/code-index.mjs";
import { profileExtensionSelection, RUNTIME_PROFILES } from "../src/runtime-profiles.mjs";
import { defaultToolCatalog } from "../src/tool-catalog.mjs";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");

test("Pi 原生检索铁三角：scripts/equaxis.mjs 默认追加 --tools +grep,+find,+ls 且兼容显式覆盖", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-cli-tools-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const mockPi = path.join(tmpDir, "mock-pi.mjs");
  const argsLog = path.join(tmpDir, "argv.json");
  fs.writeFileSync(
    mockPi,
    `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)), "utf8");\n`,
    "utf8"
  );

  // 1) 未显式传 --tools 时自动附带 --tools +grep,+find,+ls
  execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts", "equaxis.mjs"), "--print"], {
    cwd: REPO_ROOT,
    env: { ...process.env, EQUAXIS_PI_ENTRY: mockPi, ELECTRON_RUN_AS_NODE: "1" },
    windowsHide: true
  });
  const defaultArgs = JSON.parse(fs.readFileSync(argsLog, "utf8"));
  const toolsFlagIdx = defaultArgs.indexOf("--tools");
  assert.notEqual(toolsFlagIdx, -1, "默认参数中必须包含 --tools");
  assert.equal(defaultArgs[toolsFlagIdx + 1], "+grep,+find,+ls");
  assert.ok(defaultArgs.includes("builtin:mcp"), "在 --no-extensions 治理基线下必须默认保留 Pi 原生 builtin:mcp");
  assert.ok(defaultArgs.includes("builtin:codemode"), "默认应一并保留 builtin:codemode 以支持默认 codemode MCP 暴露");

  // 2) 显式传 --no-mcp 时不得注入 builtin:mcp / builtin:codemode
  execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, "scripts", "equaxis.mjs"), "--no-mcp", "--print"],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, EQUAXIS_PI_ENTRY: mockPi, ELECTRON_RUN_AS_NODE: "1" },
      windowsHide: true
    }
  );
  const noMcpArgs = JSON.parse(fs.readFileSync(argsLog, "utf8"));
  assert.ok(!noMcpArgs.includes("builtin:mcp"), "显式 --no-mcp 时不得注入 builtin:mcp");
  assert.ok(!noMcpArgs.includes("builtin:codemode"), "显式 --no-mcp 时不得注入 builtin:codemode");

  // 2) 用户显式传 --tools read,bash 时不覆盖也不重复追加
  execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, "scripts", "equaxis.mjs"), "--tools", "read,bash", "--print"],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, EQUAXIS_PI_ENTRY: mockPi, ELECTRON_RUN_AS_NODE: "1" },
      windowsHide: true
    }
  );
  const customArgs = JSON.parse(fs.readFileSync(argsLog, "utf8"));
  assert.equal(customArgs.filter((x) => x === "--tools").length, 1);
  assert.ok(!customArgs.includes("+grep,+find,+ls"), "显式 --tools 存在时不应注入默认 +grep,+find,+ls");

  // 3) 用户传 --no-tools 时同样尊重显式开关
  execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, "scripts", "equaxis.mjs"), "--no-tools", "--print"],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, EQUAXIS_PI_ENTRY: mockPi, ELECTRON_RUN_AS_NODE: "1" },
      windowsHide: true
    }
  );
  const noToolsArgs = JSON.parse(fs.readFileSync(argsLog, "utf8"));
  assert.ok(!noToolsArgs.includes("+grep,+find,+ls"));
});

test("runtime-profiles & tool-catalog: 去 standard 化后默认 full 全量挂载且按需工具目录完整", () => {
  assert.equal("standard" in RUNTIME_PROFILES, false, "standard profile 应已彻底移除");
  assert.deepEqual(RUNTIME_PROFILES.raw.extensionIds, []);
  assert.deepEqual(RUNTIME_PROFILES.minimal.extensionIds, ["harness-panel", "dashboard-command"]);
  assert.equal(RUNTIME_PROFILES.full.extensionIds, null);
  assert.deepEqual(profileExtensionSelection("full"), { enabled: [] });

  const catalogNames = new Set(defaultToolCatalog.list().map((t) => t.name));
  for (const requiredName of ["grep", "find", "ls", "multi_edit", "lsp_query", "todo_write", "task_update", "task_list", "swarm", "web_search", "web_crawl"]) {
    assert.equal(catalogNames.has(requiredName), true, `defaultToolCatalog 缺少内置工具 ${requiredName}`);
  }
  const preview = defaultToolCatalog.contextPreview();
  const commonNames = new Set(preview.common.map((t) => t.name));
  const tailNames = new Set(preview.tail);
  assert.equal(commonNames.has("multi_edit"), true);
  assert.equal(commonNames.has("grep"), true);
  assert.equal(commonNames.has("find"), true);
  assert.equal(commonNames.has("ls"), true);
  assert.equal(commonNames.has("todo_write"), true);
  assert.equal(commonNames.has("task_update"), true);
  assert.equal(commonNames.has("task_list"), true);
  assert.equal(commonNames.has("lsp_query") || tailNames.has("lsp_query"), true);
  assert.equal(commonNames.has("swarm") || tailNames.has("swarm"), true);
  assert.equal(commonNames.has("web_search") || tailNames.has("web_search"), true);
  assert.ok(defaultToolCatalog.search("lsp_query", { limit: 5 }).some((t) => t.name === "lsp_query"));
  assert.ok(defaultToolCatalog.search("multi_edit", { limit: 5 }).some((t) => t.name === "multi_edit"));
  assert.ok(defaultToolCatalog.search("web search", { limit: 5 }).some((t) => t.name === "web_search"));
});

test("code-index: 移除 desktop 硬编码排除并将默认扫描扩展到 src/packages/desktop/src/.pi/extensions", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-code-index-dirs-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  for (const rel of [
    "src/core.mjs",
    "packages/protocol/item.mjs",
    "desktop/src/main/demo.ts",
    ".pi/extensions/sample.ts"
  ]) {
    const full = path.join(cwd, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "export const ok = 1;\n", "utf8");
  }

  const defaultFiles = collectIndexFiles(cwd).map((f) => path.relative(cwd, f).replaceAll("\\", "/"));
  assert.ok(defaultFiles.includes("src/core.mjs"));
  assert.ok(defaultFiles.includes("packages/protocol/item.mjs"));
  assert.ok(defaultFiles.includes("desktop/src/main/demo.ts"));
  assert.ok(defaultFiles.includes(".pi/extensions/sample.ts"));

  // 从根目录显式扫描时，也不应再忽略 desktop 目录
  const rootFiles = collectIndexFiles(cwd, { includeDirs: ["."] }).map((f) =>
    path.relative(cwd, f).replaceAll("\\", "/")
  );
  assert.ok(rootFiles.includes("desktop/src/main/demo.ts"));
});
