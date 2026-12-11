import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  ESCALATION_KINDS,
  ISOLATED_SANDBOX_BACKENDS,
  ISOLATION_TIERS,
  NETWORK_POLICIES,
  PERMISSION_MODES,
  RISK,
  SANDBOX_SPEC_VERSION,
  assertMemoryPort,
  assertPathInsideBase,
  assertSafePathSegments,
  assertTelemetrySink,
  containsSecretInValue,
  containsSecretText,
  createEmptyMemoryStats,
  createEscalationRequest,
  createEventEnvelope,
  createHealthCheckResult,
  createSandboxSpec,
  evaluateDesktopPermissionMode,
  getPermissionModeMeta,
  isSameOrInside,
  isValidPermissionMode,
  isolationTierRank,
  projectReliabilityConfigForMode,
  redactSecretText,
  resolveSafeRealPath,
  validateSandboxSpec
} from "#protocol";
import { DESKTOP_IMPORT_REPO_MODULE_ALLOWLIST, checkArchitectureDeps } from "../scripts/check-arch-deps.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");

test("protocol: SandboxSpec, EscalationRequest, MemoryPort, Telemetry and Permission contracts", () => {
  assert.equal(SANDBOX_SPEC_VERSION, 1);
  assert.deepEqual(ISOLATION_TIERS, ["host", "worktree", "os-sandbox", "container", "ssh"]);
  assert.deepEqual(NETWORK_POLICIES, ["none", "loopback", "allowlist", "full"]);
  assert.deepEqual(ESCALATION_KINDS, ["filesystem", "network", "process", "capability"]);

  assert.ok(isolationTierRank("ssh") > isolationTierRank("container"));
  assert.ok(isolationTierRank("container") > isolationTierRank("os-sandbox"));
  assert.ok(isolationTierRank("os-sandbox") > isolationTierRank("worktree"));
  assert.ok(isolationTierRank("worktree") > isolationTierRank("host"));
  assert.equal(isolationTierRank("unknown"), -1);

  const spec = createSandboxSpec({
    cwd: "/workspace/app",
    projectRoot: "/workspace",
    tier: "os-sandbox",
    writablePaths: ["/workspace/app", "/workspace/app"],
    readOnlyPaths: ["/workspace"],
    protectedPaths: [".env", ".git/"],
    network: "allowlist",
    allowedHosts: ["registry.npmjs.org"],
    timeoutMs: 15000
  });
  assert.equal(spec.version, 1);
  assert.deepEqual(spec.writablePaths, ["/workspace/app"]);
  assert.deepEqual(spec.protectedPaths, [".env", ".git/"]);
  assert.equal(validateSandboxSpec(spec).ok, true);

  assert.throws(() => createSandboxSpec({ cwd: "" }), /cwd is required/);
  assert.throws(() => createSandboxSpec({ cwd: "/w", tier: "bogus" }), /Invalid SandboxSpec\.tier/);
  assert.throws(() => createSandboxSpec({ cwd: "/w", network: "bogus" }), /Invalid SandboxSpec\.network/);
  assert.throws(() => createSandboxSpec({ cwd: "/w", tier: "ssh" }), /ssh\.host is required/);
  assert.throws(
    () => createSandboxSpec({ cwd: "/w", tier: "ssh", ssh: { host: "-oProxyCommand=id" } }),
    /Unsafe SandboxSpec\.ssh\.host/
  );

  const badCheck = validateSandboxSpec({ cwd: "", tier: "bad", network: "bad", timeoutMs: -5 });
  assert.equal(badCheck.ok, false);
  assert.ok(badCheck.errors.length >= 4);

  const esc = createEscalationRequest({
    kind: "filesystem",
    reason: "Read-only FS",
    blockedTarget: "/etc/hosts",
    currentTier: "os-sandbox",
    requestedTier: "host",
    escalatable: false,
    suggestedSpec: null
  });
  assert.match(esc.id, /^esc-/);
  assert.equal(esc.kind, "filesystem");
  assert.equal(esc.escalatable, false);
  assert.equal(esc.suggestedSpec, null);
  assert.throws(() => createEscalationRequest({ kind: "unknown" }), /Invalid EscalationRequest\.kind/);

  const emptyStats = createEmptyMemoryStats();
  assert.equal(emptyStats.ok, true);
  assert.equal(emptyStats.backend, "unconfigured");
  assert.equal(emptyStats.totalMemories, 0);
  assert.throws(() => assertMemoryPort({ status() {} }), /missing required method/i);

  const env = createEventEnvelope({ source: "test", event: "ping", level: "warn", data: { a: 1 } });
  assert.equal(env.level, "warn");
  assert.equal(env.source, "test");
  assert.throws(() => createEventEnvelope({}), /EventEnvelope\.event is required/);
  assert.throws(() => assertTelemetrySink({ emit() {} }), /missing required method/i);

  const hc = createHealthCheckResult({ name: "Disk Space", ok: true, detail: "10GB free" });
  assert.equal(hc.id, "disk-space");
  assert.equal(hc.status, true);
  assert.equal(hc.ok, true);

  assert.equal(PERMISSION_MODES.length, 7);
  assert.equal(isValidPermissionMode("plan"), true);
  assert.equal(isValidPermissionMode("bypass"), true);
  assert.equal(isValidPermissionMode("zen"), true);
  assert.equal(isValidPermissionMode("nonexistent"), false);
  assert.equal(getPermissionModeMeta("bypass").requiresSandbox, true);
  assert.equal(getPermissionModeMeta("zen").unrestricted, true);
});

