import fs from "node:fs";
import { chromium } from "@playwright/test";

export function launchHeadlessBrowser() {
  const edge = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
  const executablePath = process.env.EQUAXIS_HEADLESS_BROWSER || (fs.existsSync(edge) ? edge : undefined);
  const env = { ...process.env };
  delete env.MAGPIE_API_KEY;
  return chromium.launch({
    headless: true, executablePath, env,
    args: ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking", "--disable-extensions"]
  });
}
