import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildSingleArchElectronConfig, parsePackageArchArgs } from "../desktop/scripts/package-arch.mjs";
import { verifyDesktopBuildConfig, verifyReleaseWorkflowConfig } from "../desktop/scripts/verify-release-signing.mjs";
import { createSandboxSpec, isValidNetworkIsolationMode } from "#protocol/sandbox-spec";
import {
  DEFAULT_WFP_PROVIDER_KEY,
  DEFAULT_WFP_SERVICE_NAME,
  DEFAULT_WFP_SUBLAYER_KEY,
  FWPM_CONDITION_ALE_PACKAGE_ID_GUID,
  buildWfpAllowlistRuleManifest,
  createWfpEnforcedCheck,
  evaluateWfpServiceStatus,
  execInWindowsNativeSandbox,
  generateWindowsWfpServiceInstallScript,
  generateWindowsWfpServiceUninstallScript,
  normalizeWfpAppContainerEval,
  probeKernelNetworkAllowlist,
  probeSandboxEnvironments,
  resolveNetworkIsolationMetadata
} from "#sandbox";
import { expandProtectedPathsForWindows } from "../packages/sandbox/windows-sandbox.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function makeMockNativeSpawn(probeResult, execHandler) {
  return function spawnImpl() {
    const stdoutHandlers = [];
    const stderrHandlers = [];
    const closeHandlers = [];
    const child = {
      pid: 42424,
      killed: false,
      stdout: {
        setEncoding() {},
        on(ev, fn) {
          if (ev === "data") stdoutHandlers.push(fn);
        }
      },
      stderr: {
        setEncoding() {},
        on(ev, fn) {
          if (ev === "data") stderrHandlers.push(fn);
        }
      },
      stdin: {
        write(raw) {
          const req = JSON.parse(String(raw).trim());
          const result = req.method === "sandbox.probe" ? probeResult : execHandler(req);
          const payload = `${JSON.stringify({ id: req.id, ok: true, result })}\n`;
          queueMicrotask(() => {
            for (const fn of stdoutHandlers) fn(payload);
            for (const fn of closeHandlers) fn(0, null);
          });
          return true;
        },
        end() {}
      },
      on(ev, fn) {
        if (ev === "close") closeHandlers.push(fn);
      },
      kill() {
        this.killed = true;
      }
    };
    return child;
  };
}

