import fs from "node:fs";
import type { AgentBackendStartOptions } from "./agent-backend.js";

/**
 * 检测参数列表在 `--` 位置分隔符之前是否已显式传入工具选择相关标志。
 */
function hasExplicitToolsFlag(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    if (
      arg === "--tools" ||
      arg.startsWith("--tools=") ||
      arg === "-t" ||
      arg === "--no-tools" ||
      arg === "-nt" ||
      arg === "--no-builtin-tools" ||
      arg === "-nbt"
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 检测参数列表在 `--` 位置分隔符之前是否已显式传入技能选择或禁用标志。
 */
function hasExplicitSkillsFlag(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    if (
      arg === "--skill" ||
      arg.startsWith("--skill=") ||
      arg === "--skills" ||
      arg.startsWith("--skills=") ||
      arg === "--no-skills" ||
      arg === "-ns"
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 在 `--` 位置分隔符之前追加指定参数。
 */
function appendBeforePositionalSeparator(args: string[], ...flags: string[]): void {
  const dashIndex = args.indexOf("--");
  if (dashIndex !== -1) {
    args.splice(dashIndex, 0, ...flags);
  } else {
    args.push(...flags);
  }
}

/**
 * 组装 Pi CLI 进程启动参数。
 * 当会话已显式指定模型或思考等级时直接在命令行透传，避免启动时先加载全局默认模型后再二次切换；
 * 当未显式传入 `--tools` 时，默认追加 `--tools +grep,+find,+ls` 以激活 Pi 原生检索铁三角；
 * 当未显式传入 `--skill`/`--skills`/`--no-skills` 时，默认追加 `--no-skills` 禁止 Pi 原生模板替换，交由 Equaxis 技能扩展统一调度。
 */
export function buildPiRpcCliArgs(options: AgentBackendStartOptions): string[] {
  const args: string[] = ["--no-banner"];

  if (options.sessionFile && fs.existsSync(options.sessionFile)) {
    args.push("--session", options.sessionFile);
  } else if (/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(options.sessionId)) {
    args.push("--session-id", options.sessionId);
  }

  if (Array.isArray(options.args) && options.args.length > 0) {
    args.push(...options.args);
  }

  if (options.model?.provider && options.model?.modelId && !args.includes("--provider")) {
    args.push(
      "--provider",
      String(options.model.provider),
      "--model",
      String(options.model.modelId)
    );
  }

  if (
    typeof options.thinkingLevel === "string" &&
    options.thinkingLevel.trim() &&
    !args.includes("--thinking")
  ) {
    args.push("--thinking", options.thinkingLevel.trim());
  }

  if (!hasExplicitToolsFlag(args)) {
    appendBeforePositionalSeparator(args, "--tools", "+grep,+find,+ls");
  }

  if (!hasExplicitSkillsFlag(args)) {
    appendBeforePositionalSeparator(args, "--no-skills");
  }

  return args;
}
