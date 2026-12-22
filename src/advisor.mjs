import { RISK } from "#protocol/permission";
import {
  NON_SECRET_TOKEN_COUNT_KEY_RE,
  SENSITIVE_KEY_RE,
  STRUCTURAL_METADATA_KEYS,
  redactSecretText
} from "#protocol/secrets";

const DEFAULT_TRIGGERS = Object.freeze(["high_risk_tool", "complex_plan", "result_review"]);

export function shouldConsultAdvisor(input = {}, config = {}) {
  const advisor = config.advisor ?? config;
  if (!advisor?.enabled) return { consult: false, reason: "advisor disabled" };
  const triggers = new Set(advisor.triggers ?? DEFAULT_TRIGGERS);
  if (input.kind === "tool_call" && input.risk === RISK.HIGH && triggers.has("high_risk_tool")) {
    return { consult: true, reason: "high risk tool call" };
  }
  if (input.kind === "plan" && Number(input.steps ?? 0) >= Number(advisor.complexPlanStepThreshold ?? 4) && triggers.has("complex_plan")) {
    return { consult: true, reason: "complex plan" };
  }
  if (input.kind === "result" && input.needsReview === true && triggers.has("result_review")) {
    return { consult: true, reason: "result review requested" };
  }
  return { consult: false, reason: "no advisor trigger matched" };
}

function redactEvidence(value, key = "", depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    const isStructural = Boolean(key && STRUCTURAL_METADATA_KEYS.has(key));
    return redactSecretText(value, { structuralKey: isStructural });
  }
  if (typeof value !== "object") return value;
  if (depth >= 12) return "[MAX_DEPTH]";
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactEvidence(item, "", depth + 1, seen));
    }

    return Object.fromEntries(
      Object.entries(value).map(([childKey, childValue]) => {
        if (
          !STRUCTURAL_METADATA_KEYS.has(childKey) &&
          SENSITIVE_KEY_RE.test(childKey) &&
          !NON_SECRET_TOKEN_COUNT_KEY_RE.test(childKey)
        ) {
          return [childKey, "[REDACTED]"];
        }
        return [childKey, redactEvidence(childValue, childKey, depth + 1, seen)];
      })
    );
  } finally {
    seen.delete(value);
  }
}

export function buildAdvisorRequest(input = {}, config = {}) {
  const advisor = config.advisor ?? config;
  const decision = shouldConsultAdvisor(input, advisor);
  return {
    enabled: Boolean(advisor?.enabled),
    consult: decision.consult,
    reason: decision.reason,
    provider: advisor?.provider ?? null,
    model: advisor?.model ?? null,
    mode: advisor?.mode ?? "recommend",
    question: input.question ?? "Review this Equaxis decision and return risks, recommendation, and required evidence.",
    evidence: redactEvidence(input.evidence ?? {}),
    constraints: [
      "Do not execute tools.",
      "Do not approve actions directly; return a recommendation only.",
      "Base the recommendation only on supplied evidence."
    ]
  };
}

export async function consultAdvisor(input = {}, config = {}, client) {
  const request = buildAdvisorRequest(input, config);
  if (!request.consult) return { consulted: false, request, recommendation: null };
  if (!client) return { consulted: false, request, recommendation: null, skipped: "advisor client unavailable" };
  const recommendation = await client(request);
  return { consulted: true, request, recommendation };
}
