import React from "react";
import type { MidTurnSendMode } from "@shared/protocol";
import { useT, type Locale } from "../../lib/i18n";
import { SegmentedControl, SettingRow } from "./SettingsPrimitives";

export interface MidTurnSendModeSettingProps {
  isZh: boolean;
  value: MidTurnSendMode;
  onChange: (mode: MidTurnSendMode) => void;
}

/** Code 偏好设置：控制 Agent 回答过程中发送新消息时的默认行为（排队 / 立即插队） */
export const MidTurnSendModeSetting: React.FC<MidTurnSendModeSettingProps> = ({
  isZh,
  value,
  onChange
}) => {
  let propLocale: Locale = "en";
  if (isZh) {
    propLocale = "zh";
  }
  const t = useT(propLocale);

  return (
    <div data-testid="setting-mid-turn-send-mode">
      <SettingRow
        title={t("sx.midTurn.title")}
        description={t("sx.midTurn.description")}
        control={
          <SegmentedControl<MidTurnSendMode>
            value={value}
            onChange={onChange}
            options={[
              {
                value: "queue",
                label: t("sx.midTurn.queueLabel"),
                title: t("sx.midTurn.queueTitle")
              },
              {
                value: "steer",
                label: t("sx.midTurn.steerLabel"),
                title: t("sx.midTurn.steerTitle")
              }
            ]}
          />
        }
      />
    </div>
  );
};
