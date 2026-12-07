import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { importRepoModule, resolveRepoRoot } from "../paths.js";
import { FALLBACK_APPROVAL_PROTOCOL, fallbackRedactText } from "./approval-protocol-fallback.js";
import type { ApprovalEventsProtocolModule } from "./types.js";

const APPROVAL_PROTOCOL_REL = ["packages", "protocol", "approval-events.mjs"] as const;
const approvalProtocolCache = new Map<string, ApprovalEventsProtocolModule>();

function resolveEffectiveApprovalRepoRoot(explicitRepoRoot?: string): string | null {
  if (typeof explicitRepoRoot === "string" && explicitRepoRoot.trim()) {
    const resolved = path.resolve(explicitRepoRoot.trim());
    return fs.existsSync(resolved) ? resolved : null;
  }
  const envRoot = process.env.EQUAXIS_REPO_ROOT?.trim();
  if (envRoot) {
    const resolved = path.resolve(envRoot);
    return fs.existsSync(resolved) ? resolved : null;
  }
  const resolved = resolveRepoRoot();
  return resolved && fs.existsSync(resolved) ? path.resolve(resolved) : null;
}

function resolveApprovalProtocolFilePath(explicitRepoRoot?: string): {
  repoRoot: string | null;
  modulePath: string | null;
} {
  const repoRoot = resolveEffectiveApprovalRepoRoot(explicitRepoRoot);
  if (!repoRoot) {
    return { repoRoot: null, modulePath: null };
  }
  const modulePath = path.join(repoRoot, ...APPROVAL_PROTOCOL_REL);
  if (!fs.existsSync(modulePath)) {
    return { repoRoot, modulePath: null };
  }
  return { repoRoot, modulePath };
}

function isValidApprovalProtocolModule(
  mod: Partial<ApprovalEventsProtocolModule> | null | undefined
): mod is ApprovalEventsProtocolModule {
  return Boolean(
    mod &&
      typeof mod.EQUAXIS_PROTOCOL_EVENT_STATUS_KEY === "string" &&
      typeof mod.parseStructuredApprovalStatus === "function" &&
      typeof mod.parseLegacyApprovalMeta === "function"
  );
}

function tryLoadApprovalProtocolSync(explicitRepoRoot?: string): ApprovalEventsProtocolModule | null {
  const { repoRoot, modulePath } = resolveApprovalProtocolFilePath(explicitRepoRoot);
  if (!repoRoot || !modulePath) {
    return null;
  }
  const cached = approvalProtocolCache.get(repoRoot);
  if (cached) {
    return cached;
  }
  try {
    const baseUrl =
      typeof import.meta?.url === "string" && import.meta.url
        ? import.meta.url
        : pathToFileURL(process.argv[1] || process.cwd()).href;
    const req = createRequire(baseUrl);
    const loaded = req(modulePath) as Partial<ApprovalEventsProtocolModule> | null;
    if (isValidApprovalProtocolModule(loaded)) {
      approvalProtocolCache.set(repoRoot, loaded);
      return loaded;
    }
  } catch {
    // catch-ok: packaged runtime or environments without sync require(esm) fall back to async preload or offline parser
  }
  return null;
}

export function resolveApprovalProtocol(explicitRepoRoot?: string): ApprovalEventsProtocolModule {
  return tryLoadApprovalProtocolSync(explicitRepoRoot) ?? FALLBACK_APPROVAL_PROTOCOL;
}

/**
 * 异步预热 `packages/protocol/approval-events.mjs` 单一事实源并写入同步解析缓存。
 * 脱离根仓打包态无法加载时返回 `false`，由本地离线兜底无缝接管。
 */
export async function preloadApprovalEventsProtocol(repoRoot?: string): Promise<boolean> {
  const { repoRoot: effectiveRoot, modulePath } = resolveApprovalProtocolFilePath(repoRoot);
  if (!effectiveRoot || !modulePath) {
    return false;
  }
  if (approvalProtocolCache.has(effectiveRoot)) {
    return true;
  }
  try {
    const loaded = await importRepoModule<Partial<ApprovalEventsProtocolModule>>(
      "packages/protocol/approval-events.mjs",
      effectiveRoot
    );
    if (isValidApprovalProtocolModule(loaded)) {
      approvalProtocolCache.set(effectiveRoot, loaded);
      return true;
    }
  } catch (err) {
    console.warn(
      `[pi-rpc-adapter] failed to preload approval-events protocol; falling back offline: ${fallbackRedactText(
        err instanceof Error ? err.message : String(err),
        240,
        true
      )}`
    );
  }
  return false;
}

/**
 * 只读检查当前有效工作区是否已命中并缓存 `packages/protocol/approval-events.mjs`。
 */
export function isApprovalEventsProtocolLoaded(repoRoot?: string): boolean {
  const { repoRoot: effectiveRoot, modulePath } = resolveApprovalProtocolFilePath(repoRoot);
  if (!effectiveRoot || !modulePath) {
    return false;
  }
  return approvalProtocolCache.has(effectiveRoot);
}

/**
 * 返回当前结构化审批事件解析命中的来源标识（`"packages/protocol/approval-events.mjs"` 或 `"fallback"`）。
 */
export function getApprovalEventsProtocolSource(
  repoRoot?: string
): "packages/protocol/approval-events.mjs" | "fallback" {
  return isApprovalEventsProtocolLoaded(repoRoot)
    ? "packages/protocol/approval-events.mjs"
    : "fallback";
}

/**
 * 返回结构化审批协议加载诊断详情，便于互操作与打包态离线兜底测试校验。
 */
export function getApprovalEventsProtocolDiagnostics(repoRoot?: string): {
  loaded: boolean;
  source: "packages/protocol/approval-events.mjs" | "fallback";
  repoRoot: string | null;
  modulePath: string | null;
} {
  const { repoRoot: effectiveRoot, modulePath } = resolveApprovalProtocolFilePath(repoRoot);
  const loaded = Boolean(
    effectiveRoot && modulePath && approvalProtocolCache.has(effectiveRoot)
  );
  return {
    loaded,
    source: loaded ? "packages/protocol/approval-events.mjs" : "fallback",
    repoRoot: effectiveRoot,
    modulePath
  };
}