test("arch-deps gate passes on real repo and catches forbidden parallel/relative imports and cycles", (t) => {
  const realReport = checkArchitectureDeps({ repoRoot });
  assert.equal(realReport.ok, true, JSON.stringify(realReport));
  assert.deepEqual(realReport.packages, ["memory", "observability", "protocol", "sandbox"]);
  assert.equal(realReport.violations.length, 0);
  assert.equal(realReport.cycles.length, 0);

  // 临时仓注入跨包违规（protocol -> sandbox，sandbox -> memory，相对逃逸 src）
  const badRoot = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-arch-bad-"));
  t.after(() => fs.rmSync(badRoot, { recursive: true, force: true }));
  fs.mkdirSync(path.join(badRoot, "packages", "protocol"), { recursive: true });
  fs.mkdirSync(path.join(badRoot, "packages", "sandbox"), { recursive: true });
  fs.mkdirSync(path.join(badRoot, "packages", "memory"), { recursive: true });

  fs.writeFileSync(path.join(badRoot, "packages", "protocol", "index.mjs"), 'import "#sandbox";\n');
  fs.writeFileSync(path.join(badRoot, "packages", "sandbox", "index.mjs"), 'import "#memory";\nimport "../../src/policy.mjs";\n');
  fs.writeFileSync(path.join(badRoot, "packages", "memory", "index.mjs"), 'import "#sandbox";\n');

  const badReport = checkArchitectureDeps({ repoRoot: badRoot });
  assert.equal(badReport.ok, false);
  assert.ok(badReport.violations.some((v) => v.file === "packages/protocol/index.mjs" && /zero-dependency/i.test(v.reason)));
  assert.ok(badReport.violations.some((v) => v.file === "packages/sandbox/index.mjs" && /only import #protocol/i.test(v.reason)));
  assert.ok(badReport.violations.some((v) => v.file === "packages/sandbox/index.mjs" && /relative-import/i.test(v.reason)));
});

test("protocol shared secrets, path-safety, permission evaluation, and fallback normalization", (t) => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
  const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBALeB\n-----END RSA PRIVATE KEY-----";
  assert.equal(containsSecretText(jwt), true);
  assert.equal(containsSecretText(pem), true);
  assert.equal(containsSecretInValue({ old_str: pem, new_str: "clean" }, { ignoreKeys: ["old_str", "oldText"] }), false);
  assert.equal(containsSecretInValue({ old_str: "ok", new_str: jwt }, { ignoreKeys: ["old_str", "oldText"] }), true);
  assert.equal(containsSecretText(redactSecretText(jwt)), false);

  assert.equal(isSameOrInside("/tmp/a", "/tmp/a/b"), true);
  assert.equal(isSameOrInside("/tmp/a", "/tmp/ab"), false);
  assert.throws(() => assertSafePathSegments("sub/CON.txt"), /reserved device name/);
  assert.throws(() => assertSafePathSegments("sub/file.txt:ads"), /alternate data stream/);

  const base = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-proto-path-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const ws = path.join(base, "ws");
  fs.mkdirSync(ws, { recursive: true });
  const dangling = path.join(ws, "dangling-link");
  fs.symlinkSync(path.join(base, "outside-missing"), dangling, "junction");
  assert.throws(() => resolveSafeRealPath(path.join(ws, "dangling-link", "pwn.txt"), ws), /Symlink escapes sandbox root/);
  assert.throws(() => assertPathInsideBase("dangling-link/pwn.txt", ws), /Symlink escapes sandbox root/);

  assert.equal(ISOLATED_SANDBOX_BACKENDS.includes("windows-restricted-token"), true);
  assert.equal(ISOLATED_SANDBOX_BACKENDS.includes("ssh"), false);
  assert.equal(projectReliabilityConfigForMode({}, "plan", false).readOnly, true);
  assert.equal(
    evaluateDesktopPermissionMode({
      mode: "plan",
      toolName: "write",
      classification: { risk: RISK.MEDIUM, reason: "write", approval: false }
    }).decision,
    "deny"
  );
  assert.equal(
    evaluateDesktopPermissionMode({
      mode: "acceptEdits",
      toolName: "write",
      classification: { risk: RISK.MEDIUM, reason: "write", approval: false },
      isOutsideWorkspace: true
    }).decision,
    "ask"
  );

  const compatSpec = createSandboxSpec({ cwd: ws, tier: "os-sandbox", windowsSandbox: { mode: "fallback" } });
  assert.equal(compatSpec.windowsSandbox.mode, "restricted-token");
});

test("arch-deps gate catches undeclared subpaths, peripheral relative bypasses, and disallowed desktop importRepoModule", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-arch-ext-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "packages", "protocol"), { recursive: true });
  fs.mkdirSync(path.join(root, "packages", "memory"), { recursive: true });
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, ".pi", "extensions"), { recursive: true });
  fs.mkdirSync(path.join(root, "desktop", "src", "main"), { recursive: true });

  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({
      imports: {
        "#protocol": "./packages/protocol/index.mjs",
        "#protocol/*": "./packages/protocol/*.mjs"
      }
    })
  );
  fs.writeFileSync(path.join(root, "packages", "protocol", "index.mjs"), "export const OK = true;\n");
  fs.writeFileSync(path.join(root, "packages", "memory", "store.mjs"), "export const S = 1;\n");
  fs.writeFileSync(path.join(root, "src", "leak.mjs"), 'import "../packages/memory/store.mjs";\nimport "#undeclared/pkg";\n');
  fs.writeFileSync(path.join(root, ".pi", "extensions", "ext-leak.ts"), 'import { S } from "../../packages/memory/store.mjs";\nexport default () => S;\n');
  fs.writeFileSync(
    path.join(root, "desktop", "src", "main", "bad-bridge.ts"),
    'import { importRepoModule } from "./paths.js";\nexport async function bad() {\n  return await importRepoModule("packages/memory/store.mjs");\n}\n'
  );

  const report = checkArchitectureDeps({ repoRoot: root });
  assert.equal(report.ok, false);
  assert.deepEqual(report.packages, ["memory", "protocol"]);
  assert.ok(report.violations.some((v) => v.file === "src/leak.mjs" && /forbidden outside packages/i.test(v.reason)));
  assert.ok(report.violations.some((v) => v.file === "src/leak.mjs" && /Undeclared package subpath/i.test(v.reason)));
  assert.ok(report.violations.some((v) => v.file === ".pi/extensions/ext-leak.ts" && /forbidden outside packages/i.test(v.reason)));
  assert.ok(report.violations.some((v) => v.file === "desktop/src/main/bad-bridge.ts" && /allowlist/i.test(v.reason)));

  assert.equal(DESKTOP_IMPORT_REPO_MODULE_ALLOWLIST.has("src/companion-store.mjs"), true);
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "desktop", "src", "main", "bad-bridge.ts"), 'import { importRepoModule } from "./paths.js";\nexport async function ok() {\n  return await importRepoModule("src/companion-store.mjs");\n}\n');
  const allowReport = checkArchitectureDeps({ repoRoot: root });
  assert.equal(
    allowReport.violations.some((v) => v.file === "desktop/src/main/bad-bridge.ts" && /allowlist/i.test(v.reason)),
    false
  );
});

