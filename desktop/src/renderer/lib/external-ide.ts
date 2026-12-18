/**
 * 渲染层外部 IDE 探测缓存、首选切换与精准行号打开封装。
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  DetectedExternalIde,
  ExternalIdeId,
  ExternalIdePreference,
  SystemOpenInIdeResult
} from "@shared/protocol";
import { getDesktopClient } from "./client";
import { sanitizeUserFacingError } from "./sanitize-notice";
import { useDesktopStore } from "../store/useDesktopStore";

const CLIENT_IDE_CACHE_TTL_MS = 15_000;
let cachedIdes: DetectedExternalIde[] | null = null;
let cachedAt = 0;

/** 当前客户端环境是否支持调用主进程外部 IDE 启动器（仅 Electron 桌面端暴露）。 */
export function canOpenInExternalIde(): boolean {
  const api = getDesktopClient();
  return Boolean(api.isElectron && typeof api.systemOpenInIde === "function");
}

/** 根据用户偏好与已探测列表解析当前默认外部 IDE。 */
export function resolvePreferredExternalIde(
  ides: readonly DetectedExternalIde[],
  preferredIde: ExternalIdePreference = "auto"
): DetectedExternalIde | null {
  if (preferredIde !== "auto") {
    const matched = ides.find((item) => item.id === preferredIde && item.available);
    if (matched) return matched;
  }
  return ides.find((item) => item.available) ?? null;
}

/** 在 `"auto"` 与所有已安装的外部 IDE 间循环切换首选 IDE。 */
export function cyclePreferredExternalIde(
  ides: readonly DetectedExternalIde[],
  current: ExternalIdePreference
): ExternalIdePreference {
  const choices: ExternalIdePreference[] = [
    "auto",
    ...ides.filter((item) => item.available).map((item) => item.id)
  ];
  if (choices.length <= 1) return "auto";
  const idx = choices.indexOf(current);
  return choices[(idx + 1) % choices.length];
}

/** 统一拉起外部 IDE 打开指定文件或目录（可选精准行/列跳转），失败时写入顶栏提示。 */
export async function openTargetInExternalIde(params: {
  path: string;
  line?: number;
  column?: number;
  ideId?: ExternalIdeId;
}): Promise<SystemOpenInIdeResult | null> {
  const api = getDesktopClient();
  if (!api.isElectron || typeof api.systemOpenInIde !== "function") {
    return null;
  }
  const targetPath = String(params.path ?? "").trim();
  if (!targetPath) return null;
  try {
    return await api.systemOpenInIde({
      path: targetPath,
      line: params.line,
      column: params.column,
      ideId: params.ideId
    });
  } catch (err) {
    useDesktopStore.setState({ permissionNotice: sanitizeUserFacingError(err) });
    return null;
  }
}

/** 轻量订阅已探测外部 IDE 列表及用户首选配置，支持按需刷新与持久化切换。 */
export function useExternalIdes(enabled: boolean): {
  ides: DetectedExternalIde[];
  availableIdes: DetectedExternalIde[];
  activeIde: DetectedExternalIde | null;
  preferredIde: ExternalIdePreference;
  refresh: (force?: boolean) => Promise<void>;
  setPreferredIde: (next: ExternalIdePreference) => Promise<void>;
} {
  const preferredIde =
    (useDesktopStore((s) => s.settings.code.preferredExternalIde) as ExternalIdePreference | undefined) ??
    "auto";
  const updateSettings = useDesktopStore((s) => s.updateSettings);
  const [ides, setIdes] = useState<DetectedExternalIde[]>(() => cachedIdes ?? []);

  const refresh = useCallback(async (force = false) => {
    const api = getDesktopClient();
    if (!api.isElectron || typeof api.systemListExternalIdes !== "function") return;
    if (!force && cachedIdes && Date.now() - cachedAt < CLIENT_IDE_CACHE_TTL_MS) {
      setIdes(cachedIdes);
      return;
    }
    try {
      const res = await api.systemListExternalIdes({ forceRefresh: force });
      if (Array.isArray(res?.ides)) {
        cachedIdes = res.ides;
        cachedAt = Date.now();
        setIdes(res.ides);
      }
    } catch {
      // catch-ok: 探测外部 IDE 失败时保留空列表或既有缓存，点击打开时再由 RPC 返回具体错误
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void refresh(false);
  }, [enabled, refresh]);

  const availableIdes = useMemo(() => ides.filter((item) => item.available), [ides]);
  const activeIde = useMemo(
    () => resolvePreferredExternalIde(ides, preferredIde),
    [ides, preferredIde]
  );

  const setPreferredIde = useCallback(
    async (next: ExternalIdePreference) => {
      if (typeof updateSettings === "function") {
        await updateSettings({ code: { preferredExternalIde: next } });
      }
    },
    [updateSettings]
  );

  return { ides, availableIdes, activeIde, preferredIde, refresh, setPreferredIde };
}
