// Serialized directly into the page. Keep this function self-contained.
async function inspectCollapsibles({ maxItems, maxPreviewChars, expandSelectors, expandAll, restoreAfter }) {
  const selectorFor = el => {
    const testId = el.getAttribute("data-testid");
    if (testId && testId.length < 100) {
      const test = '[data-testid="' + CSS.escape(testId) + '"]';
      if (document.querySelectorAll(test).length === 1) return test;
    }
    if (el.id && el.id.length < 100) return "#" + CSS.escape(el.id);
    const parts = [];
    for (let n = el; n?.parentElement && n !== document.body; n = n.parentElement) {
      const index = Array.prototype.indexOf.call(n.parentElement.children, n) + 1;
      parts.unshift(n.localName + ":nth-child(" + index + ")");
    }
    return parts.length ? ["body", ...parts].join(" > ") : el.localName;
  };
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const until = async predicate => {
    for (let i = 0; i < 8 && !predicate(); i++) await delay(40);
  };
  const visible = el => el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
  const clean = (value, max) => String(value || "").trim().replace(/\s+/g, " ").slice(0, max);
  // Validate every selector before touching the first control.
  for (const selector of expandSelectors) document.documentElement.matches(selector);
  const nodes = Array.from(document.querySelectorAll("details,[aria-expanded],[aria-controls],[data-collapsible]"));
  const reports = [];
  for (const el of nodes.slice(0, maxItems)) {
    if (!el.isConnected) continue;
    const native = el.localName === "details";
    const heading = native ? el.querySelector(":scope > summary") : el;
    const controls = el.getAttribute("aria-controls")?.trim() || "";
    const panel = () => controls ? document.getElementById(controls.split(/\s+/)[0]) :
      el.querySelector(":scope > [data-collapsible-content]") || el.nextElementSibling;
    const open = () => {
      if (native) return el.open;
      const state = el.getAttribute("aria-expanded");
      return state === null ? Boolean((controls || el.hasAttribute("data-collapsible")) && visible(panel())) : state === "true";
    };
    const text = () => {
      if (!visible(el) || !open()) return "";
      if (!native) {
        const target = panel();
        return visible(target) ? clean(target.innerText, maxPreviewChars) : "";
      }
      return clean(Array.from(el.childNodes, node => {
        if (node === heading) return "";
        if (node.nodeType === 3) return node.textContent;
        return node.nodeType === 1 && visible(node) ? node.innerText : "";
      }).join(" "), maxPreviewChars);
    };
    const expandedBefore = open();
    const requested = !expandedBefore && (expandAll || expandSelectors.some(s => el.matches(s)));
    const report = {
      index: reports.length, tag: el.localName, selector: selectorFor(el),
      role: el.getAttribute("role") || undefined, ariaControls: controls || undefined,
      summary: clean(heading?.getAttribute("aria-label") || heading?.innerText || "Details", 160),
      expandedBefore, expansionRequested: requested
    };
    // Avoid links, form submission and controls with no known disclosure state.
    const canClick = !native && el.matches('button,[role="button"]') &&
      !el.closest("a[href],form,[inert]") && !el.matches(':disabled,[aria-disabled="true"]') &&
      el.getAttribute("aria-expanded") === "false" && visible(el);
    const peer = native && requested && el.name
      ? nodes.find(other => other !== el && other.localName === "details" && other.name === el.name && other.open)
      : null;
    let touched = false;
    try {
      if (requested && (native || canClick)) {
        touched = true;
        if (native) el.open = true;
        else el.click();
        await until(() => open() && text());
      }
      report.expandedAfter = open();
      if (report.expandedAfter) {
        report.contentPreviewAfterExpand = text();
        report.emptyWhenExpanded = !report.contentPreviewAfterExpand;
      }
    } finally {
      if (touched && restoreAfter) {
        if (native) {
          el.open = false;
          if (peer) peer.open = true;
        } else if (el.isConnected && open()) {
          el.click();
          await until(() => !open());
        }
        if (!el.isConnected || open() || (peer && !peer.open)) report.restoreFailed = true;
      }
    }
    reports.push(report);
  }
  return reports;
}

export function buildCollapsibleInspectExpression({
  maxItems = 25, maxPreviewChars = 400, expandSelectors = [], expandAll = false, restoreAfter = true
} = {}) {
  const options = {
    maxItems: Math.min(25, Math.max(1, Math.trunc(maxItems) || 25)),
    maxPreviewChars: Math.min(400, Math.max(1, Math.trunc(maxPreviewChars) || 400)),
    expandAll: expandAll === true,
    expandSelectors: Array.isArray(expandSelectors) ? expandSelectors.slice(0, 25).filter(
      s => typeof s === "string" && s.trim() && s.length <= 256
    ) : [],
    restoreAfter: restoreAfter !== false
  };
  return `(${inspectCollapsibles.toString()})(${JSON.stringify(options)})`;
}

export function normalizeBrowserSelector(selector) {
  const clean = String(selector ?? "").trim();
  const refMatch = /^@?(e\d+)$/i.exec(clean);
  if (refMatch) {
    return `[data-equaxis-ref="${refMatch[1].toLowerCase()}"]`;
  }
  return clean;
}

export function buildSnapshotExpression(limit) {
  return `(() => {
      const title = document.title || "";
      const url = location.href || "";
      const text = (document.body ? document.body.innerText : "") || "";
      const nodes = [...document.querySelectorAll("a[href], button, input, select, textarea, [role='button'], [role='link'], [role='tab'], [role='menuitem'], [contenteditable='true']")]
        .slice(0, 100)
        .map((el, idx) => {
          const ref = "e" + (idx + 1);
          try { el.setAttribute("data-equaxis-ref", ref); } catch {}
          const tag = el.tagName.toLowerCase();
          const role = el.getAttribute("role") || tag;
          const label = (el.innerText || el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("name") || el.id || "").trim().slice(0, 80);
          return { ref, role, id: el.id || undefined, name: el.getAttribute("name") || undefined, type: el.getAttribute("type") || undefined, label };
        });
      return { url, title, text: text.slice(0, ${limit}), interactive: nodes };
    })()`;
}

export function buildClickExpression(cleanSelector) {
  const resolved = normalizeBrowserSelector(cleanSelector);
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
    })(${JSON.stringify(resolved)})`;
}

export function buildFillExpression(cleanSelector, value) {
  const resolved = normalizeBrowserSelector(cleanSelector);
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
    })(${JSON.stringify(resolved)}, ${JSON.stringify(String(value ?? ""))})`;
}

export function buildSelectOptionExpression(cleanSelector, value) {
  const resolved = normalizeBrowserSelector(cleanSelector);
  return `((sel, val) => {
      const el = document.querySelector(sel);
      if (!el || !(el instanceof HTMLSelectElement)) return { found: false };
      const target = String(val ?? "");
      const opt = [...el.options].find((o) => o.value === target || o.text.trim() === target);
      if (!opt) return { found: true, matched: false };
      el.value = opt.value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { found: true, matched: true, value: opt.value, label: opt.text.trim() };
    })(${JSON.stringify(resolved)}, ${JSON.stringify(String(value ?? ""))})`;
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
