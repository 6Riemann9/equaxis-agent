import fs from "node:fs";
import path from "node:path";
import { resolveEquaxisHomeDir, resolvePersonalHomeDir, resolvePersonalWorkspaceDir } from "#protocol/equaxis-paths";
import { acquireFileLease } from "#protocol/file-lease";
import { appendInboxItem } from "../personal/inbox-store.mjs";
import { claimDueReminders } from "../personal/reminder-store.mjs";
import { notifyUser } from "../user-notifier.mjs";

const DEFAULT_REMINDER_POLL_MS = 1000;

/**
 * 独立零阻塞 Reminder 派发轨：
 * - 独立锁文件（与 AgentTaskQueue 的 `schedule-runner.lock` 物理分离），长耗时模型调度绝不阻塞准点提醒；
 * - 0 LLM 调用、0 预算门槛：模型服务宕机或余额耗尽时提醒依然准点送达；
 * - 每次触发先落盘 PA Inbox，再按主动性分级（`interrupt_now` / `digest_later` / `silent_log`）决定是否实时打扰。
 */
export async function dispatchDueReminders({
  homeDir,
  env = process.env,
  platform = process.platform,
  now = new Date(),
  localOnly = false,
  dispatch,
  ui,
  notifyImpl = notifyUser
} = {}) {
  const personalHome = resolvePersonalHomeDir(homeDir, env, platform);
  const lockFile = path.join(personalHome, ".reminder-dispatcher.lock");
  fs.mkdirSync(personalHome, { recursive: true, mode: 0o700 });
  const release = acquireFileLease(lockFile, { staleTtlMs: 60_000 });
  if (!release) return [];

  try {
    const dueList = await claimDueReminders({ homeDir, env, platform, now });
    if (dueList.length === 0) return [];
    const personalWs = resolvePersonalWorkspaceDir(homeDir, env, platform);
    const equaxisHome = resolveEquaxisHomeDir(homeDir, env, platform);
    const dispatched = [];

    for (const rem of dueList) {
      const dedupKey = `${rem.id}#${rem.claimedFireSeq}`;
      const body = rem.note ? `${rem.title}\n${rem.note}` : rem.title;
      let inboxResult = null;
      try {
        inboxResult = await appendInboxItem(
          { homeDir, env, platform, now },
          {
            kind: "reminder",
            title: rem.title,
            body: rem.note || rem.title,
            deliveryMode: rem.deliveryMode,
            dedupKey,
            relatedId: rem.id,
            sourceRef: rem.sourceRef
          }
        );
      } catch (err) {
        console.warn(
          "[Equaxis Reminder] failed to append inbox item:",
          rem.id,
          err instanceof Error ? err.message : String(err)
        );
      }

      let notifyResult = { ok: true, route: rem.deliveryMode };
      if (rem.deliveryMode === "interrupt_now") {
        try {
          notifyResult = await notifyImpl(
            { projectRoot: personalWs, home: equaxisHome, now: now instanceof Date ? now : new Date(now), localOnly, dispatch, ui },
            {
              title: rem.title,
              body,
              urgency: "normal",
              category: "reminder",
              deliveryMode: rem.deliveryMode,
              dedupKey
            }
          );
        } catch (err) {
          notifyResult = {
            ok: false,
            error: err instanceof Error ? err.message : String(err)
          };
        }
      }

      dispatched.push({
        id: rem.id,
        title: rem.title,
        deliveryMode: rem.deliveryMode,
        claimedFireSeq: rem.claimedFireSeq,
        inboxItemId: inboxResult?.item?.id ?? null,
        notifyResult
      });
    }
    return dispatched;
  } finally {
    release();
  }
}

/**
 * 启动独立 Reminder 轮询器（与 `startScheduleLoop` 完全解耦，互不阻塞）。
 */
export function startReminderLoop({
  homeDir,
  env = process.env,
  platform = process.platform,
  intervalMs = DEFAULT_REMINDER_POLL_MS,
  localOnly = false,
  dispatch,
  ui,
  notifyImpl = notifyUser
} = {}) {
  const safeInterval = Number.isFinite(intervalMs) && intervalMs >= 200 ? Math.floor(intervalMs) : DEFAULT_REMINDER_POLL_MS;
  let running = null;
  let stopped = false;

  const tick = () => {
    if (stopped || running) return;
    running = dispatchDueReminders({ homeDir, env, platform, now: new Date(), localOnly, dispatch, ui, notifyImpl })
      .catch((err) => {
        console.warn("[Equaxis Reminder] loop tick failed:", err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        running = null;
      });
  };

  const timer = setInterval(tick, safeInterval);
  timer.unref?.();
  // 启动后立即检查一次是否有休眠/重启期间刚到期的提醒
  tick();

  return async () => {
    stopped = true;
    clearInterval(timer);
    await running;
  };
}
