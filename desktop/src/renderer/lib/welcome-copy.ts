/** 欢迎文案适用的工作台模式 */
export type WelcomeMode = "chat" | "code";

/** 欢迎文案语言环境 */
export type WelcomeLocale = "zh" | "en";

/** 一天中的四个时段分类 */
export type DayPeriod = "morning" | "afternoon" | "evening" | "lateNight";

/** 自动检测时段切换的轮询间隔（毫秒） */
export const DAY_PERIOD_REFRESH_MS = 60_000;

/**
 * 按早 / 午 / 晚 / 深夜四档划分的克制工坊风欢迎词库。
 * 在保持 Equaxis 冷静聚焦气质的前提下，随时间与会话轻量轮换。
 */
export const WELCOME_GREETINGS: Record<
  WelcomeMode,
  Record<DayPeriod, Record<WelcomeLocale, readonly string[]>>
> = {
  chat: {
    morning: {
      zh: ["早安，先从哪里聊起？", "晨光正好，先理清哪件事？", "新的一天，先抛个想法吧。"],
      en: [
        "Morning. Where shall we begin?",
        "Fresh morning. What's first on your mind?",
        "New day. Start with any thought."
      ]
    },
    afternoon: {
      zh: ["午后安好，先从哪里聊起？", "思路就位，随时可以开始。", "慢下来，把想法说出来。"],
      en: [
        "Good afternoon. Where shall we begin?",
        "Whenever you're ready, let's think it through.",
        "Take a breath. What's on your mind?"
      ]
    },
    evening: {
      zh: ["晚上好，想先聊聊什么？", "趁着安静，把问题拆清楚。", "先从哪里聊起？"],
      en: [
        "Good evening. What shall we explore?",
        "A quiet evening to think clearly.",
        "Where shall we begin?"
      ]
    },
    lateNight: {
      zh: ["夜深了，还想琢磨哪件事？", "静夜思路清，说说看。", "还在忙？先从这一件聊起。"],
      en: [
        "Late night. What's still on your mind?",
        "Quiet hours. Let's think it through.",
        "Still up? Start with one thought."
      ]
    }
  },
  code: {
    morning: {
      zh: ["早安，准备写点什么？", "趁着清爽，先落哪一笔？", "工作区就绪，从哪块动工？"],
      en: [
        "Morning. Ready when you are.",
        "Clear morning. What's first to craft?",
        "Workspace ready. Where do we start?"
      ]
    },
    afternoon: {
      zh: ["准备写点什么？", "先推进哪一块改动？", "代码就绪，从哪一行起？"],
      en: [
        "Ready when you are.",
        "Which change comes next?",
        "Code ready. Where shall we begin?"
      ]
    },
    evening: {
      zh: ["晚上好，还想收尾哪一块？", "静下心来，打磨哪段代码？", "准备写点什么？"],
      en: [
        "Good evening. What shall we refine?",
        "Quiet evening. What are we crafting?",
        "Ready when you are."
      ]
    },
    lateNight: {
      zh: ["夜深了，先搞定这一处改动？", "深夜工坊，准备写点什么？", "把最后这一块收干净吧。"],
      en: [
        "Late night. One clean change at a time.",
        "Midnight bench. Ready when you are.",
        "Let's wrap up this piece cleanly."
      ]
    }
  }
};

const WELCOME_PLACEHOLDERS: Record<WelcomeMode, Record<WelcomeLocale, string>> = {
  chat: {
    zh: "说个想法，或者随便聊聊…",
    en: "Share a thought, or start anywhere…"
  },
  code: {
    zh: "描述改动，@ 引用文件，/ 调用命令…",
    en: "Describe a change, @ for files, / for commands…"
  }
};

/**
 * 根据本地时间判定当前所处的早 / 午 / 晚 / 深夜时段。
 *
 * @param date 用于判断小时数的日期对象，默认为当前时刻
 */
export function resolveDayPeriod(date: Date = new Date()): DayPeriod {
  const hour = date.getHours();
  if (hour >= 5 && hour < 12) return "morning";
  if (hour >= 12 && hour < 18) return "afternoon";
  if (hour >= 18 && hour < 23) return "evening";
  return "lateNight";
}

/**
 * 返回指定模式与语言下的克制风格输入框占位提示语。
 *
 * @param mode 模式（chat | code）
 * @param locale 语言（zh | en）
 */
