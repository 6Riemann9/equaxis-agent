/**
 * 模型槽位路径解析与 Magpie / settings.json 安全读取辅助模块。
 * 从 `src/model-slots.mjs` 拆出，保持主文件聚焦于槽位目录与读写契约。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function sameFsPath(a, b) {
  const pa = path.resolve(a);
  const pb = path.resolve(b);
  return process.platform === "win32" ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

/**
 * 安全读取 JSON 对象文件（自动剥离 UTF-8 BOM）；不存在或损坏时返回 null。
 */
export function readPiSettingsSafe(filePath, forUpdate = false) {
  if (!filePath) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
    if (forUpdate) throw new Error("Expected a JSON object");
  } catch (error) {
    if (forUpdate && error?.code !== "ENOENT") {
      throw new Error("Unable to update " + filePath + ". Check JSON format and read permissions.");
    }
    return null;
  }
  return null;
}

export function resolveEffectiveHome(homeDir, env = process.env) {
  if (typeof homeDir === "string" && homeDir.trim()) {
    const resolved = path.resolve(homeDir.trim());
    const parentBase = path.basename(path.dirname(resolved)).toLowerCase();
    if (
      path.basename(resolved).toLowerCase() === "agent" &&
      (parentBase === ".pi" || parentBase === ".equaxis")
    ) {
      return path.dirname(path.dirname(resolved));
    }
    return resolved;
  }
  const envHome =
    (typeof env?.EQUAXIS_HOME === "string" && env.EQUAXIS_HOME.trim()) ||
    (typeof env?.EQUAXIS_E2E_HOME === "string" && env.EQUAXIS_E2E_HOME.trim()) ||
    "";
  return envHome ? path.resolve(envHome) : os.homedir();
}

export function resolveEffectiveAgentDir(homeDir, env = process.env) {
  if (typeof homeDir === "string" && homeDir.trim()) {
    return path.join(resolveEffectiveHome(homeDir, env), ".equaxis", "agent");
  }
  const customAgentDir =
    (typeof env?.EQUAXIS_AGENT_DIR === "string" && env.EQUAXIS_AGENT_DIR.trim()) ||
    (typeof env?.PI_CODING_AGENT_DIR === "string" && env.PI_CODING_AGENT_DIR.trim()) ||
    "";
  if (customAgentDir) {
    return path.resolve(customAgentDir);
  }
  return path.join(resolveEffectiveHome(undefined, env), ".equaxis", "agent");
}

/**
 * 解析 Equaxis 独立 Magpie 配置文件路径（默认 `<homeDir>/.equaxis/magpie.json`）。
 * 若 `PI_CODING_AGENT_DIR` 指向非默认的隔离目录且未显式设置 `EQUAXIS_MAGPIE_CONFIG`，返回 `null` 以防单测或隔离运行态串读宿主配置。
 */
export function resolveEquaxisMagpieConfigPath(homeDir, env = process.env) {
  const override = typeof env?.EQUAXIS_MAGPIE_CONFIG === "string" ? env.EQUAXIS_MAGPIE_CONFIG.trim() : "";
  if (override) {
    return path.resolve(override);
  }
  const resolvedHome = resolveEffectiveHome(homeDir, env);
  const defaultAgentDir = path.join(resolvedHome, ".equaxis", "agent");
  const legacyDefaultAgentDir = path.join(resolvedHome, ".pi", "agent");
  const customAgentDir =
    (typeof env?.EQUAXIS_AGENT_DIR === "string" && env.EQUAXIS_AGENT_DIR.trim()) ||
    (typeof env?.PI_CODING_AGENT_DIR === "string" && env.PI_CODING_AGENT_DIR.trim()) ||
    "";
  if (
    customAgentDir &&
    !sameFsPath(customAgentDir, defaultAgentDir) &&
    !sameFsPath(customAgentDir, legacyDefaultAgentDir)
  ) {
    if (typeof homeDir !== "string" || !homeDir.trim()) {
      const resolvedCustom = path.resolve(customAgentDir);
      const customParent = path.basename(path.dirname(resolvedCustom)).toLowerCase();
      if (
        path.basename(resolvedCustom).toLowerCase() === "agent" &&
        (customParent === ".pi" || customParent === ".equaxis")
      ) {
        const siblingMagpie = path.join(path.dirname(path.dirname(resolvedCustom)), ".equaxis", "magpie.json");
        if (fs.existsSync(siblingMagpie)) return siblingMagpie;
      }
    }
    return null;
  }
  return path.join(resolvedHome, ".equaxis", "magpie.json");
}

/**
 * 读取并校验激活态的 `~/.equaxis/magpie.json`（仅当同时包含非空 `baseUrl` 与 `apiKey` 时返回解析结果）。
 */
export function readEquaxisMagpieConfig(homeDir, env = process.env) {
  const filePath = resolveEquaxisMagpieConfigPath(homeDir, env);
  if (!filePath) return null;
  const parsed = readPiSettingsSafe(filePath);
  if (!parsed) return null;
  const baseUrl = typeof parsed.baseUrl === "string" ? parsed.baseUrl.trim() : "";
  const apiKey = typeof parsed.apiKey === "string" ? parsed.apiKey.trim() : "";
  if (!baseUrl || !apiKey) return null;
  const providerId =
    typeof parsed.defaultProvider === "string" && parsed.defaultProvider.trim()
      ? parsed.defaultProvider.trim()
      : "magpie";
  const defaultModel = typeof parsed.defaultModel === "string" ? parsed.defaultModel.trim() : "";
  const defaultThinkingLevel =
    typeof parsed.defaultThinkingLevel === "string" && parsed.defaultThinkingLevel.trim()
      ? parsed.defaultThinkingLevel.trim()
      : null;
  const api = typeof parsed.api === "string" && parsed.api.trim() ? parsed.api.trim() : "openai-completions";
  const hasModelsArray = Array.isArray(parsed.models);
  return {
    file: filePath,
    providerId,
    defaultModel,
    defaultThinkingLevel,
    baseUrl,
    apiKey,
    api,
    hasModelsArray,
    models: hasModelsArray ? parsed.models : [],
    raw: parsed
  };
}

export function collectReadableAgentDirs(homeDir, env = process.env) {
  const resolvedHome = resolveEffectiveHome(homeDir, env);
  const agentDir = resolveEffectiveAgentDir(homeDir, env);
  const hasExplicitOverride =
    !(typeof homeDir === "string" && homeDir.trim()) &&
    Boolean(
      (typeof env?.EQUAXIS_AGENT_DIR === "string" && env.EQUAXIS_AGENT_DIR.trim()) ||
      (typeof env?.PI_CODING_AGENT_DIR === "string" && env.PI_CODING_AGENT_DIR.trim())
    );
  const legacyDir = path.join(resolvedHome, ".pi", "agent");
  const hasFallback = !hasExplicitOverride && !sameFsPath(agentDir, legacyDir);
  return { resolvedHome, agentDir, hasFallback, legacyDir };
}
