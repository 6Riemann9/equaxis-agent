/**
 * Plan Mode 只读约束提示与「纯只读问答 vs 实施规划」单一事实源（零内部依赖）。
 * 供 CLI Harness、Desktop Direct Pi RPC、Desktop ACP 与 Hub Daemon 四条出口共享。
 */

const EQUAXIS_CONTROL_TAG_RE = /<equaxis_([a-z0-9_]+)>[\s\S]*?<\/equaxis_\1>/gi;
const USER_REQUEST_PREFIX_RE = /^\s*User request:\s*/i;
const INLINE_CODE_RE = /(`+)([^`\r\n]*?)\1/g;

/**
 * 生成统一的 Plan Mode 系统约束块（明确区分纯只读问答与需要改动的实施规划）。
 * @param {{ includeTodoHint?: boolean }} [options]
 * @returns {string}
 */
export function buildPlanModeSystemConstraint(options = {}) {
  const includeTodoHint = options?.includeTodoHint !== false;
  const lines = [
    "<equaxis_plan_mode>",
    "You are currently in **Plan Mode** (strict read-only exploration).",
    "Rules:",
    "- Always stay strictly read-only: do NOT modify files, create files, delete files, install dependencies, or run mutating git/shell commands.",
    "- Only perform read-only inspection (reading files/documents, querying structured data or wiki/memory, web research, searching symbols/code, checking git status/diff).",
    "- Distinguish two request types:",
    "  1. **Read-only Q&A, explanation, research lookup, or status queries** (asking how something works, what something does, why something happens, summarizing files/data/status): answer directly and concisely. Do NOT fabricate an implementation plan or ask for execution confirmation.",
    "  2. **Change, deliverable, implementation, refactor, writing, analysis, or automation planning** (asking to build, change, fix, refactor, migrate, draft a multi-section deliverable, or explicitly requesting an execution plan): produce a concise, concrete step-by-step plan specifying target files/deliverables, key tradeoffs/edge cases, and verifiable acceptance criteria (commands or deliverable checks), and wait for explicit user confirmation before executing modifications.",
    ...(includeTodoHint
      ? [
          "- When producing an execution plan, actively call `todo_write` to persist a structured step-by-step plan checklist where each item clearly states target outputs, dependencies (`blockedBy`), and concrete verification criteria."
        ]
      : []),
    "</equaxis_plan_mode>"
  ];
  return lines.join("\n");
}

export const PLAN_MODE_SYSTEM_CONSTRAINT = buildPlanModeSystemConstraint({ includeTodoHint: true });

/**
 * 剥离 `<equaxis_*>` 控制标签及 ACP/旧桥接前置的 `User request:` 包装，还原真实用户提问文本。
 * @param {unknown} raw
 * @returns {string}
 */
export function stripPlanModePromptWrapper(raw) {
  if (typeof raw !== "string") return "";
  const hadControlTag = EQUAXIS_CONTROL_TAG_RE.test(raw);
  EQUAXIS_CONTROL_TAG_RE.lastIndex = 0;
  let cleaned = raw.replace(EQUAXIS_CONTROL_TAG_RE, "").trim();
  if (hadControlTag) {
    cleaned = cleaned.replace(USER_REQUEST_PREFIX_RE, "").trim();
  }
  return cleaned;
}

/**
 * 仅剥离成对闭合的 Markdown 围栏代码块（支持 ``` 与 ~~~），未闭合围栏不吞到文末。
 * @param {string} text
 * @returns {string}
 */
function stripFencedCodeBlocks(text) {
  const lines = text.split(/\r?\n/);
  const fenceMeta = lines.map((line) => {
    const openMatch = /^[ \t]*(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
    if (!openMatch) return null;
    const marker = openMatch[1];
    const ch = marker[0];
    const len = marker.length;
    const rest = openMatch[2];
    const isClosing = /^[ \t]*$/.test(rest);
    const isValidOpen = ch === "~" || !rest.includes("`");
    return { ch, len, isClosing, isValidOpen };
  });

  const kept = [];
  for (let i = 0; i < lines.length; i += 1) {
    const meta = fenceMeta[i];
    if (meta && meta.isValidOpen) {
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        const candidate = fenceMeta[j];
        if (candidate && candidate.isClosing && candidate.ch === meta.ch && candidate.len >= meta.len) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx !== -1) {
        kept.push("");
        i = closeIdx;
        continue;
      }
      // 未闭合围栏仅跳过起始围栏行本身，避免将后续正文全部吞噬
      continue;
    }
    kept.push(lines[i]);
  }
  return kept.join("\n");
}

