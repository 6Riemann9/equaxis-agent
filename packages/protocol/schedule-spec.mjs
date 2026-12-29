export const EVERY_INTERVAL_RE = /^every\s+(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/i;
export const ONE_SHOT_AT_RE =
  /^at\s+(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/i;
export const ONE_SHOT_IN_RE =
  /^in\s+(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i;

const MAX_RELATIVE_DELAY_MS = 365 * 86_400_000;

/**
 * 解析 `in <N>s|m|h|d` 相对延迟表达式为毫秒数；不匹配、非正整数或超过 365 天时返回 null。
 */
export function parseRelativeDelayMs(schedule) {
    const match = ONE_SHOT_IN_RE.exec(String(schedule ?? "").trim());
    if (!match)
        return null;
    const amount = Number(match[1]);
    if (!Number.isSafeInteger(amount) || amount <= 0)
        return null;
    const unit = match[2].toLowerCase();
    let ms;
    if (unit.startsWith("d"))
        ms = amount * 86_400_000;
    else if (unit.startsWith("h"))
        ms = amount * 3_600_000;
    else if (unit.startsWith("m"))
        ms = amount * 60_000;
    else
        ms = amount * 1000;
    if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_RELATIVE_DELAY_MS)
        return null;
    return ms;
}

/**
 * 解析 `at <ISO-8601>` 一次性绝对时间表达式（必须携带 `Z` 或 `±HH:MM` 时区后缀，严校验日历合法性，拒绝 `2026-02-30` 等溢出日期）。
 */
export function parseOneShotAtMs(schedule) {
    const match = ONE_SHOT_AT_RE.exec(String(schedule ?? "").trim());
    if (!match)
        return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] !== undefined ? Number(match[6]) : 0;
    const millis = match[7] !== undefined ? Number(match[7].padEnd(3, "0")) : 0;
    const tz = match[8].toUpperCase();
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
        return null;
    }
    let offsetMinutes = 0;
    if (tz !== "Z") {
        const sign = tz[0] === "-" ? -1 : 1;
        const tzHour = Number(tz.slice(1, 3));
        const tzMin = Number(tz.slice(4, 6));
        if (tzHour > 14 || tzMin > 59 || (tzHour === 14 && tzMin > 0)) {
            return null;
        }
        offsetMinutes = sign * (tzHour * 60 + tzMin);
    }
    // 校验本地日历年月日合法性（避免 2 月 30 日静默进位到 3 月）
    const checkDate = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millis));
    if (
        checkDate.getUTCFullYear() !== year ||
        checkDate.getUTCMonth() !== month - 1 ||
        checkDate.getUTCDate() !== day ||
        checkDate.getUTCHours() !== hour ||
        checkDate.getUTCMinutes() !== minute ||
        checkDate.getUTCSeconds() !== second
    ) {
        return null;
    }
    const utcMs = checkDate.getTime() - offsetMinutes * 60_000;
    return Number.isFinite(utcMs) ? utcMs : null;
}

/** 判断表达式是否为一次性调度（`at <ISO>` 或 `in <N>...`）。 */
export function isOneShotSchedule(schedule) {
    return parseOneShotAtMs(schedule) !== null || parseRelativeDelayMs(schedule) !== null;
}

/**
 * 将一次性时间表达式归一化为绝对 `at <ISO-UTC>` 字符串（便于持久化后不随重启漂移）。
 * 传入非一次性或非法表达式时返回 null。
 */
export function normalizeOneShotSchedule(schedule, now = new Date()) {
    const atMs = parseOneShotAtMs(schedule);
    if (atMs !== null) {
        return `at ${new Date(atMs).toISOString()}`;
    }
    const delayMs = parseRelativeDelayMs(schedule);
    if (delayMs !== null) {
        const baseMs = now instanceof Date ? now.getTime() : Date.parse(String(now));
        if (!Number.isFinite(baseMs))
            return null;
        return `at ${new Date(baseMs + delayMs).toISOString()}`;
    }
    return null;
}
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
 * 校验定时任务表达式（支持标准 5 段式 Cron、`every <N>s|m|h` 间隔，及可选的一次性 `at <ISO>` / `in <N>s|m|h|d`）。
 */
export function isValidScheduleExpression(expr, { allowOneShot = true } = {}) {
    const trimmed = String(expr ?? "").trim();
    if (!trimmed)
        return false;
    if (parseEveryIntervalMs(trimmed) !== null || parseCronExpression(trimmed) !== null) {
        return true;
    }
    if (allowOneShot && isOneShotSchedule(trimmed)) {
        return true;
    }
    return false;
}
export function validateScheduleExpression(expr, { allowOneShot = true } = {}) {
    const trimmed = String(expr ?? "").trim();
    if (!trimmed) {
        return { ok: false, error: "Schedule expression cannot be empty" };
    }
    if (isValidScheduleExpression(trimmed, { allowOneShot })) {
        return { ok: true };
    }
    const oneShotHint = allowOneShot ? ', or one-shot ("at 2026-12-29T15:00:00+08:00" / "in 15m")' : "";
    return {
        ok: false,
        error: `Invalid schedule "${trimmed}": expected a 5-field cron expression (e.g. "0 9 * * 1-5"), interval (e.g. "every 30m")${oneShotHint}`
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
 * 判断定时任务在当前时刻是否到期（支持 5 段 Cron、`every <N>s|m|h` 与已归一化的 `at <ISO>` 一次性调度）。
 * 注意：相对延迟 `in <N>...` 必须在创建落盘前经 `normalizeOneShotSchedule` 固化为 `at <ISO>`，直接传入时返回 false 以防漂移。
 */
export function isScheduleDue(schedule, now = new Date(), lastRunAt) {
    const atMs = parseOneShotAtMs(schedule);
    if (atMs !== null) {
        if (lastRunAt && Number.isFinite(Date.parse(lastRunAt)))
            return false;
        return now.getTime() >= atMs;
    }
    if (parseRelativeDelayMs(schedule) !== null) {
        return false;
    }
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
    const atMs = parseOneShotAtMs(schedule);
    if (atMs !== null) {
        if (lastRunAt && Number.isFinite(Date.parse(lastRunAt)))
            return null;
        return new Date(atMs).toISOString();
    }
    const delayMs = parseRelativeDelayMs(schedule);
    if (delayMs !== null) {
        if (lastRunAt && Number.isFinite(Date.parse(lastRunAt)))
            return null;
        return new Date(now.getTime() + delayMs).toISOString();
    }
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
