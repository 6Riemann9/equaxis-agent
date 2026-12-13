import React, { useState } from "react";
import { Cloud, Laptop, RefreshCw, Server } from "lucide-react";
import type { ExecutionEnv } from "@shared/protocol";
import { useT } from "../../../lib/i18n";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { SegmentedControl, SettingRow, SettingSection } from "../SettingsPrimitives";
import { SshWorkspaceConsole } from "./SshWorkspaceConsole";

export const SshRemoteTab: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const sshHosts = useDesktopStore((s) => s.sshHosts);
  const selectedSshHost = useDesktopStore((s) => s.selectedSshHost);
  const executionEnv = useDesktopStore((s) => s.executionEnv);
  const refreshSshHosts = useDesktopStore((s) => s.refreshSshHosts);
  const setExecutionEnv = useDesktopStore((s) => s.setExecutionEnv);
  const setSelectedSshHost = useDesktopStore((s) => s.setSelectedSshHost);
  const setSettingsOpen = useDesktopStore((s) => s.setSettingsOpen);

  const t = useT(locale);
  const [refreshingSsh, setRefreshingSsh] = useState(false);

  return (
    <div className="space-y-6">
      <SettingSection id="ssh-env" title={t("ssh.execEnvTitle")}>
        <SettingRow
          title={t("ssh.activeTarget")}
          control={
            <SegmentedControl<ExecutionEnv>
              value={executionEnv}
              onChange={(env) => setExecutionEnv(env)}
              options={[
                {
                  value: "local",
                  label: (
                    <span className="inline-flex items-center gap-1">
                      <Laptop className="h-3.5 w-3.5" />
                      <span>Local</span>
                    </span>
                  )
                },
                {
                  value: "cloud",
                  label: (
                    <span className="inline-flex items-center gap-1">
                      <Cloud className="h-3.5 w-3.5" />
                      <span>Cloud</span>
                    </span>
                  )
                },
                {
                  value: "ssh",
                  label: (
                    <span className="inline-flex items-center gap-1">
                      <Server className="h-3.5 w-3.5" />
                      <span>SSH</span>
                    </span>
                  )
                }
              ]}
            />
          }
        />
      </SettingSection>

      <section className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <p className="text-[12px] text-[var(--text-secondary)]">
            {t("settingsSshIntro")}
          </p>
          <button
            type="button"
            disabled={refreshingSsh}
            onClick={async () => {
              setRefreshingSsh(true);
              try {
                await refreshSshHosts();
              } finally {
                setRefreshingSsh(false);
              }
            }}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--border-strong)]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshingSsh ? "animate-spin" : ""}`} />
            <span>{t("settingsSshRefresh")}</span>
          </button>
        </div>

        {sshHosts.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-4 py-10 text-center text-[12px] text-[var(--text-muted)]">
            {t("settingsSshEmpty")}
          </div>
        ) : (
          <div className="space-y-2">
            {sshHosts.map((host) => {
              const active = executionEnv === "ssh" && selectedSshHost === host.alias;
              const endpoint = [
                host.user ? `${host.user}@` : "",
                host.hostName ?? host.alias,
                host.port ? `:${host.port}` : ""
              ].join("");
              return (
                <div
                  key={host.alias}
                  className={`flex items-center justify-between gap-3 rounded-xl px-3.5 py-2.5 transition-all ${
                    active
                      ? "bg-[var(--bg-active)] ring-1.5 ring-[var(--accent-primary)]"
                      : "bg-[var(--bg-surface)]/80 ring-1 ring-[var(--border-subtle)]/75"
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <Server className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                      <span className="truncate font-mono text-[12.5px] font-semibold text-[var(--text-primary)]">
                        {host.alias}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate pl-5 font-mono text-[11px] text-[var(--text-muted)]">
                      {endpoint}
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      setExecutionEnv("ssh");
                      setSelectedSshHost(host.alias);
                      setSettingsOpen(false);
                    }}
                    className={`shrink-0 rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                      active
                        ? "bg-[var(--accent-primary)] text-[var(--accent-ink)]"
                        : "border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {active ? t("ssh.active") : t("ssh.select")}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <SshWorkspaceConsole />
    </div>
  );
};
