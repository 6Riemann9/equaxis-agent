import type { PermissionMode, PermissionModeMeta } from "@shared/protocol";

export const PRIMARY_PERMISSION_MODE_IDS: readonly PermissionMode[] = [
  "default",
  "plan",
  "auto",
  "zen"
] as const;

export const ADVANCED_PERMISSION_MODE_IDS: readonly PermissionMode[] = [
  "acceptEdits",
  "dontAsk",
  "bypass"
] as const;

export const CYCLE_PERMISSION_MODE_IDS: readonly PermissionMode[] = [
  "default",
  "plan",
  "auto"
] as const;

export interface PartitionDesktopPermissionModesParams {
  modes: readonly PermissionModeMeta[];
  sandboxed: boolean;
  currentMode?: PermissionMode | "" | null;
}

export interface PartitionDesktopPermissionModesResult {
  primary: PermissionModeMeta[];
  advanced: PermissionModeMeta[];
  isCurrentAdvanced: boolean;
}

/**
 * 将权限模式列表拆分为桌面端一级主菜单（4 档常用）与高级/自动化折叠区，
 * 宿主机（!sandboxed）默认隐藏不可用的 bypass 选项，仅在当前态意外为 bypass 时保底展示。
 */
export function partitionDesktopPermissionModes(
  params: PartitionDesktopPermissionModesParams
): PartitionDesktopPermissionModesResult {
  const { modes, sandboxed, currentMode } = params;
  const byId = new Map<PermissionMode, PermissionModeMeta>();
  for (const meta of modes) {
    byId.set(meta.id, meta);
  }

  const assigned = new Set<PermissionMode>();
  const primary: PermissionModeMeta[] = [];
  for (const id of PRIMARY_PERMISSION_MODE_IDS) {
    const meta = byId.get(id);
    if (meta) {
      primary.push(meta);
      assigned.add(id);
    }
  }

  const shouldIncludeAdvanced = (meta: PermissionModeMeta): boolean => {
    if (meta.requiresSandbox && !sandboxed && currentMode !== meta.id) {
      return false;
    }
    return true;
  };

  const advanced: PermissionModeMeta[] = [];
  for (const id of ADVANCED_PERMISSION_MODE_IDS) {
    const meta = byId.get(id);
    if (meta) {
      assigned.add(id);
      if (shouldIncludeAdvanced(meta)) {
        advanced.push(meta);
      }
    }
  }

  // 保底接纳未显式归组的扩展模式，避免协议扩容时界面静默丢项
  for (const meta of modes) {
    if (!assigned.has(meta.id) && shouldIncludeAdvanced(meta)) {
      advanced.push(meta);
    }
  }

  const isCurrentAdvanced = Boolean(currentMode && advanced.some((m) => m.id === currentMode));
  return { primary, advanced, isCurrentAdvanced };
}

/**
 * 解析 Shift+Tab 快捷键的下一个权限模式：仅在安全高频 3 档（default → plan → auto）间循环，
 * 若当前处于 zen 或任意高级模式，按一次直接复位回 default。
 */
export function resolveNextCyclePermissionMode(currentMode: PermissionMode): PermissionMode {
  const idx = CYCLE_PERMISSION_MODE_IDS.indexOf(currentMode);
  if (idx === -1) return "default";
  return CYCLE_PERMISSION_MODE_IDS[(idx + 1) % CYCLE_PERMISSION_MODE_IDS.length] ?? "default";
}

export interface ResolveDefaultPermissionModeParams {
  projectDefaultPermissionMode: PermissionMode | null | undefined;
  globalDefaultPermissionMode?: PermissionMode | null;
  sandboxed: boolean;
  allowBypassInSandbox?: boolean;
}

/** 按「项目默认 > 全局默认 > default」解析当前应生效的默认权限模式（含沙箱与 bypass 开关校验） */
export function resolveEffectiveDefaultPermissionMode(
  params: ResolveDefaultPermissionModeParams
): PermissionMode {
  const canBypass = params.sandboxed && params.allowBypassInSandbox !== false;
  const pickIfAllowed = (mode: PermissionMode | null | undefined): PermissionMode | null => {
    if (!mode) return null;
    if (mode === "bypass" && !canBypass) return null;
    return mode;
  };
  return (
    pickIfAllowed(params.projectDefaultPermissionMode) ??
    pickIfAllowed(params.globalDefaultPermissionMode) ??
    "default"
  );
}

const KNOWN_PERMISSION_MODES: ReadonlySet<string> = new Set<PermissionMode>([
  ...PRIMARY_PERMISSION_MODE_IDS,
  ...ADVANCED_PERMISSION_MODE_IDS
]);

/**
 * 解析切换/读取指定会话时的目标权限模式：
 * 1. 若用户在当前运行期对该会话显式设定过权限且当前策略允许，优先保留单会话设定；
 * 2. 若会话自身持久化的模式合法（含 zen）且未被策略/沙箱禁止，按会话记住并保留；
 * 3. 否则回落到当前项目/全局有效默认模式，避免未设置过的历史 "default" 覆盖用户的 Auto 等默认偏好。
 */
export function resolveSessionTargetPermissionMode(params: {
  sessionId: string;
  sessionPermissionMode?: PermissionMode;
  explicitSessionModes: ReadonlyMap<string, PermissionMode>;
  effectiveDefault: PermissionMode;
  sandboxed?: boolean;
  allowBypassInSandbox?: boolean;
  disallowedModes?: ReadonlySet<PermissionMode>;
  allowedModes?: readonly PermissionMode[];
}): PermissionMode {
  const isAllowed = (mode: PermissionMode | undefined): mode is PermissionMode => {
    if (!mode || !KNOWN_PERMISSION_MODES.has(mode)) return false;
    if (params.disallowedModes?.has(mode)) return false;
    if (Array.isArray(params.allowedModes) && !params.allowedModes.includes(mode)) return false;
    if (
      mode === "bypass" &&
      (params.sandboxed === false || params.allowBypassInSandbox === false)
    ) {
      return false;
    }
    return true;
  };

  const explicitMode = params.explicitSessionModes.get(params.sessionId);
  if (isAllowed(explicitMode)) {
    return explicitMode;
  }
  if (
    params.sessionPermissionMode &&
    params.sessionPermissionMode !== "default" &&
    isAllowed(params.sessionPermissionMode)
  ) {
    return params.sessionPermissionMode;
  }
  return isAllowed(params.effectiveDefault) ? params.effectiveDefault : "default";
}
