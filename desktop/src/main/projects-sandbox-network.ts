import type {
  ProjectConfigPatch,
  SandboxNetworkPolicy,
  SandboxTunFakeIpPolicy
} from "../shared/protocol.js";

const VALID_SANDBOX_NETWORK_POLICIES = new Set<SandboxNetworkPolicy>([
  "full",
  "allowlist",
  "loopback",
  "none"
]);

const VALID_TUN_FAKE_IP_POLICIES = new Set<SandboxTunFakeIpPolicy>(["dns", "off", "all"]);

/** 规范化 `sandbox.network.allowTunFakeIp`（兼容 boolean 与 `"dns" | "off" | "all"`）。 */
export function normalizeSandboxTunFakeIpPolicy(raw: unknown): SandboxTunFakeIpPolicy {
  if (raw === true) return "all";
  if (raw === false) return "off";
  const text = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (text === "all" || text === "off" || text === "dns") {
    return text;
  }
  return "dns";
}

/** 校验并清洗 `sandbox.network.allowedHosts` 域名条目列表。 */
export function sanitizeSandboxNetworkHosts(raw: unknown, strict: boolean): string[] {
  if (!Array.isArray(raw)) {
    if (strict) {
      throw new Error("sandbox.network.allowedHosts must be an array of strings");
    }
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.includes("\0")) {
      if (strict) throw new Error("sandbox.network.allowedHosts contains an invalid host entry");
      continue;
    }
    const trimmed = item.trim();
    if (!trimmed || /\s/.test(trimmed) || trimmed.includes("://")) {
      if (strict) {
        throw new Error(
          `Invalid sandbox allowed host "${trimmed}": expected hostname or host:port without whitespace or URL scheme`
        );
      }
      continue;
    }
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

/** 从项目 `.pi/equaxis.json` 与有效层级配置提取沙箱网络视图字段。 */
export function resolveProjectSandboxNetworkConfig(params: {
  rawEquaxis: Record<string, any>;
  effective: Record<string, any> | null;
  projectTrusted?: boolean;
}): {
  sandboxNetworkPolicy: SandboxNetworkPolicy;
  sandboxNetworkAllowedHosts: string[];
  sandboxNetworkAllowTunFakeIp: SandboxTunFakeIpPolicy;
  workspaceTrusted: boolean;
} {
  const rawNet =
    params.rawEquaxis?.sandbox?.network && typeof params.rawEquaxis.sandbox.network === "object"
      ? (params.rawEquaxis.sandbox.network as Record<string, unknown>)
      : {};
  const effNet =
    params.effective?.sandbox?.network && typeof params.effective.sandbox.network === "object"
      ? (params.effective.sandbox.network as Record<string, unknown>)
      : {};

  const workspaceTrusted = Boolean(params.projectTrusted);
  const effPolicyRaw = effNet.policy;
  const rawPolicyRaw = rawNet.policy;
  const candidatePolicy = (effPolicyRaw ?? rawPolicyRaw ?? (workspaceTrusted ? "full" : "allowlist")) as SandboxNetworkPolicy;
  const sandboxNetworkPolicy: SandboxNetworkPolicy = VALID_SANDBOX_NETWORK_POLICIES.has(candidatePolicy)
    ? candidatePolicy
    : workspaceTrusted
      ? "full"
      : "allowlist";

  const sandboxNetworkAllowedHosts = sanitizeSandboxNetworkHosts(
    effNet.allowedHosts ?? rawNet.allowedHosts ?? [],
    false
  );
  const sandboxNetworkAllowTunFakeIp = normalizeSandboxTunFakeIpPolicy(
    effNet.allowTunFakeIp ?? rawNet.allowTunFakeIp ?? "dns"
  );

  return {
    sandboxNetworkPolicy,
    sandboxNetworkAllowedHosts,
    sandboxNetworkAllowTunFakeIp,
    workspaceTrusted
  };
}

/** 将 `ProjectConfigPatch` 中的沙箱网络变更合并写入 `.pi/equaxis.json` 候选对象。 */
export function applySandboxNetworkPatch(
  candidate: Record<string, any>,
  patch: ProjectConfigPatch
): boolean {
  const touched =
    patch.sandboxNetworkPolicy !== undefined ||
    patch.sandboxNetworkAllowedHosts !== undefined ||
    patch.sandboxNetworkAllowTunFakeIp !== undefined;
  if (!touched) return false;

  const sbxObj =
    candidate.sandbox && typeof candidate.sandbox === "object" && !Array.isArray(candidate.sandbox)
      ? { ...candidate.sandbox }
      : {};
  const netObj =
    sbxObj.network && typeof sbxObj.network === "object" && !Array.isArray(sbxObj.network)
      ? { ...sbxObj.network }
      : {};

  if (patch.sandboxNetworkPolicy !== undefined) {
    if (!VALID_SANDBOX_NETWORK_POLICIES.has(patch.sandboxNetworkPolicy)) {
      throw new Error(`Invalid sandboxNetworkPolicy: "${String(patch.sandboxNetworkPolicy)}"`);
    }
    netObj.policy = patch.sandboxNetworkPolicy;
  }

  if (patch.sandboxNetworkAllowedHosts !== undefined) {
    netObj.allowedHosts = sanitizeSandboxNetworkHosts(patch.sandboxNetworkAllowedHosts, true);
  }

  if (patch.sandboxNetworkAllowTunFakeIp !== undefined) {
    if (!VALID_TUN_FAKE_IP_POLICIES.has(patch.sandboxNetworkAllowTunFakeIp)) {
      throw new Error(
        `Invalid sandboxNetworkAllowTunFakeIp: "${String(patch.sandboxNetworkAllowTunFakeIp)}"`
      );
    }
    netObj.allowTunFakeIp = patch.sandboxNetworkAllowTunFakeIp;
  }

  sbxObj.network = netObj;
  candidate.sandbox = sbxObj;
  return true;
}
