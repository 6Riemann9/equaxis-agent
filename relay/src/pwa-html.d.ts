declare module "*pwa-html.mjs" {
  export function buildPaManifestJson(): string;
  export function buildPaPwaHtml(options?: { defaultRelayUrl?: string }): string;
}
