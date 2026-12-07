import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  applyPiVersionBumpToManifest,
  compareSemver,
  expandPiRangeForVersion,
  fetchLatestAlignedPiVersion,
  parseBumpPiArgs,
  runBumpPi,
  updatePiVersionInMarkdownContent
} from "../scripts/bump-pi.mjs";
import { validateExtensionManifest } from "../src/extension-compat.mjs";

function makeTempRepo(t, { version = "1.8.0", piRange = ">=1.3.0 <2.0.0", eol = "\n" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-bump-pi-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }));

  const pkg = {
    name: "equaxis-fixture",
    version: "1.0.0",
    dependencies: {
      "@earendil-works/pi-coding-agent": version,
      acorn: "^8.17.0"
    },
    devDependencies: {
      "@earendil-works/pi-ai": version,
      "@earendil-works/pi-tui": version
    }
  };
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify(pkg, null, 2).replace(/\n/g, eol) + eol,
    "utf8"
  );

  fs.mkdirSync(path.join(dir, ".pi", "extensions"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".pi", "extensions", "contracts.json"),
    JSON.stringify({ schemaVersion: 1, piRange }, null, 2) + "\n",
    "utf8"
  );

  writeAlignedLockfile(dir, version);
  return dir;
}

function writeAlignedLockfile(dir, version) {
  const lock = {
    name: "equaxis-fixture",
    lockfileVersion: 3,
    packages: {
      "": {
        dependencies: { "@earendil-works/pi-coding-agent": version },
        devDependencies: {
          "@earendil-works/pi-ai": version,
          "@earendil-works/pi-tui": version
        }
      },
      "node_modules/@earendil-works/pi-coding-agent": { version },
      "node_modules/@earendil-works/pi-ai": { version },
      "node_modules/@earendil-works/pi-tui": { version }
    }
  };
  fs.writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify(lock, null, 2) + "\n", "utf8");
}

function createMockRegistryFetch(routes) {
  return async (url) => {
    if (Object.hasOwn(routes, url)) {
      const entry = routes[url];
      if (entry instanceof Error) throw entry;
      const status = entry.status ?? 200;
      return {
        ok: status >= 200 && status < 300,
        status,
        statusText: status === 200 ? "OK" : "Error",
        async json() {
          return entry.body ?? entry;
        }
      };
    }
    return {
      ok: false,
      status: 404,
      statusText: "Not Found",
      async json() {
        return { error: "not found" };
      }
    };
  };
}

test("parseBumpPiArgs 支持位置参数、等号选项与布尔标志并拦截缺失参数", () => {
  const parsed = parseBumpPiArgs([
    "--to",
    "1.9.0",
    "--check",
    "--dry-run",
    "--no-install",
    "--verify",
    "--allow-out-of-range",
    "--json",
    "--root=./custom-dir",
    "--registry=https://npm.example.com/"
  ]);
  assert.equal(parsed.targetVersion, "1.9.0");
  assert.equal(parsed.check, true);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.noInstall, true);
  assert.equal(parsed.verify, true);
  assert.equal(parsed.allowOutOfRange, true);
  assert.equal(parsed.json, true);
  assert.equal(parsed.projectRoot, path.resolve("./custom-dir"));
  assert.equal(parsed.registryUrl, "https://npm.example.com/");

  const positional = parseBumpPiArgs(["1.8.0"]);
  assert.equal(positional.targetVersion, "1.8.0");

  assert.throws(() => parseBumpPiArgs(["--to"]), /Missing value/);
  assert.throws(() => parseBumpPiArgs(["--root", "--json"]), /Missing value/);
  assert.throws(() => parseBumpPiArgs(["--unknown-flag"]), /Unknown argument/);
  assert.throws(() => parseBumpPiArgs(["1.8.0", "1.9.0"]), /Unexpected positional/);
});

test("compareSemver 正确比较主次补丁号与预发布版本顺序", () => {
  assert.equal(compareSemver("1.8.0", "1.8.0"), 0);
  assert.ok(compareSemver("1.8.0", "1.3.0") > 0);
  assert.ok(compareSemver("1.10.0", "1.9.2") > 0);
  assert.ok(compareSemver("2.0.0", "1.99.99") > 0);
  assert.ok(compareSemver("1.8.0", "1.8.0-rc.1") > 0);
  assert.ok(compareSemver("1.8.0-rc.2", "1.8.0-rc.10") < 0);
});