test("path-safety blocks case-insensitive verbatim UNC, control chars, and dotdot intermediate symlinks", (t) => {
  assert.throws(
    () => assertSafePathSegments("\\\\?\\unc\\server\\share\\file.txt", { rejectUnc: true }),
    /UNC path rejected/
  );
  assert.throws(
    () => assertSafePathSegments("\\\\?\\C:relative.txt"),
    /drive-relative path rejected/
  );
  assert.throws(
    () => assertSafePathSegments("sub/bad\tname.txt"),
    /control character rejected/
  );

  const base = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-proto-dotdot-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const ws = path.join(base, "ws");
  const outside = path.join(base, "outside");
  const realSub = path.join(ws, "sub");
  fs.mkdirSync(realSub, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(ws, "app.txt"), "ok\n", "utf8");

  const escapeLink = path.join(ws, "escape-link");
  fs.symlinkSync(outside, escapeLink, process.platform === "win32" ? "junction" : "dir");

  // 即使词法上 escape-link/.. 可抵消为 ws/app.txt，也必须在到达 .. 前核验出界 symlink 并拦截
  assert.throws(
    () => assertPathInsideBase("escape-link/../app.txt", ws),
    /Symlink escapes sandbox root/
  );
  assert.throws(
    () => resolveSafeRealPath("escape-link/../app.txt", ws),
    /Symlink escapes sandbox root/
  );

  // 普通真实目录里的 sub/../app.txt 与指向内部的合法 symlink 均正常放行
  const okNormal = assertPathInsideBase("sub/../app.txt", ws);
  assert.equal(okNormal.relPath, "app.txt");

  const internalLink = path.join(ws, "internal-link");
  fs.symlinkSync(realSub, internalLink, process.platform === "win32" ? "junction" : "dir");
  const okInternal = assertPathInsideBase("internal-link/../app.txt", ws);
  assert.equal(okInternal.relPath, "app.txt");
});

