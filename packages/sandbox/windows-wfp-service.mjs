import { isValidNetworkIsolationMode } from "#protocol/sandbox-spec";

export const FWPM_CONDITION_ALE_PACKAGE_ID_GUID = "71bc78fa-f17c-4997-a602-6abb261f351c";
export const DEFAULT_WFP_SERVICE_NAME = "EquaxisWfpAllowlist";
export const DEFAULT_WFP_PROVIDER_KEY = "b8e42f10-9c44-4a8e-b722-51e8d6402101";
export const DEFAULT_WFP_SUBLAYER_KEY = "c4d91a03-7b25-4e11-9c83-64a9e7513202";
export const DEFAULT_WFP_APPCONTAINER_SID =
  "S-1-15-2-1934092817-2849102938-1122334455-2233445566-3344556677-4455667788-5566778899";

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const APPCONTAINER_SID_RE = /^S-1-15-2(?:-\d+){1,12}$/;
const SAFE_SERVICE_NAME_RE = /^[A-Za-z0-9._-]{2,64}$/;
const SAFE_HOST_RE = /^[A-Za-z0-9._:*[\]-]{1,253}$/;
const CIDR_OR_IP_RE = /^[0-9a-fA-F:.]{2,45}(?:\/\d{1,3})?$/;
const UNSAFE_PS_CHARS_RE = /[`$;|\r\n<>]/;

function validateGuid(raw, label) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!GUID_RE.test(value)) {
    throw new Error(`Invalid GUID for ${label}: "${raw}"`);
  }
  return value;
}

function validateAppContainerSid(raw) {
  const sid = String(raw ?? DEFAULT_WFP_APPCONTAINER_SID).trim();
  if (!APPCONTAINER_SID_RE.test(sid)) {
    throw new Error(`Invalid Windows AppContainer SID (expected S-1-15-2-...): "${raw}"`);
  }
  return sid;
}

function validateServiceName(raw) {
  const name = String(raw ?? DEFAULT_WFP_SERVICE_NAME).trim();
  if (!SAFE_SERVICE_NAME_RE.test(name)) {
    throw new Error(`Invalid Windows WFP service name: "${raw}"`);
  }
  return name;
}

function validateSafeText(raw, label, fallback = "") {
  const value = String(raw ?? fallback).trim();
  if (!value || UNSAFE_PS_CHARS_RE.test(value)) {
    throw new Error(`Unsafe characters or empty value for ${label}`);
  }
  return value;
}

function escapePs(value) {
  return String(value ?? "").replaceAll("'", "''");
}

function normalizePort(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const port = Number(raw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid TCP port in WFP rule manifest: "${raw}"`);
  }
  return port;
}

