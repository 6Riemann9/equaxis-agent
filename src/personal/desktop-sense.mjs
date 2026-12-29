import { enforceNonZenRemotePermissionMode } from "#protocol/channel-gateway";
import { scanPromptInjection } from "#protocol/prompt-injection";
import { redactSecretText } from "#protocol/secrets";
import { spawnSyncManaged } from "#sandbox/spawn-managed";

const MAX_CLIPBOARD_CHARS = 16_000;

/**
 * 强校验桌面感知上下文安全红线：
 * - 剪贴板与截屏默认一律 `ask`，必须持有显式单次授权（`explicitApproval === true`）；
 * - 远程（IM / Mobile / Relay）或后台无头上下文严禁继承 `zen` 免审批。
 */
export function assertDesktopSenseAuthorized({
  explicitApproval = false,
  remote = false,
  headless = false,
  permissionMode = "default"
} = {}) {
  if (remote || headless) {
    const check = enforceNonZenRemotePermissionMode(permissionMode);
    if (check.downgraded || !explicitApproval) {
      return {
        ok: false,
        reason: "blocked_remote_or_headless_context",
        error: "Desktop sensing (clipboard/screenshot) is blocked in remote/headless or zen contexts without explicit local approval"
      };
    }
  }
  if (!explicitApproval) {
    return {
      ok: false,
      reason: "explicit_approval_required",
      error: "Desktop sensing requires explicit per-action user approval (default policy: ask)"
    };
  }
  return { ok: true };
}

function defaultReadSystemClipboard(platform = process.platform) {
  if (platform === "win32") {
    const res = spawnSyncManaged("powershell.exe", ["-NoProfile", "-Command", "Get-Clipboard -Raw"], {
      encoding: "utf8",
      timeout: 4000,
      windowsHide: true
    });
    if (res.status !== 0) {
      throw new Error(String(res.stderr || "Get-Clipboard failed").trim());
    }
    return String(res.stdout ?? "");
  }
  if (platform === "darwin") {
    const res = spawnSyncManaged("pbpaste", [], { encoding: "utf8", timeout: 4000 });
    if (res.status !== 0) throw new Error(String(res.stderr || "pbpaste failed").trim());
    return String(res.stdout ?? "");
  }
  const res = spawnSyncManaged("xclip", ["-o", "-selection", "clipboard"], { encoding: "utf8", timeout: 4000 });
  if (res.status !== 0) throw new Error(String(res.stderr || "xclip failed").trim());
  return String(res.stdout ?? "");
}

/**
 * 受控读取本机剪贴板（默认 `ask` 强制显式授权、自动凭据脱敏、附带外源间接提示词注入扫描，不落盘留存）。
 */
export function readLocalClipboard({
  explicitApproval = false,
  remote = false,
  headless = false,
  permissionMode = "default",
  redactSecrets = true,
  readClipboardImpl
} = {}) {
  const auth = assertDesktopSenseAuthorized({ explicitApproval, remote, headless, permissionMode });
  if (!auth.ok) return auth;

  const rawText = String(
    typeof readClipboardImpl === "function" ? readClipboardImpl() : defaultReadSystemClipboard()
  );
  const clipped = rawText.slice(0, MAX_CLIPBOARD_CHARS);
  const safeText = redactSecrets ? redactSecretText(clipped, { mode: "full" }) : clipped;
  const scan = scanPromptInjection(safeText, { toolName: "desktop_sense" });

  return {
    ok: true,
    persistedToDisk: false,
    untrustedExternalContent: true,
    truncated: rawText.length > MAX_CLIPBOARD_CHARS,
    text: safeText,
    injectionScan: {
      suspicious: Boolean(scan.suspicious),
      severity: scan.severity ?? "none",
      score: scan.score ?? 0
    }
  };
}

/**
 * 受控限定窗口范围截屏（默认 `ask` 强制显式授权 + 必须指定窗口范围 + 内存瞬态返回绝不静默留盘）。
 */
export async function captureScopedWindowScreenshot({
  explicitApproval = false,
  remote = false,
  headless = false,
  permissionMode = "default",
  windowTitle = "",
  bounds = null,
  captureImpl
} = {}) {
  const auth = assertDesktopSenseAuthorized({ explicitApproval, remote, headless, permissionMode });
  if (!auth.ok) return auth;

  const cleanWindow = String(windowTitle ?? "").trim().slice(0, 160);
  const hasValidBounds = Boolean(
    bounds &&
      typeof bounds === "object" &&
      Number.isFinite(Number(bounds.width)) &&
      Number(bounds.width) > 0 &&
      Number.isFinite(Number(bounds.height)) &&
      Number(bounds.height) > 0
  );
  if (!cleanWindow && !hasValidBounds) {
    return {
      ok: false,
      reason: "scope_required",
      error: "Window screenshot requires an explicit windowTitle or positive bounds scope (full-screen silent capture is forbidden)"
    };
  }
  if (typeof captureImpl !== "function") {
    return {
      ok: false,
      reason: "capture_backend_unconfigured",
      error: "No desktop window capture backend is attached in headless CLI mode; invoke via Equaxis Desktop runtime"
    };
  }

  const captured = await captureImpl({
    windowTitle: cleanWindow || undefined,
    bounds: hasValidBounds
      ? {
          x: Number(bounds.x ?? 0),
          y: Number(bounds.y ?? 0),
          width: Number(bounds.width),
          height: Number(bounds.height)
        }
      : undefined
  });
  const base64 = Buffer.isBuffer(captured?.pngBuffer)
    ? captured.pngBuffer.toString("base64")
    : String(captured?.base64 ?? "");
  if (!base64) {
    return { ok: false, reason: "empty_capture", error: "Window capture returned empty image data" };
  }

  return {
    ok: true,
    persistedToDisk: false,
    mimeType: "image/png",
    windowTitle: cleanWindow || undefined,
    width: Number(captured?.width ?? bounds?.width ?? 0),
    height: Number(captured?.height ?? bounds?.height ?? 0),
    base64
  };
}