test("path-safety maps alias/short-path roots consistently without allowing external bounce or sibling alias escapes", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-proto-alias-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const linkType = process.platform === "win32" ? "junction" : "dir";
  const realWs = path.join(base, "real-ws");
  const realSub = path.join(realWs, "sub");
  const aliasWs = path.join(base, "alias-ws");
  const outside = path.join(base, "outside");
  const outsideBounce = path.join(outside, "bounce");
  fs.mkdirSync(realSub, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(realWs, "app.txt"), "ok\n", "utf8");

  fs.symlinkSync(realWs, aliasWs, linkType);
  fs.symlinkSync(realSub, outsideBounce, linkType);
  fs.symlinkSync(path.join(aliasWs, "sub"), path.join(realWs, "internal-link"), linkType);
  fs.symlinkSync(path.join(aliasWs, "never-created-dir"), path.join(realWs, "dangling-link"), linkType);
  fs.symlinkSync(path.join(aliasWs, "sub"), path.join(realWs, "evil-alias"), linkType);
  fs.symlinkSync(outsideBounce, path.join(realWs, "evil-bounce"), linkType);

  // 以 aliasWs 为沙箱根（模拟 Windows 8.3 短路径或 macOS /var -> /private/var）时，内部与悬空链接均正常放行
  const okDotDot = assertPathInsideBase("internal-link/../app.txt", aliasWs);
  assert.equal(okDotDot.relPath, "app.txt");
  const okDangling = assertPathInsideBase("dangling-link", aliasWs);
  assert.equal(okDangling.relPath, "dangling-link");

  // 以 realWs 为沙箱根时，任何穿过外部 sibling alias 或 outside 反弹的链接都必须被拦截
  assert.throws(() => assertPathInsideBase("evil-alias", realWs), /Symlink escapes sandbox root/);
  assert.throws(() => assertPathInsideBase("evil-bounce", realWs), /Symlink escapes sandbox root/);
  assert.throws(() => resolveSafeRealPath("evil-alias", realWs), /Symlink escapes sandbox root/);
  assert.throws(() => resolveSafeRealPath("evil-bounce", realWs), /Symlink escapes sandbox root/);

  // 若当前 Windows 卷开启了 8.3 短路径生成，直接复现 CI runneradmin/RUNNER~1 短路径 root 场景
  if (process.platform === "win32") {
    const longWs = path.join(base, "LongRunnerDirectoryName", "ws");
    const longSub = path.join(longWs, "sub");
    fs.mkdirSync(longSub, { recursive: true });
    fs.writeFileSync(path.join(longWs, "app.txt"), "ok\n", "utf8");
    let shortWs = "";
    try {
      shortWs = execFileSync("cmd.exe", ["/d", "/s", "/c", `for %I in ("${longWs}") do @echo %~sI`], {
        windowsVerbatimArguments: true,
        windowsHide: true,
        encoding: "utf8"
      }).trim();
    } catch {
      shortWs = "";
    }
    if (shortWs && shortWs.includes("~") && fs.existsSync(shortWs)) {
      fs.symlinkSync(path.join(shortWs, "sub"), path.join(longWs, "short-internal"), "junction");
      fs.symlinkSync(path.join(shortWs, "never-created"), path.join(longWs, "short-dangling"), "junction");
      assert.equal(assertPathInsideBase("short-internal/../app.txt", shortWs).relPath, "app.txt");
      assert.equal(assertPathInsideBase("short-dangling", shortWs).relPath, "short-dangling");
      assert.equal(
        assertPathInsideBase(path.join(longWs, "sub", "..", "app.txt"), shortWs).relPath,
        "app.txt"
      );
      assert.equal(
        assertPathInsideBase(path.join(shortWs, "sub", "..", "app.txt"), longWs).relPath,
        "app.txt"
      );
    }
  }
});
