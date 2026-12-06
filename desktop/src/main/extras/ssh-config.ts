import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SshHostEntry } from "../../shared/protocol.js";

const MAX_SSH_CONFIG_BYTES = 1024 * 1024;

export function defaultSshConfigPath(): string {
  return path.join(os.homedir(), ".ssh", "config");
}

/**
 * 解析单行 SSH 配置文本，保留引号内的空格与字面值，并在引号外遇到 `#` 时截断注释。
 */
function tokenizeSshConfigLine(rawLine: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let hasToken = false;

  for (let i = 0; i < rawLine.length; i += 1) {
    const ch = rawLine[i];

    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "#") {
      break;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }

    if (ch === " " || ch === "\t") {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }

    current += ch;
    hasToken = true;
  }

  if (hasToken) {
    tokens.push(current);
  }

  return tokens;
}

function isConcreteSshAlias(pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("!")) return false;
  if (trimmed.includes("*") || trimmed.includes("?")) return false;
  return true;
}

/**
 * 只读解析 `~/.ssh/config` 文本，过滤通配符 `*`/`?` 与否定模式 `!`，提取 Host alias、HostName、User、Port。
 */
export function parseSshConfigContent(content: string): SshHostEntry[] {
  const entries = new Map<string, SshHostEntry>();
  let activeAliases: string[] = [];

  for (const line of content.split(/\r?\n/)) {
    const tokens = tokenizeSshConfigLine(line);
    if (tokens.length === 0) continue;

    let keyword = tokens[0];
    let rest = tokens.slice(1);

    const eqIdx = keyword.indexOf("=");
    if (eqIdx > 0) {
      const rhs = keyword.slice(eqIdx + 1).trim();
      keyword = keyword.slice(0, eqIdx);
      if (rhs) {
        rest = [rhs, ...rest];
      }
    } else if (rest.length > 0 && rest[0] === "=") {
      rest = rest.slice(1);
    } else if (rest.length > 0 && rest[0].startsWith("=")) {
      const trimmedVal = rest[0].slice(1).trim();
      rest = trimmedVal ? [trimmedVal, ...rest.slice(1)] : rest.slice(1);
    }

    const lower = keyword.toLowerCase();

    if (lower === "host") {
      activeAliases = [];
      for (const pattern of rest) {
        if (!isConcreteSshAlias(pattern)) continue;
        const alias = pattern.trim();
        if (!entries.has(alias)) {
          entries.set(alias, { alias });
        }
        activeAliases.push(alias);
      }
      continue;
    }

    if (lower === "match") {
      activeAliases = [];
      continue;
    }

    if (activeAliases.length === 0 || rest.length === 0) {
      continue;
    }

    const value = rest[0].trim();
    if (!value) continue;

    if (lower === "hostname") {
      for (const alias of activeAliases) {
        const entry = entries.get(alias);
        if (entry && entry.hostName === undefined) {
          entry.hostName = value;
        }
      }
    } else if (lower === "user") {
      for (const alias of activeAliases) {
        const entry = entries.get(alias);
        if (entry && entry.user === undefined) {
          entry.user = value;
        }
      }
    } else if (lower === "port") {
      const portNum = Number(value);
      if (Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535) {
        for (const alias of activeAliases) {
          const entry = entries.get(alias);
          if (entry && entry.port === undefined) {
            entry.port = portNum;
          }
        }
      }
    }
  }

  return [...entries.values()].map((entry) => ({ ...entry }));
}

export function listSshHosts(configPath: string = defaultSshConfigPath()): SshHostEntry[] {
  try {
    const stat = fs.statSync(configPath);
    if (!stat.isFile() || stat.size > MAX_SSH_CONFIG_BYTES) {
      return [];
    }
    const content = fs.readFileSync(configPath, "utf8");
    return parseSshConfigContent(content);
  } catch {
    return [];
  }
}