function parseDockerfileCopies(dockerfileText) {
  const copies = [];
  for (const rawLine of dockerfileText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^COPY\s+(?:--chown=[^\s]+\s+)?([^\s]+)\s+([^\s]+)$/.exec(line);
    if (match) {
      copies.push({ src: match[1].replace(/^\.\//, ""), dst: match[2].replace(/^\.\//, "") });
    }
  }
  return copies;
}

function collectLocalImports(entryFiles, baseDir) {
  const seen = new Set();
  const queue = [...entryFiles];
  const pkg = JSON.parse(fs.readFileSync(path.join(baseDir, "package.json"), "utf8"));
  const importMap = pkg.imports ?? {};
  const missing = [];

  const resolveSubpath = (specifier) => {
    for (const [pattern, target] of Object.entries(importMap)) {
      if (pattern === specifier) return path.join(baseDir, target);
      if (pattern.endsWith("/*") && specifier.startsWith(pattern.slice(0, -1))) {
        const rest = specifier.slice(pattern.length - 1);
        const starIdx = target.indexOf("*");
        const resolvedTarget =
          starIdx === -1 ? target : `${target.slice(0, starIdx)}${rest}${target.slice(starIdx + 1)}`;
        return path.join(baseDir, resolvedTarget);
      }
    }
    return null;
  };

  while (queue.length > 0) {
    const current = queue.shift();
    if (seen.has(current)) continue;
    seen.add(current);
    const content = fs.readFileSync(current, "utf8");
    const specRe = /(?:import\s+(?:[^"']*?\s+from\s+)?|import\s*\(|export\s+[^"']*?\s+from\s+)["']([^"']+)["']/g;
    for (const match of content.matchAll(specRe)) {
      const spec = match[1];
      if (spec.startsWith("node:")) continue;
      let resolved = null;
      if (spec.startsWith(".")) {
        resolved = path.resolve(path.dirname(current), spec);
      } else if (spec.startsWith("#")) {
        resolved = resolveSubpath(spec);
      } else {
        continue;
      }
      if (!resolved || !fs.existsSync(resolved)) {
        missing.push({ from: path.relative(baseDir, current), specifier: spec });
        continue;
      }
      queue.push(resolved);
    }
  }

  return { files: [...seen].map((f) => path.relative(baseDir, f).replace(/\\/g, "/")), missing };
}

test("M18-1: deploy/Dockerfile.hub 完整闭合 Hub Daemon 依赖并保持非 root 与 OCI 版本标签", async (t) => {
  const dockerfilePath = path.join(repoRoot, "deploy", "Dockerfile.hub");
  const dockerfileText = fs.readFileSync(dockerfilePath, "utf8");

  assert.match(dockerfileText, /^FROM\s+node:24-alpine$/m);
  assert.match(dockerfileText, /ARG\s+EQUAXIS_VERSION=/);
  assert.match(dockerfileText, /org\.opencontainers\.image\.version="\$\{EQUAXIS_VERSION\}"/);
  assert.match(dockerfileText, /adduser\s+.*\bequaxis\b/);
  assert.match(dockerfileText, /^USER\s+equaxis$/m);
  assert.match(dockerfileText, /^HEALTHCHECK\b[\s\S]*\/healthz/m);

  // 验证 src/hub-daemon.mjs、src/hub-daemon/*.mjs 与 scripts/hub-daemon.mjs 静态本地依赖全部闭合
  const hubDaemonDir = path.join(repoRoot, "src", "hub-daemon");
  const entryFiles = [
    path.join(repoRoot, "scripts", "hub-daemon.mjs"),
    path.join(repoRoot, "src", "hub-daemon.mjs"),
    ...fs
      .readdirSync(hubDaemonDir)
      .filter((name) => name.endsWith(".mjs"))
      .map((name) => path.join(hubDaemonDir, name))
  ];
  const closure = collectLocalImports(entryFiles, repoRoot);
  assert.deepEqual(closure.missing, []);

  // 将 Dockerfile COPY 清单物化到隔离临时镜像目录并实测可执行，零 ERR_MODULE_NOT_FOUND
  const copies = parseDockerfileCopies(dockerfileText);
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-docker-stage-"));
  t.after(() => fs.rmSync(stageDir, { recursive: true, force: true }));

  for (const { src, dst } of copies) {
    const fullSrc = path.join(repoRoot, src);
    const fullDst = path.join(stageDir, dst);
    assert.equal(fs.existsSync(fullSrc), true, `Dockerfile COPY source missing: ${src}`);
    fs.mkdirSync(path.dirname(fullDst), { recursive: true });
    fs.cpSync(fullSrc, fullDst, { recursive: true });
  }

  for (const depRel of closure.files) {
    assert.equal(
      fs.existsSync(path.join(stageDir, depRel)),
      true,
      `Dockerfile.hub COPY manifest omitted transitive local dependency: ${depRel}`
    );
  }

  const helpOut = execFileSync(process.execPath, [path.join(stageDir, "scripts", "hub-daemon.mjs"), "--help"], {
    cwd: stageDir,
    encoding: "utf8",
    windowsHide: true
  });
  assert.match(helpOut, /equaxis|hub-daemon|start|status/i);

  const importedDaemon = await import(pathToFileURL(path.join(stageDir, "src", "hub-daemon.mjs")).href);
  assert.equal(typeof importedDaemon.createHubDaemonManager, "function");
});

test("M18-1: .github/workflows/docker-hub.yml 与 release.yml 配置 GHCR 多架构镜像构建、SBOM 与来源证明", () => {
  const dockerWorkflowPath = path.join(repoRoot, ".github", "workflows", "docker-hub.yml");
  const dockerYaml = fs.readFileSync(dockerWorkflowPath, "utf8");
  const releaseYaml = fs.readFileSync(path.join(repoRoot, ".github", "workflows", "release.yml"), "utf8");

  for (const [label, yaml] of [
    ["docker-hub.yml", dockerYaml],
    ["release.yml", releaseYaml]
  ]) {
    assert.match(yaml, /^permissions:\r?\n\s+contents:\s*read/m, `${label} must restrict top-level permissions`);
    assert.ok(yaml.includes("persist-credentials: false"), `${label} checkout must set persist-credentials: false`);
    assert.ok(yaml.includes("ghcr.io/6riemann9/equaxis-hub"), `${label} must target ghcr.io/6riemann9/equaxis-hub`);
    assert.ok(yaml.includes("linux/amd64,linux/arm64"), `${label} must build linux/amd64,linux/arm64`);
    assert.ok(yaml.includes("sbom: true"), `${label} must enable BuildKit SBOM`);
    assert.ok(yaml.includes("retention-days: 7"), `${label} must set retention-days: 7`);
    for (const pinnedAction of [
      "docker/setup-qemu-action@c7c53464625b32c7a7e944ae62b3e17d2b600130",
      "docker/setup-buildx-action@8d2750c68a42422c14e847fe6c8ac0403b4cbd6f",
      "docker/login-action@c94ce9fb468520275223c153574b00df6fe4bcc9",
      "docker/metadata-action@c299e40c65443455700f0fdfc63efafe5b349051",
      "docker/build-push-action@10e90e3645eae34f1e60eeb005ba3a3d33f178e8",
      "actions/attest-build-provenance@e8998f949152b193b063cb0ec769d69d929409be"
    ]) {
      assert.ok(yaml.includes(pinnedAction), `${label} missing SHA-pinned action: ${pinnedAction}`);
    }
  }
  assert.ok(releaseYaml.includes("publish-docker-hub:"));
});

test("M18-2: desktop/package.json、package-arch.mjs 与 release.yml 覆盖 Linux ARM64 (.deb/.rpm/AppImage) 与原生 Win11 ARM64 测试", () => {
  const desktopPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "desktop", "package.json"), "utf8"));
  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  verifyDesktopBuildConfig(desktopPkg);

  assert.equal(typeof desktopPkg.scripts["dist:linux:x64"], "string");
  assert.equal(typeof desktopPkg.scripts["dist:linux:arm64"], "string");
  assert.equal(desktopPkg.build.linux.artifactName, "Equaxis-Desktop-${version}-linux-${arch}.${ext}");
  assert.deepEqual(desktopPkg.build.linux.target, [
    { target: "AppImage", arch: ["x64", "arm64"] },
    { target: "deb", arch: ["x64", "arm64"] },
    { target: "rpm", arch: ["x64", "arm64"] }
  ]);

  for (const arch of ["x64", "arm64"]) {
    assert.deepEqual(parsePackageArchArgs(["--platform", "linux", "--arch", arch, "--dry-run"]), {
      platform: "linux",
      arch,
      dryRun: true
    });
    const sliced = buildSingleArchElectronConfig(desktopPkg, { platform: "linux", arch });
    assert.deepEqual(sliced.linux.target, [
      { target: "AppImage", arch: [arch] },
      { target: "deb", arch: [arch] },
      { target: "rpm", arch: [arch] }
    ]);
  }

  const releaseYaml = fs.readFileSync(path.join(repoRoot, ".github", "workflows", "release.yml"), "utf8");
  verifyReleaseWorkflowConfig(releaseYaml);
  assert.ok(releaseYaml.includes("os: ubuntu-24.04-arm"));
  assert.ok(releaseYaml.includes("os: windows-11-arm"));
  assert.ok(releaseYaml.includes("release-desktop-linux-arm64"));
  assert.ok(releaseYaml.includes("dist:linux:x64"));
  assert.ok(releaseYaml.includes("dist:linux:arm64"));
  assert.ok(releaseYaml.includes("release-assets/*.deb"));
  assert.ok(releaseYaml.includes("release-assets/*.rpm"));
  assert.ok(rootPkg.version === desktopPkg.version);
});

test("M18-6: windows-wfp-service.mjs 行数 <= 450 且零跨层依赖，规则清单/提权脚本/卸载回滚脚本结构安全合规", () => {
  const serviceFile = path.join(repoRoot, "packages", "sandbox", "windows-wfp-service.mjs");
  const source = fs.readFileSync(serviceFile, "utf8");
  const lineCount = source.split(/\r?\n/).length;
  assert.equal(lineCount <= 450, true, `windows-wfp-service.mjs must be <= 450 lines (got ${lineCount})`);
  assert.equal(/\bsrc\//.test(source), false, "windows-wfp-service.mjs must never import from src/");
  assert.equal(isValidNetworkIsolationMode("kernel-wfp"), true);

  const spec = createSandboxSpec({
    cwd: "C:\\proj",
    projectRoot: "C:\\proj",
    network: "allowlist",
    allowedHosts: ["api.openai.com", "REGISTRY.NPMJS.ORG"]
  });
  const manifest = buildWfpAllowlistRuleManifest({
    spec,
    appContainerSid: "S-1-15-2-100-200-300",
    allowedCidrs: ["10.0.0.0/8", "2001:db8::/32"],
    allowedPorts: [443],
    proxyPort: 45123
  });

  assert.equal(manifest.serviceName, DEFAULT_WFP_SERVICE_NAME);
  assert.equal(manifest.providerKey, DEFAULT_WFP_PROVIDER_KEY);
  assert.equal(manifest.sublayerKey, DEFAULT_WFP_SUBLAYER_KEY);
  assert.equal(manifest.conditionField, "FWPM_CONDITION_ALE_PACKAGE_ID");
  assert.equal(manifest.conditionGuid, FWPM_CONDITION_ALE_PACKAGE_ID_GUID);
  assert.equal(manifest.appContainerSid, "S-1-15-2-100-200-300");
  assert.equal(manifest.failClosed, true);
  assert.ok(manifest.rules.some((r) => r.action === "FWP_ACTION_PERMIT" && r.remotePort === 45123));
  assert.ok(manifest.rules.some((r) => r.action === "FWP_ACTION_BLOCK" && r.layer === "FWPM_LAYER_ALE_AUTH_CONNECT_V4"));
  for (const rule of manifest.rules) {
    assert.ok(
      rule.conditions.some(
        (c) => c.field === "FWPM_CONDITION_ALE_PACKAGE_ID" && c.conditionGuid === FWPM_CONDITION_ALE_PACKAGE_ID_GUID
      )
    );
  }

  assert.throws(() => buildWfpAllowlistRuleManifest({ appContainerSid: "S-1-5-18" }), /AppContainer SID/);
  assert.throws(() => buildWfpAllowlistRuleManifest({ allowedPorts: [70000] }), /Invalid TCP port/);

  const installPs = generateWindowsWfpServiceInstallScript({ manifest });
  assert.match(installPs, /^#Requires -RunAsAdministrator/m);
  assert.ok(installPs.includes("WindowsBuiltInRole]::Administrator"));
  assert.ok(installPs.includes("Get-Service -Name 'BFE'"));
  assert.ok(installPs.includes("fwpuclnt.dll"));
  assert.ok(installPs.includes(FWPM_CONDITION_ALE_PACKAGE_ID_GUID));
  assert.ok(installPs.includes("FwpmSubLayerDeleteByKey0"));

  const uninstallPs = generateWindowsWfpServiceUninstallScript({ manifestPath: "C:\\ProgramData\\Equaxis\\wfp.json" });
  assert.match(uninstallPs, /^#Requires -RunAsAdministrator/m);
  assert.ok(uninstallPs.includes("FwpmSubLayerDeleteByKey0"));
  assert.ok(uninstallPs.includes("FwpmProviderDeleteByKey0"));
  assert.ok(uninstallPs.includes("Unregister-ScheduledTask"));
  assert.ok(uninstallPs.includes("Remove-Item -Path $ManifestPath"));
});

test("M18-6: windows-sandbox.mjs 与 probe.mjs 仅在提权且 WFP 规则活跃时报告 kernel-wfp，非提权继续诚实降级 proxy-env", async () => {
  const allowSpec = createSandboxSpec({
    cwd: "C:\\proj",
    projectRoot: "C:\\proj",
    tier: "os-sandbox",
    network: "allowlist",
    allowedHosts: ["api.openai.com"]
  });

  // 1. evaluateWfpServiceStatus + createWfpEnforcedCheck 边界矩阵
  const activeStatus = evaluateWfpServiceStatus({
    wfpRulesActive: true,
    requiresElevation: false,
    tokenElevated: true,
    bfeServiceRunning: true,
    wfpApiAvailable: true,
    alePackageIdSupported: true,
    appContainerSupported: true
  });
  assert.equal(activeStatus.active, true);
  assert.equal(activeStatus.networkIsolationMode, "kernel-wfp");
  assert.equal(activeStatus.networkEnforcedByKernel, true);

  const checkElevated = createWfpEnforcedCheck(activeStatus)({ spec: allowSpec });
  assert.equal(checkElevated.enforced, true);
  assert.equal(checkElevated.networkIsolationMode, "kernel-wfp");
  assert.equal(checkElevated.networkEnforcedByKernel, true);

  // 未提权即使宣称 wfpRulesActive: true 也绝不虚标 kernel-wfp
  const unprivilegedClaim = evaluateWfpServiceStatus({
    wfpRulesActive: true,
    requiresElevation: true,
    tokenElevated: false,
    bfeServiceRunning: true
  });
  assert.equal(unprivilegedClaim.active, false);
  assert.equal(unprivilegedClaim.networkIsolationMode, "proxy-env");
  assert.equal(unprivilegedClaim.networkEnforcedByKernel, false);
  assert.equal(createWfpEnforcedCheck(unprivilegedClaim)({ spec: allowSpec }).networkIsolationMode, "proxy-env");

  // 已提权但无活跃规则 -> 诚实降级 proxy-env
  const noRules = evaluateWfpServiceStatus({
    wfpRulesActive: false,
    requiresElevation: false,
    tokenElevated: true,
    bfeServiceRunning: true
  });
  assert.equal(noRules.active, false);
  assert.equal(noRules.networkIsolationMode, "proxy-env");

  // 2. normalizeWfpAppContainerEval 与 resolveNetworkIsolationMetadata
  const normActive = normalizeWfpAppContainerEval({
    wfpRulesActive: true,
    requiresElevation: false,
    tokenElevated: true,
    bfeServiceRunning: true,
    wfpApiAvailable: true,
    alePackageIdSupported: true,
    appContainerSupported: true
  });
  assert.equal(normActive.supported, true);
  assert.equal(normActive.mode, "kernel-wfp");
  assert.equal(normActive.networkEnforcedByKernel, true);

  const metaActive = resolveNetworkIsolationMetadata({
    spec: allowSpec,
    backend: "windows-appcontainer",
    proxyPort: 45123,
    wfpEvaluation: normActive
  });
  assert.equal(metaActive.networkEnforcedByKernel, true);
  assert.equal(metaActive.networkIsolationMode, "kernel-wfp");

  const metaUnpriv = resolveNetworkIsolationMetadata({
    spec: allowSpec,
    backend: "windows-appcontainer",
    proxyPort: 45123,
    wfpEvaluation: unprivilegedClaim
  });
  assert.equal(metaUnpriv.networkEnforcedByKernel, false);
  assert.equal(metaUnpriv.networkIsolationMode, "proxy-env");

  // 3. probeKernelNetworkAllowlist + probeSandboxEnvironments 集成校验
  const nativeBinaryPath = "C:\\fake\\equaxis-native.exe";
  const probeElevated = await probeKernelNetworkAllowlist({
    platform: "win32",
    nativeBinaryPath,
    existsSyncImpl: () => true,
    spawnImpl: makeMockNativeSpawn({
      supported: true,
      kernelIsolated: true,
      appContainer: true,
      networkIsolation: true,
      engine: "windows-restricted-token",
      wfpAppContainerEval: {
        supported: true,
        prerequisitesMet: true,
        requiresElevation: false,
        tokenElevated: true,
        bfeServiceRunning: true,
        wfpApiAvailable: true,
        alePackageIdSupported: true,
        appContainerSupported: true,
        wfpRulesActive: true,
        conditionGuid: FWPM_CONDITION_ALE_PACKAGE_ID_GUID
      }
    })
  });
  assert.equal(probeElevated.supported, true);
  assert.equal(probeElevated.requiresElevation, false);
  assert.equal(probeElevated.mode, "kernel-wfp");
  assert.equal(probeElevated.networkIsolationMode, "kernel-wfp");
  assert.equal(probeElevated.networkEnforcedByKernel, true);

  const fullEnv = await probeSandboxEnvironments({
    platform: "win32",
    nativeBinaryPath,
    existsSyncImpl: () => true,
    wfpServiceStatus: activeStatus,
    spawnImpl: makeMockNativeSpawn({
      supported: true,
      kernelIsolated: true,
      appContainer: true,
      networkIsolation: true,
      engine: "windows-restricted-token",
      wfpAppContainerEval: {
        prerequisitesMet: true,
        bfeServiceRunning: true,
        wfpApiAvailable: true,
        alePackageIdSupported: true,
        appContainerSupported: true
      }
    })
  });
  assert.equal(fullEnv.byTier["os-sandbox"].networkIsolationMode, "kernel-wfp");
  assert.equal(fullEnv.byTier["os-sandbox"].networkEnforcedByKernel, true);

  // 4. execInWindowsNativeSandbox：提权激活切换为 kernel-wfp，非提权仍强制 proxy-env
  const execElevated = await execInWindowsNativeSandbox(allowSpec, "cmd.exe", ["/C", "echo ok"], {
    binaryPath: nativeBinaryPath,
    env: { HTTP_PROXY: "http://127.0.0.1:45123" },
    spawnImpl: makeMockNativeSpawn(null, (req) => ({
      runId: req.params.runId,
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      engine: "windows-appcontainer",
      kernelIsolated: true,
      wfpRulesActive: true,
      requiresElevation: false,
      tokenElevated: true,
      networkEnforcedByKernel: true,
      aclCleaned: true
    }))
  });
  assert.equal(execElevated.networkEnforcedByKernel, true);
  assert.equal(execElevated.networkIsolationMode, "kernel-wfp");

  const execNonElevatedSpoof = await execInWindowsNativeSandbox(allowSpec, "cmd.exe", ["/C", "echo ok"], {
    binaryPath: nativeBinaryPath,
    env: { HTTP_PROXY: "http://127.0.0.1:45123" },
    spawnImpl: makeMockNativeSpawn(null, (req) => ({
      runId: req.params.runId,
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      engine: "windows-appcontainer",
      kernelIsolated: true,
      wfpRulesActive: true,
      requiresElevation: true,
      tokenElevated: false,
      networkEnforcedByKernel: true,
      aclCleaned: true
    }))
  });
  assert.equal(execNonElevatedSpoof.networkEnforcedByKernel, false);
  assert.equal(execNonElevatedSpoof.networkIsolationMode, "proxy-env");
});

test("expandProtectedPathsForWindows 跳过符号链接/junction 且保留普通受保护文件", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eq-win-prot-"));
  const realEnv = path.join(tmp, "real.env");
  const symlinkEnv = path.join(tmp, ".env");
  const regularKey = path.join(tmp, "app.key");
  fs.writeFileSync(realEnv, "SECRET=1\n", "utf8");
  fs.writeFileSync(regularKey, "KEY=2\n", "utf8");
  let linkCreated = false;
  try {
    fs.symlinkSync(realEnv, symlinkEnv, "file");
    linkCreated = true;
  } catch {
    // 若无文件 symlink 权限则尝试目录 junction
  }
  const juncDir = path.join(tmp, "secret-dir");
  const juncPath = path.join(tmp, ".git");
  fs.mkdirSync(juncDir, { recursive: true });
  let juncCreated = false;
  if (process.platform === "win32") {
    try {
      fs.symlinkSync(juncDir, juncPath, "junction");
      juncCreated = true;
    } catch {
      // ignore
    }
  }
  try {
    const out = expandProtectedPathsForWindows({
      cwd: tmp,
      projectRoot: tmp,
      writablePaths: [tmp],
      protectedPaths: [".env", ".git", "*.key"]
    });
    assert.ok(out.includes(path.resolve(regularKey)), "普通受保护文件应保留");
    if (linkCreated) {
      assert.equal(out.includes(path.resolve(symlinkEnv)), false, "symlink .env 必须跳过");
    }
    if (juncCreated) {
      assert.equal(out.includes(path.resolve(juncPath)), false, "junction .git 必须跳过");
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
