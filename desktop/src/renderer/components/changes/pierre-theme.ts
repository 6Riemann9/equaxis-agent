/**
 * 将 Equaxis 三套 OKLCH 品牌主题（obsidian / celadon / atelier）注册为 @pierre/diffs 专属主题，
 * 并生成注入 Shadow DOM 的排版/语义变量覆盖样式。
 */

import { registerCustomTheme } from "@pierre/diffs";
import type { BrandThemeId } from "@shared/protocol";
import type { ThemeRegistration } from "shiki";

export type EquaxisPierreThemeName =
  | "equaxis-obsidian"
  | "equaxis-celadon"
  | "equaxis-atelier";

interface ThemePaletteSpec {
  name: EquaxisPierreThemeName;
  type: "dark" | "light";
  bg: string;
  fg: string;
  comment: string;
  keyword: string;
  string: string;
  number: string;
  fn: string;
  typeColor: string;
  property: string;
  tag: string;
  operator: string;
  addBg: string;
  delBg: string;
}

const SPECS: Record<BrandThemeId, ThemePaletteSpec> = {
  obsidian: {
    name: "equaxis-obsidian",
    type: "dark",
    bg: "#181C1C",
    fg: "#E3E7E7",
    comment: "#869092",
    keyword: "#C49BF8",
    string: "#7ACB91",
    number: "#EDC277",
    fn: "#89BEFF",
    typeColor: "#7BD1BE",
    property: "#9ECDFF",
    tag: "#F99CA1",
    operator: "#93DDCC",
    addBg: "rgba(122, 203, 145, 0.12)",
    delBg: "rgba(249, 156, 161, 0.13)"
  },
  celadon: {
    name: "equaxis-celadon",
    type: "light",
    bg: "#F2F7F9",
    fg: "#192026",
    comment: "#646C71",
    keyword: "#6D35B8",
    string: "#196144",
    number: "#8E5A14",
    fn: "#1D516E",
    typeColor: "#1D6878",
    property: "#286383",
    tag: "#9A2C32",
    operator: "#286383",
    addBg: "rgba(25, 97, 68, 0.09)",
    delBg: "rgba(154, 44, 50, 0.09)"
  },
  atelier: {
    name: "equaxis-atelier",
    type: "light",
    bg: "#F7F5EF",
    fg: "#1F1D19",
    comment: "#6C6861",
    keyword: "#7A3B9E",
    string: "#1C6142",
    number: "#8D5B11",
    fn: "#2A5AAB",
    typeColor: "#266466",
    property: "#9D4219",
    tag: "#942337",
    operator: "#9D4219",
    addBg: "rgba(28, 97, 66, 0.09)",
    delBg: "rgba(148, 35, 55, 0.09)"
  }
};

function buildTextMateTheme(spec: ThemePaletteSpec): ThemeRegistration {
  return {
    name: spec.name,
    type: spec.type,
    colors: {
      "editor.background": spec.bg,
      "editor.foreground": spec.fg
    },
    tokenColors: [
      {
        scope: ["comment", "punctuation.definition.comment"],
        settings: { foreground: spec.comment, fontStyle: "italic" }
      },
      {
        scope: [
          "keyword",
          "storage.type",
          "storage.modifier",
          "keyword.control",
          "keyword.operator.expression"
        ],
        settings: { foreground: spec.keyword }
      },
      {
        scope: ["string", "punctuation.definition.string", "markup.inserted"],
        settings: { foreground: spec.string }
      },
      {
        scope: ["constant.numeric", "constant.language", "constant.character"],
        settings: { foreground: spec.number }
      },
      {
        scope: ["entity.name.function", "support.function", "meta.function-call"],
        settings: { foreground: spec.fn }
      },
      {
        scope: ["entity.name.type", "entity.name.class", "support.type", "support.class"],
        settings: { foreground: spec.typeColor }
      },
      {
        scope: ["variable.other.property", "entity.other.attribute-name", "support.type.property-name"],
        settings: { foreground: spec.property }
      },
      {
        scope: ["entity.name.tag", "markup.deleted"],
        settings: { foreground: spec.tag }
      },
      {
        scope: ["keyword.operator", "punctuation.accessor"],
        settings: { foreground: spec.operator }
      }
    ]
  };
}

let registered = false;

/** 幂等注册 Equaxis 三套品牌 TextMate 主题至 @pierre/diffs 主题解析器。 */
export function ensureEquaxisPierreThemesRegistered(): void {
  if (registered) return;
  registered = true;
  for (const spec of Object.values(SPECS)) {
    const themeObj = buildTextMateTheme(spec);
    registerCustomTheme(spec.name, async () => themeObj, "textmate");
  }
}

/** 根据当前 Equaxis 品牌主题返回对应的 @pierre/diffs 主题名与明暗类型。 */
export function resolveEquaxisPierreTheme(brandTheme: BrandThemeId): {
  themeName: EquaxisPierreThemeName;
  themeType: "dark" | "light";
  unsafeCSS: string;
} {
  const key: BrandThemeId =
    brandTheme === "celadon" || brandTheme === "atelier" ? brandTheme : "obsidian";
  const spec = SPECS[key];
  const unsafeCSS = `
    :host {
      --diffs-font-family: var(--font-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
      --diffs-header-font-family: var(--font-ui, system-ui, sans-serif);
      --diffs-font-size: 12px;
      --diffs-line-height: 20px;
      --diffs-bg: ${spec.bg};
      --diffs-fg: ${spec.fg};
      --diffs-bg-addition: ${spec.addBg};
      --diffs-bg-deletion: ${spec.delBg};
    }
    [data-diffs] {
      border-radius: 0;
      margin: 0;
    }
  `;
  return {
    themeName: spec.name,
    themeType: spec.type,
    unsafeCSS
  };
}
