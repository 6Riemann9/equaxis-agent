import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import esbuild from "esbuild";
import { withProtocolEsbuildOptions } from "../scripts/protocol-alias.mjs";
import { resolvePreferredDesktopTransport } from "../../src/runtime-transport-policy.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");

test("config-signature.ts: 编译运行态校验 transportDiagnostic 与 runtime-transport-policy 严格同源且不破坏签名哈希", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-cfg-sig-transport-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const outFile = path.join(tmpDir, "config-signature.mjs");
  await esbuild.build(
    withProtocolEsbuildOptions(
      {
        entryPoints: [
          path.join(REPO_ROOT, "desktop", "src", "main", "agent-bridge", "config-signature.ts")
        ],
        bundle: true,
        platform: "node",
        format: "esm",
        outfile: outFile,
        external: ["electron", "ws"]
      },
      REPO_ROOT
    )
  );

  const configSig = await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`);
  const matrix = [
    { executionEnv: "local", hubDaemonManaged: false, forceDirectRpc: false, isPackaged: false, platform: "win32" },
    { executionEnv: "local", hubDaemonManaged: true, forceDirectRpc: false, isPackaged: true, platform: "win32" },
    { executionEnv: "local", hubDaemonManaged: true, forceDirectRpc: true, isPackaged: false, platform: "darwin" },
    { executionEnv: "cloud", hubDaemonManaged: true, forceDirectRpc: false, isPackaged: true, platform: "linux" },
    { executionEnv: "cloud", hubDaemonManaged: false, forceDirectRpc: false, isPackaged: false, platform: "linux" },
    { executionEnv: "ssh", hubDaemonManaged: true, forceDirectRpc: false, isPackaged: false, platform: "win32" },
    { executionEnv: "ssh", hubDaemonManaged: false, forceDirectRpc: true, isPackaged: true, platform: "win32" }
  ];

  for (const scenario of matrix) {
    const expected = resolvePreferredDesktopTransport(scenario);
    const actual = configSig.buildTransportDiagnosticSnapshot(
      { system: { hubDaemonManaged: scenario.hubDaemonManaged } },
      {
        executionEnv: scenario.executionEnv,
        forceDirectRpc: scenario.forceDirectRpc,
        isPackaged: scenario.isPackaged,
        platform: scenario.platform,
        env: {}
      }
    );
    assert.equal(actual.preferred, expected.preferred);
    assert.equal(actual.fallback, expected.fallback);
    assert.equal(actual.reason, expected.reason);
    assert.equal(actual.consolidationHint, expected.consolidationHint);
    assert.equal(actual.isLegacyBypass, expected.isLegacyBypass);
    assert.equal(actual.targetTransport, expected.targetTransport);
  }

  // 验证 buildRuntimeSnapshotForCwd 接入 transportDiagnostic 且不改变 runtimeConfigSignature 哈希契约
  const wsDir = path.join(tmpDir, "ws");
  const settingsFile = path.join(tmpDir, ".equaxis", "settings.json");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify({ system: { hubDaemonManaged: true } }), "utf8");

  const common = {
    cwd: wsDir,
    connectorPoliciesFile: path.join(tmpDir, "policies.json"),
    settingsFile,
    mcpServersFile: path.join(tmpDir, "mcp.json"),
    hooksGlobalFile: path.join(tmpDir, "hooks.json"),
    userSkillsDir: path.join(tmpDir, "skills")
  };

  const snapHub = configSig.buildRuntimeSnapshotForCwd({ ...common, env: {} });
  const snapForcedDirect = configSig.buildRuntimeSnapshotForCwd({
    ...common,
    env: { EQUAXIS_DESKTOP_FORCE_DIRECT_RPC: "1" }
  });
  const snapSsh = configSig.buildRuntimeSnapshotForCwd({
    ...common,
    executionEnv: "ssh",
    env: {}
  });

  assert.equal(snapHub.transportDiagnostic.preferred, "hub");
  assert.equal(snapHub.transportDiagnostic.fallback, "direct");
  assert.equal(snapForcedDirect.transportDiagnostic.preferred, "direct");
  assert.equal(snapForcedDirect.transportDiagnostic.reason, "force_direct_rpc_override");
  assert.equal(snapSsh.transportDiagnostic.preferred, "ssh");
  assert.equal(snapSsh.transportDiagnostic.fallback, null);

  // 既有签名哈希对传输诊断参数保持 100% 不变
  assert.equal(snapHub.runtimeConfigSignature, snapForcedDirect.runtimeConfigSignature);
  assert.equal(snapHub.runtimeConfigSignature, snapSsh.runtimeConfigSignature);
});
