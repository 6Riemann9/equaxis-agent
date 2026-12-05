import fs from "node:fs";
import type { AgentBackendStartOptions } from "./agent-backend.js";

/**
 * 组装 Pi CLI 进程启动参数。
 * 当会话已显式指定模型或思考等级时直接在命令行透传，避免启动时先加载全局默认模型后再二次切换。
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

  return args;
}
