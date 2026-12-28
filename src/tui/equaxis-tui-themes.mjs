/**
 * Equaxis TUI 高定主题元数据、别名解析与用户 settings.json 主题持久化助手。
 */
import fs from "node:fs";
import path from "node:path";
import { visibleLength } from "../cli-terminal.mjs";

/** 内置 6 套高定主题元数据清单 */
export const EQUAXIS_BUILTIN_THEMES = Object.freeze([
  {
    id: "equaxis-twilight",
    alias: "twilight",
    label: "Twilight Ink（青岚暮色）",
    appearance: "dark",
    description: "默认深色 · 青岚薄荷点缀 · 柔和对比与通透工具框",
    swatches: ["#121621", "#7BD1BE", "#EDC277", "#89BEFF"]
  },
  {
    id: "equaxis-obsidian",
    alias: "obsidian",
    label: "01 暮墨温玉 · Obsidian（桌面暗色同源）",
    appearance: "dark",
    description: "对齐桌面端 01 暮墨温玉 · 温玉青强调、暖朱信号点与通透工具卡",
    swatches: ["#181C1C", "#7BD1BE", "#EDC277", "#F99CA1"]
  },
  {
    id: "equaxis-tokyo",
    alias: "tokyo",
    label: "Tokyo Night（东京夜岚）",
    appearance: "dark",
    description: "靛蓝与紫罗兰高定夜色 · 代码语义高亮鲜明",
    swatches: ["#1A1B26", "#7AA2F7", "#BB9AF7", "#73DACA"]
  },
  {
    id: "equaxis-nord",
    alias: "nord",
    label: "Nord Frost（极地冰蓝）",
    appearance: "dark",
    description: "低眩光冷灰冰蓝调 · 长时间编码护眼高对比",
    swatches: ["#2E3440", "#88C0D0", "#A3BE8C", "#EBCB8B"]
  },
  {
    id: "equaxis-celadon",
    alias: "celadon",
    label: "02 汝窑瓷青 · Celadon（桌面浅色同源）",
    appearance: "light",
    description: "对齐桌面端 02 汝窑瓷青 · 宋瓷石青主调与朱砂低眩光阅读体验",
    swatches: ["#F2F7F9", "#286383", "#196144", "#9A2C32"]
  },
  {
    id: "equaxis-paper",
    alias: "paper",
    label: "03 宣纸墨石 · Atelier（桌面暖纸同源）",
    appearance: "light",
    description: "对齐桌面端 03 宣纸墨石 · 棉纸底色与赤陶松烟炭墨质感",
    swatches: ["#F7F5EF", "#9D4219", "#1C6142", "#2A5AAB"]
  }
]);

/** Pi 上游内置基础主题 */
export const PI_SYSTEM_THEMES = Object.freeze([
  {
    id: "system",
    alias: "system",
    label: "System（跟随终端配色）",
    appearance: "auto",
    description: "自动读取终端前景色/背景色与 16 色 ANSI 调色板",
    swatches: []
  },
  {
    id: "dark",
    alias: "dark",
    label: "Classic Dark（经典暗色）",
    appearance: "dark",
    description: "经典原生默认暗色方案",
    swatches: []
  },
  {
    id: "light",
    alias: "light",
    label: "Classic Light（经典浅色）",
    appearance: "light",
    description: "经典原生默认浅色方案",
    swatches: []
  }
]);

const THEME_ALIAS_MAP = new Map([
  ["twilight", "equaxis-twilight"],
  ["equaxis-twilight", "equaxis-twilight"],
  ["obsidian", "equaxis-obsidian"],
  ["equaxis-obsidian", "equaxis-obsidian"],
  ["minimal", "equaxis-obsidian"],
  ["tokyo", "equaxis-tokyo"],
  ["tokyo-night", "equaxis-tokyo"],
  ["tokyonight", "equaxis-tokyo"],
  ["equaxis-tokyo", "equaxis-tokyo"],
  ["nord", "equaxis-nord"],
  ["equaxis-nord", "equaxis-nord"],
  ["celadon", "equaxis-celadon"],
  ["equaxis-celadon", "equaxis-celadon"],
  ["paper", "equaxis-paper"],
  ["equaxis-paper", "equaxis-paper"],
  ["atelier", "equaxis-paper"],
  ["warm", "equaxis-paper"],
  ["system", "system"],
  ["auto", "system"],
  ["dark", "dark"],
  ["pi-dark", "dark"],
  ["light", "equaxis-celadon"],
  ["pi-light", "light"]
]);

/**
 * 解析用户输入或环境变量中的主题别名至规范主题名。
 * @param {unknown} raw
 * @returns {string}
 */
export function resolveEquaxisThemeName(raw) {
  const key = String(raw ?? "").trim();
  if (!key) return "equaxis-twilight";
  return THEME_ALIAS_MAP.get(key.toLowerCase()) ?? key;
}

/**
 * 读取指定 agentDir 的 settings.json 中保存的主题名。
 * @param {string} agentDir
 * @returns {string}
 */
export function readSavedPiThemeSetting(agentDir) {
  if (!agentDir) return "";
  try {
    const raw = fs.readFileSync(path.join(agentDir, "settings.json"), "utf8");
    const parsed = JSON.parse(raw);
    return typeof parsed?.theme === "string" ? parsed.theme.trim() : "";
  } catch {
    // catch-ok: settings.json 尚未创建或损坏时安全视作无保存主题。
    return "";
  }
}

/**
 * 将选定主题名安全持久化至 <agentDir>/settings.json，保留其余用户设置字段不变。
 * @param {string} agentDir
 * @param {string} themeName
 * @returns {{ ok: boolean, path?: string, error?: string }}
 */
