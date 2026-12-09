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
    let timer = null;

    const removeListenerSafe = (emitter, event, fn) => {
      if (!emitter) return;
      if (typeof emitter.off === "function") emitter.off(event, fn);
      else if (typeof emitter.removeListener === "function") emitter.removeListener(event, fn);
    };

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      removeListenerSafe(child?.stderr, "data", onData);
      removeListenerSafe(child?.stdout, "data", onData);
      removeListenerSafe(child, "error", onError);
      removeListenerSafe(child, "exit", onExit);
      removeListenerSafe(child, "close", onClose);
    };

    const finish = (err, wsUrl) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(wsUrl);
    };

    const onData = (chunk) => {
      stderrBuf += String(chunk ?? "");
      const match = /DevTools listening on (ws:\/\/[^\s\r\n]+)/i.exec(stderrBuf);
      if (match) {
        finish(null, match[1].trim());
      }
    };
    const onError = (err) => finish(err);
    const onExit = (code) =>
      finish(new Error(`Browser process exited early (code ${code}): ${stderrBuf.slice(-400)}`));
    const onClose = (code) =>
      finish(new Error(`Browser process closed early (code ${code}): ${stderrBuf.slice(-400)}`));

    timer = setTimeout(() => {
      finish(new Error(`Timed out waiting for Chromium DevTools endpoint (${timeoutMs}ms)`));
    }, timeoutMs);
    timer.unref?.();

    child.stderr?.on("data", onData);
    child.stdout?.on("data", onData);
    child.once("error", onError);
    child.once("exit", onExit);
    child.once("close", onClose);
  });
}
