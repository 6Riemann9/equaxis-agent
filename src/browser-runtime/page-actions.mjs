export function buildSnapshotExpression(limit) {
  return `(() => {
      const title = document.title || "";
      const url = location.href || "";
      const text = (document.body ? document.body.innerText : "") || "";
      const nodes = [...document.querySelectorAll("a[href], button, input, select, textarea, [role='button']")]
        .slice(0, 40)
        .map((el) => {
          const tag = el.tagName.toLowerCase();
          const role = el.getAttribute("role") || tag;
          const label = (el.innerText || el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("name") || el.id || "").trim().slice(0, 80);
          return { role, id: el.id || undefined, name: el.getAttribute("name") || undefined, type: el.getAttribute("type") || undefined, label };
        });
      return { url, title, text: text.slice(0, ${limit}), interactive: nodes };
    })()`;
}

export function buildClickExpression(cleanSelector) {
  return `((sel) => {
      const el = document.querySelector(sel);
      if (!el) return { found: false };
      el.scrollIntoView({ block: "center", inline: "center" });
      const rect = el.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) {
        return { found: true, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      }
      el.click();
      return { found: true, domClicked: true };
    })(${JSON.stringify(cleanSelector)})`;
}

export function buildFillExpression(cleanSelector, value) {
  return `((sel, val) => {
      const el = document.querySelector(sel);
      if (!el) return { found: false };
      el.focus();
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) {
        setter.call(el, val);
      } else {
        el.value = val;
      }
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { found: true };
    })(${JSON.stringify(cleanSelector)}, ${JSON.stringify(String(value ?? ""))})`;
}

export function buildManagedLaunchArgs(config, proxyConfig, userDataDir) {
  const args = [
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    `--window-size=${config.viewportWidth},${config.viewportHeight}`
  ];
  if (config.headless) {
    args.push("--headless=new");
  }
  if (config.useSystemProxy) {
    if (proxyConfig?.mode === "custom" && proxyConfig?.proxyUrl) {
      args.push(`--proxy-server=${proxyConfig.proxyUrl}`);
      if (proxyConfig.noProxy) {
        args.push(`--proxy-bypass-list=${proxyConfig.noProxy.replace(/,/g, ";")}`);
      }
    } else if (proxyConfig?.mode === "direct") {
      args.push("--no-proxy-server");
    }
  }
  args.push("about:blank");
  return args;
}

export function waitForDevToolsWebSocketUrl(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let stderrBuf = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`Timed out waiting for Chromium DevTools endpoint (${timeoutMs}ms)`));
    }, timeoutMs);

    const onData = (chunk) => {
      stderrBuf += String(chunk ?? "");
      const match = /DevTools listening on (ws:\/\/[^\s\r\n]+)/i.exec(stderrBuf);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve(match[1].trim());
      }
    };

    child.stderr?.on("data", onData);
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Browser process exited early (code ${code}): ${stderrBuf.slice(-400)}`));
    });
  });
}
