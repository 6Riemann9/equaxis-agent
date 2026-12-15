import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import { listTelemetryCandidateDirs } from "../../packages/observability/index.mjs";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const cacheDir = path.join(desktopRoot, "node_modules", ".cache", `equaxis-diag-bundle-test-${process.pid}`);
let compiledPromise = null;

async function loadDiagModules() {
  if (!compiledPromise) {
    compiledPromise = (async () => {
      fs.mkdirSync(cacheDir, { recursive: true });
      await build({
        entryPoints: {
          "diagnostics-bundle": path.join(desktopRoot, "src", "main", "diagnostics-bundle.ts"),
          "hub-daemon-client": path.join(desktopRoot, "src", "main", "hub-daemon-client.ts")
        },
        outdir: cacheDir,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        splitting: false,
        platform: "node",
        format: "esm",
        target: "node22",
        alias: getProtocolEsbuildAlias(repoRoot),
        external: ["electron", "ws", "@earendil-works/*", "fsevents"],
        logLevel: "silent"
      });
      const [diagMod, hubClientMod] = await Promise.all([
        import(pathToFileURL(path.join(cacheDir, "diagnostics-bundle.mjs")).href),
        import(pathToFileURL(path.join(cacheDir, "hub-daemon-client.mjs")).href)
      ]);
      return { diagMod, hubClientMod };
    })();
  }
  return await compiledPromise;
}

test.after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 });
  } catch {
    // catch-ok: Windows 进程句柄释放兜底清理
  }
});

function readZipEntriesViaZlib(zipBuffer) {
  const entries = new Map();
  let offset = 0;
  while (offset + 30 <= zipBuffer.length) {
    if (zipBuffer.readUInt32LE(offset) !== 0x04034b50) break;
    const method = zipBuffer.readUInt16LE(offset + 8);
    const compressedSize = zipBuffer.readUInt32LE(offset + 18);
    const nameLen = zipBuffer.readUInt16LE(offset + 26);
    const extraLen = zipBuffer.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const fileName = zipBuffer.subarray(nameStart, nameStart + nameLen).toString("utf8");
    const rawData = zipBuffer.subarray(dataStart, dataStart + compressedSize);
    const decoded = method === 8 ? zlib.inflateRawSync(rawData) : rawData;
    entries.set(fileName, decoded.toString("utf8"));
    offset = dataStart + compressedSize;
  }
  return entries;
}

test("diagnostics-bundle collects hub, pa-hub, launcher, and project telemetry tails with secret scrubbing", async (t) => {
  const isolated = withIsolatedHome(t, "equaxis-diag-real-logs-");
  const { diagMod } = await loadDiagModules();
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-diag-ws-"));
  const outputDir = path.join(isolated.root, "out");
  t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(isolated.equaxisDir, "hub"), { recursive: true });
  fs.mkdirSync(path.join(isolated.equaxisDir, "pa-hub"), { recursive: true });
  fs.mkdirSync(path.join(isolated.equaxisDir, "launcher"), { recursive: true });

  const hubToken = "sk-proj-hubsecret9876543210abcdef";
  const telemetrySecret = "ghp_telemetrySecretToken1234567890";
  fs.writeFileSync(
    path.join(isolated.equaxisDir, "hub", "hub.log"),
    `2026-12-14 INFO hub started token=${hubToken}\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(isolated.equaxisDir, "pa-hub", "hub.log"),
    `2026-12-14 INFO pa-hub node ready\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(isolated.equaxisDir, "launcher", "launcher.log"),
    `2026-12-14 INFO launcher spawn complete\n`,
    "utf8"
  );

  const telemetryDir = listTelemetryCandidateDirs({ cwd: projectDir, homeDir: isolated.homeDir })[0];
  fs.mkdirSync(telemetryDir, { recursive: true });
  fs.writeFileSync(
    path.join(telemetryDir, "events.jsonl"),
    [
      JSON.stringify({ event: "turn_end", inputTokens: 2048, apiKey: telemetrySecret }),
      JSON.stringify({ event: "provider_response", status: "error", httpStatus: 502 })
    ].join("\n") + "\n",
    "utf8"
  );

  const res = await diagMod.exportDiagnosticBundle({
    equaxisHomeDir: isolated.equaxisDir,
    settingsPath: path.join(isolated.equaxisDir, "desktop-settings.json"),
    cwd: projectDir,
    repoRoot,
    outputDir,
    allowedOutputRoots: [outputDir]
  });

  assert.equal(res.ok, true);
  assert.ok(res.redactedCount >= 2);
  const zipEntries = readZipEntriesViaZlib(fs.readFileSync(res.filePath));
  const recentLogs = zipEntries.get("recent-logs.txt") ?? "";
  assert.match(recentLogs, /=== hub\/hub\.log ===/);
  assert.match(recentLogs, /=== pa-hub\/hub\.log ===/);
  assert.match(recentLogs, /=== launcher\/launcher\.log ===/);
  assert.match(recentLogs, /events\.jsonl ===/);
  assert.match(recentLogs, /pa-hub node ready/);
  assert.match(recentLogs, /launcher spawn complete/);
  assert.match(recentLogs, /"inputTokens":2048/);
  assert.equal(recentLogs.includes(hubToken), false);
  assert.equal(recentLogs.includes(telemetrySecret), false);
});

