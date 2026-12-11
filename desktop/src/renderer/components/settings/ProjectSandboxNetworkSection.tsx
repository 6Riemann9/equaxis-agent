import React, { useState } from "react";
import { Globe, Plus, ShieldCheck, Trash2, Wifi } from "lucide-react";
import type { SandboxNetworkPolicy, SandboxTunFakeIpPolicy } from "@shared/protocol";
import { selectByLocale, type Locale } from "../../lib/i18n";
import { SegmentedControl, SettingRow, SettingSection } from "./SettingsPrimitives";

export interface ProjectSandboxNetworkSectionProps {
  locale: Locale;
  workspaceTrusted: boolean;
  networkPolicy: SandboxNetworkPolicy;
  allowedHosts: string[];
  allowTunFakeIp: SandboxTunFakeIpPolicy;
  onChangeNetworkPolicy: (policy: SandboxNetworkPolicy) => void;
  onChangeAllowedHosts: (hosts: string[]) => void;
  onChangeAllowTunFakeIp: (mode: SandboxTunFakeIpPolicy) => void;
}

/** 校验 `sandbox.network.allowedHosts` 输入（hostname 或 host:port，禁止空白与 URL scheme）。 */
export function isValidSandboxHostInput(rawHost: string): boolean {
  const trimmed = rawHost.trim();
  if (!trimmed || trimmed.includes("\0") || /\s/.test(trimmed) || trimmed.includes("://")) {
    return false;
  }
  return true;
}

/**
 * 项目设置中的「沙箱出站网络策略」配置区块，对应 `.pi/equaxis.json` 的
 * `sandbox.network.{policy, allowedHosts, allowTunFakeIp}`。
 */
