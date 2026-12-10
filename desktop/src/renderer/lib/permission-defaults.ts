import type { PermissionMode } from "@shared/protocol";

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

/**
 * 解析切换/读取指定会话时的目标权限模式：
 * 1. 若用户在当前运行期对该会话显式设定过权限，优先保留单会话设定；
 * 2. 若会话自身记录是非 default 的显式模式，保留该会话模式；
 * 3. 否则回落到当前项目/全局有效默认模式，避免未设置过的历史 "default" 覆盖用户的 Auto 等默认偏好。
 */
export function resolveSessionTargetPermissionMode(params: {
  sessionId: string;
  sessionPermissionMode?: PermissionMode;
  explicitSessionModes: ReadonlyMap<string, PermissionMode>;
  effectiveDefault: PermissionMode;
}): PermissionMode {
  const explicitMode = params.explicitSessionModes.get(params.sessionId);
  if (explicitMode) {
    return explicitMode;
  }
  // 防止跨重启时旧会话残留的 Zen 全放行模式在未设为默认的情况下静默继承生效
  if (params.sessionPermissionMode === "zen" && params.effectiveDefault !== "zen") {
    return params.effectiveDefault;
  }
  if (params.sessionPermissionMode && params.sessionPermissionMode !== "default") {
    return params.sessionPermissionMode;
  }
  return params.effectiveDefault;
}
