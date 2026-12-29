import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadMainModule, repoRoot } from "./load-main.mjs";

const { DesktopRuntime } = await loadMainModule("desktop-runtime");

function createTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test("M35-3 DesktopRuntime paPersonalEcosystemAction manages sync key, 10 IM channels, 17 mail presets, watchers, digest, and encrypted backup", async (t) => {
  const tmpHome = createTempDir(t, "eqx-desktop-eco-home-");
  const defaultCwd = createTempDir(t, "eqx-desktop-eco-cwd-");
  const eqDir = path.join(tmpHome, ".equaxis");
  fs.mkdirSync(eqDir, { recursive: true });

  const runtime = new DesktopRuntime({
    repoRoot,
    defaultCwd,
    paHomeDir: tmpHome,
    piAgentHomeDir: path.join(eqDir, "agent"),
    settingsFile: path.join(eqDir, "desktop-settings.json"),
    uiStateFile: path.join(eqDir, "desktop-ui-state.json"),
    projectsFile: path.join(eqDir, "desktop-projects.json"),
    schedulesFile: path.join(eqDir, "desktop-schedules.json"),
    scheduleRunsFile: path.join(eqDir, "desktop-schedule-runs.json"),
    autoStartPaFleet: false,
    autoStartScheduleRunner: false,
    autoStartCompanionWorker: false
  });
  t.after(async () => {
    await runtime.dispose();
  });

  // 1) overview 返回 10 大 IM 渠道与 17 套邮箱预设
  const ov0 = await runtime.invokeRpc("paPersonalEcosystemAction", { action: "overview" });
  assert.equal(ov0.ok, true);
  assert.equal(ov0.channels.length, 10);
  assert.ok(ov0.mailPresets.length >= 17);
  assert.equal(ov0.syncKey.hasKey, false);

  // 2) 生成并轮换 E2E 同步密钥；overview 绝不回显 keyB64 明文
  const key1 = await runtime.invokeRpc("paPersonalEcosystemAction", { action: "sync_key_reveal", rotate: false });
  assert.equal(key1.ok, true);
  assert.equal(Buffer.from(key1.syncKey.keyB64, "base64").length, 32);
  assert.match(key1.syncKey.keyId, /^pk_/);

  const ov1 = await runtime.invokeRpc("paPersonalEcosystemAction", { action: "overview" });
  assert.equal(ov1.syncKey.hasKey, true);
  assert.equal(ov1.syncKey.keyId, key1.syncKey.keyId);
  assert.equal(JSON.stringify(ov1).includes(key1.syncKey.keyB64), false);

  // 3) 保存飞书渠道配置（密文入 Vault）+ 生成 6 位配对码
  const chSaved = await runtime.invokeRpc("paPersonalEcosystemAction", {
    action: "channel_save",
    channel: "feishu",
    enabled: true,
    config: { appId: "cli_desktop_m35" },
    secrets: { appSecret: "desktop-secret-do-not-leak-999" }
  });
  assert.equal(chSaved.ok, true);
  assert.equal(JSON.stringify(chSaved).includes("desktop-secret-do-not-leak-999"), false);
  const feishu = chSaved.overview.channels.find((c) => c.id === "feishu");
  assert.equal(feishu.enabled, true);
  assert.equal(feishu.secretStatus.appSecret, true);

  const pair = await runtime.invokeRpc("paPersonalEcosystemAction", {
    action: "channel_pair_create",
    channel: "feishu"
  });
  assert.equal(pair.ok, true);
  assert.match(pair.challenge.code, /^\d{6}$/);

  // 4) 绑定 QQ 邮箱并删除
  const mailSaved = await runtime.invokeRpc("paPersonalEcosystemAction", {
    action: "mail_account_save",
    provider: "qq_mail",
    email: "owner@qq.com",
    secret: "qq-auth-code-xyz-123"
  });
  assert.equal(mailSaved.ok, true);
  assert.equal(mailSaved.secretSaved, true);
  assert.equal(mailSaved.account.hasSecret, true);
  assert.equal(JSON.stringify(mailSaved).includes("qq-auth-code-xyz-123"), false);

  const mailDel = await runtime.invokeRpc("paPersonalEcosystemAction", {
    action: "mail_account_delete",
    id: mailSaved.account.id
  });
  assert.equal(mailDel.deleted, true);

  // 5) Watcher CRUD + 一键简报
  const wt = await runtime.invokeRpc("paPersonalEcosystemAction", {
    action: "watcher_create",
    name: "Equaxis Releases",
    kind: "rss",
    target: "https://github.com/6Riemann9/equaxis-agent/releases.atom"
  });
  assert.equal(wt.ok, true);
  assert.equal(wt.overview.watchers.length, 1);

  const wtDel = await runtime.invokeRpc("paPersonalEcosystemAction", {
    action: "watcher_delete",
    id: wt.watcher.id
  });
  assert.equal(wtDel.deleted, true);

  const dg = await runtime.invokeRpc("paPersonalEcosystemAction", {
    action: "digest_run",
    kind: "morning",
    deliver: true
  });
  assert.equal(dg.ok, true);
  assert.ok(dg.digest.title.includes("早间简报"));

  // 6) 主节点加密备份导出与还原
  const exported = await runtime.invokeRpc("paPersonalEcosystemAction", {
    action: "backup_export",
    passphrase: "strong-passphrase-2026",
    includeVault: true
  });
  assert.equal(exported.ok, true);
  assert.ok(exported.bundle.fileCount >= 1);

  const restored = await runtime.invokeRpc("paPersonalEcosystemAction", {
    action: "backup_restore",
    passphrase: "strong-passphrase-2026",
    bundle: exported.bundle,
    overwrite: true
  });
  assert.equal(restored.ok, true);
  assert.ok(restored.restored.restoredCount >= 1);
  assert.ok(restored.restored.files.length >= 1);
});
