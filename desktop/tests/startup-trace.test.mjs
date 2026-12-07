import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import { desktopRoot, loadMainModule, repoRoot } from "./load-main.mjs";

const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const tempCacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-startup-trace-${process.pid}-`));
after(() => {
  try {
    fs.rmSync(tempCacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: 清理临时测试编译目录失败时静默忽略
  }
});

const startupTraceOut = path.join(tempCacheDir, "startup-trace.mjs");
await build({
  entryPoints: [path.join(desktopRoot, "src", "main", "startup-trace.ts")],
  outfile: startupTraceOut,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  alias: getProtocolEsbuildAlias(repoRoot),
  logLevel: "silent"
});
const {
  STARTUP_TRACE_STAGES,
  createStartupTracer,
  installStartupWarningFilter,
  isSuppressedSqliteExperimentalWarning
} = await import(pathToFileURL(startupTraceOut).href);
const { DesktopRuntime } = await loadMainModule("desktop-runtime");

test("createStartupTracer 准确记录 6 个冷启动阶段耗时、只读快照与幂等防覆写", () => {
  let clock = 1000;
  let wall = Date.UTC(2026, 11, 7, 0, 0, 0);
  const tracer = createStartupTracer({
    nowMs: () => clock,
    wallClockMs: () => wall
  });

  assert.deepEqual([...STARTUP_TRACE_STAGES], [
    "processStart",
    "readSettings",
    "whenReady",
    "runtimeInit",
    "windowReady",
    "rendererFirstPaint"
  ]);

  clock = 1012.5;
  assert.equal(tracer.mark("readSettings"), true);
  // 幂等性：重复标记同一阶段不得覆盖首次冷启动耗时
  clock = 1999;
  assert.equal(tracer.mark("readSettings"), false);

  clock = 1045;
  assert.equal(tracer.mark("whenReady"), true);
  clock = 1090.25;
  assert.equal(tracer.mark("runtimeInit"), true);
  clock = 1150.75;
  assert.equal(tracer.mark("windowReady"), true);
  clock = 1210.75;
  assert.equal(tracer.mark("rendererFirstPaint"), true);

  tracer.incrementSuppressedWarnings(2);
  const snap = tracer.snapshot();

  assert.equal(Object.isFrozen(snap), true);
  assert.equal(Object.isFrozen(snap.stages), true);
  assert.equal(snap.suppressedWarnings, 2);
  assert.equal(snap.totalElapsedMs, 210.75);
  assert.equal(snap.stages.length, 6);

  assert.deepEqual(
    snap.stages.map((s) => [s.stage, s.offsetMs, s.deltaMs]),
    [
      ["processStart", 0, 0],
      ["readSettings", 12.5, 12.5],
      ["whenReady", 45, 32.5],
      ["runtimeInit", 90.25, 45.25],
      ["windowReady", 150.75, 60.5],
      ["rendererFirstPaint", 210.75, 60]
    ]
  );
  for (const record of snap.stages) {
    assert.equal(Object.isFrozen(record), true);
    assert.match(record.timestamp, /^\d{4}-\d{2}-\d{2}T/);
  }
});

test("installStartupWarningFilter 精准过滤 ExperimentalWarning: SQLite 并透传其余告警", () => {
  assert.equal(
    isSuppressedSqliteExperimentalWarning(
      "SQLite is an experimental feature and might change at any time",
      "ExperimentalWarning"
    ),
    true
  );
  assert.equal(
    isSuppressedSqliteExperimentalWarning(
      Object.assign(new Error("SQLite is an experimental feature"), { name: "ExperimentalWarning" })
    ),
    true
  );
  assert.equal(
    isSuppressedSqliteExperimentalWarning(
      "Fetch API is experimental",
      { type: "ExperimentalWarning" }
    ),
    false
  );
  assert.equal(
    isSuppressedSqliteExperimentalWarning("SQLite legacy flag", "DeprecationWarning"),
    false
  );

  const forwarded = [];
  const suppressedMessages = [];
  const fakeProc = {
    emitWarning(warning, typeOrOpts, ...rest) {
      forwarded.push({ warning, typeOrOpts, rest });
    }
  };
  const tracer = createStartupTracer();
  const handle1 = installStartupWarningFilter({
    proc: fakeProc,
    tracer,
    onSuppressed: (msg) => suppressedMessages.push(msg)
  });
  assert.equal(handle1.installed, true);
  assert.equal(handle1.alreadyInstalled, false);

  // 幂等重复安装不得重复包裹
  const handle2 = installStartupWarningFilter({ proc: fakeProc, tracer });
  assert.equal(handle2.alreadyInstalled, true);

  fakeProc.emitWarning("SQLite is an experimental feature and might change at any time", "ExperimentalWarning");
  fakeProc.emitWarning("SQLite is experimental", { type: "ExperimentalWarning" });
  fakeProc.emitWarning(
    Object.assign(new Error("SQLite module warning"), { name: "ExperimentalWarning" })
  );
  fakeProc.emitWarning("Custom deprecation", "DeprecationWarning", "DEP0001");
  fakeProc.emitWarning("Other experimental feature", "ExperimentalWarning");

  assert.equal(tracer.getSuppressedWarnings(), 3);
  assert.equal(suppressedMessages.length, 3);
  assert.equal(forwarded.length, 2);
  assert.equal(forwarded[0].warning, "Custom deprecation");
  assert.equal(forwarded[1].warning, "Other experimental feature");

  handle1.dispose();
  fakeProc.emitWarning("SQLite is an experimental feature", "ExperimentalWarning");
  assert.equal(forwarded.length, 3, "dispose 后应恢复原始 emitWarning");
});

test("DesktopRuntime systemDiagnostics 与 startupMarkRendererFirstPaint RPC 返回冷启动快照", async (t) => {
  const tempStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-startup-rt-"));
  const tracer = createStartupTracer();
  tracer.mark("readSettings");
  tracer.mark("whenReady");
  tracer.mark("runtimeInit");
  tracer.mark("windowReady");

  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: repoRoot,
    uiStateFile: path.join(tempStateDir, "ui-state.json"),
    schedulesFile: path.join(tempStateDir, "schedules.json"),
    connectorPoliciesFile: path.join(tempStateDir, "connector-policies.json"),
    settingsFile: path.join(tempStateDir, "settings.json"),
    mcpServersFile: path.join(tempStateDir, "mcp-servers.json"),
    userSkillsDir: path.join(tempStateDir, "skills"),
    projectsFile: path.join(tempStateDir, "projects.json"),
    scratchSessionsDir: path.join(tempStateDir, "scratch-sessions"),
    autoStartScheduleRunner: false,
    startupTracer: tracer
  });
  t.after(async () => {
    await runtime.dispose();
    fs.rmSync(tempStateDir, { recursive: true, force: true });
  });

  const beforePaint = await runtime.invokeRpc("systemDiagnostics", undefined);
  assert.equal(beforePaint.startupTrace.stages.length, 5);
  assert.equal(beforePaint.platform, process.platform);
  assert.equal(beforePaint.nodeVersion, process.version);

  const paintRes = await runtime.invokeRpc("startupMarkRendererFirstPaint", {});
  assert.equal(paintRes.recorded, true);
  assert.equal(paintRes.startupTrace.stages.length, 6);
  assert.equal(paintRes.startupTrace.stages[5].stage, "rendererFirstPaint");

  const afterPaint = await runtime.invokeRpc("systemDiagnostics", undefined);
  assert.equal(afterPaint.startupTrace.stages.length, 6);
});

test("main/index.ts 已接入分段埋点、whenReady 后初始化及 StartupTraceSection 独立组件可渲染", async () => {
  const mainIndexSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "main", "index.ts"),
    "utf8"
  );
  assert.match(mainIndexSrc, /installStartupWarningFilter/);
  for (const stage of ["processStart", "readSettings", "whenReady", "runtimeInit", "windowReady"]) {
    assert.match(mainIndexSrc, new RegExp(`markStartupStage\\(\\s*["']${stage}["']\\s*\\)`));
  }
  const whenReadyIdx = mainIndexSrc.indexOf("await app.whenReady()");
  const newRuntimeIdx = mainIndexSrc.indexOf("new DesktopRuntime(");
  assert.ok(whenReadyIdx !== -1 && newRuntimeIdx > whenReadyIdx, "DesktopRuntime 应延后至 app.whenReady() 之后初始化");

  const sectionOut = path.join(tempCacheDir, "StartupTraceSection.mjs");
  const zustandWrapperPlugin = {
    name: "zustand-ssr-startup",
    setup(buildApi) {
      buildApi.onResolve({ filter: /^zustand$/ }, (args) =>
        args.namespace === "zustand-wrapper"
          ? { path: "zustand", external: true }
          : { path: "zustand", namespace: "zustand-wrapper" }
      );
      buildApi.onLoad({ filter: /.*/, namespace: "zustand-wrapper" }, () => ({
        contents: `
          import { create as realCreate } from "zustand";
          export * from "zustand";
          export const create = (fn) => (typeof fn !== "function" ? (i) => create(i) : realCreate((s, g, a) => { a.getInitialState = () => a.getState(); return fn(s, g, a); }));
        `,
        loader: "js"
      }));
    }
  };
  await build({
    entryPoints: [
      path.join(desktopRoot, "src", "renderer", "components", "settings", "StartupTraceSection.tsx")
    ],
    outfile: sectionOut,
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2022",
    tsconfig: path.join(desktopRoot, "tsconfig.json"),
    external: ["react", "react/*", "react-dom", "react-dom/*", "lucide-react", "zustand", "zustand/*"],
    plugins: [zustandWrapperPlugin],
    logLevel: "silent"
  });
  const { StartupTraceSection } = await import(pathToFileURL(sectionOut).href);

  const html = renderToStaticMarkup(
    React.createElement(StartupTraceSection, {
      isZh: true,
      diagnostics: {
        platform: "win32",
        nodeVersion: "v22.15.0",
        electronVersion: "45.6.1",
        uptimeMs: 1200,
        startupTrace: {
          processStartedAt: "2026-12-07T00:00:00.000Z",
          totalElapsedMs: 245,
          suppressedWarnings: 1,
          stages: [
            { stage: "processStart", offsetMs: 0, deltaMs: 0, timestamp: "2026-12-07T00:00:00.000Z" },
            { stage: "readSettings", offsetMs: 15, deltaMs: 15, timestamp: "2026-12-07T00:00:00.015Z" },
            { stage: "whenReady", offsetMs: 80, deltaMs: 65, timestamp: "2026-12-07T00:00:00.080Z" },
            { stage: "runtimeInit", offsetMs: 140, deltaMs: 60, timestamp: "2026-12-07T00:00:00.140Z" },
            { stage: "windowReady", offsetMs: 205, deltaMs: 65, timestamp: "2026-12-07T00:00:00.205Z" },
            { stage: "rendererFirstPaint", offsetMs: 245, deltaMs: 40, timestamp: "2026-12-07T00:00:00.245Z" }
          ]
        }
      }
    })
  );
  assert.match(html, /data-testid="startup-trace-section"/);
  assert.match(html, /data-testid="startup-trace-table"/);
  assert.match(html, /rendererFirstPaint/);
  assert.match(html, /245 ms/);
});
