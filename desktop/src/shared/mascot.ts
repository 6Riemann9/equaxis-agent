/** Display-only preferences. Independent from the Companion worker / team protocol. */
export const MASCOT_ACTIONS = ["wave", "read", "offer", "type", "cheer", "rest"] as const;
export const MASCOT_FACES = ["idle", "think", "question", "focus", "happy", "sleepy", "worry"] as const;
export type MascotAction = (typeof MASCOT_ACTIONS)[number];
export type MascotPose = MascotAction | (typeof MASCOT_FACES)[number];
export type MascotOutfit = "jade" | "office";
export const MASCOT_CHATTER = ["off", "important", "normal", "chatty"] as const;
export const MASCOT_REMARKS = [
  "working", "reply", "read", "edit", "test", "build", "command",
  "approval", "question", "plan", "done", "review", "issue", "preview"
] as const;
export type MascotRemark = (typeof MASCOT_REMARKS)[number];

export interface MascotFrame {
  outfit: MascotOutfit;
  pose: MascotPose;
  animated: boolean;
  motion: "system" | "full" | "reduced";
  locale: "zh" | "en";
  bubble: { text: string; side: "above" | "below"; kind: MascotRemark } | null;
}

export function mascotSource(outfit: MascotOutfit, pose: MascotPose, animate = false) {
  return `./mascot/${outfit}-${pose}${animate ? "" : "-still"}.webp`;
}

export interface MascotSettings {
  enabled: boolean;
  outfit: MascotOutfit;
  size: "small" | "medium" | "large";
  animated: boolean;
  pose: "auto" | MascotPose;
  chatter: (typeof MASCOT_CHATTER)[number];
}

export const DEFAULT_MASCOT: Readonly<MascotSettings> = {
  enabled: true,
  outfit: "jade",
  size: "medium",
  animated: true,
  chatter: "normal",
  pose: "auto"
};

export function supportsPose(outfit: MascotOutfit, pose: unknown): pose is MascotPose {
  return MASCOT_ACTIONS.some((key) => key === pose)
    || (outfit === "jade" && MASCOT_FACES.some((key) => key === pose));
}

export function mergeMascotSettings(raw: unknown, base: MascotSettings = DEFAULT_MASCOT): MascotSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...base };
  const patch = raw as Record<string, unknown>;
  const outfit = patch.outfit === "jade" || patch.outfit === "office" ? patch.outfit : base.outfit;
  const pose = patch.pose === "auto" || supportsPose(outfit, patch.pose) ? patch.pose : base.pose;
  return {
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : base.enabled,
    outfit,
    size: patch.size === "small" || patch.size === "medium" || patch.size === "large" ? patch.size : base.size,
    animated: typeof patch.animated === "boolean" ? patch.animated : base.animated,
    chatter: MASCOT_CHATTER.find((mode) => mode === patch.chatter) ?? base.chatter ?? DEFAULT_MASCOT.chatter,
    pose: supportsPose(outfit, pose) ? pose : "auto"
  };
}
