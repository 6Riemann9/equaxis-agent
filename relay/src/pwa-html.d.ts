declare module "*pwa-html.mjs" {
  export const PA_PWA_ASSET_VERSION: string;
  export function buildPaManifestJson(): string;
  export function buildPaPwaStyles(): string;
  export function buildPaPwaCss(): string;
  export function buildPaPwaScript(options?: { defaultRelayUrl?: string }): string;
  export function buildPaPwaJs(options?: { defaultRelayUrl?: string }): string;
  export function buildPaServiceWorkerJs(options?: { version?: string }): string;
  export function buildPaPwaHtml(options?: { defaultRelayUrl?: string; inline?: boolean }): string;
}
