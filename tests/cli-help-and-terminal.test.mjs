import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createTerminalStyle,
  detectTerminalCapabilities,
  padDisplay,
  renderErrorBox,
  renderSectionHeader,
  stripAnsi,
  visibleLength
} from "../src/cli-terminal.mjs";
import { formatPrettyDoctorReport, formatPrettyModelList, formatPrettyStatusReport } from "../src/cli-formatters.mjs";
import { renderCliHelp, renderCliVersion } from "../src/cli-help.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(repoRoot, "scripts", "equaxis.mjs");

test("cli-terminal detects capabilities across NO_COLOR, FORCE_COLOR, TERM=dumb, and Win32 terminals", () => {
  assert.equal(detectTerminalCapabilities({ env: { NO_COLOR: "1" }, stream: { isTTY: true } }).color, false);
  assert.equal(detectTerminalCapabilities({ env: { TERM: "dumb" }, stream: { isTTY: true } }).color, false);
  assert.equal(detectTerminalCapabilities({ env: { TERM: "dumb" }, platform: "linux", stream: { isTTY: true } }).unicode, false);
  assert.equal(detectTerminalCapabilities({ env: {}, platform: "win32", stream: { isTTY: true } }).unicode, false);
  const wtCaps = detectTerminalCapabilities({ env: { WT_SESSION: "1" }, platform: "win32", stream: { isTTY: true } });
  assert.equal(wtCaps.unicode, true);
  assert.equal(wtCaps.color, "truecolor");
});

test("cli-terminal measures CJK double-width display columns accurately with ANSI stripping", () => {
  const s = createTerminalStyle(detectTerminalCapabilities({ forceColor: "truecolor", platform: "linux", stream: { isTTY: true } }));
  const colored = s.accent("状态");
  assert.equal(visibleLength(colored), 4);
  assert.equal(stripAnsi(colored), "状态");
  assert.equal(visibleLength(padDisplay(colored, 8)), 8);

  const errBox = renderErrorBox("Oops", "Missing config", ["equaxis setup"], { color: false, unicode: true, columns: 80 });
  assert.match(errBox, /Oops/);
  assert.match(errBox, /Next steps:/);
  assert.match(errBox, /equaxis setup/);

  const header = renderSectionHeader("Section", { caps: { color: false, unicode: false, columns: 60 } });
  assert.match(header, /-- Section ----/);
});

test("cli-help and cli-formatters produce grouped clean output", () => {
  const caps = { color: false, unicode: true, columns: 80, glyphs: detectTerminalCapabilities({ platform: "linux", env: {} }).glyphs };
  const helpText = renderCliHelp(null, { version: "0.1.0", profile: "full", caps });
  assert.match(helpText, /Core & Health/);
  assert.match(helpText, /Models & Config/);
  assert.equal(helpText.includes("--pi-help"), false);
  assert.equal(helpText.includes("Equaxis/Pi"), false);

  const subHelp = renderCliHelp("model", { caps });
  assert.match(subHelp, /equaxis model/);

  const verText = renderCliVersion({ version: "0.1.0", piVersion: "1.3.0", nodeVersion: "22.22.0", caps });
  assert.match(verText, /equaxis v0\.1\.0/);
  assert.equal(verText.includes("pi v1.3.0"), false);

  const verJson = JSON.parse(renderCliVersion({ version: "0.1.0", runtimeVersion: "1.8.0", nodeVersion: "22.22.0", json: true, caps }));
  assert.equal(verJson.runtimeVersion, "1.8.0");
  assert.equal(Object.hasOwn(verJson, "piVersion"), false);

  const prettyDoc = formatPrettyDoctorReport(
    {
      ok: false,
      runtimeProfile: "full",
      checks: [
        { id: "node", name: "Node.js", ok: true, detail: "v22.22.0", category: "environment" },
        { id: "provider-credentials", name: "Provider credentials", ok: false, detail: "none", category: "provider" }
      ]
    },
    { caps }
  );
  assert.match(prettyDoc, /NOT READY/);
  assert.match(prettyDoc, /require attention/);

  const prettyStatus = formatPrettyStatusReport(
    {
      version: "0.1.0",
      profile: "full",
      profileSource: "config",
      projectRoot: repoRoot,
      runtimeRoot: repoRoot,
      doctor: { ok: true, checks: [{ ok: true }] },
      hub: { running: false },
      modelSlots: [{ slot: "main", resolved: "openai/gpt-5" }],
      credCheck: { ok: true, source: "env" }
    },
    { caps }
  );
  assert.match(prettyStatus, /Equaxis Status/);
  assert.match(prettyStatus, /openai\/gpt-5/);

  const prettyModels = formatPrettyModelList(
    {
      slots: [{ slot: "main", label: "Main", fallback: "none", configured: true, error: "bad", resolved: "x/y" }],
      catalogSize: 1,
      agentDir: "/tmp/agent"
    },
    { caps }
  );
  assert.doesNotMatch(prettyModels, /BROKEN:/);
  assert.match(prettyModels, /✕ bad/);
});

test("scripts/equaxis.mjs intercepts help, version, status, pure JSON, and incomplete subcommands with exit 2", () => {
  const helpOut = execFileSync(process.execPath, [cliPath, "--help"], {
    cwd: repoRoot,
    env: { ...process.env, NO_COLOR: "1" },
    encoding: "utf8",
    windowsHide: true
  });
  assert.match(helpOut, /E Q U A X I S/);
  assert.match(helpOut, /Global Flags/);

  const verJson = JSON.parse(
    execFileSync(process.execPath, [cliPath, "--version", "--json"], {
      cwd: repoRoot,
      env: { ...process.env, NO_COLOR: "1" },
      encoding: "utf8",
      windowsHide: true
    })
  );
  assert.equal(verJson.name, "equaxis");
  assert.ok(verJson.version);

  const statusJson = JSON.parse(
    execFileSync(process.execPath, [cliPath, "status", "--json"], {
      cwd: repoRoot,
      env: { ...process.env, NO_COLOR: "1" },
      encoding: "utf8",
      windowsHide: true
    })
  );
  assert.equal(typeof statusJson.profile, "string");
  assert.equal(typeof statusJson.hub?.running, "boolean");

  for (const badArgs of [["config"], ["protocols"], ["runtime"], ["resources"], ["versions"], ["model", "nope"], ["help", "no-such-cmd"]]) {
    const res = spawnSync(process.execPath, [cliPath, ...badArgs], {
      cwd: repoRoot,
      env: { ...process.env, NO_COLOR: "1" },
      encoding: "utf8",
      windowsHide: true
    });
    assert.equal(res.status, 2, `expected exit 2 for ${badArgs.join(" ")}, got ${res.status} stdout=${res.stdout} stderr=${res.stderr}`);
  }

  // `equaxis model set dream ...` inside an external dir must write to <cwd>/.pi/equaxis.json, never packageRoot
  const externalDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-ext-cwd-")));
  try {
    const setRes = JSON.parse(
      execFileSync(
        process.execPath,
        [cliPath, "model", "set", "dream", "openai", "gpt-4o", "--json"],
        { cwd: externalDir, env: { ...process.env, NO_COLOR: "1" }, encoding: "utf8", windowsHide: true }
      )
    );
    assert.ok(fs.realpathSync(setRes.file).startsWith(externalDir));
  } finally {
    fs.rmSync(externalDir, { recursive: true, force: true });
  }
});
