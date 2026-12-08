export const EVERY_INTERVAL_RE =
  /^every\s+(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/i;

export interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

/**
 * 解析 `every <N>s|m|h` 间隔表达式为毫秒数；不匹配或非正整数时返回 null。
 */
export function parseEveryIntervalMs(schedule: string): number | null {
  const match = EVERY_INTERVAL_RE.exec(String(schedule ?? "").trim());
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = match[2].toLowerCase();
  if (unit.startsWith("h")) return amount * 3_600_000;
  if (unit.startsWith("m")) return amount * 60_000;
  return amount * 1000;
}

function parseCronField(
  raw: string,
  min: number,
  max: number,
  normalizeValue?: (v: number) => number
): { values: Set<number>; wildcard: boolean } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const wildcard = trimmed === "*";
  const values = new Set<number>();
  const parts = trimmed.split(",");

  for (const part of parts) {
    const token = part.trim();
    if (!token) return null;

    const slashParts = token.split("/");
    if (slashParts.length > 2) return null;

    const rangePart = slashParts[0];
    let step = 1;
    if (slashParts.length === 2) {
      if (!/^\d+$/.test(slashParts[1])) return null;
      step = Number(slashParts[1]);
      if (!Number.isInteger(step) || step <= 0) return null;
    }

    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const bounds = rangePart.split("-");
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) {
        return null;
      }
      start = Number(bounds[0]);
      end = Number(bounds[1]);
      if (start < min || end > max || start > end) return null;
    } else {
      if (!/^\d+$/.test(rangePart)) return null;
      const single = Number(rangePart);
      if (single < min || single > max) return null;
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
export function parseCronExpression(expr: string): ParsedCron | null {
  const fields = String(expr ?? "").trim().split(/\s+/);
  if (fields.length !== 5) return null;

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
export function isValidScheduleExpression(expr: string): boolean {
  const trimmed = String(expr ?? "").trim();
  if (!trimmed) return false;
  return parseEveryIntervalMs(trimmed) !== null || parseCronExpression(trimmed) !== null;
}

export function validateScheduleExpression(expr: string): { ok: true } | { ok: false; error: string } {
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
