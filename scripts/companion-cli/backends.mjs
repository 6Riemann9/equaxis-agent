import { spawn } from "node:child_process";
import {
  buildContainerInvocation,
  buildLinuxBwrapInvocation,
  buildMacosSeatbeltInvocation,
  buildWindowsRestrictedInvocation
} from "#sandbox/os-backends";
import { probeSandboxEnvironments } from "#sandbox/probe";
import { buildSshInvocation } from "#sandbox/ssh-backend";
import { createSandboxSpec } from "#protocol/sandbox-spec";

export const BACKEND_ORDER = ["directory", "bwrap", "container", "ssh"];
export const BACKEND_TO_TIER = {
  directory: "host",
  bwrap: "os-sandbox",
  container: "container",
  ssh: "ssh"
};

export async function listBackends() {
  const probe = await probeSandboxEnvironments();
  return BACKEND_ORDER.map((id) => {
    const tierInfo = probe.byTier[BACKEND_TO_TIER[id]];
    return {
      id,
      tier: BACKEND_TO_TIER[id],
      label: tierInfo?.label ?? id,
      available: Boolean(tierInfo?.available),
      isolation: tierInfo?.kernelIsolated ? "kernel" : (id === "directory" ? "none" : "process"),
      detail: tierInfo?.detail ?? "unavailable",
      engine: tierInfo?.engine ?? null,
      binary: tierInfo?.binary ?? null
    };
  });
}

export async function resolveBackend(mode = "auto", options = {}) {
  const entries = await listBackends(options);
  const ceiling = String(options.ceiling ?? "bwrap");
  const ceilingIdx = Math.max(0, BACKEND_ORDER.indexOf(ceiling));
  if (mode === "auto") {
    const candidates = entries.slice(0, ceilingIdx + 1).reverse();
    const chosen = candidates.find((item) => item.available) ?? entries[0];
    return { backend: chosen, entries };
  }
  const match = entries.find((item) => item.id === mode);
  if (!match) throw new Error(`unknown backend: ${mode}`);
  if (!match.available) throw new Error(`${mode} unavailable (${match.detail})`);
  return { backend: match, entries };
}

export function formatBackendChoice(choice) {
  const b = choice?.backend;
  if (!b) return "none";
  return `${b.id} (${b.label}, ${b.detail})`;
}

export function createBackendSpawnWrapper({
  backend,
  workspace,
  projectRoot,
  readOnlyPaths = [],
  homeDir,
  image,
  ssh,
  protectedPaths = [],
  network = "allowlist",
  allowedHosts = [],
  envPolicy,
  spawnImpl = spawn
}) {
  const tier = BACKEND_TO_TIER[backend] ?? "host";
  const mergedReadOnlyPaths = [...new Set([projectRoot, ...(Array.isArray(readOnlyPaths) ? readOnlyPaths : [])].filter(Boolean))];
  const spec = createSandboxSpec({
    cwd: workspace,
    projectRoot,
    tier,
    writablePaths: [workspace],
    readOnlyPaths: mergedReadOnlyPaths,
    protectedPaths: Array.isArray(protectedPaths) ? protectedPaths : [],
    network: network ?? "allowlist",
    allowedHosts: Array.isArray(allowedHosts) ? allowedHosts : [],
    containerImage: image,
    homeDir: homeDir ?? undefined,
    ssh: backend === "ssh" && ssh?.host ? ssh : undefined,
    envPolicy: envPolicy
      ? { stripPiEnv: false, ...envPolicy }
      : {
          scrub: true,
          stripPiEnv: false,
          allowlist: [
            "HOME",
            "USERPROFILE",
            "EQUAXIS_HOME",
            "EQUAXIS_AGENT_DIR",
            "ELECTRON_RUN_AS_NODE",
            "PI_CODING_AGENT_DIR",
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "NO_PROXY",
            "http_proxy",
            "https_proxy",
            "no_proxy"
          ]
        }
  });
  return function wrappedSpawn(command, args, opts = {}) {
    const baseEnv = opts.env ?? process.env;
    if (backend === "directory") return spawnImpl(command, args, opts);
    let inv;
    if (backend === "bwrap") {
      inv = process.platform === "linux"
        ? buildLinuxBwrapInvocation(spec, command, args, { baseEnv })
        : process.platform === "darwin"
          ? buildMacosSeatbeltInvocation(spec, command, args, { baseEnv })
          : buildWindowsRestrictedInvocation(spec, command, args, { baseEnv });
    } else if (backend === "container") {
      inv = buildContainerInvocation(spec, command, args, { baseEnv });
    } else if (backend === "ssh") {
      inv = buildSshInvocation(spec, command, args, { baseEnv });
    } else {
      inv = { command, args, env: baseEnv };
    }
    return spawnImpl(inv.command, inv.args, { ...opts, env: inv.env });
  };
}