/**
 * 去除 Markdown 代码块与行内代码片段，避免标识符或示例代码中的关键词误触发判定。
 * @param {string} text
 * @returns {string}
 */
function stripCodeSpansForIntent(text) {
  return stripFencedCodeBlocks(text).replace(INLINE_CODE_RE, " ");
}

/**
 * 识别明确指向“实施计划/改动方案”的助手回复结构。
 */
const PLAN_SECTION_HEADING_RE =
  /(?:^|\n)\s*(?:#{1,6}\s*|\*{2})?(?:\d+[\.\)、]\s*)?(?:implementation\s+plan|execution\s+plan|change\s+plan|migration\s+plan|refactor(?:ing)?\s+plan|action\s+plan|rollout\s+plan|step[- ]by[- ]step\s+plan|proposed\s+changes|planned\s+changes|files?\s+to\s+(?:modify|change|edit|create|update|add|delete)|target\s+files|verification\s+(?:plan|steps|commands|criteria)|实施方案|实施计划|执行计划|改动计划|修改计划|变更计划|重构方案|重构计划|修复方案|修复计划|迁移方案|迁移计划|变更清单|改动清单|修改文件|待修改文件|涉及修改的文件|实施步骤|执行步骤|改动步骤|修改步骤|验证方案|验证命令|验收标准)(?:\*{2})?\s*(?:[:：\-—(（]|$|\n)/i;

const PLAN_CONFIRMATION_PROMPT_RE =
  /(?:confirm\s+(?:to|before)\s+(?:proceed|execut|apply|implement)|ready\s+to\s+(?:proceed|implement|apply|execute)|shall\s+i\s+(?:proceed|implement|apply|execute|make\s+these\s+changes)|would\s+you\s+like\s+me\s+to\s+(?:proceed|implement|apply|execute)|waiting\s+for\s+(?:your\s+|explicit\s+)?confirmation|once\s+you\s+confirm|exit\s+plan\s+mode|等待(?:你的|您的|用户)?确认|确认后(?:再|即可)?(?:执行|修改|实施|开始)|是否(?:开始|继续|按此计划)(?:实施|执行|修改)|请确认(?:是否|后|此计划|该方案)|确认此(?:计划|方案))/i;

const MUTATION_STEP_LINE_RE =
  /^\s*(?:\d+[\.\)、]|[-*]\s*\[[ xX]\]|Step\s+\d+[:.)]?|第[一二三四五六七八九十\d]+步[:：]?)\s*(?:\*{2})?(?:(?:modify|edit|update|add|create|write|refactor|replace|remove|delete|extract|split|migrate|wire|integrate|implement|fix|patch|rename)\b|修改|新增|新建|添加|编辑|更新|改写|重构|替换|删除|移除|拆分|迁移|接入|接通|实现|修复|补齐|补充)/i;

