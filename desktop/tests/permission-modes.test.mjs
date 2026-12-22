import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { loadMainModule, repoRoot } from "./load-main.mjs";

const {
  ISOLATED_SANDBOX_BACKENDS,
  buildPlanModeSystemConstraint,
  detectSandboxEnvironment,
  evaluateToolPermission,
  formatInlineReviewCommentsForPrompt,
  validatePermissionModeChange
} = await loadMainModule("permission-modes");

const BASE_CONFIG = {
  mode: "enforce",
  protectPaths: [".env", ".git/", "node_modules/", "*.pem", "*.key"],
  approval: {
    highRiskBash: true,
    writesOutsideWorkspace: true,
    externalEditPolicy: "prompt",
    externalEditRoots: []
  },
  commandAllowlist: {
    enabled: true,
    extraCommands: []
  }
};

test("detectSandboxEnvironment rejects spoofable bare env vars and enables only inside verified sandbox/container", () => {
  assert.equal(detectSandboxEnvironment({}, { platform: "win32", fileExists: () => false }), false);
  // 单独设置裸环境变量不能伪造沙箱身份，防止宿主误解锁 bypass 模式
  assert.equal(
    detectSandboxEnvironment({ EQUAXIS_SANDBOXED: "1" }, { platform: "win32", fileExists: () => false }),
    false
  );
  assert.equal(
    detectSandboxEnvironment(
      { EQUAXIS_SANDBOX_BACKEND: "bwrap" },
      { platform: "linux", fileExists: () => false }
    ),
    false
  );
  assert.equal(
    detectSandboxEnvironment(
      { KUBERNETES_SERVICE_HOST: "10.0.0.1", FIRECRACKER_VM: "1" },
      { platform: "linux", fileExists: () => false }
    ),
    false
  );
  assert.equal(
    detectSandboxEnvironment(
      { KUBERNETES_SERVICE_HOST: "10.0.0.1" },
      {
        platform: "linux",
        fileExists: (p) => p === "/var/run/secrets/kubernetes.io/serviceaccount/token"
      }
    ),
    true
  );
  assert.equal(
    detectSandboxEnvironment(
      { EQUAXIS_SANDBOXED: "0", EQUAXIS_SANDBOX_BACKEND: "bwrap" },
      { platform: "linux", fileExists: () => true, isKernelIsolated: true }
    ),
    false
  );
  assert.equal(
    detectSandboxEnvironment(
      {},
      { platform: "linux", fileExists: (p) => p === "/.dockerenv" }
    ),
    true
  );
  assert.equal(
    detectSandboxEnvironment(
      { EQUAXIS_SANDBOX_BACKEND: "bwrap" },
      { platform: "linux", fileExists: () => false, isKernelIsolated: () => true }
    ),
    true
  );
});

test("bypass mode is strictly forbidden when !sandboxed (both transition and tool execution)", async () => {
  const transition = await validatePermissionModeChange({
    requestedMode: "bypass",
    currentMode: "acceptEdits",
    reliabilityConfig: BASE_CONFIG,
    sandboxed: false,
    repoRoot
  });

  assert.equal(transition.ok, false);
  assert.equal(transition.sandboxed, false);
  assert.equal(transition.mode, "acceptEdits");
  assert.match(transition.reason ?? "", /forbidden|sandbox/i);
  assert.ok(transition.policyRuleVersion.length > 0);

  const execAttempt = await evaluateToolPermission({
    mode: "bypass",
    toolName: "read",
    input: { path: "README.md" },
    reliabilityConfig: BASE_CONFIG,
    cwd: repoRoot,
    sandboxed: false,
    repoRoot
  });

  assert.equal(execAttempt.allowed, false);
  assert.equal(execAttempt.decision, "deny");
  assert.equal(execAttempt.risk, "blocked");
  assert.match(execAttempt.reason, /sandbox/i);
});

