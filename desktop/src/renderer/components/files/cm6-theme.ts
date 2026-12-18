/**
 * CodeMirror 6 三套品牌主题（暮墨 obsidian / 瓷青 celadon / 宣纸 atelier）配色与语法高亮定义。
 * 编辑器外框绑定 Equaxis CSS 令牌变量，语法高亮对齐 PR #259 OKLCH 双标色板。
 */

import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import type { BrandThemeId } from "@shared/protocol";

interface Cm6SyntaxPalette {
  dark: boolean;
  keyword: string;
  string: string;
  number: string;
  comment: string;
  fn: string;
  type: string;
  variable: string;
  property: string;
  operator: string;
  tag: string;
  regexp: string;
  invalid: string;
  activeLineBg: string;
  selectionBg: string;
  matchBg: string;
  jumpLineBg: string;
}

const PALETTES: Record<BrandThemeId, Cm6SyntaxPalette> = {
  obsidian: {
    dark: true,
    keyword: "#C49BF8",
    string: "#7ACB91",
    number: "#EDC277",
    comment: "#869092",
    fn: "#89BEFF",
    type: "#7BD1BE",
    variable: "#E3E7E7",
    property: "#9ECDFF",
    operator: "#93DDCC",
    tag: "#F99CA1",
    regexp: "#F6D596",
    invalid: "#FEB1B5",
    activeLineBg: "rgba(220, 226, 226, 0.045)",
    selectionBg: "rgba(123, 209, 190, 0.24)",
    matchBg: "rgba(123, 209, 190, 0.16)",
    jumpLineBg: "rgba(123, 209, 190, 0.20)"
  },
  celadon: {
    dark: false,
    keyword: "#6D35B8",
    string: "#196144",
    number: "#8E5A14",
    comment: "#646C71",
    fn: "#1D516E",
    type: "#1D6878",
    variable: "#192026",
    property: "#286383",
    operator: "#286383",
    tag: "#9A2C32",
    regexp: "#8D4E07",
    invalid: "#AD3E41",
    activeLineBg: "rgba(40, 99, 131, 0.055)",
    selectionBg: "rgba(40, 99, 131, 0.18)",
    matchBg: "rgba(40, 99, 131, 0.13)",
    jumpLineBg: "rgba(40, 99, 131, 0.17)"
  },
  atelier: {
    dark: false,
    keyword: "#7A3B9E",
    string: "#1C6142",
    number: "#8D5B11",
    comment: "#6C6861",
    fn: "#2A5AAB",
    type: "#266466",
    variable: "#1F1D19",
    property: "#9D4219",
    operator: "#9D4219",
    tag: "#942337",
    regexp: "#8D4E07",
    invalid: "#A83747",
    activeLineBg: "rgba(157, 66, 25, 0.055)",
    selectionBg: "rgba(157, 66, 25, 0.18)",
    matchBg: "rgba(157, 66, 25, 0.13)",
    jumpLineBg: "rgba(157, 66, 25, 0.17)"
  }
};

