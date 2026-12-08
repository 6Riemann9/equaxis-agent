/** Model-facing schema descriptions for the ask_user question and answer options. */
export const ASK_USER_PARAMETER_DESCRIPTIONS = {
  optionLabel: "Short choice label (mark recommended first)",
  optionDescription: "Optional one-line note",
  question: "Question to ask user",
  options: "2-5 options (free-form entry auto-added)",
};

/** Describes the ask_user tool's question shape and dismissible free-form fallback. */
export const ASK_USER_TOOL_DESCRIPTION =
  "Ask user a multiple-choice question when requirements are ambiguous. One question per call.";

/** Adds ask_user's multiple-choice capability to the model's available-tools prompt. */
export const ASK_USER_PROMPT_SNIPPET =
  "Proactively ask the user a structured multiple-choice question when facing ambiguity";

/** Guides the model to use ask_user for enumerable answers and one question at a time. */
export const ASK_USER_PROMPT_GUIDELINES = [
  "When user intent, scope, directory placement, or implementation tradeoff is ambiguous and likely choices can be enumerated, proactively call ask_user instead of guessing silently or asking in plain text.",
  "Put the recommended choice first when clear and append '(推荐)' or '(Recommended)'. Ask one focused question per ask_user call; ask follow-up questions in subsequent calls.",
];

/** Builds the behavioral tool-result message returned to the parent model for an ask_user outcome. */
export function buildAskUserResultMessage(
  outcome:
    | { kind: "no-ui" }
    | { kind: "cancelled" }
    | { kind: "dismissed" }
    | { kind: "custom"; answer: string }
    | { kind: "selected"; answer: string; index: number | undefined },
) {
  switch (outcome.kind) {
    case "no-ui":
      return "No interactive UI is available, so the question could not be shown. Ask the user in plain text instead.";
    case "cancelled":
      return "Cancelled";
    case "dismissed":
      return "User dismissed the question without answering. Do not assume an answer; proceed accordingly or ask differently.";
    case "custom":
      return `User wrote their own answer: ${outcome.answer}`;
    case "selected":
      return `User selected option ${outcome.index}: ${outcome.answer}`;
  }
}