test("bypass mode succeeds only when sandboxed === true", async () => {
  const transition = await validatePermissionModeChange({
    requestedMode: "bypass",
    currentMode: "default",
    reliabilityConfig: BASE_CONFIG,
    sandboxed: true,
    repoRoot
  });
  assert.equal(transition.ok, true);
  assert.equal(transition.mode, "bypass");
  assert.equal(transition.sandboxed, true);

  const execAllowed = await evaluateToolPermission({
    mode: "bypass",
    toolName: "bash",
    input: { command: "rm -rf /tmp/sandbox-scratch" },
    reliabilityConfig: BASE_CONFIG,
    cwd: repoRoot,
    sandboxed: true,
    repoRoot
  });
  assert.equal(execAllowed.allowed, true);
  assert.equal(execAllowed.decision, "allow");
});

test("plan mode enforces strict read-only exploration and blocks all writes/mutations", async () => {
  const readAllowed = await evaluateToolPermission({
    mode: "plan",
    toolName: "read",
    input: { path: "package.json" },
    reliabilityConfig: BASE_CONFIG,
    cwd: repoRoot,
    sandboxed: false,
    repoRoot
  });
  assert.equal(readAllowed.allowed, true);
  assert.equal(readAllowed.decision, "allow");

  const readBashAllowed = await evaluateToolPermission({
    mode: "plan",
    toolName: "bash",
    input: { command: "git status" },
    reliabilityConfig: BASE_CONFIG,
    cwd: repoRoot,
    sandboxed: false,
    repoRoot
  });
  assert.equal(readBashAllowed.allowed, true);

  const writeBlocked = await evaluateToolPermission({
    mode: "plan",
    toolName: "write",
    input: { path: "src/tmp.ts", content: "x" },
    reliabilityConfig: BASE_CONFIG,
    cwd: repoRoot,
    sandboxed: false,
    repoRoot
  });
  assert.equal(writeBlocked.allowed, false);
  assert.equal(writeBlocked.decision, "deny");

  const redirectBashBlocked = await evaluateToolPermission({
    mode: "plan",
    toolName: "bash",
    input: { command: "echo test > out.txt" },
    reliabilityConfig: BASE_CONFIG,
    cwd: repoRoot,
    sandboxed: false,
    repoRoot
  });
  assert.equal(redirectBashBlocked.allowed, false);
  assert.equal(redirectBashBlocked.decision, "deny");

  const gitCommitBlocked = await evaluateToolPermission({
    mode: "plan",
    toolName: "bash",
    input: { command: "git commit -m test" },
    reliabilityConfig: BASE_CONFIG,
    cwd: repoRoot,
    sandboxed: false,
    repoRoot
  });
  assert.equal(gitCommitBlocked.allowed, false);
  assert.equal(gitCommitBlocked.decision, "deny");

  const memoryViewAllowed = await evaluateToolPermission({
    mode: "plan",
    toolName: "memory",
    input: { command: "view", path: "MEMORY.md" },
    reliabilityConfig: BASE_CONFIG,
    cwd: repoRoot,
    sandboxed: false,
    repoRoot
  });
  assert.equal(memoryViewAllowed.allowed, true);
  assert.equal(memoryViewAllowed.decision, "allow");

  const memoryCreateBlocked = await evaluateToolPermission({
    mode: "plan",
    toolName: "memory",
    input: { command: "create", path: "notes/a.md", file_text: "x" },
    reliabilityConfig: BASE_CONFIG,
    cwd: repoRoot,
    sandboxed: false,
    repoRoot
  });
  assert.equal(memoryCreateBlocked.allowed, false);
  assert.equal(memoryCreateBlocked.decision, "deny");

  const planConstraint = buildPlanModeSystemConstraint();
  assert.match(planConstraint, /<equaxis_plan_mode>/);
  assert.match(planConstraint, /read-only/i);
});

