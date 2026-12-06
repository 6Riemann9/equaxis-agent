import React from "react";
import type { MidTurnSendMode } from "@shared/protocol";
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
}) => (
  <div data-testid="setting-mid-turn-send-mode">
    <SettingRow
      title={isZh ? "回答中发送消息方式" : "Sending messages while replying"}
      description={
        isZh
          ? "排队：暂存于输入框上方并支持右侧修改、取消或插队；插队：直接介入引导当前回答"
          : "Queue: stage above the composer to edit, cancel, or steer; Steer: guide the active reply immediately"
      }
      control={
        <SegmentedControl<MidTurnSendMode>
          value={value}
          onChange={onChange}
          options={[
            {
              value: "queue",
              label: isZh ? "排队" : "Queue",
              title: isZh ? "等待当前回答完成后自动发送，可编辑/取消/插队" : "Queue until reply completes (edit, cancel, or steer)"
            },
            {
              value: "steer",
              label: isZh ? "插队" : "Steer",
              title: isZh ? "立即介入并引导当前回答方向" : "Interrupt and steer the current reply immediately"
            }
          ]}
        />
      }
    />
  </div>
);
