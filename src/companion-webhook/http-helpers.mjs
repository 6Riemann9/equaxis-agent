import { createHash, timingSafeEqual } from "node:crypto";

const MAX_BODY_BYTES = 32 * 1024;
const BEARER_PREFIX = "Bearer ";

export function constantTimeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const leftDigest = createHash("sha256").update(left, "utf8").digest();
  const rightDigest = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

function localHosts(port) {
  return new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
}

/** The allowlist: loopback plus caller-declared hosts. */
export function allowedHosts(port, extraHosts) {
  const hosts = localHosts(port);
  for (const entry of extraHosts ?? []) {
    const value = String(entry).trim().toLowerCase();
    if (value) {
      hosts.add(value);
      if (!value.includes(":")) hosts.add(`${value}:*`);
    }
  }
  return hosts;
}

/** Host-header match against the allowlist, honoring bare-host wildcards. */
export function hostAllowed(allowed, rawHost) {
  if (!rawHost) return false;
  const host = String(rawHost).toLowerCase();
  if (allowed.has(host)) return true;
  const hostname = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];
  return allowed.has(`${hostname}:*`);
}

export function sendJson(res, status, payload, extraHeaders = null) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    ...(extraHeaders ?? {})
  });
  res.end(body);
  return res;
}

export function readBody(req) {
  return new Promise((resolve, reject) => {
    const declaredLen = Number(req.headers?.["content-length"]);
    if (Number.isFinite(declaredLen) && declaredLen > MAX_BODY_BYTES) {
      const err = new Error("request body too large");
      err.statusCode = 413;
      req.pause();
      reject(err);
      return;
    }
    let size = 0;
    let settled = false;
    const chunks = [];
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        chunks.length = 0;
        const err = new Error("request body too large");
        err.statusCode = 413;
        req.pause();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

/**
 * Resolve the request principal from the bearer value.
 */
export function authenticate(req, globalCredential, store) {
  const header = req.headers.authorization ?? "";
  if (typeof header !== "string" || !header.startsWith(BEARER_PREFIX)) return { ok: false };
  const value = header.slice(BEARER_PREFIX.length);
  if (constantTimeEqual(value, globalCredential)) return { ok: true, principal: { type: "admin" } };
  const record = store.resolveCredential(value);
  if (record) {
    return { ok: true, principal: { type: "teammate", name: record.teammate, credentialId: record.id } };
  }
  return { ok: false };
}
