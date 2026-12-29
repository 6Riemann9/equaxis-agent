import { resolveEquaxisHomeDir, resolvePersonalWorkspaceDir } from "#protocol/equaxis-paths";
import { readPersonalProfile } from "./profile-store.mjs";
import { listPersonalTodos } from "./todo-store.mjs";
import { listReminders } from "./reminder-store.mjs";
import { appendInboxItem, listInboxItems } from "./inbox-store.mjs";
import { checkStandingGrant } from "./standing-grants.mjs";
import { listWatchers } from "../hub-daemon/watcher-pool.mjs";
import { notifyUser } from "../user-notifier.mjs";

function formatDayKey(date, timezone) {
  const d = date instanceof Date ? date : new Date(date);
  return getLocalClockInTimezone(d, timezone).dayKey;
}

/**
 * 聚合跨会话待办、24 小时内提醒、Watcher 监控动态、未读收件箱与可选邮件摘要，
 * 生成早间简报（morning）或晚间复盘（evening），落入 PA Inbox 并可选路由至飞书/系统通知。
 *
 * 若通过定时自动化无人值守调用，传入 `grantTaskId` 后会先强校验 Standing Grant 指纹与有效期。
 */
export async function generatePersonalDigest(
  {
    homeDir,
    kind = "morning",
    now = new Date(),
    mailHighlights = [],
    grantTaskId = "",
    grantSpec = null,
    spentTotalUsd = 0,
    deliver = false,
    notifyOptions = {}
  } = {}
) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const digestKind = kind === "evening" ? "evening" : "morning";

  if (grantTaskId) {
    const grantVerdict = checkStandingGrant(
      { homeDir, now: nowDate },
      { taskId: grantTaskId, currentSpec: grantSpec, spentTotalUsd }
    );
    if (!grantVerdict.active) {
      return {
        ok: false,
        blockedByGrant: true,
        reason: grantVerdict.reason ?? "standing_grant_inactive",
        grant: grantVerdict.grant ?? null
      };
    }
  }

  const profile = readPersonalProfile({ homeDir });
  const todos = listPersonalTodos({ homeDir });
  const reminders = listReminders({ homeDir });
  const unreadInbox = listInboxItems({ homeDir }, { unreadOnly: true, limit: 25 });
  const watchers = listWatchers({ homeDir });

  const nowMs = nowDate.getTime();
  const horizonMs = nowMs + 24 * 60 * 60 * 1000;
  const dayKey = formatDayKey(nowDate, profile.timezone);

  const openTodos = todos.filter((t) => t.lifecycle === "open" || t.lifecycle === "waiting_for_user" || t.lifecycle === "waiting_for_condition");
  const doneToday = todos.filter((t) => t.lifecycle === "done" && typeof t.completedAt === "string" && t.completedAt.startsWith(dayKey));
  const upcomingReminders = reminders.filter((r) => {
    if (r.status !== "pending") return false;
    const dueMs = Date.parse(r.dueAt ?? "");
    return Number.isFinite(dueMs) && dueMs <= horizonMs;
  });
  const watcherUpdates = unreadInbox.filter((i) => i.kind === "watcher");
  const safeMails = Array.isArray(mailHighlights) ? mailHighlights.slice(0, 10) : [];

  const title =
    digestKind === "morning"
      ? `早间简报 · ${dayKey}`
      : `晚间复盘 · ${dayKey}`;

  const sections = [];
  sections.push(
    digestKind === "morning"
      ? `${profile.preferredAddress || "你好"}，这是 ${dayKey} 的个人晨报摘要：`
      : `${profile.preferredAddress || "你好"}，这是 ${dayKey} 的晚间复盘总结：`
  );

  if (digestKind === "evening") {
    sections.push(`### 今日已完成待办（${doneToday.length}）`);
    if (doneToday.length === 0) {
      sections.push("- 今日暂无标记完成的待办");
    } else {
      for (const t of doneToday.slice(0, 10)) sections.push(`- [x] ${t.title}`);
    }
  }

  sections.push(`### 进行中与待跟进事项（${openTodos.length}）`);
  if (openTodos.length === 0) {
    sections.push("- 当前没有未完成个人待办");
  } else {
    for (const t of openTodos.slice(0, 10)) {
      const tag = t.lifecycle !== "open" ? ` [${t.lifecycle}]` : "";
      sections.push(`- [ ] ${t.title}${tag}`);
    }
  }

  sections.push(`### 24 小时内提醒（${upcomingReminders.length}）`);
  if (upcomingReminders.length === 0) {
    sections.push("- 未来 24 小时暂无到期提醒");
  } else {
    for (const r of upcomingReminders.slice(0, 8)) {
      sections.push(`- ⏰ ${r.title}（${r.dueAt}）`);
    }
  }

  if (safeMails.length > 0) {
    sections.push(`### 关键邮件动态（${safeMails.length}）`);
    for (const m of safeMails) {
      const warn = m?.injectionScan?.suspicious ? " ⚠️[含疑似注入文本已隔离]" : "";
      sections.push(`- ✉️ ${String(m.subject ?? "(无主题)")} — ${String(m.from ?? "未知发件人")}${warn}`);
    }
  }

  if (watcherUpdates.length > 0 || watchers.length > 0) {
    sections.push(`### 监控变化（${watcherUpdates.length} 条未读 / ${watchers.length} 个监控项）`);
    if (watcherUpdates.length === 0) {
      sections.push("- 所有监控源无新增变化");
    } else {
      for (const w of watcherUpdates.slice(0, 6)) {
        sections.push(`- 👁️ ${w.title}`);
      }
    }
  }

  const markdown = sections.join("\n");
  const dedupKey = `digest:${digestKind}:${dayKey}`;
  const inboxRes = await appendInboxItem(
    { homeDir, now: nowDate },
    {
      kind: "digest",
      title,
      body: markdown,
      deliveryMode: "digest_later",
      dedupKey
    }
  );

  let notification = null;
  if (deliver) {
    notification = await notifyUser(
      {
        projectRoot: resolvePersonalWorkspaceDir(homeDir),
        home: resolveEquaxisHomeDir(homeDir),
        now: nowDate,
        ...notifyOptions
      },
      {
        title,
        body: markdown.slice(0, 1600),
        urgency: "normal",
        category: "digest",
        deliveryMode: notifyOptions.deliveryMode ?? "digest_later",
        dedupKey
      }
    );
  }

  return {
    ok: true,
    kind: digestKind,
    dayKey,
    title,
    markdown,
    stats: {
      openTodos: openTodos.length,
      doneToday: doneToday.length,
      upcomingReminders: upcomingReminders.length,
      watcherUpdates: watcherUpdates.length,
      mailHighlights: safeMails.length
    },
    inboxItem: inboxRes.item,
    deduplicated: inboxRes.deduplicated,
    notification
  };
}