const FILE_OR_VERIFY_SIGNAL_RE =
  /(?:`[^`\r\n]*\.[a-z0-9]{1,8}`|\b(?:src|packages|desktop|scripts|tests|crates|docs)\/[\w./-]+|\b(?:npm|node|cargo|pnpm|yarn|pytest)\s+(?:run|test|--test)\b|验证命令|回归测试|验收标准|verification)/i;

/**
 * 判断助手回复是否包含明确的实施计划结构。
 * @param {unknown} assistantText
 * @returns {boolean}
 */
export function hasStructuredImplementationPlan(assistantText) {
  if (typeof assistantText !== "string") return false;
  const text = assistantText.trim();
  if (!text) return false;
  const withoutFences = stripFencedCodeBlocks(text);
  const prose = withoutFences.replace(INLINE_CODE_RE, " ").trim();
  if (!prose) return false;
  if (PLAN_SECTION_HEADING_RE.test(prose)) return true;
  if (PLAN_CONFIRMATION_PROMPT_RE.test(prose)) return true;

  const lines = prose.split(/\r?\n/);
  let mutationSteps = 0;
  for (const line of lines) {
    if (MUTATION_STEP_LINE_RE.test(line)) {
      mutationSteps += 1;
      if (mutationSteps >= 2 && FILE_OR_VERIFY_SIGNAL_RE.test(withoutFences)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 判断用户提问是否明确属于纯只读问答 / 代码解释 / 状态查询。
 */
const EN_READONLY_LEAD_RE =
  /^\s*(?:what|why|how\s+(?:does|do|is|are|did|was|were|has|have)|where|when|who|which|does|do|is|are|can\s+you\s+(?:explain|describe|show|list|summarize|summarise|check|tell|help\s+me\s+understand)|could\s+you\s+(?:explain|describe|show|list|summarize|summarise|check|tell)|please\s+(?:explain|describe|show|list|summarize|summarise|check|inspect|walk\s+me\s+through)|explain|describe|summarize|summarise|show|list|inspect|check|find|search|trace|walk\s+me\s+through|tell\s+me|help\s+me\s+understand|compare|difference\s+between|git\s+(?:status|log|diff|show|blame))\b/i;

const ZH_READONLY_RE =
  /(?:解释|说明一下|介绍一下|讲一下|讲讲|是什么|发生什么|会怎么样|有什么影响|有什么后果|想知道|想了解|啥意思|有什么用|起什么作用|为什么|为何|怎么工作|如何工作|怎么实现(?:的|了)|如何实现(?:的|了)|工作原理|原理是什么|机制是什么|流程是什么|逻辑是什么|在哪|哪里|哪个文件|哪一行|总结|概括|梳理一下|查看|看看|看一下|列出|列举|查一下|帮我看|帮我查|解读|分析一下.{0,12}(?:原理|逻辑|结构|架构|流程|原因)|有哪些|区别是什么|有什么区别|对比一下|当前状态|现在是什么状态)/;

const EN_EXPLICIT_CHANGE_OR_PLAN_RE =
  /(?:^\s*(?:please\s+)?(?:plan|implement|refactor|rewrite|migrate|fix|repair|patch|modify|edit|update|change|add|create|write|remove|delete|rename|extract|split|upgrade|integrate|replace|optimize|build|wire)\b|\b(?:give|make|draft|produce|write|generate|create|provide|prepare|outline|come\s+up\s+with)\s+(?:me\s+)?(?:an?\s+)?(?:implementation|execution|migration|refactor(?:ing)?|action|change)?\s*plan\b|\bplan\s+(?:out|the|a|how\s+to|changes?|refactor|migration|implementation|fix|feature)\b|\b(?:help\s+me|let['’]s|we\s+(?:need|want|should)|i\s+(?:want|need)\s+to|can\s+you|could\s+you)\s+(?:plan|implement|refactor|rewrite|migrate|fix|repair|patch|modify|edit|update|change|add|create|write|remove|delete|rename|extract|split|upgrade|integrate|replace|optimize)\b|\bhow\s+(?:should|can|do)\s+(?:we|i)\s+(?:implement|refactor|fix|migrate|add|change|redesign|restructure|split)\b)/i;

const ZH_PLAN_REQUEST_RE =
  /(?:制定|给出|写一份|写个|生成|规划|设计|出一下|出一个|出一份)(?:一个|一份)?(?:实施|执行|改动|修改|变更|重构|修复|迁移|优化)?(?:计划|方案)/;

const ZH_CHANGE_ACTION_VERBS =
  "(?:修改|改动|改一下|改成|改为|改掉|改回|改用|改写|调整(?:一下|为|成)?|调成|优化(?:一下)?|实现(?!(?:的|了|逻辑|原理|方式|细节|机制|流程|思路|代码|过程))|新增|新建|添加|加上|加一个|加个|重构|修复|修一下|解决.{0,10}(?:bug|问题|报错|缺陷)|迁移|删除|删掉|移除|拆出|拆分|替换|升级|接入|接通|补充(?:测试|单测|功能|开关|配置))(?!(?:后|前|时|之后|之前|的时候|的原因|的过程|的逻辑|的影响))";

const ZH_COMPOUND_CHANGE_FOLLOWUP_RE = new RegExp(
  `(?:并|顺便|然后|顺手)(?:帮我|帮忙|请|把|给)?(?:(?!怎么|如何|为什么|为何|什么|哪些|是否|有没有|看看|看一下|查看|查一下|解释|说明|讲一下|讲讲|介绍|分析|总结|列出|了解|知道|梳理)[^？?吗呢\\n]){0,24}(?:${ZH_CHANGE_ACTION_VERBS}|补测试|补单测|写单测)`,
  "i"
);

const ZH_EXPLICIT_CHANGE_OR_PLAN_RE = new RegExp(
  `(?:${ZH_PLAN_REQUEST_RE.source}|^\\s*${ZH_CHANGE_ACTION_VERBS}|(?:请|帮我|帮忙|我想|我要|需要|准备|打算|麻烦|把|给|为|在)(?:(?!怎么|如何|为什么|为何|什么|哪些|是否|有没有|看看|看一下|查看|查一下|解释|说明|讲一下|讲讲|介绍|分析|总结|列出|了解|知道|问一下|问问|梳理)[^？?吗呢\\n]){0,48}${ZH_CHANGE_ACTION_VERBS}|${ZH_COMPOUND_CHANGE_FOLLOWUP_RE.source}|(?:改代码|写代码|加功能|修\\s*bug|写单测|补测试|提\\s*pr))`,
  "i"
);

const ZH_READONLY_QUERY_GUARD_RE =
  /(?:^\s*(?:请|帮我|帮忙|能|可以)?\s*(?:解释|说明|看看|看一下|查看|分析|查一下|告诉我|梳理|讲一下|讲讲|介绍).{0,16}(?:为什么|为何|怎么|如何|是什么|发生什么|哪|原理|逻辑|机制|流程)|^\s*(?:我想(?:知道|了解|问一下|问问|确认一下)|想知道|想了解)|(?:(?:的)?(?:逻辑|原理|机制|流程|原因|作用|影响|区别|结果|行为)?是什么|(?:会|将)?发生什么|会怎么样|有什么(?:影响|后果|区别|作用)|(?:怎么|如何)(?:实现|工作|运行|处理)(?:的|了)?|(?:的)?(?:实现|代码|模块|函数)?(?:的)?(?:逻辑|原理|机制|流程|细节)(?:讲一下|讲讲|解释一下|说明一下|介绍一下|梳理一下|总结一下))\s*[？?吗呢吧呀。！!]*$)/;

/**
 * 判断用户提问是否带有明确改动/规划意图。
 * @param {unknown} userPrompt
 * @returns {boolean}
 */
export function hasPlanOrChangeIntent(userPrompt) {
  const cleaned = stripCodeSpansForIntent(stripPlanModePromptWrapper(userPrompt)).trim();
  if (!cleaned) return false;
  if (ZH_READONLY_QUERY_GUARD_RE.test(cleaned)) {
    // 类似「帮我解释一下为什么重构后会报错」「在 X 里实现 Y 的逻辑是什么？」属于纯问答，
    // 除非同时显式要求制定方案或通过连词追加了改动要求
    return ZH_PLAN_REQUEST_RE.test(cleaned) || ZH_COMPOUND_CHANGE_FOLLOWUP_RE.test(cleaned);
  }
  return EN_EXPLICIT_CHANGE_OR_PLAN_RE.test(cleaned) || ZH_EXPLICIT_CHANGE_OR_PLAN_RE.test(cleaned);
}

/**
 * 判断用户提问是否属于纯只读问答 / 代码理解 / 状态查询。
 * @param {unknown} userPrompt
 * @returns {boolean}
 */
export function isReadOnlyQuestionPrompt(userPrompt) {
  const cleaned = stripCodeSpansForIntent(stripPlanModePromptWrapper(userPrompt)).trim();
  if (!cleaned) return false;
  if (hasPlanOrChangeIntent(cleaned)) return false;
  return EN_READONLY_LEAD_RE.test(cleaned) || ZH_READONLY_RE.test(cleaned);
}

/**
 * 确定性判定：Plan Mode 本轮结束后是否应弹出计划确认卡 / 退出 Plan Mode 确认菜单。
 *
 * 判定不变量：
 * 1. `aborted === true` 或助手可见回复为空 → `false`；
 * 2. 本轮调用了 `todo_write` 写入结构化计划清单（`hasTodoPlan === true`）→ `true`；
 * 3. 助手回复明确包含实施计划结构（实施计划/步骤/修改文件/验收标准/确认提示等）→ `true`（绝不误杀真实改造计划）；
 * 4. 用户提问明确包含改动/规划意图且非纯只读问答 → `true`；
 * 5. 纯只读问答、代码解释、状态查询或无计划意图的闲聊/简答 → `false`。
 *
 * @param {{
 *   userPrompt?: unknown;
 *   assistantText?: unknown;
 *   hasTodoPlan?: boolean;
 *   aborted?: boolean;
 * }} [params]
 * @returns {boolean}
 */
export function shouldRequestPlanConfirmation(params = {}) {
  const input = params && typeof params === "object" ? params : {};
  const {
    userPrompt = "",
    assistantText = "",
    hasTodoPlan = false,
    aborted = false
  } = input;
  if (aborted === true) return false;
  const reply = typeof assistantText === "string" ? assistantText.trim() : "";
  if (!reply) return false;
  if (hasTodoPlan === true) return true;
  if (hasStructuredImplementationPlan(reply)) return true;
  return hasPlanOrChangeIntent(userPrompt);
}

function extractTextBlocks(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      block && typeof block === "object" && block.type === "text" && typeof block.text === "string"
        ? block.text
        : ""
    )
    .filter(Boolean)
    .join("\n");
}

function messageHasTodoWriteCall(message) {
  if (!message || typeof message !== "object") return false;
  if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (
        block &&
        typeof block === "object" &&
        (block.type === "toolCall" || block.type === "tool_use") &&
        block.name === "todo_write"
      ) {
        return true;
      }
    }
  }
  return false;
}

function inspectTodoWriteResult(message) {
  if (!message || typeof message !== "object") return null;
  if (message.role !== "toolResult" || message.toolName !== "todo_write") return null;
  const failed =
    message.isError === true ||
    message.aborted === true ||
    String(message.stopReason ?? "") === "aborted";
  return failed ? "failed" : "ok";
}

/**
 * 从 Pi `agent_end.messages` 或 session branch 条目中提取最近一轮的
 * `{ userPrompt, assistantText, hasTodoPlan, aborted }` 上下文。
 * @param {unknown} rawMessages
 * @returns {{ userPrompt: string; assistantText: string; hasTodoPlan: boolean; aborted: boolean }}
 */
export function extractPlanConfirmationContextFromMessages(rawMessages) {
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    return { userPrompt: "", assistantText: "", hasTodoPlan: false, aborted: false };
  }
  const normalized = [];
  for (const item of rawMessages) {
    if (!item || typeof item !== "object") continue;
    const msg = item.type === "message" && item.message && typeof item.message === "object"
      ? item.message
      : item;
    if (typeof msg.role === "string") {
      normalized.push(msg);
    }
  }
  if (normalized.length === 0) {
    return { userPrompt: "", assistantText: "", hasTodoPlan: false, aborted: false };
  }

  let lastUserIdx = -1;
  for (let i = normalized.length - 1; i >= 0; i -= 1) {
    if (normalized[i].role === "user") {
      lastUserIdx = i;
      break;
    }
  }

  const turnSlice = lastUserIdx >= 0 ? normalized.slice(lastUserIdx) : normalized;
  const userPrompt = lastUserIdx >= 0 ? extractTextBlocks(normalized[lastUserIdx].content) : "";

  const assistantTexts = [];
  let sawSuccessfulTodoResult = false;
  let sawAnyTodoResult = false;
  let sawAssistantTodoCall = false;
  let aborted = false;
  let lastAssistant = null;
  for (const msg of turnSlice) {
    const todoResultStatus = inspectTodoWriteResult(msg);
    if (todoResultStatus !== null) {
      sawAnyTodoResult = true;
      if (todoResultStatus === "ok") sawSuccessfulTodoResult = true;
    } else if (messageHasTodoWriteCall(msg)) {
      sawAssistantTodoCall = true;
    }
    if (msg.role === "assistant") {
      lastAssistant = msg;
      const text = extractTextBlocks(msg.content).trim();
      if (text) assistantTexts.push(text);
    }
  }
  const assistantText = assistantTexts.join("\n\n");
  if (lastAssistant) {
    const stopReason = String(lastAssistant.stopReason ?? "");
    if (stopReason === "aborted" || stopReason === "error") {
      aborted = true;
    }
  }
  // 存在 todo_write toolResult 时仅以成功结果为准；无 toolResult 的精简单测消息片段则兼容 assistant toolCall
  const hasTodoPlan = sawSuccessfulTodoResult || (!sawAnyTodoResult && sawAssistantTodoCall && !aborted);

  return { userPrompt, assistantText, hasTodoPlan, aborted };
}
