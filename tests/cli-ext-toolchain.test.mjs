import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { initExtensionScaffold, packExtension, validateExtension } from "../src/cli-ext.mjs";
import { runDoctor } from "../src/runtime-doctor.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(repoRoot, "scripts", "equaxis.mjs");
const tscBin = path.join(repoRoot, "node_modules", "typescript", "bin", "tsc");

function makeSandbox(t, prefix = "equaxis-ext-cli-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function runCli(args, { cwd = repoRoot, env = {} } = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    env: { ...process.env, NO_COLOR: "1", ...env },
    encoding: "utf8",
    windowsHide: true
  });
}

test("(a) equaxis ext init my-tool 生成骨架并通过真实 tsc --noEmit 零报错与 node:test 骨架单测", (t) => {
  const sandbox = makeSandbox(t);
  const outDir = path.join(sandbox, "custom-dir");

  // 路径穿越与非 kebab-case 名称必须被拒绝（退出码 2）
  for (const badName of ["../evil", "MyTool", "a", "bad/name"]) {
    const badRes = runCli(["ext", "init", badName, "--json"], { cwd: sandbox });
    assert.equal(badRes.status, 2, `expected exit 2 for invalid name ${badName}`);
  }

  // 默认目录模式：在 cwd 下创建 my-tool/
  const initRes = runCli(["ext", "init", "my-tool", "--json"], { cwd: sandbox });
  assert.equal(initRes.status, 0, `init failed: ${initRes.stderr}`);
  const payload = JSON.parse(initRes.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.id, "my-tool");

  const extDir = path.join(sandbox, "my-tool");
  const tsFile = path.join(extDir, "my-tool.ts");
  const contractFile = path.join(extDir, "my-tool.contract.json");
  const testFile = path.join(extDir, "my-tool.test.mjs");
  assert.equal(fs.existsSync(tsFile), true);
  assert.equal(fs.existsSync(contractFile), true);
  assert.equal(fs.existsSync(testFile), true);

  // 真实 tsc --noEmit（strict 模式，隔离宿主全局残缺 @types/node，验证 0 类型错误）
  const emptyTypeRootsDir = path.join(sandbox, ".empty-types");
  fs.mkdirSync(emptyTypeRootsDir, { recursive: true });
  const tscRes = spawnSync(
    process.execPath,
    [tscBin, "--noEmit", "--strict", "--skipLibCheck", "--typeRoots", emptyTypeRootsDir, tsFile],
    {
      cwd: extDir,
      encoding: "utf8",
      windowsHide: true
    }
  );
  assert.equal(tscRes.status, 0, `tsc --noEmit failed:\n${tscRes.stdout}\n${tscRes.stderr}`);

  // 生成的骨架单元测试也可在隔离目录直接运行通过
  const unitRes = spawnSync(process.execPath, ["--test", testFile], {
    cwd: extDir,
    encoding: "utf8",
    windowsHide: true
  });
  assert.equal(unitRes.status, 0, `generated test failed:\n${unitRes.stdout}\n${unitRes.stderr}`);

  // --dir 模式直接写入指定目录
  const dirInit = initExtensionScaffold("demo-ext", { cwd: sandbox, dir: outDir });
  assert.equal(fs.existsSync(path.join(outDir, "demo-ext.ts")), true);
  assert.equal(dirInit.files.length, 3);
});

test("(b) equaxis ext validate 校验新生成脚手架并通过兼容矩阵", async (t) => {
  const sandbox = makeSandbox(t);
  const scaffold = initExtensionScaffold("my-tool", { cwd: sandbox });

  const cliVal = runCli(["ext", "validate", scaffold.dir, "--json"], { cwd: sandbox });
  assert.equal(cliVal.status, 0, `validate failed: ${cliVal.stdout} ${cliVal.stderr}`);
  const report = JSON.parse(cliVal.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.id, "my-tool");
  assert.ok(report.lineCount > 0 && report.lineCount <= 800);
  assert.equal(report.compatibilityMatrix.compatibleWithInstalledPi, true);
  assert.ok(Array.isArray(report.compatibilityMatrix.targets) && report.compatibilityMatrix.targets.length >= 3);
  assert.deepEqual(report.errors, []);

  // 也可直接传入 .ts 入口文件自动定位契约
  const byEntry = await validateExtension(path.join(scaffold.dir, "my-tool.ts"), { cwd: sandbox, hostRoot: repoRoot });
  assert.equal(byEntry.ok, true);
});

