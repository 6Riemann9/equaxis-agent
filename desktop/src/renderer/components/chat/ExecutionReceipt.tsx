import React from "react";
import { Shield, ShieldAlert } from "lucide-react";
import type { ShellExecution } from "../../../shared/protocol/chat.js";
import type { TranslatorFn } from "../../lib/i18n";

export function ExecutionReceipt({ execution: run, t }: { execution: ShellExecution; t: TranslatorFn }) {
  const tiers = {
    host: t("vm.exec.host"), worktree: t("vm.exec.worktree"), container: t("vm.exec.container"),
    "os-sandbox": t("vm.exec.os"), ssh: "SSH"
  };
  const engines: Record<string, string> = {
    "windows-restricted-token": t("vm.exec.token"), "windows-appcontainer": "Windows AppContainer",
    bwrap: "Bubblewrap", seatbelt: "Seatbelt", docker: "Docker", podman: "Podman"
  };
  const networks = {
    "kernel-none": t("vm.exec.netNone"), "kernel-allowlist": t("vm.exec.netAllowlist"),
    "kernel-loopback": t("vm.exec.netLoopback"), "kernel-wfp": t("vm.exec.netWfp"),
    "proxy-env": t("vm.exec.netProxy"), unrestricted: t("vm.exec.netFull")
  };
  const changed = run.requestedTier && run.requestedTier !== run.effectiveTier;
  const warning = run.fallbackUsed || run.blockedBySandbox || run.escalated || run.writeRootWarning ||
    (changed && run.effectiveTier === "host");
  const Icon = warning ? ShieldAlert : Shield;
  const net = run.networkIsolationMode;
  const info = [
    run.blockedBySandbox && t("vm.exec.blocked"),
    run.escalated ? t("vm.exec.escalated") : run.fallbackUsed && t("vm.exec.fallback"),
    (run.requestedTier && changed ? tiers[run.requestedTier] + " → " : "") +
      ((run.engine && engines[run.engine]) || tiers[run.effectiveTier]),
    run.kernelIsolated === false && run.effectiveTier === "os-sandbox" && t("vm.exec.noKernel"),
    net && (!net.startsWith("kernel-") || run.networkEnforcedByKernel)
      ? networks[net] : t("vm.exec.netUnknown"),
    run.exitCode !== undefined && t("vm.exec.exit", { code: run.exitCode })
  ].filter(Boolean);
  const color = warning ? "text-[var(--status-warn)]" : "text-[var(--text-secondary)]";
  return (
    <div data-testid="execution-receipt" className={"flex items-start gap-1.5 px-3 pb-2 text-[11px] leading-4 " + color}>
      <Icon aria-hidden className="mt-0.5 h-3 w-3 shrink-0" />
      <div>{info.join(" · ")}{run.writeRootWarning && <div className="mt-1">{t("vm.exec.writeWarning")}</div>}</div>
    </div>
  );
}
