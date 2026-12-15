import type { ComposerAttachment } from "./composer-attachments";

export interface ComposerCommandAttachment {
  id: string;
  kind: "command";
  name: string;
}

export const MAX_COMPOSER_COMMANDS = 6;
const VALID_COMMAND_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_.:-]*$/;

export function makeAttachmentId(): string {
  return `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function createCommandAttachment(rawName: string): ComposerCommandAttachment | null {
  const cleaned = rawName.trim().replace(/^\/+/, "").trim();
  if (!cleaned || !VALID_COMMAND_NAME_RE.test(cleaned)) return null;
  return {
    id: makeAttachmentId(),
    kind: "command",
    name: cleaned
  };
}

export function appendCommandAttachment(
  existing: ComposerAttachment[],
  rawName: string
): ComposerAttachment[] {
  const cmd = createCommandAttachment(rawName);
  if (!cmd) return existing;
  const targetLower = cmd.name.toLowerCase();
  if (existing.some((item) => item.kind === "command" && item.name.toLowerCase() === targetLower)) {
    return existing;
  }
  const commandCount = existing.filter((item) => item.kind === "command").length;
  if (commandCount >= MAX_COMPOSER_COMMANDS) {
    return existing;
  }
  return [...existing, cmd];
}