test("(c) 命令冲突（help/doctor/settings）、行数超限与未声明权限（child_process/fetch/writeFile）时 validate 精准拒绝", async (t) => {
  const sandbox = makeSandbox(t);

  // 1. 命令冲突："help" 与 "doctor"
  for (const conflictCmd of ["help", "doctor", "settings"]) {
    const dir = path.join(sandbox, `conflict-${conflictCmd}`);
    initExtensionScaffold("safe-plugin", { cwd: sandbox, dir });
    const contractPath = path.join(dir, "safe-plugin.contract.json");
    const contract = JSON.parse(fs.readFileSync(contractPath, "utf8"));
    contract.commands = [conflictCmd];
    contract.provides = [`command:${conflictCmd}`];
    fs.writeFileSync(contractPath, `${JSON.stringify(contract, null, 2)}\n`, "utf8");

    const cliRes = runCli(["ext", "validate", dir, "--json"], { cwd: sandbox });
    assert.notEqual(cliRes.status, 0, `expected non-zero exit for conflicting command "${conflictCmd}"`);
    const parsed = JSON.parse(cliRes.stdout);
    assert.equal(parsed.ok, false);
    assert.ok(
      parsed.errors.some((e) => e.code.startsWith("COMMAND_CONFLICT_") && e.message.includes(conflictCmd)),
      `expected command conflict error for "${conflictCmd}", got ${JSON.stringify(parsed.errors)}`
    );
  }

  // 2. 未声明 child_process / fetch / writeFile 权限时精准拒绝
  const permDir = path.join(sandbox, "perm-check");
  initExtensionScaffold("perm-tool", { cwd: sandbox, dir: permDir });
  const permTs = path.join(permDir, "perm-tool.ts");
  const permContractPath = path.join(permDir, "perm-tool.contract.json");
  fs.writeFileSync(
    permTs,
    `import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
export default function (pi: { registerCommand: (n: string, o: unknown) => void }) {
  pi.registerCommand("perm-tool", {
    handler: async () => {
      spawnSync("echo", ["hi"]);
      writeFileSync("out.txt", "ok");
      await fetch("https://example.com");
    }
  });
}
`,
    "utf8"
  );

  const denied = runCli(["ext", "validate", permDir, "--json"], { cwd: sandbox });
  assert.notEqual(denied.status, 0);
  const deniedReport = JSON.parse(denied.stdout);
  assert.equal(deniedReport.ok, false);
  const codes = new Set(deniedReport.errors.map((e) => e.code));
  assert.equal(codes.has("SHELL_PERMISSION_MISSING"), true);
  assert.equal(codes.has("NETWORK_PERMISSION_MISSING"), true);
  assert.equal(codes.has("FS_PERMISSION_MISSING"), true);

  // 补齐权限声明后应校验通过
  const permContract = JSON.parse(fs.readFileSync(permContractPath, "utf8"));
  permContract.permissions = { fs: ["workspace:write"], network: ["https://example.com"], shell: true, hooks: [] };
  fs.writeFileSync(permContractPath, `${JSON.stringify(permContract, null, 2)}\n`, "utf8");
  const allowed = await validateExtension(permDir, { cwd: sandbox, hostRoot: repoRoot });
  assert.equal(allowed.ok, true, JSON.stringify(allowed.errors));

  // 3. 超过 800 行软上限精准拒绝
  const bigDir = path.join(sandbox, "big-ext");
  initExtensionScaffold("big-tool", { cwd: sandbox, dir: bigDir });
  fs.appendFileSync(path.join(bigDir, "big-tool.ts"), "\n".repeat(810), "utf8");
  const bigReport = await validateExtension(bigDir, { cwd: sandbox, hostRoot: repoRoot });
  assert.equal(bigReport.ok, false);
  assert.ok(bigReport.errors.some((e) => e.code === "FILE_TOO_LARGE"));
});

