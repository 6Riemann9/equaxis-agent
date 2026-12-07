import {
  enMessages,
  MESSAGES,
  zhMessages,
  type I18nKey,
  type LocaleSchema
} from "./locales";

export type Locale = "zh" | "en";
export type LocaleCode = Locale | (string & {});
export type { I18nKey, LocaleSchema };
export { enMessages, MESSAGES, zhMessages };

export type TranslateVars = Record<string, string | number>;

export type TranslatorFn<L extends string = Locale> = ((
  key: I18nKey,
  vars?: TranslateVars
) => string) & {
  readonly locale: L;
};

let readLocaleHook: () => LocaleCode = () => "zh";
const extraLocales = new Map<string, Partial<Record<I18nKey, string>>>();
const translatorCache = new Map<string, TranslatorFn<string>>();

/**
 * 由全局 Store 模块在初始化阶段注册响应式语言读取 Hook，避免 `i18n.ts` 反向静态依赖 React/Store。
 */
export function registerLocaleHook(hook: () => LocaleCode): void {
  readLocaleHook = hook;
}

/** 规范化内置语言标识，非 `"en"` 值统一回退至 `"zh"` */
export function normalizeLocale(locale?: string | null): Locale {
  return locale === "en" ? "en" : "zh";
}

function normalizeCustomLocaleKey(localeCode: string): string {
  return String(localeCode ?? "").trim().toLowerCase();
}

/**
 * 注册或更新第三方扩展语种词库（缺失键自动按 `en -> zh` 顺序回退，无需修改内置代码）。
 */
export function registerLocaleMessages(
  localeCode: string,
  messages: Partial<Record<I18nKey, string>>
): string {
  const key = normalizeCustomLocaleKey(localeCode);
  if (!key || key === "zh" || key === "en") {
    throw new Error(`Invalid extension locale code: "${localeCode}"`);
  }
  const existing = extraLocales.get(key) ?? {};
  extraLocales.set(key, { ...existing, ...messages });
  translatorCache.delete(key);
  return key;
}

/**
 * 注销动态注册的扩展语种词库。
 */
export function unregisterLocaleMessages(localeCode: string): boolean {
  const key = normalizeCustomLocaleKey(localeCode);
  translatorCache.delete(key);
  return extraLocales.delete(key);
}

/**
 * 列出当前已注册的内置与扩展语种标识。
 */
export function listRegisteredLocales(): string[] {
  return ["zh", "en", ...extraLocales.keys()];
}

function resolveActiveLocale(locale?: string | null): LocaleCode {
  const normalizedKey = normalizeCustomLocaleKey(locale ?? "");
  if (normalizedKey === "zh" || normalizedKey === "en") return normalizedKey;
  if (normalizedKey && extraLocales.has(normalizedKey)) return normalizedKey;
  return normalizeLocale(locale);
}

/**
 * 按指定语言与键名获取词条（扩展语种缺键时回退至英文/中文），并替换 `{var}` 占位插值变量。
 */
export function translate(
  locale: LocaleCode,
  key: I18nKey,
  vars?: TranslateVars
): string {
  const safeLocale = resolveActiveLocale(locale);
  const customDict = extraLocales.get(safeLocale);
  let value: string =
    customDict?.[key] ??
    (safeLocale === "en" || customDict ? MESSAGES.en[key] : MESSAGES.zh[key]) ??
    MESSAGES.zh[key] ??
    String(key);
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      value = value.replaceAll(`{${k}}`, String(v));
    }
  }
  return value;
}

/**
 * 创建绑定特定语言的轻量翻译器函数（同一语言返回稳定引用，附带只读 `locale` 字段）。
 */
export function createTranslator(locale?: Locale): TranslatorFn<Locale>;
export function createTranslator<L extends LocaleCode>(locale: L): TranslatorFn<L>;
export function createTranslator(locale: LocaleCode = "zh"): TranslatorFn<string> {
  const safeLocale = resolveActiveLocale(locale);
  const cached = translatorCache.get(safeLocale);
  if (cached) return cached;

  const fn = ((key: I18nKey, vars?: TranslateVars) =>
    translate(safeLocale, key, vars)) as ((
    key: I18nKey,
    vars?: TranslateVars
  ) => string) & { locale: string };
  Object.defineProperty(fn, "locale", {
    value: safeLocale,
    enumerable: true,
    writable: false
  });
  translatorCache.set(safeLocale, fn);
  return fn;
}

/**
 * React 组件级多语种翻译 Hook：自动订阅当前桌面语言状态，支持扩展语种平滑切换。
 */
export function useT(overrideLocale?: Locale): TranslatorFn<Locale>;
export function useT<L extends LocaleCode>(overrideLocale: L): TranslatorFn<L>;
export function useT(overrideLocale?: LocaleCode): TranslatorFn<string> {
  const storeLocale = readLocaleHook();
  const effectiveLocale =
    overrideLocale !== undefined && String(overrideLocale).trim()
      ? resolveActiveLocale(overrideLocale)
      : resolveActiveLocale(storeLocale);
  return createTranslator(effectiveLocale);
}

/**
 * 为携带既有双语字段（如 `labelZh`/`labelEn`）的外部协议元数据对象按语言取值。
 */
export function selectByLocale<T>(locale: LocaleCode, zhValue: T, enValue: T): T {
  const resolved = resolveActiveLocale(locale);
  return resolved === "zh" ? zhValue : enValue;
}
