/**
 * Cloudflare Worker 托管的零外链极速手机 PWA（与 src/pa-relay/pwa-html.mjs 同构）。
 */
import {
  PA_PWA_ASSET_VERSION,
  buildPaManifestJson,
  buildPaPwaCss,
  buildPaPwaHtml,
  buildPaPwaJs,
  buildPaServiceWorkerJs
} from "../../src/pa-relay/pwa-html.mjs";

export {
  PA_PWA_ASSET_VERSION,
  buildPaManifestJson,
  buildPaPwaCss,
  buildPaPwaHtml,
  buildPaPwaJs,
  buildPaServiceWorkerJs
};
