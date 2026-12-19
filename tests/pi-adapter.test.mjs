import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPiRpcClient,
  findPiAiProvidersDataDir,
  loadPiAiBuiltinCatalog,
  loadPiCodingAgentModule
} from "../src/pi-adapter/index.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function walkMjsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkMjsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".mjs")) {
      out.push(full);
    }
  }
  return out;
}

test("pi-adapter 统一加载 @earendil-works/pi-coding-agent 与 pi-ai 内置模型目录", async () => {
  const dataDir = findPiAiProvidersDataDir();
  assert.ok(dataDir && fs.existsSync(dataDir), "应探测到 pi-ai 内置服务商数据目录");

  const catalog = loadPiAiBuiltinCatalog();
  assert.ok(catalog.size > 0, "内置模型目录应包含可用服务商");
  assert.ok(catalog.has("anthropic") || catalog.has("openai"), "内置目录应含主流内置服务商");

  const mod1 = await loadPiCodingAgentModule();
  const mod2 = await loadPiCodingAgentModule();
  assert.equal(mod1, mod2, "loadPiCodingAgentModule 应复用进程级单例缓存");
  assert.equal(typeof mod1.RpcClient, "function");
  assert.equal(typeof mod1.SessionManager?.forkFrom, "function");
  assert.equal(typeof createPiRpcClient, "function");
});

test("src/ 业务层仅允许通过 src/pi-adapter/index.mjs 导入 @earendil-works/pi-coding-agent", () => {
  const srcDir = path.join(repoRoot, "src");
  const adapterFile = path.resolve(srcDir, "pi-adapter", "index.mjs");
  const directImportRe =
    /(?:import\s+[^;]*?from\s*["']@earendil-works\/pi-coding-agent["']|import\s*\(\s*["']@earendil-works\/pi-coding-agent["']\s*\))/;

  const offenders = [];
  for (const file of walkMjsFiles(srcDir)) {
    if (path.resolve(file) === adapterFile) continue;
    const text = fs.readFileSync(file, "utf8");
    if (directImportRe.test(text)) {
      offenders.push(path.relative(repoRoot, file).replaceAll("\\", "/"));
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `src/ 业务层不得绕过 src/pi-adapter/index.mjs 直接导入 @earendil-works/pi-coding-agent: ${offenders.join(", ")}`
  );
});