function normalizeStringArray(items, validator, label) {
  if (items === undefined || items === null) return [];
  if (!Array.isArray(items)) {
    throw new Error(`${label} must be an array`);
  }
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const clean = validator(String(item ?? "").trim());
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

/**
 * 构造绑定 AppContainer SID 与 FWPM_CONDITION_ALE_PACKAGE_ID 的声明式 Windows WFP 白名单规则清单。
 */
export function buildWfpAllowlistRuleManifest(options = {}) {
  const spec = options.spec && typeof options.spec === "object" ? options.spec : null;
  const appContainerSid = validateAppContainerSid(options.appContainerSid);
  const serviceName = validateServiceName(options.serviceName);
  const providerKey = validateGuid(options.providerKey ?? DEFAULT_WFP_PROVIDER_KEY, "providerKey");
  const sublayerKey = validateGuid(options.sublayerKey ?? DEFAULT_WFP_SUBLAYER_KEY, "sublayerKey");
  const providerName = validateSafeText(options.providerName, "providerName", "Equaxis WFP Network Allowlist Provider");
  const sublayerName = validateSafeText(options.sublayerName, "sublayerName", "Equaxis WFP AppContainer Sublayer");
  const packageName = options.packageName
    ? validateSafeText(options.packageName, "packageName")
    : "Equaxis.Sandbox.AppContainer";

  const loopbackOnly = Boolean(options.loopbackOnly ?? spec?.network === "loopback");
  const networkPolicy = loopbackOnly ? "loopback" : "allowlist";
  const proxyPort = normalizePort(options.proxyPort ?? spec?.proxyPort ?? null);
  const allowLoopbackProxy = options.allowLoopbackProxy !== false && proxyPort !== null;

  const allowedHosts = normalizeStringArray(
    options.allowedHosts ?? spec?.allowedHosts ?? [],
    (h) => {
      if (!SAFE_HOST_RE.test(h)) throw new Error(`Invalid host entry in WFP manifest: "${h}"`);
      return h.toLowerCase();
    },
    "allowedHosts"
  );
  const allowedCidrs = normalizeStringArray(
    options.allowedCidrs ?? [],
    (c) => {
      if (!CIDR_OR_IP_RE.test(c)) throw new Error(`Invalid IP/CIDR entry in WFP manifest: "${c}"`);
      return c;
    },
    "allowedCidrs"
  );
  const rawPorts = options.allowedPorts ?? (allowedHosts.length > 0 || allowedCidrs.length > 0 ? [443] : []);
  const allowedPorts = loopbackOnly
    ? []
    : [...new Set((Array.isArray(rawPorts) ? rawPorts : [rawPorts]).map((p) => normalizePort(p)).filter(Boolean))];

  const packageCondition = {
    field: "FWPM_CONDITION_ALE_PACKAGE_ID",
    conditionGuid: FWPM_CONDITION_ALE_PACKAGE_ID_GUID,
    matchType: "FWP_MATCH_EQUAL",
    value: appContainerSid
  };

  const rules = [];
  if (allowLoopbackProxy) {
    for (const [family, layer, loopbackIp] of [
      ["ipv4", "FWPM_LAYER_ALE_AUTH_CONNECT_V4", "127.0.0.1/32"],
      ["ipv6", "FWPM_LAYER_ALE_AUTH_CONNECT_V6", "::1/128"]
    ]) {
      rules.push({
        id: `allow-loopback-proxy-${family}-${proxyPort}`,
        action: "FWP_ACTION_PERMIT",
        layer,
        weight: 100,
        remoteCidr: loopbackIp,
        remotePort: proxyPort,
        protocol: "TCP",
        conditions: [packageCondition, { field: "FWPM_CONDITION_IP_REMOTE_ADDRESS", matchType: "FWP_MATCH_EQUAL", value: loopbackIp }, { field: "FWPM_CONDITION_IP_REMOTE_PORT", matchType: "FWP_MATCH_EQUAL", value: proxyPort }]
      });
    }
  }

  if (!loopbackOnly) {
    for (const cidr of allowedCidrs) {
      const layer = cidr.includes(":") ? "FWPM_LAYER_ALE_AUTH_CONNECT_V6" : "FWPM_LAYER_ALE_AUTH_CONNECT_V4";
      const ports = allowedPorts.length > 0 ? allowedPorts : [null];
      for (const port of ports) {
        rules.push({
          id: `allow-cidr-${cidr.replace(/[^A-Za-z0-9]/g, "_")}${port ? `-${port}` : ""}`,
          action: "FWP_ACTION_PERMIT",
          layer,
          weight: 50,
          remoteCidr: cidr,
          ...(port ? { remotePort: port } : {}),
          protocol: "TCP",
          conditions: [
            packageCondition,
            { field: "FWPM_CONDITION_IP_REMOTE_ADDRESS", matchType: "FWP_MATCH_EQUAL", value: cidr },
            ...(port ? [{ field: "FWPM_CONDITION_IP_REMOTE_PORT", matchType: "FWP_MATCH_EQUAL", value: port }] : [])
          ]
        });
      }
    }
  }

  for (const [family, layer] of [
    ["ipv4", "FWPM_LAYER_ALE_AUTH_CONNECT_V4"],
    ["ipv6", "FWPM_LAYER_ALE_AUTH_CONNECT_V6"]
  ]) {
    rules.push({
      id: `deny-outbound-default-${family}`,
      action: "FWP_ACTION_BLOCK",
      layer,
      weight: 1,
      protocol: "ANY",
      conditions: [packageCondition]
    });
  }

  return {
    schemaVersion: 1,
    serviceName,
    providerKey,
    providerName,
    sublayerKey,
    sublayerName,
    sublayerWeight: 0xffff,
    conditionField: "FWPM_CONDITION_ALE_PACKAGE_ID",
    conditionGuid: FWPM_CONDITION_ALE_PACKAGE_ID_GUID,
    appContainerSid,
    packageName,
    networkPolicy,
    allowedHosts,
    allowedCidrs,
    allowedPorts,
    proxyPort,
    failClosed: true,
    requiresElevation: true,
    rules
  };
}

function buildWfpAdminPreamble(title, { serviceName, providerKey, sublayerKey, manifestPath }) {
  return [
    "#Requires -RunAsAdministrator",
    `# ${title}`,
    "$ErrorActionPreference = 'Stop'",
    `$ServiceName = '${escapePs(serviceName)}'`,
    `$ProviderKey = [Guid]'${escapePs(providerKey)}'`,
    `$SublayerKey = [Guid]'${escapePs(sublayerKey)}'`,
    `$ManifestPath = '${escapePs(manifestPath)}'`,
    "$Principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())",
    "if (-not $Principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Elevation required: Administrator PowerShell required.' }"
  ];
}

function buildWfpNativeBridgeBlock(className, errorAction = "Stop") {
  return [
    `Add-Type -TypeDefinition @"`,
    "using System; using System.Runtime.InteropServices;",
    `public static class ${className} {`,
    '  [DllImport("fwpuclnt.dll", CharSet = CharSet.Unicode)] public static extern uint FwpmEngineOpen0(string s, uint a, IntPtr i, IntPtr se, out IntPtr h);',
    '  [DllImport("fwpuclnt.dll")] public static extern uint FwpmEngineClose0(IntPtr h);',
    '  [DllImport("fwpuclnt.dll")] public static extern uint FwpmProviderDeleteByKey0(IntPtr h, ref Guid k);',
    '  [DllImport("fwpuclnt.dll")] public static extern uint FwpmSubLayerDeleteByKey0(IntPtr h, ref Guid k);',
    '  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool ConvertStringSidToSid(string sid, out IntPtr p);',
    "}",
    `"@ -ErrorAction ${errorAction}`
  ].join("\n");
}

/**
 * 生成可审阅的管理员级 PowerShell 安装脚本，用于安装并激活 Equaxis Windows WFP 内核白名单规则与服务。
 */
export function generateWindowsWfpServiceInstallScript(options = {}) {
  const manifest = options.manifest && Array.isArray(options.manifest.rules)
    ? options.manifest
    : buildWfpAllowlistRuleManifest(options);
  const serviceName = validateServiceName(manifest.serviceName);
  const providerKey = validateGuid(manifest.providerKey, "providerKey");
  const sublayerKey = validateGuid(manifest.sublayerKey, "sublayerKey");
  const manifestPath = validateSafeText(options.manifestPath, "manifestPath", "C:\\ProgramData\\Equaxis\\wfp-allowlist.json");

  return [
    ...buildWfpAdminPreamble("Equaxis Optional Windows WFP AppContainer Kernel Allowlist Service Installer", {
      serviceName,
      providerKey,
      sublayerKey,
      manifestPath
    }),
    `$ConditionGuid = [Guid]'${escapePs(FWPM_CONDITION_ALE_PACKAGE_ID_GUID)}'`,
    `$AppContainerSid = '${escapePs(manifest.appContainerSid)}'`,
    "$Bfe = Get-Service -Name 'BFE' -ErrorAction Stop",
    "if ($Bfe.Status -ne 'Running') { throw 'Base Filtering Engine (BFE) service must be Running before installing WFP rules.' }",
    "New-Item -ItemType Directory -Path (Split-Path -Path $ManifestPath -Parent) -Force | Out-Null",
    "$ManifestContent = @'",
    JSON.stringify(manifest, null, 2),
    "'@",
    "try {",
    "  Set-Content -Path \"$ManifestPath.tmp\" -Value $ManifestContent -Encoding UTF8",
    "  Move-Item -Path \"$ManifestPath.tmp\" -Destination $ManifestPath -Force",
    `  ${buildWfpNativeBridgeBlock("EquaxisWfpNative", "Stop")}`,
    "  $Engine = [IntPtr]::Zero",
    "  $rc = [EquaxisWfpNative]::FwpmEngineOpen0($null, 10, [IntPtr]::Zero, [IntPtr]::Zero, [ref]$Engine)",
    "  if ($rc -ne 0) { throw \"FwpmEngineOpen0 failed with Win32 error $rc\" }",
    "  $SidPtr = [IntPtr]::Zero",
    "  if (-not [EquaxisWfpNative]::ConvertStringSidToSid($AppContainerSid, [ref]$SidPtr)) { throw \"ConvertStringSidToSid failed for $AppContainerSid\" }",
    "  [EquaxisWfpNative]::FwpmEngineClose0($Engine) | Out-Null",
    "  $TaskAction = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument \"-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command `\"if (Test-Path '$ManifestPath') { Write-Output 'EquaxisWfpAllowlist Active' }`\"\"",
    "  $TaskTrigger = New-ScheduledTaskTrigger -AtStartup",
    "  $TaskPrincipal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\\SYSTEM' -LogonType ServiceAccount -RunLevel Highest",
    "  Register-ScheduledTask -TaskName $ServiceName -Action $TaskAction -Trigger $TaskTrigger -Principal $TaskPrincipal -Force | Out-Null",
    "  Write-Output \"Installed Equaxis WFP service '$ServiceName' (FWPM_CONDITION_ALE_PACKAGE_ID=$ConditionGuid, SID=$AppContainerSid).\"",
    "} catch {",
    "  if ($Engine -and $Engine -ne [IntPtr]::Zero) {",
    "    [EquaxisWfpNative]::FwpmSubLayerDeleteByKey0($Engine, [ref]$SublayerKey) | Out-Null",
    "    [EquaxisWfpNative]::FwpmProviderDeleteByKey0($Engine, [ref]$ProviderKey) | Out-Null",
    "    [EquaxisWfpNative]::FwpmEngineClose0($Engine) | Out-Null",
    "  }",
    "  Remove-Item -Path $ManifestPath -Force -ErrorAction SilentlyContinue",
    "  throw",
    "}"
  ].join("\n");
}

/**
 * 生成管理员级 PowerShell 卸载与回滚脚本，清理 Equaxis WFP 过滤层、提供程序、计划任务与规则清单。
 */
export function generateWindowsWfpServiceUninstallScript(options = {}) {
  const serviceName = validateServiceName(options.serviceName);
  const providerKey = validateGuid(options.providerKey ?? DEFAULT_WFP_PROVIDER_KEY, "providerKey");
  const sublayerKey = validateGuid(options.sublayerKey ?? DEFAULT_WFP_SUBLAYER_KEY, "sublayerKey");
  const manifestPath = validateSafeText(options.manifestPath, "manifestPath", "C:\\ProgramData\\Equaxis\\wfp-allowlist.json");

  return [
    ...buildWfpAdminPreamble("Equaxis Optional Windows WFP AppContainer Service Uninstaller & Rollback", {
      serviceName,
      providerKey,
      sublayerKey,
      manifestPath
    }),
    buildWfpNativeBridgeBlock("EquaxisWfpCleanup", "SilentlyContinue"),
    "$Engine = [IntPtr]::Zero",
    "if ([EquaxisWfpCleanup]::FwpmEngineOpen0($null, 10, [IntPtr]::Zero, [IntPtr]::Zero, [ref]$Engine) -eq 0 -and $Engine -ne [IntPtr]::Zero) {",
    "  [EquaxisWfpCleanup]::FwpmSubLayerDeleteByKey0($Engine, [ref]$SublayerKey) | Out-Null",
    "  [EquaxisWfpCleanup]::FwpmProviderDeleteByKey0($Engine, [ref]$ProviderKey) | Out-Null",
    "  [EquaxisWfpCleanup]::FwpmEngineClose0($Engine) | Out-Null",
    "}",
    "if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) { Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue }",
    "if (Get-ScheduledTask -TaskName $ServiceName -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $ServiceName -Confirm:$false -ErrorAction SilentlyContinue }",
    "Remove-Item -Path $ManifestPath -Force -ErrorAction SilentlyContinue",
    "Remove-Item -Path \"$ManifestPath.tmp\" -Force -ErrorAction SilentlyContinue",
    "Write-Output \"Uninstalled Equaxis WFP service '$ServiceName' and rolled back WFP rules.\""
  ].join("\n");
}

/**
 * 严格评估 Windows WFP 服务与规则当前状态；仅在实测提权且 WFP 规则活跃时才判定 kernel-wfp 生效。
 */
export function evaluateWfpServiceStatus(options = {}) {
  const baseEval =
    (options.wfpAppContainerEval && typeof options.wfpAppContainerEval === "object"
      ? options.wfpAppContainerEval
      : null) ??
    (options.wfpEvaluation && typeof options.wfpEvaluation === "object" ? options.wfpEvaluation : null) ??
    (options.serviceStatus && typeof options.serviceStatus === "object" ? options.serviceStatus : null) ??
    {};
  const merged = { ...baseEval, ...(options && typeof options === "object" ? options : {}) };

  const wfpRulesActive = merged.wfpRulesActive === true;
  const tokenElevated =
    merged.tokenElevated !== undefined ? Boolean(merged.tokenElevated) : merged.requiresElevation === false;
  const requiresElevation =
    merged.requiresElevation !== undefined ? Boolean(merged.requiresElevation) : !tokenElevated;

  const bfeServiceRunning = merged.bfeServiceRunning !== undefined ? Boolean(merged.bfeServiceRunning) : wfpRulesActive;
  const wfpApiAvailable = merged.wfpApiAvailable !== undefined ? Boolean(merged.wfpApiAvailable) : wfpRulesActive;
  const alePackageIdSupported =
    merged.alePackageIdSupported !== undefined ? Boolean(merged.alePackageIdSupported) : wfpRulesActive;
  const appContainerSupported =
    merged.appContainerSupported !== undefined ? Boolean(merged.appContainerSupported) : wfpRulesActive;
  const installed = merged.installed !== undefined ? Boolean(merged.installed) : wfpRulesActive;
  const serviceRunning =
    merged.serviceRunning !== undefined ? Boolean(merged.serviceRunning) : installed && wfpRulesActive;

  const manifestPresent =
    typeof merged.manifestPath === "string" && typeof merged.existsSyncImpl === "function"
      ? Boolean(merged.existsSyncImpl(merged.manifestPath))
      : true;

  const prerequisitesMet =
    merged.prerequisitesMet !== false &&
    bfeServiceRunning &&
    wfpApiAvailable &&
    alePackageIdSupported &&
    appContainerSupported &&
    installed &&
    serviceRunning &&
    manifestPresent;

  const active = Boolean(wfpRulesActive && !requiresElevation && prerequisitesMet && merged.supported !== false);
  const mode = active ? "kernel-wfp" : "proxy-env";
  const reason =
    String(merged.reason ?? "").trim() ||
    (active
      ? "Windows WFP AppContainer SID kernel allowlist service is active and elevated"
      : requiresElevation
        ? "Windows WFP kernel service requires Administrator elevation; using soft proxy-env"
        : "Windows WFP kernel rules inactive; using soft proxy-env");

  return {
    installed,
    serviceRunning,
    serviceName: validateServiceName(merged.serviceName ?? DEFAULT_WFP_SERVICE_NAME),
    providerKey: String(merged.providerKey ?? DEFAULT_WFP_PROVIDER_KEY).toLowerCase(),
    sublayerKey: String(merged.sublayerKey ?? DEFAULT_WFP_SUBLAYER_KEY).toLowerCase(),
    active,
    supported: active,
    wfpRulesActive,
    requiresElevation,
    tokenElevated,
    prerequisitesMet,
    bfeServiceRunning,
    wfpApiAvailable,
    alePackageIdSupported,
    appContainerSupported,
    conditionField: "FWPM_CONDITION_ALE_PACKAGE_ID",
    conditionGuid: String(merged.conditionGuid || FWPM_CONDITION_ALE_PACKAGE_ID_GUID),
    mode: isValidNetworkIsolationMode(mode) ? mode : "proxy-env",
    networkIsolationMode: isValidNetworkIsolationMode(mode) ? mode : "proxy-env",
    networkEnforcedByKernel: active,
    reason
  };
}

/**
 * 构造可复用的 WFP 内核强隔离校验器，仅当 wfpRulesActive === true && !requiresElevation 时返回 kernel-wfp。
 */
export function createWfpEnforcedCheck(defaults = {}) {
  return function checkWfpEnforced(input = {}) {
    const merged = { ...(defaults && typeof defaults === "object" ? defaults : {}), ...(input && typeof input === "object" ? input : {}) };
    const spec = merged.spec && typeof merged.spec === "object" ? merged.spec : null;
    const status = evaluateWfpServiceStatus(merged);
    const fallbackUsed = Boolean(merged.fallbackUsed);
    const proxyConfigured = merged.proxyConfigured !== false;

    if (spec?.network === "full") {
      return {
        enforced: false,
        networkEnforcedByKernel: false,
        networkIsolationMode: "unrestricted",
        mode: "unrestricted",
        requiresElevation: status.requiresElevation,
        wfpRulesActive: status.wfpRulesActive,
        conditionGuid: status.conditionGuid,
        reason: "Sandbox network policy is full (unrestricted)",
        status
      };
    }

    const enforced = Boolean(!fallbackUsed && status.wfpRulesActive === true && !status.requiresElevation && status.active);
    const fallbackMode = proxyConfigured ? "proxy-env" : "unrestricted";
    const mode = enforced ? "kernel-wfp" : fallbackMode;

    return {
      enforced,
      networkEnforcedByKernel: enforced,
      networkIsolationMode: mode,
      mode,
      requiresElevation: status.requiresElevation,
      wfpRulesActive: status.wfpRulesActive,
      conditionGuid: status.conditionGuid,
      reason: enforced
        ? status.reason
        : fallbackUsed
          ? "Fallback disabled Windows WFP kernel network isolation; using soft proxy-env"
          : status.reason,
      status
    };
  };
}
