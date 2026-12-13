import { execFile } from "node:child_process";
import { mkdirSync, readdirSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow } from "electron";
import { matchesShortcutEvent } from "../shared/shortcuts.js";

// Each running copy marks only accelerators it successfully registered. Keep the marker
// in the user's temp directory, independent of Electron's profile, and never trust stale PIDs.
const markerRoot = () => join(tmpdir(), "equaxis-quick-entry");
const markerPrefix = (key: string) => Buffer.from(key).toString("hex") + "-";

export function markQuickEntry(key: string, owned: boolean): void {
  if (process.platform !== "win32") return;
  const marker = join(markerRoot(), markerPrefix(key) + process.pid);
  try {
    if (owned) {
      mkdirSync(marker, { recursive: true });
      // Clean up markers left by crashed or force-restarted copies of this binding.
      otherQuickEntryPid(key);
    } else {
      rmdirSync(marker);
    }
  } catch {
    // catch-ok: A missing diagnostic marker must not interfere with a working shortcut.
  }
}

export function otherQuickEntryPid(key: string): number | undefined {
  if (process.platform !== "win32") return;
  const prefix = markerPrefix(key);
  try {
    for (const entry of readdirSync(markerRoot(), { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
      const pid = Number(entry.name.slice(prefix.length));
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || entry.name !== prefix + pid) continue;
      try {
        process.kill(pid, 0);
        return pid;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ESRCH") continue;
        try {
          rmdirSync(join(markerRoot(), entry.name));
        } catch {
          // catch-ok: A concurrent instance may have already removed the empty stale marker.
        }
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

// Only invoked by the explicit "Identify responding app" action after focus leaves Equaxis.
// Query one foreground process name. Don't capture keys, window titles, or executable paths.
const foregroundScript = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -Name QuickEntry -Namespace Equaxis -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern System.IntPtr GetForegroundWindow();
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern uint GetWindowThreadProcessId(System.IntPtr window, out uint processId);
'@
$owner = [uint32]0
$null = [Equaxis.QuickEntry]::GetWindowThreadProcessId([Equaxis.QuickEntry]::GetForegroundWindow(), [ref]$owner)
if ($owner -gt 0 -and $owner -ne ${process.pid}) {
  [Console]::Write([System.Diagnostics.Process]::GetProcessById($owner).ProcessName)
}`;

async function respondingApp(): Promise<string | null> {
  if (process.platform !== "win32" || !process.env.SystemRoot) return null;
  const exe = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise((resolve) => {
    execFile(exe, ["-NoProfile", "-NonInteractive", "-Command", foregroundScript],
      { windowsHide: true, timeout: 3500, maxBuffer: 4096, encoding: "utf8" }, (error, output) => {
        const name = output?.trim();
        resolve(!error && name && name.length <= 255 ? `${name}.exe` : null);
      });
  });
}

const pending = new WeakMap<BrowserWindow, () => void>();

export function detectQuickEntryApp(win: BrowserWindow, combo: string | null): Promise<string | null> | null {
  pending.get(win)?.();
  if (!combo || process.platform !== "win32" || win.isDestroyed() || !win.isFocused()) return null;
  const contents = win.webContents;
  const parts = combo.split("+");
  return new Promise((resolve) => {
    // Windows may consume the final key. Require at least the expected modifiers in
    // this window immediately before focus moves. A focus change alone proves nothing.
    let matchedAt = 0;
    const onInput = (_event: Electron.Event, input: Electron.Input) => {
      if (input.type !== "keyDown") return;
      const modifiersMatch = input.control === parts.includes("Mod") && input.alt === parts.includes("Alt")
        && input.shift === parts.includes("Shift") && !input.meta;
      const modifier = ["Control", "Alt", "Shift"].includes(input.key);
      const matched = modifier ? parts.length > 1 && modifiersMatch : matchesShortcutEvent(combo, {
        key: input.key, code: input.code, ctrlKey: input.control, metaKey: input.meta,
        altKey: input.alt, shiftKey: input.shift
      });
      matchedAt = matched ? Date.now() : 0;
    };
    const cleanup = () => {
      clearTimeout(timeout);
      contents.removeListener("before-input-event", onInput);
      win.removeListener("blur", onBlur);
      win.removeListener("minimize", stop);
      win.removeListener("hide", stop);
      win.removeListener("closed", stop);
      pending.delete(win);
    };
    const stop = () => {
      cleanup();
      resolve(null);
    };
    const onBlur = () => {
      cleanup();
      resolve(Date.now() - matchedAt <= 1500 ? respondingApp() : null);
    };
    const timeout = setTimeout(stop, 8000);
    pending.set(win, stop);
    contents.on("before-input-event", onInput);
    win.once("blur", onBlur);
    win.once("minimize", stop);
    win.once("hide", stop);
    win.once("closed", stop);
  });
}