export function persistPiThemeSetting(agentDir, themeName) {
  if (!agentDir || !themeName) {
    return { ok: false, error: "missing agentDir or themeName" };
  }
  const settingsPath = path.join(agentDir, "settings.json");
  try {
    let current = {};
    if (fs.existsSync(settingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        current = parsed;
      }
    } else {
      fs.mkdirSync(agentDir, { recursive: true });
    }
    current.theme = String(themeName).trim();
    fs.writeFileSync(settingsPath, `${JSON.stringify(current, null, 2)}\n`, "utf8");
    return { ok: true, path: settingsPath };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function hexSwatchDot(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(String(hex ?? "").trim());
  if (!m) return "";
  const v = m[1];
  const r = parseInt(v.slice(0, 2), 16);
  const g = parseInt(v.slice(2, 4), 16);
  const b = parseInt(v.slice(4, 6), 16);
  return `\x1b[38;2;${r};${g};${b}m●\x1b[0m`;
}

/**
 * 整合 Equaxis 内置主题、Pi 系统主题以及用户已发现的其他自定义主题为选择器条目列表。
 * @param {string[]} [discoveredNames]
 */
export function buildThemePickerItems(discoveredNames = []) {
  const knownMap = new Map();
  for (const item of [...EQUAXIS_BUILTIN_THEMES, ...PI_SYSTEM_THEMES]) {
    knownMap.set(item.id, item);
  }
  const result = [...EQUAXIS_BUILTIN_THEMES, ...PI_SYSTEM_THEMES];
  for (const rawName of discoveredNames) {
    const name = String(rawName ?? "").trim();
    if (!name || knownMap.has(name)) continue;
    const entry = {
      id: name,
      alias: name,
      label: name,
      appearance: "custom",
      description: "用户或扩展发现的自定义主题",
      swatches: []
    };
    knownMap.set(name, entry);
    result.push(entry);
  }
  return result;
}

/**
 * 渲染交互式主题选择器圆角弹窗行数组（支持即时预览高亮与色点展示）。
 * @param {{ items?: readonly any[], selectedIndex?: number, activeThemeName?: string, width?: number, theme?: any }} [options]
 * @returns {string[]}
 */
export function renderThemePickerOverlayLines({
  items = EQUAXIS_BUILTIN_THEMES,
  selectedIndex = 0,
  activeThemeName = "",
  width = 70,
  theme
} = {}) {
  const t = theme && typeof theme.fg === "function" && typeof theme.bold === "function"
    ? theme
    : { fg: (_c, s) => String(s ?? ""), bold: (s) => String(s ?? "") };
  const safeWidth = Math.max(16, Math.floor(width));
  const inner = Math.max(1, safeWidth - 4);
  const b = (s) => t.fg("borderMuted", s);
  const visibleLen = (s) => visibleLength(s);
  const clipPad = (str, target) => {
    let cur = "";
    let w = 0;
    let i = 0;
    let hadSgr = false;
    while (i < str.length) {
      if (str[i] === "\x1b" && str[i + 1] === "[") {
        const end = str.indexOf("m", i + 2);
        if (end !== -1) {
          cur += str.slice(i, end + 1);
          hadSgr = true;
          i = end + 1;
          continue;
        }
      }
      const cp = str.codePointAt(i);
      if (cp === undefined) break;
      const ch = String.fromCodePoint(cp);
      const cw = visibleLen(ch);
      if (w + cw > target) break;
      cur += ch;
      w += cw;
      i += ch.length;
    }
    const base = hadSgr && visibleLen(str) > target ? `${cur}\x1b[0m` : cur;
    return `${base}${" ".repeat(Math.max(0, target - visibleLen(base)))}`;
  };

  const titleRaw = `${b("╭─")} ${t.fg("accent", "◈")} ${t.bold("Equaxis 主题选择器（实时预览）")} `;
  const titleHead = visibleLen(titleRaw) > safeWidth - 2
    ? clipPad(titleRaw, Math.max(4, safeWidth - 2)).trimEnd()
    : titleRaw;
  const fill = Math.max(0, safeWidth - visibleLen(titleHead) - 2);
  const out = [clipPad(`${titleHead}${b(`${"─".repeat(fill)}─╮`)}`, safeWidth)];

  items.forEach((item, idx) => {
    const isSel = idx === selectedIndex;
    const isCur = item.id === activeThemeName;
    const pointer = isSel ? t.fg("accent", "▸") : " ";
    const mark = isCur ? t.fg("success", "✓") : " ";
    const dots = Array.isArray(item.swatches) && item.swatches.length > 0
      ? ` ${item.swatches.map(hexSwatchDot).join("")}`
      : "";
    const tag = t.fg("dim", `[${item.appearance}]`);
    const titlePart = isSel ? t.bold(t.fg("accent", item.label)) : t.fg("text", item.label);
    const line1 = `${pointer} ${mark} ${titlePart}${dots} ${tag}`;
    const line2 = `     ${t.fg(isSel ? "muted" : "dim", item.description)}`;
    out.push(`${b("│")} ${clipPad(line1, inner)} ${b("│")}`);
    out.push(`${b("│")} ${clipPad(line2, inner)} ${b("│")}`);
  });

  out.push(b(`├${"─".repeat(safeWidth - 2)}┤`));
  out.push(`${b("│")} ${clipPad(t.fg("dim", "↑/↓ 切换实时预览 · Enter 保存并应用 · Esc 取消恢复"), inner)} ${b("│")}`);
  out.push(b(`╰${"─".repeat(safeWidth - 2)}╯`));
  return out;
}

