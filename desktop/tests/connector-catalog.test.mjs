import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");
const cacheDir = path.join(
  desktopRoot,
  "node_modules",
  ".cache",
  `connector-catalog-test-${process.pid}-${Date.now()}`
);

let helpersPromise = null;
async function loadConnectorHelpers() {
  if (!helpersPromise) {
    helpersPromise = (async () => {
      fs.mkdirSync(cacheDir, { recursive: true });
      const outFile = path.join(cacheDir, "connector-helpers.mjs");
      await build({
        stdin: {
          contents: [
            'export * from "./src/renderer/components/settings/customize/connector-policy-helpers.ts";'
          ].join("\n"),
          resolveDir: desktopRoot,
          loader: "ts"
        },
        outfile: outFile,
        bundle: true,
        platform: "node",
        format: "esm",
        target: "node20",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        alias: getProtocolEsbuildAlias(repoRoot),
        packages: "external",
        logLevel: "silent"
      });
      return await import(pathToFileURL(outFile).href);
    })();
  }
  return helpersPromise;
}

test.after(() => {
  fs.rmSync(cacheDir, { recursive: true, force: true });
});

test("buildCoreConnectorCatalog 返回统一 8 项核心连接器（含 browser）且不回退过时版本号", async () => {
  const { buildCoreConnectorCatalog } = await loadConnectorHelpers();

  const items = buildCoreConnectorCatalog({
    locale: "zh",
    bootstrap: {
      engineHealth: { ok: true, latencyMs: 14 }
    },
    harnessSnapshot: {
      doctor: {
        checks: [
          { id: "protocol-tools", ok: true, detail: "3 tools registered" },
          { id: "protocol-adapters", ok: true, detail: "lsp=available (tsserver); dap=skipped" },
          { id: "memory-port", ok: true },
          { id: "extension-contracts", ok: true }
        ]
      },
      runtime: { activeExtensions: 29 }
    },
    memoryStats: { backend: "file", totalMemories: 7 }
  });

  const ids = items.map((item) => item.id);
  assert.deepEqual(ids, [
    "mcp-bridge",
    "lsp-adapter",
    "dap-adapter",
    "memory-mcp",
    "rust-native",
    "browser",
    "web-crawler",
    "companion"
  ]);
  assert.equal(new Set(ids).size, ids.length);

  const byId = new Map(items.map((item) => [item.id, item]));
  assert.equal(byId.get("lsp-adapter")?.status, "connected");
  assert.equal(byId.get("lsp-adapter")?.detail, "available (tsserver)");
  assert.equal(byId.get("dap-adapter")?.status, "offline");
  assert.equal(byId.get("dap-adapter")?.detail, "skipped");
  assert.equal(byId.get("browser")?.status, "configured");
  assert.deepEqual(byId.get("browser")?.tools, ["browser_action"]);

  // 未返回版本时不得回退过时的 "0.6.0"
  assert.equal(byId.get("rust-native")?.status, "connected");
  assert.equal(byId.get("rust-native")?.detail, "ready (14ms)");
  assert.equal(byId.get("rust-native")?.detail.includes("0.6.0"), false);

  // 中英文 crawlerGuard / protocolBridgeReady 由 i18n 单一来源生成
  assert.match(byId.get("web-crawler")?.detail ?? "", /DNS/);
  assert.equal(byId.get("web-crawler")?.subtitle, byId.get("web-crawler")?.detail);

  const enItems = buildCoreConnectorCatalog({
    locale: "en",
    bootstrap: {
      engineHealth: { ok: true, version: "1.5.0", latencyMs: 5 }
    }
  });
  const enById = new Map(enItems.map((item) => [item.id, item]));
  assert.equal(enById.get("rust-native")?.detail, "v1.5.0 (5ms)");
  assert.equal(enById.get("lsp-adapter")?.status, "configured");
  assert.equal(enById.get("dap-adapter")?.status, "configured");
  assert.match(enById.get("mcp-bridge")?.detail ?? "", /protocol adapter bridge ready/i);
  assert.match(enById.get("web-crawler")?.detail ?? "", /private-IP/i);
});

test("parseProtocolAdapterStatus 正确处理 available / unavailable / skipped / 空串等边界", async () => {
  const { parseProtocolAdapterStatus } = await loadConnectorHelpers();

  assert.deepEqual(parseProtocolAdapterStatus("lsp=available; dap=unavailable (no debugpy)", "lsp"), {
    status: "connected",
    text: "available"
  });
  assert.deepEqual(parseProtocolAdapterStatus("lsp=available; dap=unavailable (no debugpy)", "dap"), {
    status: "degraded",
    text: "unavailable (no debugpy)"
  });
  assert.deepEqual(parseProtocolAdapterStatus("lsp=unconfigured; dap=available", "lsp"), {
    status: "offline",
    text: "unconfigured"
  });
  assert.deepEqual(parseProtocolAdapterStatus("lsp=unconfigured; dap=available", "dap"), {
    status: "connected",
    text: "available"
  });
  assert.deepEqual(parseProtocolAdapterStatus("", "lsp"), {
    status: "configured",
    text: "configured"
  });
});

test("defaultDecisionForConnector 在各权限模式下对全部核心连接器（含 browser）裁决一致", async () => {
  const { buildCoreConnectorCatalog, defaultDecisionForConnector } = await loadConnectorHelpers();
  const ids = buildCoreConnectorCatalog({ locale: "en" }).map((item) => item.id);

  for (const id of ids) {
    assert.equal(defaultDecisionForConnector(id, "zen"), "allow", `zen must allow ${id}`);
  }
  assert.equal(defaultDecisionForConnector("browser", "default"), "ask");
  assert.equal(defaultDecisionForConnector("web-crawler", "default"), "ask");
  assert.equal(defaultDecisionForConnector("dap-adapter", "default"), "ask");
  assert.equal(defaultDecisionForConnector("rust-native", "default"), "allow");

  assert.equal(defaultDecisionForConnector("browser", "plan"), "block");
  assert.equal(defaultDecisionForConnector("companion", "plan"), "block");
  assert.equal(defaultDecisionForConnector("rust-native", "plan"), "allow");
  assert.equal(defaultDecisionForConnector("web-crawler", "plan"), "allow");
  assert.equal(defaultDecisionForConnector("memory-mcp", "plan"), "allow");

  assert.equal(defaultDecisionForConnector("browser", "dontAsk"), "allow");
  assert.equal(defaultDecisionForConnector("companion", "dontAsk"), "block");
});
