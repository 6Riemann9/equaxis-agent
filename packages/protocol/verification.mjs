const REVIEW_START = "equaxis-independent-review";
const BLIND_START = "equaxis-double-blind";
const BLIND_PASS = "equaxis-double-blind-passed";
const UNVERIFIED = "equaxis-review-incomplete";

export function isReviewMessage(msg) {
  return [REVIEW_START, BLIND_START, BLIND_PASS, UNVERIFIED].includes(msg?.customType);
}

function extractTextFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter(block => block?.type === "text" && typeof block.text === "string")
    .map(block => block.text).join("\n");
}

function reviewerLabels(reviews) {
  const labels = {};
  if (!Array.isArray(reviews)) return labels;
  for (const role of ["critic", "challenge"]) {
    const item = reviews.find(r => r?.role === role);
    if (typeof item?.model !== "string" || !item.model.trim()) continue;
    const provider = typeof item.provider === "string" ? item.provider + "/" : "";
    labels[role + "Model"] = (provider + item.model).replace(/[\r\n]/g, " ").slice(0, 160);
    if (["user","session","dynamic"].includes(item.route)) labels[role + "Route"] = item.route;
    const why=item.routeReason;
    if (["session","dynamic"].includes(item.route) && ["files","lines"].includes(why?.metric) &&
        Number.isSafeInteger(why.actual) && why.actual>=0 && Number.isSafeInteger(why.threshold) && why.threshold>0) {
      labels[role+"Reason"]={metric:why.metric,actual:why.actual,threshold:why.threshold};
    }
  }
  return labels;
}

function publicChecks(details) {
  if (!Object.hasOwn(details,"checks")) return {};
  const checks = details.checks;
  const entries=["project","review","oracle","execution"].map(key=>[
    key, ["passed","pending","failed","revise"].includes(checks?.[key]) ? checks[key] : "pending"
  ]);
  return {checks:Object.fromEntries(entries)};
}

function withoutCodeBlocks(text) {
  return text.replace(/BEGIN UNTRUSTED TEST[\s\S]*?(?:END UNTRUSTED TEST|$)/gi, "")
    .replace(/```[\s\S]*?(?:```|$)/g, "");
}

function visibleReviewText(content, issues) {
  const lines = extractTextFromContent(content).split(/\r?\n/);
  if (Array.isArray(issues)) {
    for (const issue of issues) {
      if (typeof issue === "string" && !lines.includes(issue)) lines.push(issue);
    }
  }
  // Never render a hidden review prompt, the generated source or runner arguments.
  const text = withoutCodeBlocks(lines.join("\n"));
  return text.split(/\r?\n/).filter(line =>
    !/TC_LOCKED_PASS|locked-test|EQX_CHECK_|eqx-[a-f0-9]{24}\.txt|^Check failure against the original baseline:/i.test(line)
  ).join("\n").trim().slice(0, 3000);
}

// The final assistant turn sometimes echoes the runner path, receipt or frozen test.
// Match only while this review is active, never rewrite ordinary conversation.
function redactEcho(value, file, command, testLines) {
  let text = withoutCodeBlocks(value).split(/\r?\n/)
    .filter(line => !testLines.has(line.trim())).join("\n");
  if (command) text = text.replaceAll(command, "test-catalog");
  if (file) text = text.replaceAll(file, "test-catalog");
  // A model can quote a source line inline, e.g. inside Markdown backticks.
  // Remove just that fragment, keeping the explanation before and after it.
  for (const source of testLines) text = text.replaceAll(source, "…");
  return text.replace(/TC_LOCKED_PASS\s+(?:node|python)\s+([a-f0-9]{64})/gi, "SHA-256 $1")
    .replace(/TC_LOCKED_PASS/gi, "✓")
    .replace(/eqx-[a-f0-9]{24}\.txt/gi, "test-catalog")
    .split(/\r?\n/).filter(line => !line.includes("locked-test")).join("\n").trim();
}

/** Use the same per-turn projection for persisted entries and Pi's entry_appended events.
 * A hidden proposal never proves a pass. Defer it until the final receipt or turn boundary. */
