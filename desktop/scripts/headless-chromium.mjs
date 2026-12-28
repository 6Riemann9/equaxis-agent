import fs from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

function findCachedPlaywrightChromium() {
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "ms-playwright") : ""
  ].filter(Boolean);
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      // catch-ok: 无权读取浏览器缓存目录时跳过并继续尝试其他候选路径
      continue;
    }
    const revs = entries
      .filter((d) => d.isDirectory() && /^chromium-\d+$/.test(d.name))
      .sort((a, b) => Number(b.name.slice(9)) - Number(a.name.slice(9)));
    for (const rev of revs) {
      for (const rel of ["chrome-win64/chrome.exe", "chrome-win/chrome.exe", "chrome-linux/chrome"]) {
        const candidate = path.join(root, rev.name, rel);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

export function launchHeadlessBrowser() {
  const chrome = [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe"
  ].find((p) => fs.existsSync(p));
  const edge = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
  let bundled = "";
  try {
    bundled = chromium.executablePath();
  } catch {
    // catch-ok: Playwright 未安装默认版本 Chromium 时回退到缓存或系统浏览器
  }
  const executablePath =
    process.env.EQUAXIS_HEADLESS_BROWSER ||
    (bundled && fs.existsSync(bundled) ? undefined : findCachedPlaywrightChromium() || chrome || (fs.existsSync(edge) ? edge : undefined));
  const env = { ...process.env };
  delete env.MAGPIE_API_KEY;
  return chromium.launch({
    headless: true, executablePath, env,
    args: ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking", "--disable-extensions"]
  });
}
