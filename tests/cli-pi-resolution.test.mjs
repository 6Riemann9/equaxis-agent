import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { resolveWindowsCmdInvocation, spawnSyncManaged } from "#sandbox/spawn-managed";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const realPiBaseDir = path.join(repoRoot, "node_modules", "@earendil-works");

let sharedWorkDir;
let packedTarballPath;

function makeTempDir(parent, prefix) {
  return fs.mkdtempSync(path.join(parent, prefix));
}

function linkDir(target, linkPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

function createTarGz(files) {
  const blocks = [];
  for (const [relPath, rawContent] of Object.entries(files)) {
    const data = Buffer.isBuffer(rawContent) ? rawContent : Buffer.from(rawContent, "utf8");
    const header = Buffer.alloc(512, 0);
    const name = relPath.replace(/\\/g, "/");
    header.write(name, 0, Math.min(Buffer.byteLength(name), 100), "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write("14000000000\0", 136, 12, "ascii");
    header.write("        ", 148, 8, "ascii");
    header.write("0", 156, 1, "ascii");
    header.write("ustar", 257, 5, "ascii");
    header.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i];
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

function runNpm(args, cwd, env = process.env) {
  if (process.platform === "win32") {
    const inv = resolveWindowsCmdInvocation("npm.cmd", args, {
      env,
      platform: "win32",
      nodeExecPath: process.execPath
    });
    if (inv.kind === "node-cli") {
      return spawnSync(inv.command, inv.args, {
        cwd,
        env: { ...env, ...inv.env },
        encoding: "utf8",
        windowsHide: true
      });
    }
  }
  return spawnSyncManaged("npm", args, {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true
  });
}

function runNpmAsync(args, cwd, env = process.env) {
  return new Promise((resolve, reject) => {
    let cmd = "npm";
    let finalArgs = args;
    let finalEnv = env;
    if (process.platform === "win32") {
      const inv = resolveWindowsCmdInvocation("npm.cmd", args, {
        env,
        platform: "win32",
        nodeExecPath: process.execPath
      });
      if (inv.kind === "node-cli") {
        cmd = inv.command;
        finalArgs = inv.args;
        finalEnv = { ...env, ...inv.env };
      } else {
        cmd = "npm.cmd";
      }
    }
    const child = spawn(cmd, finalArgs, {
      cwd,
      env: finalEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function extractTarballToPackageDir(tgzPath, targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  const res = spawnSync("tar", ["-xzf", tgzPath, "-C", targetDir, "--strip-components=1"], {
    encoding: "utf8",
    windowsHide: true
  });
  assert.equal(res.status, 0, `tar extract failed: ${res.stderr}`);
}

function installEquaxisTarballLayout(baseDir, layoutMode = "hoisted") {
  const projDir = makeTempDir(baseDir, `proj-${layoutMode}-`);
  fs.writeFileSync(
    path.join(projDir, "package.json"),
    JSON.stringify({ name: `sample-${layoutMode}`, version: "1.0.0", private: true }, null, 2),
    "utf8"
  );
  const pkgInstallDir = path.join(projDir, "node_modules", "equaxis-agent");
  extractTarballToPackageDir(packedTarballPath, pkgInstallDir);
  // Link runtime-only deps if extensions/TUI inspect them; Pi placement varies by layout.
  for (const dep of ["acorn", "effect", "firecrawl", "typebox"]) {
    const src = path.join(repoRoot, "node_modules", dep);
    if (fs.existsSync(src)) {
      linkDir(src, path.join(projDir, "node_modules", dep));
    }
  }
  const homeDir = makeTempDir(baseDir, `home-${layoutMode}-`);
  return { projDir, pkgInstallDir, homeDir };
}

function writeFakePiPackage(scopeDir, name, version, { withCli = true, deps = null } = {}) {
  const pkgDir = path.join(scopeDir, name);
  fs.mkdirSync(path.join(pkgDir, "dist"), { recursive: true });
  const pkgJson = {
    name: `@earendil-works/${name}`,
    version,
    type: "module",
    main: "./dist/index.js",
    ...(deps ? { dependencies: deps } : {})
  };
  fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify(pkgJson, null, 2), "utf8");
  fs.writeFileSync(path.join(pkgDir, "dist", "index.js"), "export const version = " + JSON.stringify(version) + ";\n", "utf8");
  if (withCli) {
    fs.writeFileSync(
      path.join(pkgDir, "dist", "cli.js"),
      "console.log(JSON.stringify({ mockPi: true, version: " + JSON.stringify(version) + ", argv: process.argv.slice(2) }));\n",
      "utf8"
    );
  }
  return pkgDir;
}

function linkRealPiPackages(scopeDir) {
  for (const pkg of ["pi-coding-agent", "pi-ai", "pi-tui"]) {
    linkDir(path.join(realPiBaseDir, pkg), path.join(scopeDir, pkg));
  }
}

function buildIsolatedEnv(homeDir, extra = {}) {
  const clean = { ...process.env };
  delete clean.PI_CODING_AGENT_DIR;
  delete clean.EQUAXIS_AGENT_DIR;
  delete clean.EQUAXIS_PI_ENTRY;
  delete clean.EQUAXIS_PROFILE;
  return {
    ...clean,
    HOME: homeDir,
    USERPROFILE: homeDir,
    EQUAXIS_HOME: homeDir,
    NO_COLOR: "1",
    ...extra
  };
}

function runInstalledCli(pkgInstallDir, args, { cwd, env }) {
  const entry = path.join(pkgInstallDir, "scripts", "equaxis.mjs");
  return spawnSync(process.execPath, [entry, ...args], {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true
  });
}

async function importFromInstalled(pkgInstallDir, relPath) {
  const abs = path.join(pkgInstallDir, relPath);
  const url = pathToFileURL(abs);
  url.searchParams.set("t", `${Date.now()}-${Math.random()}`);
  return await import(url.href);
}

async function startOfflineNpmRegistry(equaxisTgzPath) {
  const equaxisBuf = fs.readFileSync(equaxisTgzPath);
  const equaxisPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const tarballs = new Map();
  const manifests = new Map();

  const registerPkg = (name, versionsMap) => {
    const doc = { name, "dist-tags": {}, versions: {} };
    let latest = null;
    for (const [ver, meta] of Object.entries(versionsMap)) {
      const tarballKey = `${name}-${ver}.tgz`;
      const buf = meta.tarballBuffer ?? createTarGz(meta.files);
      const shasum = crypto.createHash("sha1").update(buf).digest("hex");
      tarballs.set(`/${tarballKey}`, buf);
      doc.versions[ver] = {
        name,
        version: ver,
        ...(meta.dependencies ? { dependencies: meta.dependencies } : {}),
        ...(meta.bin ? { bin: meta.bin } : {}),
        dist: { shasum, tarball: "" }
      };
      latest = ver;
    }
    doc["dist-tags"].latest = latest;
    manifests.set(name, doc);
  };

  registerPkg("equaxis-agent", {
    [equaxisPkg.version]: {
      dependencies: equaxisPkg.dependencies,
      bin: equaxisPkg.bin,
      tarballBuffer: equaxisBuf
    }
  });
  registerPkg("@earendil-works/pi-coding-agent", {
    "1.8.0": {
      dependencies: { "@earendil-works/pi-ai": "1.8.0", "@earendil-works/pi-tui": "1.8.0" },
      bin: { pi: "dist/cli.js" },
      files: {
        "package/package.json": JSON.stringify({
          name: "@earendil-works/pi-coding-agent",
          version: "1.8.0",
          type: "module",
          main: "./dist/index.js",
          bin: { pi: "dist/cli.js" },
          dependencies: { "@earendil-works/pi-ai": "1.8.0", "@earendil-works/pi-tui": "1.8.0" }
        }),
        "package/dist/index.js": "export const version = '1.8.0';\n",
        "package/dist/cli.js": "console.log(JSON.stringify({ ok: true, pi: '1.8.0', argv: process.argv.slice(2) }));\n"
      }
    },
    "1.3.0": {
      dependencies: { "@earendil-works/pi-ai": "1.3.0", "@earendil-works/pi-tui": "1.3.0" },
      bin: { pi: "dist/cli.js" },
      files: {
        "package/package.json": JSON.stringify({
          name: "@earendil-works/pi-coding-agent",
          version: "1.3.0",
          type: "module",
          main: "./dist/index.js",
          bin: { pi: "dist/cli.js" },
          dependencies: { "@earendil-works/pi-ai": "1.3.0", "@earendil-works/pi-tui": "1.3.0" }
        }),
        "package/dist/index.js": "export const version = '1.3.0';\n",
        "package/dist/cli.js": "console.log(JSON.stringify({ ok: true, pi: '1.3.0', argv: process.argv.slice(2) }));\n"
      }
    }
  });
  for (const subPkg of ["@earendil-works/pi-ai", "@earendil-works/pi-tui"]) {
    registerPkg(subPkg, {
      "1.8.0": {
        files: {
          "package/package.json": JSON.stringify({ name: subPkg, version: "1.8.0", type: "module", main: "./dist/index.js" }),
          "package/dist/index.js": "export const version = '1.8.0';\n"
        }
      },
      "1.3.0": {
        files: {
          "package/package.json": JSON.stringify({ name: subPkg, version: "1.3.0", type: "module", main: "./dist/index.js" }),
          "package/dist/index.js": "export const version = '1.3.0';\n"
        }
      }
    });
  }
  for (const depName of ["acorn", "effect", "firecrawl", "typebox"]) {
    const exactVer = depName === "acorn" ? "8.17.0" : depName === "effect" ? "3.22.6" : depName === "firecrawl" ? "4.58.0" : "1.1.38";
    registerPkg(depName, {
      [exactVer]: {
        files: {
          "package/package.json": JSON.stringify({ name: depName, version: exactVer, type: "module", main: "./index.js" }),
          "package/index.js": "export {};\n"
        }
      }
    });
  }

  const server = http.createServer((req, res) => {
    const rawPath = (req.url || "/").split("?")[0];
    if (tarballs.has(rawPath)) {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(tarballs.get(rawPath));
      return;
    }
    const decoded = decodeURIComponent(rawPath.replace(/^\//, ""));
    const doc = manifests.get(decoded);
    if (!doc) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const clone = structuredClone(doc);
    for (const [ver, meta] of Object.entries(clone.versions)) {
      meta.dist.tarball = `${baseUrl}/${doc.name}-${ver}.tgz`;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(clone));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    registryUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

test.before(() => {
  sharedWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-243-07-"));
  const packDest = makeTempDir(sharedWorkDir, "pack-");
  const packRes = runNpm(["pack", "--pack-destination", packDest, "--json"], repoRoot);
  assert.equal(packRes.status, 0, `npm pack failed: ${packRes.stderr || packRes.stdout}`);
  const parsed = JSON.parse(packRes.stdout);
  const entry = Array.isArray(parsed)
    ? parsed[0]
    : typeof parsed?.filename === "string"
      ? parsed
      : Object.values(parsed ?? {}).find((v) => v && typeof v === "object" && typeof v.filename === "string");
  const filename = entry?.filename;
  assert.ok(filename, `unexpected npm pack output: ${packRes.stdout}`);
  packedTarballPath = path.join(packDest, filename);
  assert.equal(fs.existsSync(packedTarballPath), true);
});

test.after(() => {
  if (sharedWorkDir && fs.existsSync(sharedWorkDir)) {
    fs.rmSync(sharedWorkDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 });
  }
});

test("#243-07 Layout 1 (hoisted): flat project-local install resolves Pi 1.8.0 across version probe, preflight, doctor, catalog, subagents and runtime launcher", async () => {
  const { projDir, pkgInstallDir, homeDir } = installEquaxisTarballLayout(sharedWorkDir, "hoisted-real");
  linkRealPiPackages(path.join(projDir, "node_modules", "@earendil-works"));
  assert.equal(
    fs.existsSync(path.join(pkgInstallDir, "node_modules", "@earendil-works", "pi-coding-agent")),
    false,
    "hoisted layout must not have Pi nested inside equaxis-agent/node_modules"
  );

  const env = buildIsolatedEnv(homeDir);
  const outsideCwd = makeTempDir(sharedWorkDir, "outside-cwd-");

  // 1. Version probe (--version --json) from project root AND external directory
  for (const runCwd of [projDir, outsideCwd]) {
    const verRes = runInstalledCli(pkgInstallDir, ["--version", "--json"], { cwd: runCwd, env });
    assert.equal(verRes.status, 0, verRes.stderr);
    const verJson = JSON.parse(verRes.stdout);
    assert.equal(verJson.name, "equaxis");
    assert.equal(verJson.version, "1.5.0");
    assert.equal(verJson.runtimeVersion, "1.8.0");
  }

  // 2. Startup preflight (imported directly from installed package)
  const { runStartupPreflight } = await importFromInstalled(pkgInstallDir, "src/startup-preflight.mjs");
  const preflight = runStartupPreflight({ projectRoot: pkgInstallDir, cwd: projDir, env });
  assert.equal(preflight.ok, true, JSON.stringify(preflight.checks));
  const pfContracts = preflight.checks.find((c) => c.id === "extension-contracts");
  const pfDep = preflight.checks.find((c) => c.id === "pi-dependency");
  assert.equal(pfContracts?.ok, true);
  assert.match(pfContracts?.detail ?? "", /Runtime 1\.8\.0/);
  assert.equal(pfDep?.ok, true);
  assert.equal(pfDep?.warning, undefined);
  assert.equal(pfDep?.detail, "installed (1.8.0)");

  // 3. Doctor (CLI subprocess)
  const docRes = runInstalledCli(pkgInstallDir, ["doctor", "--json"], { cwd: projDir, env });
  assert.equal(docRes.status, 0, `doctor failed: ${docRes.stdout}\n${docRes.stderr}`);
  const docJson = JSON.parse(docRes.stdout);
  assert.equal(docJson.ok, true);
  const docContracts = docJson.checks.find((c) => c.id === "extension-contracts");
  const docDep = docJson.checks.find((c) => c.id === "pi-dependency");
  assert.equal(docContracts?.ok, true);
  assert.match(docContracts?.detail ?? "", /Runtime 1\.8\.0/);
  assert.equal(docDep?.ok, true);
  assert.equal(docDep?.detail, "installed (1.8.0)");

  // 4. Unified resolver, setup idempotency, subagent extension, project .equaxis/equaxis.json & runtime launcher
  const { inspectPiInstallation, resolvePiEntry } = await importFromInstalled(pkgInstallDir, "src/extension-compat.mjs");
  const expectedCliPath = path.join(projDir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
  assert.equal(resolvePiEntry({ runtimeRoot: pkgInstallDir, packageRoot: pkgInstallDir }), expectedCliPath);
  const inspected = inspectPiInstallation({ runtimeRoot: pkgInstallDir, packageRoot: pkgInstallDir });
  assert.equal(inspected.ok, true);
  assert.equal(inspected.packages["@earendil-works/pi-coding-agent"]?.version, "1.8.0");
  assert.equal(inspected.packages["@earendil-works/pi-ai"]?.version, "1.8.0");
  assert.equal(inspected.packages["@earendil-works/pi-tui"]?.version, "1.8.0");

  const { runSetup } = await importFromInstalled(pkgInstallDir, "scripts/setup.mjs");
  const rootNpmCalls = [];
  const setupRes = runSetup({
    projectRoot: pkgInstallDir,
    json: true,
    env,
    spawnSyncImpl: (cmd, args, opts) => {
      if (
        opts?.cwd &&
        path.resolve(opts.cwd) === path.resolve(pkgInstallDir) &&
        Array.isArray(args) &&
        args.includes("install")
      ) {
        rootNpmCalls.push([cmd, args]);
      }
      return { status: 0, stdout: "", stderr: "" };
    },
    stdout: () => {}
  });
  assert.equal(setupRes.ok, true, JSON.stringify(setupRes.steps));
  assert.equal(rootNpmCalls.length, 0, `unexpected npm install in hoisted root: ${JSON.stringify(rootNpmCalls)}`);
  assert.equal(setupRes.steps.find((s) => s.name === "npm install")?.detail, "already installed");
  assert.equal(setupRes.steps.find((s) => s.name === "Vendored extensions"), undefined);

  const { discoverAndLoadExtensions } = await import(
    pathToFileURL(path.join(projDir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js")).href
  );
  const loadedSubagent = await discoverAndLoadExtensions(
    [path.join(pkgInstallDir, ".pi", "extensions", "subagent-engine.ts")],
    projDir,
    path.join(homeDir, ".equaxis", "agent")
  );
  assert.deepEqual(loadedSubagent.errors, [], `subagent-engine load failed: ${JSON.stringify(loadedSubagent.errors)}`);
  assert.ok(loadedSubagent.extensions[0]?.tools?.has("subagent_spawn"));

  const launchRes = runInstalledCli(pkgInstallDir, ["--profile", "raw", "--pi-help"], { cwd: projDir, env });
  assert.equal(launchRes.status, 0, `real Pi launch failed: ${launchRes.stderr}`);
  assert.match(launchRes.stdout, /Usage:/i);

  const catalogRes = runInstalledCli(pkgInstallDir, ["model", "catalog", "--json"], { cwd: projDir, env });
  assert.equal(catalogRes.status, 0, catalogRes.stderr);
  const catalogJson = JSON.parse(catalogRes.stdout);
  assert.ok(Array.isArray(catalogJson) && catalogJson.some((p) => p.name === "anthropic"));

  // Project with its own .equaxis/equaxis.json (data-only workspace using hoisted package runtime)
  fs.mkdirSync(path.join(projDir, ".equaxis"), { recursive: true });
  fs.writeFileSync(path.join(projDir, ".equaxis", "equaxis.json"), JSON.stringify({ schemaVersion: 1, runtime: { profile: "minimal" } }), "utf8");
  const projVerJson = JSON.parse(runInstalledCli(pkgInstallDir, ["--version", "--json"], { cwd: projDir, env }).stdout);
  assert.equal(projVerJson.runtimeVersion, "1.8.0");
  const projDocJson = JSON.parse(runInstalledCli(pkgInstallDir, ["doctor", "--json"], { cwd: projDir, env }).stdout);
  assert.equal(projDocJson.ok, true);
  assert.equal(projDocJson.runtimeProfile, "minimal");
  assert.equal(projDocJson.checks.find((c) => c.id === "pi-dependency")?.detail, "installed (1.8.0)");

  // Optional devDependency check: when typescript is present, check-extension-commands resolves hoisted Pi
  linkDir(path.join(repoRoot, "node_modules", "typescript"), path.join(projDir, "node_modules", "typescript"));
  const { loadPiBuiltinRegistry } = await importFromInstalled(pkgInstallDir, "scripts/check-extension-commands.mjs");
  const builtinReg = await loadPiBuiltinRegistry({ repoRoot: pkgInstallDir });
  assert.ok(builtinReg.distDir.startsWith(path.join(projDir, "node_modules", "@earendil-works", "pi-coding-agent")));
  assert.ok(builtinReg.commands.has("model"));
});

test("#243-07 Layout 1b & 2b: real npm install --ignore-scripts against local loopback registry produces real hoisted and nested installs that both pass", async () => {
  const registry = await startOfflineNpmRegistry(packedTarballPath);
  try {
    const npmCache = makeTempDir(sharedWorkDir, "npm-cache-");

    // 1) Real npm install --ignore-scripts -> hoisted sibling node_modules/@earendil-works/pi-*
    const hoistedProj = makeTempDir(sharedWorkDir, "npm-hoisted-");
    fs.writeFileSync(
      path.join(hoistedProj, "package.json"),
      JSON.stringify({ name: "npm-hoisted-app", version: "1.0.0", private: true }, null, 2),
      "utf8"
    );
    const installHoisted = await runNpmAsync(
      [
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--fetch-timeout=5000",
        "--fetch-retries=0",
        "--cache",
        npmCache,
        "--registry",
        registry.registryUrl,
        "equaxis-agent"
      ],
      hoistedProj
    );
    assert.equal(installHoisted.status, 0, `npm install hoisted failed:\n${installHoisted.stdout}\n${installHoisted.stderr}`);

    const hoistedEquaxisRoot = path.join(hoistedProj, "node_modules", "equaxis-agent");
    assert.equal(fs.existsSync(path.join(hoistedProj, "node_modules", "@earendil-works", "pi-coding-agent", "package.json")), true);
    assert.equal(fs.existsSync(path.join(hoistedEquaxisRoot, "node_modules", "@earendil-works", "pi-coding-agent")), false);

    const homeHoisted = makeTempDir(sharedWorkDir, "npm-hoisted-home-");
    const envHoisted = buildIsolatedEnv(homeHoisted);
    const verHoisted = JSON.parse(
      execFileSync(process.execPath, [path.join(hoistedEquaxisRoot, "scripts", "equaxis.mjs"), "--version", "--json"], {
        cwd: hoistedProj,
        env: envHoisted,
        encoding: "utf8",
        windowsHide: true
      })
    );
    assert.equal(verHoisted.runtimeVersion, "1.8.0");

    const docHoisted = JSON.parse(
      execFileSync(process.execPath, [path.join(hoistedEquaxisRoot, "scripts", "equaxis.mjs"), "doctor", "--json"], {
        cwd: hoistedProj,
        env: envHoisted,
        encoding: "utf8",
        windowsHide: true
      })
    );
    assert.equal(docHoisted.ok, true);
    assert.equal(docHoisted.checks.find((c) => c.id === "pi-dependency")?.detail, "installed (1.8.0)");
    assert.match(docHoisted.checks.find((c) => c.id === "extension-contracts")?.detail ?? "", /Runtime 1\.8\.0/);

    const runHoisted = runInstalledCli(hoistedEquaxisRoot, ["--profile", "raw", "--pi-help"], { cwd: hoistedProj, env: envHoisted });
    assert.equal(runHoisted.status, 0, runHoisted.stderr);
    assert.equal(JSON.parse(runHoisted.stdout.trim()).pi, "1.8.0");

    // Verify node_modules/.bin/equaxis shim works directly on hoisted project install
    const binName = process.platform === "win32" ? "equaxis.cmd" : "equaxis";
    const binPath = path.join(hoistedProj, "node_modules", ".bin", binName);
    assert.equal(fs.existsSync(binPath), true, `expected ${binPath} bin shim`);
    const binVer = process.platform === "win32"
      ? (() => {
          const inv = resolveWindowsCmdInvocation(binPath, ["--version", "--json"], { env: envHoisted, platform: "win32", nodeExecPath: process.execPath });
          return inv.kind === "node-cli"
            ? spawnSync(inv.command, inv.args, { cwd: hoistedProj, env: { ...envHoisted, ...inv.env }, encoding: "utf8", windowsHide: true })
            : spawnSyncManaged(binPath, ["--version", "--json"], { cwd: hoistedProj, env: envHoisted, encoding: "utf8", windowsHide: true });
        })()
      : spawnSync(binPath, ["--version", "--json"], { cwd: hoistedProj, env: envHoisted, encoding: "utf8", windowsHide: true });
    assert.equal(binVer.status, 0, binVer.stderr);
    assert.equal(JSON.parse(binVer.stdout).runtimeVersion, "1.8.0");

    // 2) Real npm install --ignore-scripts with host @earendil-works/pi-coding-agent@1.3.0 -> nested 1.8.0 under equaxis-agent/node_modules
    const nestedProj = makeTempDir(sharedWorkDir, "npm-nested-");
    fs.writeFileSync(
      path.join(nestedProj, "package.json"),
      JSON.stringify({
        name: "npm-nested-app",
        version: "1.0.0",
        private: true,
        dependencies: { "@earendil-works/pi-coding-agent": "1.3.0" }
      }, null, 2),
      "utf8"
    );
    const installPre = await runNpmAsync(
      [
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--fetch-timeout=5000",
        "--fetch-retries=0",
        "--cache",
        npmCache,
        "--registry",
        registry.registryUrl
      ],
      nestedProj
    );
    assert.equal(installPre.status, 0, installPre.stderr);
    const installNested = await runNpmAsync(
      [
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--fetch-timeout=5000",
        "--fetch-retries=0",
        "--cache",
        npmCache,
        "--registry",
        registry.registryUrl,
        "equaxis-agent"
      ],
      nestedProj
    );
    assert.equal(installNested.status, 0, `npm install nested failed:\n${installNested.stdout}\n${installNested.stderr}`);

    const nestedEquaxisRoot = path.join(nestedProj, "node_modules", "equaxis-agent");
    assert.equal(fs.existsSync(path.join(nestedEquaxisRoot, "node_modules", "@earendil-works", "pi-coding-agent", "package.json")), true);

    const homeNested = makeTempDir(sharedWorkDir, "npm-nested-home-");
    const envNested = buildIsolatedEnv(homeNested);
    const verNested = JSON.parse(
      execFileSync(process.execPath, [path.join(nestedEquaxisRoot, "scripts", "equaxis.mjs"), "--version", "--json"], {
        cwd: nestedProj,
        env: envNested,
        encoding: "utf8",
        windowsHide: true
      })
    );
    assert.equal(verNested.runtimeVersion, "1.8.0", "nested 1.8.0 must beat host project top-level 1.3.0");

    const docNested = JSON.parse(
      execFileSync(process.execPath, [path.join(nestedEquaxisRoot, "scripts", "equaxis.mjs"), "doctor", "--json"], {
        cwd: nestedProj,
        env: envNested,
        encoding: "utf8",
        windowsHide: true
      })
    );
    assert.equal(docNested.ok, true);
    assert.equal(docNested.checks.find((c) => c.id === "pi-dependency")?.detail, "installed (1.8.0)");

    const runNested = runInstalledCli(nestedEquaxisRoot, ["--profile", "raw", "--pi-help"], { cwd: nestedProj, env: envNested });
    assert.equal(runNested.status, 0, runNested.stderr);
    assert.equal(JSON.parse(runNested.stdout.trim()).pi, "1.8.0");
  } finally {
    await registry.close();
  }
});

test("#243-07 Layout 2 (nested): real Pi 1.8.0 nested under node_modules/equaxis-agent/node_modules passes even if top-level has incompatible Pi", async () => {
  const { projDir, pkgInstallDir, homeDir } = installEquaxisTarballLayout(sharedWorkDir, "nested-real");
  linkRealPiPackages(path.join(pkgInstallDir, "node_modules", "@earendil-works"));
  // Incompatible version at top-level must NOT shadow nested Pi inside equaxis-agent/node_modules
  for (const pkg of ["pi-coding-agent", "pi-ai", "pi-tui"]) {
    writeFakePiPackage(path.join(projDir, "node_modules", "@earendil-works"), pkg, "0.83.0");
  }

  const env = buildIsolatedEnv(homeDir);
  const verRes = runInstalledCli(pkgInstallDir, ["--version", "--json"], { cwd: projDir, env });
  assert.equal(verRes.status, 0, verRes.stderr);
  assert.equal(JSON.parse(verRes.stdout).runtimeVersion, "1.8.0");

  const { runStartupPreflight } = await importFromInstalled(pkgInstallDir, "src/startup-preflight.mjs");
  const preflight = runStartupPreflight({ projectRoot: pkgInstallDir, cwd: projDir, env });
  assert.equal(preflight.ok, true);
  assert.equal(preflight.checks.find((c) => c.id === "pi-dependency")?.detail, "installed (1.8.0)");

  const docRes = runInstalledCli(pkgInstallDir, ["doctor", "--json"], { cwd: projDir, env });
  assert.equal(docRes.status, 0, docRes.stderr);
  const docJson = JSON.parse(docRes.stdout);
  assert.equal(docJson.ok, true);
  assert.equal(docJson.checks.find((c) => c.id === "pi-dependency")?.detail, "installed (1.8.0)");

  const launchRes = runInstalledCli(pkgInstallDir, ["--profile", "raw", "--pi-help"], { cwd: projDir, env });
  assert.equal(launchRes.status, 0, launchRes.stderr);
  assert.match(launchRes.stdout, /Usage:/i);

  // Layout 2c: pi-ai & pi-tui nested inside pi-coding-agent/node_modules/@earendil-works/*
  const { projDir: subProj, pkgInstallDir: subPkg, homeDir: subHome } = installEquaxisTarballLayout(sharedWorkDir, "nested-under-pi");
  const subScope = path.join(subProj, "node_modules", "@earendil-works");
  const codingAgentDir = writeFakePiPackage(subScope, "pi-coding-agent", "1.8.0", {
    deps: { "@earendil-works/pi-ai": "1.8.0", "@earendil-works/pi-tui": "1.8.0" }
  });
  writeFakePiPackage(path.join(codingAgentDir, "node_modules", "@earendil-works"), "pi-ai", "1.8.0", { withCli: false });
  writeFakePiPackage(path.join(codingAgentDir, "node_modules", "@earendil-works"), "pi-tui", "1.8.0", { withCli: false });
  const subEnv = buildIsolatedEnv(subHome);
  const subDoc = JSON.parse(runInstalledCli(subPkg, ["doctor", "--json"], { cwd: subProj, env: subEnv }).stdout);
  assert.equal(subDoc.ok, true);
  assert.equal(subDoc.checks.find((c) => c.id === "pi-dependency")?.detail, "installed (1.8.0)");
});

test("#243-07 Layout 3 (missing Pi): absent @earendil-works/pi-* or missing companion/entry fails consistently across version probe, preflight, doctor and launcher", async () => {
  const { projDir, pkgInstallDir, homeDir } = installEquaxisTarballLayout(sharedWorkDir, "missing");
  const env = buildIsolatedEnv(homeDir);

  // 1. Version probe -> runtimeVersion: null
  const verRes = runInstalledCli(pkgInstallDir, ["--version", "--json"], { cwd: projDir, env });
  assert.equal(verRes.status, 0, verRes.stderr);
  const verJson = JSON.parse(verRes.stdout);
  assert.equal(verJson.runtimeVersion, null);

  // 2. Preflight -> ok: false on extension-contracts & pi-dependency
  const { runStartupPreflight } = await importFromInstalled(pkgInstallDir, "src/startup-preflight.mjs");
  const preflight = runStartupPreflight({ projectRoot: pkgInstallDir, cwd: projDir, env });
  assert.equal(preflight.ok, false);
  const pfContracts = preflight.checks.find((c) => c.id === "extension-contracts");
  const pfDep = preflight.checks.find((c) => c.id === "pi-dependency");
  assert.equal(pfContracts?.ok, false);
  assert.match(pfContracts?.detail ?? "", /could not be read|run npm install/i);
  assert.equal(pfDep?.ok, false);
  assert.match(pfDep?.detail ?? "", /missing @earendil-works\/pi-coding-agent/);

  // 3. Doctor -> exit 1, ok: false, matching failures
  const docRes = runInstalledCli(pkgInstallDir, ["doctor", "--json"], { cwd: projDir, env });
  assert.equal(docRes.status, 1);
  const docJson = JSON.parse(docRes.stdout);
  assert.equal(docJson.ok, false);
  assert.equal(docJson.checks.find((c) => c.id === "extension-contracts")?.ok, false);
  assert.equal(docJson.checks.find((c) => c.id === "pi-dependency")?.ok, false);
  assert.equal(
    docJson.checks.find((c) => c.id === "pi-dependency")?.detail,
    pfDep?.detail
  );

  // 4. Runtime launcher blocked cleanly
  const launchRes = runInstalledCli(pkgInstallDir, ["--profile", "raw", "--pi-help", "--json"], { cwd: projDir, env });
  assert.equal(launchRes.status, 1);
  const launchErrJson = JSON.parse(launchRes.stderr);
  assert.equal(launchErrJson.ok, false);
  assert.equal(launchErrJson.checks.find((c) => c.id === "pi-dependency")?.ok, false);

  // 5. Partial missing: pi-coding-agent present without pi-tui -> fails consistently
  const { projDir: partialProj, pkgInstallDir: partialPkg, homeDir: partialHome } = installEquaxisTarballLayout(sharedWorkDir, "missing-tui");
  const partialScope = path.join(partialProj, "node_modules", "@earendil-works");
  writeFakePiPackage(partialScope, "pi-coding-agent", "1.8.0");
  writeFakePiPackage(partialScope, "pi-ai", "1.8.0", { withCli: false });
  const partialEnv = buildIsolatedEnv(partialHome);

  const partialPreflight = (await importFromInstalled(partialPkg, "src/startup-preflight.mjs")).runStartupPreflight({
    projectRoot: partialPkg,
    cwd: partialProj,
    env: partialEnv
  });
  assert.equal(partialPreflight.ok, false);
  assert.match(partialPreflight.checks.find((c) => c.id === "pi-dependency")?.detail ?? "", /missing @earendil-works\/pi-tui/);

  const partialDoc = runInstalledCli(partialPkg, ["doctor", "--json"], { cwd: partialProj, env: partialEnv });
  assert.equal(partialDoc.status, 1);
  const partialDocJson = JSON.parse(partialDoc.stdout);
  assert.equal(partialDocJson.checks.find((c) => c.id === "pi-dependency")?.ok, false);
  assert.match(partialDocJson.checks.find((c) => c.id === "pi-dependency")?.detail ?? "", /missing @earendil-works\/pi-tui/);
});

test("#243-07 Layout 4 (version mismatch): out-of-range, split-package, and in-range drift fail/warn consistently with exact mismatch info", async () => {
  // 4a. Out-of-range Pi version (2.0.0) in hoisted node_modules
  {
    const { projDir, pkgInstallDir, homeDir } = installEquaxisTarballLayout(sharedWorkDir, "mismatch-200");
    const scope = path.join(projDir, "node_modules", "@earendil-works");
    writeFakePiPackage(scope, "pi-coding-agent", "2.0.0", { deps: { "@earendil-works/pi-ai": "2.0.0", "@earendil-works/pi-tui": "2.0.0" } });
    writeFakePiPackage(scope, "pi-ai", "2.0.0", { withCli: false });
    writeFakePiPackage(scope, "pi-tui", "2.0.0", { withCli: false });

    const env = buildIsolatedEnv(homeDir);
    const verJson = JSON.parse(runInstalledCli(pkgInstallDir, ["--version", "--json"], { cwd: projDir, env }).stdout);
    assert.equal(verJson.runtimeVersion, "2.0.0");

    const { runStartupPreflight } = await importFromInstalled(pkgInstallDir, "src/startup-preflight.mjs");
    const preflight = runStartupPreflight({ projectRoot: pkgInstallDir, cwd: projDir, env });
    assert.equal(preflight.ok, false);
    const pfContracts = preflight.checks.find((c) => c.id === "extension-contracts");
    const pfDep = preflight.checks.find((c) => c.id === "pi-dependency");
    assert.equal(pfContracts?.ok, false);
    assert.match(pfContracts?.detail ?? "", /2\.0\.0 does not satisfy/);
    assert.equal(pfDep?.ok, false);
    assert.match(pfDep?.detail ?? "", /2\.0\.0.*expected 1\.8\.0/);

    const docRes = runInstalledCli(pkgInstallDir, ["doctor", "--json"], { cwd: projDir, env });
    assert.equal(docRes.status, 1);
    const docJson = JSON.parse(docRes.stdout);
    assert.equal(docJson.ok, false);
    assert.equal(docJson.checks.find((c) => c.id === "extension-contracts")?.detail, pfContracts?.detail);
    assert.equal(docJson.checks.find((c) => c.id === "pi-dependency")?.detail, pfDep?.detail);

    const launchRes = runInstalledCli(pkgInstallDir, ["--profile", "raw", "--pi-help"], { cwd: projDir, env });
    assert.equal(launchRes.status, 1);
  }

  // 4b. Split version across Pi companion packages (pi-coding-agent@1.8.0, pi-ai@1.3.0, pi-tui@0.83.0)
  {
    const { projDir, pkgInstallDir, homeDir } = installEquaxisTarballLayout(sharedWorkDir, "mismatch-split");
    const scope = path.join(projDir, "node_modules", "@earendil-works");
    writeFakePiPackage(scope, "pi-coding-agent", "1.8.0", { deps: { "@earendil-works/pi-ai": "1.8.0", "@earendil-works/pi-tui": "1.8.0" } });
    writeFakePiPackage(scope, "pi-ai", "1.3.0", { withCli: false });
    writeFakePiPackage(scope, "pi-tui", "0.83.0", { withCli: false });

    const env = buildIsolatedEnv(homeDir);
    const verJson = JSON.parse(runInstalledCli(pkgInstallDir, ["--version", "--json"], { cwd: projDir, env }).stdout);
    assert.equal(verJson.runtimeVersion, "1.8.0");

    const { runStartupPreflight } = await importFromInstalled(pkgInstallDir, "src/startup-preflight.mjs");
    const preflight = runStartupPreflight({ projectRoot: pkgInstallDir, cwd: projDir, env });
    assert.equal(preflight.ok, false);
    const pfDep = preflight.checks.find((c) => c.id === "pi-dependency");
    assert.equal(pfDep?.ok, false);
    assert.match(pfDep?.detail ?? "", /pi-ai@1\.3\.0.*1\.8\.0/);
    assert.match(pfDep?.detail ?? "", /pi-tui@0\.83\.0.*1\.8\.0/);

    const docRes = runInstalledCli(pkgInstallDir, ["doctor", "--json"], { cwd: projDir, env });
    assert.equal(docRes.status, 1);
    const docJson = JSON.parse(docRes.stdout);
    assert.equal(docJson.ok, false);
    assert.equal(docJson.checks.find((c) => c.id === "pi-dependency")?.detail, pfDep?.detail);
  }

  // 4c. In-range drift (all 3 Pi packages at 1.7.0 vs pinned 1.8.0 in package.json) -> warns consistently
  {
    const { projDir, pkgInstallDir, homeDir } = installEquaxisTarballLayout(sharedWorkDir, "mismatch-170");
    const scope = path.join(projDir, "node_modules", "@earendil-works");
    writeFakePiPackage(scope, "pi-coding-agent", "1.7.0", { deps: { "@earendil-works/pi-ai": "1.7.0", "@earendil-works/pi-tui": "1.7.0" } });
    writeFakePiPackage(scope, "pi-ai", "1.7.0", { withCli: false });
    writeFakePiPackage(scope, "pi-tui", "1.7.0", { withCli: false });

    const env = buildIsolatedEnv(homeDir);
    const verJson = JSON.parse(runInstalledCli(pkgInstallDir, ["--version", "--json"], { cwd: projDir, env }).stdout);
    assert.equal(verJson.runtimeVersion, "1.7.0");

    const { runStartupPreflight } = await importFromInstalled(pkgInstallDir, "src/startup-preflight.mjs");
    const preflight = runStartupPreflight({ projectRoot: pkgInstallDir, cwd: projDir, env });
    assert.equal(preflight.ok, true);
    const pfDep = preflight.checks.find((c) => c.id === "pi-dependency");
    assert.equal(pfDep?.ok, true);
    assert.equal(pfDep?.warning, true);
    assert.match(pfDep?.detail ?? "", /1\.7\.0.*expected 1\.8\.0/);

    const docRes = runInstalledCli(pkgInstallDir, ["doctor", "--json"], { cwd: projDir, env });
    assert.equal(docRes.status, 0);
    const docJson = JSON.parse(docRes.stdout);
    assert.equal(docJson.ok, true);
    const docDep = docJson.checks.find((c) => c.id === "pi-dependency");
    assert.equal(docDep?.ok, true);
    assert.equal(docDep?.warning, true);
    assert.equal(docDep?.detail, pfDep?.detail);
  }
});
