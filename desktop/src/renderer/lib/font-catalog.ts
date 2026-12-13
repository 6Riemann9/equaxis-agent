import { isFontFamily } from "../../shared/fonts";

interface FontFaceInfo {
  family: string;
  fullName: string;
  postscriptName: string;
}

export interface InstalledFamily {
  family: string;
  zhName?: string;
  keywords: string;
  group: "chinese" | "mono" | "other";
}

// Family names returned by Chromium may be English even on a Chinese desktop.
const CHINESE_NAMES = new Map([
  ["Microsoft YaHei", "微软雅黑"], ["Microsoft YaHei UI", "微软雅黑 UI"],
  ["MiSans", "小米 MiSans"], ["Alibaba PuHuiTi 3.0", "阿里巴巴普惠体 3.0"],
  ["Source Han Sans SC", "思源黑体"], ["Source Han Serif SC", "思源宋体"],
  ["Noto Sans SC", "Noto Sans SC"], ["Noto Serif SC", "Noto Serif SC"],
  ["DengXian", "等线"], ["KaiTi", "楷体"], ["FangSong", "仿宋"],
  ["SimSun", "宋体"], ["NSimSun", "新宋体"], ["SimHei", "黑体"],
  ["LXGW WenKai Screen", "霞鹜文楷屏幕版"], ["LXGW WenKai", "霞鹜文楷"],
  ["PingFang SC", "苹方简"], ["Songti SC", "宋体简"], ["Kaiti SC", "楷体简"],
  ["Zhuque Fangsong (technical preview)", "朱雀仿宋（技术预览）"]
]);
const SYMBOL_ONLY = /^(?:Wingdings(?: [23])?|Webdings|Symbol|Marlett|Bookshelf Symbol 7|MS Outlook|MS Reference Specialty|MT Extra|HoloLens MDL2 Assets|Segoe (?:Fluent Icons|MDL2 Assets|UI (?:Emoji|Symbol)))$/i;
const MONO_NAME = /mono|consolas|cascadia code|courier|lucida console|menlo|fira code|source code pro|inconsolata|等宽/i;
const HAN = /\p{Script=Han}/u;

/** Group weights and styles by family, keeping localized face names searchable. */
export function collectFontFamilies(faces: readonly FontFaceInfo[]): InstalledFamily[] {
  const families = new Map<string, { family: string; aliases: Set<string> }>();
  for (const face of faces) {
    const family = face.family.trim();
    if (!isFontFamily(family) || SYMBOL_ONLY.test(family)) continue;
    const id = family.toLowerCase();
    const entry = families.get(id) ?? { family, aliases: new Set<string>() };
    entry.aliases.add(face.fullName);
    entry.aliases.add(face.postscriptName);
    families.set(id, entry);
  }
  return Array.from(families.values(), ({ family, aliases }) => {
    const names = [...aliases];
    const localized = names.filter((name) => HAN.test(name)).sort((a, b) => a.length - b.length)[0];
    const zhName = CHINESE_NAMES.get(family) ?? localized?.replace(/ (Regular|Normal|常规)$/i, "");
    return {
      family,
      zhName,
      keywords: [family.replace(/\s/g, ""), zhName, ...names].join(" "),
      group: MONO_NAME.test(family) ? "mono" : zhName || HAN.test(family) ? "chinese" : "other"
    };
  });
}

export async function readInstalledFamilies(): Promise<InstalledFamily[]> {
  const host = window as Window & { queryLocalFonts?: () => Promise<FontFaceInfo[]> };
  if (!host.queryLocalFonts) return [];
  // Keep only the names in memory. No font data is read or sent to a server.
  return collectFontFamilies(await host.queryLocalFonts());
}
