import { DEFAULT_EQUAXIS_CONFIG, loadEquaxisConfig } from "./equaxis-config.mjs";

export const DEFAULT_CONFIG = structuredClone(DEFAULT_EQUAXIS_CONFIG.reliability);

export function loadConfig(cwd) {
  const unified = loadEquaxisConfig(cwd);
  return {
    ...unified.reliability,
    schemaVersion: unified.schemaVersion,
    runtime: unified.runtime,
    extensions: unified.extensions,
    memory: unified.memory,
    unified
  };
}