test("(d) equaxis ext pack 先阻断坏包（无残留产物），再成功打包好包并校验确定性 SHA-256 精确一致", async (t) => {
  const sandbox = makeSandbox(t);
  const badDir = path.join(sandbox, "bad-ext");
  const distDir = path.join(sandbox, "dist");
  initExtensionScaffold("bad-ext", { cwd: sandbox, dir: badDir });
  fs.writeFileSync(
    path.join(badDir, "bad-ext.ts"),
    `import { execSync } from "node:child_process";
export default function () { execSync("whoami"); }
`,
    "utf8"
  );

  const blockedCli = runCli(["ext", "pack", badDir, "--out-dir", distDir, "--json"], { cwd: sandbox });
  assert.notEqual(blockedCli.status, 0);
  const blockedPayload = JSON.parse(blockedCli.stdout);
  assert.equal(blockedPayload.ok, false);
  assert.equal(blockedPayload.archivePath, null);
  assert.equal(fs.existsSync(distDir), false, "failed pack must not create output archive or directory");

  // 打包合法扩展
  const goodDir = path.join(sandbox, "good-ext");
  initExtensionScaffold("good-ext", { cwd: sandbox, dir: goodDir });
  const pack1Cli = runCli(["ext", "pack", goodDir, "--out-dir", distDir, "--json"], { cwd: sandbox });
  assert.equal(pack1Cli.status, 0, `pack failed: ${pack1Cli.stderr}`);
  const pack1 = JSON.parse(pack1Cli.stdout);
  assert.equal(pack1.ok, true);
  assert.ok(fs.existsSync(pack1.archivePath));

  const gzBytes = fs.readFileSync(pack1.archivePath);
  assert.equal(sha256(gzBytes), pack1.sha256, "archive disk SHA-256 must match pack output sha256");

  // 解包校验 manifest 与每个文件 SHA-256
  const unpacked = JSON.parse(zlib.gunzipSync(gzBytes).toString("utf8"));
  assert.equal(unpacked.format, "equaxis-extension-archive");
  assert.equal(unpacked.id, "good-ext");
  assert.equal(unpacked.manifest.id, "good-ext");
  assert.equal(unpacked.files.length, 3);
  for (const entry of unpacked.files) {
    const diskBuf = fs.readFileSync(path.join(goodDir, entry.path));
    const decodedBuf = Buffer.from(entry.content, "base64");
    assert.equal(sha256(decodedBuf), entry.sha256);
    assert.equal(sha256(diskBuf), entry.sha256);
  }

  // 再次打包必须保持字节级与摘要级确定性一致
  const pack2 = await packExtension(goodDir, { cwd: sandbox, outDir: distDir, hostRoot: repoRoot });
  assert.equal(pack2.ok, true);
  assert.equal(pack2.sha256, pack1.sha256);
  assert.equal(pack2.contentSha256, pack1.contentSha256);
});

