import assert from "node:assert/strict";
import test from "node:test";
import { RISK } from "#protocol/permission";
import { shouldScanToolOutput } from "#protocol/prompt-injection";
import { classifyToolCall } from "../src/policy.mjs";
import { createToolCatalog } from "../src/tool-catalog.mjs";

test("M34 ecosystem-apps policy enforces approval for MCP install, IoT control, and consumer checkout/payment", () => {
  assert.equal(classifyToolCall("ecosystem_catalog", { action: "list" }).risk, RISK.LOW);
  const install = classifyToolCall("ecosystem_catalog", { action: "install_mcp", appId: "amap_mcp" });
  assert.equal(install.risk, RISK.HIGH);
  assert.equal(install.approval, true);

  assert.equal(classifyToolCall("app_connector", { app: "amap", action: "poi_search" }).risk, RISK.LOW);
  const iot = classifyToolCall("app_connector", { app: "home_assistant", action: "call_service" });
  assert.equal(iot.risk, RISK.HIGH);
  assert.equal(iot.approval, true);

  assert.equal(classifyToolCall("consumer_app_handoff", { appId: "meituan", action: "search" }).risk, RISK.LOW);
  const pay = classifyToolCall("consumer_app_handoff", { appId: "meituan", action: "place_order" });
  assert.equal(pay.risk, RISK.HIGH);
  assert.equal(pay.approval, true);

  assert.equal(classifyToolCall("mail_accounts", { action: "unified_inbox" }).risk, RISK.LOW);

  // External apps & unified mail MUST stay scanned for indirect prompt injection
  assert.equal(shouldScanToolOutput("app_connector"), true);
  assert.equal(shouldScanToolOutput("mail_accounts"), true);
});

test("M34 tool catalog discovers domestic & global ecosystem tools via Chinese and English intents", () => {
  const catalog = createToolCatalog();
  assert.ok(catalog.search("美团 点外卖").some((t) => t.name === "consumer_app_handoff"));
  assert.ok(catalog.search("高德 滴答清单 语雀").some((t) => t.name === "app_connector"));
  assert.ok(catalog.search("163邮箱 gmail 统一收件箱").some((t) => t.name === "mail_accounts"));
  assert.ok(catalog.search("企业微信 qq机器人 生态市场").some((t) => t.name === "ecosystem_catalog"));
});
