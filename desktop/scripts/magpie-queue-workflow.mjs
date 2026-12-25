import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const nonce = () => randomBytes(5).toString("hex");
const prompt = code => "请不要使用工具。只输出大写字母 Q 和 " + code +
  " 用一个短横线连接的结果，不要有空格、引号或其他文字。";

function readMessages(agent) {
  const dir = path.join(agent, "sessions");
  return fs.readdirSync(dir, { recursive: true })
    .filter(name => name.endsWith(".jsonl"))
    .flatMap(name => fs.readFileSync(path.join(dir, name), "utf8").split(/\r?\n/))
    .filter(Boolean).map(line => JSON.parse(line).message).filter(Boolean);
}

/** Billable opt-in run. Never approve a tool request or operate on a user project. */
export async function checkQueue({ page, byId, openSettings, cwd, agent, model }) {
  const input = byId("composer-textarea");
  const dock = byId("composer-queue-dock");
  const controls = prefix => page.locator('[data-testid^="' + prefix + '"]');
  const hold = reason => page.locator('[data-testid="queue-state"][data-hold="' + reason + '"]').waitFor();
  const userMessages = () => readMessages(agent).filter(m => m.role === "user");
  const queuedCount = () => page.evaluate(async () =>
    (await window.equaxis.sessionPendingQueuesGet())
      .reduce((count, row) => count + row.snapshot.items.length, 0));

  await openSettings("general");
  const search = page.locator("input[aria-keyshortcuts]").first();
  await search.fill("queue");
  await search.press("Enter");
  await page.waitForFunction(() => document.activeElement?.id === "code-queue");
  await page.keyboard.press("Tab");
  const toggle = byId("queue-recovery-setting").getByRole("switch");
  assert.ok(await toggle.evaluate(el => document.activeElement === el), "Search lost keyboard focus");
  assert.equal(await toggle.getAttribute("aria-checked"), "true");
  await toggle.press("Space");
  await page.waitForFunction(async () => {
    const sw = document.querySelector('[data-testid="queue-recovery-setting"] [role="switch"]');
    return sw?.getAttribute("aria-checked") === "false" && !sw?.hasAttribute("disabled") &&
      (await window.equaxis.settingsGet()).code.recoverTextQueueOnReload === false;
  });
  await toggle.press("Space");
  await page.waitForFunction(async () => {
    const sw = document.querySelector('[data-testid="queue-recovery-setting"] [role="switch"]');
    return sw?.getAttribute("aria-checked") === "true" && !sw?.hasAttribute("disabled") &&
      (await window.equaxis.settingsGet()).code.recoverTextQueueOnReload === true;
  });
  await page.keyboard.press("Escape");

  const file = path.join(cwd, "sample.txt");
  await input.fill("请只用一次 write 工具，在项目根目录创建 sample.txt，文件只含 " +
    nonce() + " 和换行。不要使用其他工具或命令。完成后仅回复 已写入。");
  await byId("composer-send-btn").click();
  const approval = byId("inline-approvals-bar");
  await approval.waitFor({ timeout: 60000 });
  const details = await approval.innerText();
  assert.ok(details.startsWith("write\n") && details.includes("fs.workspace_mutation") &&
    details.split("\n").some(line => path.resolve(cwd, line) === file), "Unexpected tool request");

  const [first, second] = [nonce(), nonce()];
  for (const text of [prompt(second), "待编辑"]) {
    await input.fill(text);
    await byId("composer-queue-btn").click();
  }
  await controls("queue-move-up-").last().click();
  await controls("queue-edit-btn-").first().click();
  const editor = controls("queue-edit-input-");
  assert.equal(await editor.inputValue(), "待编辑");
  await editor.fill(prompt(first));
  await editor.press("Enter");
  await hold("editing");
  await page.waitForFunction(async () =>
    (await window.equaxis.sessionPendingQueuesGet())
      .reduce((count, row) => count + row.snapshot.items.length, 0) === 2);
  await byId("queue-toggle-pause").click();
  await byId("sidebar-new-session-btn").click();
  await dock.waitFor({ state: "hidden" });
  await controls("sidebar-bg-locate-").first().click();
  await dock.waitFor();
  await approval.getByRole("button", { name: /^(?:拒绝|Deny)$/ }).first().click();
  await hold("denied");
  await byId("composer-stop-btn").waitFor({ state: "hidden", timeout: 60000 });
  assert.equal(userMessages().length, 1);
  assert.ok(!fs.existsSync(file));

  await page.reload();
  await hold("restored");
  assert.equal(userMessages().length, 1);
  assert.equal(await queuedCount(), 2);
  await byId("queue-toggle-pause").click();
  for (const code of [first, second]) {
    await page.getByText("Q-" + code, { exact: true }).first().waitFor({ timeout: 80000 });
  }
  await dock.waitFor({ state: "hidden" });
  await byId("composer-stop-btn").waitFor({ state: "hidden" });
  assert.equal(await queuedCount(), 0);
  assert.ok(!fs.existsSync(file));
  const users = userMessages();
  assert.equal(users.length, 3, "Duplicate or missing queued message");
  const replies = readMessages(agent).filter(m => m.role === "assistant").slice(-2);
  for (const [index, code] of [first, second].entries()) {
    assert.ok(JSON.stringify(users[index + 1].content).includes(code));
    const reply = replies[index];
    assert.ok(reply.provider === "magpie" && reply.model === model && reply.usage.totalTokens > 0);
    assert.equal(reply.content.filter(c => c.type === "text").map(c => c.text).join("").trim(), "Q-" + code);
  }
  console.log(JSON.stringify({ provider: "magpie", model, denied: true, restored: 2, ordered: true,
    sent: users.length, remaining: await queuedCount(), tokens: replies.map(m => m.usage.totalTokens) }));
}
