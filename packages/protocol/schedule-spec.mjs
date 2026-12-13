export const EVERY_INTERVAL_RE = /^every\s+(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/i;
/**
 * 解析 `every <N>s|m|h` 间隔表达式为毫秒数；不匹配或非正整数时返回 null。
 */
export function parseEveryIntervalMs(schedule) {
    const match = EVERY_INTERVAL_RE.exec(String(schedule ?? "").trim());
    if (!match)
        return null;
    const amount = Number(match[1]);
    if (!Number.isFinite(amount) || amount <= 0)
        return null;
    const unit = match[2].toLowerCase();
    if (unit.startsWith("h"))
        return amount * 3_600_000;
    if (unit.startsWith("m"))
        return amount * 60_000;
    return amount * 1000;
}
function parseCronField(raw, min, max, normalizeValue) {
    const trimmed = raw.trim();
    if (!trimmed)
        return null;
    const wildcard = trimmed === "*";
    const values = new Set();
    const parts = trimmed.split(",");
    for (const part of parts) {
        const token = part.trim();
        if (!token)
            return null;
        const slashParts = token.split("/");
        if (slashParts.length > 2)
            return null;
        const rangePart = slashParts[0];
        let step = 1;
        if (slashParts.length === 2) {
            if (!/^\d+$/.test(slashParts[1]))
                return null;
            step = Number(slashParts[1]);
            if (!Number.isInteger(step) || step <= 0)
                return null;
        }
        let start;
        let end;
        if (rangePart === "*") {
            start = min;
            end = max;
        }
        else if (rangePart.includes("-")) {
            const bounds = rangePart.split("-");
            if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) {
                return null;
            }
            start = Number(bounds[0]);
            end = Number(bounds[1]);
            if (start < min || end > max || start > end)
                return null;
        }
        else {
            if (!/^\d+$/.test(rangePart))
                return null;
            const single = Number(rangePart);
            if (single < min || single > max)
                return null;
            start = single;
            // Cron `n/step` 语义从 n 开始按步长持续到上限，单值 `n` 仅取自身
            end = slashParts.length === 2 ? max : single;
        }
        for (let v = start; v <= end; v += step) {
            values.add(normalizeValue ? normalizeValue(v) : v);
        }
    }
    return values.size > 0 ? { values, wildcard } : null;
}
/**
 * 解析标准 5 段 Cron 表达式（分 时 日 月 周，支持 `*`、`*\/n`、`a-b`、`a,b` 与周日 `0`/`7` 等价）。
 */
export function parseCronExpression(expr) {
    const fields = String(expr ?? "").trim().split(/\s+/);
    if (fields.length !== 5)
        return null;
    const minuteField = parseCronField(fields[0], 0, 59);
    const hourField = parseCronField(fields[1], 0, 23);
    const domField = parseCronField(fields[2], 1, 31);
    const monthField = parseCronField(fields[3], 1, 12);
    const dowField = parseCronField(fields[4], 0, 7, (v) => (v === 7 ? 0 : v));
    if (!minuteField || !hourField || !domField || !monthField || !dowField) {
        return null;
    }
    return {
        minutes: minuteField.values,
        hours: hourField.values,
        daysOfMonth: domField.values,
        months: monthField.values,
        daysOfWeek: dowField.values,
        domWildcard: domField.wildcard,
        dowWildcard: dowField.wildcard
    };
}
/**
 * 校验定时任务表达式（支持标准 5 段式 Cron 或 `every <N>s|m|h` 间隔）。
 */