test("fetchLatestAlignedPiVersion 校验三包同步存在并拒绝半发布缺失版本", async () => {
  const base = "https://registry.test";
  const okFetch = createMockRegistryFetch({
    [`${base}/%40earendil-works%2Fpi-coding-agent/latest`]: { version: "1.9.0" },
    [`${base}/%40earendil-works%2Fpi-coding-agent/1.9.0`]: { version: "1.9.0" },
    [`${base}/%40earendil-works%2Fpi-ai/1.9.0`]: { version: "1.9.0" },
    [`${base}/%40earendil-works%2Fpi-tui/1.9.0`]: { version: "1.9.0" }
  });
  assert.equal(await fetchLatestAlignedPiVersion({ registryUrl: base, fetchImpl: okFetch }), "1.9.0");

  const partialFetch = createMockRegistryFetch({
    [`${base}/%40earendil-works%2Fpi-coding-agent/latest`]: { version: "1.9.1" },
    [`${base}/%40earendil-works%2Fpi-coding-agent/1.9.1`]: { version: "1.9.1" },
    [`${base}/%40earendil-works%2Fpi-ai/1.9.1`]: { version: "1.9.1" }
    // 缺少 pi-tui@1.9.1
  });
  await assert.rejects(
    () => fetchLatestAlignedPiVersion({ registryUrl: base, fetchImpl: partialFetch }),
    /404/
  );
});

test("applyPiVersionBumpToManifest 原子更新三包精确版本、保留换行风格并强制校验 piRange", (t) => {
  const dir = makeTempRepo(t, { version: "1.3.0", piRange: ">=1.3.0 <2.0.0", eol: "\r\n" });

  // dryRun 不落盘
  const dry = applyPiVersionBumpToManifest(dir, "1.8.0", { dryRun: true });
  assert.equal(dry.changed, true);
  assert.equal(dry.updatedPackages.length, 3);
  const unchangedPkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  assert.equal(unchangedPkg.dependencies["@earendil-works/pi-coding-agent"], "1.3.0");

  // 超出 contracts.json piRange 时拦截，传 allowOutOfRange 放行
  assert.throws(() => applyPiVersionBumpToManifest(dir, "2.0.0"), /piRange/);
  const applied = applyPiVersionBumpToManifest(dir, "1.8.0");
  assert.equal(applied.changed, true);
  const rawAfter = fs.readFileSync(path.join(dir, "package.json"), "utf8");
  assert.equal(rawAfter.includes("\r\n"), true);
  const updatedPkg = JSON.parse(rawAfter);
  assert.equal(updatedPkg.dependencies["@earendil-works/pi-coding-agent"], "1.8.0");
  assert.equal(updatedPkg.devDependencies["@earendil-works/pi-ai"], "1.8.0");
  assert.equal(updatedPkg.devDependencies["@earendil-works/pi-tui"], "1.8.0");

  const forced = applyPiVersionBumpToManifest(dir, "2.0.0", { dryRun: true, allowOutOfRange: true });
  assert.equal(forced.changed, true);
  assert.equal(forced.targetVersion, "2.0.0");
});

test("runBumpPi 覆盖 check、dry-run、已是最新跳过、no-install 与 mock 安装严格锁文件校验", async (t) => {
  const base = "https://registry.test";
  const dir = makeTempRepo(t, { version: "1.3.0" });
  const fetch180 = createMockRegistryFetch({
    [`${base}/%40earendil-works%2Fpi-coding-agent/latest`]: { version: "1.8.0" },
    [`${base}/%40earendil-works%2Fpi-coding-agent/1.8.0`]: { version: "1.8.0" },
    [`${base}/%40earendil-works%2Fpi-ai/1.8.0`]: { version: "1.8.0" },
    [`${base}/%40earendil-works%2Fpi-tui/1.8.0`]: { version: "1.8.0" },
    [`${base}/%40earendil-works%2Fpi-coding-agent/1.3.0`]: { version: "1.3.0" },
    [`${base}/%40earendil-works%2Fpi-ai/1.3.0`]: { version: "1.3.0" },
    [`${base}/%40earendil-works%2Fpi-tui/1.3.0`]: { version: "1.3.0" }
  });

  // --check 不改盘
  const checkRes = await runBumpPi({ projectRoot: dir, registryUrl: base, fetchImpl: fetch180, check: true });
  assert.equal(checkRes.hasUpdate, true);
  assert.equal(checkRes.changed, false);
  assert.equal(checkRes.targetVersion, "1.8.0");

  // --dry-run 不改盘
  const dryRes = await runBumpPi({ projectRoot: dir, registryUrl: base, fetchImpl: fetch180, dryRun: true });
  assert.equal(dryRes.hasUpdate, true);
  assert.equal(dryRes.changed, true);
  assert.equal(dryRes.installed, false);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).dependencies["@earendil-works/pi-coding-agent"],
    "1.3.0"
  );

  // 正常 bump 触发 installImpl + strict lockfile 校验 + verifyImpl
  let installCalls = 0;
  let verifyCalls = 0;
  const bumpRes = await runBumpPi({
    projectRoot: dir,
    registryUrl: base,
    fetchImpl: fetch180,
    verify: true,
    installImpl: (root) => {
      installCalls += 1;
      writeAlignedLockfile(root, "1.8.0");
    },
    verifyImpl: () => {
      verifyCalls += 1;
    }
  });
  assert.equal(bumpRes.changed, true);
  assert.equal(bumpRes.installed, true);
  assert.equal(bumpRes.verified, true);
  assert.equal(installCalls, 1);
  assert.equal(verifyCalls, 1);

  // 再次 check 已是最新，跳过更新
  const upToDateRes = await runBumpPi({ projectRoot: dir, registryUrl: base, fetchImpl: fetch180 });
  assert.equal(upToDateRes.hasUpdate, false);
  assert.equal(upToDateRes.changed, false);

  // --no-install 仅改写 package.json（降级回 1.3.0）并跳过 npm install 与 strict lockfile 校验
  const noInstallRes = await runBumpPi({
    projectRoot: dir,
    registryUrl: base,
    fetchImpl: fetch180,
    targetVersion: "1.3.0",
    noInstall: true
  });
  assert.equal(noInstallRes.hasUpdate, true);
  assert.equal(noInstallRes.installed, false);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).dependencies["@earendil-works/pi-coding-agent"],
    "1.3.0"
  );
});

