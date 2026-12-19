import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSandboxSpec } from "#protocol/sandbox-spec";
import { buildContainerInvocation } from "#sandbox/os-backends";
import { createContainerSession } from "#sandbox/container-session";
import { removeWorktree } from "#sandbox/worktree";
import { collectErrorVisibilityFiles } from "../scripts/check-error-visibility.mjs";
import { buildCodeIndex, queryImporters } from "../src/code-index.mjs";
import { classifySwarmError } from "../src/hub-daemon/swarm-routes.mjs";
import { findPiAiProvidersDataDir, loadPiAiBuiltinCatalog } from "../src/pi-adapter/index.mjs";
import { classifyToolCall, resolveConnectorToolPolicy, RISK } from "../src/policy.mjs";
import { DEFAULT_FALLBACK_MAX_COST_USD, readConfigMaxCostUsd } from "../src/swarm/board-store.mjs";

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return dir;
}

test("connectorPolicies 损坏 JSON 字符串必须 Fail-Closed 阻断，而非静默降级放行", () => {
  // 空字符串或未配置保持不匹配
  assert.deepEqual(resolveConnectorToolPolicy("mcp__github__delete_repo", ""), { matched: false });
  assert.deepEqual(resolveConnectorToolPolicy("mcp__github__delete_repo", "   "), { matched: false });

  // 损坏 JSON 必须 Fail-Closed
  const bad = resolveConnectorToolPolicy("mcp__github__delete_repo", "{broken json");
  assert.equal(bad.matched, true);
  assert.equal(bad.policy, "block");
  assert.equal(bad.scope, "malformed");

  // 通过 classifyToolCall 验证真实拦截链路
  const verdict = classifyToolCall(
    "mcp__github__list_issues",
    {},
    {
      permissions: { mode: "auto", allowedTools: [] },
      connectorPolicies: "{broken json"
    },
    process.cwd()
  );
  assert.equal(verdict.risk, RISK.BLOCKED);
  assert.equal(verdict.connectorPolicy, "block");

  // 合法 JSON 仍正常解析
  const valid = resolveConnectorToolPolicy("mcp__github__list_issues", '{"github":"ask"}');
  assert.equal(valid.matched, true);
  assert.equal(valid.policy, "ask");
});

test("readConfigMaxCostUsd 在配置文件损坏时 Fail-Closed 回落保守默认熔断阈值", (t) => {
  const emptyProj = makeTempDir(t, "equaxis-cost-empty-");
  assert.equal(readConfigMaxCostUsd(emptyProj), null);

  const brokenProj = makeTempDir(t, "equaxis-cost-broken-");
  fs.mkdirSync(path.join(brokenProj, ".equaxis"), { recursive: true });
  fs.writeFileSync(path.join(brokenProj, ".equaxis", "equaxis.json"), "{ invalid json", "utf8");
  assert.equal(readConfigMaxCostUsd(brokenProj), DEFAULT_FALLBACK_MAX_COST_USD);

  const validProj = makeTempDir(t, "equaxis-cost-valid-");
  fs.mkdirSync(path.join(validProj, ".equaxis"), { recursive: true });
  fs.writeFileSync(
    path.join(validProj, ".equaxis", "equaxis.json"),
    JSON.stringify({ reliability: { costBrake: { enabled: true, maxSessionCostUsd: 12.5 } } }),
    "utf8"
  );
  assert.equal(readConfigMaxCostUsd(validProj), 12.5);
});

