/** Public diagnostics must not include collector paths, user info, queries or fragments. */
export function publicEndpointOrigin(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value.trim())) return undefined;
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}

/** Model lists need the public address, never a custom request path or URL credentials. */
export function publicModelUrl(value: string): string {
  const origin = publicEndpointOrigin(value);
  if (!origin) return "";
  const { pathname } = new URL(value);
  return origin + (/^\/v\d+\/?$/.test(pathname) ? pathname : "");
}
