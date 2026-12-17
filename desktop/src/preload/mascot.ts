import { ipcRenderer } from "electron";
import { mascotSource, type MascotFrame, type MascotPose } from "../shared/mascot.js";

// This window only displays local art. No API is exposed to its main world.
window.addEventListener("DOMContentLoaded", () => {
  const image = document.querySelector<HTMLImageElement>("#mascot")!;
  const bubble = document.querySelector<HTMLButtonElement>("#bubble")!;
  const spark = document.getElementById("spark")!;
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  const canForward = process.platform === "win32" || process.platform === "darwin";
  const send = (command: string, value?: unknown) => ipcRenderer.send("mascot:input", command, value);
  let frame: MascotFrame | undefined;
  let reaction: MascotPose | undefined;
  let resetTimer = 0;
  let press: { id: number; x: number; y: number; dragging: boolean } | undefined;
  let passing = false;

  // A small alpha map distinguishes the painted figure from the clear corners.
  // Sample once per changed asset; no repaint loop or cursor polling.
  const map = document.createElement("canvas");
  map.width = map.height = 96;
  const ctx = map.getContext("2d", { willReadFrequently: true });
  let alpha: Uint8ClampedArray | undefined;
  function hit(event: MouseEvent) {
    const rect = image.getBoundingClientRect();
    const x = Math.floor((event.clientX - rect.left) * map.width / rect.width);
    const y = Math.floor((event.clientY - rect.top) * map.height / rect.height);
    if (x < 0 || y < 0 || x >= map.width || y >= map.height) return false;
    return !alpha || alpha[4 * (y * map.width + x) + 3] > 18;
  }
  function passThrough(value: boolean) {
    if (canForward && value !== passing) {
      passing = value;
      send("pass", value);
    }
  }

  function animate() {
    return frame?.animated && frame.motion !== "reduced" && (frame.motion === "full" || !reduced.matches);
  }
  function paint() {
    if (!frame) return;
    const pose = reaction ?? frame.pose;
    const src = mascotSource(frame.outfit, pose, animate());
    if (image.getAttribute("src") !== src) {
      image.src = src;
      image.dataset.pose = pose;
      image.dataset.outfit = frame.outfit;
    }
  }
  image.onload = () => {
    try {
      if (ctx) {
        ctx.clearRect(0, 0, map.width, map.height);
        ctx.drawImage(image, 0, 0, map.width, map.height);
        alpha = ctx.getImageData(0, 0, map.width, map.height).data;
      }
    } catch {
      // Keep the window usable on systems that disable canvas readback.
      alpha = undefined;
    }
    send("painted");
  };
  image.onerror = () => {
    if (!frame) return;
    const still = mascotSource(frame.outfit, reaction ?? frame.pose, false);
    if (image.getAttribute("src") !== still) image.src = still;
  };
  ipcRenderer.on("mascot:frame", (_event, next: MascotFrame) => {
    if (frame?.outfit !== next.outfit || frame?.pose !== next.pose) {
      window.clearTimeout(resetTimer);
      reaction = undefined;
    }
    const changed = frame?.bubble?.text !== next.bubble?.text;
    frame = next;
    document.body.dataset.side = next.bubble?.side ?? "";
    bubble.hidden = !next.bubble;
    bubble.dataset.kind = next.bubble?.kind ?? "";
    bubble.title = next.locale === "zh" ? "点击收起" : "Click to dismiss";
    if (changed) {
      bubble.textContent = next.bubble?.text ?? "";
      bubble.getAnimations().forEach((animation) => animation.cancel());
      if (next.bubble && animate()) {
        bubble.animate([{ opacity: 0, transform: "scale(.94)" }, { opacity: 1, transform: "scale(1)" }],
          { duration: 160, easing: "ease-out" });
      }
    }
    document.documentElement.lang = next.locale;
    image.alt = next.locale === "zh" ? "Equaxis 看板娘" : "Equaxis mascot";
    paint();
  });
  reduced.addEventListener("change", paint);
  bubble.addEventListener("click", () => send("dismiss"));

  function react(event: PointerEvent) {
    if (!frame) return;
    const rect = image.getBoundingClientRect();
    const head = event.clientY - rect.top < rect.height * .57;
    const pose = reaction ?? frame.pose;
    reaction = head && frame.outfit === "jade" ? (pose === "happy" ? "question" : "happy")
      : head || pose === "wave" ? (pose === "cheer" ? "wave" : "cheer") : "wave";
    paint();
    if (animate()) {
      spark.style.left = event.clientX + "px";
      spark.style.top = event.clientY + "px";
      spark.getAnimations().forEach((animation) => animation.cancel());
      spark.animate([
        { transform: "translateY(0) scale(.4)", opacity: 0 },
        { transform: "translateY(-9px) scale(1)", opacity: 1, offset: .3 },
        { transform: "translateY(-34px) scale(.55)", opacity: 0 }
      ], { duration: 580, easing: "ease-out" });
    }
    window.clearTimeout(resetTimer);
    resetTimer = window.setTimeout(() => { reaction = undefined; paint(); }, 2300);
  }

  // Forwarded hover events on Windows are mouse events, even while the
  // underlying application owns the pointer.
  window.addEventListener("mousemove", (event) => {
    if (press) return;
    const inside = hit(event);
    document.body.classList.toggle("hovering", inside);
    passThrough(!inside && event.target !== bubble);
  });
  document.addEventListener("mouseleave", () => {
    document.body.classList.remove("hovering");
  });
  document.body.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !event.isPrimary || !hit(event)) return;
    passThrough(false);
    document.body.setPointerCapture(event.pointerId);
    press = { id: event.pointerId, x: event.screenX, y: event.screenY, dragging: false };
  });
  window.addEventListener("pointermove", (event) => {
    if (!press || press.id !== event.pointerId) return;
    if (press.dragging && (event.buttons & 1) === 0) return;
    if (!press.dragging) {
      if (Math.hypot(event.screenX - press.x, event.screenY - press.y) < 4) return;
      press.dragging = true;
      document.body.classList.add("dragging");
      send("start", { x: press.x, y: press.y });
    }
    send("move", { x: event.screenX, y: event.screenY });
  });
  function release(event: PointerEvent) {
    if (!press || event.pointerId !== press.id) return;
    if (press.dragging) send("end");
    else if (event.type === "pointerup") react(event);
    press = undefined;
    document.body.classList.remove("dragging");
  }
  window.addEventListener("pointerup", release);
  window.addEventListener("pointercancel", release);
  window.addEventListener("lostpointercapture", (event) => {
    if (!press || event.pointerId !== press.id) return;
    // Collapsing the speech bubble on "start" calls win.setBounds, which can make
    // Windows/Chromium drop pointer capture mid-drag even while the button stays held.
    if (press.dragging) {
      try {
        document.body.setPointerCapture(event.pointerId);
        return;
      } catch {
        // catch-ok: fall back to releasing drag if the pointer is no longer active
      }
    }
    release(event);
  });
  window.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    if (!press && hit(event)) send("settings");
  });
  send("ready");
}, { once: true });
