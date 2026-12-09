import os from "node:os";
import path from "node:path";
import type { BrowserMode, DesktopBrowserSettings } from "../../shared/protocol.js";
import { isLoopbackHostname } from "../voice-stt-service.js";
import {
  defaultBrowserProfileDir,
  isEnumValue,
  validateUrlWithProtocols
} from "./shared.js";

const VALID_BROWSER_MODES = new Set<BrowserMode>(["managed", "cdp", "disabled"]);
const VALID_CDP_PROTOCOLS = new Set(["http:", "https:", "ws:", "wss:"]);

/** 生成桌面端浏览器集成默认配置。 */
export function createDefaultBrowserSettings(): DesktopBrowserSettings {
  return {
    mode: "managed",
    executablePath: "",
    cdpEndpoint: "http://127.0.0.1:9222",
    headless: false,
    persistProfile: true,
    profileDir: defaultBrowserProfileDir(),
    allowLocalhost: true,
    allowedDomains: [],
    blockedDomains: [],
    useSystemProxy: true,
    timeoutMs: 15000,
    viewportWidth: 1280,
    viewportHeight: 800
  };
}

function validateCdpEndpointField(rawValue: unknown, strict: boolean, fallback: string): string {
  if (typeof rawValue !== "string") return fallback;
  const trimmed = rawValue.trim().slice(0, 512);
  if (!trimmed) {
    if (strict) throw new Error("browser.cdpEndpoint cannot be empty");
    return fallback;
  }
  const normalized = validateUrlWithProtocols(
    trimmed,
    VALID_CDP_PROTOCOLS,
    "browser.cdpEndpoint",
    strict,
    fallback
  );
  if (!normalized) return fallback;
  try {
    const parsed = new URL(normalized);
    if (parsed.username || parsed.password) {
      if (strict) throw new Error("browser.cdpEndpoint cannot contain credentials");
      return fallback;
    }
    if (!isLoopbackHostname(parsed.hostname)) {
      if (strict) {
        throw new Error(
          `browser.cdpEndpoint must target loopback (127.0.0.1 / localhost / ::1), got "${parsed.hostname}"`
        );
      }
      return fallback;
    }
    return normalized.replace(/\/+$/, "");
  } catch (err) {
    if (strict) throw err;
    return fallback;
  }
}

function sanitizeBrowserDomainList(
  rawList: unknown,
  fieldName: string,
  strict: boolean,
  fallback: string[]
): string[] {
  if (!Array.isArray(rawList)) return fallback;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().toLowerCase().replace(/\.$/, "").slice(0, 255);
    if (!trimmed) continue;
    const isWild = trimmed.startsWith("*.");
    const hostPart = isWild ? trimmed.slice(2) : trimmed;
    const bad =
      trimmed.includes("\0") ||
      /[\s/?#@\\:]/.test(trimmed) ||
      !hostPart ||
      hostPart.includes("*") ||
      !/^[a-z0-9.-]+$/.test(hostPart);
    if (bad) {
      if (strict) {
        throw new Error(`Invalid domain rule in ${fieldName}: "${item}"`);
      }
      continue;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
    if (out.length >= 100) break;
  }
  return out;
}

/** 校验并清洗浏览器集成配置（包含 CDP 仅本机回环约束、域名规则与 Profile 目录安全检查）。 */
export function sanitizeBrowserSettings(
  rawBrowser: unknown,
  baseBrowser: DesktopBrowserSettings,
  strict: boolean
): DesktopBrowserSettings {
  const out: DesktopBrowserSettings = {
    ...baseBrowser,
    allowedDomains: [...baseBrowser.allowedDomains],
    blockedDomains: [...baseBrowser.blockedDomains]
  };
  if (!rawBrowser || typeof rawBrowser !== "object" || Array.isArray(rawBrowser)) {
    return out;
  }

  const b = rawBrowser as Record<string, unknown>;
  if (isEnumValue(VALID_BROWSER_MODES, b.mode)) out.mode = b.mode;
  if (typeof b.executablePath === "string" && !b.executablePath.includes("\0")) {
    const trimmed = b.executablePath.trim().slice(0, 512);
    if (trimmed && /[\r\n]/.test(trimmed)) {
      if (strict) throw new Error("browser.executablePath contains invalid line breaks");
    } else {
      out.executablePath = trimmed;
    }
  }
  if ("cdpEndpoint" in b) {
    out.cdpEndpoint = validateCdpEndpointField(b.cdpEndpoint, strict, out.cdpEndpoint);
  }
  if (typeof b.headless === "boolean") out.headless = b.headless;
  if (typeof b.persistProfile === "boolean") out.persistProfile = b.persistProfile;
  if ("profileDir" in b && typeof b.profileDir === "string" && !b.profileDir.includes("\0")) {
    const trimmedProfileDir = b.profileDir.trim().slice(0, 512);
    if (!trimmedProfileDir) {
      out.profileDir = defaultBrowserProfileDir();
    } else {
      const resolved = path.resolve(trimmedProfileDir);
      const rootDir = path.parse(resolved).root;
      const homeDir = path.resolve(os.homedir());
      const sameAsRoot =
        process.platform === "win32"
          ? resolved.toLowerCase() === rootDir.toLowerCase()
          : resolved === rootDir;
      const sameAsHome =
        process.platform === "win32"
          ? resolved.toLowerCase() === homeDir.toLowerCase()
          : resolved === homeDir;
      if (sameAsRoot || sameAsHome) {
        if (strict) {
          throw new Error(`Refusing unsafe browser.profileDir path: ${resolved}`);
        }
      } else {
        out.profileDir = resolved;
      }
    }
  }
  if (typeof b.allowLocalhost === "boolean") out.allowLocalhost = b.allowLocalhost;
  if ("allowedDomains" in b) {
    out.allowedDomains = sanitizeBrowserDomainList(
      b.allowedDomains,
      "browser.allowedDomains",
      strict,
      out.allowedDomains
    );
  }
  if ("blockedDomains" in b) {
    out.blockedDomains = sanitizeBrowserDomainList(
      b.blockedDomains,
      "browser.blockedDomains",
      strict,
      out.blockedDomains
    );
  }
  if (typeof b.useSystemProxy === "boolean") out.useSystemProxy = b.useSystemProxy;
  if (typeof b.timeoutMs === "number" && Number.isFinite(b.timeoutMs)) {
    out.timeoutMs = Math.min(120_000, Math.max(3_000, Math.trunc(b.timeoutMs)));
  }
  if (typeof b.viewportWidth === "number" && Number.isFinite(b.viewportWidth)) {
    out.viewportWidth = Math.min(3840, Math.max(320, Math.trunc(b.viewportWidth)));
  }
  if (typeof b.viewportHeight === "number" && Number.isFinite(b.viewportHeight)) {
    out.viewportHeight = Math.min(2160, Math.max(240, Math.trunc(b.viewportHeight)));
  }

  return out;
}
