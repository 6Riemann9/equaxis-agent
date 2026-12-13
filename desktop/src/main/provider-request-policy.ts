/** Saved request credentials are bound to their original origin. */
export function sameProviderOrigin(previous: string, next: string): boolean {
  if (!previous && !next) return true;
  try {
    const origin = new URL(previous).origin;
    return origin !== "null" && origin === new URL(next).origin;
  } catch {
    return false;
  }
}

export function selectRequestHeaders(
  previous: Record<string, string>, input: Record<string, string> | undefined, sameOrigin: boolean
): Record<string, string> {
  if (sameOrigin) return input ?? previous;
  // The editor can submit the entire draft including unchanged custom headers.
  const inherited = new Set(Object.values(previous).map(value => value.trim()).filter(Boolean));
  if (input && Object.values(input).some(value => inherited.has(value.trim()))) {
    throw new Error("Provider origin changed. Remove inherited headers and set new values for this address.");
  }
  return input ?? {};
}

export function redactProbeMessage(message: string, key: string | null, headers: Record<string, string>): string {
  const values = [key || "", ...Object.values(headers)].map(v => v.trim()).filter(Boolean);
  for (const value of values.sort((a, b) => b.length - a.length)) {
    message = message.split(value).join("[REDACTED]");
  }
  return message.slice(0, 260);
}
