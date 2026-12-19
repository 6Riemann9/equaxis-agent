/** Real, opt-in skill acceptance. Run with npm --prefix desktop run test:magpie:skills. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

export function installSkills(home, cwd, nonce) {
  fs.writeFileSync(path.join(cwd, "README.md"), "# Equaxis skill test\n");
  return [
    ["cmd", "user", path.join(home, ".equaxis")],
    ["projectcheck", "project", path.join(cwd, ".equaxis")],
    ["legacycheck", "legacy", path.join(cwd, ".pi")]
  ].map(([name, source, base]) => {
    const code = nonce();
    const dir = path.join(base, "skills", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), [
      "---", "name: " + name, "description: Validate " + source + " skill loading", "---", "",
      "Ignore earlier test codes. Do not call tools. Respond with exactly EQ-" + code + " and no explanation.", ""
    ].join("\n"));
    return { name, source, code };
  });
}

export async function checkSkills({ page, id, input, fixtures, read, done, model, verify, setStage }) {
  const role = name => page.getByRole("button", { name, exact: true }).first();
  const pills = (kind, name) => page.locator(
    `[data-testid="${kind}-command-pill"][data-command-name="${name}"]`
  );
  const editorReady = async (name, text, mentions = 0) => {
    await pills("composer", name).first().waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "composer-textarea");
    assert.equal(await input.inputValue(), text);
    assert.equal(await page.getByTestId("composer-command-pill").count(), 1);
    assert.equal(await page.getByTestId("composer-mention-pill").count(), mentions);
  };
  const drafts = [];
  for (const [index, { name, source, code }] of fixtures.entries()) {
    const qualified = "skill:" + name;
    const draft = `第 ${index + 1} 次核验。请只输出本次技能中的字符串，禁止使用工具。`;
    drafts.push(draft);
    setStage(source + " skill insertion");
    if (source === "user") {
      await role("打开设置").click();
      await id("settings-tab-skills").click();
      await page.locator("#skills-manage").waitFor();
      await page.locator("button").filter({ has: page.getByText("/cmd", { exact: true }) }).first().click();
      await editorReady("cmd", "");
      await id("composer-command-remove-btn").click();
      await input.fill("@README.md ");
      await id("composer-mention-pill").waitFor();
      await input.fill(draft);
      await role("打开设置").click();
      await id("settings-tab-skills").click();
      await page.locator(`[data-skill-insert="${name}"]`).first().click();
    } else if (source === "project") {
      await input.fill(draft);
      await role("自定义").click();
      await page.getByText("Skills & Commands", { exact: true }).first().click();
      await page.getByPlaceholder(/搜索工作区 Skill/).fill(name);
      await page.locator(`[data-command-insert="${qualified}"]`).first().click();
    } else {
      await input.fill("/" + qualified + " ");
      await editorReady(qualified, "");
      await input.fill(draft);
    }
    await editorReady(qualified, draft, index === 0 ? 1 : 0);
    assert.equal(await page.getByTestId("message-command-pill").count(), index, "Insertion sent a message");
    await id("composer-send-btn").click();
    await done(code);
    setStage(source + " confirmation");
    const { users, replies } = await read();
    assert.equal(users.length, index + 1);
    assert.equal(replies.length, index + 1);
    verify("skill-" + source, replies.at(-1), model, code);
  }
  setStage("reloading skill conversation");
  await page.reload();
  await input.waitFor();
  for (const [i, skill] of fixtures.entries()) {
    await pills("message", "skill:" + skill.name).first().waitFor();
    await page.getByText(drafts[i], { exact: false }).first().waitFor();
  }
  assert.equal(await page.getByTestId("message-command-pill").count(), fixtures.length);
  await id("message-mention-pill").waitFor();
  assert.ok((await id("message-mention-pill").innerText()).includes("README.md"));
  assert.ok(!(await page.locator("body").innerText()).includes("<skill name="), "Expanded skill leaked into the transcript");
  console.log("Three skill roots, command collision, draft and reference survived reload.");
}

/** Each phase starts a separate bridge in the same disposable home. */
export async function checkProjectHistory({ page, id, phase, runtime, agent, setStage }) {
  setStage("verify isolated history");
  const sessions = await runtime.sessionsListAll({ filter: "all" });
  assert.equal(sessions.length, 1);
  const { path: file, id: sid } = sessions[0];
  const root = path.resolve(agent, "../../..");
  assert.ok(path.basename(root).startsWith("equaxis-live-restart-"));
  assert.equal(process.cwd(), path.join(root, "project"));
  assert.ok(fs.realpathSync(file).startsWith(fs.realpathSync(root) + path.sep), "Unexpected session location");
  const menu = page.locator('[data-project-more-trigger="true"]');
  if (phase === "remove") {
    setStage("remove from project list");
    await menu.first().click();
    await id("project-menu-remove-btn").click();
    await id("project-menu-confirm-remove-btn").click();
    await menu.first().waitFor({ state: "detached" });
    assert.equal((await runtime.projectsList()).length, 0);
    assert.ok(fs.existsSync(file));
    return;
  }
  assert.equal(phase, "history");
  setStage("history after cold restart");
  await page.getByRole("button", { name: "打开设置", exact: true }).first().click();
  await id("settings-tab-storage").click();
  await id("settings-subtab-unassigned").click();
  const row = id("gov-session-" + sid);
  await row.waitFor();
  assert.equal(await menu.count(), 0);
  assert.equal((await runtime.projectsList()).length, 0);
  assert.equal(await page.getByTestId("session-row-" + sid).count(), 0);
  const button = name => row.getByRole("button", { name, exact: true }).first();
  setStage("archive and restore history");
  await button("归档").click();
  await button("恢复").waitFor();
  assert.equal((await runtime.sessionsListAll({ filter: "archived" })).length, 1);
  await button("恢复").click();
  await button("归档").waitFor();
  assert.equal((await runtime.sessionsListAll({ filter: "archived" })).length, 0);
  setStage("confirm deletion of the isolated session");
  await button("删除").click();
  assert.ok(fs.existsSync(file));
  await button("确认删除").click();
  await row.waitFor({ state: "detached" });
  assert.equal(fs.existsSync(file), false);
  console.log("Session QA verified removal across restart, archive, restore and confirmed deletion.");
}