test("bump-pi 同步更新 README.md、README.zh-CN.md 与 docs/ 中的 Pi 版本且不误伤 Equaxis/Node/Electron 版本", (t) => {
  const dir = makeTempRepo(t, { version: "1.8.0", piRange: ">=0.83.0 <0.84.0 || >=1.3.0 <2.0.0", eol: "\n" });
  const repoRoot = path.resolve(import.meta.dirname, "..");

  // 复制真实仓库文档到隔离临时目录，核验所有真实文档语句均可平滑升级
  fs.copyFileSync(path.join(repoRoot, "README.md"), path.join(dir, "README.md"));
  fs.copyFileSync(path.join(repoRoot, "README.zh-CN.md"), path.join(dir, "README.zh-CN.md"));
  fs.cpSync(path.join(repoRoot, "docs"), path.join(dir, "docs"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "docs", "LEGACY_PI.md"),
    [
      "**版本对齐**：Equaxis `1.9.0` · Pi 内核 `1.7.2` · Node.js `>= 22.19.0` · Electron `^45.6.1`",
      "兼容范围 `piRange: \">=0.83.0 <0.84.0 || >=1.3.0 <2.0.0\"`",
      ""
    ].join("\n"),
    "utf8"
  );

  // dryRun 只报告不改盘
  const dry = applyPiVersionBumpToManifest(dir, "1.9.0", { dryRun: true });
  assert.equal(dry.changed, true);
  assert.ok(dry.updatedFiles.includes("README.md"));
  assert.ok(dry.updatedFiles.includes("README.zh-CN.md"));
  assert.ok(dry.updatedFiles.includes("docs/ARCHITECTURE.md"));
  assert.ok(dry.updatedFiles.includes("docs/LEGACY_PI.md"));
  assert.match(fs.readFileSync(path.join(dir, "README.md"), "utf8"), /pi%20kernel-1\.8\.0-0EA5E9/);

  // 实际落盘
  const applied = applyPiVersionBumpToManifest(dir, "1.9.0");
  assert.equal(applied.changed, true);
  assert.equal(applied.updatedContracts, 0);

  const readmeEn = fs.readFileSync(path.join(dir, "README.md"), "utf8");
  const readmeZh = fs.readFileSync(path.join(dir, "README.zh-CN.md"), "utf8");
  assert.match(readmeEn, /pi%20kernel-1\.9\.0-0EA5E9/);
  assert.match(readmeEn, /<code>@earendil-works\/pi-coding-agent<\/code> <code>1\.9\.0<\/code>/);
  assert.match(readmeEn, /Baseline upstream Pi `1\.9\.0`/);
  assert.match(readmeEn, /strict Pi `1\.9\.0` lockfile check/);
  assert.match(readmeEn, /Equaxis v1\.5\.0/);

  assert.match(readmeZh, /pi%20kernel-1\.9\.0-0EA5E9/);
  assert.match(readmeZh, /<code>@earendil-works\/pi-coding-agent<\/code> <code>1\.9\.0<\/code>/);
  assert.match(readmeZh, /上游 Pi `1\.9\.0` 纯净基线/);
  assert.match(readmeZh, /Pi `1\.9\.0` `--strict-lockfile`/);

  const archDoc = fs.readFileSync(path.join(dir, "docs", "ARCHITECTURE.md"), "utf8");
  assert.match(archDoc, /Equaxis `1\.5\.0` · Pi 内核 `@earendil-works\/pi-coding-agent` \/ `@earendil-works\/pi-ai` \/ `@earendil-works\/pi-tui` `1\.9\.0`/);
  assert.match(archDoc, /\| Pi 1\.9\.0 核心内核/);
  assert.doesNotMatch(archDoc, /Pi `1\.8\.0`/);

  const relDoc = fs.readFileSync(path.join(dir, "docs", "RELEASE_ENGINEERING.md"), "utf8");
  assert.match(relDoc, /严格锁定一致（当前 `1\.9\.0`）/);

  const legacyDoc = fs.readFileSync(path.join(dir, "docs", "LEGACY_PI.md"), "utf8");
  assert.equal(
    legacyDoc.includes("Equaxis `1.9.0` · Pi 内核 `1.9.0` · Node.js `>= 22.19.0` · Electron `^45.6.1`"),
    true
  );

  // 同版本号不误伤无 Pi 上下文的版本号
  const preserved = updatePiVersionInMarkdownContent(
    "Equaxis `1.8.0` and Node `1.8.0` vs Pi `1.8.0`\r\n",
    "1.9.0"
  );
  assert.equal(preserved, "Equaxis `1.8.0` and Node `1.8.0` vs Pi `1.9.0`\r\n");
});

