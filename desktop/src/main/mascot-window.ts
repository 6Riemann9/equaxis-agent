import fs from "node:fs";
import path from "node:path";
import * as electron from "electron";
import type { BrowserWindow, Point, Rectangle } from "electron";
import { DEFAULT_MASCOT, MASCOT_ACTIONS, MASCOT_REMARKS, type MascotAction, type MascotFrame, type MascotRemark } from "../shared/mascot.js";
import type { DesktopSettings } from "../shared/protocol.js";
import { isDesktopPoint, mascotBounds, speechBounds } from "./mascot-bounds.js";
import { MascotSpeech } from "./mascot-speech.js";

interface MascotOptions {
  preload: string;
  settings: () => DesktopSettings;
  userData: () => string | null;
  openSettings: () => Promise<void>;
}

const sizes = { small: 144, medium: 208, large: 256 } as const;

/** One lightweight window for the whole desktop. It is deliberately NOT a
 * managed workbench window and has no access to the workbench RPC bridge. */
export class MascotWindow {
  private readonly owners = new Map<BrowserWindow, MascotAction>();
  private owner: BrowserWindow | null = null;
  private win: BrowserWindow | null = null;
  private anchor?: { pointer: Point; position: Point };
  private disposed = false;
  private ready = false;
  // Keep the requested DIPs. Reading back native bounds on a fractional DPI
  // display can add a pixel at every focus, pose change or window recreation.
  private placement?: Rectangle;
  private readonly speech = new MascotSpeech(() => this.sync());
  private side: "above" | "below" | null = null;

  constructor(private readonly options: MascotOptions) {}

  attach(owner: BrowserWindow) {
    const activate = () => {
      if (this.owner !== owner) this.speech.clear();
      this.owner = owner;
      this.sync();
    };
    owner.on("focus", activate);
    owner.on("show", activate);
    owner.once("closed", () => {
      this.owners.delete(owner);
      if (this.owner === owner) {
        this.speech.clear();
        this.owner = this.owners.keys().next().value ?? null;
      }
      this.sync();
    });
  }

  gesture(owner: BrowserWindow | null, gesture: MascotAction) {
    if (!owner || owner.isDestroyed() || !MASCOT_ACTIONS.includes(gesture)) return;
    this.owners.set(owner, gesture);
    if (this.owner !== owner && (owner.isFocused() || (!this.owner && owner.isVisible()))) {
      this.speech.clear();
      this.owner = owner;
    }
    if (this.owner === owner) this.sync();
  }

  remark(owner: BrowserWindow | null, kind: MascotRemark | null) {
    if (!this.win || !owner || this.owner !== owner || (kind !== null && !MASCOT_REMARKS.includes(kind))) return;
    this.speech.say(kind);
  }

  private get file() {
    const dir = this.options.userData();
    return dir ? path.join(dir, "mascot-position.json") : null;
  }

  private loadPosition(): Point | undefined {
    const file = this.file;
    if (!file || !fs.existsSync(file)) return;
    try {
      const saved: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
      if (isDesktopPoint(saved)) return { x: saved.x, y: saved.y };
    } catch {
      // catch-ok: A stale window location falls back to default placement at startup.
    }
  }

  private remember() {
    if (!this.placement) return;
    const { x, y } = this.placement;
    const file = this.file;
    if (!file) return;
    try {
      fs.writeFileSync(file, JSON.stringify({ x, y }), "utf8");
    } catch {
      // catch-ok: Keep the in-memory position if the profile is read-only.
    }
  }

  private bounds(pos?: Point) {
    const size = sizes[(this.options.settings().mascot ?? DEFAULT_MASCOT).size];
    const display = pos
      ? electron.screen.getDisplayNearestPoint({ x: pos.x + size / 2, y: pos.y + size / 2 })
      : electron.screen.getPrimaryDisplay();
    return mascotBounds(display.workArea, size, pos);
  }

  private place(position?: Point) {
    if (!this.win || this.win.isDestroyed()) return;
    this.anchor = undefined;
    this.speech.clear();
    this.side = null;
    this.placement = this.bounds(position);
    this.win.setBounds(this.placement);
    this.remember();
  }

  resetPosition() {
    this.place();
    this.sync();
    if (this.ready) this.win?.showInactive();
  }

  private readonly constrain = () => {
    this.place(this.placement);
    this.sync();
  };

