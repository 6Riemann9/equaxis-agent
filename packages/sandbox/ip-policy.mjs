function parseIpv4Bytes(ip) {
  const parts = String(ip ?? "").split(".");
  if (parts.length !== 4) return null;
  const bytes = [];
  for (const part of parts) {
    // 严格校验无前导零十进制段，避免八进制形态被误判为十进制放行
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    bytes.push(n);
  }
  return bytes;
}

function parseIpv6Side(side, allowTrailingIpv4) {
  if (!side) return [];
  const tokens = side.split(":");
  const groups = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) return null;
    if (token.includes(".")) {
      if (!allowTrailingIpv4 || i !== tokens.length - 1) return null;
      const ipv4Bytes = parseIpv4Bytes(token);
      if (!ipv4Bytes) return null;
      groups.push((ipv4Bytes[0] << 8) | ipv4Bytes[1], (ipv4Bytes[2] << 8) | ipv4Bytes[3]);
    } else if (/^[0-9a-f]{1,4}$/i.test(token)) {
      groups.push(parseInt(token, 16));
    } else {
      return null;
    }
  }
  return groups;
}

function parseIpv6Groups(address) {
  const normalized = String(address ?? "").trim().toLowerCase();
  if (!normalized || normalized.includes("%") || /\s/.test(normalized)) return null;
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  if (halves.length === 1) {
    const groups = parseIpv6Side(halves[0], true);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = parseIpv6Side(halves[0], false);
  const right = parseIpv6Side(halves[1], true);
  if (!left || !right || left.length + right.length >= 8) return null;
  const missing = 8 - left.length - right.length;
  return [...left, ...new Array(missing).fill(0), ...right];
}

function isTunFakeIpv4Bytes(bytes) {
  return bytes[0] === 198 && (bytes[1] === 18 || bytes[1] === 19);
}

function extractEmbeddedIpv4BytesFromIpv6(groups) {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const prefixZeros5 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  // IPv4-mapped ::ffff:0:0/96（仅合法过渡前缀，不含已废弃 RFC 4291 ::/96）
  if (prefixZeros5 && g5 === 0xffff) {
    return [(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff];
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return [(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff];
  }
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return [(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff];
  }
  return null;
}

function isPrivateOrReservedIpv4Bytes(bytes, { allowTunFakeIp = false } = {}) {
  const [first, second, third] = bytes;
  if (first === 0) return true; // 0.0.0.0/8
  if (first === 10) return true; // 10.0.0.0/8
  if (first === 100 && second >= 64 && second <= 127) return true; // 100.64.0.0/10 CGNAT & 100.100.100.200
  if (first === 127) return true; // 127.0.0.0/8 loopback
  if (first === 169 && second === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (first === 172 && second >= 16 && second <= 31) return true; // 172.16.0.0/12
  if (first === 192 && second === 0 && third === 0) return true; // 192.0.0.0/24
  if (first === 192 && second === 0 && third === 2) return true; // TEST-NET-1
  if (first === 192 && second === 88 && third === 99) return true; // 192.88.99.0/24 (6to4 relay anycast)
  if (first === 192 && second === 168) return true; // 192.168.0.0/16
  if (isTunFakeIpv4Bytes(bytes)) return !allowTunFakeIp; // 198.18.0.0/15 RFC 2544 / TUN Fake-IP
  if (first === 198 && second === 51 && third === 100) return true; // TEST-NET-2
  if (first === 203 && second === 0 && third === 113) return true; // TEST-NET-3
  if (first >= 224) return true; // multicast & reserved
  return false;
}

function isEmbeddedIpv4Blocked(hiGroup, loGroup, opts) {
  return isPrivateOrReservedIpv4Bytes(
    [(hiGroup >> 8) & 0xff, hiGroup & 0xff, (loGroup >> 8) & 0xff, loGroup & 0xff],
    opts
  );
}

function isPrivateOrReservedIpv6Groups(groups, opts) {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const prefixZeros5 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  // ::/96 已由 RFC 4291 废弃且 IANA 0000::/8 全段为非公网路由保留地址，无条件拦截
  if (prefixZeros5 && g5 === 0) return true;
  // IPv4-mapped ::ffff:0:0/96（点分十进制及十六进制/全展开形式）
  if (prefixZeros5 && g5 === 0xffff) return isEmbeddedIpv4Blocked(g6, g7, opts);
  // IPv4-translated ::ffff:0:0:0/96（如 ::ffff:0:127.0.0.1）
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return isEmbeddedIpv4Blocked(g6, g7, opts);
  }
  // NAT64 well-known (64:ff9b::/96) 与 local-use (64:ff9b:1::/48)
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return isEmbeddedIpv4Blocked(g6, g7, opts);
    if (g2 === 0x0001) return true;
  }
  // 过渡协议 6to4 (2002::/16)、Teredo (2001:0::/32)、benchmarking (2001:2::/48)、文档段 (2001:db8::/32)
  if (g0 === 0x2002) return true;
  if (g0 === 0x2001 && (g1 === 0x0000 || g1 === 0x0db8 || (g1 === 0x0002 && g2 === 0))) return true;
  // Discard-only 100::/64
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  // ULA fc00::/7、link-local fe80::/10、site-local fec0::/10、multicast ff00::/8
  if ((g0 & 0xfe00) === 0xfc00) return true;
  if ((g0 & 0xffc0) === 0xfe80) return true;
  if ((g0 & 0xffc0) === 0xfec0) return true;
  if ((g0 & 0xff00) === 0xff00) return true;
  return false;
}

function normalizeIpLiteral(ip) {
  const trimmed = String(ip ?? "").trim().toLowerCase();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * 统一解析并校验 RFC 4007 IPv6 zoneId（仅允许单个非空有效接口标识符，禁止 IPv4 携带 `%`）。
 * 返回剥离 zoneId 后的纯 IPv6 字符串；非法格式返回 `null`。
 */
function stripValidIpv6Zone(raw) {
  if (!raw || !raw.includes(":")) return null;
  const firstPct = raw.indexOf("%");
  if (firstPct === -1) return raw;
  if (raw.indexOf("%", firstPct + 1) !== -1) return null;
  const addrPart = raw.slice(0, firstPct);
  const zonePart = raw.slice(firstPct + 1);
  if (!addrPart || !zonePart || !/^[a-z0-9._-]+$/i.test(zonePart)) return null;
  return addrPart;
}

/**
 * 判断 IP 是否属于本地代理 TUN Fake-IP / RFC 2544 虚拟段（198.18.0.0/15 及 4in6 映射形式）。
 */
export function isTunFakeIp(ip) {
  const raw = normalizeIpLiteral(ip);
  if (!raw || raw.includes("%")) return false;
  const v4 = parseIpv4Bytes(raw);
  if (v4) return isTunFakeIpv4Bytes(v4);
  const groups = parseIpv6Groups(raw);
  if (!groups) return false;
  const embedded = extractEmbeddedIpv4BytesFromIpv6(groups);
  return embedded ? isTunFakeIpv4Bytes(embedded) : false;
}

/**
 * 判断 IP 是否属于回环地址（127.0.0.0/8、::1 及全展开/4in6 回环形式）。
 */
export function isLoopbackIp(ip) {
  const clean = normalizeIpLiteral(ip);
  if (!clean) return false;
  const v4 = parseIpv4Bytes(clean);
  if (v4) return v4[0] === 127;
  const ipv6Core = stripValidIpv6Zone(clean);
  if (!ipv6Core) return false;
  const groups = parseIpv6Groups(ipv6Core);
  if (!groups) return false;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const prefixZeros5 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (prefixZeros5 && g5 === 0 && g6 === 0 && g7 === 1) return true;
  if (prefixZeros5 && (g5 === 0xffff || g5 === 0) && ((g6 >> 8) & 0xff) === 127) return true;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0 && ((g6 >> 8) & 0xff) === 127) {
    return true;
  }
  return false;
}

/**
 * 判断主机名是否代表本机回环。
 */
export function isLoopbackHost(host) {
  const clean = String(host ?? "").trim().replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  return clean === "localhost" || clean.endsWith(".localhost") || isLoopbackIp(clean);
}

/**
 * 检测私有、保留、链路本地及云元数据（169.254.169.254）等不可路由 IP（完整 8 组 IPv6 与 4in6 SSRF 防护）。
 * @param {string} ip
 * @param {{ allowTunFakeIp?: boolean }} [options]
 */
export function isPrivateOrReservedIp(ip, options = {}) {
  const raw = normalizeIpLiteral(ip);
  if (!raw || raw.includes("%")) return true;
  const allowTunFakeIp = Boolean(options?.allowTunFakeIp);

  const v4 = parseIpv4Bytes(raw);
  if (v4) return isPrivateOrReservedIpv4Bytes(v4, { allowTunFakeIp });

  const groups = parseIpv6Groups(raw);
  if (groups) return isPrivateOrReservedIpv6Groups(groups, { allowTunFakeIp });

  return true;
}

export function canonicalIpv6Key(host) {
  const clean = normalizeIpLiteral(host);
  const groups = parseIpv6Groups(clean);
  return groups ? groups.map((g) => g.toString(16).padStart(4, "0")).join(":") : null;
}