test("default, acceptEdits, auto, and dontAsk implement distinct policy semantics", async () => {
  // default: 常规读写分离，编辑需要审批，受保护路径拒绝
  const defaultEdit = await evaluateToolPermission({
    mode: "default",
    toolName: "edit",
    input: { path: "src/policy.mjs" },
    reliabilityConfig: BASE_CONFIG,
    cwd: repoRoot,
    sandboxed: false,
    repoRoot
  });
  assert.equal(defaultEdit.allowed, false);
  assert.equal(defaultEdit.decision, "ask");

  // acceptEdits: 工作区内编辑自动放行，高风险 bash 仍需审批，受保护路径阻断
  const acceptEditInside = await evaluateToolPermission({
    mode: "acceptEdits",
    toolName: "write",
    input: { path: "desktop/src/main/tmp.ts" },
    reliabilityConfig: BASE_CONFIG,
    cwd: repoRoot,
    sandboxed: false,
    repoRoot
  });
  assert.equal(acceptEditInside.allowed, true);
  assert.equal(acceptEditInside.decision, "allow");

  const acceptEditHighBash = await evaluateToolPermission({
    mode: "acceptEdits",
    toolName: "bash",
    input: { command: "git reset --hard HEAD" },
    reliabilityConfig: BASE_CONFIG,
    cwd: repoRoot,
    sandboxed: false,
    repoRoot
  });
  assert.equal(acceptEditHighBash.allowed, false);
  assert.equal(acceptEditHighBash.decision, "ask");

  const protectedEnv = await evaluateToolPermission({
    mode: "auto",
    toolName: "write",
    input: { path: ".env", content: "SECRET=123" },
    reliabilityConfig: BASE_CONFIG,
    cwd: repoRoot,
    sandboxed: false,
    repoRoot
  });
  assert.equal(protectedEnv.allowed, false);
  assert.equal(protectedEnv.decision, "deny");

  // auto: 中低风险自治放行，高风险命令触发审批边界
  const autoMediumBash = await evaluateToolPermission({
    mode: "auto",
    toolName: "bash",
    input: { command: "npm test" },
    reliabilityConfig: BASE_CONFIG,
    cwd: repoRoot,
    sandboxed: false,
    repoRoot
  });
  assert.equal(autoMediumBash.allowed, true);

  // dontAsk: 无头严格模式，高风险直接拒绝而不 ask
  const dontAskHighBash = await evaluateToolPermission({
    mode: "dontAsk",
    toolName: "bash",
    input: { command: "git reset --hard HEAD" },
    reliabilityConfig: BASE_CONFIG,
    cwd: repoRoot,
    sandboxed: false,
    repoRoot
  });
  assert.equal(dontAskHighBash.allowed, false);
  assert.equal(dontAskHighBash.decision, "deny");
});