const DEFAULT_DIGEST_POLL_MS = 60_000;
const DIGEST_FIRE_WINDOW_MINUTES = 15;

function parseHhMmToMinutes(hhmm) {
  const m = String(hhmm ?? "").trim().match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function getLocalClockInTimezone(nowDate, timezone) {
  const tz = typeof timezone === "string" && timezone.trim() ? timezone.trim() : "UTC";
  let parts;
  try {
    parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false
    }).formatToParts(nowDate);
  } catch {
    // catch-ok: invalid timezone falls back safely to UTC
    parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false
    }).formatToParts(nowDate);
  }
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hour = Number(map.hour === "24" ? 0 : map.hour);
  const minute = Number(map.minute);
  return {
    dayKey: `${map.year}-${map.month}-${map.day}`,
    minutesOfDay: hour * 60 + minute
  };
}

/**
 * 单次定时简报巡检：仅在主节点且命中 `profile.digestSchedule.morning / evening` 窗口时生成一次，
 * 依托 `inbox-store` `dedupKey = digest:<kind>:<dayKey>` 保证重启或重入零重复投递、零 LLM 成本。
 */
export async function runScheduledDigestTick({
  homeDir,
  env = process.env,
  platform = process.platform,
  now = new Date(),
  deliver = true,
  windowMinutes = DIGEST_FIRE_WINDOW_MINUTES,
  onDigestGenerated,
  notifyOptions = {}
} = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const profile = readPersonalProfile({ homeDir, env, platform });
  if (profile.nodeRole !== "primary") {
    return { ok: true, skipped: "not_primary_node", generated: [] };
  }
  const clock = getLocalClockInTimezone(nowDate, profile.timezone);
  const scheduleTargets = [
    { kind: "morning", hhmm: profile.digestSchedule?.morning ?? "08:30" },
    { kind: "evening", hhmm: profile.digestSchedule?.evening ?? "21:30" }
  ];
  const existingInbox = listInboxItems({ homeDir, env, platform }, { kind: "digest", limit: 40 });
  const existingKeys = new Set(existingInbox.map((i) => String(i?.dedupKey ?? "")));

  const generated = [];
  for (const target of scheduleTargets) {
    const targetMin = parseHhMmToMinutes(target.hhmm);
    if (targetMin === null) continue;
    const diff = clock.minutesOfDay - targetMin;
    if (diff < 0 || diff >= windowMinutes) continue;
    const dedupKey = `digest:${target.kind}:${clock.dayKey}`;
    if (existingKeys.has(dedupKey)) continue;

    const digest = await generatePersonalDigest({
      homeDir,
      kind: target.kind,
      now: nowDate,
      deliver,
      notifyOptions
    });
    if (digest.ok && !digest.deduplicated) {
      existingKeys.add(dedupKey);
      generated.push(digest);
      if (typeof onDigestGenerated === "function") {
        try {
          await onDigestGenerated(digest);
        } catch {
          // catch-ok: IM broadcast error must not break digest loop
        }
      }
    }
  }

  return { ok: true, dayKey: clock.dayKey, generated };
}

/**
 * 启动 Hub Daemon 内置早晚简报自动轮询器（与 Reminder / Watcher / Agent Task 队列隔离）。
 */
export function startDigestLoop({
  homeDir,
  env = process.env,
  platform = process.platform,
  intervalMs = DEFAULT_DIGEST_POLL_MS,
  deliver = true,
  nowImpl = () => new Date(),
  onDigestGenerated,
  notifyOptions = {}
} = {}) {
  const safeInterval = Number.isFinite(intervalMs) && intervalMs >= 500 ? Math.floor(intervalMs) : DEFAULT_DIGEST_POLL_MS;
  let running = null;
  let stopped = false;

  const tick = () => {
    if (stopped || running) return;
    running = runScheduledDigestTick({
      homeDir,
      env,
      platform,
      now: nowImpl(),
      deliver,
      onDigestGenerated,
      notifyOptions
    })
      .catch((err) => {
        console.warn("[Equaxis Digest] loop tick failed:", err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        running = null;
      });
  };

  const timer = setInterval(tick, safeInterval);
  timer.unref?.();
  tick();

  return async () => {
    stopped = true;
    clearInterval(timer);
    await running;
  };
}