test("bump-pi 在 allowOutOfRange 时同步扩展 .pi/extensions/contracts.json 与 docs 的 piRange", (t) => {
  assert.equal(
    expandPiRangeForVersion(">=0.83.0 <0.84.0 || >=1.3.0 <2.0.0", "2.0.0"),
    ">=0.83.0 <0.84.0 || >=1.3.0 <3.0.0"
  );
  assert.equal(expandPiRangeForVersion("^1.8.0", "2.0.0"), "^1.8.0 || >=2.0.0 <3.0.0");

  const dir = makeTempRepo(t, { version: "1.8.0", piRange: ">=0.83.0 <0.84.0 || >=1.3.0 <2.0.0", eol: "\n" });
  fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".pi", "extensions", "provider.ts"), "export default () => {};\n", "utf8");
  fs.writeFileSync(
    path.join(dir, ".pi", "extensions", "contracts.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        manifestVersion: 1,
        piRange: ">=0.83.0 <0.84.0 || >=1.3.0 <2.0.0",
        extensions: [
          {
            id: "provider",
            entry: "provider.ts",
            contractVersion: 1,
            piRange: ">=0.83.0 <0.84.0 || >=1.3.0 <2.0.0",
            failureMode: "fatal",
            requires: [],
            provides: ["provider:demo"]
          }
        ]
      },
      null,
      2
    ) + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(dir, "docs", "EXTENSION_PACKAGING.md"),
    "兼容范围 `piRange: \">=0.83.0 <0.84.0 || >=1.3.0 <2.0.0\"`\n",
    "utf8"
  );

  assert.throws(() => applyPiVersionBumpToManifest(dir, "2.0.0"), /piRange/);

  const applied = applyPiVersionBumpToManifest(dir, "2.0.0", { allowOutOfRange: true });
  assert.equal(applied.changed, true);
  assert.equal(applied.updatedContracts, 2);
  assert.ok(applied.updatedFiles.includes(".pi/extensions/contracts.json"));
  assert.ok(applied.updatedFiles.includes("docs/EXTENSION_PACKAGING.md"));

  const updatedContracts = JSON.parse(
    fs.readFileSync(path.join(dir, ".pi", "extensions", "contracts.json"), "utf8")
  );
  assert.equal(updatedContracts.piRange, ">=0.83.0 <0.84.0 || >=1.3.0 <3.0.0");
  assert.equal(updatedContracts.extensions[0].piRange, ">=0.83.0 <0.84.0 || >=1.3.0 <3.0.0");

  const validation = validateExtensionManifest(updatedContracts, { projectRoot: dir, piVersion: "2.0.0" });
  assert.equal(validation.ok, true, validation.errors.map((e) => e.message).join("; "));

  const updatedDoc = fs.readFileSync(path.join(dir, "docs", "EXTENSION_PACKAGING.md"), "utf8");
  assert.match(updatedDoc, /piRange: ">=0\.83\.0 <0\.84\.0 \|\| >=1\.3\.0 <3\.0\.0"/);
});
