import {
  DEFAULT_MAX_EVENT_BUFFER_SIZE,
  nowIso,
  sanitizeIdentifier,
  scrubValueSecrets
} from "./security-utils.mjs";

/**
 * 固定容量 O(1) 环形数组实现，避免 `Array.prototype.shift()` 引发的 O(n) 数组搬移开销。
 */
class CircularBuffer {
  constructor(capacity) {
    this.capacity = capacity;
    this.slots = new Array(capacity);
    this.head = 0;
    this.count = 0;
  }

  get size() {
    return this.count;
  }

  peekOldest() {
    return this.count > 0 ? this.slots[this.head] : undefined;
  }

  at(offset) {
    if (offset < 0 || offset >= this.count) return undefined;
    return this.slots[(this.head + offset) % this.capacity];
  }

  push(item) {
    let evicted;
    if (this.count < this.capacity) {
      this.slots[(this.head + this.count) % this.capacity] = item;
      this.count += 1;
    } else {
      evicted = this.slots[this.head];
      this.slots[this.head] = item;
      this.head = (this.head + 1) % this.capacity;
    }
    return evicted;
  }

  shiftOldest() {
    if (this.count === 0) return undefined;
    const item = this.slots[this.head];
    this.slots[this.head] = undefined;
    this.head = (this.head + 1) % this.capacity;
    this.count -= 1;
    return item;
  }

  collectAfter(sinceCursor, limit) {
    if (this.count === 0 || limit <= 0) return { items: [], hasMore: false };
    let lo = 0;
    let hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.at(mid).cursor <= sinceCursor) lo = mid + 1;
      else hi = mid;
    }
    const available = this.count - lo;
    if (available <= 0) return { items: [], hasMore: false };
    const take = Math.min(available, limit);
    const items = new Array(take);
    for (let i = 0; i < take; i += 1) {
      items[i] = this.at(lo + i);
    }
    return { items, hasMore: available > take };
  }
}

/**
 * 创建按 `sessionId` 分区隔离、单调递增全局游标（1 起步）的有界 O(1) 环形事件缓冲。
 * 高频单会话突发写入仅淘汰自身分区历史，绝不挤掉其他低频会话的未消费事件；同时设全局总条数硬上限防 OOM。
 */
export function createManagedEventBuffer(
  maxSize = DEFAULT_MAX_EVENT_BUFFER_SIZE,
  activeTokenResolver = () => "",
  options = {}
) {
  const partitionCapacity =
    Number.isInteger(maxSize) && maxSize >= 1 ? maxSize : DEFAULT_MAX_EVENT_BUFFER_SIZE;
  const maxTotalEntries =
    Number.isInteger(options?.maxTotalEntries) && options.maxTotalEntries >= partitionCapacity
      ? options.maxTotalEntries
      : Math.max(partitionCapacity * 8, partitionCapacity);

  const partitions = new Map();
  let nextCursor = 1;
  let latestCursor = 0;
  let totalEntries = 0;
  let globalEvictedMaxCursor = 0;

  function getOrCreatePartition(key) {
    let part = partitions.get(key);
    if (!part) {
      part = { ring: new CircularBuffer(partitionCapacity), evictedMaxCursor: 0 };
      partitions.set(key, part);
    }
    return part;
  }

  function evictGlobalOverflowIfNeeded() {
    while (totalEntries > maxTotalEntries) {
      let victim = null;
      for (const part of partitions.values()) {
        if (part.ring.size === 0) continue;
        // 优先裁剪占地最多且最早的分区，避免高产会话通过总配额淘汰慢会话历史
        if (
          !victim ||
          part.ring.size > victim.ring.size ||
          (part.ring.size === victim.ring.size && part.ring.peekOldest().cursor < victim.ring.peekOldest().cursor)
        ) {
          victim = part;
        }
      }
      if (!victim) break;
      const dropped = victim.ring.shiftOldest();
      if (!dropped) break;
      totalEntries -= 1;
      if (dropped.cursor > victim.evictedMaxCursor) victim.evictedMaxCursor = dropped.cursor;
      if (dropped.cursor > globalEvictedMaxCursor) globalEvictedMaxCursor = dropped.cursor;
    }
  }

  function findGlobalOldestCursor() {
    let min = 0;
    for (const part of partitions.values()) {
      const oldest = part.ring.peekOldest();
      if (oldest && (min === 0 || oldest.cursor < min)) {
        min = oldest.cursor;
      }
    }
    return min;
  }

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
      const cleanSid = sanitizeIdentifier(cleaned?.sessionId, "");
      const record = {
        ...cleaned,
        cursor,
        sessionId: cleanSid,
        timestamp:
          typeof cleaned?.timestamp === "string" && cleaned.timestamp
            ? cleaned.timestamp
            : nowIso()
      };

      const part = getOrCreatePartition(cleanSid || "__global__");
      const overwritten = part.ring.push(record);
      if (overwritten) {
        if (overwritten.cursor > part.evictedMaxCursor) part.evictedMaxCursor = overwritten.cursor;
        if (overwritten.cursor > globalEvictedMaxCursor) globalEvictedMaxCursor = overwritten.cursor;
      } else {
        totalEntries += 1;
        evictGlobalOverflowIfNeeded();
      }
      return record;
    },
    query({ sessionId = "", since = 0, limit = 200 } = {}) {
      const cleanSince = Number.isInteger(since) && since >= 0 ? since : 0;
      const pageCap = sessionId ? partitionCapacity : maxTotalEntries;
      const cleanLimit =
        Number.isInteger(limit) && limit > 0
          ? Math.min(limit, pageCap)
          : Math.min(200, pageCap);

      if (sessionId) {
        const part = partitions.get(sessionId);
        if (!part || part.ring.size === 0) {
          const evictedCursor = part ? part.evictedMaxCursor : 0;
          return {
            ok: true,
            events: [],
            latestCursor,
            oldestCursor: 0,
            gap: cleanSince > 0 && evictedCursor > cleanSince,
            hasMore: false
          };
        }
        const oldestCursor = part.ring.peekOldest().cursor;
        const gap = cleanSince > 0 && part.evictedMaxCursor > cleanSince;
        const { items, hasMore } = part.ring.collectAfter(cleanSince, cleanLimit);
        return { ok: true, events: items, latestCursor, oldestCursor, gap, hasMore };
      }

      if (totalEntries === 0) {
        return {
          ok: true,
          events: [],
          latestCursor,
          oldestCursor: 0,
          gap: cleanSince > 0 && globalEvictedMaxCursor > cleanSince,
          hasMore: false
        };
      }

      const oldestCursor = findGlobalOldestCursor();
      const gap = cleanSince > 0 && globalEvictedMaxCursor > cleanSince;
      const matched = [];
      for (const part of partitions.values()) {
        if (part.ring.size === 0) continue;
        const { items } = part.ring.collectAfter(cleanSince, cleanLimit + 1);
        for (const ev of items) matched.push(ev);
      }
      matched.sort((a, b) => a.cursor - b.cursor);
      const hasMore = matched.length > cleanLimit;
      const events = hasMore ? matched.slice(0, cleanLimit) : matched;
      return { ok: true, events, latestCursor, oldestCursor, gap, hasMore };
    },
    getLatestCursor() {
      return latestCursor;
    }
  };
}
