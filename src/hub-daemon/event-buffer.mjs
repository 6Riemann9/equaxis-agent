import {
  DEFAULT_MAX_EVENT_BUFFER_SIZE,
  nowIso,
  sanitizeIdentifier,
  scrubValueSecrets
} from "./security-utils.mjs";

/**
 * 创建带全局单调递增游标（1 起步）的有界环形事件缓冲。
 */
export function createManagedEventBuffer(
  maxSize = DEFAULT_MAX_EVENT_BUFFER_SIZE,
  activeTokenResolver = () => ""
) {
  const capacity =
    Number.isInteger(maxSize) && maxSize >= 1 ? maxSize : DEFAULT_MAX_EVENT_BUFFER_SIZE;
  const entries = [];
  let nextCursor = 1;
  let latestCursor = 0;

  return {
    push(rawEvent) {
      const token = activeTokenResolver() || "";
      const cleaned = scrubValueSecrets(
        rawEvent && typeof rawEvent === "object" ? rawEvent : { data: rawEvent },
        token
      );
      const cursor = nextCursor;
      nextCursor += 1;
      latestCursor = cursor;
      const record = {
        ...cleaned,
        cursor,
        sessionId: sanitizeIdentifier(cleaned?.sessionId, ""),
        timestamp:
          typeof cleaned?.timestamp === "string" && cleaned.timestamp
            ? cleaned.timestamp
            : nowIso()
      };
      entries.push(record);
      while (entries.length > capacity) {
        entries.shift();
      }
      return record;
    },
    query({ sessionId = "", since = 0, limit = 200 } = {}) {
      const cleanSince = Number.isInteger(since) && since >= 0 ? since : 0;
      const cleanLimit =
        Number.isInteger(limit) && limit > 0
          ? Math.min(limit, capacity)
          : Math.min(200, capacity);
      if (entries.length === 0) {
        return {
          ok: true,
          events: [],
          latestCursor,
          oldestCursor: 0,
          gap: false,
          hasMore: false
        };
      }
      const oldestCursor = entries[0].cursor;
      const gap = cleanSince > 0 && cleanSince < oldestCursor - 1;
      const matched = entries.filter(
        (ev) => ev.cursor > cleanSince && (!sessionId || ev.sessionId === sessionId)
      );
      const hasMore = matched.length > cleanLimit;
      const events = hasMore ? matched.slice(0, cleanLimit) : matched;
      return {
        ok: true,
        events,
        latestCursor,
        oldestCursor,
        gap,
        hasMore
      };
    },
    getLatestCursor() {
      return latestCursor;
    }
  };
}
