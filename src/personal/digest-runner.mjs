import { readPersonalProfile } from "./profile-store.mjs";
import { listPersonalTodos } from "./todo-store.mjs";
import { listReminders } from "./reminder-store.mjs";
import { appendInboxItem, listInboxItems } from "./inbox-store.mjs";
import { checkStandingGrant } from "./standing-grants.mjs";
import { listWatchers } from "../hub-daemon/watcher-pool.mjs";
import { notifyUser } from "../user-notifier.mjs";

function formatDayKey(date) {
  const d = date instanceof Date ? date : new Date(date);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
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
  const dayKey = formatDayKey(nowDate);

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
        title,
        body: markdown.slice(0, 1600),
        urgency: "normal",
        category: "digest",
        deliveryMode: notifyOptions.deliveryMode ?? "digest_later",
        dedupKey
      },
      {
        homeDir,
        ...notifyOptions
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
