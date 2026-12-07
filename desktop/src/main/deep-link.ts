import type { DeepLinkActionPayload, DesktopAppAction } from "../shared/protocol.js";

export type ParsedEquaxisDeepLink =
  | { kind: "open"; rawUrl: string; sessionId: string; projectRoot?: string; compact: boolean }
  | { kind: "project"; rawUrl: string; projectRoot: string }
  | { kind: "teleport"; rawUrl: string; sessionId: string; code?: string };

const MAX_RAW_URL_LENGTH = 2048;
const MAX_SESSION_ID_LENGTH = 128;
const MAX_PROJECT_PATH_LENGTH = 1024;
const MAX_TELEPORT_CODE_LENGTH = 256;

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const PATH_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:$|[\\/])/;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const SAFE_TELEPORT_CODE_RE = /^[A-Za-z0-9._-]{1,256}$/;

const hasUnsafeCharacters = (value: string): boolean => CONTROL_CHAR_RE.test(value) || value.includes("\0");

function isValidSessionId(rawValue: string | null): string | null {
  if (typeof rawValue !== "string") return null;
  const trimmed = rawValue.trim();
  if (!trimmed || trimmed.length > MAX_SESSION_ID_LENGTH || hasUnsafeCharacters(trimmed)) return null;
  if (trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\")) return null;
  if (!SAFE_SESSION_ID_RE.test(trimmed) || WINDOWS_RESERVED_DEVICE_RE.test(trimmed)) return null;
  return trimmed;
}

function isValidProjectPath(rawValue: string | null): string | null {
  if (typeof rawValue !== "string") return null;
  const trimmed = rawValue.trim();
  if (!trimmed || trimmed.length > MAX_PROJECT_PATH_LENGTH || hasUnsafeCharacters(trimmed)) return null;
  if (PATH_TRAVERSAL_RE.test(trimmed) || trimmed.includes("..")) return null;
  return trimmed;
}

function isValidTeleportCode(rawValue: string | null): string | undefined | null {
  if (rawValue === null) return undefined;
  const trimmed = rawValue.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_TELEPORT_CODE_LENGTH || hasUnsafeCharacters(trimmed)) return null;
  if (trimmed.includes("..") || !SAFE_TELEPORT_CODE_RE.test(trimmed)) return null;
  return trimmed;
}

function unquoteArg(arg: string): string {
  const trimmed = arg.trim();
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function parseEquaxisDeepLink(rawUrl: unknown): ParsedEquaxisDeepLink | null {
  if (typeof rawUrl !== "string") return null;
  const candidate = rawUrl.trim();
  if (!candidate || candidate.length > MAX_RAW_URL_LENGTH || hasUnsafeCharacters(candidate)) return null;
  if (/%00/i.test(candidate) || /%2e%2e/i.test(candidate)) return null;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    // catch-ok: malformed URL returns null per deep-link contract
    return null;
  }

  if (parsed.protocol.toLowerCase() !== "equaxis:" || parsed.username || parsed.password || parsed.port) return null;
  if (parsed.pathname && parsed.pathname !== "/") return null;

  const action = parsed.hostname.toLowerCase();
  if (action === "open") {
    const sessionId = isValidSessionId(parsed.searchParams.get("session"));
    if (!sessionId) return null;
    const rawProject = parsed.searchParams.get("project");
    let projectRoot: string | undefined;
    if (rawProject !== null && rawProject.trim() !== "") {
      const validProject = isValidProjectPath(rawProject);
      if (!validProject) return null;
      projectRoot = validProject;
    }
    const compactParam = parsed.searchParams.get("compact");
    return { kind: "open", rawUrl: candidate, sessionId, projectRoot, compact: compactParam === "1" || compactParam === "true" };
  }

  if (action === "project") {
    const projectRoot = isValidProjectPath(parsed.searchParams.get("path"));
    return projectRoot ? { kind: "project", rawUrl: candidate, projectRoot } : null;
  }

  if (action === "teleport") {
    const sessionId = isValidSessionId(parsed.searchParams.get("session"));
    if (!sessionId) return null;
    const code = isValidTeleportCode(parsed.searchParams.get("code"));
    return code === null ? null : { kind: "teleport", rawUrl: candidate, sessionId, code };
  }

  return null;
}

export function extractDeepLinkFromArgv(argv: readonly string[] | undefined | null): string | null {
  if (!Array.isArray(argv)) return null;
  for (const rawArg of argv) {
    if (typeof rawArg !== "string") continue;
    const cleaned = unquoteArg(rawArg);
    if (!cleaned) continue;
    if (/^equaxis:\/\//i.test(cleaned)) return cleaned;
    const flagMatch = /^--(?:url|deep-link)=(equaxis:\/\/.+)$/i.exec(cleaned);
    if (flagMatch?.[1]) return unquoteArg(flagMatch[1]);
  }
  return null;
}

export function parseDeepLinkFromArgv(argv: readonly string[] | undefined | null): ParsedEquaxisDeepLink | null {
  const rawUrl = extractDeepLinkFromArgv(argv);
  return rawUrl ? parseEquaxisDeepLink(rawUrl) : null;
}

export function deepLinkToAppAction(parsed: ParsedEquaxisDeepLink): DesktopAppAction {
  if (parsed.kind === "open") {
    return { type: "open-session", sessionId: parsed.sessionId, projectRoot: parsed.projectRoot, compact: parsed.compact };
  }
  if (parsed.kind === "project") {
    return { type: "open-project", projectRoot: parsed.projectRoot };
  }
  return { type: "teleport-session", sessionId: parsed.sessionId, code: parsed.code };
}

export function deepLinkToEventPayload(parsed: ParsedEquaxisDeepLink): DeepLinkActionPayload {
  if (parsed.kind === "open") {
    return {
      kind: "open",
      rawUrl: parsed.rawUrl,
      sessionId: parsed.sessionId,
      ...(parsed.projectRoot ? { projectRoot: parsed.projectRoot } : {}),
      compact: parsed.compact
    };
  }
  if (parsed.kind === "project") {
    return { kind: "project", rawUrl: parsed.rawUrl, projectRoot: parsed.projectRoot };
  }
  return { kind: "teleport", rawUrl: parsed.rawUrl, sessionId: parsed.sessionId, ...(parsed.code ? { code: parsed.code } : {}) };
}
