import type { DesktopShortcutBindings, QuickEntryReport, QuickEntryStatus } from "../shared/protocol.js";
import { findAllShortcutConflicts, normalizeShortcutCombo } from "../shared/shortcuts.js";
import { markQuickEntry, otherQuickEntryPid } from "./quick-entry-windows.js";

type ShortcutApi = Pick<Electron.GlobalShortcut, "register" | "unregister" | "isRegistered">;
const alternatives = ["Mod+Alt+Space", "Mod+Alt+Shift+Space", "Mod+Alt+Shift+Q", "Mod+Alt+Shift+J"];

export function quickEntryAccelerator(raw: string): string | null {
  if (!raw.trim()) return "";
  const combo = normalizeShortcutCombo(raw);
  return combo ? combo.replace(/^Mod\+/, "CommandOrControl+") : null;
}

/** Own only the Quick Entry accelerator, including a temporary reservation during a save. */
export class QuickEntryBinding {
  private configured = "";
  private active = "";
  private rejected = "";
  private bindings: Partial<DesktopShortcutBindings> = {};
  private readonly held = new Set<string>();

  constructor(private readonly shortcuts: ShortcutApi, private readonly wake: () => void) {}

  status(): QuickEntryStatus {
    const key = quickEntryAccelerator(this.configured);
    if (key === null) return "invalid";
    if (!key) return "disabled";
    return this.active === key && this.shortcuts.isRegistered(key) ? "active" : "unavailable";
  }

  report(rejected?: string): QuickEntryReport {
    const state = this.status();
    const failed = rejected && rejected === this.rejected ? rejected : state === "unavailable" ? this.configured : "";
    const key = quickEntryAccelerator(failed);
    if (!key) return { state };
    const otherEquaxisPid = otherQuickEntryPid(key);
    // Only probe our own short list, release immediately, then check again on the actual save.
    const alternative = alternatives.find((combo) => {
      const candidate = quickEntryAccelerator(combo);
      if (!candidate || candidate === key || this.held.has(candidate)) return false;
      if (findAllShortcutConflicts(this.bindings, combo)[combo]) return false;
      try {
        if (!this.shortcuts.register(candidate, () => {})) return false;
        this.shortcuts.unregister(candidate);
        return true;
      } catch { return false; }
    });
    return { state, otherEquaxisPid, alternative };
  }

  diagnosticCombo(combo: unknown): string | null {
    if (typeof combo !== "string" || !combo) return null;
    if (combo !== this.rejected && !(combo === this.configured && this.status() === "unavailable")) return null;
    return normalizeShortcutCombo(combo);
  }

  private acquire(key: string): boolean {
    try {
      if (this.held.has(key) && this.shortcuts.isRegistered(key)) return true;
      if (!this.shortcuts.register(key, this.wake)) return false;
      this.held.add(key);
      markQuickEntry(key, true);
      return true;
    } catch {
      // Some platforms reject reserved or unsupported accelerators by throwing.
      return false;
    }
  }

  private release(key: string): void {
    if (!this.held.delete(key)) return;
    this.shortcuts.unregister(key);
    markQuickEntry(key, false);
  }

  /** Called on startup, settings import and after a successful settings write. */
  sync(shortcut: string, bindings: Partial<DesktopShortcutBindings> = {}): void {
    this.bindings = bindings;
    if (this.configured !== shortcut) this.rejected = "";
    this.configured = shortcut;
    const key = quickEntryAccelerator(shortcut);
    const previous = this.active;
    this.active = key && this.acquire(key) ? key : "";
    if (previous !== this.active) this.release(previous);
  }

  /** Reject a conflicting edit before it can overwrite the last working shortcut. */
  async save<T>(shortcut: string, persist: () => Promise<T>): Promise<T> {
    const key = quickEntryAccelerator(shortcut);
    if (key === null || shortcut.length > 48) throw new Error("QUICK_ENTRY_INVALID");
    if (key && !this.acquire(key)) {
      this.rejected = shortcut;
      throw new Error("QUICK_ENTRY_UNAVAILABLE");
    }
    this.rejected = "";
    try {
      return await persist();
    } finally {
      // A successful write calls sync. On failure undo only the new reservation.
      if (key && key !== this.active) this.release(key);
    }
  }

  dispose(): void {
    for (const key of this.held) this.release(key);
    this.active = "";
  }
}