export function getWelcomePlaceholder(mode: WelcomeMode, locale: WelcomeLocale): string {
  return WELCOME_PLACEHOLDERS[mode][locale];
}

/**
 * 对种子字符串执行确定性 FNV-1a 32-bit 哈希，保证同会话内欢迎语稳定不跳动。
 *
 * @param seed 种子字符串
 */
export function hashWelcomeSeed(seed: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * 基于模式、语言、当前时段和会话种子挑选一句稳定的欢迎大标题。
 */
export function pickWelcomeGreeting(options: {
  mode: WelcomeMode;
  locale: WelcomeLocale;
  sessionId?: string | null;
  fallbackSeed?: string;
  period?: DayPeriod;
  now?: Date;
}): string {
  const { mode, locale, sessionId, fallbackSeed, period, now } = options;
  const resolvedPeriod = period ?? resolveDayPeriod(now);
  const pool = WELCOME_GREETINGS[mode][resolvedPeriod][locale];
  const sessionKey = (sessionId && sessionId.trim()) || fallbackSeed || "default";
  const rawSeed = `${mode}:${resolvedPeriod}:${sessionKey}`;
  return pool[hashWelcomeSeed(rawSeed) % pool.length];
}

let fallbackSeedSeq = 0;

/**
 * 为尚未持久化 sessionId 的临时欢迎语槽位生成稳定前缀随机种子（优先 WebCrypto）。
 */
export function createFallbackGreetingSeed(prefix: string): string {
  const cryptoObj = typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    const bytes = new Uint8Array(4);
    cryptoObj.getRandomValues(bytes);
    const suffix = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${prefix}-${Date.now()}-${suffix}`;
  }
  fallbackSeedSeq += 1;
  return `${prefix}-${Date.now()}-${fallbackSeedSeq.toString(36)}`;
}

/** 欢迎语跨会话防连续重复追踪器 */
export interface GreetingRotationTracker {
  assigned: Map<string, number>;
  lastIndexByBucket: Map<string, number>;
}

const MAX_TRACKED_SESSIONS = 128;

/**
 * 创建跨会话欢迎语防连撞分配追踪器，保证同会话稳定不变、新建会话顺序防重轮换。
 */
export function createGreetingRotationTracker(): GreetingRotationTracker {
  return {
    assigned: new Map(),
    lastIndexByBucket: new Map()
  };
}

const defaultGreetingTracker = createGreetingRotationTracker();

/**
 * 带防连续撞句记忆的欢迎大标题选取函数：
 * 同一 `sessionId`（或回退种子）在同时段内永远锁定同一索引；不同新会话在同桶内顺序推进，绝不连续重复。
 */
export function pickSessionWelcomeGreeting(
  options: {
    mode: WelcomeMode;
    locale: WelcomeLocale;
    sessionId?: string | null;
    fallbackSeed?: string;
    period?: DayPeriod;
    now?: Date;
  },
  tracker: GreetingRotationTracker = defaultGreetingTracker
): string {
  const { mode, locale, sessionId, fallbackSeed, period, now } = options;
  const resolvedPeriod = period ?? resolveDayPeriod(now);
  const pool = WELCOME_GREETINGS[mode][resolvedPeriod][locale];
  const sessionKey = (sessionId && sessionId.trim()) || fallbackSeed || "default";
  const bucketKey = `${mode}:${resolvedPeriod}`;
  const entryKey = `${bucketKey}:${sessionKey}`;

  const existing = tracker.assigned.get(entryKey);
  if (existing !== undefined) {
    return pool[existing % pool.length];
  }

  let nextIdx: number;
  if (tracker.lastIndexByBucket.has(bucketKey)) {
    const prevIdx = tracker.lastIndexByBucket.get(bucketKey) ?? 0;
    nextIdx = (prevIdx + 1) % pool.length;
  } else {
    nextIdx = hashWelcomeSeed(entryKey) % pool.length;
  }

  if (tracker.assigned.size >= MAX_TRACKED_SESSIONS) {
    const oldestKey = tracker.assigned.keys().next().value;
    if (oldestKey !== undefined) {
      tracker.assigned.delete(oldestKey);
    }
  }
  tracker.assigned.set(entryKey, nextIdx);
  tracker.lastIndexByBucket.set(bucketKey, nextIdx);
  return pool[nextIdx];
}