export const ProjectSandboxNetworkSection: React.FC<ProjectSandboxNetworkSectionProps> = ({
  locale,
  workspaceTrusted,
  networkPolicy,
  allowedHosts,
  allowTunFakeIp,
  onChangeNetworkPolicy,
  onChangeAllowedHosts,
  onChangeAllowTunFakeIp
}) => {
  const [hostInput, setHostInput] = useState("");
  const [inputError, setInputError] = useState<string | null>(null);

  const handleAddHost = () => {
    const trimmed = hostInput.trim();
    if (!trimmed) return;
    if (!isValidSandboxHostInput(trimmed)) {
      setInputError(
        selectByLocale(
          locale,
          "请输入有效主机名或 host:port（如 raw.githubusercontent.com 或 mirror.example:8443，不要包含 https:// 或空格）。",
          "Enter a valid hostname or host:port (e.g. raw.githubusercontent.com) without spaces or URL scheme."
        )
      );
      return;
    }
    const key = trimmed.toLowerCase();
    if (allowedHosts.some((item) => item.toLowerCase() === key)) {
      setInputError(
        selectByLocale(locale, "该域名已在白名单列表中。", "This host is already in allowedHosts.")
      );
      return;
    }
    setInputError(null);
    onChangeAllowedHosts([...allowedHosts, trimmed]);
    setHostInput("");
  };

  return (
    <SettingSection
      title={selectByLocale(locale, "沙箱出站网络与 SSRF 防护", "Sandbox Egress Network & SSRF Guard")}
      description={selectByLocale(
        locale,
        "控制 Shell 沙箱进程的外网出站范围；内置代理全模式强制拦截私网及云元数据 SSRF，web-crawler / browser 策略请前往「自定义 → 连接器」。",
        "Controls outbound connectivity for sandboxed shell tools. All modes enforce SSRF protection against private/metadata IPs; configure web-crawler / browser in Customize → Connectors."
      )}
      action={
        <span
          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
            workspaceTrusted
              ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
              : "bg-[var(--status-warn-soft)] text-[var(--status-warn)]"
          }`}
        >
          <ShieldCheck className="h-3.5 w-3.5" />
          <span>
            {workspaceTrusted
              ? selectByLocale(locale, "受信任工作区（默认 full）", "Trusted (default: full)")
              : selectByLocale(locale, "未受信任（锁定 allowlist）", "Untrusted (locked: allowlist)")}
          </span>
        </span>
      }
    >
      <SettingRow
        icon={<Globe className="h-4 w-4 text-[var(--accent-primary)]" />}
        title={selectByLocale(locale, "出站网络策略 (sandbox.network.policy)", "Egress Policy (sandbox.network.policy)")}
        description={selectByLocale(
          locale,
          "受信任项目默认 full（允许公网 + 本机回环，代理仍拦截私网 SSRF）；未受信任项目严格锁定 allowlist/none。",
          "Trusted projects default to full (public + loopback allowed, private SSRF still blocked). Untrusted projects enforce allowlist/none."
        )}
        control={
          <SegmentedControl<SandboxNetworkPolicy>
            value={networkPolicy}
            options={[
              { value: "full", label: selectByLocale(locale, "公网 (full)", "Full") },
              { value: "allowlist", label: selectByLocale(locale, "白名单", "Allowlist") },
              { value: "loopback", label: selectByLocale(locale, "仅本机", "Loopback") },
              { value: "none", label: selectByLocale(locale, "断网", "None") }
            ]}
            onChange={(next) => {
              setInputError(null);
              onChangeNetworkPolicy(next);
            }}
          />
        }
      />

      <SettingRow
        icon={<Wifi className="h-4 w-4 text-[var(--accent-primary)]" />}
        title={selectByLocale(locale, "TUN Fake-IP 代理兼容 (allowTunFakeIp)", "TUN Fake-IP Handling (allowTunFakeIp)")}
        description={selectByLocale(
          locale,
          "dns 放行域名解析出的 198.18.0.0/15 TUN Fake-IP 并继续拦截直连 IP；off 严格阻断所有 Fake-IP。",
          "dns allows Fake-IP 198.18.0.0/15 resolved from FQDNs while blocking literal IP probes; off blocks all Fake-IPs."
        )}
        control={
          <SegmentedControl<SandboxTunFakeIpPolicy>
            value={allowTunFakeIp}
            options={[
              { value: "dns", label: "DNS (dns)" },
              { value: "off", label: selectByLocale(locale, "严禁 (off)", "Off") },
              { value: "all", label: selectByLocale(locale, "全放行 (all)", "All") }
            ]}
            onChange={(next) => onChangeAllowTunFakeIp(next)}
          />
        }
      />

      <div className="space-y-2.5 px-4 py-3">
        <div className="flex items-center justify-between text-[11.5px] text-[var(--text-secondary)]">
          <span>
            {selectByLocale(
              locale,
              "允许出站白名单主机 (sandbox.network.allowedHosts，allowlist 模式下生效)",
              "Allowed egress hosts (sandbox.network.allowedHosts, active under allowlist)"
            )}
          </span>
          <span className="font-mono text-[var(--text-muted)]">{allowedHosts.length} hosts</span>
        </div>

        <div className="flex items-center gap-2">
          <input
            data-testid="project-sandbox-host-input"
            value={hostInput}
            onChange={(e) => {
              setHostInput(e.target.value);
              if (inputError) setInputError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                handleAddHost();
              }
            }}
            placeholder={selectByLocale(
              locale,
              "输入域名后点击添加，例如 raw.githubusercontent.com 或 *.github.com",
              "Enter hostname or pattern, e.g. raw.githubusercontent.com or *.github.com"
            )}
            className="h-8 min-w-0 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
          />
          <button
            type="button"
            data-testid="project-sandbox-host-add-btn"
            disabled={!hostInput.trim()}
            onClick={handleAddHost}
            className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-45"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{selectByLocale(locale, "添加域名", "Add Host")}</span>
          </button>
        </div>

        {inputError && (
          <div className="rounded-md border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-2.5 py-1.5 text-[11.5px] text-[var(--status-danger)]">
            {inputError}
          </div>
        )}

        <div className="flex flex-wrap gap-1.5 pt-0.5">
          {allowedHosts.map((host) => (
            <span
              key={host}
              className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-[11.5px] text-[var(--text-primary)]"
            >
              <span>{host}</span>
              <button
                type="button"
                aria-label={`Remove ${host}`}
                onClick={() => onChangeAllowedHosts(allowedHosts.filter((h) => h !== host))}
                className="text-[var(--text-muted)] hover:text-[var(--status-danger)]"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      </div>
    </SettingSection>
  );
};