test("(e) equaxis doctor 精准识别 third-party-uncontracted 与用户级未签名第三方扩展，且支持 ext --help", (t) => {
  const sandbox = makeSandbox(t);
  const homeDir = path.join(sandbox, "home");
  const projDir = path.join(sandbox, "proj");
  const userExtDir = path.join(homeDir, ".equaxis", "extensions");
  fs.mkdirSync(path.join(projDir, ".pi", "extensions"), { recursive: true });
  fs.mkdirSync(userExtDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, ".pi", "equaxis.json"), JSON.stringify({ schemaVersion: 1 }, null, 2));
  fs.writeFileSync(
    path.join(projDir, ".pi", "extensions", "custom-untrusted.ts"),
    "export default function () {}\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(userExtDir, "user-raw.ts"),
    "export default function () {}\n",
    "utf8"
  );
  initExtensionScaffold("user-packaged", { cwd: userExtDir });

  // 通过真实 CLI 调用 doctor --json
  const doctorCli = runCli(["doctor", "--json"], {
    cwd: projDir,
    env: { HOME: homeDir, USERPROFILE: homeDir, EQUAXIS_HOME: homeDir }
  });
  assert.equal(doctorCli.status, 0, `doctor failed: ${doctorCli.stderr}`);
  const doctorJson = JSON.parse(doctorCli.stdout);

  assert.ok(doctorJson.extensionTrust, "doctor JSON must include extensionTrust");
  assert.ok(
    doctorJson.extensionTrust.uncontracted.some(
      (item) => item.name === "custom-untrusted.ts" && item.trustLevel === "third-party-uncontracted"
    ),
    `expected custom-untrusted.ts marked third-party-uncontracted, got ${JSON.stringify(doctorJson.extensionTrust)}`
  );
  assert.ok(
    doctorJson.extensionTrust.extensions.some(
      (item) => item.name === "user-raw.ts" && item.trustLevel === "third-party-uncontracted"
    )
  );
  assert.ok(
    doctorJson.extensionTrust.extensions.some(
      (item) => item.id === "user-packaged" && item.trustLevel === "unsigned-third-party"
    )
  );

  const trustCheck = doctorJson.checks.find((c) => c.id === "extension-trust");
  assert.ok(trustCheck);
  assert.equal(trustCheck.ok, true);
  assert.match(trustCheck.detail, /custom-untrusted\.ts/);
  assert.match(trustCheck.detail, /third-party-uncontracted/);

  // 仓库自身 runDoctor 保持 0 未签约扩展
  const repoDoctor = runDoctor({
    projectRoot: repoRoot,
    cwd: repoRoot,
    userExtensionsDir: path.join(sandbox, "empty-user-ext")
  });
  assert.equal(repoDoctor.ok, true);
  assert.equal(repoDoctor.extensionTrust.thirdPartyUncontractedCount, 0);
  assert.ok(repoDoctor.extensionTrust.coreContractedCount >= 28);

  // equaxis ext --help 与 equaxis --help 正常输出 ext 分组帮助
  const extHelp = runCli(["ext", "--help"]);
  assert.equal(extHelp.status, 0);
  assert.match(extHelp.stdout, /equaxis ext/);
  assert.match(extHelp.stdout, /init\|validate\|pack/);

  const topHelp = runCli(["--help"]);
  assert.equal(topHelp.status, 0);
  assert.match(topHelp.stdout, /\bext\b/);

  // 人类可读输出、未知动作 (exit 2)、快捷键冲突与 Pi 版本不兼容检查
  const badAction = runCli(["ext", "unknown"]);
  assert.equal(badAction.status, 2);

  const countFileLines = (s) => (s ? s.split("\n").length - (s.endsWith("\n") ? 1 : 0) : 0);
  const extSrcLines = countFileLines(fs.readFileSync(path.join(repoRoot, "src", "cli-ext.mjs"), "utf8"));
  const equaxisLines = countFileLines(fs.readFileSync(cliPath, "utf8"));
  assert.ok(extSrcLines <= 520, `src/cli-ext.mjs must be <= 520 lines (got ${extSrcLines})`);
  assert.ok(equaxisLines <= 800, `scripts/equaxis.mjs must be <= 800 lines (got ${equaxisLines})`);
});

test("validate 精准拦截保留快捷键冲突与不兼容 Pi 版本区间", async (t) => {
  const sandbox = makeSandbox(t);
  const dir = path.join(sandbox, "compat-shortcut");
  initExtensionScaffold("sc-ext", { cwd: sandbox, dir });
  const contractPath = path.join(dir, "sc-ext.contract.json");
  const contract = JSON.parse(fs.readFileSync(contractPath, "utf8"));
  contract.shortcuts = ["ctrl+c"];
  contract.piRange = ">=99.0.0";
  fs.writeFileSync(contractPath, `${JSON.stringify(contract, null, 2)}\n`, "utf8");

  const report = await validateExtension(dir, { cwd: sandbox, hostRoot: repoRoot });
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((e) => e.code === "SHORTCUT_CONFLICT_PI"));
  assert.ok(report.errors.some((e) => e.code === "PI_VERSION_INCOMPATIBLE"));
});