test("HubDaemonClient and HubDaemonBackend propagate x-equaxis-trace-id and x-equaxis-parent-span-id", async (t) => {
  const isolated = withIsolatedHome(t, "equaxis-hub-client-trace-");
  const { hubClientMod } = await loadDiagModules();
  const { HubDaemonBackend, HubDaemonClient } = hubClientMod;

  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : {};
      received.push({
        url: req.url,
        headers: req.headers,
        body
      });
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/sessions/ensure") {
        res.end(
          JSON.stringify({
            ok: true,
            reused: false,
            created: true,
            latestCursor: 1,
            session: { sessionId: body.sessionId, cwd: body.cwd, status: "idle", isRunning: false, startedAt: new Date().toISOString(), elapsedMs: 0, lastCursor: 0, pendingApprovals: [], pendingApprovalCount: 0, detached: false }
          })
        );
        return;
      }
      if (req.url?.startsWith("/sessions/events")) {
        res.end(JSON.stringify({ ok: true, events: [], latestCursor: 1, oldestCursor: 0, gap: false, hasMore: false }));
        return;
      }
      if (req.url === "/sessions/prompt") {
        res.end(JSON.stringify({ ok: true, accepted: true, disposition: "started" }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  const client = new HubDaemonClient({
    stateDir: isolated.hubStateDir,
    repoRoot,
    host: "127.0.0.1",
    port,
    token: "test-token",
    autoStart: false
  });
  const backend = new HubDaemonBackend({ client, terminateRemoteOnStop: false });
  const traceId = "abcdef0123456789abcdef0123456789";
  const parentSpanId = "1122334455667788";

  await backend.start({
    sessionId: "sess-trace-1",
    cwd: isolated.root,
    traceContext: { traceId, parentSpanId }
  });
  await backend.prompt({ message: "hello" });
  await backend.detach();

  const ensureReq = received.find((r) => r.url === "/sessions/ensure");
  const promptReq = received.find((r) => r.url === "/sessions/prompt");
  assert.equal(ensureReq?.headers?.["x-equaxis-trace-id"], traceId);
  assert.equal(ensureReq?.headers?.["x-equaxis-parent-span-id"], parentSpanId);
  assert.equal(ensureReq?.body?.traceContext?.traceId, traceId);
  assert.equal(promptReq?.headers?.["x-equaxis-trace-id"], traceId);
  assert.match(String(promptReq?.headers?.["x-equaxis-parent-span-id"]), /^[0-9a-f]{16}$/);
});
