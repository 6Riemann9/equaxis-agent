import {
  enMessages,
  MESSAGES,
  zhMessages,
  type I18nKey,
  type LocaleSchema
} from "./locales";

export type Locale = "zh" | "en";
export type { I18nKey, LocaleSchema };
export { enMessages, MESSAGES, zhMessages };

export type TranslateVars = Record<string, string | number>;

export type TranslatorFn = ((key: I18nKey, vars?: TranslateVars) => string) & {
  readonly locale: Locale;
};

let readLocaleHook: () => Locale = () => "zh";

/**
 * 由全局 Store 模块在初始化阶段注册响应式语言读取 Hook，避免 `i18n.ts` 反向静态依赖 React/Store。
 */
export function registerLocaleHook(hook: () => Locale): void {
  readLocaleHook = hook;
}

/** 规范化语言标识，非 `"en"` 值统一回退至 `"zh"` */
export function normalizeLocale(locale?: string | null): Locale {
  return locale === "en" ? "en" : "zh";
}

/**
 * 按指定语言与键名获取词条，并替换 `{var}` 占位插值变量。
 */
export function translate(
  locale: Locale,
  key: I18nKey,
  vars?: TranslateVars
): string {
  const safeLocale = normalizeLocale(locale);
  const dict = MESSAGES[safeLocale] ?? MESSAGES.zh;
  let value: string = dict[key] ?? MESSAGES.zh[key] ?? String(key);
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      value = value.replaceAll(`{${k}}`, String(v));
    }
  }
  return value;
}

const translatorCache = new Map<Locale, TranslatorFn>();

/**
 * 创建绑定特定语言的轻量翻译器函数（同一语言返回稳定引用，附带只读 `locale` 字段）。
 */
export function createTranslator(locale: Locale = "zh"): TranslatorFn {
  const safeLocale = normalizeLocale(locale);
  const cached = translatorCache.get(safeLocale);
  if (cached) return cached;

  const fn = ((key: I18nKey, vars?: TranslateVars) =>
    translate(safeLocale, key, vars)) as ((
    key: I18nKey,
    vars?: TranslateVars
  ) => string) & { locale: Locale };
  Object.defineProperty(fn, "locale", {
    value: safeLocale,
    enumerable: true,
    writable: false
  });
  translatorCache.set(safeLocale, fn);
  return fn;
}

/**
 * React 组件级双语翻译 Hook：自动订阅当前桌面语言状态（可通过 `overrideLocale` 显式覆盖）。
 */
export function useT(overrideLocale?: Locale): TranslatorFn {
  const storeLocale = readLocaleHook();
  const effectiveLocale =
    overrideLocale === "en" || overrideLocale === "zh"
      ? overrideLocale
      : normalizeLocale(storeLocale);
  return createTranslator(effectiveLocale);
}

/**
 * 为携带既有双语字段（如 `labelZh`/`labelEn`）的外部协议元数据对象按语言取值。
 */
export function selectByLocale<T>(locale: Locale, zhValue: T, enValue: T): T {
  return normalizeLocale(locale) === "zh" ? zhValue : enValue;
}
