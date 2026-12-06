/**
 * Equaxis CLI 品牌横幅与启动显示判定。
 * 默认使用官方双拱翡翠核实心象限图标 + 2 号 3D 立体阴影大字组合（方案 3 旗舰 / 方案 2 均衡），
 * 并按终端列宽与能力自动兼容 Truecolor / 256 色 / ASCII / NO_COLOR。
 */
import {
  composeLogoLockupLines,
  renderAsciiSlantLines,
  renderOfficialQuadIconLines,
  renderShadowWordmarkLines
} from "./cli-logo-art.mjs";
import { createTerminalStyle, detectTerminalCapabilities } from "./cli-terminal.mjs";

const SUPPRESS_BANNER_FLAGS = new Set([
  "--no-banner",
  "--json",
  "--help",
  "-h",
  "--version",
  "-v",
  "--doctor",
  "--diagnostics",
  "--list-models",
  "--acp",
  "-p",
  "--print"
]);

const STRUCTURED_MODES = new Set(["json", "rpc", "acp", "print"]);

const LOCAL_STANDALONE_COMMANDS = new Set([
  "doctor",
  "status",
  "setup",
  "model",
  "teleport",
  "protocols",
  "config",
  "resources",
  "runtime",
  "diagnostics",
  "versions",
  "hub",
  "help"
]);

/**
 * 渲染 Equaxis 几何启动横幅。
 */
export function formatEquaxisBanner({
  color,
  unicode,
  columns,
  version,
  profile,
  compact,
  caps
} = {}) {
  const resolvedCaps =
    caps ??
    detectTerminalCapabilities({
      forceColor: color,
      stream: {
        isTTY: color === false ? false : Boolean(process.stdout.isTTY),
        columns: columns ?? process.stdout.columns ?? 80
      }
    });
  const effectiveCaps =
    unicode === undefined ? resolvedCaps : { ...resolvedCaps, unicode: Boolean(unicode) };
  const s = createTerminalStyle(effectiveCaps);
  const useCompact = Boolean(compact) || effectiveCaps.columns < 56;
  const metaParts = ["reliable agent runtime"];
  if (version) metaParts.push(`v${version}`);
  if (profile) metaParts.push(profile);
  const subtitle = metaParts.join(effectiveCaps.unicode ? " · " : " | ");

  if (useCompact) {
    const core = effectiveCaps.unicode ? s.accent("◈") : s.accent("<*>");
    const mark = `${core} ${s.bold("EQUAXIS")}`;
    return `  ${mark}  ${s.muted(subtitle)}\n`;
  }

  if (!effectiveCaps.unicode) {
    if (effectiveCaps.columns >= 50) {
      const rows = renderAsciiSlantLines({ colorMode: effectiveCaps.color }).map((line) => `  ${line}`);
      rows.push(`  ${s.bold("E Q U A X I S")}  ${s.muted(subtitle)}`);
      return `${rows.join("\n")}\n`;
    }
    const mark = `${s.brand("<")}${s.borderMuted("-")}${s.accent("o")}${s.borderMuted("-")}${s.brand(">")}   ${s.bold("E Q U A X I S")}`;
    return `  ${mark}\n  ${s.muted(subtitle)}\n`;
  }

  if (effectiveCaps.columns >= 78) {
    const iconLines = renderOfficialQuadIconLines({ variant: "17x8", colorMode: effectiveCaps.color });
    const wordmarkLines = renderShadowWordmarkLines({ colorMode: effectiveCaps.color });
    const topLine = `${s.bold("E Q U A X I S")}  ${s.muted("reliable agent runtime")}`;
    const bottomLine = [
      version ? s.accent(`v${version}`) : "",
      profile ? s.muted(profile) : "",
      s.dim("/equaxis-help")
    ]
      .filter(Boolean)
      .join(s.dim(" · "));
    const rows = composeLogoLockupLines({
      variant: "flagship",
      iconLines,
      wordmarkLines,
      topLine,
      bottomLine,
      leftPad: " ",
      gap: "   "
    });
    return `${rows.join("\n")}\n`;
  }

  if (effectiveCaps.columns >= 72) {
    const iconLines = renderOfficialQuadIconLines({ variant: "14x6", colorMode: effectiveCaps.color });
    const wordmarkLines = renderShadowWordmarkLines({ colorMode: effectiveCaps.color });
    const rows = composeLogoLockupLines({
      variant: "balanced",
      iconLines,
      wordmarkLines,
      leftPad: " ",
      gap: "  "
    });
    rows.push(` ${s.bold("E Q U A X I S")}  ${s.muted(subtitle)}`);
    return `${rows.join("\n")}\n`;
  }

  const rows = renderShadowWordmarkLines({ colorMode: effectiveCaps.color }).map((line) => ` ${line}`);
  rows.push(` ${s.bold("E Q U A X I S")}  ${s.muted(subtitle)}`);
  return `${rows.join("\n")}\n`;
}

/**
 * 判断当前 CLI 启动是否应在外壳预先输出横幅。
 * 规则：
 * - 非 TTY / --no-banner / EQUAXIS_NO_BANNER=1 一律不显示；
 * - --json / --help / --version / --doctor / --diagnostics / --list-models / -p / --print / --acp / --mode json|rpc|acp 一律不显示；
 * - 若首个子命令为本地结构化子命令，或即将进入已加载 equaxis-tui 的交互模式，则抑制外壳横幅以避免双横幅或污染输出。
 */
const VALUE_TAKING_FLAGS = new Set(["--profile", "--mode", "--provider", "--model", "--thinking", "-p", "--prompt"]);

export function shouldShowBanner(argvOrOpts = [], maybeOpts = {}) {
  const isObjArg = argvOrOpts && !Array.isArray(argvOrOpts) && typeof argvOrOpts === "object";
  const argv = isObjArg ? argvOrOpts.args ?? [] : argvOrOpts;
  const {
    env = process.env,
    isTTY = Boolean(process.stdout.isTTY),
    suppressForTui = false
  } = isObjArg ? argvOrOpts : maybeOpts;
  if (!isTTY) return false;
  if (suppressForTui) return false;
  if (String(env?.EQUAXIS_NO_BANNER ?? "") === "1") return false;

  const args = Array.isArray(argv) ? argv.map(String) : [];
  let firstPositional = null;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === "--") break;
    if (SUPPRESS_BANNER_FLAGS.has(token) || token.startsWith("--acp=")) {
      return false;
    }
    if (token.startsWith("--mode=")) {
      const modeVal = token.slice("--mode=".length).trim().toLowerCase();
      if (STRUCTURED_MODES.has(modeVal)) return false;
      continue;
    }
    if (VALUE_TAKING_FLAGS.has(token)) {
      const nextVal = i + 1 < args.length ? String(args[i + 1]).trim().toLowerCase() : "";
      if (token === "--mode" && STRUCTURED_MODES.has(nextVal)) return false;
      i += 1;
      continue;
    }
    if (!token.startsWith("-") && firstPositional === null) {
      firstPositional = token;
    }
  }

  if (firstPositional && LOCAL_STANDALONE_COMMANDS.has(firstPositional)) {
    return false;
  }

  return true;
}
