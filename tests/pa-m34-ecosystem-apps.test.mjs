import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { getPersonalVaultSecret, setPersonalVaultSecret } from "../src/personal/credential-vault.mjs";
import {
  queryAmap,
  queryHomeAssistant,
  queryNotion,
  queryTickTick,
  queryTodoist,
  queryYuque
} from "../src/connectors/productivity-apps.mjs";
import {
  createCalDavEvent,
  listCalDavEvents,
  listGoogleCalendarEvents
} from "../src/connectors/caldav-calendar.mjs";
import {
  CONSUMER_APP_HANDOFF_SPECS,
  buildConsumerAppHandoff,
  validateHandoffUrl
} from "../src/connectors/consumer-app-handoff.mjs";
import {
  installCatalogMcpConnector,
  listEcosystemCatalog
} from "../src/connectors/app-catalog.mjs";

function makeTempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-m34-apps-"));
}

test("Native OpenAPI connectors (Amap, Dida365, Yuque, Notion, Todoist, Home Assistant) work over real HTTP loopback with Vault auth", async () => {
  const homeDir = makeTempHome();
  setPersonalVaultSecret("amap.apiKey", "amap_key_1", { homeDir });
  setPersonalVaultSecret("dida365.accessToken", "dida_tok_1", { homeDir });
  setPersonalVaultSecret("yuque.token", "yuque_tok_1", { homeDir });
  setPersonalVaultSecret("notion.token", "notion_tok_1", { homeDir });
  setPersonalVaultSecret("todoist.token", "todoist_tok_1", { homeDir });
  setPersonalVaultSecret("home_assistant.token", "ha_tok_1", { homeDir });

  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url?.startsWith("/place/text")) {
      res.end(JSON.stringify({ status: "1", pois: [{ id: "p1", name: "海底捞火锅", address: "中关村大街1号", location: "116.3,39.9", biz_ext: { rating: "4.9", cost: "120" } }] }));
    } else if (req.url?.startsWith("/direction/driving")) {
      res.end(JSON.stringify({ status: "1", route: { paths: [{ distance: "8500", duration: "1200" }] } }));
    } else if (req.url === "/project") {
      res.end(JSON.stringify([{ id: "proj_1", name: "个人清单" }]));
    } else if (req.url === "/task" && req.method === "POST") {
      res.end(JSON.stringify({ id: "task_99", title: "买牛奶" }));
    } else if (req.url?.startsWith("/search?q=")) {
      res.end(JSON.stringify({ data: [{ title: "架构设计", summary: "Equaxis PA" }] }));
    } else if (req.url === "/search" && req.method === "POST") {
      res.end(JSON.stringify({ results: [{ id: "pg_1", object: "page" }] }));
    } else if (req.url === "/tasks") {
      res.end(JSON.stringify([{ id: "td_1", content: "Prepare demo" }]));
    } else if (req.url === "/api/states") {
      res.end(JSON.stringify([{ entity_id: "light.living_room", state: "on" }]));
    } else {
      res.end(JSON.stringify({ ok: true }));
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const poi = await queryAmap({ action: "poi_search", keywords: "火锅", city: "北京", homeDir, apiBaseUrl: baseUrl });
    assert.equal(poi.ok, true);
    assert.equal(poi.pois[0].name, "海底捞火锅");
    assert.match(poi.pois[0].deepLink, /^androidamap:\/\//);

    const route = await queryAmap({ action: "route", origin: "116.3,39.9", destination: "116.4,39.95", homeDir, apiBaseUrl: baseUrl });
    assert.equal(route.distanceMeters, 8500);

    const didaProjs = await queryTickTick({ region: "cn", action: "list_projects", homeDir, apiBaseUrl: baseUrl });
    assert.equal(didaProjs.projects.length, 1);
    const didaTask = await queryTickTick({ region: "cn", action: "create_task", title: "买牛奶", homeDir, apiBaseUrl: baseUrl });
    assert.equal(didaTask.task.id, "task_99");

    const yq = await queryYuque({ action: "search", query: "架构", homeDir, apiBaseUrl: baseUrl });
    assert.equal(yq.results[0].title, "架构设计");

    const nt = await queryNotion({ action: "search", query: "PA", homeDir, apiBaseUrl: baseUrl });
    assert.equal(nt.results.length, 1);

    const td = await queryTodoist({ action: "list_tasks", homeDir, apiBaseUrl: baseUrl });
    assert.equal(td.tasks[0].content, "Prepare demo");

    const ha = await queryHomeAssistant({ action: "list_states", baseUrl, homeDir });
    assert.equal(ha.states[0].entity_id, "light.living_room");
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("CalDAV (RFC 4791/5545) & Google Calendar REST read/write events over real HTTP loopback", async () => {
  const homeDir = makeTempHome();
  setPersonalVaultSecret("calendar.caldav.password", "icloud_app_pass", { homeDir });
  setPersonalVaultSecret("calendar.google.accessToken", "gcal_tok_1", { homeDir });

  let putReceived = "";
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "REPORT") {
        res.writeHead(207, { "Content-Type": "application/xml" });
        res.end(`<multistatus><response><propstat><prop><calendar-data>BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:ev-1\r\nSUMMARY:产品评审会\r\nDTSTART:20261230T090000Z\r\nDTEND:20261230T100000Z\r\nLOCATION:3号会议室\r\nEND:VEVENT\r\nEND:VCALENDAR</calendar-data></prop></propstat></response></multistatus>`);
      } else if (req.method === "PUT") {
        putReceived = Buffer.concat(chunks).toString("utf8");
        res.writeHead(201);
        res.end();
      } else if (req.url?.includes("/calendars/primary/events")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ items: [{ id: "g1", summary: "Sync Call", start: { dateTime: "2026-12-30T14:00:00Z" } }] }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const calRes = await listCalDavEvents({ calendarUrl: `${baseUrl}/cal/`, username: "me@icloud.com", homeDir });
    assert.equal(calRes.ok, true);
    assert.equal(calRes.events[0].summary, "产品评审会");
    assert.equal(calRes.events[0].location, "3号会议室");

    const putRes = await createCalDavEvent({
      calendarUrl: `${baseUrl}/cal/`,
      username: "me@icloud.com",
      summary: "牙科预约",
      startIso: "2026-12-31T02:00:00Z",
      endIso: "2026-12-31T03:00:00Z",
      homeDir
    });
    assert.equal(putRes.ok, true);
    assert.match(putReceived, /SUMMARY:牙科预约/);

    const gcal = await listGoogleCalendarEvents({ homeDir, apiBaseUrl: baseUrl });
    assert.equal(gcal.events[0].summary, "Sync Call");
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("Consumer App Handoff (Meituan, Dianping, Didi, 12306, Taobao, JD, XHS, Bilibili, Uber, Spotify) & Muse-style MCP Catalog", () => {
  const homeDir = makeTempHome();
  try {
    assert.ok(Object.keys(CONSUMER_APP_HANDOFF_SPECS).length >= 22);

    // 1. Meituan food delivery search handoff
    const mt = buildConsumerAppHandoff({ appId: "meituan", subAction: "waimai", query: "轻食沙拉", action: "search" });
    assert.equal(mt.ok, true);
    assert.match(mt.deepLink, /^imeituan:\/\//);
    assert.equal(mt.requiresHumanApproval, false);
    assert.equal(mt.paymentGuard.autonomousPaymentAllowed, false);
    assert.equal(mt.paymentGuard.captchaBypassAllowed, false);

    // 2. Order/checkout action requires mandatory human approval & respects budget cap
    const mtOrder = buildConsumerAppHandoff({
      appId: "meituan",
      action: "place_order",
      query: "烤肉",
      estimatedAmountCny: 180,
      maxBudgetCny: 500
    });
    assert.equal(mtOrder.ok, true);
    assert.equal(mtOrder.requiresHumanApproval, true);

    const overBudget = buildConsumerAppHandoff({
      appId: "taobao",
      action: "checkout",
      query: "显卡",
      estimatedAmountCny: 6999,
      maxBudgetCny: 500
    });
    assert.equal(overBudget.ok, false);
    assert.equal(overBudget.blockedByBudget, true);

    // 3. Disallowed dangerous schemes rejected
    assert.equal(validateHandoffUrl("javascript:alert(1)").ok, false);
    assert.equal(validateHandoffUrl("file:///etc/passwd").ok, false);

    // 4. Ecosystem catalog summary & one-click MCP installer writing standard mcp.json + Vault secret
    const catalog = listEcosystemCatalog();
    assert.equal(catalog.summary.channels, 10);
    assert.ok(catalog.summary.mailProviders >= 17);
    assert.ok(catalog.summary.officialAppsAndMcp >= 15);
    assert.ok(catalog.summary.consumerHandoffApps >= 22);

    const installed = installCatalogMcpConnector("amap_mcp", {
      envValues: { AMAP_MAPS_API_KEY: "test_amap_key" },
      vaultSecrets: { "amap.apiKey": "test_amap_key" },
      homeDir
    });
    assert.equal(installed.ok, true);
    assert.equal(installed.serverName, "amap-maps");
    const mcpDoc = JSON.parse(fs.readFileSync(installed.mcpFilePath, "utf8"));
    assert.equal(mcpDoc.mcpServers["amap-maps"].command, "npx");
    assert.equal(getPersonalVaultSecret("amap.apiKey", { homeDir }), "test_amap_key");
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