  sync() {
    if (this.disposed) return;
    const settings = this.options.settings();
    const prefs = settings.mascot ?? DEFAULT_MASCOT;
    this.speech.configure(prefs.chatter);
    if (!prefs.enabled || !this.owner) {
      this.close();
      return;
    }
    const action = this.owners.get(this.owner);
    if (!action) return;
    if (!this.win) {
      if (!this.owner.isVisible() && !this.owner.isMinimized()) return;
      this.create(this.owner);
      return;
    }
    if (!this.ready) return;
    const current = this.placement;
    const size = sizes[prefs.size];
    if (current && current.width !== size) {
      this.place({
        x: current.x + (current.width - size) / 2,
        y: current.y + current.height - size
      });
    }
    const speech = this.anchor ? null : this.speech.bubble(settings.appearance.locale);
    const figure = this.placement!;
    const layout = speech ? speechBounds(electron.screen.getDisplayMatching(figure).workArea, figure) : null;
    const side = layout?.side ?? null;
    if (side !== this.side) {
      this.side = side;
      this.win.setBounds(layout?.rect ?? figure, false);
    }
    const frame: MascotFrame = {
      bubble: speech && side ? { ...speech, side } : null,
      outfit: prefs.outfit, pose: prefs.pose === "auto" ? action : prefs.pose,
      animated: prefs.animated, motion: settings.appearance.motion, locale: settings.appearance.locale
    };
    this.win.webContents.send("mascot:frame", frame);
  }

  private create(owner: BrowserWindow) {
    this.placement = this.bounds(this.placement ?? this.loadPosition());
    const win = new electron.BrowserWindow({
      ...this.placement,
      title: "Equaxis Mascot", frame: false, transparent: true, backgroundColor: "#00000000",
      show: false, hasShadow: false, thickFrame: false, alwaysOnTop: true, skipTaskbar: true,
      focusable: false, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
      webPreferences: {
        preload: this.options.preload,
        contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true,
        spellcheck: false, backgroundThrottling: true
      }
    });
    this.win = win;
    // Reapply after construction: Windows can add frame insets to the initial
    // bounds even when a transparent, non-resizable window has no visible frame.
    win.setBounds(this.placement);
    const contents = win.webContents;
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", (event) => event.preventDefault());
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.ipc.on("mascot:input", (event, command: unknown, value: unknown) => {
      if (this.win !== win || event.senderFrame !== contents.mainFrame) return;
      switch (command) {
        case "ready":
          this.ready = true;
          this.sync();
          break;
        case "painted":
          if (this.ready && !win.isVisible()) win.showInactive();
          break;
        case "settings":
          void this.options.openSettings().catch(() => console.warn("[Mascot] Could not open settings"));
          break;
        case "dismiss":
          this.speech.say(null);
          break;
        case "pass":
          if (!this.anchor && typeof value === "boolean") {
            win.setIgnoreMouseEvents(value, value ? { forward: true } : undefined);
          }
          break;
        case "start":
          if (this.placement && isDesktopPoint(value)) {
            this.anchor = { pointer: value, position: this.placement };
            if (this.side) this.sync();
          }
          break;
        case "move":
          if (this.anchor && isDesktopPoint(value)) {
            const { pointer, position } = this.anchor;
            const next = this.bounds({
              x: Math.round(position.x + value.x - pointer.x),
              y: Math.round(position.y + value.y - pointer.y)
            });
            // setPosition reuses the rounded native size on Windows. At fractional
            // DPI, that can enlarge the window on every pointer move.
            this.placement = next;
            win.setBounds(next, false);
          }
          break;
        case "end":
          if (this.anchor) this.remember();
          this.anchor = undefined;
          this.sync();
          break;
      }
    });
    electron.screen.on("display-removed", this.constrain);
    electron.screen.on("display-metrics-changed", this.constrain);
    win.once("closed", () => {
      electron.screen.off("display-removed", this.constrain);
      electron.screen.off("display-metrics-changed", this.constrain);
      if (this.win === win) {
        this.speech.clear();
        this.side = null;
        this.win = null;
        this.ready = false;
        this.anchor = undefined;
      }
    });
    // Resolve against the already trusted workbench (Vite or packaged app).
    void win.loadURL(new URL("/mascot.html", owner.webContents.getURL()).href).catch(() => {
      if (this.win !== win) return;
      this.close();
      console.warn("[Mascot] Could not load the desktop mascot");
    });
  }

  private close() {
    this.speech.clear();
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
  }

  dispose() {
    this.disposed = true;
    this.close();
    this.owners.clear();
    this.owner = null;
  }
}