export function isValidScheduleExpression(expr) {
    const trimmed = String(expr ?? "").trim();
    if (!trimmed)
        return false;
    return parseEveryIntervalMs(trimmed) !== null || parseCronExpression(trimmed) !== null;
}
export function validateScheduleExpression(expr) {
    const trimmed = String(expr ?? "").trim();
    if (!trimmed) {
        return { ok: false, error: "Schedule expression cannot be empty" };
    }
    if (isValidScheduleExpression(trimmed)) {
        return { ok: true };
    }
    return {
        ok: false,
        error: `Invalid schedule "${trimmed}": expected a 5-field cron expression (e.g. "0 9 * * 1-5") or interval (e.g. "every 30m")`
    };
}
function cronMatchesDay(cron, date) {
    const month = date.getMonth() + 1;
    if (!cron.months.has(month))
        return false;
    const domMatch = cron.daysOfMonth.has(date.getDate());
    const dowMatch = cron.daysOfWeek.has(date.getDay());
    if (cron.domWildcard && cron.dowWildcard)
        return true;
    if (cron.domWildcard)
        return dowMatch;
    if (cron.dowWildcard)
        return domMatch;
    // 标准 Vixie Cron：日与周均受限时满足其一即可触发
    return domMatch || dowMatch;
}
function cronMatchesDate(cron, date) {
    return (cronMatchesDay(cron, date) &&
        cron.hours.has(date.getHours()) &&
        cron.minutes.has(date.getMinutes()));
}
function isSameLocalMinute(left, right) {
    return (left.getFullYear() === right.getFullYear() &&
        left.getMonth() === right.getMonth() &&
        left.getDate() === right.getDate() &&
        left.getHours() === right.getHours() &&
        left.getMinutes() === right.getMinutes());
}
/**
 * 判断定时任务在当前时刻是否到期（支持 5 段 Cron 与 `every <N>s|m|h`）。
 */
export function isScheduleDue(schedule, now = new Date(), lastRunAt) {
    const intervalMs = parseEveryIntervalMs(schedule);
    if (intervalMs !== null) {
        if (!lastRunAt)
            return true;
        const lastMs = Date.parse(lastRunAt);
        if (!Number.isFinite(lastMs))
            return true;
        return now.getTime() - lastMs >= intervalMs;
    }
    const cron = parseCronExpression(schedule);
    if (!cron)
        return false;
    if (!cronMatchesDate(cron, now))
        return false;
    if (lastRunAt) {
        const lastMs = Date.parse(lastRunAt);
        if (Number.isFinite(lastMs)) {
            const lastDate = new Date(lastMs);
            if (isSameLocalMinute(lastDate, now) || lastMs > now.getTime()) {
                return false;
            }
        }
    }
    return true;
}
/**
 * 计算定时任务下一次预计触发时间的 ISO 字符串。
 */
export function computeNextRunAt(schedule, now = new Date(), lastRunAt) {
    const intervalMs = parseEveryIntervalMs(schedule);
    if (intervalMs !== null) {
        const baseMs = lastRunAt && Number.isFinite(Date.parse(lastRunAt))
            ? Math.max(now.getTime(), Date.parse(lastRunAt) + intervalMs)
            : now.getTime() + intervalMs;
        return new Date(baseMs).toISOString();
    }
    const cron = parseCronExpression(schedule);
    if (!cron)
        return null;
    // 从下一整分钟开始向前搜索最多 4 年（覆盖闰年 2 月 29 日）
    const cursor = new Date(now.getTime());
    cursor.setSeconds(0, 0);
    cursor.setMinutes(cursor.getMinutes() + 1);
    const maxLimitMs = now.getTime() + 4 * 366 * 86_400_000;
    while (cursor.getTime() <= maxLimitMs) {
        if (!cronMatchesDay(cron, cursor)) {
            cursor.setHours(0, 0, 0, 0);
            cursor.setDate(cursor.getDate() + 1);
            continue;
        }
        if (!cron.hours.has(cursor.getHours())) {
            cursor.setMinutes(0, 0, 0);
            cursor.setHours(cursor.getHours() + 1);
            continue;
        }
        if (!cron.minutes.has(cursor.getMinutes())) {
            cursor.setMinutes(cursor.getMinutes() + 1);
            continue;
        }
        return cursor.toISOString();
    }
    return null;
}
