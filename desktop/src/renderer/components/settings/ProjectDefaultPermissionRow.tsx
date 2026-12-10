import React, { useMemo, useState } from "react";
import { Shield } from "lucide-react";
import { PERMISSION_MODES, type PermissionMode } from "@shared/protocol";
import { selectByLocale, useT, type Locale } from "../../lib/i18n";
import { SelectControl, SettingRow } from "./SettingsPrimitives";
import { ZenModeConfirmModal } from "../ZenModeConfirmModal";

export interface ProjectDefaultPermissionRowProps {
  locale: Locale;
  value: PermissionMode | "";
  sandboxed: boolean;
  onChange: (nextMode: PermissionMode | "") => void;
}

/**
 * 项目设置中的「默认权限模式」配置行，封装选项构建与切换 Zen 模式前的二次确认弹窗。
 */
export const ProjectDefaultPermissionRow: React.FC<ProjectDefaultPermissionRowProps> = ({
  locale,
  value,
  sandboxed,
  onChange
}) => {
  const t = useT(locale);
  const [pendingZenConfirm, setPendingZenConfirm] = useState(false);

  const permissionOptions = useMemo(() => {
    const opts: Array<{ value: PermissionMode | ""; label: string; disabled?: boolean }> = [
      { value: "", label: t("projects.permNoOverride") }
    ];
    for (const meta of PERMISSION_MODES) {
      const label = selectByLocale(t.locale, meta.labelZh, meta.label);
      const disabled = Boolean(meta.requiresSandbox && !sandboxed);
      opts.push({
        value: meta.id,
        label: disabled ? `${label} (${t("projects.sandboxOnlyTag")})` : label,
        disabled
      });
    }
    return opts;
  }, [t, sandboxed]);

  return (
    <SettingRow
      icon={<Shield className="h-4 w-4 text-[var(--accent-primary)]" />}
      title={t("projects.defaultPermMode")}
      description={
        !sandboxed
          ? `${t("projects.defaultPermDesc")} · ${t("sandboxOnlyBypass")}`
          : t("projects.defaultPermDesc")
      }
      control={
        <>
          <SelectControl
            value={value}
            options={permissionOptions}
            onChange={(val) => {
              if (val === "zen" && value !== "zen") {
                setPendingZenConfirm(true);
                return;
              }
              onChange(val === "bypass" && !sandboxed ? value : val);
            }}
            className="w-full min-w-0 max-w-full sm:w-[220px]"
          />
          <ZenModeConfirmModal
            open={pendingZenConfirm}
            locale={locale}
            onCancel={() => setPendingZenConfirm(false)}
            onConfirm={() => {
              setPendingZenConfirm(false);
              onChange("zen");
            }}
          />
        </>
      }
    />
  );
};
