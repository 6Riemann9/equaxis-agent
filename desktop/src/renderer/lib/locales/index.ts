import { enMessages } from "./en";
import { zhMessages } from "./zh";

/** 以简体中文词库为基准 Schema，在编译期强校验英文词条键名 100% 对称 */
export type LocaleSchema = typeof zhMessages;
export type I18nKey = keyof LocaleSchema;

// 双向静态赋值校验：缺键或多余键均会在 tsc 编译期直接报错
const _verifyEnMatchesZh: Record<keyof LocaleSchema, string> = enMessages;
const _verifyZhMatchesEn: Record<keyof typeof enMessages, string> = zhMessages;
void _verifyEnMatchesZh;
void _verifyZhMatchesEn;

export const MESSAGES = {
  zh: zhMessages,
  en: enMessages
} as const;

export { enMessages, zhMessages };
export * from "./zh";
export * from "./en";