test("formatInlineReviewCommentsForPrompt sorts and formats review comments cleanly", () => {
  assert.equal(formatInlineReviewCommentsForPrompt([]), "");
  assert.equal(formatInlineReviewCommentsForPrompt(undefined), "");

  const formatted = formatInlineReviewCommentsForPrompt([
    {
      id: "c2",
      filePath: "src/b.ts",
      side: "old",
      line: 20,
      body: "Avoid mutating array in place",
      createdAt: 200
    },
    {
      id: "c1",
      filePath: "src/a.ts",
      side: "new",
      line: 7,
      body: "Wrap triple backticks safely",
      codeSnippet: "const md = \"```ts\\nhello\\n```\";",
      createdAt: 100
    }
  ]);

  assert.match(formatted, /## Inline Diff Review Comments/);
  assert.match(formatted, /### 1\. `src\/a\.ts` \(new:L7\)/);
  assert.match(formatted, /````/);
  assert.match(formatted, /### 2\. `src\/b\.ts` \(old:L20\)/);
  assert.match(formatted, /Avoid mutating array in place/);
});

test("permission-modes matches shared #protocol/permission isolated backends and blocks ssh/host", async () => {
  const protoPermission = await import(
    pathToFileURL(path.join(repoRoot, "packages", "protocol", "permission.mjs")).href
  );
  assert.deepEqual(
    [...ISOLATED_SANDBOX_BACKENDS].sort(),
    [...protoPermission.ISOLATED_SANDBOX_BACKENDS].sort()
  );

  assert.equal(
    detectSandboxEnvironment({ EQUAXIS_SANDBOX_BACKEND: "seatbelt" }, { platform: "darwin", fileExists: () => false }),
    false
  );
  assert.equal(
    detectSandboxEnvironment(
      { EQUAXIS_SANDBOX_BACKEND: "seatbelt" },
      { platform: "darwin", fileExists: () => false, isKernelIsolated: () => true }
    ),
    true
  );
  assert.equal(
    detectSandboxEnvironment(
      { EQUAXIS_SANDBOX_BACKEND: "windows-restricted-token" },
      { platform: "win32", fileExists: () => false }
    ),
    false
  );
  assert.equal(
    detectSandboxEnvironment(
      { EQUAXIS_SANDBOX_BACKEND: "windows-restricted-token" },
      { platform: "win32", fileExists: () => false, isKernelIsolated: true }
    ),
    true
  );
  assert.equal(
    detectSandboxEnvironment(
      { EQUAXIS_SANDBOX_BACKEND: "ssh", EQUAXIS_SANDBOXED: "1" },
      { platform: "linux", fileExists: () => false, isKernelIsolated: true }
    ),
    false
  );
  assert.equal(
    detectSandboxEnvironment(
      { EQUAXIS_SANDBOX_BACKEND: "host", EQUAXIS_SANDBOXED: "1" },
      { platform: "linux", fileExists: () => false, isKernelIsolated: true }
    ),
    false
  );
});

test("A11: permission-modes.ts delegates evaluation to #protocol/permission without duplicate rule tables", async () => {
  const sourceCode = fs.readFileSync(
    path.join(repoRoot, "desktop", "src", "main", "permission-modes.ts"),
    "utf8"
  );
  assert.equal(/\bPLAN_READ_ONLY_TOOLS\b/.test(sourceCode), false);
  assert.equal(/\bMUTATING_SHELL_HINTS_RE\b/.test(sourceCode), false);

  const protoPermission = await import(
    pathToFileURL(path.join(repoRoot, "packages", "protocol", "permission.mjs")).href
  );
  const directPlanWrite = protoPermission.evaluateDesktopPermissionMode({
    mode: "plan",
    toolName: "write",
    input: { path: "src/app.ts" },
    classification: { risk: "medium", approval: false, reason: "workspace write" },
    sandboxed: false
  });
  const delegatedPlanWrite = await evaluateToolPermission({
    mode: "plan",
    toolName: "write",
    input: { path: "src/app.ts" },
    reliabilityConfig: BASE_CONFIG,
    cwd: repoRoot,
    sandboxed: false,
    repoRoot
  });
  assert.equal(delegatedPlanWrite.decision, directPlanWrite.decision);
  assert.equal(delegatedPlanWrite.allowed, directPlanWrite.allowed);
  assert.equal(delegatedPlanWrite.requiresApproval, directPlanWrite.requiresApproval);

  const directAutoHigh = protoPermission.evaluateDesktopPermissionMode({
    mode: "auto",
    toolName: "bash",
    input: { command: "rm -rf ./dist" },
    classification: { risk: "high", approval: true, reason: "destructive rm" },
    sandboxed: false
  });
  const delegatedAutoHigh = await evaluateToolPermission({
    mode: "auto",
    toolName: "bash",
    input: { command: "rm -rf ./dist" },
    reliabilityConfig: BASE_CONFIG,
    cwd: repoRoot,
    sandboxed: false,
    repoRoot
  });
  assert.equal(delegatedAutoHigh.decision, directAutoHigh.decision);
  assert.equal(delegatedAutoHigh.decision, "ask");
});

test("multi_edit triggers external edit approval whenever any files/edits entry leaves workspace", async () => {
  const outsidePath = path.resolve(repoRoot, "..", "outside-secret.txt");
  const insideFilesOnly = await evaluateToolPermission({
    mode: "acceptEdits",
    toolName: "multi_edit",
    input: { files: [{ path: "src/a.ts" }, { path: "src/b.ts" }] },
    reliabilityConfig: BASE_CONFIG,
    cwd: repoRoot,
    sandboxed: false,
    repoRoot
  });
  assert.equal(insideFilesOnly.allowed, true);
  assert.equal(insideFilesOnly.decision, "allow");

  const mixedFiles = await evaluateToolPermission({
    mode: "acceptEdits",
    toolName: "multi_edit",
    input: {
      files: [{ path: "src/a.ts" }, { path: outsidePath }]
    },
    reliabilityConfig: BASE_CONFIG,
    cwd: repoRoot,
    sandboxed: false,
    repoRoot
  });
  assert.equal(mixedFiles.allowed, false);
  assert.equal(mixedFiles.decision, "ask");

  const mixedEdits = await evaluateToolPermission({
    mode: "acceptEdits",
    toolName: "multi_edit",
    input: {
      edits: [{ path: "src/a.ts" }, { file_path: outsidePath }]
    },
    reliabilityConfig: BASE_CONFIG,
    cwd: repoRoot,
    sandboxed: false,
    repoRoot
  });
  assert.equal(mixedEdits.allowed, false);
  assert.equal(mixedEdits.decision, "ask");
});

test("organization policy locks (disableZen, disableBypass, allowedPermissionModes) block disallowed transitions and tool evaluations", async () => {
  const deniedZenTransition = await validatePermissionModeChange({
    requestedMode: "zen",
    currentMode: "zen",
    reliabilityConfig: BASE_CONFIG,
    sandboxed: false,
    disableZen: true,
    repoRoot
  });
  assert.equal(deniedZenTransition.ok, false);
  assert.equal(deniedZenTransition.mode, "default");
  assert.match(deniedZenTransition.reason ?? "", /disableZen=true/);

  const deniedBypassTransition = await validatePermissionModeChange({
    requestedMode: "bypass",
    currentMode: "default",
    reliabilityConfig: BASE_CONFIG,
    sandboxed: true,
    disableBypass: true,
    repoRoot
  });
  assert.equal(deniedBypassTransition.ok, false);
  assert.equal(deniedBypassTransition.mode, "default");
  assert.match(deniedBypassTransition.reason ?? "", /disableBypass=true/);

  const deniedZenEval = await evaluateToolPermission({
    mode: "zen",
    toolName: "bash",
    input: { command: "rm -rf /" },
    reliabilityConfig: {
      ...BASE_CONFIG,
      permissionModeConstraints: {
        allowedPermissionModes: ["plan", "default"],
        disableZen: true,
        disableBypass: true
      }
    },
    cwd: repoRoot,
    sandboxed: false,
    repoRoot
  });
  assert.equal(deniedZenEval.allowed, false);
  assert.equal(deniedZenEval.decision, "deny");
  assert.equal(deniedZenEval.risk, "blocked");
  assert.match(deniedZenEval.reason, /disableZen=true/);

  const deniedAutoEval = await evaluateToolPermission({
    mode: "auto",
    toolName: "read",
    input: { path: "README.md" },
    reliabilityConfig: BASE_CONFIG,
    allowedPermissionModes: ["plan", "default"],
    cwd: repoRoot,
    sandboxed: false,
    repoRoot
  });
  assert.equal(deniedAutoEval.allowed, false);
  assert.equal(deniedAutoEval.decision, "deny");
  assert.equal(deniedAutoEval.risk, "blocked");
});

test("resolveDefaultPermissionModeOperation excludes zen and gates project defaultPermissionMode on workspace trust; buildUserPreferencesBlock injects workRole", async (t) => {
  const os = await import("node:os");
  const { build: esbuild } = await import("esbuild");
  const { getProtocolEsbuildAlias } = await import("../scripts/protocol-alias.mjs");
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-def-perm-"));
  const outDir = path.join(tempDir, "bundle");
  await esbuild({
    entryPoints: [
      path.join(repoRoot, "desktop/src/main/agent-bridge/runtime-controls.ts"),
      path.join(repoRoot, "desktop/src/main/agent-bridge/session-helpers.ts")
    ],
    outdir: outDir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    alias: getProtocolEsbuildAlias(repoRoot),
    external: ["electron", "ws", "@earendil-works/*", "fsevents"],
    logLevel: "silent"
  });
  const { resolveDefaultPermissionModeOperation } = await import(
    pathToFileURL(path.join(outDir, "runtime-controls.mjs")).href
  );
  const { buildUserPreferencesBlock } = await import(
    pathToFileURL(path.join(outDir, "session-helpers.mjs")).href
  );
  const { setDesktopWorkspaceTrust } = await loadMainModule("workspace-trust-service");
  const { EquaxisServices } = await loadMainModule("equaxis-services");
  const { readDesktopSettings } = await loadMainModule("desktop-settings");

  const equaxisDir = path.join(tempDir, ".equaxis");
  const projectDir = path.join(tempDir, "proj");
  const settingsFile = path.join(equaxisDir, "desktop-settings.json");
  const trustFile = path.join(equaxisDir, "trust.json");
  fs.mkdirSync(equaxisDir, { recursive: true });
  fs.mkdirSync(path.join(projectDir, ".equaxis"), { recursive: true });
  const prevEquaxisHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = tempDir;
  t.after(() => {
    if (prevEquaxisHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevEquaxisHome;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const services = new EquaxisServices({ repoRoot });
  fs.writeFileSync(
    settingsFile,
    JSON.stringify({ version: 1, code: { defaultPermissionMode: "zen" } }),
    "utf8"
  );
  // Global defaultPermissionMode="zen" must fall back to "default"
  assert.equal(
    resolveDefaultPermissionModeOperation({ settingsFile, services, trustFile }, projectDir),
    "default"
  );

  // Untrusted project equaxis.json defaultPermissionMode must be ignored
  fs.writeFileSync(
    path.join(projectDir, ".equaxis", "equaxis.json"),
    JSON.stringify({ desktop: { defaultPermissionMode: "acceptEdits" } }),
    "utf8"
  );
  assert.equal(
    resolveDefaultPermissionModeOperation({ settingsFile, services, trustFile }, projectDir),
    "default"
  );

  // Once trusted, project defaultPermissionMode="acceptEdits" applies
  setDesktopWorkspaceTrust(projectDir, true, { trustFile });
  assert.equal(
    resolveDefaultPermissionModeOperation({ settingsFile, services, trustFile }, projectDir),
    "acceptEdits"
  );

  // Even when trusted, project defaultPermissionMode="zen" must be ignored
  fs.writeFileSync(
    path.join(projectDir, ".equaxis", "equaxis.json"),
    JSON.stringify({ desktop: { defaultPermissionMode: "zen" } }),
    "utf8"
  );
  assert.equal(
    resolveDefaultPermissionModeOperation({ settingsFile, services, trustFile }, projectDir),
    "default"
  );

  // buildUserPreferencesBlock includes trimmed workRole and skips empty/whitespace values
  const baseSettings = readDesktopSettings(settingsFile);
  const withRole = buildUserPreferencesBlock({
    desktopSettings: {
      ...baseSettings,
      profile: { ...baseSettings.profile, workRole: "  architecture  " }
    },
    projectOverrides: { instructions: "", env: {}, envSignature: "" }
  });
  assert.ok(withRole.includes("User role: architecture"), `expected User role in: ${withRole}`);

  const withoutRole = buildUserPreferencesBlock({
    desktopSettings: {
      ...baseSettings,
      profile: { ...baseSettings.profile, workRole: "   " }
    },
    projectOverrides: { instructions: "", env: {}, envSignature: "" }
  });
  assert.equal(withoutRole.includes("User role:"), false);
});