function createChromeTheme(palette: Cm6SyntaxPalette): Extension {
  return EditorView.theme(
    {
      "&": {
        height: "100%",
        width: "100%",
        backgroundColor: "var(--bg-input)",
        color: "var(--text-primary)",
        fontFamily: "var(--font-code)",
        fontSize: "var(--font-code-size)",
        outline: "none"
      },
      "&.cm-focused": {
        outline: "none"
      },
      ".cm-scroller": {
        overflow: "auto",
        fontFamily: "var(--font-code)",
        fontSize: "var(--font-code-size)",
        lineHeight: "1.6",
        fontVariantLigatures: "none"
      },
      ".cm-content": {
        padding: "12px 14px",
        caretColor: "var(--accent-primary)"
      },
      ".cm-line": {
        padding: "0"
      },
      ".cm-gutters": {
        backgroundColor: "var(--bg-chrome)",
        color: "var(--text-muted)",
        borderRight: "1px solid var(--border-subtle)",
        userSelect: "none"
      },
      ".cm-lineNumbers .cm-gutterElement": {
        padding: "0 8px 0 12px",
        minWidth: "42px",
        fontVariantNumeric: "tabular-nums"
      },
      ".cm-foldGutter .cm-gutterElement": {
        padding: "0 4px 0 2px",
        color: "var(--text-muted)",
        cursor: "pointer"
      },
      ".cm-activeLineGutter": {
        backgroundColor: palette.activeLineBg,
        color: "var(--text-primary)"
      },
      ".cm-activeLine": {
        backgroundColor: palette.activeLineBg
      },
      ".cm-cursor, .cm-dropCursor": {
        borderLeftColor: "var(--accent-primary)",
        borderLeftWidth: "2px"
      },
      "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
        {
          backgroundColor: palette.selectionBg
        },
      ".cm-selectionMatch": {
        backgroundColor: palette.matchBg,
        borderRadius: "2px"
      },
      ".cm-matchingBracket, .cm-nonmatchingBracket": {
        backgroundColor: palette.matchBg,
        outline: "1px solid var(--border-focus)",
        borderRadius: "2px"
      },
      ".cm-equaxis-jump-line": {
        backgroundColor: palette.jumpLineBg,
        transition: "background-color 0.35s ease"
      },
      ".cm-panels": {
        backgroundColor: "var(--bg-chrome)",
        color: "var(--text-primary)",
        borderColor: "var(--border-subtle)"
      },
      ".cm-panels.cm-panels-top": {
        borderBottom: "1px solid var(--border-subtle)"
      },
      ".cm-panels.cm-panels-bottom": {
        borderTop: "1px solid var(--border-subtle)"
      },
      ".cm-search": {
        padding: "6px 10px",
        fontSize: "11.5px",
        fontFamily: "var(--font-ui)",
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: "4px 6px"
      },
      ".cm-search input.cm-textfield": {
        backgroundColor: "var(--bg-surface)",
        color: "var(--text-primary)",
        border: "1px solid var(--border-subtle)",
        borderRadius: "6px",
        padding: "2px 7px",
        fontSize: "11.5px",
        fontFamily: "var(--font-code)"
      },
      ".cm-search input.cm-textfield:focus": {
        outline: "none",
        borderColor: "var(--border-focus)"
      },
      ".cm-search button.cm-button": {
        backgroundImage: "none",
        backgroundColor: "var(--bg-surface)",
        color: "var(--text-secondary)",
        border: "1px solid var(--border-subtle)",
        borderRadius: "6px",
        padding: "2px 8px",
        fontSize: "11px",
        cursor: "pointer"
      },
      ".cm-search button.cm-button:hover": {
        backgroundColor: "var(--bg-hover)",
        color: "var(--text-primary)"
      },
      ".cm-search label": {
        display: "inline-flex",
        alignItems: "center",
        gap: "3px",
        color: "var(--text-secondary)",
        fontSize: "11px"
      },
      ".cm-search button[name=close]": {
        backgroundColor: "transparent",
        border: "none",
        color: "var(--text-muted)",
        fontSize: "15px",
        cursor: "pointer"
      },
      ".cm-searchMatch": {
        backgroundColor: palette.matchBg,
        outline: "1px solid var(--border-focus)",
        borderRadius: "2px"
      },
      ".cm-searchMatch.cm-searchMatch-selected": {
        backgroundColor: palette.selectionBg
      },
      ".cm-foldPlaceholder": {
        backgroundColor: "var(--bg-surface)",
        color: "var(--text-muted)",
        border: "1px solid var(--border-subtle)",
        borderRadius: "4px",
        padding: "0 5px",
        margin: "0 2px"
      },
      ".cm-tooltip": {
        backgroundColor: "var(--bg-elevated)",
        border: "1px solid var(--border-strong)",
        borderRadius: "8px",
        color: "var(--text-primary)",
        boxShadow: "var(--shadow-popover)"
      }
    },
    { dark: palette.dark }
  );
}

function createSyntaxHighlight(palette: Cm6SyntaxPalette): Extension {
  const style = HighlightStyle.define([
    { tag: [t.keyword, t.modifier, t.controlKeyword, t.moduleKeyword, t.operatorKeyword], color: palette.keyword },
    { tag: [t.string, t.special(t.string), t.inserted], color: palette.string },
    { tag: [t.number, t.bool, t.null, t.atom, t.constant(t.name)], color: palette.number },
    { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: palette.comment, fontStyle: "italic" },
    { tag: [t.function(t.variableName), t.function(t.propertyName), t.labelName], color: palette.fn },
    { tag: [t.typeName, t.className, t.namespace, t.macroName], color: palette.type },
    { tag: [t.variableName, t.self], color: palette.variable },
    { tag: [t.propertyName, t.attributeName], color: palette.property },
    { tag: [t.operator, t.punctuation, t.separator, t.bracket], color: palette.operator },
    { tag: [t.tagName, t.deleted], color: palette.tag },
    { tag: [t.regexp, t.escape], color: palette.regexp },
    { tag: [t.heading], color: palette.fn, fontWeight: "600" },
    { tag: [t.strong], fontWeight: "600" },
    { tag: [t.emphasis], fontStyle: "italic" },
    { tag: [t.link, t.url], color: palette.type, textDecoration: "underline" },
    { tag: [t.invalid], color: palette.invalid, textDecoration: "underline wavy" }
  ]);
  return syntaxHighlighting(style);
}

const THEME_CACHE = new Map<BrandThemeId, Extension>();

/** 返回与 Equaxis 品牌主题 1:1 对应的 CodeMirror 6 完整外观与语法高亮扩展。 */
export function getCm6BrandThemeExtension(brandTheme: BrandThemeId): Extension {
  const resolved: BrandThemeId =
    brandTheme === "celadon" || brandTheme === "atelier" ? brandTheme : "obsidian";
  let ext = THEME_CACHE.get(resolved);
  if (!ext) {
    const palette = PALETTES[resolved];
    ext = [createChromeTheme(palette), createSyntaxHighlight(palette)];
    THEME_CACHE.set(resolved, ext);
  }
  return ext;
}
