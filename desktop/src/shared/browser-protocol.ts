export interface BrowserNavigateResult {
  ok: boolean;
  url: string;
  title: string;
}

export interface BrowserScreenshotResult {
  ok: boolean;
  mimeType: "image/png";
  dataBase64: string;
  dataUrl: string;
  url: string;
  title: string;
  capturedAt: string;
  savedPath?: string;
}
