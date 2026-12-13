import React from "react";
import { VoiceSettingsSection } from "../VoiceSettingsSection";
import { VoiceTtsSettingsSection } from "../VoiceTtsSettingsSection";

export const VoiceTab: React.FC = () => (
  <div className="space-y-6">
    <VoiceSettingsSection />
    <VoiceTtsSettingsSection />
  </div>
);