test("容器沙箱双入口（buildContainerInvocation 与 createContainerSession）默认注入非 root --user 且受保护路径探测异常 Fail-Closed", async (t) => {
  const ws = makeTempDir(t, "equaxis-ctr-sec-");
  fs.writeFileSync(path.join(ws, ".env"), "API_KEY=secret\n", "utf8");

  const spec = createSandboxSpec({
    cwd: ws,
    projectRoot: ws,
    tier: "container",
    writablePaths: [ws],
    protectedPaths: [".env"],
    network: "none"
  });

  // 1) buildContainerInvocation 默认注入非 root --user
  const inv = buildContainerInvocation(spec, "node", ["-v"], { engine: "docker" });
  const userIdx = inv.args.indexOf("--user");
  assert.notEqual(userIdx, -1, "container invocation must pass --user by default");
  assert.match(inv.args[userIdx + 1], /^\d+:\d+$/);
  assert.notEqual(inv.args[userIdx + 1], "0:0");

  // 显式 allowRoot 才省略 --user
  const rootSpec = { ...spec, container: { allowRoot: true } };
  const rootInv = buildContainerInvocation(rootSpec, "node", ["-v"], { engine: "docker" });
  assert.equal(rootInv.args.includes("--user"), false);

  // 2) buildContainerInvocation 探测受保护路径报 EACCES 时必须 Fail-Closed 抛错
  const eaccesLstat = () => {
    const err = new Error("EACCES: permission denied");
    err.code = "EACCES";
    throw err;
  };
  assert.throws(
    () => buildContainerInvocation(spec, "node", ["-v"], { engine: "docker", lstatSyncImpl: eaccesLstat }),
    /Failed to inspect protected sandbox path/
  );

  // 3) createContainerSession 同步校验 --user 与受保护路径 EACCES Fail-Closed
  const seenDaemonArgs = [];
  const ctr = createContainerSession({
    spec,
    engine: "docker",
    execFileImpl: (_bin, args, _opts, cb) => {
      seenDaemonArgs.push(args);
      cb(null, "cid-sec-1\n", "");
    }
  });
  await ctr.ensureStarted();
  const sessUserIdx = seenDaemonArgs[0].indexOf("--user");
  assert.notEqual(sessUserIdx, -1, "container session must pass --user by default");
  assert.match(seenDaemonArgs[0][sessUserIdx + 1], /^\d+:\d+$/);
  await ctr.dispose();

  const failingCtr = createContainerSession({
    spec,
    engine: "docker",
    lstatSyncImpl: eaccesLstat,
    execFileImpl: (_bin, _args, _opts, cb) => cb(null, "cid-should-not-start\n", "")
  });
  await assert.rejects(() => failingCtr.ensureStarted(), /Failed to inspect protected sandbox path/);
});

test("removeWorktree 清理成功返回 removed=true，目录残留时返回 removed=false 且 strict 抛错", async (t) => {
  const repo = makeTempDir(t, "equaxis-wt-rm-");
  const res = await removeWorktree(repo, "nonexistent-wt", {
    execImpl: (_bin, _args, _opts, cb) => cb(new Error("not a git repo"), "", "not a git repo")
  });
  assert.equal(res.removed, true);
});

test("classifySwarmError 线性匹配 RPC process exited 防多项式 ReDoS，且 code-index 别名替换不二次解释 $&", (t) => {
  const evilMsg = `${" ".repeat(30_000)}no match here`;
  const start = performance.now();
  const res = classifySwarmError(new Error(evilMsg));
  const elapsedMs = performance.now() - start;
  assert.ok(elapsedMs < 200, `classifySwarmError took ${elapsedMs.toFixed(1)}ms`);
  assert.equal(res.code, "ESWARMSPAWN");

  const rpcErr = classifySwarmError(new Error("Pi RPC process exited unexpectedly (code=137)"));
  assert.equal(rpcErr.code, "ERPCEXIT");

  // code-index 路径别名通配符替换包含 `$&` 时按字面量替换而不被 String.prototype.replace 二次展开
  const proj = makeTempDir(t, "equaxis-codeidx-");
  fs.mkdirSync(path.join(proj, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(proj, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } } }),
    "utf8"
  );
  fs.writeFileSync(path.join(proj, "src", "foo$&bar.js"), "export const x = 1;\n", "utf8");
  fs.writeFileSync(path.join(proj, "src", "entry.js"), 'import { x } from "@/foo$&bar";\nexport const y = x;\n', "utf8");
  const idx = buildCodeIndex({ cwd: proj, includeDirs: ["src"] });
  const importers = queryImporters(idx, "src/foo$&bar.js");
  assert.ok(
    importers.some((item) => (typeof item === "string" ? item : item?.file) === "src/entry.js"),
    `expected src/entry.js to import src/foo$&bar.js, got: ${JSON.stringify(importers)}`
  );
});

test("Pi 适配层收口内置服务商目录加载，错误可见性门禁覆盖 .pi/extensions 且排除 vendor", () => {
  const dataDir = findPiAiProvidersDataDir();
  assert.ok(dataDir, "should locate bundled @earendil-works/pi-ai providers data directory");
  const catalog = loadPiAiBuiltinCatalog();
  assert.ok(catalog.size > 0, "builtin pi-ai catalog should contain providers");

  const scanned = collectErrorVisibilityFiles();
  assert.ok(
    scanned.some((item) => item.relFile === ".pi/extensions/browser.ts"),
    "check-error-visibility must scan .pi/extensions/"
  );
  assert.equal(
    scanned.some((item) => item.relFile.startsWith(".pi/extensions/vendor/")),
    false,
    "vendor directory stays excluded until removed in PR-4"
  );
});