export function createVerificationProjection() {
  let pending;
  let stageFile;
  let command;
  let expectedHash;
  const testLines = new Set();
  const isChecking = () => pending?.verification.mode === "double-blind";
  const redactCheckText = value => isChecking() && typeof value === "string"
    ? redactEcho(value, stageFile, command, testLines) : value;
  const flush = () => {
    const previous = pending;
    pending = undefined;
    stageFile = command = expectedHash = undefined;
    testLines.clear();
    return previous;
  };
  return {
    flush,
    isChecking,
    redactCheckText,
    isCheckTool(name, args) {
      if (!isChecking()) return false;
      if (name === "write") return !!stageFile && args?.path === stageFile;
      if ((name !== "bash" && name !== "powershell") || typeof args?.command !== "string") return false;
      return args.command === command || (!!stageFile && args.command.includes(stageFile)) ||
        args.command.includes("locked-test");
    },
    accept(msg, entryId, at) {
      const type = msg.customType;
      const d = msg.details ?? {};
      if (type === REVIEW_START || type === BLIND_START) {
        flush();
        const blind = type === BLIND_START;
        const content = extractTextFromContent(msg.content);
        const revise = !blind && content.split(/\r?\n/)
          .some(line => line.startsWith('{"verdict":"revise","finding":'));
        const check = blind ? d.check : undefined;
        if (blind) {
          const test = content.split(/BEGIN UNTRUSTED TEST\r?\n/)[1]?.split(/\r?\nEND UNTRUSTED TEST/)[0];
          // Match longer lines first so a shorter substring cannot hide a full match.
          const lines = test?.slice(0, 4800).split(/\r?\n/).map(line => line.trim()) ?? [];
          for (const line of lines.sort((a, b) => b.length - a.length)) if (line.length > 2) testLines.add(line);
        }
        stageFile = typeof check?.file === "string" ? check.file : undefined;
        command = typeof check?.command === "string" ? check.command : undefined;
        expectedHash = typeof check?.sha256 === "string" ? check.sha256 : undefined;
        pending = {
          entryId, at, text: "",
          verification: {
            mode: blind ? "double-blind" : "independent",
            status: revise ? "revise" : "pending",
            ...reviewerLabels(d.reviews), ...publicChecks(d)
          }
        };
        return;
      }
      if (type !== BLIND_PASS && type !== UNVERIFIED) return;
      if (msg.display === false) return;
      const text = redactCheckText(visibleReviewText(msg.content, d.issues));
      const sha256 = typeof d.sha256 === "string" && /^[a-f0-9]{64}$/.test(d.sha256) ? d.sha256 : undefined;
      const matchesCheck = !expectedHash || expectedHash === sha256;
      const proposal = flush();
      const earlier = proposal?.verification;
      const blind = type === BLIND_PASS || d.mode === "double-blind" || !!sha256 ||
        (!d.mode && (earlier?.mode === "double-blind" || text.startsWith("双盲")));
      const mode = blind ? "double-blind" : "independent";
      const related = earlier?.mode === mode && matchesCheck;
      const details = publicChecks(d);
      const previousChecks = related ? earlier.checks : undefined;
      if (previousChecks) {
        if (!details.checks) details.checks = {...previousChecks,execution:"pending"};
        for (const key of ["project","review","oracle"]) {
          if (previousChecks[key]!=="passed") details.checks[key]=previousChecks[key];
        }
      }
      const passed = type === BLIND_PASS && d.mode !== "independent" && earlier?.mode !== "independent" &&
        d.verdict === "pass" && !!sha256 &&
        (!details.checks || Object.values(details.checks).every(v=>v==="passed")) &&
        matchesCheck && Array.isArray(d.issues) && !d.issues.length;
      const status = passed ? "passed"
        : d.verdict === "revise" || (related && earlier.status === "revise") ? "revise"
        : type === UNVERIFIED && (sha256 || text.startsWith("双盲检查未通过")) ? "failed"
        : "pending";
      // The localized card already states the result and its scope. Keep the
      // reviewer's observations without repeating the CLI heading in chat.
      const body = type !== BLIND_PASS ? text : passed
        ? text.replace(/^双盲检查通过（仅限本次差异与反例）。(?:\r?\n|$)/, "") : "";
      return {
        entryId, at, text: body,
        ...(related ? { proposalEntryId: proposal.entryId } : {}),
        verification: {
          ...(related ? earlier : {}),
          ...reviewerLabels(d.reviews),
          ...details,
          mode, status, sha256
        }
      };
    }
  };
}
