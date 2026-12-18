import fs from "node:fs";
import path from "node:path";
import type * as P from "../../shared/protocol.js";
import { defaultEquaxisHomeDir } from "../desktop-settings.js";
import { detectExternalIdes, isPathWithinAnyRoot, launchExternalIde } from "../external-ide.js";
import type { WorkspaceAuthManager } from "./workspace-auth.js";

export interface ExternalIdeOpsContext {
  getSettings: () => Promise<P.DesktopSettings>;
  defaultCwd: string;
  workspaceAuth: WorkspaceAuthManager;
  getAuthorizedWorkspaceRoots: () => string[];
  isAuthorizedReadPath: (targetPath: string) => boolean;
}

export async function listExternalIdesOperation(
  ctx: Pick<ExternalIdeOpsContext, "getSettings">,
  params?: P.SystemListExternalIdesParams
): Promise<P.SystemListExternalIdesResult> {
  const settings = await ctx.getSettings();
  const preferredIde = settings.code.preferredExternalIde ?? "auto";
  const customIdeCommand = settings.code.customExternalIdeCommand ?? "";
  const ides = detectExternalIdes({
    customCommand: customIdeCommand,
    forceRefresh: Boolean(params?.forceRefresh)
  });
  return { ides, preferredIde, customIdeCommand, platform: process.platform };
}

export async function openInExternalIdeOperation(
  ctx: ExternalIdeOpsContext,
  params: P.SystemOpenInIdeParams
): Promise<P.SystemOpenInIdeResult> {
  const raw = typeof params?.path === "string" ? params.path.trim() : "";
  if (!raw || raw.includes("\0")) {
    throw new Error("Target path is required");
  }
  const baseCwd = ctx.workspaceAuth.getActiveWorkspaceCwd() || ctx.defaultCwd;
  const resolvedTarget = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(baseCwd, raw);
  const settings = await ctx.getSettings();
  const allowedRoots = [
    defaultEquaxisHomeDir(),
    ctx.defaultCwd,
    settings.cowork.artifactsDir,
    ...ctx.getAuthorizedWorkspaceRoots()
  ]
    .filter(Boolean)
    .map((root) => ctx.workspaceAuth.resolveCanonicalOrAbs(root));
  const realTarget = ctx.workspaceAuth.resolveCanonicalOrAbs(resolvedTarget);
  if (!isPathWithinAnyRoot(allowedRoots, realTarget) && !ctx.isAuthorizedReadPath(realTarget)) {
    throw new Error(`Refusing to open path outside authorized Equaxis directories: ${raw}`);
  }
  if (!fs.existsSync(realTarget)) {
    throw new Error(`Target path does not exist: ${raw}`);
  }
  const stat = fs.statSync(realTarget);
  return await launchExternalIde({
    targetPath: realTarget,
    isDirectory: stat.isDirectory(),
    line: params.line,
    column: params.column,
    ideId: params.ideId,
    preferredIde: settings.code.preferredExternalIde ?? "auto",
    customCommand: settings.code.customExternalIdeCommand ?? ""
  });
}
